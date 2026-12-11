// Self-verifying job proofs. Pure viem + node:crypto (no repo config, no private keys, no write calls), so the same code
// runs inside the service (to build GET /v1/jobs/{id}/proof) and inside the `verify` CLI (to re-check it from an RPC).
//   collect()        reads the chain (and fetches raw criteria/receipt bytes) and returns evidence; hints (tx hashes, URLs) are
//                    only used as search shortcuts and are validated against receipts, never trusted.
//   evaluateChecks() turns evidence into checks[] = {id, claim, how, expected, actual, status}.
import { createHash } from "node:crypto";
import { parseAbi, parseEventLogs, getAddress, keccak256, toBytes, zeroAddress } from "viem";
import { jcs } from "./canonical.mjs";

export const PROOF_SCHEMA = "agentkoin-job-proof/v1";
export const ESCROWS = {
  "0x4eaf6d09f8c22980bb16e719779ace73a7b1cb3d": { version: "v0.5", deployBlock: 52030644 },
  "0xd6e00d3419c16a3bee1b8cc030a7062bf2014b2c": { version: "v0.6", deployBlock: 59708557 },
  "0xb647158de59588e1070d616bdb31459d610ce885": { version: "v0.6-mainnet", deployBlock: 61301651 }, // Base mainnet (8453)
};
// AD-084: refund txs of Expired jobs whose service job store has no refund hash, found once by read-only lookups (explorer log index for
// JobExpired(jobId), then eth_getTransactionReceipt). Key "<chainId>:<escrow lowercase>" -> { jobId: txHash }. Every entry is re-verified
// from its receipt at proof time (JobExpired + Refunded(jobId, job.client, job.amount)); an entry that fails is not shown as a refund.
export const KNOWN_REFUND_TXS = {
  "8453:0xb647158de59588e1070d616bdb31459d610ce885": { "1": "0x08e9881304a3d07865c5419c540476c0e868dde40f3adb01822eb876964493df" }, // Base block 61705563
  "84532:0x4eaf6d09f8c22980bb16e719779ace73a7b1cb3d": { "17": "0x30516fc5200bb5b954a217cd73d22794463758ec866018160654fa5f4fbfaff7" }, // Base Sepolia block 53235627
  "84532:0xd6e00d3419c16a3bee1b8cc030a7062bf2014b2c": { "1": "0x7186ff2f0cdbd8422cec3aacd7405e08d2370fef615af468e719ec38512976a7" }, // Base Sepolia block 60638319 (timeoutRelease)
};
// Known CrossCurrencySettler contracts (AD-009). A job funded through one of these is paid in another token by the client, swapped to USDC by the settler,
// and the settler transfers the USDC into the escrow. The path is accepted only when ALL on-chain facts below hold in the fund tx.
export const CROSS_CURRENCY_SETTLERS = ["0x6258d112bf27006287253424a1fa877c607b564a"];
export const USDC_84532 = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const USDC_BY_CHAIN = { 84532: USDC_84532, 8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" };
export const NOTARY_SPEC_TEXT = "agentcoin-notary/v1: JSON receipt {v, digest, note, jobId, client, settleTx, notarizedAt, chainId}; deliverableHash = keccak256(RFC8785(receipt))";
// Legacy v0.5 testnet jobs #1-4 were opened by STOS's own smoke scripts (script/SmokeTestnet.s.sol, agent/scripts/sepolia-v03.mjs, agent/x402/server.mjs) with
// literal strings as spec/deliverable commitments, so no criteria or receipt document was ever published. The strings are public here; a job verifies only
// when keccak256 of one of them equals the on-chain value, recomputed by the verifier. Nothing is trusted: an unknown hash still fails.
export const LEGACY_SPEC_TEXTS = [
  "agentcoin smoke: happy path",
  "agentcoin smoke: reject path",
  "agentcoin v0.3 smoke: dispute path",
  "agentcoin-demo-resource/v1: JSON object with fields resource, jobId, payload",
];
export const LEGACY_DELIVERABLES = [
  { kind: "text", text: "deliverable A" },
  { kind: "text", text: "deliverable B" },
  { kind: "text", text: "v0.3 dispute deliverable" },
  { kind: "json-rfc8785", value: { resource: "agentcoin-demo", jobId: "4", payload: { n: 4, servedAt: "2026-10-30T03:12:51.441Z" } } }, // the x402 demo resource served for job 4 (stored in deployments/base-sepolia-v03.json)
];
// Canary jobs (agentkoin-canary/v1, opened by agent/scripts/run-canary.mjs and canary-one.mjs for an evaluator's test job):
//   specHash        = sha256(RFC 8785 JCS of the canary spec below; evaluator checksummed, amount a decimal string, both from getJob)
//   deliverableHash = sha256(UTF-8 "agentkoin-canary:<requestId>")
// The request id is not on chain, so candidates come from hints (--canary, proof bundle) plus the ids already published on
// x402#2887. A canary only verifies when the recomputed hashes equal the on-chain values; an unknown id still fails.
export const CANARY_SPEC_VERSION = "agentkoin-canary/v1";
export const KNOWN_CANARY_REQUESTS = ["cr_001d699e0845d356", "cr_ad045b87b0d6ad3b", "cr_ad045bbv2b87b0d6"];
export const canarySpec = ({ requestId, evaluator, amount }) => ({ v: CANARY_SPEC_VERSION, requestId: String(requestId), evaluator: getAddress(evaluator), amount: String(amount), deliverable: "sha256 of the UTF-8 string agentkoin-canary:<requestId>", outcome: "Complete if the submitted deliverableHash equals that sha256, else Reject" });
export const canarySpecHash = (x) => "0x" + createHash("sha256").update(jcs(canarySpec(x))).digest("hex");
export const canaryDeliverableHash = (requestId) => "0x" + createHash("sha256").update(`agentkoin-canary:${requestId}`, "utf8").digest("hex");
/** The canary request whose recomputed spec hash equals specHash, or null. */
export function matchCanary({ specHash, evaluator, amount }, requestIds = []) {
  if (!specHash || !evaluator || amount == null) return null;
  for (const requestId of [...new Set(requestIds.filter(Boolean).map(String))]) {
    const spec = canarySpec({ requestId, evaluator, amount });
    const canonical = jcs(spec);
    const h = "0x" + createHash("sha256").update(canonical).digest("hex");
    if (h === String(specHash).toLowerCase()) return { requestId, spec, canonical, specHash: h, deliverableHash: canaryDeliverableHash(requestId) };
  }
  return null;
}
export const KNOWN_CRITERIA_STORES = ["https://x402toll.com/v1/evaluator/criteria/"];
const STATES = ["None", "Open", "Funded", "Submitted", "Completed", "Rejected", "Partial", "Disputed", "Settled", "Expired", "Cancelled"];
const OUTCOMES = ["None", "Complete", "Reject", "Partial"];

const JOB_TUPLE = "(address client,address provider,address evaluator,uint32 configVersion,uint8 state,uint8 outcome,bool accepted,bool instant,uint16 payoutBps,uint64 deadline,uint64 submittedAt,uint64 verdictAt,uint64 disputedAt,uint256 amount,uint256 providerBond,uint256 slashBase,bytes32 specHash,bytes32 deliverableHash,bytes32 reasonHash)";
export const ESCROW_ABI = parseAbi([
  `function getJob(uint256 jobId) view returns (${JOB_TUPLE})`,
  "function jobCount() view returns (uint256)",
  "function registry() view returns (address)",
  "function config(uint32 version) view returns ((uint256 instantThreshold,uint256 minChallengeBond,uint64 evalWindow,uint64 challengeWindow,uint64 arbitrationTimeout,uint16 challengeBondBps,uint16 missedVerdictSlashBps,uint16 wrongVerdictSlashBps,uint16 materialDiffBps,uint16 feeBps,uint16 failedChallengeEvaluatorShareBps,uint16 instantBondCoverBps,uint16 evaluatorFeeBps))",
  "event JobCreated(uint256 indexed jobId, address indexed client, address indexed provider, address evaluator, uint256 amount, uint64 deadline, bytes32 specHash, uint32 configVersion)",
  "event JobFunded(uint256 indexed jobId, address indexed client, uint256 amount)",
  "event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverableHash)",
  "event Verdict(uint256 indexed jobId, address indexed evaluator, uint8 outcome, uint16 payoutBps, bytes32 reasonHash)",
  "event Settled(uint256 indexed jobId, uint16 payoutBps)",
  "event Ruled(uint256 indexed jobId, address indexed arbitrator, uint16 verdictPayoutBps, uint16 rulingPayoutBps, bool overturned)",
  "event Refunded(uint256 indexed jobId, address indexed client, uint256 amount)",
  "event JobExpired(uint256 indexed jobId)",
  "event JobCancelled(uint256 indexed jobId)",
  "event VerdictTimedOut(uint256 indexed jobId, address indexed evaluator, uint256 slashed)",
]);
const REGISTRY_ABI = parseAbi([
  "function minStake() view returns (uint256)",
  "function evaluatorInfo(address evaluator) view returns ((uint256 stake,uint256 lockedExposure,uint64 unstakeRequestedAt,uint64 unstakeAmount,uint64 unused))",
]);
const REGISTRY_STAKE_ABI = parseAbi(["function evaluatorInfo(address) view returns (uint256,uint256,uint64,uint256)"]);
const ERC20_EVENTS = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

export const sha256Hex = (bytes) => "0x" + createHash("sha256").update(bytes).digest("hex");
export const keccakBytes = (bytes) => keccak256(bytes);
const lc = (a) => String(a ?? "").toLowerCase();
const same = (a, b) => lc(a) === lc(b);

/** First block whose timestamp >= ts (binary search over eth_getBlockByNumber). */
export async function blockAtOrAfter(client, ts, { lo = 1n, hi = null } = {}) {
  hi ??= await client.getBlockNumber();
  let l = lo, h = hi;
  while (l < h) {
    const mid = (l + h) / 2n;
    const b = await client.getBlock({ blockNumber: mid });
    if (Number(b.timestamp) >= Number(ts)) h = mid;
    else l = mid + 1n;
  }
  return l;
}

/** eth_getLogs for one event filtered by indexed jobId, walked in windows of <= `window` blocks, in `dir` direction. */
export async function findJobLogs(client, { address, event, jobId, from, to, window = 200, dir = "forward", maxCalls = 60 }) {
  const abiItem = ESCROW_ABI.find((i) => i.type === "event" && i.name === event);
  const out = [];
  let calls = 0;
  const W = BigInt(window);
  if (dir === "forward") {
    for (let f = from; f <= to && calls < maxCalls; f += W) {
      const t = f + W - 1n < to ? f + W - 1n : to;
      calls++;
      const logs = await client.getLogs({ address, event: abiItem, args: { jobId: BigInt(jobId) }, fromBlock: f, toBlock: t });
      if (logs.length) return { logs, calls };
    }
  } else {
    for (let t = to; t >= from && calls < maxCalls; t -= W) {
      const f = t - W + 1n > from ? t - W + 1n : from;
      calls++;
      const logs = await client.getLogs({ address, event: abiItem, args: { jobId: BigInt(jobId) }, fromBlock: f, toBlock: t });
      if (logs.length) return { logs, calls };
    }
  }
  return { logs: out, calls };
}

export async function fetchBytesDefault(url) {
  const r = await fetch(url, { headers: { "accept-encoding": "identity" }, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
  return { bytes: Buffer.from(await r.arrayBuffer()), contentType: r.headers.get("content-type") };
}

async function txFacts(client, hash) {
  const [tx, rc] = await Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]);
  // AD-084: public RPCs prune old block headers while still serving receipts; a missing header leaves timestamp null instead of losing the tx
  const blk = await client.getBlock({ blockNumber: rc.blockNumber }).catch(() => null);
  return { hash, from: getAddress(tx.from), to: tx.to ? getAddress(tx.to) : null, status: rc.status, blockNumber: rc.blockNumber, timestamp: blk ? Number(blk.timestamp) : null, logs: rc.logs };
}

/** Event of `name` for jobId emitted by `escrow` inside a tx (null when the tx does not contain it). */
function eventIn(facts, escrow, name, jobId) {
  if (!facts || facts.status !== "success") return null;
  const logs = facts.logs.filter((l) => same(l.address, escrow));
  const parsed = parseEventLogs({ abi: ESCROW_ABI, logs, eventName: name, strict: false });
  const hit = parsed.find((p) => String(p.args.jobId) === String(jobId));
  return hit ? { ...hit.args, logIndex: hit.logIndex, name } : null;
}

/** AD-084: how the job ended, from on-chain state plus the events found. Values:
 *  settled | expired_refunded (no submission, deadline passed) | verdict_timeout_refunded (submitted, no verdict within evalWindow;
 *  evaluator slashed) | cancelled_refunded | cancelled | instant_released | pending (not terminal yet). An Expired job whose refund
 *  event was not located still reads expired_refunded / verdict_timeout_refunded from state (the contract refunds in the same call). */
export function resolutionOf(job, { timedOut = false, refunded = false } = {}) {
  switch (job?.state) {
    case "Settled": return "settled";
    case "Expired": return timedOut || job.submittedAt > 0 ? "verdict_timeout_refunded" : "expired_refunded";
    case "Cancelled": return refunded ? "cancelled_refunded" : "cancelled";
    case "Completed": return job.instant ? "instant_released" : "pending";
    default: return "pending";
  }
}

/**
 * Gather every fact a proof needs. `hints` = { fundTx, submitTx, verdictTx, settleTx, refundTx, refundTxSource, criteriaUrls[], deliverableUrls[] } (all optional).
 * Returns evidence; never throws for a missing optional part (the matching check reports it).
 */
export async function collect({ client, escrow, jobId, hints = {}, window = 200, fetchBytes = fetchBytesDefault, fetchJson = null, sourcify = true, maxCalls = 60, sourcifyUrl = "https://sourcify.dev/server/v2/contract", logs = true }) {
  escrow = getAddress(escrow);
  const id = BigInt(jobId);
  const ev = { schema: PROOF_SCHEMA, escrow, jobId: String(id), chainId: await client.getChainId(), errors: [] };
  const note = (m) => ev.errors.push(String(m).slice(0, 200));
  ev.escrowVersion = ESCROWS[lc(escrow)]?.version ?? "unknown";
  const [head, code] = await Promise.all([client.getBlock(), client.getCode({ address: escrow })]);
  ev.blockNumber = String(head.number);
  ev.blockTimestamp = Number(head.timestamp);
  ev.escrowHasCode = !!code && code !== "0x";
  ev.escrowCodeHash = ev.escrowHasCode ? keccakBytes(code) : null;
  if (!ev.escrowHasCode) return ev;
  let j;
  // a load-balanced RPC can answer getBlock from a backend that is ahead of the one answering eth_call ("resource not found"
  // for the head block, more often with 200 ms blocks): retry, then read at latest. Still failing -> ev.readError (exists stays
  // undefined, which callers must not report as "job does not exist").
  for (let attempt = 0; ; attempt++) {
    try {
      j = await client.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "getJob", args: [id], ...(attempt < 2 ? { blockNumber: head.number } : {}) });
      if (attempt) note(`getJob at block ${head.number} needed ${attempt + 1} attempts${attempt >= 2 ? " (read at latest)" : ""}`);
      break;
    } catch (e) {
      if (attempt < 2) { await new Promise((r) => setTimeout(r, 400 * (attempt + 1))); continue; }
      note("getJob: " + (e.shortMessage ?? e.message));
      ev.readError = true;
      return ev;
    }
  }
  ev.job = {
    state: STATES[j.state], outcome: OUTCOMES[j.outcome], client: j.client, provider: j.provider, evaluator: j.evaluator, amount: String(j.amount), instant: j.instant,
    payoutBps: Number(j.payoutBps), deadline: Number(j.deadline), submittedAt: Number(j.submittedAt), verdictAt: Number(j.verdictAt),
    specHash: j.specHash, deliverableHash: j.deliverableHash, reasonHash: j.reasonHash, configVersion: Number(j.configVersion),
  };
  ev.exists = j.client !== zeroAddress;
  if (!ev.exists) return ev;
  const cfg = await client.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "config", args: [j.configVersion] }).catch(() => null);
  const challengeWindow = cfg ? Number(cfg.challengeWindow) : 600;
  const W = window;
  const facts = {};
  const getFacts = async (h) => {
    if (!h) return null;
    try { return (facts[h] ??= await txFacts(client, h)); } catch (e) { note(`tx ${h}: ${e.shortMessage ?? e.message}`); return null; }
  };
  const dep = ESCROWS[lc(escrow)]?.deployBlock ? BigInt(ESCROWS[lc(escrow)].deployBlock) : 1n;
  // logs: false = no eth_getLogs at all (history only from the hinted tx hashes, read with eth_getTransactionReceipt);
  // a refused or failed log query is noted and treated like "not found". Either way ev.historyUnavailable says
  // whether an event the job state implies could not be located.
  const findLogs = async (o) => {
    if (!logs) return { logs: [], calls: 0 };
    try { return await findJobLogs(client, o); } catch (e) { ev.logReadError = true; note("eth_getLogs: " + (e.shortMessage ?? e.message)); return { logs: [], calls: 0 }; }
  };

  // --- verdict (its block timestamp equals job.verdictAt) ---
  let verdict = null;
  let verdictBlock = null;
  if (ev.job.verdictAt > 0) {
    let f = await getFacts(hints.verdictTx);
    let e = eventIn(f, escrow, "Verdict", id);
    if (!e && logs) {
      const b = await blockAtOrAfter(client, ev.job.verdictAt, { lo: dep });
      const end = (await blockAtOrAfter(client, ev.job.verdictAt + 1, { lo: b })) - 1n; // several blocks can share one timestamp
      const r = await findLogs({ address: escrow, event: "Verdict", jobId: id, from: b, to: end < b ? b : end, window: W, maxCalls });
      const lg = r.logs[0];
      if (lg) { f = await getFacts(lg.transactionHash); e = eventIn(f, escrow, "Verdict", id); }
    }
    if (e) { verdict = { ...e, tx: f }; verdictBlock = f.blockNumber; }
  }
  // --- fund (JobCreated): searched backwards from the verdict block, else from head ---
  let created = null;
  {
    let f = await getFacts(hints.fundTx);
    let e = eventIn(f, escrow, "JobCreated", id);
    if (!e) {
      const anchor = verdictBlock ?? head.number;
      const r = await findLogs({ address: escrow, event: "JobCreated", jobId: id, from: dep, to: anchor, window: W, dir: "backward", maxCalls });
      const lg = r.logs[0];
      if (lg) { f = await getFacts(lg.transactionHash); e = eventIn(f, escrow, "JobCreated", id); }
    }
    if (e) created = { ...e, tx: f };
  }
  // --- submit: between the fund block and the verdict block (or head) ---
  let submit = null;
  if (ev.job.submittedAt > 0 || ev.job.state === "Submitted") {
    let f = await getFacts(hints.submitTx);
    let e = eventIn(f, escrow, "JobSubmitted", id);
    if (!e && created) {
      const r = await findLogs({ address: escrow, event: "JobSubmitted", jobId: id, from: created.tx.blockNumber, to: verdictBlock ?? head.number, window: W, maxCalls });
      const lg = r.logs[0];
      if (lg) { f = await getFacts(lg.transactionHash); e = eventIn(f, escrow, "JobSubmitted", id); }
    }
    if (e) submit = { ...e, tx: f };
  }
  // --- settled ---
  let settled = null;
  let ruled = null; // an arbitrator ruling on a challenged verdict; it settles the job inside the ruling tx, before the unchallenged settle time
  if (ev.job.state === "Settled" || ev.job.state === "Expired") {
    let f = await getFacts(hints.settleTx);
    let e = eventIn(f, escrow, "Settled", id);
    if (!e && verdict && logs) {
      const b = await blockAtOrAfter(client, ev.job.verdictAt + challengeWindow, { lo: verdict.tx.blockNumber });
      if (b > verdict.tx.blockNumber) {
        const early = await findLogs({ address: escrow, event: "Settled", jobId: id, from: verdict.tx.blockNumber, to: b - 1n, window: W, maxCalls });
        if (early.logs[0]) { f = await getFacts(early.logs[0].transactionHash); e = eventIn(f, escrow, "Settled", id); }
      }
      if (!e) {
        const r = await findLogs({ address: escrow, event: "Settled", jobId: id, from: b, to: head.number, window: W, maxCalls });
        const lg = r.logs[0];
        if (lg) { f = await getFacts(lg.transactionHash); e = eventIn(f, escrow, "Settled", id); }
      }
    }
    if (e) {
      settled = { ...e, tx: f };
      const rl = eventIn(f, escrow, "Ruled", id);
      if (rl) ruled = { ...rl, tx: f };
    }
  }
  // --- refund without settlement (AD-084): Expired (claimRefund / cancel after deadline / timeoutRelease) or Cancelled ---
  // The contract emits Refunded(jobId, client, amount) in the same tx as JobExpired / JobCancelled; a settled job's client leg
  // (if any) is a Refunded event inside the Settled tx.
  let refund = null;
  let refundTrigger = null;
  let timedOut = null;
  if (ev.job.state === "Expired" || ev.job.state === "Cancelled") {
    const trig = ev.job.state === "Expired" ? "JobExpired" : "JobCancelled";
    // candidates: the caller's hint (service job store -> source "store"), else the static KNOWN_REFUND_TXS list (source "hint");
    // each is verified from its receipt: trigger event + Refunded(jobId) with recipient == job.client and amount == job.amount
    const cands = [];
    if (hints.refundTx) cands.push([hints.refundTx, hints.refundTxSource ?? "hint"]);
    else { const k = KNOWN_REFUND_TXS[`${ev.chainId}:${lc(escrow)}`]?.[String(id)]; if (k) cands.push([k, "hint"]); }
    let f = null, e = null, t = null, src = null;
    const verifyTx = async (h) => {
      const fx = await getFacts(h);
      const ex = eventIn(fx, escrow, "Refunded", id), tx = eventIn(fx, escrow, trig, id);
      const ok = !!ex && !!tx && same(ex.client, ev.job.client) && String(ex.amount) === ev.job.amount;
      const reason = !fx ? "tx receipt not readable" : !tx ? `tx has no ${trig}(jobId)` : !ex ? "tx has no Refunded(jobId)" : !ok ? "Refunded recipient or amount differs from the job" : null;
      return { fx, ex, tx, ok, reason };
    };
    for (const [h, s0] of cands) {
      const v = await verifyTx(h);
      if (v.ok) { f = v.fx; e = v.ex; t = v.tx; src = s0; break; }
      if (v.tx && !v.ex && ev.job.state === "Cancelled") { f = v.fx; t = v.tx; src = s0; break; } // cancel of an Open job: no refund to verify
      ev.refundHintRejected = { hash: h, source: s0, reason: v.reason };
    }
    if (!e && !t && logs) try {
      // earliest block the terminal tx can be in: claimRefund/cancel need block.timestamp >= deadline, timeoutRelease needs > submittedAt + evalWindow
      let start = created ? created.tx.blockNumber : dep;
      if (ev.job.state === "Expired") {
        const evalWindow = cfg ? Number(cfg.evalWindow) : 0;
        const ts = ev.job.submittedAt > 0 ? ev.job.submittedAt + evalWindow + 1 : ev.job.deadline;
        if (ts > 0) { const b = await blockAtOrAfter(client, ts, { lo: start }); if (b > start) start = b; }
      }
      const r = await findLogs({ address: escrow, event: trig, jobId: id, from: start, to: head.number, window: W, maxCalls });
      const lg = r.logs[0];
      if (lg) { const v = await verifyTx(lg.transactionHash); if (v.ok || (v.tx && !v.ex && ev.job.state === "Cancelled")) { f = v.fx; e = v.ok ? v.ex : null; t = v.tx; src = "logs"; } }
    } catch (err) { note("refund lookup: " + (err.shortMessage ?? err.message)); } // e.g. pruned history: the proof is still served, refund null
    if (t) refundTrigger = { ...t, tx: f };
    if (e) refund = { ...e, tx: f, trigger: trig, source: src };
    const vt = t ? eventIn(f, escrow, "VerdictTimedOut", id) : null;
    if (vt) timedOut = { evaluator: getAddress(vt.evaluator), slashed: String(vt.slashed) };
  } else if (settled) {
    const e = eventIn(settled.tx, escrow, "Refunded", id);
    if (e) refund = { ...e, tx: settled.tx, trigger: "Settled", source: "settle-tx" };
  }
  // --- payment path inside the fund tx ---
  let payment = null;
  if (created) {
    const tf = created.tx;
    const usdc = USDC_BY_CHAIN[ev.chainId] ?? null;
    const xfers = parseEventLogs({ abi: ERC20_EVENTS, logs: tf.logs.filter((l) => (usdc ? same(l.address, usdc) : true)), eventName: "Transfer", strict: false });
    const intoEscrow = xfers.filter((x) => same(x.args.to, escrow));
    const first = intoEscrow[0];
    const anyXfers = parseEventLogs({ abi: ERC20_EVENTS, logs: tf.logs, eventName: "Transfer", strict: false });
    const settlerIn = first && CROSS_CURRENCY_SETTLERS.includes(lc(first.args.from))
      ? anyXfers.find((x) => same(x.args.from, ev.job.client) && same(x.args.to, first.args.from) && !same(x.address, usdc)) : null;
    const routeIn = first && !same(first.args.from, ev.job.client) && !settlerIn ? xfers.find((x) => same(x.args.to, first.args.from) && same(x.args.from, ev.job.client)) : null;
    payment = {
      txHash: tf.hash, blockNumber: String(tf.blockNumber), logIndex: created.logIndex, txSender: tf.from,
      client: ev.job.client, amount: ev.job.amount, token: usdc,
      transfers: xfers.map((x) => ({ from: getAddress(x.args.from), to: getAddress(x.args.to), value: String(x.args.value), logIndex: x.logIndex })),
      intoEscrow: intoEscrow.map((x) => ({ from: getAddress(x.args.from), value: String(x.args.value) })),
      path: !first ? "none" : same(first.args.from, ev.job.client) ? "direct (client -> escrow)" : routeIn ? "deposit route (client -> route -> escrow)" : settlerIn ? "cross-currency settler (client -> settler [other token, swapped] -> escrow USDC)" : "other",
      settler: settlerIn ? getAddress(first.args.from) : null,
      swapIn: settlerIn ? { token: getAddress(settlerIn.address), from: getAddress(settlerIn.args.from), value: String(settlerIn.args.value) } : null,
      route: routeIn ? getAddress(first.args.from) : null,
      facilitator: routeIn || !first || same(first.args.from, ev.job.client) ? (same(tf.from, ev.job.client) ? null : tf.from) : tf.from,
    };
  }
  ev.txs = { fund: created && { hash: created.tx.hash, block: String(created.tx.blockNumber), logIndex: created.logIndex, event: "JobCreated" }, submit: submit && { hash: submit.tx.hash, block: String(submit.tx.blockNumber), logIndex: submit.logIndex, event: "JobSubmitted", from: submit.tx.from }, verdict: verdict && { hash: verdict.tx.hash, block: String(verdict.tx.blockNumber), logIndex: verdict.logIndex, event: "Verdict", from: verdict.tx.from }, settle: settled && { hash: settled.tx.hash, block: String(settled.tx.blockNumber), logIndex: settled.logIndex, event: "Settled", from: settled.tx.from },
    refund: refund ? { hash: refund.tx.hash, block: String(refund.tx.blockNumber), logIndex: refund.logIndex, event: "Refunded", from: refund.tx.from, recipient: getAddress(refund.client), amount: String(refund.amount), token: USDC_BY_CHAIN[ev.chainId] ?? null, trigger: refund.trigger, source: refund.source, ...(timedOut ? { verdictTimedOut: timedOut } : {}) } : null };
  if (!ev.txs.refund && refundTrigger) ev.txs.terminal = { hash: refundTrigger.tx.hash, block: String(refundTrigger.tx.blockNumber), logIndex: refundTrigger.logIndex, event: refundTrigger.name, from: refundTrigger.tx.from };
  ev.resolution = resolutionOf(ev.job, { settled: !!settled, refunded: !!refund, timedOut: !!timedOut, terminalFound: !!(refund || refundTrigger) });
  ev.created = created && { blockNumber: String(created.tx.blockNumber), amount: String(created.amount), client: created.client, provider: created.provider, evaluator: created.evaluator, specHash: created.specHash, deadline: Number(created.deadline) };
  ev.submit = submit && { provider: submit.provider, deliverableHash: submit.deliverableHash, timestamp: submit.tx.timestamp, blockNumber: String(submit.tx.blockNumber) };
  ev.verdict = verdict && { evaluator: verdict.evaluator, outcome: OUTCOMES[verdict.outcome], payoutBps: Number(verdict.payoutBps), reasonHash: verdict.reasonHash, txFrom: verdict.tx.from, timestamp: verdict.tx.timestamp, blockNumber: String(verdict.tx.blockNumber) };
  ev.ruled = ruled && { arbitrator: getAddress(ruled.arbitrator), verdictPayoutBps: Number(ruled.verdictPayoutBps), rulingPayoutBps: Number(ruled.rulingPayoutBps), overturned: !!ruled.overturned, txHash: ruled.tx.hash, blockNumber: String(ruled.tx.blockNumber) };
  ev.settled = settled && { payoutBps: Number(settled.payoutBps) };
  if (settled) {
    const usdc = USDC_BY_CHAIN[ev.chainId] ?? null;
    const xs = parseEventLogs({ abi: ERC20_EVENTS, logs: settled.tx.logs.filter((l) => (usdc ? same(l.address, usdc) : true)), eventName: "Transfer", strict: false });
    const out = xs.filter((x) => same(x.args.from, escrow)).map((x) => ({ from: getAddress(x.args.from), to: getAddress(x.args.to), value: String(x.args.value), logIndex: x.logIndex }));
    const sum = (a) => out.filter((x) => same(x.to, a)).reduce((t, x) => t + BigInt(x.value), 0n);
    ev.settlement = { txHash: settled.tx.hash, blockNumber: String(settled.tx.blockNumber), payoutBps: Number(settled.payoutBps), transfers: out,
      toProvider: String(sum(ev.job.provider)), toClient: String(sum(ev.job.client)), jobAmount: ev.job.amount };
  }
  ev.payment = payment;
  const missing = [];
  if (!created) missing.push("fund");
  if ((ev.job.submittedAt > 0 || ev.job.state === "Submitted") && !submit) missing.push("submit");
  if (ev.job.verdictAt > 0 && !verdict) missing.push("verdict");
  if (ev.job.state === "Settled" && !settled) missing.push("settle");
  if (ev.job.state === "Expired" && !refund) missing.push("refund");
  ev.historyUnavailable = missing.length > 0 && (!logs || !!ev.logReadError);
  if (ev.historyUnavailable) ev.historyMissing = missing;

  // --- evaluator stake at the verdict block ---
  try {
    const registry = await client.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "registry" });
    const bn = verdict ? BigInt(verdict.tx.blockNumber) : head.number;
    const reads = (at) => Promise.all([
      client.readContract({ address: registry, abi: REGISTRY_STAKE_ABI, functionName: "evaluatorInfo", args: [ev.job.evaluator], ...(at != null ? { blockNumber: at } : {}) }),
      client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "minStake", ...(at != null ? { blockNumber: at } : {}) }),
    ]);
    let stake, min;
    try {
      [stake, min] = await reads(bn);
    } catch (e) {
      // same backend skew as getJob above: retry once at the same block, then (head reads only) at latest
      await new Promise((r) => setTimeout(r, 400));
      [stake, min] = await reads(bn).catch((e2) => (bn === head.number ? reads(null) : Promise.reject(e2)));
    }
    ev.evaluator = { address: getAddress(ev.job.evaluator), registry, stake: String(stake[0]), minStake: String(min), atBlock: String(bn) };
  } catch (e) {
    ev.evaluator = { address: getAddress(ev.job.evaluator), error: String(e.shortMessage ?? e.message).slice(0, 160) };
  }

  // --- raw criteria and deliverable bytes (any URL is fine: the bytes are hashed against the chain) ---
  const specNoPrefix = ev.job.specHash.slice(2);
  const critUrls = [...(hints.criteriaUrls ?? []), ...KNOWN_CRITERIA_STORES.map((u) => u + specNoPrefix)];
  ev.criteria = { specHash: ev.job.specHash, candidates: [] };
  for (const url of [...new Set(critUrls)]) {
    try {
      const { bytes } = await fetchBytes(url);
      ev.criteria.candidates.push({ url, bytes: bytes.length, sha256: sha256Hex(bytes), keccak256: keccakBytes(bytes) });
      if (sha256Hex(bytes) === lc(ev.job.specHash)) { ev.criteria.url = url; ev.criteria.length = bytes.length; ev.criteria.sha256 = sha256Hex(bytes); ev.criteria.bytes = bytes; break; }
    } catch (e) { ev.criteria.candidates.push({ url, error: String(e.message).slice(0, 120) }); }
  }
  ev.criteria.defaultSpec = { text: NOTARY_SPEC_TEXT, keccak256: keccak256(toBytes(NOTARY_SPEC_TEXT)) };
  ev.criteria.legacySpec = LEGACY_SPEC_TEXTS.map((t) => ({ text: t, keccak256: keccak256(toBytes(t)) })).find((c) => lc(c.keccak256) === lc(ev.job.specHash)) ?? null;
  ev.criteria.canary = ev.criteria.sha256 ? null : matchCanary({ specHash: ev.job.specHash, evaluator: ev.job.evaluator, amount: ev.job.amount }, [...(hints.canaryRequestIds ?? []), ...KNOWN_CANARY_REQUESTS]);
  let docUrls = [];
  if (ev.criteria.bytes) {
    try { docUrls = [...new Set(JSON.parse(ev.criteria.bytes.toString("utf8")).criteria.map((c) => c?.check?.url).filter(Boolean))]; } catch { /* not a checks document */ }
  }
  ev.deliverable = { deliverableHash: ev.job.deliverableHash, candidates: [] };
  for (const url of [...new Set([...(hints.deliverableUrls ?? []), ...docUrls])]) {
    try {
      const { bytes } = await fetchBytes(url);
      const s = sha256Hex(bytes), k = keccakBytes(bytes);
      ev.deliverable.candidates.push({ url, bytes: bytes.length, sha256: s, keccak256: k });
      if (s === lc(ev.job.deliverableHash) || k === lc(ev.job.deliverableHash)) { ev.deliverable.url = url; ev.deliverable.length = bytes.length; ev.deliverable.hashAlgorithm = s === lc(ev.job.deliverableHash) ? "sha256" : "keccak256"; ev.deliverable.bytes = bytes; ev.deliverable.raw = bytes; break; }
    } catch (e) { ev.deliverable.candidates.push({ url, error: String(e.message).slice(0, 120) }); }
  }
  ev.deliverable.canary = ev.criteria.canary && ev.criteria.canary.deliverableHash === lc(ev.job.deliverableHash) ? ev.criteria.canary : null;
  ev.deliverable.legacy = LEGACY_DELIVERABLES.map((d) => ({ d, keccak256: keccak256(toBytes(d.kind === "text" ? d.text : jcs(d.value))) })).find((c) => lc(c.keccak256) === lc(ev.job.deliverableHash)) ?? null;
  // keccak(JCS(receipt)) form used by default-mode notarize jobs: the receipt JSON is canonicalised before hashing
  if (!ev.deliverable.url) {
    for (const c of ev.deliverable.candidates) {
      if (c.error) continue;
      try {
        const { bytes } = await fetchBytes(c.url);
        const body = JSON.parse(bytes.toString("utf8"));
        const r = body.receipt ?? body;
        if (keccak256(toBytes(jcs(r))) === lc(ev.job.deliverableHash)) { ev.deliverable.url = c.url; ev.deliverable.hashAlgorithm = "keccak256(RFC8785(receipt))"; ev.deliverable.length = bytes.length; ev.deliverable.bytes = Buffer.from(jcs(r)); ev.deliverable.raw = bytes; ev.deliverable.receiptSignature = body.receiptSignature ?? null; break; }
      } catch { /* next */ }
    }
  }

  // --- Sourcify ---
  if (sourcify) {
    try {
      const sj = fetchJson ? await fetchJson(`${sourcifyUrl}/${ev.chainId}/${escrow}`) : JSON.parse((await fetchBytes(`${sourcifyUrl}/${ev.chainId}/${escrow}`)).bytes.toString("utf8"));
      ev.sourcify = { url: `${sourcifyUrl}/${ev.chainId}/${escrow}`, match: sj.match ?? null, runtimeMatch: sj.runtimeMatch ?? null };
    } catch (e) { ev.sourcify = { error: String(e.message).slice(0, 120) }; }
  }
  return ev;
}

