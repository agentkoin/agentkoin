#!/usr/bin/env node
// LOCAL x402 prototype (binds 127.0.0.1 only). x402 v2 message shapes; payment scheme "agentcoin-escrow"
// (non-standard): the buyer pays by funding an escrow job naming payTo as provider; a mock in-process
// facilitator verifies the job on the local chain. No real facilitator or network is contacted.
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { keccak256, toBytes, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { contracts, wallet, send, read, publicClient, assertChain } from "../lib/chain.mjs";
import { ANVIL_KEYS, AGENT_DIR, ROOT, LOCAL_CHAIN_ID, STATES, PUBLIC_BASE_URL } from "../lib/config.mjs";
import { quote, evaluatorSnapshot, jobStatus } from "../lib/protocol.mjs";
import { evaluatorReputation } from "../lib/indexer.mjs";
import { verifyDocument } from "../lib/verify.mjs";
import { jcs } from "../lib/canonical.mjs";
import { URLS } from "../lib/artifacts.mjs";

const PORT = Number(process.env.X402_PORT ?? new URL(PUBLIC_BASE_URL).port ?? 4020);
const PRICE = BigInt(process.env.DEMO_PRICE ?? "2000000"); // 2 USDC: above default instantThreshold -> evaluator path
const DEADLINE_SECONDS = Number(process.env.DEMO_DEADLINE_SECONDS ?? 3600);
const PROVIDER_KEY = process.env.AGENTCOIN_PROVIDER_KEY ?? ANVIL_KEYS.provider;
const EVALUATOR = getAddress(process.env.AGENTCOIN_EVALUATOR ?? privateKeyToAccount(ANVIL_KEYS.evaluator).address);
const provider = wallet(PROVIDER_KEY);
const SPEC_TEXT = "agentcoin-demo-resource/v1: JSON object with fields resource, jobId, payload";
const SPEC_HASH = keccak256(toBytes(SPEC_TEXT));
const usedJobs = new Set();

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
const artifact = (f) => JSON.parse(readFileSync(path.join(AGENT_DIR, "artifacts", f), "utf8"));

async function paymentRequirements() {
  const c = contracts();
  const [cfg, ev] = await Promise.all([read(c.escrow, "currentConfig"), evaluatorSnapshot(c, EVALUATOR)]);
  const q = await read(c.escrow, "quote", [PRICE, 0n]);
  return {
    scheme: "agentcoin-escrow",
    network: `eip155:${LOCAL_CHAIN_ID}`,
    amount: PRICE.toString(),
    asset: c.usdc.address,
    payTo: provider.account.address,
    maxTimeoutSeconds: 300,
    extra: {
      price: PRICE.toString(),
      unit: "USDC base units (6 decimals)",
      escrowContract: c.escrow.address,
      evaluator: EVALUATOR,
      evaluatorStake: ev.stake,
      evaluatorActive: ev.active,
      instantThreshold: cfg.instantThreshold.toString(),
      feeBps: Number(cfg.feeBps),
      challengeBond: q[2].toString(),
      configVersion: Number(q[4]),
      specHash: SPEC_HASH,
      spec: SPEC_TEXT,
      deadlineSeconds: DEADLINE_SECONDS,
      trustManifestUrl: URLS.trustManifest,
      schemeSpec: "payment = escrowContract.createAndFund(provider=payTo, evaluator, amount>=price, deadline, specHash); PAYMENT-SIGNATURE payload = {jobId, txHash}",
    },
  };
}

const resourceInfo = () => ({
  url: URLS.demoResource,
  description: "Demo JSON resource paid through AgentCoin escrow; delivery hash is submitted on chain for evaluator verdict.",
  mimeType: "application/json",
  serviceName: "AgentCoin local demo",
  tags: ["escrow", "evaluator", "usdc", "local"],
});

function bazaar() {
  return {
    info: {
      input: { type: "http", method: "GET" },
      output: { type: "json", example: { resource: "agentcoin-demo", jobId: "1", payload: { n: 1 }, deliverableHash: "0x" + "00".repeat(32) } },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: { type: "object", properties: { type: { const: "http" }, method: { enum: ["GET"] }, headers: { type: "object", additionalProperties: { type: "string" } } }, required: ["type", "method"], additionalProperties: false },
        output: { type: "object", properties: { type: { type: "string" }, example: { type: "object" } }, required: ["type"] },
      },
      required: ["input"],
    },
  };
}

