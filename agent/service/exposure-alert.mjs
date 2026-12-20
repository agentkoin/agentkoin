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
// AD-118 (interim live-v1 sybil-job alerts, Aperantos report Dec 20): three more rules on the same log-free poll:
//   S1 tiny_job_active_evaluator: an Open/Funded job naming an active evaluator with amount <= tinyJobAmount, or a
//      Submitted job (awaiting verdict, the state where timeoutRelease can slash) with amount <= tinyJobAmount.
//   S2 evaluator_job_burst: >= burstCount jobs in Open/Funded/Submitted name the same active evaluator (concurrently).
//      Fires on the crossing, re-arms when the count drops below burstCount.
//   S3 verdict_window_closing: a Submitted job whose verdict deadline (submittedAt + evalWindow of its config version)
//      is <= verdictWarnSeconds away (level warn), <= verdictUrgentSeconds away (level urgent) or passed while still
//      Submitted (level overdue). Each level fires once per job.
// Tracked jobs (Open/Funded/Submitted) are re-read every tick so state changes and submissions are seen; every new rule
// is deduplicated through the persisted "seen" set, so a job is not re-alerted every 60 s or after a restart.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const FAR_DEADLINE_SECONDS = 7 * 86400;
export const EXPOSURE_SHARE_BPS = 5000; // 50%
export const RULES = { far: "far_deadline_unknown_client", half: "evaluator_exposure_over_half", tiny: "tiny_job_active_evaluator", burst: "evaluator_job_burst", verdict: "verdict_window_closing" };
// JobEscrow.State: 0 None, 1 Open (unfunded), 2 Funded, 3 Submitted, 4 Completed, 5 Rejected, 6 Partial, 7 Disputed, 8 Settled, 9 Expired, 10 Cancelled
export const STATE_OPEN = 1;
export const STATE_FUNDED = 2;
export const STATE_SUBMITTED = 3;
export const TRACKED_STATES = new Set([1, 2, 3]);
export const SYBIL_RULES = { tiny: "tiny_job_active_evaluator", burst: "evaluator_job_burst", verdict: "verdict_window_closing" };
export const SYBIL_DEFAULTS = { tinyJobAmount: 1_000_000n, burstCount: 3, verdictWarnSeconds: 6 * 3600, verdictUrgentSeconds: 2 * 3600, evalWindowSeconds: 86400 };