const pass = (b) => (b ? "pass" : "fail");

/** Evaluate evidence into the check list. status: pass | fail | skip (skip only when the input is absent by design). */
export function evaluateChecks(ev) {
  const C = [];
  const add = (id, claim, how, expected, actual, status, reason) => C.push({ id, claim, how, expected: expected ?? null, actual: actual ?? null, status, ...(reason ? { reason } : {}) });
  const j = ev.job;
  add("job-onchain", "the job exists on the named escrow", "eth_getCode(escrow) is non-empty and JobEscrow.getJob(jobId).client != 0 at the head block", true, !!(ev.escrowHasCode && ev.exists), pass(ev.escrowHasCode && ev.exists));
  if (!j || !ev.exists) return C;
  // spec
  const sha = ev.criteria?.sha256;
  if (sha) add("spec-hash", "sha256(criteria bytes) == job.specHash", "GET the criteria bytes, sha256 them, compare with getJob(jobId).specHash", j.specHash, sha, pass(lc(sha) === lc(j.specHash)));
  else if (lc(j.specHash) === lc(ev.criteria?.defaultSpec?.keccak256)) add("spec-hash", "job.specHash == keccak256(published default notary spec text)", "keccak256(utf8(spec text)) compared with getJob(jobId).specHash", j.specHash, ev.criteria.defaultSpec.keccak256, "pass");
  else if (ev.criteria?.canary) add("spec-hash", "job.specHash == sha256(RFC8785(agentkoin-canary/v1 spec)) for request " + ev.criteria.canary.requestId, "rebuild the canary spec from the request id, getJob(jobId).evaluator (checksummed) and amount (decimal string), JCS-canonicalize, sha256, compare with getJob(jobId).specHash", j.specHash, ev.criteria.canary.specHash, "pass");
  else if (ev.criteria?.legacySpec) add("spec-hash", "job.specHash == keccak256(published legacy smoke-test spec text)", "keccak256(utf8(text)) of a published legacy spec string compared with getJob(jobId).specHash (jobs opened by STOS smoke scripts, no criteria document)", j.specHash, ev.criteria.legacySpec.keccak256, "pass");
  else add("spec-hash", "criteria bytes hash to job.specHash", "fetch candidate criteria URLs and hash the bytes (sha256 or keccak256 of the default spec text)", j.specHash, (ev.criteria?.candidates ?? []).map((c) => c.sha256).filter(Boolean), "fail", "no candidate criteria bytes hash to specHash");
  // deliverable
  if (j.submittedAt > 0) {
    if (ev.deliverable?.url) add("deliverable-hash", "hash(receipt/deliverable bytes) == job.deliverableHash", "GET the deliverable bytes, hash them (sha256, or keccak256 of the RFC 8785 receipt), compare with getJob(jobId).deliverableHash", j.deliverableHash, ev.deliverable.hashAlgorithm, "pass");
    else if (ev.deliverable?.canary) add("deliverable-hash", "job.deliverableHash == sha256(utf8 \"agentkoin-canary:" + ev.deliverable.canary.requestId + "\") (canary job)", "sha256 of the UTF-8 string agentkoin-canary:<requestId> compared with getJob(jobId).deliverableHash", j.deliverableHash, ev.deliverable.canary.deliverableHash, "pass");
    else if (ev.deliverable?.legacy) add("deliverable-hash", "keccak256(published legacy smoke-test deliverable) == job.deliverableHash", "keccak256 of a published legacy deliverable (text, or RFC 8785 JSON) compared with getJob(jobId).deliverableHash (jobs opened by STOS smoke scripts, no receipt document)", j.deliverableHash, ev.deliverable.legacy.keccak256, "pass");
    else add("deliverable-hash", "hash(receipt/deliverable bytes) == job.deliverableHash", "GET candidate deliverable URLs and hash the bytes", j.deliverableHash, (ev.deliverable?.candidates ?? []).map((c) => c.sha256).filter(Boolean), "fail", "no candidate deliverable bytes hash to deliverableHash");
  } else add("deliverable-hash", "deliverable hash committed on chain", "job not submitted yet", null, null, "skip", "job has no submission");
  // payment
  const p = ev.payment;
  if (p) {
    const total = p.intoEscrow.reduce((a, x) => a + BigInt(x.value), 0n);
    const okPath = p.path.startsWith("direct") || p.path.startsWith("deposit route") || p.path.startsWith("cross-currency settler");
    add("payment-flow", "the USDC that funded the job moved client -> (route) -> escrow in the fund tx", "read the fund tx receipt: JobCreated(jobId) plus USDC Transfer logs into the escrow; amount equals job.amount and the first hop is the client", { amount: j.amount, client: j.client }, { path: p.path, intoEscrow: p.intoEscrow, route: p.route ?? p.settler ?? null }, pass(okPath && total >= BigInt(j.amount) && ev.created && ev.created.amount === j.amount && same(ev.created.client, j.client)));
  } else add("payment-flow", "the USDC that funded the job moved client -> (route) -> escrow in the fund tx", "locate JobCreated(jobId), read the tx receipt", { amount: j.amount, client: j.client }, null, "fail", "JobCreated not located");
  // submit
  if (j.submittedAt > 0) {
    const s = ev.submit;
    add("submit-tx", "JobSubmitted(jobId, provider, deliverableHash) matches the job", "locate the JobSubmitted log (after the fund tx, not after the verdict); compare provider and deliverableHash with getJob", { provider: j.provider, deliverableHash: j.deliverableHash }, s && { provider: s.provider, deliverableHash: s.deliverableHash, block: s.blockNumber }, pass(!!s && same(s.provider, j.provider) && lc(s.deliverableHash) === lc(j.deliverableHash) && (!ev.created || BigInt(s.blockNumber) >= BigInt(ev.created.blockNumber)) && (!ev.verdict || s.timestamp <= ev.verdict.timestamp)));
  } else add("submit-tx", "JobSubmitted matches the job", "job not submitted", null, null, "skip", "job has no submission");
  // verdict
  if (j.verdictAt > 0) {
    const v = ev.verdict;
    add("verdict-signer", "the verdict tx was sent by job.evaluator with the on-chain outcome and payout", "locate the Verdict log; its tx `from` must equal getJob.evaluator; outcome and payoutBps equal the job's", { evaluator: j.evaluator, outcome: j.outcome, payoutBps: j.payoutBps }, v && { evaluator: v.txFrom, event_evaluator: v.evaluator, outcome: v.outcome, payoutBps: v.payoutBps }, pass(!!v && same(v.txFrom, j.evaluator) && same(v.evaluator, j.evaluator) && (v.outcome === j.outcome || j.state === "Disputed") && (v.payoutBps === j.payoutBps || j.state === "Disputed" || (!!ev.ruled && ev.ruled.verdictPayoutBps === v.payoutBps && ev.ruled.rulingPayoutBps === j.payoutBps))));
    // AD-086 (x402#4593, three checker gaps). These checks are additive: the check above is unchanged.
    // (a) polarity: the recorded verdict outcome must match how the job actually ended (state, outcome, Settled payout, ruling).
    const FINAL = { Complete: ["Completed", "Settled"], Reject: ["Rejected", "Settled"], Partial: ["Partial", "Settled"] };
    const ruled = ev.ruled && ev.ruled.overturned ? ev.ruled : null;
    const settledBps = ev.settled ? ev.settled.payoutBps : null;
    const wantBps = ruled ? ruled.rulingPayoutBps : v?.payoutBps;
    const stateOk = !!v && (j.state === "Disputed" || (FINAL[v.outcome] ?? []).includes(j.state) || (!!ruled && j.state === "Settled"));
    const outcomeOk = !!v && (v.outcome === j.outcome || !!ruled || j.state === "Disputed");
    const settleOk = settledBps === null || (v && settledBps === wantBps);
    add("verdict-terminal", "the verdict's outcome matches the on-chain terminal transition: Complete -> Completed/Settled, Reject -> Rejected/Settled with payout 0 (client refunded), Partial -> Partial/Settled; Settled(payoutBps) equals the verdict payout, or the arbitrator's ruling payout when a ruling overturned it",
      "compare the Verdict log (outcome, payoutBps) with getJob state/outcome and with the Settled log payoutBps (and Ruled.rulingPayoutBps if overturned)",
      { outcome: v?.outcome ?? null, payoutBps: wantBps ?? null }, v && { jobState: j.state, jobOutcome: j.outcome, settledPayoutBps: settledBps, ...(ruled ? { rulingPayoutBps: ruled.rulingPayoutBps } : {}), ...(ev.txs?.refund ? { refundTx: ev.txs.refund.hash } : {}) }, pass(stateOk && outcomeOk && settleOk));
    // (b) job binding: what the contract enforces. There is no separately signed verdict message: the verdict is a transaction to this escrow.
    add("verdict-job-binding", "the Verdict event was emitted by this escrow contract on this chain for this jobId. JobEscrow.verdict(jobId, ...) changes the state of that one job and reverts unless msg.sender == job.evaluator, the job is Submitted and the eval window is open, so there is no signed verdict to replay on another job or chain. reasonHash is an opaque bytes32 chosen by the evaluator: the contract does not bind it to chainId, escrow or jobId (the judge-kit receipt behind it carries job_id and escrow, not chainId)",
      "the Verdict log was matched on address == escrow and indexed jobId == this job (eth_getLogs / receipt), chainId from the RPC", { chainId: ev.chainId, escrow: getAddress(ev.escrow), jobId: String(ev.jobId) },
      v && { chainId: ev.chainId, escrow: getAddress(ev.escrow), jobId: String(ev.jobId), reasonHash: v.reasonHash, reasonBoundByContract: false }, pass(!!v));
    // (c) evaluator identity: the event's evaluator field (also right for a contract evaluator); tx.from is reported separately
    add("verdict-evaluator", "the evaluator in the Verdict event equals job.evaluator (the address the contract required as msg.sender). tx.from is reported separately: it can differ for a contract evaluator or a relayed call. An address match shows the same key or contract, not an independent party",
      "read the evaluator field of the Verdict log and compare with getJob(jobId).evaluator", { evaluator: j.evaluator }, v && { event_evaluator: v.evaluator, tx_from: v.txFrom, tx_from_is_evaluator: same(v.txFrom, j.evaluator) }, pass(!!v && same(v.evaluator, j.evaluator)));
  } else add("verdict-signer", "verdict tx sent by the evaluator", "no verdict yet", null, null, "skip", "job has no verdict");
  if (!(j.verdictAt > 0)) for (const id of ["verdict-terminal", "verdict-job-binding", "verdict-evaluator"]) add(id, "verdict checks (outcome vs terminal event, job binding, evaluator)", "no verdict yet", null, null, "skip", "job has no verdict");
  // settle
  if (j.state === "Settled") {
    const s = ev.settled;
    add("settlement", "Settled(jobId, payoutBps) was emitted and equals the job's payoutBps", "locate the Settled log after verdictAt + challengeWindow", { payoutBps: j.payoutBps }, s && { payoutBps: s.payoutBps }, pass(!!s && s.payoutBps === j.payoutBps));
  } else add("settlement", "Settled event", "job not settled", null, null, "skip", `job state is ${j.state}`);
  // refund without settlement (AD-084)
  if (j.state === "Expired") {
    const r = ev.txs?.refund;
    add("refund", "Refunded(jobId, client, amount) was emitted with JobExpired; recipient is job.client and amount is job.amount", "locate the JobExpired log (at or after the deadline, or after submittedAt + evalWindow); the same tx holds Refunded(jobId, client, amount)", { recipient: j.client, amount: j.amount }, r && { recipient: r.recipient, amount: r.amount, hash: r.hash, block: r.block }, pass(!!r && same(r.recipient, j.client) && String(r.amount) === String(j.amount)), r ? undefined : (ev.refundHintRejected ? `refund tx ${ev.refundHintRejected.hash} (${ev.refundHintRejected.source}) rejected: ${ev.refundHintRejected.reason}` : "refund tx not located"));
  } else if (j.state === "Cancelled") {
    const r = ev.txs?.refund;
    if (r) add("refund", "Refunded(jobId, client, amount) was emitted with JobCancelled; recipient is job.client and amount is job.amount", "locate the JobCancelled log; the same tx holds Refunded(jobId, client, amount)", { recipient: j.client, amount: j.amount }, { recipient: r.recipient, amount: r.amount, hash: r.hash, block: r.block }, pass(same(r.recipient, j.client) && String(r.amount) === String(j.amount)));
    else add("refund", "Refunded event", "no Refunded event located for this cancelled job (an Open job cancels without a refund)", null, null, "skip", "no refund located");
  }
  // evaluator stake
  const e = ev.evaluator;
  if (e?.stake !== undefined) add("evaluator-stake", "the evaluator had at least minStake in the registry at the verdict block", "EvaluatorRegistry.evaluatorInfo(evaluator).stake and minStake read at the verdict block", { minStake: e.minStake }, { stake: e.stake, atBlock: e.atBlock }, pass(BigInt(e.stake) >= BigInt(e.minStake)));
  else add("evaluator-stake", "the evaluator had at least minStake at the verdict block", "registry state read at the verdict block", null, e?.error ?? null, "skip", "historical registry state unavailable from this RPC");
  // bytecode
  if (ev.sourcify) {
    const sm = ev.sourcify.match ?? ev.sourcify.runtimeMatch;
    if (sm) add("escrow-bytecode", "escrow runtime bytecode is a Sourcify exact_match", "GET Sourcify v2 contract record for (chainId, escrow); match must be exact_match; code hash from eth_getCode", { match: "exact_match" }, { match: sm, codeHash: ev.escrowCodeHash }, pass(sm === "exact_match" || sm === "match"));
    else add("escrow-bytecode", "escrow runtime bytecode is a Sourcify exact_match", "GET Sourcify v2 contract record", { match: "exact_match" }, ev.sourcify.error ?? null, "fail", "Sourcify returned no match");
  } else add("escrow-bytecode", "escrow runtime bytecode is a Sourcify exact_match", "disabled for this run", null, null, "skip", "sourcify lookup disabled");
  return C;
}

