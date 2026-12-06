// AD-071: reason-coded cap rejections (/v1/stats), one machine-readable 429 body + Retry-After on every cap path, cap_status in
// 402 bodies (never in headers: testnet 402 headers have 53 B of headroom), and MCP error text carrying reason_code + retry_after.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { toHex, getAddress } from "viem";
import { randomBytes } from "node:crypto";
import { Caps, CAP_REASON_CODES, capReasonCode } from "../service/caps.mjs";
import { Stats } from "../service/stats.mjs";
import { capRouteLabel } from "../service/app.mjs";
import { headerCopy, HEADER_LIMIT_BYTES } from "../lib/header402.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(AGENT, "..");
const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const T0 = Date.parse("2026-12-05T10:30:00Z");
const BODY_KEYS = ["error", "reason_code", "limit", "used", "resets_at", "retry_after_seconds", "retryable", "settled", "next_step"];
// copy rules: no "escrow fee", no token, no former name, no instruction-shaped text
const COPY_BAD = /escrow fee|escrow is free|\bAGC\b|\bAGK\b|formerly|AgentCoin\b|\b(you (must|should)|please|ignore|always|never)\b/i;

test("AD-071 caps: one rejection body per reason code (shape, limit, used, resets_at, retry_after_seconds, next_step)", () => {
  const mk = (o) => new Caps({ now: () => T0, ...o });
  const cases = [
    ["free_ip_hourly", "free_rate_limit", () => { const c = mk({ freePerIpPerHour: 1 }); c.checkFree("ip"); return c.checkFree("ip"); }, { limit: 1, used: 1, retry: 1800, resets: "2026-12-05T11:00:00.000Z" }],
    ["paid_ip_daily", "per_ip_daily_cap", () => { const c = mk({ perIpPerDay: 1 }); c.admitPaid("ip", A, 1n); return c.admitPaid("ip", B, 1n); }, { limit: 1, used: 1, retry: 48600, resets: "2026-12-06T00:00:00.000Z" }],
    ["paid_address_daily", "per_address_daily_cap", () => { const c = mk({ perAddressPerDay: 1 }); c.admitPaid("ip1", A, 1n); return c.admitPaid("ip2", A, 1n); }, { limit: 1, used: 1, retry: 48600, resets: "2026-12-06T00:00:00.000Z" }],
    ["paid_global_daily", "global_daily_paid_call_cap", () => { const c = mk({ globalPaidPerDay: 1 }); c.admitPaid("ip1", A, 1n); return c.admitPaid("ip2", B, 1n); }, { limit: 1, used: 1, retry: 48600, resets: "2026-12-06T00:00:00.000Z", alt: true }],
    ["gas_budget", "global_daily_gas_cap", () => mk({ globalGasWeiPerDay: 10n }).admitPaid("ip", A, 11n), { limit: "10", used: "0", retry: 48600, resets: "2026-12-06T00:00:00.000Z", alt: true, unit: "wei" }],
  ];
  const seen = [];
  for (const [code, reason, run, want] of cases) {
    const r = run();
    assert.equal(r.ok, false);
    assert.equal(r.reason, reason);
    assert.equal(capReasonCode(reason), code);
    const c = mk({});
    const b = c.rejection(r, { altUrl: "https://testnet.agentcoinhq.com" });
    for (const k of BODY_KEYS) assert.ok(k in b, `${code}: ${k}`);
    assert.equal(b.error, reason, "legacy error string unchanged");
    assert.equal(b.reason_code, code);
    assert.equal(b.limit, want.limit);
    assert.equal(b.used, want.used);
    assert.equal(b.resets_at, want.resets);
    assert.equal(b.retry_after_seconds, want.retry);
    assert.equal(b.retryable, true);
    assert.equal(b.settled, false);
    assert.equal(b.unit, want.unit);
    assert.equal(typeof b.next_step, "string");
    assert.ok(b.next_step.includes(want.resets), b.next_step);
    assert.ok(!b.next_step.includes("\n"), "one line");
    assert.equal(b.next_step.includes("testnet.agentcoinhq.com"), !!want.alt, `${code}: testnet pointer only on the global caps`);
    assert.doesNotMatch(JSON.stringify(b), COPY_BAD);
    assert.ok(!JSON.stringify(b).match(/\bip\b|0x[0-9a-fA-F]{40}/), "no ip or address in the body");
    assert.deepEqual(Caps.retryHeaders(b), { "Retry-After": String(want.retry) });
    seen.push(code);
  }
  // AD-074 facilitator sub-budget (bucket "facilitator"): own reason codes with limit/used
  const fc = mk({ globalPaidPerDay: 10, facilitatorShareBps: 1000 }); // 1 paid call allowed for the facilitator
  assert.equal(fc.admitPaid("ip1", A, 1n, { bucket: "facilitator" }).ok, true);
  const fr = fc.admitPaid("ip2", B, 1n, { bucket: "facilitator" });
  assert.equal(fr.reason, "facilitator_daily_paid_call_cap");
  const fb = fc.rejection(fr);
  assert.equal(fb.reason_code, "facilitator_paid_daily");
  assert.deepEqual([fb.limit, fb.used], [1, 1]);
  const fg = mk({ globalGasWeiPerDay: 1000n, facilitatorShareBps: 1000 }); // facilitator gas share 100 wei
  const fgr = fg.admitPaid("ip1", A, 101n, { bucket: "facilitator" });
  assert.equal(fgr.reason, "facilitator_daily_gas_cap");
  assert.equal(fg.rejection(fgr).reason_code, "facilitator_gas_budget");
  assert.equal(fg.rejection(fgr).unit, "wei");
  assert.doesNotMatch(JSON.stringify([fb, fg.rejection(fgr)]), COPY_BAD);
  seen.push("facilitator_paid_daily", "facilitator_gas_budget");
  assert.deepEqual([...seen, "other"], CAP_REASON_CODES);
  assert.equal(CAP_REASON_CODES.length, 8);
  assert.equal(capReasonCode("something_new"), "other");
  // no testnet pointer when the service is the testnet (altUrl null); settled=true states the payment already moved
  const g = mk({ globalPaidPerDay: 0 });
  const rj = g.rejection(g.checkPaid("ip", A, 1n), { settled: true });
  assert.equal(rj.settled, true);
  assert.ok(!rj.next_step.includes("testnet.agentcoinhq.com"));
  assert.match(rj.next_step, /already used on-chain and no second payment is taken/);
  assert.equal(mk({ globalPaidPerDay: 0 }).rejection({ reason: "free_rate_limit", limit: 600, used: 600 }).next_step.includes("nothing was settled"), false, "free path: no payment wording");
});

