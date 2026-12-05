// AD-076 (part 3): internal exposure alert for sweep H2 (evaluator-exposure squat with far-deadline jobs).
// AD-076c: log-free. Polls plain eth_call reads every 60 s (no eth_getLogs; the mainnet RPC refuses log queries):
//   JobEscrow.jobCount() + getJob(id) for every new job id (and re-reads jobs still Open/unfunded),
//   EvaluatorRegistry.evaluatorInfo(ev) + config().exposureMultiplier for each watched evaluator
//   (the reference evaluator, configured evaluators, and every evaluator named on a job it has read).
// Rules:
//   R1 far_deadline_unknown_client: a job holding funds (Funded..Disputed) whose client is not one of ours (internal
//      wallets, demo/seed buyers, AGENTCOIN_EXPOSURE_KNOWN_CLIENTS) and whose deadline is more than 7 days after the
//      block time at which the poller first sees it funded. Funding happened at or before that time, so the true
//      deadline-after-funding is at least this value (no false positives; at most one poll interval of slack).
//   R2 evaluator_exposure_over_half: an evaluator whose current exposure is above 50% of its stake-covered exposure
//      (stake * exposureMultiplier). Fires on the crossing (below -> above), re-arms when it drops back.
// Output goes only to internal places: counts in /v1/stats (no addresses) and a JSONL file in the service state dir.
// Nothing is sent anywhere else, nothing is signed, no transaction is made.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const FAR_DEADLINE_SECONDS = 7 * 86400;
export const EXPOSURE_SHARE_BPS = 5000; // 50%
export const RULES = { far: "far_deadline_unknown_client", half: "evaluator_exposure_over_half" };
// JobEscrow.State: 0 None, 1 Open (unfunded), 2 Funded, 3 Submitted, 4 Completed, 5 Rejected, 6 Partial, 7 Disputed, 8 Settled, 9 Expired, 10 Cancelled
export const STATE_OPEN = 1;
export const HOLDS_FUNDS = new Set([2, 3, 4, 5, 6, 7]);
const ZERO = "0x0000000000000000000000000000000000000000";

const lc = (a) => String(a ?? "").toLowerCase();
const s = (v) => (v == null ? null : String(v));

