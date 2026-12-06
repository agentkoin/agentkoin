// AD-080: escrow pause mode (AGENTCOIN_ESCROW_PAUSED=1 or JobEscrow.paused() on chain). Offline (no Anvil needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, keccak256, toBytes } from "viem";
import { configureEscrowPause, escrowPauseFlagFromEnv, escrowPaused, escrowPausedSync, refreshEscrowPause, assertEscrowOpen, escrowPausedBody, escrowPauseStatus, EscrowPausedError, ESCROW_PAUSED, ESCROW_PAUSED_MESSAGE } from "../lib/escrow-pause.mjs";
import { Exchange, ExchangeError } from "../exchange/exchange.mjs";
import { OpenJobs } from "../exchange/openjobs.mjs";
import { Router, RouterError, NETWORK_ID } from "../router/router.mjs";
import { buildService, x402Skills } from "../router/parse.mjs";
import { ABI } from "../lib/config.mjs";
import { jcs } from "../lib/canonical.mjs";

const acct = () => privateKeyToAccount(generatePrivateKey());
const tmp = (p = "ac080-") => mkdtempSync(path.join(tmpdir(), p));
const operatorKey = generatePrivateKey();
const USDC_SEP = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ESCROW = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D";

function assertPausedBody(b) {
  assert.equal(b.reason_code, ESCROW_PAUSED);
  assert.equal(b.retryable, true);
  assert.equal(b.message, ESCROW_PAUSED_MESSAGE);
  assert.equal(typeof b.retry_after_seconds, "number");
  assert.ok(b.escrow_paused && typeof b.escrow_paused === "object");
  for (const w of [/escrow fee/i, /escrow is free/i, /AgentCoin/, /\bAGK\b/, /audit/i]) assert.doesNotMatch(JSON.stringify(b), w);
}

// ---------------------------------------------------------------- lib ----------------------------------------------------------------
test("AD-080 lib: flag parsing; flag alone pauses; uniform body; EscrowPausedError is 503", () => {
  assert.equal(escrowPauseFlagFromEnv({ AGENTCOIN_ESCROW_PAUSED: "1" }), true);
  assert.equal(escrowPauseFlagFromEnv({ AGENTCOIN_ESCROW_PAUSED: "true" }), true);
  assert.equal(escrowPauseFlagFromEnv({ AGENTCOIN_ESCROW_PAUSED: "0" }), false);
  assert.equal(escrowPauseFlagFromEnv({}), false);
  configureEscrowPause({ flag: false, readPaused: null });
  assert.equal(escrowPausedSync(), false);
  assert.doesNotThrow(() => assertEscrowOpen({ surface: "t" }));
  configureEscrowPause({ flag: true, readPaused: null });
  assert.equal(escrowPausedSync(), true);
  const e = (() => { try { assertEscrowOpen({ surface: "t" }); } catch (x) { return x; } })();
  assert.ok(e instanceof EscrowPausedError);
  assert.equal(e.status, 503);
  assertPausedBody({ error: e.message, ...e.extra });
  assert.equal(e.extra.surface, "t");
  assert.equal(escrowPauseStatus().source.operatorFlag, true);
  configureEscrowPause({ flag: false, readPaused: null });
});

test("AD-080 lib: on-chain paused() is cached (ttl); revert = not pausable; transport error keeps the last value", async () => {
  let t = 1_000_000, calls = 0, v = true, mode = "ok";
  configureEscrowPause({ flag: false, ttlMs: 60_000, now: () => t, readPaused: async () => { calls++; if (mode === "revert") throw new Error("execution reverted"); if (mode === "down") throw new Error("fetch failed"); return v; } });
  assert.equal(await escrowPaused(), true);
  assert.equal(calls, 1);
  v = false;
  assert.equal(await escrowPaused(), true, "cached within ttl");
  assert.equal(calls, 1);
  t += 60_000;
  assert.equal(await escrowPaused(), false);
  assert.equal(calls, 2);
  v = true; t += 60_000;
  await refreshEscrowPause();
  mode = "down"; t += 60_000;
  assert.equal(await escrowPaused(), true, "transport error keeps the last known value");
  mode = "revert"; t += 60_000;
  assert.equal(await escrowPaused(), false, "escrow without paused() counts as not paused");
  configureEscrowPause({ flag: false, readPaused: null });
});