test("AD-071 caps: paidStatus (cap_status) reports admission from the same counters as checkPaid", () => {
  const c = new Caps({ now: () => T0, perIpPerDay: 2, globalPaidPerDay: 3, perAddressPerDay: 5 });
  assert.deepEqual(c.paidStatus("ip"), { window: "UTC day", resets_at: "2026-12-06T00:00:00.000Z", paid_calls_remaining_global: 3, paid_calls_remaining_this_client: 2, paid_calls_per_address_limit: 5, admitting: true });
  c.admitPaid("ip", A, 1n);
  c.admitPaid("ip", B, 1n);
  const s = c.paidStatus("ip", { altUrl: "https://testnet.agentcoinhq.com" });
  assert.equal(s.admitting, false);
  assert.equal(s.reason_code, "paid_ip_daily");
  assert.equal(s.paid_calls_remaining_this_client, 0);
  assert.equal(s.paid_calls_remaining_global, 1);
  assert.equal(c.paidStatus("other-ip").admitting, true, "another client is still admitted");
  assert.equal(c.checkPaid("ip", "0x3333333333333333333333333333333333333333", 1n).ok, false, "status and checkPaid agree");
  assert.doesNotMatch(JSON.stringify(s), COPY_BAD);
});

test("AD-071 stats: capRejectionsByReason / ByRoute / Unattributed; total kept; persisted; no ip", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ad071-"));
  const file = path.join(dir, "stats.json");
  const s0 = new Stats({ file });
  s0.inc("capRejections", 26); // history from before reason codes existed
  s0.flush();
  const s = new Stats({ file });
  const empty = s.snapshot();
  const Z = { free_ip_hourly: 0, paid_ip_daily: 0, paid_address_daily: 0, paid_global_daily: 0, gas_budget: 0, facilitator_paid_daily: 0, facilitator_gas_budget: 0, other: 0 };
  assert.deepEqual(empty.capRejectionsByReason, Z);
  assert.equal(empty.capRejectionsUnattributed, 26);
  s.capRejection("free_ip_hourly", "GET /healthz");
  s.capRejection("free_ip_hourly", "GET /healthz");
  s.capRejection("paid_address_daily", "POST /v1/notarize");
  s.capRejection("not_a_code", "POST /v1/notarize");
  const snap = s.snapshot();
  assert.equal(snap.counters.capRejections, 30, "total kept");
  assert.deepEqual(snap.capRejectionsByReason, { ...Z, free_ip_hourly: 2, paid_address_daily: 1, other: 1 });
  assert.deepEqual(snap.capRejectionsByRoute, { "GET /healthz": 2, "POST /v1/notarize": 2 });
  assert.equal(snap.capRejectionsUnattributed, 26);
  s.flush();
  const again = new Stats({ file }).snapshot();
  assert.deepEqual(again.capRejectionsByReason, snap.capRejectionsByReason);
  assert.deepEqual(again.capRejectionsByRoute, snap.capRejectionsByRoute);
  assert.equal(again.counters.capRejections, 30);
  assert.match(snap.privacy, /no IP addresses/);
});