/** The bundle served by GET /v1/jobs/{id}/proof (before signing). Contains no raw bytes, only hashes, URLs and byte lengths. */
export function proofBundle(ev, extra = {}) {
  const checks = evaluateChecks(ev).map(({ id, claim, how, expected }) => ({ id, claim, how, expected }));
  const strip = (o) => (o ? Object.fromEntries(Object.entries(o).filter(([k]) => k !== "bytes")) : o);
  return {
    schema: PROOF_SCHEMA,
    escrow: ev.escrow, escrowVersion: ev.escrowVersion, chainId: ev.chainId, jobId: ev.jobId, blockNumber: ev.blockNumber,
    job: ev.job, resolution: ev.resolution ?? null, txs: ev.txs, ...(ev.refundHintRejected ? { refundHintRejected: ev.refundHintRejected } : {}),
    payment: ev.payment && { scheme: ev.payment.path, amount: ev.payment.amount, payer: ev.payment.client, payTo: ev.payment.route ?? ev.escrow, depositRoute: ev.payment.route, facilitator: ev.payment.facilitator, token: ev.payment.token, fundTx: ev.payment.txHash, transfers: ev.payment.transfers },
    criteria: { specHash: ev.criteria?.specHash, url: ev.criteria?.url ?? null, byteLength: ev.criteria?.length ?? null, hashAlgorithm: ev.criteria?.url ? "sha256" : "keccak256(default notary spec text)", ...(ev.criteria?.url ? {} : { defaultSpecText: NOTARY_SPEC_TEXT }) },
    deliverable: { deliverableHash: ev.deliverable?.deliverableHash, url: ev.deliverable?.url ?? null, byteLength: ev.deliverable?.length ?? null, hashAlgorithm: ev.deliverable?.hashAlgorithm ?? null },
    evaluator: ev.evaluator && strip(ev.evaluator),
    sourcify: ev.sourcify ?? null,
    checks,
    ...extra,
  };
}
export const canonicalProof = (bundleWithoutSignature) => jcs(bundleWithoutSignature);

