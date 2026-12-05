// AD-074 regression tests for the Dec 5 security sweep (each PoC from the sweep, as a test that fails on 2e1639a and passes here):
//  H1 /v1/optout needs proof of control, exact hosts only, seeds never removed, blocks reversible, store capped (L7)
//  M3 MCP create_listing / post_job apply the per-IP write caps
//  M2 facilitator minimum amount + facilitator sub-budget inside the global caps
//  M4 signed order intent: reorder next_step carries the typed data to sign; unsigned order -> ORDER_INTENT_REQUIRED
//  M7 criteria fetch: public IPs only (pinned), size cap, redirect cap, each hop re-checked
//  L2 HSTS/CSP on HTML only; L4 generic 500 body
//  M1 payment replay (needs local Anvil; skipped when 127.0.0.1:8545 is down)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, keccak256, toBytes } from "viem";
import { Router } from "../router/router.mjs";
import { buildService, x402Skills, a2aSkills } from "../router/parse.mjs";
import { normalizeMatch, matchesService } from "../router/optout.mjs";
import { Caps } from "../service/caps.mjs";
import { safeFetch, isPublicAddress, fetchCriteriaBytes } from "../lib/safe-fetch.mjs";
import { Exchange, ExchangeError } from "../exchange/exchange.mjs";
import { OrderIntents } from "../exchange/orderintent.mjs";
import { ABI, CHAIN_ID } from "../lib/config.mjs";
import { jcs } from "../lib/canonical.mjs";

const acct = () => privateKeyToAccount(generatePrivateKey());
const operatorKey = generatePrivateKey();
const H = { accept: "application/json, text/event-stream" };
const tmp = (p = "ac074-") => mkdtempSync(path.join(tmpdir(), p));

function writeSeed(d, services) {
  const f = path.join(d, "seed.json.gz");
  writeFileSync(f, gzipSync(JSON.stringify({ v: "agentcoin-index-seed/0.1", builtAt: "2026-11-01T00:00:00Z", inputs: { test: true }, counts: {}, services })));
  return f;
}
function services(payTo) {
  return [
    buildService({ protocol: "a2a", host: "agent.example", name: "Summarizer agent", endpoints: { a2a: { url: "https://agent.example/a2a", binding: "JSONRPC", version: "0.3.0" } }, skills: a2aSkills({ skills: [{ id: "summarize", name: "Summarize", description: "summarize" }] }), source: { kind: "test" } }),
    buildService({ protocol: "x402", host: "sub.agent.example", name: "Sub", skills: x402Skills([{ resource: "https://sub.agent.example/x", type: "http", accepts: [{ scheme: "exact", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: "10000", payTo }], description: "sub service" }]), source: { kind: "test" } }),
    buildService({ protocol: "x402", host: "shop.vercel.app", name: "Shop", skills: x402Skills([{ resource: "https://shop.vercel.app/x", type: "http", accepts: [{ scheme: "exact", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", amount: "10000", payTo }], description: "shop" }]), source: { kind: "test" } }),
  ];
}
function mkRouter(d, payTo) {
  const docs = new Map();
  const r = new Router({ dbFile: path.join(d, "r.sqlite"), publicUrl: "http://127.0.0.1:0", seedFile: writeSeed(d, services(payTo)), optOutFiles: [path.join(d, "optouts.json")], signerKey: operatorKey, fetchDoc: async (url) => docs.get(url) ?? { status: 404 }, agentcoinAddresses: [] });
  return { r, docs };
}
const extListing = (o = {}) => ({ title: "Translate", description: "translate text", endpoint: "https://shop.vercel.app/api", protocols: ["http"], skills: [{ skill_id: "translate", name: "Translate", price: "20000", sla_seconds: 3600 }], ...o });
async function signedCreate(ex, who, l, ip = "1.1.1.1") {
  const exp = String(Math.floor(Date.now() / 1000) + 600);
  const td = ex.typedData(who.address, ex.normalise(l), exp);
  const signature = await who.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(exp) } });
  return ex.createListing({ listing: l, seller: who.address, expiresAt: exp, signature }, { ip });
}
const sign712 = (who, td) => who.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(td.message.expiresAt) } });

async function withApp(over, fn) {
  const { createApp } = await import("../service/app.mjs");
  const d = tmp();
  const payTo = over.payTo ?? acct().address;
  const { r, docs } = mkRouter(d, payTo);
  r.importSeed();
  const router = over.wrapRouter ? over.wrapRouter(r) : r;
  const app = createApp({
    stateDir: d, publicUrl: "http://127.0.0.1:0", router, caps: { freePerIpPerHour: 5000 }, activeEvaluators: async () => [],
    exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
    exchangeProbe: async () => ({ status: 200, latencyMs: 1 }),
    ...(over.app ?? {}),
  });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...H, ...h }, body: JSON.stringify(b) });
  try {
    await fn({ app, base, post, r, docs, d });
  } finally {
    app.server.close();
    r.close?.();
  }
}