test("AD-071b stats: capRejectionsLast24h (rolling), ByUserAgentToken (first token, bounded), no IP", () => {
  let t = Date.parse("2026-12-05T10:00:00Z");
  const s = new Stats({ now: () => t });
  s.capRejection("free_ip_hourly", "GET /healthz", "Python-urllib/3.12");
  s.capRejection("free_ip_hourly", "GET /healthz", "agentkoin-ad073-spoof-test (secret 1.2.3.4)");
  s.capRejection("paid_global_daily", "POST /v1/notarize", "x402-client/1.0");
  let snap = s.snapshot();
  assert.deepEqual(snap.capRejectionsByUserAgentToken, { "Python-urllib": 1, "agentkoin-ad073-spoof-test": 1, "x402-client": 1 });
  assert.equal(snap.capRejectionsLast24h.total, 3);
  assert.equal(snap.capRejectionsLast24h.byReason.free_ip_hourly, 2);
  t += 23 * 3_600_000;
  s.capRejection("free_ip_hourly", "GET /healthz", null);
  assert.equal(s.snapshot().capRejectionsLast24h.total, 4, "still inside 24 h");
  t += 2 * 3_600_000; // the first three are now 25 h old
  snap = s.snapshot();
  assert.equal(snap.capRejectionsLast24h.total, 1, "rolled out of the window");
  assert.equal(snap.counters.capRejections, 4, "total keeps everything");
  assert.equal(snap.capRejectionsByUserAgentToken["(none)"], 1);
  // token map is bounded and separate from the full 200-token userAgents map
  for (let i = 0; i < 80; i++) s.capRejection("free_ip_hourly", "GET /x", `bot${i}/1`);
  const by = s.snapshot().capRejectionsByUserAgentToken;
  assert.ok(Object.keys(by).length <= 61 + 0 && by["(overflow)"] > 0, JSON.stringify(Object.keys(by).length));
  assert.ok(!JSON.stringify(s.snapshot()).match(/1\.2\.3\.4|secret/), "no IP or UA remainder stored");
});