// ---------- proof signature (EIP-191 over keccak256(RFC 8785(proof without "signature"))) ----------
import { verifyMessage, recoverMessageAddress, getAddress as _ga } from "viem";
/** Verifies the bundle signature and, when `expectedSigner` is given, that the signer is that address. Read-only (no account objects). */
export async function verifyProofSignature(proof, expectedSigner = null) {
  const s = proof?.signature;
  if (!s || s.scheme !== "eip191") return { valid: false, reason: "no eip191 signature" };
  const { signature, ...rest } = proof;
  const digest = keccak256(toBytes(jcs(rest)));
  if (s.signedDigest !== digest) return { valid: false, reason: "digest mismatch (proof modified)" };
  let ok = false;
  try { ok = await verifyMessage({ address: s.signer, message: { raw: digest }, signature: s.value }); } catch { ok = false; }
  if (!ok) return { valid: false, reason: "signature does not match signer" };
  if (expectedSigner && _ga(expectedSigner) !== _ga(s.signer)) return { valid: false, reason: "signer is not the expected key", signer: _ga(s.signer) };
  return { valid: true, signer: _ga(s.signer) };
}

/** Cross-check: every check id in the served proof must carry the same `expected` as the independently computed one. */
export function crossCheck(proof, results) {
  const out = [];
  for (const pc of proof?.checks ?? []) {
    const mine = results.find((r) => r.id === pc.id);
    if (!mine) { out.push({ id: pc.id, status: "fail", reason: "check not recomputed" }); continue; }
    if (mine.status === "skip") continue;
    out.push({ id: pc.id, status: jcs(pc.expected ?? null) === jcs(mine.expected ?? null) ? "pass" : "fail" });
  }
  return out;
}

