// AD-076: 30-day job deadline ceiling on every route AgentKoin controls, plus the internal exposure alert (sweep H2).
// Offline (no Anvil needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, keccak256, toBytes, decodeFunctionData, encodeEventTopics, encodeAbiParameters } from "viem";
import { MAX_JOB_DEADLINE_SECONDS, DEADLINE_TOO_FAR, DeadlineTooFarError, checkDeadlineSeconds, checkDeadline, deadlineTooFarBody, deadlineRefusals, capOwnDeadlineSeconds, deadlineProblem } from "../lib/deadline-limit.mjs";
import { Exchange, ExchangeError } from "../exchange/exchange.mjs";
import { OpenJobs } from "../exchange/openjobs.mjs";
import { Router, RouterError, NETWORK_ID } from "../router/router.mjs";
import { buildService, x402Skills } from "../router/parse.mjs";
import { ExposureAlert, makeExposureWatcher, WATCH_ABI, RULES } from "../service/exposure-alert.mjs";
import { planJobs } from "../doorknock/v2/jobs.mjs";
import { ABI } from "../lib/config.mjs";
import { jcs } from "../lib/canonical.mjs";

const D30 = 30 * 86400;
const acct = () => privateKeyToAccount(generatePrivateKey());
const tmp = (p = "ac076-") => mkdtempSync(path.join(tmpdir(), p));
const operatorKey = generatePrivateKey();
const USDC_SEP = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ESCROW = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D";

function assertUniform(body, { field } = {}) {
  assert.equal(body.reason_code, DEADLINE_TOO_FAR);
  assert.equal(body.retryable, false);
  assert.equal(body.max_deadline_seconds, D30);
  assert.equal(typeof body.max_deadline, "number");
  assert.match(body.max_deadline_iso, /^\d{4}-\d\d-\d\dT/);
  assert.equal(typeof body.next_step, "string");
  assert.ok(body.next_step.length > 0);
  if (field) assert.equal(body.field, field);
  // agent-native wording: factual, no persuasion, no internal name
  assert.doesNotMatch(JSON.stringify(body), /AgentCoin|[Pp]lease|!|[Gg]uarantee/); // case-sensitive, like the deploy name check
}

// ---------------------------------------------------------------- lib ----------------------------------------------------------------
test("AD-076 lib: 30 days exactly is accepted, 30 days + 1 s is refused with the uniform DEADLINE_TOO_FAR body", () => {
  assert.equal(MAX_JOB_DEADLINE_SECONDS, 2_592_000);
  const nowS = 1_800_000_000;
  assert.equal(checkDeadlineSeconds(D30, { nowS }), D30);
  assert.equal(checkDeadline(nowS + D30, { nowS }), nowS + D30);
  const before = deadlineRefusals();
  const e = (() => { try { checkDeadlineSeconds(D30 + 1, { nowS }); } catch (x) { return x; } })();
  assert.ok(e instanceof DeadlineTooFarError);
  assert.equal(e.status, 400);
  assertUniform(e.extra, { field: "deadlineSeconds" });
  assert.equal(e.extra.max_deadline, nowS + D30);
  assert.equal(e.extra.requested_seconds, D30 + 1);
  assert.equal(e.extra.requested_deadline, nowS + D30 + 1);
  assert.match(e.extra.next_step, /deadlineSeconds <= 2592000/);
  const e2 = (() => { try { checkDeadline(nowS + D30 + 1, { nowS, field: "deadline" }); } catch (x) { return x; } })();
  assertUniform(e2.extra, { field: "deadline" });
  assert.match(e2.extra.next_step, new RegExp(`deadline <= ${nowS + D30}`));
  assert.equal(deadlineRefusals(), before + 2, "refusals are counted");
  assert.equal(deadlineProblem(nowS + D30, { nowS }), null);
  assertUniform(deadlineProblem(nowS + D30 + 1, { nowS }));
  assertUniform(deadlineTooFarBody({ requestedSeconds: 10 * 365 * 86400 }));
});

test("AD-076 lib: our own configured deadlines are capped at 30 days with one log line (never thrown)", () => {
  const logs = [];
  assert.equal(capOwnDeadlineSeconds(3600, "X", (l) => logs.push(l)), 3600);
  assert.equal(capOwnDeadlineSeconds(D30 + 5, "X", (l) => logs.push(l)), D30);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].evt, "deadline-config-capped");
});