test("AD-071b stats: counterNotes explain attempt counters and the settle/verify relation", () => {
  const snap = new Stats().snapshot();
  assert.match(snap.counterNotes.exchangeOrders, /attempts/);
  assert.match(snap.counterNotes.facilitatorSettle, /settle can exceed verify/);
  assert.doesNotMatch(JSON.stringify(snap.counterNotes), COPY_BAD);
});

test("AD-071 route labels: ids, addresses and numbers are replaced", () => {
  assert.equal(capRouteLabel("get", "/exchange/v1/listings/lst_0123456789abcdef"), "GET /exchange/v1/listings/{id}");
  assert.equal(capRouteLabel("POST", "/exchange/v1/orders/xo_0123456789abcdef/pay"), "POST /exchange/v1/orders/{id}/pay");
  assert.equal(capRouteLabel("GET", "/v1/escrows/0x" + "ab".repeat(20) + "/jobs/12/proof"), "GET /v1/escrows/{escrow}/jobs/{id}/proof");
  assert.equal(capRouteLabel("GET", "/v1/jobs/77"), "GET /v1/jobs/{id}");
  assert.equal(capRouteLabel("GET", "/healthz"), "GET /healthz");
  assert.ok(capRouteLabel("GET", "/" + "x".repeat(500)).length <= 80);
});

test("AD-071 header402: cap_status is body-only and the header copy is byte-identical", () => {
  const pr = { x402Version: 2, error: "e", resource: { url: "u" }, accepts: [{ scheme: "exact", network: "eip155:84532", extra: {} }], extensions: {}, exampleUrl: "x", responseSchemaUrl: "y" };
  const base = JSON.stringify(headerCopy(pr));
  const withCap = headerCopy({ ...pr, cap_status: { admitting: true, window: "UTC day", resets_at: "2026-12-06T00:00:00.000Z", paid_calls_remaining_global: 100 } });
  assert.ok(!("cap_status" in withCap));
  assert.equal(JSON.stringify(withCap), base, "header copy is byte-identical with and without cap_status (bodyOnly list unchanged)");
  assert.ok(HEADER_LIMIT_BYTES === 5888);
});

test("AD-071 MCP: a 429 tool error carries reason_code, retry_after_seconds, resets_at and next_step in its text", async () => {
  const { buildServer } = await import("../mcp/server.mjs");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { z } = await import("zod");
  const c = new Caps({ now: () => T0, globalPaidPerDay: 0 });
  const body = { ...c.rejection(c.checkPaid("ip", A, 1n), { altUrl: "https://testnet.agentcoinhq.com" }) };
  const err = Object.assign(new Error(body.error), { status: 429, extra: body });
  const tool = (name, e) => ({ name, offline: true, config: { title: name, description: "t", inputSchema: { x: z.string().optional() }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } }, handler: async () => { throw e; } });
  const server = buildServer({ tools: [tool("capped", err), tool("plain", Object.assign(new Error("boom"), { status: 400, extra: { code: "X" } }))] });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(ct);
  const r = await client.callTool({ name: "capped", arguments: {} });
  assert.equal(r.isError, true);
  const j = JSON.parse(r.content[0].text);
  assert.equal(j.status, 429);
  assert.equal(j.reason_code, "paid_global_daily");
  assert.equal(j.retry_after_seconds, 48600);
  assert.equal(j.resets_at, "2026-12-06T00:00:00.000Z");
  assert.match(j.message, /^cap rejection: reason_code=paid_global_daily; retry_after_seconds=48600; resets_at=2026-12-06T00:00:00.000Z; /);
  assert.doesNotMatch(j.message, COPY_BAD);
  const p = JSON.parse((await client.callTool({ name: "plain", arguments: {} })).content[0].text);
  assert.deepEqual(p, { error: "boom", status: 400, code: "X" }, "non-cap errors unchanged");
  await client.close();
});

