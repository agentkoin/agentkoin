// AD-077: features that work when the RPC refuses eth_getLogs (Base mainnet service RPC): job status / order status,
// self-verifying proofs + the verify-job Exchange seed, evaluator list + reputation. Offline unless noted (Anvil block).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { encodeEventTopics, encodeAbiParameters, getAddress } from "viem";

process.env.AGENTCOIN_JOBCACHE_DB ??= ":memory:";
const { ABI, LOG_READS } = await import("../lib/config.mjs");
const { jobHistory, expectedEvents, jobCache } = await import("../lib/protocol.mjs");
const { collect } = await import("../lib/job-proof.mjs");
const { evaluatorReputationScan } = await import("../lib/indexer.mjs");
const { Router } = await import("../router/router.mjs");
const { runSeed, seedListings, deliverableBytesOf } = await import("../exchange/seeds.mjs");
const { checkDeliverable, sha256Hex } = await import("../exchange/exchange.mjs");

const A = (n) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const ESCROW = A(0xe5c), CLIENT = A(1), PROVIDER = A(2), EVAL = A(3);
const TX = (n) => "0x" + n.toString(16).padStart(64, "0");
const c = { escrow: { address: ESCROW, abi: ABI.escrow } };

/** An escrow event log as an RPC would return it inside a receipt. */
function evLog(eventName, args, { address = ESCROW, logIndex = 0 } = {}) {
  const item = ABI.escrow.find((x) => x.type === "event" && x.name === eventName);
  const topics = encodeEventTopics({ abi: [item], eventName, args: Object.fromEntries(item.inputs.filter((i) => i.indexed).map((i) => [i.name, args[i.name]])) });
  const rest = item.inputs.filter((i) => !i.indexed);
  return { address, topics, data: encodeAbiParameters(rest, rest.map((i) => args[i.name])), logIndex };
}
const receipt = (hash, block, logs) => ({ status: "success", transactionHash: hash, blockNumber: BigInt(block), logs });
const RECEIPTS = {
  [TX(1)]: receipt(TX(1), 100, [evLog("JobCreated", { jobId: 2n, client: CLIENT, provider: PROVIDER, evaluator: EVAL, amount: 10000n, deadline: 1n, specHash: TX(9), configVersion: 1 }), evLog("JobFunded", { jobId: 2n, client: CLIENT, amount: 10000n }, { logIndex: 1 }), evLog("JobFunded", { jobId: 3n, client: CLIENT, amount: 1n }, { logIndex: 2 })]),
  [TX(2)]: receipt(TX(2), 101, [evLog("JobSubmitted", { jobId: 2n, provider: PROVIDER, deliverableHash: TX(8) })]),
  [TX(3)]: receipt(TX(3), 102, [evLog("Verdict", { jobId: 2n, evaluator: EVAL, outcome: 1, payoutBps: 10000, reasonHash: TX(7) }), evLog("Verdict", { jobId: 2n, evaluator: EVAL, outcome: 1, payoutBps: 1, reasonHash: TX(7) }, { address: A(0xbad), logIndex: 1 })]),
  [TX(4)]: receipt(TX(4), 103, [evLog("Settled", { jobId: 2n, payoutBps: 10000 })]),
};
const getReceipt = async (h) => { if (!RECEIPTS[h]) throw new Error("not found"); return RECEIPTS[h]; };
const SETTLED_JOB = { state: 8, submittedAt: 5n, verdictAt: 9n };

test("config: log reads default off only on Base mainnet; tests run with them on", () => {
  const src = readFileSync(new URL("../lib/config.mjs", import.meta.url), "utf8");
  assert.match(src, /LOG_READS = process\.env\.AGENTCOIN_LOG_READS != null \? process\.env\.AGENTCOIN_LOG_READS === "1" : NETWORK !== "base"/);
  assert.equal(LOG_READS, true);
});