// ---------------------------------------------------------------- Exchange ----------------------------------------------------------------
function mkExchange({ escrowDefault } = {}) {
  const REF = acct();
  const t = Date.parse("2026-12-05T12:00:00Z");
  const ex = new Exchange({
    db: new Database(":memory:"), publicUrl: "https://ex.test", now: () => t, signerKey: operatorKey, internalAddresses: () => [REF.address], referenceEvaluator: REF.address,
    ...(escrowDefault ? { escrowDefault } : {}),
    chain: { usdc: USDC_SEP, escrow: ESCROW, escrowAbi: ABI.escrow, routeFactory: "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95", readJob: async () => null, routeFor: async (o) => getAddress("0x" + keccak256(toBytes(jcs({ ...o, amount: String(o.amount), deadlineSeconds: String(o.deadlineSeconds) }))).slice(26)) },
    evaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true, label: "reference" }],
    probe: async () => ({ status: 200, latencyMs: 1 }), fetchBytes: async () => Buffer.from("{}"), trustJobs: () => [],
  });
  return { ex, now: () => t };
}
const listing = () => ({ title: "Translate", description: "translate text", endpoint: "https://seller.example/api", protocols: ["http"], skills: [{ skill_id: "translate", name: "Translate", price: "20000", sla_seconds: 3600 }] });
async function create(ex, who, t) {
  const l = listing();
  const exp = String(Math.floor(t / 1000) + 600);
  const td = ex.typedData(who.address, ex.normalise(l), exp);
  const signature = await who.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(exp) } });
  return ex.createListing({ listing: l, seller: who.address, expiresAt: exp, signature }, { ip: "1.1.1.1" });
}

test("AD-080 Exchange: paused -> escrow order 503 ESCROW_PAUSED; direct order still works; listings say escrow unavailable", async () => {
  const { ex, now } = mkExchange({ escrowDefault: "optin" });
  const seller = acct(), buyer = acct();
  const { listing: l } = await create(ex, seller, now());
  configureEscrowPause({ flag: true, readPaused: null, directAvailable: () => ex.escrowMode === "optin" });
  try {
    const e = await ex.hire({ mode: "escrow", listing_id: l.listing_id, skill_id: "translate", buyer: buyer.address }).catch((x) => x);
    assert.ok(e instanceof ExchangeError, String(e));
    assert.equal(e.status, 503);
    assertPausedBody({ error: e.message, ...e.extra });
    assert.match(e.extra.direct_mode, /available/);
    const d = await ex.hire({ mode: "direct", listing_id: l.listing_id, skill_id: "translate", buyer: buyer.address });
    assert.equal(d.status, "awaiting-payment");
    assert.equal(d.escrow_protected, false);
    const esc = ex.modeOptions().find((m) => m.mode === "escrow");
    assert.equal(esc.available, false);
    assert.equal(esc.reason_code, ESCROW_PAUSED);
    const g = await ex.getListing(l.listing_id);
    assert.deepEqual(g.modes, ["direct"]);
    assert.equal(g.escrow_mode.available, false);
    assert.equal(g.skills[0].hire.x402.reason_code, ESCROW_PAUSED);
    const s = ex.search({});
    assert.equal(s.results?.[0]?.escrow_mode?.available ?? s.listings?.[0]?.escrow_mode?.available ?? false, false);
  } finally {
    configureEscrowPause({ flag: false, readPaused: null });
  }
  // unpaused: escrow orders work again, no escrow_mode field
  const o = await ex.hire({ mode: "escrow", listing_id: l.listing_id, skill_id: "translate", buyer: buyer.address });
  assert.equal(o.status, "awaiting-funding");
  assert.equal((await ex.getListing(l.listing_id)).escrow_mode, undefined);
  assert.equal(ex.modeOptions().find((m) => m.mode === "escrow").available, true);
});

test("AD-080 Exchange open jobs: post_job and claim_job refused while paused", async () => {
  const { ex } = mkExchange();
  const oj = new OpenJobs(ex, {});
  configureEscrowPause({ flag: true, readPaused: null });
  try {
    for (const f of [() => oj.post({ buyer: acct().address, job: {} }), () => oj.claim("oj_0000000000000000", { claimer: acct().address })]) {
      const e = await f().catch((x) => x);
      assert.ok(e instanceof ExchangeError, String(e));
      assert.equal(e.status, 503);
      assertPausedBody({ error: e.message, ...e.extra });
    }
  } finally {
    configureEscrowPause({ flag: false, readPaused: null });
  }
});