// ---------------------------------------------------------------- Exchange ----------------------------------------------------------------
function mkExchange(t0 = Date.parse("2026-12-05T12:00:00Z")) {
  const REF = acct();
  let t = t0;
  const ex = new Exchange({
    db: new Database(":memory:"), publicUrl: "https://ex.test", now: () => t, signerKey: operatorKey, internalAddresses: () => [REF.address], referenceEvaluator: REF.address,
    chain: { usdc: USDC_SEP, escrow: ESCROW, escrowAbi: ABI.escrow, routeFactory: "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95", readJob: async () => null, routeFor: async (o) => getAddress("0x" + keccak256(toBytes(jcs({ ...o, amount: String(o.amount), deadlineSeconds: String(o.deadlineSeconds) }))).slice(26)) },
    evaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true, label: "reference" }],
    probe: async () => ({ status: 200, latencyMs: 1 }), fetchBytes: async () => Buffer.from("{}"), trustJobs: () => [],
    limits: { maxSlaSeconds: 365 * 86400 }, // a looser configured limit is still bounded by the 30-day ceiling
  });
  return { ex, now: () => t, REF };
}
const listing = (sla) => ({ title: "Translate", description: "translate text", endpoint: "https://seller.example/api", protocols: ["http"], skills: [{ skill_id: "translate", name: "Translate", price: "20000", sla_seconds: sla }] });
async function create(ex, who, l, t) {
  const exp = String(Math.floor(t / 1000) + 600);
  const td = ex.typedData(who.address, ex.normalise(l), exp);
  const signature = await who.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(exp) } });
  return ex.createListing({ listing: l, seller: who.address, expiresAt: exp, signature }, { ip: "1.1.1.1" });
}

test("AD-076 Exchange: listing sla_seconds 30 d + 1 s refused (DEADLINE_TOO_FAR) even with a looser configured limit; exactly 30 d hires with deadline = now + 30 d", async () => {
  const { ex, now } = mkExchange();
  assert.equal(ex.limits.maxSlaSeconds, D30);
  const e = (() => { try { ex.normalise(listing(D30 + 1)); } catch (x) { return x; } })();
  assert.ok(e instanceof ExchangeError);
  assert.equal(e.status, 400);
  assertUniform(e.extra, { field: "skills[0].sla_seconds" });
  const seller = acct(), buyer = acct();
  const { listing: l } = await create(ex, seller, listing(D30), now());
  const o = await ex.hire({ mode: "escrow", listing_id: l.listing_id, skill_id: "translate", buyer: buyer.address, input: { text: "hi" } });
  const tx = (o.payment?.transactions ?? o.transactions).find((x) => /createAndFundFor/.test(x.label));
  const dec = decodeFunctionData({ abi: ABI.escrow, data: tx.data });
  assert.equal(dec.args[4], BigInt(Math.floor(now() / 1000) + D30));
});

test("AD-076 Exchange: stored rows past 30 days (listing skill or order) are refused when an offer is built", () => {
  const { ex } = mkExchange();
  const r = { id: "xl_1", seller: acct().address, doc: { payTo: null } };
  const e = (() => { try { ex.offer(r, { skill_id: "s", price: "1", sla_seconds: D30 + 1, criteria_hash: "0x" + "11".repeat(32) }, acct().address); } catch (x) { return x; } })();
  assert.ok(e instanceof ExchangeError);
  assertUniform(e.extra, { field: "sla_seconds" });
  const e2 = (() => { try { ex.orderOffer({ listing_id: "oj_x", seller: acct().address, evaluator: acct().address, amount: "1", deadline_seconds: 400 * 86400, spec_hash: "0x" + "11".repeat(32) }); } catch (x) { return x; } })();
  assert.ok(e2 instanceof ExchangeError);
  assertUniform(e2.extra, { field: "deadline_seconds" });
});

test("AD-076 Exchange post_job: job.sla_seconds 30 d + 1 s refused with DEADLINE_TOO_FAR; 30 d accepted", () => {
  const { ex } = mkExchange();
  const oj = new OpenJobs(ex, {});
  const job = (sla) => ({ title: "Task", category: "translation", budget: "50000", sla_seconds: sla, input: { text: "hi" } });
  const e = (() => { try { oj.normalise(job(D30 + 1)); } catch (x) { return x; } })();
  assert.ok(e instanceof ExchangeError);
  assertUniform(e.extra, { field: "job.sla_seconds" });
  assert.equal(oj.normalise(job(D30)).sla_seconds, D30);
});