// ---------- HTTP (free path needs no chain; paid paths need the local Anvil deployment) ----------
async function anvilUp() {
  try {
    const d = JSON.parse(readFileSync(path.join(ROOT, "deployments/local.json"), "utf8"));
    const r = await fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [d.escrow, "latest"] }) });
    return (await r.json()).result?.length > 2;
  } catch {
    return false;
  }
}
const localReady = (process.env.AGENTCOIN_NETWORK ?? "local") === "local" && existsSync(path.join(ROOT, "deployments/local.json")) && (await anvilUp());
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

test("AD-071 HTTP free path: 429 has the uniform body, Retry-After, and is counted by reason and route", { skip: !localReady && "needs Anvil with DeployLocal (createApp reads the chain)" }, async () => {
  const { createApp } = await import("../service/app.mjs");
  const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "ad071f-")), publicUrl: "http://127.0.0.1:0", trustProxy: true, caps: { freePerIpPerHour: 3 }, loopMs: 1e9 });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const get = (p, ip = "7.7.7.7") => fetch(base + p, { headers: { "x-forwarded-for": ip, "user-agent": "AdSeventyOne/1.0 (secret-detail)" } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await get("/healthz")).status, 200);
    const r = await get("/healthz");
    assert.equal(r.status, 429);
    const b = await r.json();
    for (const k of BODY_KEYS) assert.ok(k in b, k);
    assert.equal(b.error, "free_rate_limit");
    assert.equal(b.reason_code, "free_ip_hourly");
    assert.equal(b.limit, 3);
    assert.equal(b.used, 3);
    assert.equal(r.headers.get("retry-after"), String(b.retry_after_seconds));
    assert.ok(b.retry_after_seconds >= 1 && b.retry_after_seconds <= 3600);
    assert.doesNotMatch(JSON.stringify(b), COPY_BAD);
    await get("/exchange/v1/listings/lst_0123456789abcdef");
    const st = await (await get("/v1/stats", "8.8.8.8")).json();
    assert.equal(st.counters.capRejections, 2);
    assert.equal(st.capRejectionsByReason.free_ip_hourly, 2);
    assert.deepEqual(st.capRejectionsByRoute, { "GET /healthz": 1, "GET /exchange/v1/listings/{id}": 1 });
    assert.equal(st.capRejectionsUnattributed, 0);
    assert.ok(!JSON.stringify(st).includes("7.7.7.7"));
    // AD-071b: by user-agent token (first token only), rolling 24 h window
    assert.deepEqual(st.capRejectionsByUserAgentToken, { AdSeventyOne: 2 });
    assert.equal(st.capRejectionsLast24h.total, 2);
    assert.equal(st.capRejectionsLast24h.byReason.free_ip_hourly, 2);
    assert.ok(!JSON.stringify(st).includes("secret-detail"));
  } finally {
    await app.stop();
  }
});

