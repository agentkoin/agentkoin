// AD-069b: last-known-good cache for the chain values behind /openapi.json and every 402 (route address, escrow fee
// config, evaluator stake). Reads stay live (a short fresh window only collapses bursts into one RPC round trip). When the
// RPC is unreachable the last good value is served for a bounded time; with nothing cached the caller gets a 503 with
// Retry-After and a machine-readable body instead of a 500 "internal error".
//
// TTLs (env-overridable, clamped to 60..300 s for the stale window):
//  - fresh 5 s: a value younger than this is reused without an RPC call (burst collapsing, single flight).
//  - stale 120 s: the value served when the RPC is down. These values are effectively static: payTo is a CREATE2
//    function of the offer, feeBps/evaluatorFeeBps change only through the escrow owner, the evaluator stake changes
//    only on a stake/unstake tx. Settlement re-verifies everything on chain (route check, stake, config), so a
//    requirement built from a 2-minute-old read cannot move funds anywhere a fresh one would not. 120 s is well inside
//    the 300 s x402 maxTimeoutSeconds, so a buyer who signs against a stale requirement still has the full window.
//    Anything longer than 300 s would let a stake change or fee change go unseen long enough to matter for buyers.
export const FRESH_MS_DEFAULT = 5_000;
export const STALE_MS_DEFAULT = 120_000;
export const STALE_MS_MIN = 60_000;
export const STALE_MS_MAX = 300_000;
export const RETRY_AFTER_SECONDS = 15;
export const BACKOFF_MS_DEFAULT = 10_000; // after an outage failure the RPC is not retried for this long (stale value or 503 answers at once, no 2 s retry stall per request)

export const clampStaleMs = (v) => Math.min(STALE_MS_MAX, Math.max(STALE_MS_MIN, Number.isFinite(Number(v)) ? Number(v) : STALE_MS_DEFAULT));

const NET_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ABORT_ERR"]);
const RPC_NAMES = new Set(["HttpRequestError", "TimeoutError", "WebSocketRequestError", "SocketClosedError"]);
const RPC_JSON_CODES = new Set([-32005, -32603, -32002, -32004]); // limit exceeded, internal error, resource unavailable / not supported by the provider

/** True when the failure is the transport or the RPC provider (unreachable, timing out, rate limiting, 5xx), not a contract answer (reverts and bad arguments are bugs and must surface). */
export function isRpcOutage(e) {
  for (let x = e, i = 0; x && i < 8; x = x.cause, i++) {
    if (RPC_NAMES.has(x.name)) return true;
    if (x.name === "RpcRequestError" && RPC_JSON_CODES.has(x.code)) return true;
    if (x.code && NET_CODES.has(String(x.code))) return true;
    if (x.name === "TypeError" && /fetch failed/i.test(String(x.message))) return true;
    if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up/i.test(String(x.message ?? "").slice(0, 400)) && !/revert/i.test(String(x.message))) return true;
  }
  return false;
}

export class ChainUnavailableError extends Error {
  constructor({ retryAfterSeconds = RETRY_AFTER_SECONDS, what = "chain values" } = {}) {
    super("chain_rpc_unavailable");
    this.name = "ChainUnavailableError";
    this.status = 503;
    this.retryAfterSeconds = retryAfterSeconds;
    // machine-readable body (merged into the JSON error response by the top-level handler)
    this.body = { code: "CHAIN_RPC_UNAVAILABLE", retryAfterSeconds, retryable: true, cached: false, detail: `the Base RPC is unreachable and no recent ${what} are cached; nothing was signed or charged. Retry after Retry-After seconds.` };
  }
}

export function makeChainCache({ freshMs = FRESH_MS_DEFAULT, staleMs = STALE_MS_DEFAULT, backoffMs = BACKOFF_MS_DEFAULT, now = Date.now, retryAfterSeconds = RETRY_AFTER_SECONDS, onEvent = () => {} } = {}) {
  const stale = clampStaleMs(staleMs);
  const entries = new Map(); // key -> { v, at }
  const inflight = new Map(); // key -> Promise (single flight)
  const failedAt = new Map(); // key -> time of the last outage failure
  const counts = { fresh: 0, live: 0, staleServed: 0, unavailable: 0 };
  function fallback(key, what, e) {
    const prev = entries.get(key);
    if (prev && now() - prev.at <= stale) {
      counts.staleServed++;
      onEvent({ evt: "chain-stale-served", key: String(key).slice(0, 60), ageMs: now() - prev.at, backoff: !e, ...(e ? { error: String(e.shortMessage ?? e.message).slice(0, 120) } : {}) });
      return prev.v;
    }
    counts.unavailable++;
    onEvent({ evt: "chain-unavailable", key: String(key).slice(0, 60), backoff: !e, ...(e ? { error: String(e.shortMessage ?? e.message).slice(0, 120) } : {}) });
    throw new ChainUnavailableError({ retryAfterSeconds, what });
  }
  async function load(key, fetcher, what) {
    try {
      const v = await fetcher();
      entries.set(key, { v, at: now() });
      failedAt.delete(key);
      counts.live++;
      return v;
    } catch (e) {
      if (!isRpcOutage(e)) throw e;
      failedAt.set(key, now());
      return fallback(key, what, e);
    }
  }
  return {
    freshMs, staleMs: stale, counts,
    async get(key, fetcher, what = "chain values") {
      const hit = entries.get(key);
      if (hit && now() - hit.at < freshMs) { counts.fresh++; return hit.v; }
      if (inflight.has(key)) return inflight.get(key);
      if (failedAt.has(key) && now() - failedAt.get(key) < backoffMs) return fallback(key, what, null);
      const p = load(key, fetcher, what).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
    /** age in ms of the cached value, or null */
    ageMs: (key) => (entries.has(key) ? now() - entries.get(key).at : null),
  };
}