// ---------------------------------------------------------------- Router orders ----------------------------------------------------------------
test("AD-076 router /v1/orders escrow: deadlineSeconds 30 d + 1 s refused (no silent clamp); exactly 30 d -> deadline now + 30 d", async () => {
  const d = tmp();
  const f = path.join(d, "seed.json.gz");
  writeFileSync(f, gzipSync(JSON.stringify({ v: "agentcoin-index-seed/0.1", builtAt: "2026-11-01T00:00:00Z", inputs: { test: true }, counts: {}, services: [] })));
  const t = Date.parse("2026-12-05T12:00:00Z");
  const PROVIDER = acct().address, EVAL = acct().address, buyer = acct().address;
  const r = new Router({ dbFile: path.join(d, "r.sqlite"), publicUrl: "https://ac.test", seedFile: f, optOutFiles: [], signerKey: operatorKey, now: () => t, chain: { usdc: USDC_SEP, escrow: ESCROW, escrowAbi: ABI.escrow, evaluator: EVAL, readJob: async () => null }, fetchDoc: async () => ({ status: 404 }), agentcoinAddresses: [] });
  r.importSeed();
  const SPEC = keccak256(toBytes("spec"));
  const seed = buildService({ protocol: "x402", host: "ac.test", name: "notary", skills: x402Skills([{ resource: "https://ac.test/v1/notarize", type: "http", accepts: [{ scheme: "exact", network: NETWORK_ID, asset: USDC_SEP, amount: "10000", payTo: PROVIDER }], description: "notary" }]), source: { kind: "agentcoin-operated" } });
  r.registerSeed(seed, { liveQuote: async () => ({ scheme: "exact", network: NETWORK_ID, asset: USDC_SEP, amount: "10000", payTo: PROVIDER }), escrow: { provider: PROVIDER, evaluator: EVAL, specHash: SPEC } });
  const e = await r.placeOrder({ serviceId: seed.id, mode: "escrow", buyer, deadlineSeconds: D30 + 1 }).catch((x) => x);
  assert.ok(e instanceof RouterError, String(e));
  assert.equal(e.status, 400);
  assertUniform(e.extra, { field: "deadlineSeconds" });
  const o = await r.placeOrder({ serviceId: seed.id, mode: "escrow", buyer, deadlineSeconds: D30 });
  const dec = decodeFunctionData({ abi: ABI.escrow, data: o.transactions[1].data });
  const nowS = Math.floor((r.now?.() ?? t) / 1000);
  assert.ok(dec.args[4] <= BigInt(nowS + D30) && dec.args[4] >= BigInt(nowS + D30 - 5));
  r.close();
});

// ---------------------------------------------------------------- MCP open_job ----------------------------------------------------------------
test("AD-076 MCP open_job: deadlineSeconds 30 d + 1 s refused before any chain read (status 400, uniform fields)", async () => {
  const { openJob } = await import("../mcp/tools.mjs");
  const e = await openJob({ client: acct().address, provider: acct().address, evaluator: acct().address, amount: "1", deadlineSeconds: D30 + 1, spec: "x" }).catch((x) => x);
  assert.ok(e instanceof DeadlineTooFarError, String(e));
  assert.equal(e.status, 400);
  assertUniform(e.extra, { field: "deadlineSeconds" });
});

// ---------------------------------------------------------------- service: facilitator + /v1/stats ----------------------------------------------------------------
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
    ...(over ?? {}),
  });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (p, b) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  try {
    await fn({ app, base, post, d });
  } finally {
    await app.stop();
  }
}

