// AD-076 (part 3): internal exposure alert for sweep H2 (evaluator-exposure squat with far-deadline jobs).
// Read-only. Watches the JobEscrow JobFunded and EvaluatorRegistry ExposureLocked events through the service's
// existing RPC config (eth_getLogs in bounded ranges + eth_call), and flags:
//   R1 far_deadline_unknown_client: JobFunded by a client that is not one of ours (internal wallets, demo/seed buyers,
//      AGENTCOIN_EXPOSURE_KNOWN_CLIENTS) whose job deadline is more than 7 days after the funding block;
//   R2 evaluator_exposure_over_half: an ExposureLocked whose totalExposure is above 50% of that evaluator's
//      stake-covered exposure (stake * exposureMultiplier).
// Output goes only to internal places: counts in /v1/stats (no addresses) and a JSONL file in the service state dir.
// Nothing is sent anywhere else, nothing is signed, no transaction is made.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseEventLogs } from "viem";

export const FAR_DEADLINE_SECONDS = 7 * 86400;
export const EXPOSURE_SHARE_BPS = 5000; // 50%
export const RULES = { far: "far_deadline_unknown_client", half: "evaluator_exposure_over_half" };

export const WATCH_ABI = [
  { type: "event", name: "JobFunded", inputs: [{ name: "jobId", type: "uint256", indexed: true }, { name: "client", type: "address", indexed: true }, { name: "amount", type: "uint256", indexed: false }] },
  { type: "event", name: "ExposureLocked", inputs: [{ name: "evaluator", type: "address", indexed: true }, { name: "jobId", type: "uint256", indexed: true }, { name: "amount", type: "uint256", indexed: false }, { name: "totalExposure", type: "uint256", indexed: false }] },
];

const lc = (a) => String(a ?? "").toLowerCase();
const s = (v) => (v == null ? null : String(v));

export class ExposureAlert {
  /**
   * @param {object} o
   * @param {string|null} o.file      JSONL alert log (internal; includes addresses)
   * @param {string|null} o.stateFile counters + cursor (JSON)
   * @param {(addr:string)=>boolean} o.isKnown  our own wallets and seed buyers
   * @param {(jobId:bigint)=>Promise<{deadline:bigint|number, evaluator:string}>} o.getJob
   * @param {(evaluator:string)=>Promise<bigint>} o.exposureCap  stake * exposureMultiplier
   */
  constructor({ file = null, stateFile = null, isKnown = () => false, getJob, exposureCap, now = () => Date.now(), farDeadlineSeconds = FAR_DEADLINE_SECONDS, shareBps = EXPOSURE_SHARE_BPS, maxFileBytes = 5_000_000, log = null } = {}) {
    Object.assign(this, { file, stateFile, isKnown, getJob, exposureCap, now, farDeadlineSeconds, shareBps, maxFileBytes, log });
    this.state = { counters: { jobFundedSeen: 0, exposureLockedSeen: 0, alerts: 0, [RULES.far]: 0, [RULES.half]: 0, readErrors: 0 }, lastAlertAt: null, cursor: null, seen: [] };
    if (stateFile && existsSync(stateFile)) {
      try {
        const d = JSON.parse(readFileSync(stateFile, "utf8"));
        this.state = { ...this.state, ...d, counters: { ...this.state.counters, ...(d.counters ?? {}) }, seen: Array.isArray(d.seen) ? d.seen.slice(-2000) : [] };
      } catch {}
    }
    this.seen = new Set(this.state.seen);
  }

  _once(key) {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.state.seen.push(key);
    if (this.state.seen.length > 2000) this.seen.delete(this.state.seen.shift());
    return true;
  }

  _alert(rec) {
    this.state.counters.alerts += 1;
    this.state.counters[rec.rule] += 1;
    this.state.lastAlertAt = new Date(this.now()).toISOString();
    const line = { t: this.state.lastAlertAt, evt: "exposure-alert", ...rec };
    if (this.file) {
      mkdirSync(path.dirname(this.file), { recursive: true });
      try { if (existsSync(this.file) && statSync(this.file).size > this.maxFileBytes) renameSync(this.file, this.file + ".1"); } catch {}
      appendFileSync(this.file, JSON.stringify(line) + "\n");
    }
    this.log?.(line);
    return line;
  }

  /** JobFunded(jobId, client, amount). blockTimestamp (unix s) = the funding time. Returns the alert or null. */
  async onJobFunded({ jobId, client, amount, blockTimestamp = null, blockNumber = null, txHash = null, logIndex = null }) {
    if (!this._once(`f:${txHash}:${logIndex}:${jobId}`)) return null;
    this.state.counters.jobFundedSeen += 1;
    if (this.isKnown(lc(client))) return null;
    let j;
    try {
      j = await this.getJob(BigInt(jobId));
    } catch {
      this.state.counters.readErrors += 1;
      return null;
    }
    const fundedAt = blockTimestamp != null ? Number(blockTimestamp) : Math.floor(this.now() / 1000);
    const ahead = Number(j.deadline) - fundedAt;
    if (ahead <= this.farDeadlineSeconds) return null;
    return this._alert({ rule: RULES.far, jobId: s(jobId), client, evaluator: j.evaluator ?? null, amount: s(amount), deadline: Number(j.deadline), deadlineIso: new Date(Number(j.deadline) * 1000).toISOString(), secondsAfterFunding: ahead, thresholdSeconds: this.farDeadlineSeconds, blockNumber: s(blockNumber), txHash });
  }

