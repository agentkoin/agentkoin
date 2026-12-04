// AD-047 CI gate: on Base mainnet (AGENTCOIN_NETWORK=base) no response body or header may carry test-network wording.
// Crawls the HTTP surface (pages, llms, well-known files, listings, search, evaluators, stats, discovery, every
// listing's hire 402 in both modes and without a mode, criteria, /v1/notarize 402) and the MCP surface (instructions,
// tools/list, place_order without a mode) of an offline base-mode app. RPC is a dead loopback port; chain-dependent
// reads are stubbed, nothing is signed or paid.
//
// Documented exceptions (hash-pinned or signed, cannot change without a re-sign or a new on-chain hash):
//   - the `testnet` member of agentcoin-notary/v1 receipts (keccak-anchored on chain) and the `testnet` property in
//     the published notary response schema (responseSchemaHash) and its copies;
//   - signed artifacts served byte-exact (agent-card, agent-registration, agentkoin-trust): not exercised here
//     (artifacts dir is empty in this test, they 503).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TESTNET_WORDING = /testnet|sepolia|84532|test usdc/i;
const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };

/** Strip only the documented exceptions, then search. */
export function scrubExceptions(v, parentKey = null) {
  if (Array.isArray(v)) return v.map((x) => scrubExceptions(x));
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "testnet" && v.v === "agentcoin-notary/v1") continue; // receipt member (hash-anchored)
      if (k === "testnet" && parentKey === "properties" && x && typeof x === "object" && x.type === "boolean") continue; // pinned schema property
      out[k] = scrubExceptions(x, k);
    }
    return out;
  }
  return v;
}
function hits(text) {
  let t = String(text ?? "");
  try {
    t = JSON.stringify(scrubExceptions(JSON.parse(t)));
  } catch {}
  const out = [];
  const re = new RegExp(TESTNET_WORDING.source, "gi");
  let m;
  while ((m = re.exec(t))) out.push(t.slice(Math.max(0, m.index - 60), m.index + 60));
  return out;
}

const CRAWL = `
const { createApp } = await import("./service/app.mjs");
const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");
const REF = (await import("viem/accounts")).privateKeyToAccount(process.env.AGENTCOIN_EVALUATOR_KEY).address;
// no outbound traffic except loopback (fail loudly instead)
const realFetch = globalThis.fetch;
globalThis.fetch = (u, ...a) => { const s = String(u?.url ?? u); if (!/^https?:\\/\\/127\\.0\\.0\\.1[:/]/.test(s)) return Promise.reject(new Error("blocked outbound " + s)); return realFetch(u, ...a); };
// fixture: one settled Base mainnet notary job in the job store (the live store has real ones; a fresh store would fall back to the bundled snapshot)
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agk-wording-"));
const h = (c) => "0x" + c.repeat(64);
fs.writeFileSync(path.join(stateDir, "jobs.json"), JSON.stringify({ "2": { status: "settled", client: "0x00000000000000000000000000000000000000c1", settleTx: h("1"), submitTx: h("2"), verdictTx: h("3"), finalizeTx: h("4"), deliverableHash: h("5"),
  receipt: { v: "agentcoin-notary/v1", chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", jobId: "2", client: "0x00000000000000000000000000000000000000c1", provider: "0x00000000000000000000000000000000000000c2", digest: h("a"), note: null, settleTx: h("1"), notarizedAt: 1795000000, notarizedAtIso: "2026-11-18T00:00:00.000Z", testnet: false, realValue: true } } }));
const app = createApp({ stateDir, publicUrl: "https://agentcoinhq.com", caps: { freePerIpPerHour: 100000 },
  activeEvaluators: async () => [{ address: REF, active: true, stake: "10000000", availableExposure: "50000000", default: true, operator: "STOS Technologies LLC" }],
  exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
  exchangeProbe: async () => ({ status: 200, latencyMs: 1 }), exchangeErc8004: async () => null });
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const b = "http://127.0.0.1:" + app.server.address().port;
const out = [];
const hdrs = (r) => { const h = {}; r.headers.forEach((v, k) => { h[k] = v; }); for (const k of ["payment-required", "payment-response"]) if (h[k]) { try { h[k + "(decoded)"] = Buffer.from(h[k], "base64").toString("utf8"); } catch {} } return h; };
async function go(method, p, { body, accept = "application/json", headers = {} } = {}) {
  const r = await realFetch(b + p, { method, headers: { accept, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  out.push({ req: method + " " + p + (accept !== "application/json" ? " [" + accept + "]" : ""), s: r.status, h: hdrs(r), t });
  return { s: r.status, t };
}
const pages = ["/", "/exchange", "/llms.txt", "/exchange/llms.txt", "/exchange/earn.md", "/earn", "/earn.md", "/earn.json", "/skill.md", "/sitemap.xml", "/.well-known/agentcoin-exchange.json", "/.well-known/agentkoin-exchange.json", "/.well-known/agents.json", "/.well-known/x402", "/.well-known/mcp/server-card.json", "/.well-known/mcp.json", "/.well-known/agentkoin-index.json", "/exchange/openapi.json", "/exchange/.well-known/agent-card.json", "/exchange/server.json", "/exchange/discovery/resources", "/exchange/v1/listings", "/exchange/v1/listings?q=notary", "/exchange/v1/evaluators", "/exchange/v1/stats", "/exchange/v1/earn", "/exchange/v1/jobs", "/exchange/v1/beta", "/exchange/v1/jobs.json", "/v1/stats", "/v1/caps", "/v1/evaluators", "/v1/services", "/discovery/resources", "/facilitator/supported", "/openapi.json", "/healthz", "/status", "/risks", "/privacy", "/terms", "/agents", "/v1/notarize", "/v1/notarize/example", "/v1/notarize/schema.json", "/QUICKSTART-AGENTS.md", "/EVALUATORS.md", "/zh-TW", "/zh-TW/llms.txt", "/zh-TW?format=json"];
for (const p of pages) { await go("GET", p); if (["/", "/exchange", "/risks", "/privacy", "/terms", "/agents", "/zh-TW"].includes(p)) await go("GET", p, { accept: "text/html" }); }
const L = JSON.parse((await go("GET", "/exchange/v1/listings?limit=100")).t);
const ids = (L.results ?? []).map((x) => x.listing_id);
for (const id of ids) {
  const l = JSON.parse((await go("GET", "/exchange/v1/listings/" + id)).t);
  await go("GET", "/exchange?listing=" + id, { accept: "text/html" });
  for (const sk of l.skills ?? []) {
    for (const m of ["&mode=escrow", "&mode=direct", ""]) await go("POST", "/exchange/v1/listings/" + id + "/hire?skill=" + encodeURIComponent(sk.skill_id) + m, { body: {} });
    await go("GET", "/exchange/v1/listings/" + id + "/hire?skill=" + encodeURIComponent(sk.skill_id) + "&mode=escrow");
    if (sk.criteria_hash) await go("GET", "/exchange/v1/criteria/" + String(sk.criteria_hash).replace(/^0x/, ""));
    await go("POST", "/exchange/v1/orders", { body: { listing_id: id, skill_id: sk.skill_id, buyer: "0x00000000000000000000000000000000000000b1" } });
  }
}
await go("POST", "/v1/notarize", { body: {} });
const mcp = (body) => go("POST", "/mcp", { body, headers: { accept: "application/json, text/event-stream" } });
await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wording-ci", version: "1" } } });
await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
if (ids[0]) await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "place_order", arguments: { listingId: ids[0], buyer: "0x00000000000000000000000000000000000000b1" } } });
await mcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "find_earning_opportunities", arguments: {} } });
app.server.close();
fs.writeFileSync(process.env.CRAWL_OUT, JSON.stringify({ listings: ids.length, out }));
process.exit(0);
`;