test("AD-076 facilitator verify/settle: an offer with deadlineSeconds 30 d + 1 s is refused (DEADLINE_TOO_FAR) before any chain read or relayed tx", async () => {
  await withApp({}, async ({ post }) => {
    const offer = (ds) => ({ provider: acct().address, evaluator: acct().address, amount: "20000", deadlineSeconds: ds, specHash: "0x" + "62".repeat(32) });
    const req = (ds) => ({ scheme: "exact", network: "eip155:31337", amount: "20000", asset: USDC_SEP, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { agentcoin: { offer: offer(ds) } } });
    for (const p of ["/facilitator/verify", "/facilitator/settle"]) {
      const r = await post(p, { x402Version: 2, paymentPayload: {}, paymentRequirements: req(D30 + 1) });
      assert.equal(r.status, 200);
      const b = await r.json();
      assert.match(b.invalidReason ?? b.errorReason, /^DEADLINE_TOO_FAR/);
      assertUniform(b, { field: "paymentRequirements.extra.agentcoin.offer.deadlineSeconds" });
      if (p.endsWith("settle")) assert.equal(b.success, false);
    }
    const ok = await (await post("/facilitator/verify", { x402Version: 2, paymentPayload: {}, paymentRequirements: req(D30) })).json();
    assert.notEqual(ok.reason_code, DEADLINE_TOO_FAR, "exactly 30 days passes the deadline check (later checks may still refuse)");
  });
});

test("AD-076 /v1/stats: deadlineTooFarRefusals + exposureWatch counts only (no addresses, no job ids)", async () => {
  const d = tmp();
  const alert = new ExposureAlert({ file: path.join(d, "a.jsonl"), stateFile: null, isKnown: () => false, getJob: async () => ({ deadline: 2_000_000_000n, evaluator: acct().address }), exposureCap: async () => 50_000_000n });
  const client = acct().address;
  await alert.onJobFunded({ jobId: 7n, client, amount: 50_000_000n, blockTimestamp: 1_800_000_000, txHash: "0x" + "aa".repeat(32), logIndex: 1 });
  await withApp({ exposureAlertInstance: alert, exposureWatch: false }, async ({ base }) => {
    const s = await (await fetch(base + "/v1/stats")).json();
    assert.equal(typeof s.deadlineTooFarRefusals, "number");
    assert.equal(s.exposureWatch.enabled, false);
    assert.equal(s.exposureWatch.alerts, 1);
    assert.equal(s.exposureWatch.farDeadlineUnknownClient, 1);
    const txt = JSON.stringify(s.exposureWatch);
    assert.doesNotMatch(txt, /0x[0-9a-fA-F]{40}/);
    assert.ok(!JSON.stringify(s).toLowerCase().includes(client.toLowerCase()), "client address is not in public stats");
  });
});

// ---------------------------------------------------------------- exposure alert (simulated events) ----------------------------------------------------------------
function mkAlert(o = {}) {
  const d = tmp();
  const jobs = new Map();
  const caps = new Map();
  const known = new Set((o.known ?? []).map((a) => a.toLowerCase()));
  const alert = new ExposureAlert({
    file: path.join(d, "exposure-alerts.jsonl"), stateFile: path.join(d, "exposure-watch.json"),
    isKnown: (a) => known.has(a), getJob: async (id) => jobs.get(String(id)), exposureCap: async (ev) => caps.get(ev.toLowerCase()) ?? 0n, now: () => Date.parse("2026-12-05T20:00:00Z"),
  });
  return { alert, jobs, caps, d };
}
const H = (n) => "0x" + n.toString(16).padStart(64, "0");