export class ExposureAlert {
  /**
   * @param {object} o
   * @param {string|null} o.file      JSONL alert log (internal; includes addresses)
   * @param {string|null} o.stateFile counters + last job id + watched evaluators (JSON)
   * @param {(addr:string)=>boolean} o.isKnown  our own wallets and seed buyers
   */
  constructor({ file = null, stateFile = null, isKnown = () => false, now = () => Date.now(), farDeadlineSeconds = FAR_DEADLINE_SECONDS, shareBps = EXPOSURE_SHARE_BPS, maxFileBytes = 5_000_000, log = null } = {}) {
    Object.assign(this, { file, stateFile, isKnown, now, farDeadlineSeconds, shareBps, maxFileBytes, log });
    this.state = { counters: { jobsRead: 0, jobFundedSeen: 0, evaluatorChecks: 0, alerts: 0, [RULES.far]: 0, [RULES.half]: 0, readErrors: 0 }, lastAlertAt: null, lastTickAt: null, cursor: null, lastJobId: null, pending: [], evaluators: [], over: {}, seen: [] };
    if (stateFile && existsSync(stateFile)) {
      try {
        const d = JSON.parse(readFileSync(stateFile, "utf8"));
        this.state = { ...this.state, ...d, counters: { ...this.state.counters, ...(d.counters ?? {}) }, seen: Array.isArray(d.seen) ? d.seen.slice(-2000) : [], pending: Array.isArray(d.pending) ? d.pending : [], evaluators: Array.isArray(d.evaluators) ? d.evaluators : [], over: d.over && typeof d.over === "object" ? d.over : {} };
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

  /** A job read with getJob. nowS = block time of the poll. Counted once per job id once it holds funds. Returns the alert or null. */
  onJob({ jobId, job, nowS, blockNumber = null }) {
    if (!HOLDS_FUNDS.has(Number(job.state))) return null;
    if (!this._once(`f:${jobId}`)) return null;
    this.state.counters.jobFundedSeen += 1;
    if (this.isKnown(lc(job.client))) return null;
    const ahead = Number(job.deadline) - Number(nowS);
    if (ahead <= this.farDeadlineSeconds) return null;
    return this._alert({ rule: RULES.far, jobId: s(jobId), client: job.client, evaluator: job.evaluator ?? null, amount: s(job.amount), state: Number(job.state), deadline: Number(job.deadline), deadlineIso: new Date(Number(job.deadline) * 1000).toISOString(), secondsAheadWhenSeen: ahead, seenAtBlockTime: Number(nowS), thresholdSeconds: this.farDeadlineSeconds, blockNumber: s(blockNumber) });
  }

  /** evaluatorInfo(ev) = {stake, exposure, openJobs}. Alerts on the crossing above shareBps of stake * multiplier. */
  onEvaluator({ evaluator, info, exposureMultiplier, jobId = null, blockNumber = null }) {
    this.state.counters.evaluatorChecks += 1;
    const cap = BigInt(info.stake) * BigInt(exposureMultiplier);
    const total = BigInt(info.exposure);
    const over = cap > 0n && total * 10_000n > cap * BigInt(this.shareBps);
    const k = lc(evaluator);
    const was = !!this.state.over[k];
    if (over) this.state.over[k] = true;
    else delete this.state.over[k];
    if (!over || was) return null;
    return this._alert({ rule: RULES.half, evaluator, jobId: s(jobId), totalExposure: s(total), stakeCoveredExposure: s(cap), stake: s(info.stake), openJobs: info.openJobs != null ? Number(info.openJobs) : null, shareBps: Number((total * 10_000n) / cap), thresholdBps: this.shareBps, blockNumber: s(blockNumber) });
  }

  /** Public counts only (no addresses, no job ids). */
  snapshot() {
    const c = this.state.counters;
    return { mode: "poll", jobsRead: c.jobsRead, jobFundedSeen: c.jobFundedSeen, evaluatorChecks: c.evaluatorChecks, evaluatorsWatched: this.state.evaluators.length, pendingUnfunded: this.state.pending.length, alerts: c.alerts, farDeadlineUnknownClient: c[RULES.far], evaluatorExposureOverHalf: c[RULES.half], readErrors: c.readErrors, lastAlertAt: this.state.lastAlertAt, lastTickAt: this.state.lastTickAt, lastJobId: this.state.lastJobId, cursorBlock: this.state.cursor };
  }

  save() {
    if (!this.stateFile) return;
    mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = this.stateFile + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.stateFile);
  }
}

async function inBatches(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  return out;
}

/**
 * Log-free poller. One tick: head block (number + time), jobCount, getJob for new ids (first start: the last
 * backfillJobs ids) and for jobs still Open, then evaluatorInfo for every watched evaluator. Any failed read
 * throws (the caller counts readErrors); the last job id only advances after a full successful tick.
 * @param {object} o
 * @param {()=>Promise<{number:bigint,timestamp:bigint}>} o.getHead
 * @param {()=>Promise<bigint>} o.getJobCount
 * @param {(id:bigint)=>Promise<{client:string,evaluator:string,state:number,deadline:bigint,amount:bigint}>} o.getJob
 * @param {(ev:string)=>Promise<{stake:bigint,exposure:bigint,openJobs:number}>} o.getEvaluatorInfo
 * @param {()=>Promise<bigint|number>} o.getExposureMultiplier
 * @param {()=>string[]} [o.evaluators] configured evaluators (reference + known)
 */
export function makeExposureWatcher({ alert, getHead, getJobCount, getJob, getEvaluatorInfo, getExposureMultiplier, evaluators = () => [], backfillJobs = 20, maxJobsPerTick = 50, maxPending = 200, pendingMaxAgeSeconds = 7 * 86400, maxEvaluators = 100, concurrency = 4 }) {
  let running = false;
  async function tick() {
    if (running) return { skipped: true };
    running = true;
    const st = alert.state;
    try {
      const head = await getHead();
      const nowS = Number(head.timestamp);
      const count = BigInt(await getJobCount());
      const last = st.lastJobId != null ? BigInt(st.lastJobId) : count > BigInt(backfillJobs) ? count - BigInt(backfillJobs) : 0n;
      const upTo = last + BigInt(maxJobsPerTick) < count ? last + BigInt(maxJobsPerTick) : count;
      const fresh = [];
      for (let i = last + 1n; i <= upTo; i++) fresh.push(i);
      const freshSet = new Set(fresh.map(String));
      const pend = st.pending.filter((p) => !freshSet.has(String(p.id)));
      const ids = [...fresh, ...pend.map((p) => BigInt(p.id))];
      const jobs = await inBatches(ids, concurrency, async (id) => ({ id, job: await getJob(id) }));
      st.counters.jobsRead += jobs.length;
      const alerts = [];
      const touched = new Map();
      const evs = new Set(st.evaluators.map(lc));
      const nextPending = [];
      for (const { id, job } of jobs) {
        const a = alert.onJob({ jobId: id, job, nowS, blockNumber: head.number });
        if (a) alerts.push(a);
        const state = Number(job.state);
        if (state === STATE_OPEN) {
          const since = pend.find((p) => String(p.id) === String(id))?.since ?? nowS;
          if (nowS - since <= pendingMaxAgeSeconds) nextPending.push({ id: String(id), since });
        }
        if ((state === STATE_OPEN || HOLDS_FUNDS.has(state)) && job.evaluator && lc(job.evaluator) !== ZERO) {
          if (!evs.has(lc(job.evaluator))) { evs.add(lc(job.evaluator)); st.evaluators.push(job.evaluator); }
          touched.set(lc(job.evaluator), String(id));
        }
      }
      st.pending = nextPending.slice(-maxPending);
      if (st.evaluators.length > maxEvaluators) st.evaluators = st.evaluators.slice(-maxEvaluators);
      const watch = [];
      const w = new Set();
      for (const e of [...evaluators(), ...st.evaluators]) if (e && lc(e) !== ZERO && !w.has(lc(e))) { w.add(lc(e)); watch.push(e); }
      const list = watch.slice(0, maxEvaluators);
      if (list.length) {
        const mult = await getExposureMultiplier();
        const infos = await inBatches(list, concurrency, async (ev) => ({ ev, info: await getEvaluatorInfo(ev) }));
        for (const { ev, info } of infos) {
          const a = alert.onEvaluator({ evaluator: ev, info, exposureMultiplier: mult, jobId: touched.get(lc(ev)) ?? null, blockNumber: head.number });
          if (a) alerts.push(a);
        }
      }
      st.lastJobId = String(upTo);
      st.cursor = String(head.number);
      st.lastTickAt = new Date(alert.now()).toISOString();
      alert.save();
      return { block: s(head.number), jobCount: s(count), newJobs: fresh.length, rechecked: pend.length, evaluators: list.length, alerts: alerts.length, lastJobId: s(upTo) };
    } finally {
      running = false;
    }
  }
  return { tick };
}