function runCrawl(env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const outFile = path.join(mkdtempSync(path.join(os.tmpdir(), "agk-crawl-")), "crawl.json");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CRAWL], { cwd: AGENT, env: { ...clean, ...env, CRAWL_OUT: outFile }, encoding: "utf8", timeout: 240_000, maxBuffer: 64 * 1024 * 1024 });
  try {
    return JSON.parse(readFileSync(outFile, "utf8"));
  } catch {
    throw new Error(`crawl child failed: ${(r.stderr || r.stdout).slice(-3000)}`);
  }
}

test("Base mainnet: no response body or header matches /testnet|Sepolia|84532|test USDC/i (HTTP + MCP crawl)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-wording-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  const env = { ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir, RPC_URL: "http://127.0.0.1:9" };
  const o = runCrawl(env);
  assert.ok(o.listings >= 3, `seed listings present (${o.listings})`);
  assert.ok(o.out.length > 60, `crawled ${o.out.length} requests`);
  const bad = [];
  for (const r of o.out) {
    for (const [k, v] of Object.entries(r.h)) for (const h of [...hits(k), ...hits(v)]) bad.push(`${r.req} [${r.s}] header ${k}: ...${h}...`);
    for (const h of hits(r.t)) bad.push(`${r.req} [${r.s}] body: ...${h}...`);
  }
  assert.deepEqual(bad.slice(0, 40), [], `${bad.length} matches`);
  // checkout facts on every hire 402 (escrow) and the mode 400s
  const h402 = o.out.filter((r) => /\/hire\?skill=[^&]+&mode=escrow$/.test(r.req.split(" ")[1]) && r.req.startsWith("POST"));
  assert.ok(h402.length >= 3);
  for (const r of h402) {
    assert.equal(r.s, 402, r.req + " " + r.t.slice(0, 300));
    const body = JSON.parse(r.t);
    assert.deepEqual(Object.keys(body).slice(0, 5), ["network", "mode", "total_usdc", "evaluator", "appeal"], r.req);
    assert.equal(body.network, "Base mainnet (8453)");
    assert.equal(body.mode, "escrow");
    assert.equal(body.appeal, "none (disputes off at launch)");
    assert.deepEqual(Object.keys(body.evaluator).slice(0, 4), ["address", "operator", "related_to_seller", "stake"]);
    assert.equal(body.accepts[0].network, "eip155:8453");
    const hdr = JSON.parse(r.h["payment-required(decoded)"]);
    assert.equal(hdr.network, "Base mainnet (8453)");
    assert.equal(hdr.testnet, undefined);
  }
  for (const r of o.out.filter((x) => /&mode=direct$/.test(x.req))) assert.equal(JSON.parse(r.t).code ?? JSON.parse(r.t).error, "DIRECT_USE_ORDERS", r.t.slice(0, 200));
  for (const r of o.out.filter((x) => /\/hire\?skill=[^&]+$/.test(x.req.split(" ")[1]))) assert.equal(JSON.parse(r.t).code, "MODE_REQUIRED");
  const mcpOrder = o.out.filter((x) => x.req.startsWith("POST /mcp"))[2];
  if (mcpOrder) assert.match(mcpOrder.t, /MODE_REQUIRED/);
});

test("scrubExceptions removes only the receipt member and the pinned schema property", () => {
  const doc = { receipt: { v: "agentcoin-notary/v1", testnet: false, chainId: 8453 }, schema: { properties: { testnet: { type: "boolean" } } }, other: { testnet: false } };
  const s = JSON.stringify(scrubExceptions(doc));
  assert.doesNotMatch(s.replace(/"other":\{"testnet":false\}/, ""), /testnet/);
  assert.match(s, /"other":\{"testnet":false\}/);
});