// ---------------------------------------------------------------- H1 ----------------------------------------------------------------
test("H1: unproven /v1/optout removes nothing (bare TLD, public suffix, URL, seed id) and does not block re-listing", async () => {
  const sellerA = acct();
  await withApp({ payTo: sellerA.address }, async ({ app, post, base }) => {
    await app.registerExchangeSeeds();
    const ex = app.exchange;
    const seeds = ex.search({ origin: "agentcoin" }).total;
    assert.ok(seeds >= 1, "seed listings registered");
    const { listing: l } = await signedCreate(ex, sellerA, extListing());
    const seedId = ex.db.prepare("SELECT id FROM ex_listings WHERE origin = 'agentcoin' LIMIT 1").get().id;
    for (const match of ["com", "app", "vercel.app", "shop.vercel.app", "https://agent.example/a2a", seedId, l.listing_id, sellerA.address]) {
      const res = await (await post("/v1/optout", { match })).json();
      assert.deepEqual(res.delisted, [], `nothing delisted for ${match}`);
      assert.equal(res.recorded, "do-not-contact");
      assert.ok(res.proof, "response says how to prove control");
    }
    assert.equal(ex._row(l.listing_id).status, "active");
    assert.equal(ex.search({ origin: "agentcoin" }).total, seeds, "seed listings intact");
    const svc = await (await fetch(base + "/v1/services?q=summarize")).json();
    assert.ok(svc.results.some((x) => x.host === "agent.example"), "index listing intact");
    // re-listing on the same host is not blocked by unproven matches
    const again = await signedCreate(ex, sellerA, extListing({ title: "Translate 2" }));
    assert.equal(again.listing.status, "active");
    // A2A opt-out part: do-not-contact only
    const a2a = await (await post("/a2a/v1/message:send", { message: { role: "user", messageId: "1", parts: [{ data: { agentcoin: "opt-out", match: "agent.example" } }] } })).json();
    assert.deepEqual(a2a.message.parts[0].data.delisted, []);
    assert.ok(svc.results.length > 0);
  });
});

test("H1: eip712 proof by the seller removes only that seller's listings, never seeds; re-list blocked; undo with the same proof reverses; wrong signer and replayed signature refused", async () => {
  const sellerA = acct(), sellerB = acct(), mallory = acct();
  await withApp({}, async ({ app, post }) => {
    await app.registerExchangeSeeds();
    const ex = app.exchange;
    const seeds = ex.search({ origin: "agentcoin" }).total;
    const { listing: la } = await signedCreate(ex, sellerA, extListing());
    const { listing: lb } = await signedCreate(ex, sellerB, extListing({ title: "Other seller same host" }));
    const first = await (await post("/v1/optout", { match: sellerA.address })).json();
    const td = first.proof.eip712.typedData;
    assert.equal(td.primaryType, "OptOut");
    // wrong signer
    const bad = await post("/v1/optout", { match: sellerA.address, proof: { method: "eip712", signer: sellerA.address, expiresAt: td.message.expiresAt, signature: await sign712(mallory, td) } });
    assert.equal(bad.status, 403);
    // mallory signing for her own address cannot remove A's listing id
    const tdM = { ...td, message: { ...td.message, match: la.listing_id, signer: mallory.address } };
    const badId = await post("/v1/optout", { match: la.listing_id, proof: { method: "eip712", signer: mallory.address, expiresAt: td.message.expiresAt, signature: await sign712(mallory, tdM) } });
    assert.equal(badId.status, 403);
    const sig = await sign712(sellerA, td);
    const ok = await (await post("/v1/optout", { match: sellerA.address, proof: { method: "eip712", signer: sellerA.address, expiresAt: td.message.expiresAt, signature: sig } })).json();
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.delisted, ["exchange:1"]);
    assert.equal(ex._row(la.listing_id).status, "removed");
    assert.equal(ex._row(lb.listing_id).status, "active", "other seller on the same host untouched");
    assert.equal(ex.search({ origin: "agentcoin" }).total, seeds, "seeds untouched");
    await assert.rejects(signedCreate(ex, sellerA, extListing({ title: "Back" })), (e) => e.status === 409);
    // the optout signature cannot be replayed as undo
    const replay = await post("/v1/optout", { match: sellerA.address, action: "undo", proof: { method: "eip712", signer: sellerA.address, expiresAt: td.message.expiresAt, signature: sig } });
    assert.equal(replay.status, 403);
    const tdU = { ...td, message: { ...td.message, action: "undo" } };
    const undo = await (await post("/v1/optout", { match: sellerA.address, action: "undo", proof: { method: "eip712", signer: sellerA.address, expiresAt: td.message.expiresAt, signature: await sign712(sellerA, tdU) } })).json();
    assert.equal(undo.unblocked, true);
    assert.equal((await signedCreate(ex, sellerA, extListing({ title: "Back" }))).listing.status, "active");
    // a seed listing id cannot be opted out even with a signature
    const seedId = ex.db.prepare("SELECT id FROM ex_listings WHERE origin = 'agentcoin' LIMIT 1").get().id;
    const tdS = { ...td, message: { ...td.message, match: seedId, signer: sellerA.address } };
    assert.equal((await post("/v1/optout", { match: seedId, proof: { method: "eip712", signer: sellerA.address, expiresAt: td.message.expiresAt, signature: await sign712(sellerA, tdS) } })).status, 409);
  });
});

