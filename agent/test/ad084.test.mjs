// AD-084: the job proof names the refund tx of a job that expired / was refunded without a verdict (txs.refund + resolution).
// Offline: a stub client answers the handful of JSON-RPC reads collect() makes; no network.
import test from "node:test";
import assert from "node:assert/strict";
import { encodeEventTopics, encodeAbiParameters, parseAbi, getAddress } from "viem";
import { collect, proofBundle, evaluateChecks, resolutionOf, ESCROW_ABI, USDC_BY_CHAIN, KNOWN_REFUND_TXS } from "../lib/job-proof.mjs";

const ESCROW = getAddress("0x5555555555555555555555555555555555555555"); // not a known escrow (no KNOWN_REFUND_TXS entry unless a test adds one)
const USDC = USDC_BY_CHAIN[8453];
const CLIENT = getAddress("0x1111111111111111111111111111111111111111");
const PROVIDER = getAddress("0x2222222222222222222222222222222222222222");
const EVALUATOR = getAddress("0x3333333333333333333333333333333333333333");
const RELAYER = getAddress("0x4444444444444444444444444444444444444444");
const B0 = 61_301_651n, T0 = 1_760_000_000; // block -> timestamp: 2 s blocks
const tsOf = (b) => T0 + 2 * Number(b - B0);
const blockAt = (ts) => B0 + BigInt(Math.ceil((ts - T0) / 2));
const HEAD = 61_707_000n; // within 40 x 200-block log windows of the fund block (as with the service's Base settings)
const H = (n) => "0x" + n.toString(16).padStart(64, "0");
const ERC20 = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

function log(address, abi, eventName, args, dataTypes, dataValues, blockNumber, txHash, logIndex) {
  return { address, topics: encodeEventTopics({ abi, eventName, args }), data: dataTypes.length ? encodeAbiParameters(dataTypes, dataValues) : "0x", blockNumber, transactionHash: txHash, logIndex, transactionIndex: 0, blockHash: H(blockNumber), removed: false };
}
const L = {
  created: (id, b, tx, amount, deadline) => log(ESCROW, ESCROW_ABI, "JobCreated", { jobId: id, client: CLIENT, provider: PROVIDER }, [{ type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "bytes32" }, { type: "uint32" }], [EVALUATOR, amount, BigInt(deadline), H(7), 1], b, tx, 1),
  usdcIn: (b, tx, amount) => log(USDC, ERC20, "Transfer", { from: CLIENT, to: ESCROW }, [{ type: "uint256" }], [amount], b, tx, 0),
  usdcOut: (to, b, tx, amount, i) => log(USDC, ERC20, "Transfer", { from: ESCROW, to }, [{ type: "uint256" }], [amount], b, tx, i),
  submitted: (id, b, tx) => log(ESCROW, ESCROW_ABI, "JobSubmitted", { jobId: id, provider: PROVIDER }, [{ type: "bytes32" }], [H(9)], b, tx, 0),
  verdict: (id, b, tx, outcome, bps) => log(ESCROW, ESCROW_ABI, "Verdict", { jobId: id, evaluator: EVALUATOR }, [{ type: "uint8" }, { type: "uint16" }, { type: "bytes32" }], [outcome, bps, H(5)], b, tx, 0),
  settled: (id, b, tx, bps, i) => log(ESCROW, ESCROW_ABI, "Settled", { jobId: id }, [{ type: "uint16" }], [bps], b, tx, i),
  expired: (id, b, tx, i) => log(ESCROW, ESCROW_ABI, "JobExpired", { jobId: id }, [], [], b, tx, i),
  cancelled: (id, b, tx, i) => log(ESCROW, ESCROW_ABI, "JobCancelled", { jobId: id }, [], [], b, tx, i),
  refunded: (id, b, tx, amount, i) => log(ESCROW, ESCROW_ABI, "Refunded", { jobId: id, client: CLIENT }, [{ type: "uint256" }], [amount], b, tx, i),
  timedOut: (id, b, tx, slashed, i) => log(ESCROW, ESCROW_ABI, "VerdictTimedOut", { jobId: id, evaluator: EVALUATOR }, [{ type: "uint256" }], [slashed], b, tx, i),
};