// ---------------------------------------------------------------- Router + MCP ----------------------------------------------------------------
test("AD-080 router /v1/orders: escrow refused while paused, direct still placed", async () => {
  const d = tmp();
  const f = path.join(d, "seed.json.gz");
  writeFileSync(f, gzipSync(JSON.stringify({ v: "agentcoin-index-seed/0.1", builtAt: "2026-11-01T00:00:00Z", inputs: { test: true }, counts: {}, services: [] })));
  const PROVIDER = acct().address, EVAL = acct().address, buyer = acct().address;
  const r = new Router({ dbFile: path.join(d, "r.sqlite"), publicUrl: "https://ac.test", seedFile: f, optOutFiles: [], signerKey: operatorKey, chain: { usdc: USDC_SEP, escrow: ESCROW, escrowAbi: ABI.escrow, evaluator: EVAL, readJob: async () => null }, fetchDoc: async () => ({ status: 404 }), agentcoinAddresses: [] });
  r.importSeed();
  const seed = buildService({ protocol: "x402", host: "ac.test", name: "notary", skills: x402Skills([{ resource: "https://ac.test/v1/notarize", type: "http", accepts: [{ scheme: "exact", network: NETWORK_ID, asset: USDC_SEP, amount: "10000", payTo: PROVIDER }], description: "notary" }]), source: { kind: "agentcoin-operated" } });
  r.registerSeed(seed, { liveQuote: async () => ({ scheme: "exact", network: NETWORK_ID, asset: USDC_SEP, amount: "10000", payTo: PROVIDER }), escrow: { provider: PROVIDER, evaluator: EVAL, specHash: keccak256(toBytes("spec")) } });
  configureEscrowPause({ flag: true, readPaused: null });
  try {
    const e = await r.placeOrder({ serviceId: seed.id, mode: "escrow", buyer }).catch((x) => x);
    assert.ok(e instanceof RouterError, String(e));
    assert.equal(e.status, 503);
    assertPausedBody({ error: e.message, ...e.extra });
    const o = await r.placeOrder({ serviceId: seed.id, mode: "direct", buyer });
    assert.equal(o.mode, "direct");
  } finally {
    configureEscrowPause({ flag: false, readPaused: null });
    r.close();
  }
});

test("AD-080 MCP raw escrow job (openJob): refused while paused before any chain read", async () => {
  const { openJob } = await import("../mcp/tools.mjs");
  configureEscrowPause({ flag: true, readPaused: null });
  try {
    const e = await openJob({ client: acct().address, provider: acct().address, evaluator: acct().address, amount: "1", deadlineSeconds: 3600, spec: "x" }).catch((x) => x);
    assert.ok(e instanceof EscrowPausedError, String(e));
    assert.equal(e.status, 503);
  } finally {
    configureEscrowPause({ flag: false, readPaused: null });
  }
});

// ---------------------------------------------------------------- service ----------------------------------------------------------------
async function withApp(over, fn) {
  const { createApp } = await import("../service/app.mjs");
  const d = tmp();
  const f = path.join(d, "seed.json.gz");
  writeFileSync(f, gzipSync(JSON.stringify({ v: "agentcoin-index-seed/0.1", builtAt: "2026-11-01T00:00:00Z", inputs: { test: true }, counts: {}, services: [] })));
  const router = new Router({ dbFile: path.join(d, "r.sqlite"), publicUrl: "http://127.0.0.1:0", seedFile: f, optOutFiles: [path.join(d, "optouts.json")], signerKey: operatorKey, fetchDoc: async () => ({ status: 404 }), agentcoinAddresses: [] });
  router.importSeed();
  const app = createApp({
    stateDir: d, publicUrl: "http://127.0.0.1:0", router, caps: { freePerIpPerHour: 5000 }, activeEvaluators: async () => [],
    exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
    exchangeProbe: async () => ({ status: 200, latencyMs: 1 }), escrowStatsIndex: { refresh: async () => {}, source: "test", snapshot: () => ({}) },
    escrowPausedRead: null,
    ...(over ?? {}),
  });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) });
  try {
    await fn({ app, base, post });
  } finally {
    await app.stop();
    configureEscrowPause({ flag: false, readPaused: null });
  }
}