test("jobHistory logs off: history comes from the receipts of saved tx hashes, only this escrow + this job, no getLogs", async () => {
  let logCalls = 0;
  const getLogs = async () => { logCalls++; throw new Error("request limit reached"); };
  const h = await jobHistory(c, 2n, "Settled", 200n, undefined, { logs: false, getLogs, getReceipt, hints: { fundTx: TX(1), submitTx: TX(2), verdictTx: TX(3), settleTx: TX(4) } });
  assert.equal(logCalls, 0);
  assert.deepEqual(h.sources, ["tx-receipts"]);
  assert.deepEqual(h.evidence.map((e) => e.event), ["JobCreated", "JobFunded", "JobSubmitted", "Verdict", "Settled"]);
  assert.ok(h.evidence.every((e) => e.txHash.startsWith("0x") && typeof e.blockNumber === "string"));
  const have = new Set(h.evidence.map((e) => e.event));
  assert.deepEqual(expectedEvents(SETTLED_JOB).filter((e) => !have.has(e)), [], "complete history");
});

test("jobHistory logs off without hints: no history, and expectedEvents names what is missing", async () => {
  const h = await jobHistory(c, 7n, "Settled", 200n, undefined, { logs: false, getReceipt });
  assert.deepEqual(h.evidence, []);
  assert.deepEqual(h.sources, []);
  assert.deepEqual(expectedEvents(SETTLED_JOB), ["JobCreated", "JobFunded", "JobSubmitted", "Verdict", "Settled"]);
  assert.deepEqual(expectedEvents({ state: 1, submittedAt: 0n, verdictAt: 0n }), ["JobCreated"]);
  assert.deepEqual(expectedEvents({ state: 10, submittedAt: 0n, verdictAt: 0n }), ["JobCreated"], "cancelled: never funded");
});

test("jobHistory logs on but refused: falls back to receipts and reports the log error", async () => {
  jobCache(":memory:");
  const getLogs = async () => { throw new Error("request limit reached"); };
  const h = await jobHistory(c, 2n, "Settled", 200n, 1n, { logs: true, getLogs, getReceipt, hints: { fundTx: TX(1), submitTx: "nope", verdictTx: TX(0xdead) } });
  assert.match(h.logReadError, /request limit reached/);
  assert.deepEqual(h.evidence.map((e) => e.event), ["JobCreated", "JobFunded"], "bad / unknown hashes are skipped");
});