test("H1: well-known proof removes the exact host only (not sub/parent hosts) and is reversible; seed host never loses seeds", async () => {
  const sellerA = acct();
  await withApp({}, async ({ app, post, docs, r, d }) => {
    await app.registerExchangeSeeds();
    const ex = app.exchange;
    const seeds = ex.search({ origin: "agentcoin" }).total;
    const ids = r.search({ q: "summarize" }).results.filter((x) => x.host === "agent.example").map((x) => x.id);
    const noTok = await post("/v1/optout", { match: "agent.example", proof: { method: "well-known" } });
    assert.equal(noTok.status, 400, "no live token yet");
    const first = await (await post("/v1/optout", { match: "https://agent.example/a2a" })).json();
    const tok = first.proof.wellKnown.serve.content;
    assert.equal(first.proof.wellKnown.serve.url, "https://agent.example/.well-known/agentcoin-claim");
    // a second unproven request does not overwrite the live token
    await post("/v1/optout", { match: "agent.example" });
    docs.set("https://agent.example/.well-known/agentcoin-claim", { status: 200, body: tok });
    const ok = await (await post("/v1/optout", { match: "agent.example", proof: { method: "well-known" } })).json();
    assert.deepEqual(ok.delisted, ids);
    assert.ok(r.search({ q: "sub service" }).results.some((x) => x.host === "sub.agent.example"), "sub host not removed");
    assert.equal(r._optedOutHost("agent.example"), true);
    assert.equal(r._optedOutHost("sub.agent.example"), false);
    const undo = await (await post("/v1/optout", { match: "agent.example", action: "undo", proof: { method: "well-known" } })).json();
    assert.equal(undo.unblocked, true);
    assert.equal(r._optedOutHost("agent.example"), false);
    // the seed host: a proven host opt-out never removes seed listings
    docs.set("https://127.0.0.1/.well-known/agentcoin-claim", { status: 200, body: (await (await post("/v1/optout", { match: "127.0.0.1" })).json()).proof.wellKnown.serve.content });
    await post("/v1/optout", { match: "127.0.0.1", proof: { method: "well-known" } });
    assert.equal(ex.search({ origin: "agentcoin" }).total, seeds);
    const persisted = JSON.parse(readFileSync(path.join(d, "optouts.json"), "utf8"));
    assert.ok(persisted.entries.every((e) => ["do-not-contact", "verified"].includes(e.scope)));
  });
});