/** Stub of the viem public client methods collect() uses. `txs`: hash -> { from, blockNumber, logs }. */
function stubClient({ job, txs, evalWindow = 3600n, challengeWindow = 600n }) {
  const calls = { getLogs: 0 };
  const allLogs = Object.values(txs).flatMap((t) => t.logs);
  return {
    calls,
    getChainId: async () => 8453,
    getBlockNumber: async () => HEAD,
    getBlock: async ({ blockNumber } = {}) => { const n = blockNumber ?? HEAD; return { number: n, timestamp: BigInt(tsOf(n)) }; },
    getCode: async () => "0x6080",
    readContract: async ({ functionName }) => {
      if (functionName === "getJob") return job;
      if (functionName === "config") return { instantThreshold: 0n, minChallengeBond: 0n, evalWindow, challengeWindow, arbitrationTimeout: 0n, challengeBondBps: 0, missedVerdictSlashBps: 0, wrongVerdictSlashBps: 0, materialDiffBps: 0, feeBps: 0, failedChallengeEvaluatorShareBps: 0, instantBondCoverBps: 0, evaluatorFeeBps: 0 };
      throw new Error("not stubbed: " + functionName);
    },
    getTransaction: async ({ hash }) => { const t = txs[hash]; if (!t) throw new Error("unknown tx"); return { from: t.from, to: ESCROW }; },
    getTransactionReceipt: async ({ hash }) => { const t = txs[hash]; if (!t) throw new Error("unknown tx"); return { status: "success", blockNumber: t.blockNumber, logs: t.logs }; },
    getLogs: async ({ event, args, fromBlock, toBlock }) => {
      calls.getLogs++;
      const topic0 = encodeEventTopics({ abi: [event], eventName: event.name })[0];
      return allLogs.filter((l) => l.topics[0] === topic0 && BigInt(l.topics[1]) === BigInt(args.jobId) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
  };
}
const jobTuple = (o) => ({ client: CLIENT, provider: PROVIDER, evaluator: EVALUATOR, configVersion: 1, state: 0, outcome: 0, accepted: true, instant: false, payoutBps: 0, deadline: 0n, submittedAt: 0n, verdictAt: 0n, disputedAt: 0n, amount: 10000n, providerBond: 0n, slashBase: 0n, specHash: H(7), deliverableHash: H(0), reasonHash: H(0), ...o });
const run = (client, hints = {}) => collect({ client, escrow: ESCROW, jobId: 1, hints, window: 200, maxCalls: 40, sourcify: false, fetchBytes: async () => { throw new Error("offline"); } });
const STATE = { Funded: 2, Submitted: 3, Completed: 4, Rejected: 5, Settled: 8, Expired: 9, Cancelled: 10 };

// job-1 style: funded 0.010 USDC, never submitted, deadline passed, relayer called claimRefund -> JobExpired + Refunded in one tx
function expiredFixture() {
  const fundB = 61_700_000n, deadline = tsOf(61_705_000n), refB = 61_705_563n;
  const fund = H(0xf1), refund = H(0xe1);
  const txs = {
    [fund]: { from: CLIENT, blockNumber: fundB, logs: [L.usdcIn(fundB, fund, 10000n), L.created(1n, fundB, fund, 10000n, deadline)] },
    [refund]: { from: RELAYER, blockNumber: refB, logs: [L.expired(1n, refB, refund, 3), L.usdcOut(CLIENT, refB, refund, 10000n, 4), L.refunded(1n, refB, refund, 10000n, 5)] },
  };
  return { txs, refund, job: jobTuple({ state: STATE.Expired, deadline: BigInt(deadline) }) };
}

test("expired + refunded (job-1 style): txs.refund names the refund tx, resolution expired_refunded, txs.settle stays null; found by log search", async () => {
  const f = expiredFixture();
  const client = stubClient(f);
  const e = await run(client);
  assert.equal(e.job.state, "Expired");
  assert.equal(e.txs.settle, null);
  assert.deepEqual(e.txs.refund, { hash: f.refund, block: "61705563", logIndex: 5, event: "Refunded", from: RELAYER, recipient: CLIENT, amount: "10000", token: USDC, trigger: "JobExpired", source: "logs" });
  assert.equal(e.resolution, "expired_refunded");
  assert.equal(e.historyUnavailable, false);
  const b = proofBundle(e);
  assert.equal(b.resolution, "expired_refunded");
  assert.equal(b.txs.refund.hash, f.refund);
  assert.equal(b.txs.settle, null);
  const c = evaluateChecks(e).find((x) => x.id === "refund");
  assert.equal(c.status, "pass");
  assert.equal(evaluateChecks(e).find((x) => x.id === "settlement").status, "skip");
});

test("expired + refunded: a refundTx hint is used without any eth_getLogs call", async () => {
  const f = expiredFixture();
  const client = stubClient(f);
  const e = await collect({ client, escrow: ESCROW, jobId: 1, hints: { refundTx: f.refund, fundTx: Object.keys(f.txs)[0] }, logs: false, sourcify: false, fetchBytes: async () => { throw new Error("offline"); } });
  assert.equal(client.calls.getLogs, 0);
  assert.equal(e.txs.refund.hash, f.refund);
  assert.equal(e.historyUnavailable, false);
});

test("expired, refund not located (logs off, no hint): resolution still from state, refund null, historyUnavailable lists refund, check fails", async () => {
  const f = expiredFixture();
  const e = await collect({ client: stubClient(f), escrow: ESCROW, jobId: 1, logs: false, sourcify: false, fetchBytes: async () => { throw new Error("offline"); } });
  assert.equal(e.txs.refund, null);
  assert.equal(e.resolution, "expired_refunded");
  assert.equal(e.historyUnavailable, true);
  assert.ok(e.historyMissing.includes("refund"));
  assert.equal(evaluateChecks(e).find((x) => x.id === "refund").status, "fail");
});

test("refunded without a verdict (submitted, evalWindow passed, timeoutRelease): verdict_timeout_refunded with the slash", async () => {
  const fundB = 61_700_000n, subB = 61_700_100n, outB = subB + 1800n + 50n; // evalWindow 3600 s = 1800 blocks
  const fund = H(0xf2), sub = H(0xa2), out = H(0xe2);
  const txs = {
    [fund]: { from: CLIENT, blockNumber: fundB, logs: [L.usdcIn(fundB, fund, 10000n), L.created(1n, fundB, fund, 10000n, tsOf(61_750_000n))] },
    [sub]: { from: PROVIDER, blockNumber: subB, logs: [L.submitted(1n, subB, sub)] },
    [out]: { from: RELAYER, blockNumber: outB, logs: [L.timedOut(1n, outB, out, 500000n, 1), L.expired(1n, outB, out, 2), L.usdcOut(CLIENT, outB, out, 10000n, 3), L.refunded(1n, outB, out, 10000n, 4)] },
  };
  const e = await run(stubClient({ txs, job: jobTuple({ state: STATE.Expired, submittedAt: BigInt(tsOf(subB)), deadline: BigInt(tsOf(61_750_000n)) }) }));
  assert.equal(e.resolution, "verdict_timeout_refunded");
  assert.equal(e.txs.verdict, null);
  assert.equal(e.txs.settle, null);
  assert.equal(e.txs.submit.hash, sub);
  assert.deepEqual(e.txs.refund, { hash: out, block: String(outB), logIndex: 4, event: "Refunded", from: RELAYER, recipient: CLIENT, amount: "10000", token: USDC, trigger: "JobExpired", source: "logs", verdictTimedOut: { evaluator: EVALUATOR, slashed: "500000" } });
  assert.equal(evaluateChecks(e).find((x) => x.id === "refund").status, "pass");
});

test("cancelled funded job (not accepted): cancelled_refunded; an Open cancel without Refunded is plain cancelled", async () => {
  const fundB = 61_700_000n, cB = 61_700_400n;
  const fund = H(0xf3), can = H(0xc3);
  const base = { [fund]: { from: CLIENT, blockNumber: fundB, logs: [L.usdcIn(fundB, fund, 10000n), L.created(1n, fundB, fund, 10000n, tsOf(61_750_000n))] } };
  let e = await run(stubClient({ txs: { ...base, [can]: { from: CLIENT, blockNumber: cB, logs: [L.cancelled(1n, cB, can, 0), L.refunded(1n, cB, can, 10000n, 2)] } }, job: jobTuple({ state: STATE.Cancelled, accepted: false }) }));
  assert.equal(e.resolution, "cancelled_refunded");
  assert.equal(e.txs.refund.trigger, "JobCancelled");
  e = await run(stubClient({ txs: { ...base, [can]: { from: CLIENT, blockNumber: cB, logs: [L.cancelled(1n, cB, can, 0)] } }, job: jobTuple({ state: STATE.Cancelled, accepted: false }) }));
  assert.equal(e.resolution, "cancelled");
  assert.equal(e.txs.refund, null);
  assert.equal(e.txs.terminal.hash, can);
  assert.equal(evaluateChecks(e).find((x) => x.id === "refund").status, "skip");
});

function settledFixture(bps) {
  const fundB = 61_700_000n, subB = 61_700_100n, vB = 61_700_200n, sB = vB + 300n + 10n;
  const fund = H(0xf4), sub = H(0xa4), ver = H(0xb4), set = H(0xd4);
  const outLogs = bps === 10000 ? [L.usdcOut(PROVIDER, sB, set, 10000n, 1), L.settled(1n, sB, set, 10000, 2)] : [L.settled(1n, sB, set, 0, 1), L.usdcOut(CLIENT, sB, set, 10000n, 2), L.refunded(1n, sB, set, 10000n, 3)];
  const txs = {
    [fund]: { from: CLIENT, blockNumber: fundB, logs: [L.usdcIn(fundB, fund, 10000n), L.created(1n, fundB, fund, 10000n, tsOf(61_750_000n))] },
    [sub]: { from: PROVIDER, blockNumber: subB, logs: [L.submitted(1n, subB, sub)] },
    [ver]: { from: EVALUATOR, blockNumber: vB, logs: [L.verdict(1n, vB, ver, bps === 10000 ? 1 : 2, bps)] },
    [set]: { from: RELAYER, blockNumber: sB, logs: outLogs },
  };
  const job = jobTuple({ state: STATE.Settled, outcome: bps === 10000 ? 1 : 2, payoutBps: bps, submittedAt: BigInt(tsOf(subB)), verdictAt: BigInt(tsOf(vB)), deadline: BigInt(tsOf(61_750_000n)), deliverableHash: H(9), reasonHash: H(5) });
  return { txs, job, hashes: { fund, sub, ver, set }, sB };
}

test("settled (unchanged): fund/submit/verdict/settle and settlement as before; resolution settled; no refund for a full payout; check ids unchanged", async () => {
  const f = settledFixture(10000);
  const e = await run(stubClient(f));
  assert.equal(e.resolution, "settled");
  assert.deepEqual(e.txs.settle, { hash: f.hashes.set, block: String(f.sB), logIndex: 2, event: "Settled", from: RELAYER });
  assert.equal(e.txs.fund.hash, f.hashes.fund); assert.equal(e.txs.submit.hash, f.hashes.sub); assert.equal(e.txs.verdict.hash, f.hashes.ver);
  assert.equal(e.txs.refund, null);
  assert.equal(e.settlement.toProvider, "10000"); assert.equal(e.settlement.toClient, "0");
  assert.deepEqual(Object.keys(e.txs), ["fund", "submit", "verdict", "settle", "refund"]);
  assert.deepEqual(evaluateChecks(e).map((c) => c.id), ["job-onchain", "spec-hash", "deliverable-hash", "payment-flow", "submit-tx", "verdict-signer", "verdict-terminal", "verdict-job-binding", "verdict-evaluator", "settlement", "evaluator-stake", "escrow-bytecode"]); // AD-086 adds three verdict checks after verdict-signer; every earlier id keeps its place
  assert.equal(evaluateChecks(e).some((c) => c.id === "refund"), false);
  assert.equal(evaluateChecks(e).find((c) => c.id === "settlement").status, "pass");
});

test("settled after a Reject verdict: the client leg is named as txs.refund inside the Settled tx (trigger Settled)", async () => {
  const f = settledFixture(0);
  const e = await run(stubClient(f));
  assert.equal(e.resolution, "settled");
  assert.equal(e.txs.settle.hash, f.hashes.set);
  assert.deepEqual(e.txs.refund, { hash: f.hashes.set, block: String(f.sB), logIndex: 3, event: "Refunded", from: RELAYER, recipient: CLIENT, amount: "10000", token: USDC, trigger: "Settled", source: "settle-tx" });
  assert.equal(e.settlement.toClient, "10000");
});

test("pending: Funded / Submitted / verdict recorded but not settled -> resolution pending, refund and settle null", async () => {
  const fundB = 61_700_000n, fund = H(0xf5);
  const txs = { [fund]: { from: CLIENT, blockNumber: fundB, logs: [L.usdcIn(fundB, fund, 10000n), L.created(1n, fundB, fund, 10000n, tsOf(61_900_000n))] } };
  for (const state of [STATE.Funded, STATE.Completed, STATE.Rejected]) {
    const e = await run(stubClient({ txs, job: jobTuple({ state }) }));
    assert.equal(e.resolution, "pending", String(state));
    assert.equal(e.txs.refund, null); assert.equal(e.txs.settle, null);
    assert.equal(evaluateChecks(e).some((c) => c.id === "refund"), false);
  }
});

test("resolutionOf covers every terminal state", () => {
  assert.equal(resolutionOf({ state: "Settled" }), "settled");
  assert.equal(resolutionOf({ state: "Expired", submittedAt: 0 }), "expired_refunded");
  assert.equal(resolutionOf({ state: "Expired", submittedAt: 5 }), "verdict_timeout_refunded");
  assert.equal(resolutionOf({ state: "Cancelled" }, { refunded: true }), "cancelled_refunded");
  assert.equal(resolutionOf({ state: "Cancelled" }), "cancelled");
  assert.equal(resolutionOf({ state: "Completed", instant: true }), "instant_released");
  assert.equal(resolutionOf({ state: "Submitted" }), "pending");
});

test("pruned history (block headers unavailable, receipts served): the proof is still built; a hinted refund tx is named with no exception", async () => {
  const f = expiredFixture();
  const client = stubClient(f);
  const gb = client.getBlock;
  client.getBlock = async (o = {}) => { if (o.blockNumber != null && o.blockNumber < 61_706_000n) throw new Error("pruned history unavailable"); return gb(o); };
  const e = await run(client, { refundTx: f.refund });
  assert.equal(e.txs.refund.hash, f.refund);
  assert.equal(e.resolution, "expired_refunded");
  const e2 = await run(client); // no hint: the log search needs pruned headers -> noted, refund null, no throw
  assert.equal(e2.txs.refund, null);
  assert.ok(e2.errors.some((m) => m.startsWith("refund lookup")), JSON.stringify(e2.errors));
});

// ---- AD-084 hint list: provenance and verification ----
const KEY = `8453:${ESCROW.toLowerCase()}`;
test("known-refund list: used when the store has no refund hash; verified from the receipt; source hint", async () => {
  const f = expiredFixture();
  KNOWN_REFUND_TXS[KEY] = { "1": f.refund };
  try {
    const client = stubClient(f);
    const e = await collect({ client, escrow: ESCROW, jobId: 1, logs: false, sourcify: false, fetchBytes: async () => { throw new Error("offline"); } });
    assert.equal(client.calls.getLogs, 0);
    assert.equal(e.txs.refund.hash, f.refund); assert.equal(e.txs.refund.source, "hint");
    assert.equal(e.refundHintRejected, undefined);
    assert.equal(evaluateChecks(e).find((c) => c.id === "refund").status, "pass");
  } finally { delete KNOWN_REFUND_TXS[KEY]; }
});

test("store hint wins over the list and is reported as source store", async () => {
  const f = expiredFixture();
  KNOWN_REFUND_TXS[KEY] = { "1": H(0xdead) };
  try {
    const e = await collect({ client: stubClient(f), escrow: ESCROW, jobId: 1, hints: { refundTx: f.refund, refundTxSource: "store" }, logs: false, sourcify: false, fetchBytes: async () => { throw new Error("offline"); } });
    assert.equal(e.txs.refund.source, "store"); assert.equal(e.refundHintRejected, undefined);
  } finally { delete KNOWN_REFUND_TXS[KEY]; }
});

test("a listed tx that fails verification is not shown as a refund: refund null, refundHintRejected, check fails with the reason", async () => {
  const f = expiredFixture();
  const bad = H(0xbad1), wrongAmt = H(0xbad2);
  f.txs[bad] = { from: RELAYER, blockNumber: 61_705_600n, logs: [L.expired(2n, 61_705_600n, bad, 0), L.refunded(2n, 61_705_600n, bad, 10000n, 1)] }; // another job's refund
  f.txs[wrongAmt] = { from: RELAYER, blockNumber: 61_705_601n, logs: [L.expired(1n, 61_705_601n, wrongAmt, 0), L.refunded(1n, 61_705_601n, wrongAmt, 9999n, 1)] };
  for (const [h, why] of [[bad, /no JobExpired\(jobId\)/], [wrongAmt, /recipient or amount differs/], [H(0x404), /not readable/]]) {
    KNOWN_REFUND_TXS[KEY] = { "1": h };
    try {
      const e = await collect({ client: stubClient(f), escrow: ESCROW, jobId: 1, logs: false, sourcify: false, fetchBytes: async () => { throw new Error("offline"); } });
      assert.equal(e.txs.refund, null);
      assert.equal(e.refundHintRejected.hash, h); assert.equal(e.refundHintRejected.source, "hint"); assert.match(e.refundHintRejected.reason, why);
      const c = evaluateChecks(e).find((x) => x.id === "refund");
      assert.equal(c.status, "fail"); assert.match(c.reason, /rejected/);
      assert.deepEqual(proofBundle(e).refundHintRejected, e.refundHintRejected);
    } finally { delete KNOWN_REFUND_TXS[KEY]; }
  }
});

test("known-refund list entries are well-formed (chainId:escrow keys, 32-byte tx hashes)", () => {
  for (const [k, m] of Object.entries(KNOWN_REFUND_TXS)) {
    assert.match(k, /^(8453|84532):0x[0-9a-f]{40}$/);
    for (const [id, h] of Object.entries(m)) { assert.match(id, /^\d+$/); assert.match(h, /^0x[0-9a-f]{64}$/); }
  }
  assert.equal(KNOWN_REFUND_TXS["8453:0xb647158de59588e1070d616bdb31459d610ce885"]["1"], "0x08e9881304a3d07865c5419c540476c0e868dde40f3adb01822eb876964493df");
});

// ---- AD-086: verdict checks (x402#4593): terminal match, job binding, evaluator identity ----
const chk = (e, id) => evaluateChecks(e).find((c) => c.id === id);
test("AD-086 settled Complete: verdict-terminal, verdict-job-binding and verdict-evaluator pass; earlier check fields are untouched", async () => {
  const f = settledFixture(10000);
  const e = await run(stubClient(f));
  const t = chk(e, "verdict-terminal"); assert.equal(t.status, "pass");
  assert.deepEqual(t.expected, { outcome: "Complete", payoutBps: 10000 }); assert.equal(t.actual.jobState, "Settled"); assert.equal(t.actual.settledPayoutBps, 10000);
  const b = chk(e, "verdict-job-binding"); assert.equal(b.status, "pass");
  assert.deepEqual(b.expected, { chainId: e.chainId, escrow: ESCROW, jobId: "1" }); assert.equal(b.actual.reasonBoundByContract, false);
  assert.match(b.claim, /msg\.sender == job\.evaluator/); assert.match(b.claim, /does not bind it to chainId, escrow or jobId/);
  const v = chk(e, "verdict-evaluator"); assert.equal(v.status, "pass"); assert.equal(v.actual.tx_from_is_evaluator, true);
  assert.equal(chk(e, "verdict-signer").status, "pass");
});

test("AD-086 settled Reject: terminal check passes with payout 0 and names the client refund tx", async () => {
  const f = settledFixture(0);
  const e = await run(stubClient(f));
  const t = chk(e, "verdict-terminal");
  assert.equal(t.status, "pass"); assert.deepEqual(t.expected, { outcome: "Reject", payoutBps: 0 }); assert.equal(t.actual.refundTx, f.hashes.set);
});

test("AD-086 polarity: a Reject verdict on a job that settled with a payout, or a Complete verdict on a Rejected job, fails verdict-terminal", async () => {
  const f = settledFixture(0);
  // job says Complete / 10000 while the Verdict event says Reject / 0
  const bad = { ...f, job: jobTuple({ ...f.job, state: STATE.Settled, outcome: 1, payoutBps: 10000, submittedAt: f.job.submittedAt, verdictAt: f.job.verdictAt, deadline: f.job.deadline, deliverableHash: H(9), reasonHash: H(5) }) };
  const e = await run(stubClient(bad));
  assert.equal(chk(e, "verdict-terminal").status, "fail");
  // Complete verdict, job in Rejected state
  const g = settledFixture(10000);
  const e2 = await run(stubClient({ ...g, job: jobTuple({ state: STATE.Rejected, outcome: 2, payoutBps: 0, submittedAt: g.job.submittedAt, verdictAt: g.job.verdictAt, deadline: g.job.deadline, deliverableHash: H(9), reasonHash: H(5) }) }));
  assert.equal(chk(e2, "verdict-terminal").status, "fail");
});

test("AD-086 evaluator identity uses the event's evaluator field: a relayed verdict tx (tx.from != evaluator) still passes verdict-evaluator, a different event evaluator fails", async () => {
  const f = settledFixture(10000);
  f.txs[f.hashes.ver].from = RELAYER; // contract evaluator / relayed call
  const e = await run(stubClient(f));
  const v = chk(e, "verdict-evaluator");
  assert.equal(v.status, "pass"); assert.equal(v.actual.tx_from_is_evaluator, false);
  assert.equal(chk(e, "verdict-signer").status, "fail"); // the older check stays as it was (tx.from)
  const g = settledFixture(10000);
  g.job = jobTuple({ ...g.job, evaluator: RELAYER, state: STATE.Settled, outcome: 1, payoutBps: 10000, submittedAt: g.job.submittedAt, verdictAt: g.job.verdictAt, deadline: g.job.deadline, deliverableHash: H(9), reasonHash: H(5) });
  assert.equal(chk(await run(stubClient(g)), "verdict-evaluator").status, "fail");
});

test("AD-086 no verdict (expired / pending): the three verdict checks are present as skip", async () => {
  const e = await run(stubClient(expiredFixture()));
  for (const id of ["verdict-terminal", "verdict-job-binding", "verdict-evaluator"]) assert.equal(chk(e, id).status, "skip", id);
});