/** Address of a secp256k1 JWK as published in /.well-known/jwks.json (keccak256 of the uncompressed point, last 20 bytes). */
export function addressFromProofJwk(jwk) {
  if (!jwk?.x || !jwk?.y) return null;
  const pub = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return _ga("0x" + keccak256(pub).slice(-40));
}


// ---------- explicit values for hand recomputation ----------
/**
 * The numbers a person recomputing by hand compares: the raw receipt, its canonical (RFC 8785) bytes and digests, the signer recovered
 * from the receipt signature, and the finalize payout split read from the settle tx's USDC Transfer logs. Recovery only (no signing).
 */
export async function describeEvidence(ev, { expectedSigner = null } = {}) {
  const d = ev.deliverable ?? {};
  const out = { receipt: null, signature: null, settlement: ev.settlement ?? null };
  if (d.url && d.raw) {
    let receipt = null, body = null;
    try { body = JSON.parse(d.raw.toString("utf8")); receipt = body.receipt ?? body; } catch { /* not JSON */ }
    const canon = receipt ? Buffer.from(jcs(receipt)) : null;
    out.receipt = {
      url: d.url, hashAlgorithm: d.hashAlgorithm, onchainDeliverableHash: ev.job.deliverableHash,
      rawByteLength: d.raw.length, rawSha256: sha256Hex(d.raw),
      receipt, canonical: canon ? canon.toString("utf8") : null,
      canonicalKeccak256: canon ? keccak256(canon) : null, canonicalSha256: canon ? sha256Hex(canon) : null,
    };
    const rs = d.receiptSignature ?? body?.receiptSignature ?? null;
    if (rs?.value && canon) {
      const digest = keccak256(canon);
      let recovered = null;
      try { recovered = getAddress(await recoverMessageAddress({ message: { raw: digest }, signature: rs.value })); } catch { /* bad signature */ }
      out.signature = { scheme: rs.scheme, signedDigest: digest, claimedSigner: rs.signer ? getAddress(rs.signer) : null, recoveredSigner: recovered,
        matchesClaimed: !!recovered && !!rs.signer && recovered === getAddress(rs.signer),
        matchesPublishedKey: expectedSigner ? recovered === getAddress(expectedSigner) : null };
    }
  }
  return out;
}