test("AD-076 alert R1: unknown client with deadline > 7 d after funding is flagged; exactly 7 d, known clients and repeats are not", async () => {
  const ours = acct().address, stranger = acct().address, ev = acct().address;
  const { alert, jobs, d } = mkAlert({ known: [ours] });
  const T = 1_800_000_000;
  jobs.set("1", { deadline: BigInt(T + 7 * 86400), evaluator: ev });
  jobs.set("2", { deadline: BigInt(T + 7 * 86400 + 1), evaluator: ev });
  jobs.set("3", { deadline: BigInt(T + 365 * 86400), evaluator: ev });
  assert.equal(await alert.onJobFunded({ jobId: 1n, client: stranger, amount: 1n, blockTimestamp: T, txHash: H(1), logIndex: 0 }), null, "exactly 7 d: no alert");
  const a2 = await alert.onJobFunded({ jobId: 2n, client: stranger, amount: 50_000_000n, blockTimestamp: T, txHash: H(2), logIndex: 0 });
  assert.equal(a2.rule, RULES.far);
  assert.equal(a2.secondsAfterFunding, 7 * 86400 + 1);
  assert.equal(await alert.onJobFunded({ jobId: 2n, client: stranger, amount: 50_000_000n, blockTimestamp: T, txHash: H(2), logIndex: 0 }), null, "same log twice: counted once");
  assert.equal(await alert.onJobFunded({ jobId: 3n, client: ours, amount: 1n, blockTimestamp: T, txHash: H(3), logIndex: 0 }), null, "our own wallet: no alert");
  const s = alert.snapshot();
  assert.equal(s.jobFundedSeen, 3);
  assert.equal(s.alerts, 1);
  assert.equal(s.farDeadlineUnknownClient, 1);
  const lines = readFileSync(path.join(d, "exposure-alerts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].client, stranger, "the internal file keeps the address for follow-up");
  assert.equal(lines[0].jobId, "2");
});

test("AD-076 alert R2: a lock that takes an evaluator above 50% of its stake-covered exposure is flagged; exactly 50% is not", async () => {
  const ev = acct().address;
  const { alert, caps } = mkAlert();
  caps.set(ev.toLowerCase(), 50_000_000n); // 10 USDC stake x 5
  assert.equal(await alert.onExposureLocked({ evaluator: ev, jobId: 1n, amount: 25_000_000n, totalExposure: 25_000_000n, txHash: H(10), logIndex: 0 }), null, "exactly 50%: no alert");
  const a = await alert.onExposureLocked({ evaluator: ev, jobId: 2n, amount: 1n, totalExposure: 25_000_001n, txHash: H(11), logIndex: 0 });
  assert.equal(a.rule, RULES.half);
  assert.equal(a.exposureBefore, "25000000");
  assert.equal(a.stakeCoveredExposure, "50000000");
  assert.equal(alert.snapshot().evaluatorExposureOverHalf, 1);
  // cap read failure: counted as a read error, no alert, no throw
  const { alert: a2 } = mkAlert();
  a2.exposureCap = async () => { throw new Error("rpc down"); };
  assert.equal(await a2.onExposureLocked({ evaluator: ev, jobId: 3n, amount: 1n, totalExposure: 49_000_000n, txHash: H(12), logIndex: 0 }), null);
  assert.equal(a2.snapshot().readErrors, 1);
});

function rawLog(eventName, args, data, { address, blockNumber, logIndex, txHash }) {
  const topics = encodeEventTopics({ abi: WATCH_ABI, eventName, args });
  return { address, topics, data, blockNumber: BigInt(blockNumber), logIndex, transactionHash: txHash, blockHash: H(blockNumber), transactionIndex: 0, removed: false };
}

test("AD-076 watcher: simulated JobFunded + ExposureLocked logs -> both rules fire once, cursor advances and persists, no writes anywhere else", async () => {
  const stranger = acct().address, ev = acct().address;
  const ESC = acct().address, REG = acct().address;
  const { alert, jobs, caps, d } = mkAlert();
  caps.set(ev.toLowerCase(), 50_000_000n);
  const T = 1_800_000_000;
  jobs.set("5", { deadline: BigInt(T + 10 * 365 * 86400), evaluator: ev });
  const logs = {
    [ESC]: [rawLog("JobFunded", { jobId: 5n, client: stranger }, encodeAbiParameters([{ type: "uint256" }], [50_000_000n]), { address: ESC, blockNumber: 105, logIndex: 3, txHash: H(500) })],
    [REG]: [rawLog("ExposureLocked", { evaluator: ev, jobId: 5n }, encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [50_000_000n, 50_000_000n]), { address: REG, blockNumber: 105, logIndex: 2, txHash: H(500) })],
  };
  const calls = [];
  const w = makeExposureWatcher({
    alert, escrow: ESC, registry: REG, confirmations: 2n, lookbackBlocks: 10n, maxBlocksPerTick: 100n,
    getBlockNumber: async () => 112n, getBlockTimestamp: async () => BigInt(T),
    getLogs: async (a, from, to) => { calls.push([a, from, to]); return (logs[a] ?? []).filter((l) => l.blockNumber >= from && l.blockNumber <= to); },
  });
  const r1 = await w.tick();
  assert.deepEqual([r1.from, r1.to, r1.events, r1.alerts], ["101", "110", 2, 2]);
  assert.deepEqual(calls.map((c) => c[0]).sort(), [ESC, REG].sort(), "reads only the escrow and registry logs");
  const s = alert.snapshot();
  assert.equal(s.farDeadlineUnknownClient, 1);
  assert.equal(s.evaluatorExposureOverHalf, 1);
  assert.equal(s.cursorBlock, "110");
  const st = JSON.parse(readFileSync(path.join(d, "exposure-watch.json"), "utf8"));
  assert.equal(st.cursor, "110");
  // next tick: nothing new below head - confirmations
  const r2 = await w.tick();
  assert.equal(r2.events, 0);
  // restart from the state file: same cursor, counters kept, old logs not re-alerted
  const again = new ExposureAlert({ file: alert.file, stateFile: path.join(d, "exposure-watch.json"), isKnown: () => false, getJob: async (id) => jobs.get(String(id)), exposureCap: async () => 50_000_000n });
  assert.equal(again.snapshot().alerts, 2);
  assert.equal(again.state.cursor, "110");
  assert.ok(existsSync(alert.file));
});

// ---------------------------------------------------------------- our own job creators ----------------------------------------------------------------
test("AD-076 own jobs: doorknock v2 job plan refuses a deadline over 30 days", () => {
  const prov = acct().address, ev = acct().address;
  const approvedJobs = [{ ref: "a", jobRef: "job-a", amountAtomic: "100000", evaluator: ev, deadlineSeconds: D30 + 1, specHash: "0x" + "11".repeat(32) }, { ref: "b", jobRef: "job-b", amountAtomic: "100000", evaluator: ev, deadlineSeconds: 86400, specHash: "0x" + "11".repeat(32) }];
  const { plan, refused } = planJobs({ acceptances: [{ ref: "a", jobRef: "job-a", provider: prov }, { ref: "b", jobRef: "job-b", provider: prov }], approvedJobs, opened: [] });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].ref, "b");
  assert.match(refused.find((x) => x.ref === "a").reason, /^DEADLINE_TOO_FAR/);
});