test("AD-080 service paused (flag): notary 402 -> 503 ESCROW_PAUSED + Retry-After; facilitator refuses; /v1/escrow/status; reads unaffected", async () => {
  await withApp({ escrowPaused: true }, async ({ base, post }) => {
    for (const r of [await fetch(base + "/v1/notarize"), await post("/v1/notarize", { sha256: "0x" + "ab".repeat(32) })]) {
      assert.equal(r.status, 503);
      assert.ok(Number(r.headers.get("retry-after")) > 0);
      assertPausedBody(await r.json());
    }
    const h = await fetch(base + "/v1/notarize", { method: "HEAD" });
    assert.equal(h.status, 503);
    const exact = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:31337" }, payload: {} })).toString("base64");
    const rp = await post("/v1/notarize", { sha256: "0x" + "ab".repeat(32) }, { "payment-signature": exact });
    assert.equal(rp.status, 503, "an exact payment is refused before settle");
    for (const p of ["/facilitator/verify", "/facilitator/settle"]) {
      const b = await (await post(p, { x402Version: 2, paymentPayload: {}, paymentRequirements: { scheme: "exact", network: "eip155:31337", extra: { agentcoin: { offer: {} } } } })).json();
      assert.match(b.invalidReason ?? b.errorReason, /^ESCROW_PAUSED/);
      assert.equal(b.retryable, true);
      if (p.endsWith("settle")) assert.equal(b.success, false);
    }
    const st = await (await fetch(base + "/v1/escrow/status")).json();
    assert.equal(st.paused, true);
    assert.equal(st.reason_code, ESCROW_PAUSED);
    assert.equal(st.source.operatorFlag, true);
    assert.ok(st.refusals >= 4);
    for (const p of ["/healthz", "/v1/stats", "/exchange/v1/listings", "/llms.txt"]) assert.equal((await fetch(base + p)).status, 200, p);
    const ls = await (await fetch(base + "/exchange/v1/listings")).json();
    assert.equal(ls.escrow_mode.available, false);
    assert.equal(ls.escrow_mode.reason_code, ESCROW_PAUSED);
  });
});

test("AD-080 service paused via on-chain paused() only (no flag); unpaused service is unchanged", async () => {
  await withApp({ escrowPaused: false, escrowPausedRead: async () => true }, async ({ base }) => {
    await new Promise((r) => setTimeout(r, 20));
    const r = await fetch(base + "/v1/notarize");
    assert.equal(r.status, 503);
    const st = await (await fetch(base + "/v1/escrow/status")).json();
    assert.equal(st.source.onchainPaused, true);
    assert.equal(st.source.operatorFlag, false);
  });
  await withApp({ escrowPaused: false }, async ({ base }) => {
    const r = await fetch(base + "/v1/notarize");
    assert.notEqual((await r.json().catch(() => ({}))).reason_code, ESCROW_PAUSED, "not paused: the normal 402 path runs (it may 503 for chain reasons offline)");
    const st = await (await fetch(base + "/v1/escrow/status")).json();
    assert.equal(st.paused, false);
    const ls = await (await fetch(base + "/exchange/v1/listings")).json();
    assert.equal(ls.escrow_mode, undefined);
  });
});

test("AD-080 A2A place_order (router escrow) while paused: 503 + uniform body", async () => {
  await withApp({ escrowPaused: true }, async ({ post }) => {
    const r = await post("/a2a/v1/message:send", { message: { role: "user", messageId: "m1", parts: [{ data: { skill: "place_order", arguments: { provider: acct().address, evaluator: acct().address, amount: "10000", buyer: acct().address } } }] } });
    assert.equal(r.status, 503);
    assertPausedBody(await r.json());
  });
});

test("AD-080 service paused + signed OrderIntent required (mainnet setting): escrow order refused with 503 before the intent check; direct still reaches the intent check", async () => {
  await withApp({ escrowPaused: true, requireOrderIntent: true, escrowDefault: "optin" }, async ({ app, base, post }) => {
    let l = null;
    for (let i = 0; i < 50 && !l; i++) { l = (await (await fetch(base + "/exchange/v1/listings")).json()).results?.[0] ?? null; if (!l) await new Promise((r) => setTimeout(r, 100)); }
    assert.ok(l, "a seeded listing");
    const buyer = acct().address;
    const r = await post("/exchange/v1/orders", { listing_id: l.listing_id, skill_id: l.skills[0].skill_id, mode: "escrow", buyer });
    assert.equal(r.status, 503);
    assertPausedBody(await r.json());
    if (app.exchange.escrowMode === "optin") {
      const d = await post("/exchange/v1/orders", { listing_id: l.listing_id, skill_id: l.skills[0].skill_id, mode: "direct", buyer });
      const b = await d.json();
      assert.equal(d.status, 400);
      assert.equal(b.code, "ORDER_INTENT_REQUIRED", "direct mode is not refused by the pause");
    }
  });
});
