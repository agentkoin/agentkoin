// AD-076: 30-day ceiling on escrow job deadlines on every route AgentKoin controls (notary, Exchange hires and
// post_job, x402 deposit/hire routes and the facilitator, MCP tools, router orders). Context: security sweep H2
// (2026-12-05): one wallet can hold an evaluator's whole stake-covered exposure with a far-deadline job.
// The deployed JobEscrow v1 has no deadline ceiling, so this is a service-side refusal; escrow v2 (ad066) adds it on chain.
//
// Uniform refusal body (same field style as the AD-071 cap body):
//   {error, reason_code: "DEADLINE_TOO_FAR", field, requested_deadline, requested_seconds, max_deadline,
//    max_deadline_iso, max_deadline_seconds, retryable: false, next_step}
// HTTP status 400. retryable is false: the same request is refused again; a shorter deadline is accepted.

export const MAX_JOB_DEADLINE_SECONDS = 30 * 86400; // 2,592,000 s
export const DEADLINE_TOO_FAR = "DEADLINE_TOO_FAR";

const nowSec = () => Math.floor(Date.now() / 1000);
const toNum = (v) => (typeof v === "bigint" ? Number(v) : Number(v));

/** Refusal body. `nowS` = the reference time (unix s) the deadline is measured from. */
export function deadlineTooFarBody({ nowS = nowSec(), field = "deadlineSeconds", requestedSeconds = null, requestedDeadline = null } = {}) {
  const max = Math.floor(toNum(nowS)) + MAX_JOB_DEADLINE_SECONDS;
  const rs = requestedSeconds != null ? toNum(requestedSeconds) : requestedDeadline != null ? toNum(requestedDeadline) - Math.floor(toNum(nowS)) : null;
  const rd = requestedDeadline != null ? toNum(requestedDeadline) : requestedSeconds != null ? Math.floor(toNum(nowS)) + toNum(requestedSeconds) : null;
  const relative = requestedSeconds != null;
  return {
    error: `job deadline is more than 30 days (${MAX_JOB_DEADLINE_SECONDS} s) after now`,
    reason_code: DEADLINE_TOO_FAR,
    field,
    requested_deadline: Number.isFinite(rd) ? rd : null,
    requested_seconds: Number.isFinite(rs) ? rs : null,
    max_deadline: max,
    max_deadline_iso: new Date(max * 1000).toISOString(),
    max_deadline_seconds: MAX_JOB_DEADLINE_SECONDS,
    retryable: false,
    next_step: relative
      ? `${field} <= ${MAX_JOB_DEADLINE_SECONDS} (30 days) is accepted`
      : `${field} <= ${max} (now + 30 days, unix seconds) is accepted`,
  };
}

/** Error carrying the uniform body. status 400; `extra` = body without `error` (RouterError/ExchangeError convention). */
export class DeadlineTooFarError extends Error {
  constructor(body) {
    const { error, ...extra } = body;
    super(error);
    this.name = "DeadlineTooFarError";
    this.status = 400;
    this.code = DEADLINE_TOO_FAR;
    this.extra = extra;
    this.body = body;
  }
}

// In-process count of refusals (all routes). /v1/stats shows the count only.
let refusals = 0;
export const deadlineRefusals = () => refusals;
export const resetDeadlineRefusals = () => { refusals = 0; };

function refuse(body, makeError) {
  refusals += 1;
  throw makeError ? makeError(body) : new DeadlineTooFarError(body);
}

/** Relative deadline (seconds from now). Throws DeadlineTooFarError when > 30 days. Returns the number. */
export function checkDeadlineSeconds(seconds, { nowS = nowSec(), field = "deadlineSeconds", makeError = null } = {}) {
  const s = toNum(seconds);
  if (Number.isFinite(s) && s > MAX_JOB_DEADLINE_SECONDS) refuse(deadlineTooFarBody({ nowS, field, requestedSeconds: s }), makeError);
  return s;
}

/** Absolute deadline (unix s). Throws DeadlineTooFarError when > nowS + 30 days. Returns the input unchanged. */
export function checkDeadline(deadline, { nowS = nowSec(), field = "deadline", makeError = null } = {}) {
  const d = toNum(deadline);
  if (Number.isFinite(d) && d > Math.floor(toNum(nowS)) + MAX_JOB_DEADLINE_SECONDS) refuse(deadlineTooFarBody({ nowS, field, requestedDeadline: d }), makeError);
  return deadline;
}

/** Non-throwing variant for verify-style paths: null when ok, else the refusal body (counted). */
export function deadlineProblem(deadline, { nowS = nowSec(), field = "deadline" } = {}) {
  const d = toNum(deadline);
  if (Number.isFinite(d) && d > Math.floor(toNum(nowS)) + MAX_JOB_DEADLINE_SECONDS) {
    refusals += 1;
    return deadlineTooFarBody({ nowS, field, requestedDeadline: d });
  }
  return null;
}

/** Same for a relative value. */
export function deadlineSecondsProblem(seconds, { nowS = nowSec(), field = "deadlineSeconds" } = {}) {
  const s = toNum(seconds);
  if (Number.isFinite(s) && s > MAX_JOB_DEADLINE_SECONDS) {
    refusals += 1;
    return deadlineTooFarBody({ nowS, field, requestedSeconds: s });
  }
  return null;
}

/** Our own configured deadlines (env): capped at 30 days, with one log line when capped. Never throws. */
export function capOwnDeadlineSeconds(seconds, label = "deadlineSeconds", log = (x) => console.warn(JSON.stringify(x))) {
  const s = toNum(seconds);
  if (Number.isFinite(s) && s > MAX_JOB_DEADLINE_SECONDS) {
    log({ t: new Date().toISOString(), evt: "deadline-config-capped", label, configured: s, used: MAX_JOB_DEADLINE_SECONDS });
    return MAX_JOB_DEADLINE_SECONDS;
  }
  return s;
}