test("H1/L7: exact matching, opt-out store dedupe + cap, unproven requests rate-limited per IP", async () => {
  const svc = { id: "svc_0123456789abcdef", operatorId: "op_0123456789abcdef", host: "t1.farm.example", payTo: null, wallets: [] };
  assert.equal(normalizeMatch("com").kind, "none");
  assert.equal(matchesService(normalizeMatch("farm.example"), svc), false);
  assert.equal(matchesService(normalizeMatch("https://t1.farm.example/x"), svc), true);
  const { recordOptOut, OPTOUT_MAX_UNVERIFIED, OPTOUT_REQ_PER_IP_PER_HOUR } = await import("../service/app.mjs");
  const d = tmp();
  assert.equal(recordOptOut(d, "a.example").recorded, true);
  assert.equal(recordOptOut(d, "A.example").duplicate, true);
  assert.equal(JSON.parse(readFileSync(path.join(d, "optouts.json"), "utf8")).entries.length, 1);
  writeFileSync(path.join(d, "optouts.json"), JSON.stringify({ entries: Array.from({ length: OPTOUT_MAX_UNVERIFIED }, (_, i) => ({ match: `h${i}.example`, scope: "do-not-contact" })) }));
  assert.equal(recordOptOut(d, "new.example").recorded, false, "unproven entries capped");
  assert.equal(recordOptOut(d, "proven.example", { scope: "verified", method: "well-known" }).recorded, true, "proven entries keep headroom");
  await withApp({}, async ({ post }) => {
    let last;
    for (let i = 0; i <= OPTOUT_REQ_PER_IP_PER_HOUR; i++) last = await post("/v1/optout", { match: `x${i}.example` });
    assert.equal(last.status, 429);
  });
});

// ---------------------------------------------------------------- M3 ----------------------------------------------------------------
function mkExchange(limits = {}, t0 = Date.parse("2026-12-05T12:00:00Z")) {
  const REF = acct();
  let t = t0;
  const ex = new Exchange({
    db: new Database(":memory:"), publicUrl: "https://ex.test", now: () => t, signerKey: operatorKey, internalAddresses: () => [REF.address], referenceEvaluator: REF.address,
    chain: { usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", escrow: "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D", escrowAbi: ABI.escrow, routeFactory: "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95", readJob: async () => null, routeFor: async (o) => getAddress("0x" + keccak256(toBytes(jcs({ ...o, amount: String(o.amount), deadlineSeconds: String(o.deadlineSeconds) }))).slice(26)) },
    evaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true, label: "reference" }],
    probe: async () => ({ status: 200, latencyMs: 1 }), fetchBytes: async () => Buffer.from("{}"), trustJobs: () => [], limits,
  });
  return { ex, now: () => t, tick: (ms) => (t += ms) };
}
async function m3Run(callTool) {
  const results = [], posts = [];
  for (let i = 0; i < 3; i++) {
    const s = acct();
    const l = extListing({ title: `MCP listing ${i}` });
    const u = await callTool("create_listing", { listing: l, seller: s.address });
    assert.equal(u.status, "signature-required", JSON.stringify(u).slice(0, 300));
    const td = u.eip712;
    results.push(await callTool("create_listing", { listing: l, seller: s.address, expiresAt: td.message.expiresAt, signature: await sign712(s, td) }));
  }
  for (let i = 0; i < 3; i++) {
    const b = acct();
    const job = { title: `Task ${i}`, category: "translation", budget: "50000", sla_seconds: 3600, input: { text: "hi" } };
    const u = await callTool("post_job", { job, buyer: b.address });
    assert.equal(u.status, "signature-required", JSON.stringify(u).slice(0, 300));
    const td = u.eip712;
    posts.push(await callTool("post_job", { job, buyer: b.address, expiresAt: td.message.expiresAt, signature: await sign712(b, td) }));
  }
  return { results, posts };
}
test("M3: MCP create_listing and post_job pass the caller IP, so the per-IP write caps apply (fail closed when the IP is unknown)", async () => {
  const { routerTools } = await import("../router/tools.mjs");
  const { OpenJobs } = await import("../exchange/openjobs.mjs");
  const { ex } = mkExchange({ maxCreatesPerIpPerHour: 2 });
  ex.jobs = new OpenJobs(ex, { limits: { maxPostsPerIpPerHour: 2 } });
  let ip = "203.0.113.9";
  const tools = routerTools({ router: {}, exchange: ex, callerIp: () => ip });
  const callTool = async (name, a) => {
    try {
      return await tools.find((t) => t.name === name).handler(a);
    } catch (e) {
      return { isError: true, error: e.message, status: e.status };
    }
  };
  const { results, posts } = await m3Run(callTool);
  assert.notEqual(results[0].isError, true, JSON.stringify(results[0]).slice(0, 300));
  assert.notEqual(results[1].isError, true);
  assert.equal(results[2].isError, true);
  assert.match(results[2].error, /per IP per hour/);
  assert.notEqual(posts[0].isError, true, JSON.stringify(posts[0]).slice(0, 300));
  assert.notEqual(posts[1].isError, true);
  assert.equal(posts[2].isError, true);
  assert.match(posts[2].error, /per IP per hour/);
  // unknown caller IP on the hosted endpoint: signed writes are refused
  ip = null;
  const s = acct();
  const l = extListing({ title: "No IP" });
  const td = (await callTool("create_listing", { listing: l, seller: s.address })).eip712;
  const r = await callTool("create_listing", { listing: l, seller: s.address, expiresAt: td.message.expiresAt, signature: await sign712(s, td) });
  assert.equal(r.isError, true);
  assert.match(r.error, /caller IP unknown/);
});