// ---------------------------------------------------------------- notary agentcoin-escrow (needs local Anvil) ----------------------------------------------------------------
const anvilUp = await fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok, () => false);
const cfgmod = anvilUp ? await import("../lib/config.mjs") : null;
const ta = anvilUp && cfgmod.NETWORK === "local" ? test : test.skip;

ta("AD-076 notary agentcoin-escrow (Anvil): a self-opened job with deadline now + 30 d + 1 h is not accepted as payment (402 + DEADLINE_TOO_FAR); now + 1 h passes the deadline check", async () => {
  const { createApp } = await import("../service/app.mjs");
  const chain = await import("../lib/chain.mjs");
  const c = chain.contracts();
  const client = chain.wallet(cfgmod.ANVIL_KEYS.client);
  const d = tmp();
  const app = createApp({ stateDir: d, publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 5000 } });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const pr = await (await fetch(base + "/v1/notarize", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    const acc = pr.accepts.find((a) => a.scheme === "agentcoin-escrow");
    assert.ok(acc, "agentcoin-escrow entry");
    const open = async (secondsAhead) => {
      const blk = await chain.publicClient.getBlock();
      await chain.send(client, c.usdc, "approve", [c.escrow.address, BigInt(acc.amount)]);
      const r = await chain.send(client, c.escrow, "createAndFund", [getAddress(acc.payTo), getAddress(acc.extra.evaluator), BigInt(acc.amount), blk.timestamp + BigInt(secondsAhead), acc.extra.specHash]);
      const rc = await chain.publicClient.getTransactionReceipt({ hash: r.hash });
      const { parseEventLogs } = await import("viem");
      const ev = parseEventLogs({ abi: ABI.escrow, logs: rc.logs, eventName: "JobCreated" })[0];
      return { jobId: String(ev.args.jobId), txHash: r.hash };
    };
    const pay = (p) => fetch(base + "/v1/notarize", { method: "POST", headers: { "content-type": "application/json", "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: acc, payload: p })).toString("base64") }, body: JSON.stringify({ sha256: "0x" + "76".repeat(32) }) });
    const far = await open(D30 + 3600);
    const r = await pay(far);
    assert.equal(r.status, 402);
    const b = await r.json();
    assert.match(b.error, /^DEADLINE_TOO_FAR/);
    assertUniform(b, { field: "job.deadline" });
    const near = await open(3600);
    const r2 = await pay(near);
    const b2 = await r2.json().catch(() => ({}));
    assert.notEqual(b2.reason_code, DEADLINE_TOO_FAR, `near job: ${r2.status} ${JSON.stringify(b2).slice(0, 200)}`);
  } finally {
    await app.stop();
  }
});