test("jobStatus: history metadata wiring (history_source, history_unavailable, history_missing; logs from LOG_READS)", () => {
  const src = readFileSync(new URL("../lib/protocol.mjs", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function jobStatus"));
  assert.match(fn, /logs = LOG_READS/);
  assert.match(fn, /history_unavailable: true, history_missing: missing/);
  assert.match(fn, /history_source/);
  const app = readFileSync(new URL("../service/app.mjs", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.match(app, /const jobStatus = \(id, o = \{\}\) => \{[\s\S]{0,300}jobTxHints\(contracts\(\)\.escrow\.address[\s\S]{0,120}protocolJobStatus\(id, \{ \.\.\.o, hints \}\)/, "every service caller passes the saved tx hashes");
  assert.equal((app.match(/protocolJobStatus\(/g) ?? []).length, 1, "no caller bypasses the wrapper");
});

test("router getOrder: a failed job read is reported (state_unavailable), not a silent null", async () => {
  const fake = {
    _order: () => ({ id: "o1", mode: "escrow", job_id: "2", verdict: "complete", receipt: null }),
    o: { chain: { jobStatus: async () => { throw new Error("RPC Request failed."); } } },
    orderView: (o) => ({ orderId: o.id, mode: o.mode }),
    _orderFooter: async () => ({}),
  };
  const r = await Router.prototype.getOrder.call(fake, "o1");
  assert.equal(r.job.state_unavailable, true);
  assert.equal(r.job.history_unavailable, true);
  assert.equal(r.job.jobId, "2");
  assert.match(r.job.error, /RPC Request failed/);
  assert.equal(r.jobState, null);
});

// minimal read-only client: a settled job 2 whose events live only in the receipts of TX(1..4)
function mockClient({ getLogs } = {}) {
  const calls = [];
  const rec = (n, f) => async (...a) => { calls.push(n); return f(...a); };
  return {
    calls,
    getChainId: rec("getChainId", () => 8453),
    getBlock: rec("getBlock", ({ blockNumber } = {}) => ({ number: blockNumber ?? 200n, timestamp: 1000n + BigInt(blockNumber ?? 200n) })),
    getCode: rec("getCode", () => "0x6000"),
    getBlockNumber: rec("getBlockNumber", () => 200n),
    readContract: rec("readContract", ({ functionName }) => {
      if (functionName === "getJob") return { client: CLIENT, provider: PROVIDER, evaluator: EVAL, configVersion: 1, state: 8, outcome: 1, accepted: false, instant: false, payoutBps: 10000, deadline: 5000n, submittedAt: 1101n, verdictAt: 1102n, disputedAt: 0n, amount: 10000n, providerBond: 0n, slashBase: 0n, specHash: TX(9), deliverableHash: TX(8), reasonHash: TX(7) };
      if (functionName === "config") return { challengeWindow: 60n };
      throw new Error("unexpected " + functionName);
    }),
    getLogs: rec("getLogs", getLogs ?? (() => { throw new Error("request limit reached"); })),
    getTransactionReceipt: rec("getTransactionReceipt", ({ hash }) => getReceipt(hash)),
    getTransaction: rec("getTransaction", ({ hash }) => ({ hash, from: EVAL, to: ESCROW, input: "0x" })),
  };
}

test("collect logs:false: never calls eth_getLogs; without hints the history is reported unavailable (historyMissing)", async () => {
  const client = mockClient();
  const ev = await collect({ client, escrow: ESCROW, jobId: 2, sourcify: false, logs: false, fetchBytes: async () => null });
  assert.equal(client.calls.includes("getLogs"), false);
  assert.equal(ev.historyUnavailable, true);
  assert.ok(ev.historyMissing.includes("fund") && ev.historyMissing.includes("verdict"), JSON.stringify(ev.historyMissing));
});

test("collect logs:true with a refusing RPC: the refusal is noted, history marked unavailable, no throw", async () => {
  const client = mockClient();
  const ev = await collect({ client, escrow: ESCROW, jobId: 2, sourcify: false, logs: true, fetchBytes: async () => null });
  assert.ok(client.calls.includes("getLogs"));
  assert.equal(ev.logReadError, true);
  assert.ok(ev.errors.some((e) => /eth_getLogs: .*request limit reached/.test(e)), JSON.stringify(ev.errors));
  assert.equal(ev.historyUnavailable, true);
});

test("collect: head-block skew on a load-balanced RPC (resource not found) is retried, then read at latest", async () => {
  const client = mockClient();
  const base = client.readContract;
  let pinned = 0;
  client.readContract = async (a) => {
    if (a.functionName === "getJob" && a.blockNumber != null) { pinned++; throw new Error("Requested resource not found."); }
    return base(a);
  };
  const ev = await collect({ client, escrow: ESCROW, jobId: 2, sourcify: false, logs: false, fetchBytes: async () => null });
  assert.equal(pinned, 2);
  assert.equal(ev.exists, true);
  assert.equal(ev.readError, undefined);
  assert.ok(ev.errors.some((e) => /needed 3 attempts \(read at latest\)/.test(e)), JSON.stringify(ev.errors));
});

test("collect: getJob failing on every attempt sets readError and leaves exists undefined (never 'no such job')", async () => {
  const client = mockClient();
  const base = client.readContract;
  client.readContract = async (a) => { if (a.functionName === "getJob") throw new Error("Requested resource not found."); return base(a); };
  const ev = await collect({ client, escrow: ESCROW, jobId: 2, sourcify: false, logs: false, fetchBytes: async () => null });
  assert.equal(ev.readError, true);
  assert.equal(ev.exists, undefined);
  assert.ok(ev.errors.some((e) => /getJob: Requested resource not found/.test(e)));
});

test("verify-job + proof route: a failed chain read is PROOF_READ_FAILED (reject/refund; 503), only exists===false is 'job does not exist'", () => {
  const app = readFileSync(new URL("../service/app.mjs", import.meta.url), "utf8");
  const vj = app.slice(app.indexOf("let ev;\n              try {"), app.indexOf("const results = evaluateChecks(ev);"));
  const iRead = vj.indexOf("if (ev.readError || ev.exists === undefined || ev.evaluator?.error) return { unavailable: true, reason_code: \"PROOF_READ_FAILED\"");
  const iNo = vj.indexOf("if (ev.exists === false) return { ok: false");
  assert.ok(iRead > 0 && iNo > iRead, "read failure handled before the definitive 'job-exists' answer");
  assert.doesNotMatch(vj, /if \(!ev\.exists\) return/);
  assert.match(app, /if \(ev\.readError\) return \{ readError: true/);
  assert.match(app, /if \(proof\.readError\) return json\(res, 503, \{[^}]*reason_code: "PROOF_READ_FAILED", retryable: true/);
});

test("job-proof: service and judge-kit copies stay identical", () => {
  assert.equal(readFileSync(new URL("../lib/job-proof.mjs", import.meta.url), "utf8"), readFileSync(new URL("../../judge-kit/src/verify/job-proof.mjs", import.meta.url), "utf8"));
});

test("proof route: degraded proofs are never frozen or cached; verify-job maps failures to reason codes", () => {
  const app = readFileSync(new URL("../service/app.mjs", import.meta.url), "utf8");
  assert.match(app, /logs: LOG_READS/);
  assert.match(app, /PROOF_HISTORY_UNAVAILABLE/);
  assert.match(app, /PROOF_READ_FAILED/);
  assert.match(app, /history_unavailable/);
});

test("verify-job seed: an unbuildable proof yields an explicit failure that the reference evaluator rejects (payout 0 -> refund)", async () => {
  const listing = seedListings("https://ex.test").find((l) => l.skills[0].skill_id === "verify-job");
  const schema = listing.skills[0].deliverable_schema ?? listing.skills[0].deliverableSchema;
  assert.ok(schema?.required?.includes("checks"), "verify-job schema requires checks");
  const crit = { outputSchema: schema };
  for (const r of [{ unavailable: true, reason_code: "PROOF_HISTORY_UNAVAILABLE", detail: "fund/verdict events not located without log reads", missing: ["fund", "verdict"] }, { unavailable: true, reason_code: "PROOF_READ_FAILED", detail: "RPC Request failed." }]) {
    const d = await runSeed("verify-job", { jobId: "2", escrow: ESCROW }, { jobId: "9", escrow: ESCROW, verifyJob: async () => r });
    assert.equal(d.output.ok, false);
    assert.equal(d.output.error.reason_code, r.reason_code);
    assert.equal("checks" in d.output, false);
    const bytes = deliverableBytesOf(d);
    const v = checkDeliverable({ criteria: crit, bytes, jobId: "9", onchainDeliverableHash: sha256Hex(bytes) });
    assert.equal(v.pass, false);
    assert.equal(v.outcome, 2, "Reject");
    assert.equal(v.payoutBps, 0, "full refund to the buyer after the challenge window");
    assert.equal(v.checks.find((x) => x.id === "output-schema").status, "fail");
    assert.equal(v.checks.find((x) => x.id === "job-binding").status, "pass");
  }
  // a buildable proof still passes
  const ok = await runSeed("verify-job", { jobId: "2" }, { jobId: "9", escrow: ESCROW, verifyJob: async () => ({ ok: true, passed: 3, failed: 0, skipped: 1, results: [{ id: "spec-hash", status: "pass" }] }) });
  const b = deliverableBytesOf(ok);
  assert.equal(checkDeliverable({ criteria: crit, bytes: b, jobId: "9", onchainDeliverableHash: sha256Hex(b) }).pass, true);
});

test("evaluator reputation: logs off uses the reads scan; a failing log scan falls back to it with the error noted", async () => {
  const seen = [];
  const readsScan = async (a) => { seen.push(a); return { evaluator: a, source: "reads", counts: { verdicts: 1 } }; };
  const r1 = await evaluatorReputationScan(EVAL, { logs: false, readsScan });
  assert.equal(r1.source, "reads");
  assert.equal(r1.logReadError, undefined);
  const r2 = await evaluatorReputationScan(EVAL, { logs: true, readsScan, logScan: async () => { throw new Error("request limit reached"); } });
  assert.equal(r2.source, "reads");
  assert.match(r2.logReadError, /request limit reached/);
  const r3 = await evaluatorReputationScan(EVAL, { logs: true, readsScan, logScan: async (a) => ({ evaluator: a, source: "logs" }) });
  assert.equal(r3.source, "logs");
  assert.equal(seen.length, 2);
});

test("evaluator list: no Staked-log scan when logs are off; evaluators named on jobs are listed; discovery stated", () => {
  const app = readFileSync(new URL("../service/app.mjs", import.meta.url), "utf8");
  assert.match(app, /if \(LOG_READS && head >= from\)/);
  assert.match(app, /for \(const v of jobIndex\.values\(\)\) if \(v\.evaluator .*stakers\.add\(getAddress\(v\.evaluator\)\)/);
  assert.match(app, /stakers: \[\.\.\.new Set\(\[\.\.\.events\.keys\(\), \.\.\.stakers\]\)\]/);
  assert.match(app, /discovery: LOG_READS \?/);
  assert.doesNotMatch(app.match(/discovery: LOG_READS \?[^}]*/)[0], /AgentCoin/);
});

// ---------------- Anvil (skipped when 127.0.0.1:8545 is down) ----------------
const anvilUp = await fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok, () => false);
const t = anvilUp ? test : test.skip;

t("local: reads-only evaluator reputation and log-free job status match the log-based answers", async () => {
  const { contracts, read, publicClient } = await import("../lib/chain.mjs");
  const { jobStatus } = await import("../lib/protocol.mjs");
  const { evaluatorReputationReadsScan } = await import("../lib/indexer.mjs");
  const cc = contracts();
  const ref = getAddress(cc.d.evaluator ?? cc.d.referenceEvaluator ?? (await read(cc.escrow, "getJob", [1n]).catch(() => ({ evaluator: A(3) }))).evaluator);
  const rep = await evaluatorReputationReadsScan(ref);
  assert.equal(rep.source, "reads");
  assert.equal(rep.evaluator, ref);
  assert.equal(typeof rep.counts.jobsAssigned, "number");
  assert.equal(rep.counts.verdictsOverturned, null);
  const n = BigInt(await read(cc.escrow, "jobCount", []));
  if (n === 0n) return;
  const full = await jobStatus(n, { logs: true, fromBlock: 0n });
  const hints = {};
  for (const e of full.evidence ?? []) {
    if (e.event === "JobFunded") hints.fundTx = e.txHash;
    if (e.event === "JobSubmitted") hints.submitTx = e.txHash;
    if (e.event === "Verdict") hints.verdictTx = e.txHash;
    if (e.event === "Settled") hints.settleTx = e.txHash;
  }
  const lite = await jobStatus(n, { logs: false, hints, getReceipt: (hash) => publicClient.getTransactionReceipt({ hash }) });
  assert.equal(lite.state, full.state);
  assert.ok(lite.history_source);
  const events = (x) => (x.evidence ?? []).map((e) => e.event).filter((e) => ["JobFunded", "JobSubmitted", "Verdict", "Settled"].includes(e));
  assert.deepEqual(events(lite), events(full));
});