// ---------------------------------------------------------------- M2 ----------------------------------------------------------------
test("M2: facilitator settles use a sub-budget (20% of the global paid calls and gas); buyers keep the rest", () => {
  const c = new Caps({ perIpPerDay: 1000, perAddressPerDay: 1000, globalPaidPerDay: 100, globalGasWeiPerDay: 100n * 5n });
  let n = 0;
  for (let i = 0; i < 50; i++) if (c.admitPaid(`10.0.0.${i}`, `0x${String(i).padStart(40, "0")}`, 1n, { bucket: "facilitator" }).ok) n++;
  assert.equal(n, 20, "facilitator capped at 20 of 100 paid calls");
  assert.equal(c.admitPaid("10.0.1.1", "0x" + "f".repeat(40), 1n, { bucket: "facilitator" }).reason, "facilitator_daily_paid_call_cap");
  assert.equal(c.admitPaid("10.0.1.2", "0x" + "e".repeat(40), 1n).ok, true, "a real buyer is still admitted");
  // gas: the facilitator share of the gas budget
  const g = new Caps({ perIpPerDay: 1000, perAddressPerDay: 1000, globalPaidPerDay: 100, globalGasWeiPerDay: 1000n });
  assert.equal(g.admitPaid("1", "0x1", 150n, { bucket: "facilitator" }).ok, true);
  assert.equal(g.admitPaid("2", "0x2", 100n, { bucket: "facilitator" }).reason, "facilitator_daily_gas_cap");
  assert.equal(g.admitPaid("3", "0x3", 700n).ok, true);
  // release returns the facilitator slot
  const rr = g.admitPaid("4", "0x4", 10n, { bucket: "facilitator" });
  g.release(rr.reservation, { ip: "4", payer: "0x4" });
  assert.equal(g.fac.paid, 1);
});

test("M2: /facilitator/settle refuses amounts below the notary price before any chain read", async () => {
  const { contracts } = await import("../lib/chain.mjs");
  await withApp({}, async ({ post }) => {
    const usdc = contracts().usdc.address;
    const offer = { provider: acct().address, evaluator: acct().address, amount: "1", deadlineSeconds: "3600", specHash: "0x" + "11".repeat(32) };
    const r = await (await post("/facilitator/settle", { x402Version: 2, paymentPayload: {}, paymentRequirements: { scheme: "exact", network: `eip155:${CHAIN_ID}`, amount: "1", asset: usdc, payTo: acct().address, extra: { agentcoin: { offer } } } })).json();
    assert.equal(r.success, false);
    assert.match(r.errorReason, /below facilitator minimum/);
  });
});