  /** ExposureLocked(evaluator, jobId, amount, totalExposure). Returns the alert or null. */
  async onExposureLocked({ evaluator, jobId, amount, totalExposure, blockNumber = null, txHash = null, logIndex = null }) {
    if (!this._once(`l:${txHash}:${logIndex}:${jobId}`)) return null;
    this.state.counters.exposureLockedSeen += 1;
    let cap;
    try {
      cap = BigInt(await this.exposureCap(evaluator));
    } catch {
      this.state.counters.readErrors += 1;
      return null;
    }
    const total = BigInt(totalExposure);
    if (cap <= 0n || total * 10_000n <= cap * BigInt(this.shareBps)) return null;
    return this._alert({ rule: RULES.half, evaluator, jobId: s(jobId), amount: s(amount), totalExposure: s(total), exposureBefore: s(total - BigInt(amount)), stakeCoveredExposure: s(cap), shareBps: Number((total * 10_000n) / cap), thresholdBps: this.shareBps, blockNumber: s(blockNumber), txHash });
  }

  /** Public counts only (no addresses, no job ids). */
  snapshot() {
    const c = this.state.counters;
    return { jobFundedSeen: c.jobFundedSeen, exposureLockedSeen: c.exposureLockedSeen, alerts: c.alerts, farDeadlineUnknownClient: c[RULES.far], evaluatorExposureOverHalf: c[RULES.half], readErrors: c.readErrors, lastAlertAt: this.state.lastAlertAt, cursorBlock: this.state.cursor };
  }

  save() {
    if (!this.stateFile) return;
    mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = this.stateFile + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.stateFile);
  }
}

/**
 * Poller: one tick reads [cursor+1, head-confirmations] (at most maxBlocksPerTick) of escrow + registry logs,
 * oldest first, and feeds them to the alert. First start: head - lookbackBlocks.
 * @param {object} o
 * @param {(address:string, from:bigint, to:bigint)=>Promise<any[]>} o.getLogs raw logs (rawLogsChunked)
 * @param {()=>Promise<bigint>} o.getBlockNumber
 * @param {(n:bigint)=>Promise<bigint>} o.getBlockTimestamp
 */
export function makeExposureWatcher({ alert, escrow, registry, getLogs, getBlockNumber, getBlockTimestamp, confirmations = 2n, lookbackBlocks = 1800n, maxBlocksPerTick = 2000n }) {
  const tsCache = new Map();
  const ts = async (n) => {
    const k = String(n);
    if (!tsCache.has(k)) {
      if (tsCache.size > 500) tsCache.clear();
      tsCache.set(k, await getBlockTimestamp(BigInt(n)));
    }
    return tsCache.get(k);
  };
  let running = false;
  async function tick() {
    if (running) return { skipped: true };
    running = true;
    try {
      const head = BigInt(await getBlockNumber()) - BigInt(confirmations);
      const cur = alert.state.cursor != null ? BigInt(alert.state.cursor) : head - BigInt(lookbackBlocks);
      const from = cur + 1n;
      if (from > head) return { from: s(from), to: s(head), events: 0 };
      const to = from + BigInt(maxBlocksPerTick) - 1n < head ? from + BigInt(maxBlocksPerTick) - 1n : head;
      const [el, rl] = await Promise.all([getLogs(escrow, from, to), registry ? getLogs(registry, from, to) : []]);
      const ev = [
        ...parseEventLogs({ abi: WATCH_ABI, logs: el, eventName: "JobFunded", strict: false }),
        ...parseEventLogs({ abi: WATCH_ABI, logs: rl, eventName: "ExposureLocked", strict: false }),
      ].filter((l) => l.args).sort((a, b) => (BigInt(a.blockNumber) === BigInt(b.blockNumber) ? Number(a.logIndex) - Number(b.logIndex) : BigInt(a.blockNumber) < BigInt(b.blockNumber) ? -1 : 1));
      const alerts = [];
      for (const l of ev) {
        const base = { blockNumber: l.blockNumber, txHash: l.transactionHash, logIndex: l.logIndex };
        const r = l.eventName === "JobFunded"
          ? await alert.onJobFunded({ ...base, jobId: l.args.jobId, client: l.args.client, amount: l.args.amount, blockTimestamp: await ts(l.blockNumber) })
          : await alert.onExposureLocked({ ...base, evaluator: l.args.evaluator, jobId: l.args.jobId, amount: l.args.amount, totalExposure: l.args.totalExposure });
        if (r) alerts.push(r);
      }
      alert.state.cursor = String(to);
      alert.save();
      return { from: s(from), to: s(to), events: ev.length, alerts: alerts.length };
    } finally {
      running = false;
    }
  }
  return { tick };
}
