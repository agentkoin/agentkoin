// AD-080: escrow pause mode. While on, AgentKoin opens no NEW escrow jobs on any route it controls (Exchange escrow
// orders and x402 escrow hires/pay, open-job post/claim, router escrow orders, MCP/A2A place_order, raw escrow job
// txs, the notary's escrow-backed payment, the x402 facilitator for EscrowDepositRoute payTo). Direct-mode orders and
// every read endpoint keep working. Existing jobs are unaffected (refund, verdict and finalize paths stay open).
//
// On when either:
//   - the operator flag AGENTCOIN_ESCROW_PAUSED=1 (or true/yes/on), or
//   - JobEscrow.paused() == true on chain (cached read, default 60 s; a failed or reverting read keeps the last
//     known value, and an escrow without paused() (older testnet deployment) counts as not paused).
//
// Uniform refusal body (field style of AD-071 caps / AD-076 DEADLINE_TOO_FAR), HTTP 503 + Retry-After:
//   {error, reason_code: "ESCROW_PAUSED", retryable: true, message, retry_after_seconds, escrow_paused: {...},
//    direct_mode, next_step}

export const ESCROW_PAUSED = "ESCROW_PAUSED";
export const ESCROW_PAUSED_MESSAGE = "escrow temporarily paused for a security fix";
export const ESCROW_PAUSED_RETRY_SECONDS = 3600;

const FLAG_ON = /^(1|true|yes|on)$/i;
export const escrowPauseFlagFromEnv = (env = process.env) => FLAG_ON.test(String(env.AGENTCOIN_ESCROW_PAUSED ?? "").trim());

const st = { flag: false, readPaused: null, ttlMs: 60_000, chain: null, checkedAt: 0, readError: null, inflight: null, now: () => Date.now(), refusals: 0, contract: null, directAvailable: null };

/** Configure once at startup (tests call it again). readPaused: async () => boolean (JobEscrow.paused()). */
export function configureEscrowPause({ flag = escrowPauseFlagFromEnv(), readPaused = null, ttlMs = 60_000, now = () => Date.now(), contract = null, directAvailable = null } = {}) {
  Object.assign(st, { flag: !!flag, readPaused, ttlMs, now, chain: null, checkedAt: 0, readError: null, inflight: null, refusals: 0, contract, directAvailable });
}

/** Refresh the cached on-chain value (single flight). Never throws. */
export async function refreshEscrowPause() {
  if (!st.readPaused) return st.chain;
  if (st.inflight) return st.inflight;
  st.inflight = (async () => {
    try {
      const v = await st.readPaused();
      st.chain = v === true;
      st.readError = null;
    } catch (e) {
      const msg = String(e?.shortMessage ?? e?.message ?? e);
      // no paused() on this escrow (reverts / not in ABI): not pausable on chain -> false; transport errors keep the last value
      if (/revert|returned no data|function .* not found|AbiFunctionNotFound/i.test(msg)) st.chain = false;
      st.readError = msg.slice(0, 120);
    } finally {
      st.checkedAt = st.now();
      st.inflight = null;
    }
    return st.chain;
  })();
  return st.inflight;
}

const stale = () => st.readPaused && st.now() - st.checkedAt >= st.ttlMs;

/** Synchronous view (cached). Starts a background refresh when stale. */
export function escrowPausedSync() {
  if (stale() && !st.inflight) refreshEscrowPause().catch(() => {});
  return st.flag || st.chain === true;
}

/** Async view: refreshes first when the cache is stale. */
export async function escrowPaused() {
  if (st.flag) return true;
  if (stale()) await refreshEscrowPause();
  return st.chain === true;
}

export function escrowPauseStatus() {
  const paused = st.flag || st.chain === true;
  return {
    paused,
    reason_code: paused ? ESCROW_PAUSED : null,
    message: paused ? ESCROW_PAUSED_MESSAGE : null,
    source: { operatorFlag: st.flag, onchainPaused: st.chain, onchainCheckedAt: st.checkedAt ? new Date(st.checkedAt).toISOString() : null },
    ...(st.contract ? { contract: st.contract } : {}),
    affects: "new escrow jobs only; direct-mode orders, existing jobs and read endpoints are unaffected",
  };
}

/** Refusal body. surface = short machine label of the route that refused. */
export function escrowPausedBody({ surface = null } = {}) {
  const direct = typeof st.directAvailable === "function" ? !!st.directAvailable() : st.directAvailable;
  return {
    error: ESCROW_PAUSED_MESSAGE,
    reason_code: ESCROW_PAUSED,
    retryable: true,
    message: ESCROW_PAUSED_MESSAGE,
    retry_after_seconds: ESCROW_PAUSED_RETRY_SECONDS,
    ...(surface ? { surface } : {}),
    escrow_paused: { operatorFlag: st.flag, onchainPaused: st.chain, ...(st.contract ? { contract: st.contract } : {}) },
    direct_mode: direct == null ? "see the listing's mode options" : direct ? "available: mode \"direct\" orders are accepted" : "not offered on this instance",
    existing_jobs: "unaffected: refunds, verdicts and finalize keep working",
    next_step: "retry later; GET /v1/escrow/status reports when escrow mode is available again",
  };
}

export class EscrowPausedError extends Error {
  constructor(body) {
    const { error, ...extra } = body;
    super(error);
    this.name = "EscrowPausedError";
    this.status = 503;
    this.code = ESCROW_PAUSED;
    this.extra = extra;
    this.body = body;
    this.retryAfterSeconds = ESCROW_PAUSED_RETRY_SECONDS;
  }
}

export const escrowPausedRefusals = () => st.refusals;

/** Throws when paused (sync, cached). makeError({error, ...extra}) lets callers use their own error class. */
export function assertEscrowOpen({ surface = null, makeError = null } = {}) {
  if (!escrowPausedSync()) return;
  st.refusals += 1;
  const body = escrowPausedBody({ surface });
  throw makeError ? makeError(body) : new EscrowPausedError(body);
}

/** Async variant (refreshes a stale cache first). */
export async function assertEscrowOpenAsync(opts = {}) {
  await escrowPaused();
  return assertEscrowOpen(opts);
}

/** Non-throwing variant: null when open, else the counted refusal body. */
export function escrowPausedProblem({ surface = null } = {}) {
  if (!escrowPausedSync()) return null;
  st.refusals += 1;
  return escrowPausedBody({ surface });
}