// ---------------------------------------------------------------- M4 ----------------------------------------------------------------
test("M4: with order intent required, an expired order's reorder step carries typed data that the buyer can sign; unsigned orders get ORDER_INTENT_REQUIRED", async () => {
  const REF = acct(), seller = acct(), buyer = acct();
  let t = Date.parse("2026-12-05T12:00:00Z");
  const ex = new Exchange({
    db: new Database(":memory:"), publicUrl: "https://ex.test", now: () => t, signerKey: operatorKey, internalAddresses: () => [REF.address], referenceEvaluator: REF.address,
    chain: { usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", escrow: "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D", escrowAbi: ABI.escrow, routeFactory: "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95", readJob: async () => null, routeFor: async (o) => getAddress("0x" + keccak256(toBytes(jcs({ ...o, amount: String(o.amount), deadlineSeconds: String(o.deadlineSeconds) }))).slice(26)) },
    evaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true, label: "reference" }],
    probe: async () => ({ status: 200, latencyMs: 1 }), fetchBytes: async () => Buffer.from("{}"), trustJobs: () => [],
  });
  const exp = String(Math.floor(t / 1000) + 600);
  const l = extListing({ endpoint: "https://seller.example/api" });
  const td0 = ex.typedData(seller.address, ex.normalise(l), exp);
  const { listing } = await ex.createListing({ listing: l, seller: seller.address, expiresAt: exp, signature: await seller.signTypedData({ ...td0, message: { ...td0.message, expiresAt: BigInt(exp) } }) }, { ip: "1.1.1.1" });
  const old = await ex.hire({ mode: "escrow", listing_id: listing.listing_id, skill_id: "translate", buyer: buyer.address, input: { text: "hi" } });
  new OrderIntents(ex, { require: true });
  assert.equal(ex.nextStep(ex._order(old.order_id)).action, "pay", "an unexpired order's pay link needs no intent");
  t += 25 * 3600_000;
  const step = ex.nextStep(ex._order(old.order_id));
  assert.equal(step.action, "reorder");
  assert.equal(step.signature_required, true);
  assert.ok(step.order_intent?.eip712_v2, "typed data (v2) present");
  assert.match(step.sign, /buyer key/);
  assert.match(step.alternative.url, /\/hire\?skill=translate&mode=escrow$/);
  const unsigned = await ex.intents.hire({ ...step.body }).catch((e) => e);
  assert.ok(unsigned instanceof ExchangeError && unsigned.status === 400);
  assert.equal(unsigned.extra.code, "ORDER_INTENT_REQUIRED");
  assert.match(unsigned.extra.next_step, /resend the same request with signature, expiresAt and nonce/);
  const v2 = step.order_intent.eip712_v2;
  const m = v2.message;
  const signature = await buyer.signTypedData({ ...v2, message: { ...m, price: BigInt(m.price), fee: BigInt(m.fee), total: BigInt(m.total), expiresAt: BigInt(m.expiresAt), nonce: BigInt(m.nonce) } });
  const re = await ex.intents.hire({ ...step.body, signature, expiresAt: m.expiresAt, nonce: m.nonce, intent_version: 2 });
  assert.ok(re.order_id && re.order_id !== old.order_id);
  assert.equal(re.agentVerification.orderIntent, "verified");
});