async function paymentRequired(error) {
  return { x402Version: 2, error, resource: resourceInfo(), accepts: [await paymentRequirements()], extensions: { bazaar: bazaar() } };
}

// ---------------- mock facilitator (in-process, local chain reads only) ----------------
export async function facilitatorVerify(paymentPayload, requirements) {
  const c = contracts();
  const fail = (invalidReason) => ({ isValid: false, invalidReason });
  if (paymentPayload?.x402Version !== 2) return fail("unsupported x402Version");
  if (paymentPayload.accepted?.scheme !== "agentcoin-escrow" || paymentPayload.accepted?.network !== requirements.network) return fail("scheme/network mismatch");
  const { jobId, txHash } = paymentPayload.payload ?? {};
  if (!jobId || !txHash) return fail("payload.jobId and payload.txHash required");
  const receipt = await publicClient.getTransactionReceipt({ hash: txHash }).catch(() => null);
  if (!receipt || receipt.status !== "success" || receipt.to?.toLowerCase() !== c.escrow.address.toLowerCase()) return fail("txHash is not a successful escrow tx");
  const j = await read(c.escrow, "getJob", [BigInt(jobId)]).catch(() => null);
  if (!j) return fail("job not found");
  if (STATES[j.state] !== "Funded") return fail(`job state ${STATES[j.state]} != Funded`);
  if (getAddress(j.provider) !== getAddress(requirements.payTo)) return fail("job provider != payTo");
  if (getAddress(j.evaluator) !== getAddress(requirements.extra.evaluator)) return fail("job evaluator mismatch");
  if (j.amount < BigInt(requirements.amount)) return fail("job amount < price");
  if (j.specHash !== requirements.extra.specHash) return fail("specHash mismatch");
  if (usedJobs.has(String(jobId))) return fail("job already redeemed");
  return { isValid: true, payer: j.client };
}

// ---------------- A2A HTTP+JSON (message:send with a data part {skill, input}) ----------------
const SKILLS = {
  quote: (i) => quote(i),
  get_job_status: (i) => jobStatus(i.jobId),
  get_evaluator_reputation: (i) => evaluatorReputation(i.evaluator),
  verify_attestation: (i) => verifyDocument(typeof i.document === "string" ? JSON.parse(i.document) : i.document, { expectedSigner: i.expectedSigner }),
};