/** Thresholds from env (atomic USDC for the tiny-job amount, counts, seconds). Invalid or negative values fall back to the default. */
export function sybilConfigFromEnv(env = process.env) {
  const num = (k, d, { bigint = false, min = 0 } = {}) => {
    const raw = env[k];
    if (raw == null || String(raw).trim() === "") return d;
    try { const v = bigint ? BigInt(String(raw).trim()) : Number(String(raw).trim()); if (bigint ? v < BigInt(min) : !(Number.isFinite(v) && v >= min)) return d; return bigint ? v : Math.floor(v); } catch { return d; }
  };
  return {
    tinyJobAmount: num("AGENTCOIN_ALERT_TINY_JOB_USDC", SYBIL_DEFAULTS.tinyJobAmount, { bigint: true }),
    burstCount: num("AGENTCOIN_ALERT_EVALUATOR_BURST_COUNT", SYBIL_DEFAULTS.burstCount, { min: 1 }),
    verdictWarnSeconds: num("AGENTCOIN_ALERT_VERDICT_WINDOW_REMAINING_SEC", SYBIL_DEFAULTS.verdictWarnSeconds),
    verdictUrgentSeconds: num("AGENTCOIN_ALERT_VERDICT_WINDOW_URGENT_SEC", SYBIL_DEFAULTS.verdictUrgentSeconds),
  };
}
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
  constructor({ file = null, stateFile = null, isKnown = () => false, now = () => Date.now(), farDeadlineSeconds = FAR_DEADLINE_SECONDS, shareBps = EXPOSURE_SHARE_BPS, maxFileBytes = 5_000_000, log = null, sybil = {} } = {}) {
    Object.assign(this, { file, stateFile, isKnown, now, farDeadlineSeconds, shareBps, maxFileBytes, log });
    this.sybil = { ...SYBIL_DEFAULTS, ...Object.fromEntries(Object.entries(sybil ?? {}).filter(([, v]) => v != null)) };
    this.state = { counters: { jobsRead: 0, jobFundedSeen: 0, evaluatorChecks: 0, alerts: 0, [RULES.far]: 0, [RULES.half]: 0, [RULES.tiny]: 0, [RULES.burst]: 0, [RULES.verdict]: 0, readErrors: 0 }, lastAlertAt: null, lastTickAt: null, cursor: null, lastJobId: null, pending: [], evaluators: [], over: {}, seen: [], tracked: [], burst: {} };
    if (stateFile && existsSync(stateFile)) {
      try {
        const d = JSON.parse(readFileSync(stateFile, "utf8"));
        this.state = { ...this.state, ...d, counters: { ...this.state.counters, ...(d.counters ?? {}) }, seen: Array.isArray(d.seen) ? d.seen.slice(-2000) : [], pending: Array.isArray(d.pending) ? d.pending : [], evaluators: Array.isArray(d.evaluators) ? d.evaluators : [], over: d.over && typeof d.over === "object" ? d.over : {}, tracked: Array.isArray(d.tracked) ? d.tracked : [], burst: d.burst && typeof d.burst === "object" ? d.burst : {} };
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

  // ---------------- AD-118 sybil-job / verdict-window rules ----------------

  /** Record the latest read of a job. Keeps Open/Funded/Submitted jobs that name an evaluator; drops the rest. */
  trackJob({ jobId, job, nowS }) {
    const id = String(jobId);
    const st = Number(job.state);
    const ev = job.evaluator;
    const list = this.state.tracked;
    const i = list.findIndex((t) => t.id === id);
    if (!TRACKED_STATES.has(st) || !ev || lc(ev) === ZERO) { if (i >= 0) list.splice(i, 1); return; }
    const rec = { id, evaluator: ev, state: st, amount: s(job.amount), submittedAt: job.submittedAt != null ? Number(job.submittedAt) : 0, providerBond: job.providerBond != null ? s(job.providerBond) : null, configVersion: job.configVersion != null ? Number(job.configVersion) : null, since: i >= 0 ? list[i].since : Number(nowS) };
    if (i >= 0) list[i] = rec; else list.push(rec);
  }

  /** Job ids the poller should re-read this tick (bounded; oldest first-seen dropped beyond maxTracked). */
  trackedIds(maxTracked = 300) {
    if (this.state.tracked.length > maxTracked) this.state.tracked = this.state.tracked.slice(-maxTracked);
    return this.state.tracked.map((t) => t.id);
  }

  /**
   * Evaluate S1-S3 on the tracked jobs after a tick's reads.
   * @param active Map(lowercase evaluator -> boolean active)
   * @param evalWindows Map(configVersion -> seconds); falls back to evalWindowSeconds
   */
  checkSybil({ nowS, active = new Map(), evalWindows = new Map(), evalWindowSeconds = this.sybil.evalWindowSeconds, blockNumber = null }) {
    const out = [];
    const cfg = this.sybil;
    const isActive = (ev) => active.get(lc(ev)) === true;
    const byEv = new Map();
    for (const t of this.state.tracked) {
      const amount = BigInt(t.amount ?? 0);
      const act = isActive(t.evaluator);
      // S1 tiny job
      if (act && amount <= BigInt(cfg.tinyJobAmount) && this._once("tiny:" + t.id)) {
        out.push(this._alert({ rule: RULES.tiny, jobId: t.id, evaluator: t.evaluator, amount: t.amount, providerBond: t.providerBond, state: t.state, awaitingVerdict: t.state === STATE_SUBMITTED, thresholdAmount: s(cfg.tinyJobAmount), blockNumber: s(blockNumber) }));
      }
      if (act) { const k = lc(t.evaluator); if (!byEv.has(k)) byEv.set(k, { evaluator: t.evaluator, ids: [] }); byEv.get(k).ids.push(t.id); }
      // S3 verdict window
      if (t.state === STATE_SUBMITTED && t.submittedAt > 0) {
        const win = Number(evalWindows.get(t.configVersion) ?? evalWindowSeconds);
        const deadline = t.submittedAt + win;
        const remaining = deadline - Number(nowS);
        let level = null;
        if (remaining <= 0) level = "overdue";
        else if (remaining <= cfg.verdictUrgentSeconds) level = "urgent";
        else if (remaining <= cfg.verdictWarnSeconds) level = "warn";
        if (level && this._once("vw:" + t.id + ":" + level)) {
          out.push(this._alert({ rule: RULES.verdict, level, jobId: t.id, evaluator: t.evaluator, amount: t.amount, state: t.state, submittedAt: t.submittedAt, verdictDeadline: deadline, verdictDeadlineIso: new Date(deadline * 1000).toISOString(), secondsRemaining: remaining, hoursRemaining: Math.round((remaining / 3600) * 100) / 100, evalWindowSeconds: win, warnSeconds: cfg.verdictWarnSeconds, urgentSeconds: cfg.verdictUrgentSeconds, blockNumber: s(blockNumber) }));
        }
      }
    }
    // S2 burst
    for (const k of Object.keys(this.state.burst)) if (!byEv.has(k)) delete this.state.burst[k];
    for (const [k, g] of byEv) {
      const n = g.ids.length;
      if (n >= cfg.burstCount) {
        if (!this.state.burst[k]) {
          this.state.burst[k] = true;
          out.push(this._alert({ rule: RULES.burst, evaluator: g.evaluator, jobCount: n, jobIds: g.ids.slice(-20), burstCount: cfg.burstCount, blockNumber: s(blockNumber) }));
        }
      } else delete this.state.burst[k];
    }
    return out;
  }

  /** Public counts only (no addresses, no job ids). */
  snapshot() {
    const c = this.state.counters;
    return { mode: "poll", jobsRead: c.jobsRead, jobFundedSeen: c.jobFundedSeen, evaluatorChecks: c.evaluatorChecks, evaluatorsWatched: this.state.evaluators.length, pendingUnfunded: this.state.pending.length, alerts: c.alerts, farDeadlineUnknownClient: c[RULES.far], evaluatorExposureOverHalf: c[RULES.half], tinyJobActiveEvaluator: c[RULES.tiny] ?? 0, evaluatorJobBurst: c[RULES.burst] ?? 0, verdictWindowClosing: c[RULES.verdict] ?? 0, trackedJobs: this.state.tracked.length, readErrors: c.readErrors, lastAlertAt: this.state.lastAlertAt, lastTickAt: this.state.lastTickAt, lastJobId: this.state.lastJobId, cursorBlock: this.state.cursor };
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
export function makeExposureWatcher({ alert, getHead, getJobCount, getJob, getEvaluatorInfo, getExposureMultiplier, evaluators = () => [], backfillJobs = 20, maxJobsPerTick = 50, maxPending = 200, pendingMaxAgeSeconds = 7 * 86400, maxEvaluators = 100, concurrency = 4, getMinStake = null, getEvalWindow = null, maxTracked = 300, trackedMaxAgeSeconds = 14 * 86400 }) {
  // AD-118 rules run only when the caller supplies getJob records with submittedAt (the app does) or asks explicitly.
  const sybilOn = typeof alert.trackJob === "function";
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
      const pendSet = new Set(pend.map((p) => String(p.id)));
      // AD-118: re-read tracked Open/Funded/Submitted jobs so funding, submission and verdicts are observed.
      const tracked = sybilOn ? alert.trackedIds(maxTracked).filter((id) => !freshSet.has(id) && !pendSet.has(id)) : [];
      const ids = [...fresh, ...pend.map((p) => BigInt(p.id)), ...tracked.map((id) => BigInt(id))];
      const jobs = await inBatches(ids, concurrency, async (id) => ({ id, job: await getJob(id) }));
      st.counters.jobsRead += jobs.length;
      const alerts = [];
      const touched = new Map();
      const evs = new Set(st.evaluators.map(lc));
      const nextPending = [];
      for (const { id, job } of jobs) {
        const a = alert.onJob({ jobId: id, job, nowS, blockNumber: head.number });
        if (a) alerts.push(a);
        if (sybilOn) alert.trackJob({ jobId: id, job, nowS });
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
      if (sybilOn) st.tracked = st.tracked.filter((t) => nowS - Number(t.since ?? nowS) <= trackedMaxAgeSeconds);
      if (st.evaluators.length > maxEvaluators) st.evaluators = st.evaluators.slice(-maxEvaluators);
      const watch = [];
      const w = new Set();
      for (const e of [...evaluators(), ...st.evaluators]) if (e && lc(e) !== ZERO && !w.has(lc(e))) { w.add(lc(e)); watch.push(e); }
      const list = watch.slice(0, maxEvaluators);
      const active = new Map();
      if (list.length) {
        const mult = await getExposureMultiplier();
        const minStake = sybilOn && getMinStake ? BigInt(await getMinStake()) : null;
        const infos = await inBatches(list, concurrency, async (ev) => ({ ev, info: await getEvaluatorInfo(ev) }));
        for (const { ev, info } of infos) {
          const a = alert.onEvaluator({ evaluator: ev, info, exposureMultiplier: mult, jobId: touched.get(lc(ev)) ?? null, blockNumber: head.number });
          if (a) alerts.push(a);
          // EvaluatorRegistry.isActive: stake >= minStake and not unbonding. Without a minStake read, stake > 0 stands in.
          const stake = BigInt(info.stake ?? 0);
          active.set(lc(ev), Number(info.unbondingEndsAt ?? 0) === 0 && (minStake != null ? stake >= minStake : stake > 0n));
        }
      }
      if (sybilOn) {
        const evalWindows = new Map();
        if (getEvalWindow) {
          const versions = [...new Set(st.tracked.filter((t) => t.state === STATE_SUBMITTED && t.configVersion != null).map((t) => t.configVersion))];
          for (const v of versions.slice(0, 10)) { try { evalWindows.set(v, Number(await getEvalWindow(v))); } catch {} }
        }
        for (const a of alert.checkSybil({ nowS, active, evalWindows, blockNumber: head.number })) alerts.push(a);
      }
      st.lastJobId = String(upTo);
      st.cursor = String(head.number);
      st.lastTickAt = new Date(alert.now()).toISOString();
      alert.save();
      return { block: s(head.number), jobCount: s(count), newJobs: fresh.length, rechecked: pend.length, recheckedTracked: tracked.length, evaluators: list.length, alerts: alerts.length, lastJobId: s(upTo) };
    } finally {
      running = false;
    }
  }
  return { tick };
}