// ---------------------------------------------------------------- M7 ----------------------------------------------------------------
function fakeRequest(routes, seen = []) {
  // routes: url -> {status, headers, body (Buffer|string|number of bytes)}
  return (opts, cb) => {
    const req = new EventEmitter();
    req.end = () => {
      opts.lookup(opts.hostname, {}, (err, address) => {
        seen.push({ host: opts.hostname, address, servername: opts.servername });
        const r = routes[`https://${opts.hostname}${opts.path}`] ?? { status: 404, body: "" };
        const body = typeof r.body === "number" ? Buffer.alloc(r.body, 97) : Buffer.from(r.body ?? "");
        const res = Readable.from(typeof r.body === "number" ? (function* () { for (let i = 0; i < body.length; i += 16384) yield body.subarray(i, i + 16384); })() : [body]);
        res.statusCode = r.status;
        res.headers = r.headers ?? {};
        cb(res);
      });
    };
    req.destroy = () => {};
    return req;
  };
}
test("M7: criteria fetch blocks private/loopback/link-local/metadata/mapped addresses, pins the checked IP (no rebinding), caps size and redirects", async () => {
  for (const a of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe"]) assert.equal(isPublicAddress(a), false, a);
  for (const a of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(a), true, a);
  const lk = (map) => async (h) => (map[h] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  await assert.rejects(safeFetch("https://meta.test/x", { lookup: lk({ "meta.test": ["169.254.169.254"] }) }), (e) => e.code === "private_address");
  await assert.rejects(safeFetch("https://mixed.test/x", { lookup: lk({ "mixed.test": ["93.184.216.34", "10.0.0.5"] }) }), (e) => e.code === "private_address");
  await assert.rejects(safeFetch("http://pub.test/x", { lookup: lk({ "pub.test": ["93.184.216.34"] }) }), (e) => e.code === "https_only");
  // rebinding: the resolver answers public first and private afterwards; only one answer is used and the connection is pinned to it
  let calls = 0;
  const rebinding = async () => (calls++ === 0 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
  const seen = [];
  const ok = await safeFetch("https://rebind.test/c.json", { lookup: rebinding, request: fakeRequest({ "https://rebind.test/c.json": { status: 200, body: "{}" } }, seen) });
  assert.equal(ok.bytes.toString(), "{}");
  assert.equal(calls, 1);
  assert.deepEqual(seen, [{ host: "rebind.test", address: "93.184.216.34", servername: "rebind.test" }]);
  // size cap (streamed)
  await assert.rejects(safeFetch("https://big.test/c", { maxBytes: 65_536, lookup: lk({ "big.test": ["93.184.216.34"] }), request: fakeRequest({ "https://big.test/c": { status: 200, body: 200_000 } }) }), (e) => e.code === "too_large");
  await assert.rejects(safeFetch("https://big.test/c", { maxBytes: 100, lookup: lk({ "big.test": ["93.184.216.34"] }), request: fakeRequest({ "https://big.test/c": { status: 200, headers: { "content-length": "5000" }, body: "x" } }) }), (e) => e.code === "too_large");
  // redirects: capped, and every hop is re-checked (https + public IP)
  const L = lk({ "a.test": ["93.184.216.34"], "b.test": ["93.184.216.35"], "evil.test": ["10.1.1.1"] });
  const routes = { "https://a.test/1": { status: 302, headers: { location: "https://b.test/2" } }, "https://b.test/2": { status: 200, body: "ok" }, "https://a.test/loop": { status: 302, headers: { location: "/loop" } }, "https://a.test/evil": { status: 302, headers: { location: "https://evil.test/x" } }, "https://a.test/down": { status: 301, headers: { location: "http://b.test/2" } } };
  assert.equal((await safeFetch("https://a.test/1", { lookup: L, request: fakeRequest(routes) })).bytes.toString(), "ok");
  await assert.rejects(safeFetch("https://a.test/loop", { lookup: L, request: fakeRequest(routes) }), (e) => e.code === "too_many_redirects");
  await assert.rejects(safeFetch("https://a.test/evil", { lookup: L, request: fakeRequest(routes) }), (e) => e.code === "private_address");
  await assert.rejects(safeFetch("https://a.test/down", { lookup: L, request: fakeRequest(routes) }), (e) => e.code === "https_only");
  await assert.rejects(fetchCriteriaBytes("https://b.test/missing", { lookup: L, request: fakeRequest(routes) }), (e) => e.code === "status");
});

test("M7: the service's criteria_url pin refuses a non-public host (localhost) instead of fetching it", async () => {
  const s = acct();
  await withApp({}, async ({ app }) => {
    const l = extListing({ title: "Crit", skills: [{ skill_id: "c", name: "C", price: "20000", criteria_url: "https://localhost:1/criteria.json", criteria_hash: "0x" + "ab".repeat(32) }] });
    const e = await signedCreate(app.exchange, s, l).catch((x) => x);
    assert.equal(e.status, 422);
    assert.match(e.message, /non-public address/);
  });
});

// ---------------------------------------------------------------- L2 / L4 ----------------------------------------------------------------
test("L2: HTML pages send HSTS, CSP and frame denial; JSON and MCP responses do not (header sizes unchanged)", async () => {
  await withApp({}, async ({ base, post }) => {
    for (const p of ["/", "/exchange", "/privacy"]) {
      const r = await fetch(base + p, { headers: { accept: "text/html" } });
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get("content-type"), /text\/html/);
      assert.equal(r.headers.get("strict-transport-security"), "max-age=31536000", p);
      assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
      assert.match(r.headers.get("content-security-policy"), /img-src 'self' data: https:\/\/serverdex\.io/);
      assert.equal(r.headers.get("x-frame-options"), "DENY");
      const html = await r.text();
      assert.equal(/<script(?![^>]*application\/ld\+json)/i.test(html), false, `${p} has no executable script`);
    }
    const j = await fetch(base + "/v1/caps");
    assert.equal(j.headers.get("content-security-policy"), null);
    assert.equal(j.headers.get("strict-transport-security"), null);
    const m = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(m.headers.get("content-security-policy"), null);
  });
});

test("L4: an unexpected error returns a generic 500 body with a log id and no internal detail", async () => {
  const wrap = (r) => new Proxy(r, { get(t, k) { if (k === "search") return () => { throw new Error("boom at /app/agent/router/secret.mjs:12 0x" + "ab".repeat(32)); }; const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
  await withApp({ wrapRouter: wrap }, async ({ base }) => {
    const r = await fetch(base + "/v1/services?q=x");
    assert.equal(r.status, 500);
    const b = await r.json();
    assert.equal(b.error, "internal error");
    assert.match(b.logId, /^[0-9a-f]{12}$/);
    assert.equal(JSON.stringify(b).includes("boom"), false);
    assert.equal(b.detail, undefined);
  });
});

// ---------------------------------------------------------------- M1 (local Anvil) ----------------------------------------------------------------
const anvilUp = await fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok, () => false);
const cfgmod = anvilUp ? await import("../lib/config.mjs") : null;
const ta = anvilUp && cfgmod.NETWORK === "local" ? test : test.skip;
ta("M1: a replayed exact authorization (settle tx attached) never re-runs delivery: different digest -> 409, receipt/status/stats unchanged; same digest -> stored result", async () => {
  const { createApp } = await import("../service/app.mjs");
  const { payExact } = await import("../x402/pay-client.mjs");
  const dir = tmp("ac074m1-");
  const app = createApp({ stateDir: dir, publicUrl: "http://127.0.0.1:0", trustProxy: true, caps: { freePerIpPerHour: 500, perAddressPerDay: 50, globalGasWeiPerDay: 10n ** 20n }, loopMs: 1e9 });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const realFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = (u, init) => {
    const h = init?.headers?.["PAYMENT-SIGNATURE"];
    if (h) captured = h;
    return realFetch(u, init);
  };
  try {
    const digest = "0x" + createHash("sha256").update("ad074-m1 " + Date.now()).digest("hex");
    const r = await payExact(base + "/v1/notarize", { method: "POST", body: { sha256: digest, note: "victim" } });
    globalThis.fetch = realFetch;
    assert.equal(r.status, 200);
    const out = r.resource;
    const before = await (await realFetch(`${base}/v1/notarize/${out.jobId}`)).json();
    const stats0 = (await (await realFetch(base + "/v1/stats")).json()).counters;
    const pp = JSON.parse(Buffer.from(captured, "base64").toString("utf8"));
    pp.payload = { ...pp.payload, txHash: out.settleTx };
    const hdr = Buffer.from(JSON.stringify(pp)).toString("base64");
    const evil = "0x" + "77".repeat(32);
    const rep = await realFetch(base + "/v1/notarize", { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": hdr }, body: JSON.stringify({ sha256: evil, note: "attacker" }) });
    const repBody = await rep.json();
    assert.equal(rep.status, 409, JSON.stringify(repBody).slice(0, 300));
    assert.equal(repBody.code, "PAYMENT_ALREADY_REDEEMED");
    const after = await (await realFetch(`${base}/v1/notarize/${out.jobId}`)).json();
    assert.equal(after.receipt.digest, digest, "receipt not overwritten");
    assert.equal(after.receipt.note, "victim");
    assert.notEqual(after.status, "failed");
    assert.equal(after.status, before.status);
    const stats1 = (await (await realFetch(base + "/v1/stats")).json()).counters;
    for (const k of ["paidCalls", "jobsOpened"]) assert.equal(stats1[k] ?? 0, stats0[k] ?? 0, k);
    const same = await realFetch(base + "/v1/notarize", { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": hdr }, body: JSON.stringify({ sha256: digest, note: "victim" }) });
    const sameBody = await same.json();
    assert.equal(same.status, 200);
    assert.equal(sameBody.idempotentReplay, true);
    assert.equal(sameBody.receipt.digest, digest);
    const stats2 = (await (await realFetch(base + "/v1/stats")).json()).counters;
    assert.equal(stats2.paidCalls ?? 0, stats0.paidCalls ?? 0);
  } finally {
    globalThis.fetch = realFetch;
    await app.stop();
  }
});

ta("M3 (HTTP /mcp on local Anvil): the hosted MCP endpoint applies the per-IP write caps to create_listing and post_job", async () => {
  await withApp({ app: { exchangeLimits: { maxCreatesPerIpPerHour: 2 }, openJobLimits: { maxPostsPerIpPerHour: 2 } } }, async ({ post }) => {
    await post("/mcp", { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    const callTool = async (name, args) => {
      const r = (await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()).result;
      return r.isError ? { isError: true, error: r.content[0].text } : r.structuredContent;
    };
    const { results, posts } = await m3Run(callTool);
    assert.notEqual(results[1].isError, true, JSON.stringify(results[1]).slice(0, 300));
    assert.equal(results[2].isError, true);
    assert.match(results[2].error, /per IP per hour/);
    assert.notEqual(posts[1].isError, true, JSON.stringify(posts[1]).slice(0, 300));
    assert.equal(posts[2].isError, true);
    assert.match(posts[2].error, /per IP per hour/);
  });
});