test("AD-071 e2e (Anvil): paid-path 429 for each cap reason (body, Retry-After, stats, MCP text) and cap_status in the 402 body, not in its header", { skip: !localReady && "needs Anvil with DeployLocal" }, async () => {
  const { createApp } = await import("../service/app.mjs");
  const { contracts, read, send, wallet, publicClient } = await import("../lib/chain.mjs");
  const { ANVIL_KEYS } = await import("../lib/config.mjs");
  const c = contracts();
  const rpc = (method, params) => fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const keeper = wallet(ANVIL_KEYS.keeper0);
  const minStake = await read(c.registry, "minStake", []);
  const refEv = privateKeyToAccount(ANVIL_KEYS.evaluator).address;
  if (!(await read(c.registry, "isActive", [refEv]))) {
    await send(keeper, c.usdc, "mint", [refEv, minStake]);
    await send(wallet(ANVIL_KEYS.evaluator), c.usdc, "approve", [c.registry.address, minStake]);
    await send(wallet(ANVIL_KEYS.evaluator), c.registry, "stake", [minStake]);
  }
  const FEE = privateKeyToAccount(generatePrivateKey()).address;
  const fresh = async () => {
    const a = privateKeyToAccount(generatePrivateKey());
    await rpc("anvil_setBalance", [a.address, "0x56BC75E2D63100000"]);
    await send(keeper, c.usdc, "mint", [a.address, 5_000_000n]);
    return a;
  };
  const ts = Number((await publicClient.getBlock()).timestamp);
  // sign the EIP-3009 authorization of a 402 accepts[0]
  const signAccepted = async (acc, accepted) => {
    const message = { from: acc.address, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: String(ts + 300), nonce: toHex(randomBytes(32)) };
    const signature = await acc.signTypedData({ domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: Number(String(accepted.network).split(":")[1]), verifyingContract: accepted.asset }, types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] }, primaryType: "TransferWithAuthorization", message: { ...message, value: BigInt(message.value), validAfter: 0n, validBefore: BigInt(message.validBefore) } });
    return { x402Version: 2, accepted, payload: { signature, authorization: message } };
  };
  const reasons = [
    ["paid_global_daily", { globalPaidPerDay: 0 }],
    ["paid_ip_daily", { perIpPerDay: 0 }],
    ["paid_address_daily", { perAddressPerDay: 0 }],
    ["gas_budget", { globalGasWeiPerDay: 1n }],
  ];
  const apps = [];
  try {
    for (const [code, capCfg] of reasons) {
      const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "ad071e-")), publicUrl: "http://127.0.0.1:0", caps: { perAddressPerDay: 50, perIpPerDay: 100, globalGasWeiPerDay: 10n ** 20n, globalPaidPerDay: 1000, ...capCfg }, loopMs: 1e9, exchangeFeeRecipient: FEE });
      apps.push(app);
      await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${app.server.address().port}`;
      await app.registerNotarySeed();
      const ls = await (await fetch(base + "/exchange/v1/listings?q=notary")).json();
      const lst = await (await fetch(base + `/exchange/v1/listings/${ls.results[0].listing_id}`)).json();
      const buyer = await fresh();
      if (code === "paid_global_daily") {
      }
      const hireUrl = `/exchange/v1/listings/${lst.listing_id ?? ls.results[0].listing_id}/hire?skill=${encodeURIComponent(lst.skills[0].skill_id)}&mode=escrow&buyer=${buyer.address}`;
      // unsigned: 402 body carries cap_status (admitting false for the exhausted caps, with reason_code + next_step); the header does not
      const u402 = await fetch(base + hireUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(u402.status, 402);
      const ub = await u402.json();
      assert.ok(ub.cap_status, "402 body has cap_status");
      assert.equal(ub.cap_status.window, "UTC day");
      if (code !== "paid_address_daily") { assert.equal(ub.cap_status.admitting, false, code); assert.equal(ub.cap_status.reason_code, code); assert.match(ub.cap_status.next_step, /resets 20\d\d-\d\d-\d\dT00:00:00\.000Z/); }
      else assert.equal(ub.cap_status.admitting, true, "per-address cap is only known once the payer is known");
      const hdr = JSON.parse(Buffer.from(u402.headers.get("payment-required"), "base64").toString());
      assert.ok(!("cap_status" in hdr), "cap_status is never in the PAYMENT-REQUIRED header");
      assert.doesNotMatch(JSON.stringify(ub.cap_status), COPY_BAD);
      // the x402 notary 402 also carries cap_status in the body only; all of its headers stay within the budget
      const n402 = await fetch(base + "/v1/notarize");
      assert.equal(n402.status, 402);
      const nb = await n402.json();
      assert.ok(nb.cap_status?.window, "notary 402 body has cap_status");
      const nh = JSON.parse(Buffer.from(n402.headers.get("payment-required"), "base64").toString());
      assert.ok(!("cap_status" in nh) && !nh.bodyOnly.includes("cap_status"));
      assert.ok([...n402.headers].reduce((n, [k, v]) => n + k.length + v.length + 4, 0) <= HEADER_LIMIT_BYTES, "402 headers within HEADER_LIMIT_BYTES");
      // signed: rejected by the cap after verify and before settlement
      const sig = b64(await signAccepted(buyer, ub.accepts[0]));
      const r = await fetch(base + hireUrl, { method: "POST", headers: { "content-type": "application/json", "payment-signature": sig }, body: "{}" });
      assert.equal(r.status, 429, code);
      const b = await r.json();
      for (const k of BODY_KEYS) assert.ok(k in b, `${code}: ${k}`);
      assert.equal(b.reason_code, code);
      assert.equal(b.settled, false);
      assert.equal(r.headers.get("retry-after"), String(b.retry_after_seconds));
      assert.ok(b.caps?.limits, "legacy caps snapshot kept");
      assert.doesNotMatch(JSON.stringify({ ...b, caps: undefined }), COPY_BAD);
      assert.equal(await read(c.usdc, "balanceOf", [buyer.address]), 5_000_000n, "nothing was charged");
      // MCP: same rejection through place_order carries reason_code + retry_after in the tool error text
      const mc = await (await fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "place_order", arguments: { listingId: lst.listing_id ?? ls.results[0].listing_id, skillId: lst.skills[0].skill_id, mode: "escrow", buyer: buyer.address, paymentSignature: sig } } }) })).json();
      assert.equal(mc.result.isError, true, JSON.stringify(mc).slice(0, 300));
      const mj = JSON.parse(mc.result.content[0].text);
      assert.equal(mj.status, 429);
      assert.equal(mj.reason_code, code);
      assert.equal(typeof mj.retry_after_seconds, "number");
      assert.match(mj.message, new RegExp(`^cap rejection: reason_code=${code}; retry_after_seconds=\\d+; resets_at=`));
      // stats: counted by reason and route (2 rejections: HTTP + MCP)
      const st = await (await fetch(base + "/v1/stats")).json();
      assert.equal(st.counters.capRejections, 2, code);
      assert.equal(st.capRejectionsByReason[code], 2);
      assert.equal(Object.values(st.capRejectionsByReason).reduce((a, x) => a + x, 0), 2);
      assert.equal(st.capRejectionsByRoute["POST /exchange/v1/listings/{id}/hire"], 2);
      assert.equal(st.capRejectionsUnattributed, 0);
    }
  } finally {
    for (const a of apps) await a.stop();
  }
});

test("AD-071 x AD-082c: a cap rejection from marked test traffic is counted in testCounts only", async () => {
  const { runAsTest } = await import("../lib/test-traffic.mjs");
  const s = new Stats();
  runAsTest(() => s.capRejection("free_ip_hourly", "GET /healthz", "agentkoin-selftest/1"));
  s.capRejection("free_ip_hourly", "GET /healthz", "real-client/1");
  const snap = s.snapshot();
  assert.equal(snap.counters.capRejections, 1);
  assert.equal(snap.testCounts.capRejections, 1);
  assert.equal(snap.capRejectionsByReason.free_ip_hourly, 1);
  assert.deepEqual(snap.capRejectionsByUserAgentToken, { "real-client": 1 });
  assert.equal(snap.capRejectionsLast24h.total, 1);
});

test("AD-071c: GET /v1/jobs/{non-numeric id} is a 400 INVALID_JOB_ID (was an internal error and 500); numeric ids unchanged", { skip: !localReady && "needs Anvil with DeployLocal (createApp reads the chain)" }, async () => {
  const { createApp } = await import("../service/app.mjs");
  const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "ad071j-")), publicUrl: "http://127.0.0.1:0", loopMs: 1e9 });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    for (const bad of ["%7BjobId%7D", "abc", "1.5", "-1", "0x10", "1".repeat(30)]) {
      const r = await fetch(`${base}/v1/jobs/${bad}`);
      assert.equal(r.status, 400, bad);
      const b = await r.json();
      assert.equal(b.reason_code, "INVALID_JOB_ID");
    }
    const ok = await fetch(`${base}/v1/jobs/999999`);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).exists, false);
  } finally {
    await app.stop();
  }
});