async function readBody(req) {
  let b = "";
  for await (const ch of req) b += ch;
  return b ? JSON.parse(b) : {};
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

const STATIC = {
  "/.well-known/agent-registration.json": () => artifact("agent-registration.json"),
  "/.well-known/agent-registration.sig.json": () => artifact("agent-registration.sig.json"),
  "/.well-known/agent-card.json": () => artifact("agent-card.json"),
  "/.well-known/agentcoin-trust.json": () => artifact("trust-manifest.json"),
  "/schemas/trust-manifest-0.1.json": () => JSON.parse(readFileSync(path.join(AGENT_DIR, "schemas", "trust-manifest-0.1.json"), "utf8")),
  "/docs/interface.json": () => JSON.parse(readFileSync(path.join(ROOT, "docs", "interface.json"), "utf8")),
};

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, PUBLIC_BASE_URL);
      if (req.method === "GET" && STATIC[url.pathname]) return json(res, 200, STATIC[url.pathname]());

      if (req.method === "GET" && url.pathname === "/v1/quote") {
        const amount = url.searchParams.get("amount");
        if (!amount || !/^[0-9]+$/.test(amount)) return json(res, 400, { error: "amount (USDC 6-decimal integer string) required" });
        const q = await quote({ amount, providerBond: url.searchParams.get("providerBond") ?? "0", evaluator: url.searchParams.get("evaluator") ?? EVALUATOR });
        return json(res, 200, { ...q, trustManifestUrl: URLS.trustManifest });
      }

      if (req.method === "GET" && url.pathname === "/discovery/resources") {
        const pr = await paymentRequired();
        return json(res, 200, {
          x402Version: 2,
          items: [{ resource: URLS.demoResource, type: "http", x402Version: 2, accepts: pr.accepts, lastUpdated: new Date().toISOString(), extensions: pr.extensions }],
          pagination: { limit: 10, offset: 0, total: 1 },
        });
      }

      if (req.method === "GET" && url.pathname === "/facilitator/supported") {
        return json(res, 200, { kinds: [{ x402Version: 2, scheme: "agentcoin-escrow", network: `eip155:${LOCAL_CHAIN_ID}` }], extensions: ["bazaar"], note: "mock facilitator, local chain only" });
      }

      if (req.method === "GET" && url.pathname === "/v1/demo/resource") {
        const header = req.headers["payment-signature"];
        if (!header) {
          const pr = await paymentRequired("PAYMENT-SIGNATURE header is required");
          return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(pr) });
        }
        let payload;
        try { payload = unb64(header); } catch { return json(res, 400, { error: "PAYMENT-SIGNATURE is not base64 JSON" }); }
        const reqs = await paymentRequirements();
        const v = await facilitatorVerify(payload, reqs);
        if (!v.isValid) {
          const pr = await paymentRequired(v.invalidReason);
          return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(pr) });
        }
        usedJobs.add(String(payload.payload.jobId));
        const c = contracts();
        // Deliver, then submit the deliverable hash on chain as provider.
        const content = { resource: "agentcoin-demo", jobId: String(payload.payload.jobId), payload: { n: Number(payload.payload.jobId), servedAt: new Date().toISOString() } };
        const deliverableHash = keccak256(toBytes(jcs(content)));
        const sub = await send(provider, c.escrow, "submit", [BigInt(payload.payload.jobId), deliverableHash]);
        const settle = { success: true, transaction: payload.payload.txHash, network: `eip155:${LOCAL_CHAIN_ID}`, payer: v.payer, amount: reqs.amount, extensions: { agentcoin: { jobId: String(payload.payload.jobId), submitTx: sub.hash, deliverableHash, note: "funds held in escrow until evaluator verdict + challenge window" } } };
        return json(res, 200, { ...content, deliverableHash }, { "PAYMENT-RESPONSE": b64(settle) });
      }

      if (req.method === "POST" && url.pathname === "/a2a/v1/message:send") {
        const body = await readBody(req);
        const part = body?.message?.parts?.find((p) => p.data !== undefined);
        const skill = part?.data?.skill;
        if (!SKILLS[skill]) return json(res, 400, { error: `data part {skill, input} required; skills: ${Object.keys(SKILLS).join(",")} (open_job via MCP only)` });
        const out = await SKILLS[skill](part.data.input ?? {});
        return json(res, 200, { message: { messageId: crypto.randomUUID(), contextId: body.message.contextId ?? crypto.randomUUID(), role: "ROLE_AGENT", parts: [{ data: out, mediaType: "application/json" }] } }, { "content-type": "application/a2a+json" });
      }

      json(res, 404, { error: "not found" });
    } catch (e) {
      json(res, 500, { error: e.shortMessage ?? e.message });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await assertChain();
  createServer().listen(PORT, "127.0.0.1", () => console.log(JSON.stringify({ listening: `http://127.0.0.1:${PORT}`, price: PRICE.toString(), payTo: provider.account.address, evaluator: EVALUATOR })));
}
