// Daily usage caps for the public testnet service. Pure in-memory accounting (no persistence of IPs).
// - per-IP paid calls/day: the IP is never stored; it is reduced to HMAC-SHA256(daySalt, ip), and the salt is random,
//   kept only in memory and replaced at each UTC day boundary, so hashes cannot be linked across days or restarts.
// - per-payer-address paid calls/day (addresses are public on-chain data).
// - global gas budget/day (wei) across every tx the service signs (relayer settle/finalize, provider submit,
//   evaluator verdict). Admission reserves an estimated lifecycle cost; actual costs replace the reservation.
// - per-IP free requests/hour (read endpoints and MCP), to bound RPC load.
import { createHmac, randomBytes } from "node:crypto";

export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// AD-071: machine-readable reason codes for cap rejections. Internal `reason` strings are unchanged (they stay in `error`).
export const CAP_REASON_CODES = ["free_ip_hourly", "paid_ip_daily", "paid_address_daily", "paid_global_daily", "gas_budget", "facilitator_paid_daily", "facilitator_gas_budget", "other"];
const REASON_CODE = { free_rate_limit: "free_ip_hourly", per_ip_daily_cap: "paid_ip_daily", per_address_daily_cap: "paid_address_daily", global_daily_paid_call_cap: "paid_global_daily", global_daily_gas_cap: "gas_budget", facilitator_daily_paid_call_cap: "facilitator_paid_daily", facilitator_daily_gas_cap: "facilitator_gas_budget" };
const REASON_TEXT = {
  free_ip_hourly: "free-request hourly cap reached for this client address",
  paid_ip_daily: "per-client daily paid-call cap reached",
  paid_address_daily: "per-payer-address daily paid-call cap reached",
  paid_global_daily: "global daily paid-call cap reached",
  gas_budget: "global daily gas budget reached",
  facilitator_paid_daily: "daily paid-call sub-budget of the hosted facilitator reached",
  facilitator_gas_budget: "daily gas sub-budget of the hosted facilitator reached",
  other: "request cap reached",
};
export const capReasonCode = (reason) => REASON_CODE[reason] ?? "other";

export class Caps {
  // AD-074 (M2): bucket "facilitator" (POST /facilitator/settle) is a sub-budget inside the global caps: it may use at most
  // facilitatorShareBps of the global paid-call count and of the global gas budget per UTC day, so it cannot drain what real buyers use.
  constructor({ perIpPerDay = 10, perAddressPerDay = 5, globalGasWeiPerDay = 50_000_000_000_000n, globalPaidPerDay = 100, freePerIpPerHour = 600, facilitatorShareBps = 2000, now = () => Date.now() } = {}) {
    Object.assign(this, { perIpPerDay, perAddressPerDay, globalGasWeiPerDay: BigInt(globalGasWeiPerDay), globalPaidPerDay, freePerIpPerHour, facilitatorShareBps, now });
    this._reset(utcDay(now()));
  }

  _reset(day) {
    this.day = day;
    this.salt = randomBytes(32);
    this.ip = new Map();
    this.addr = new Map();
    this.free = new Map();
    this.paid = 0;
    this.gasSpent = 0n;
    this.gasReserved = 0n;
    this.fac = { paid: 0, gasSpent: 0n, gasReserved: 0n };
  }
  facilitatorLimits() {
    return { paidPerDay: Math.floor((this.globalPaidPerDay * this.facilitatorShareBps) / 10_000), gasWeiPerDay: (this.globalGasWeiPerDay * BigInt(this.facilitatorShareBps)) / 10_000n };
  }

  _roll() {
    const d = utcDay(this.now());
    if (d !== this.day) this._reset(d);
  }

  ipKey(ip) {
    return createHmac("sha256", this.salt).update(String(ip ?? "unknown")).digest("hex").slice(0, 32);
  }

  /** Free-request limiter (per IP per hour). Returns {ok, retryAfterSeconds?}. */
  checkFree(ip) {
    this._roll();
    const hour = Math.floor(this.now() / 3_600_000);
    const k = this.ipKey(ip);
    const e = this.free.get(k);
    const cur = e && e.hour === hour ? e : { hour, n: 0 };
    if (cur.n >= this.freePerIpPerHour) return { ok: false, reason: "free_rate_limit", retryAfterSeconds: 3600 - Math.floor((this.now() / 1000) % 3600), limit: this.freePerIpPerHour, used: cur.n };
    cur.n++;
    this.free.set(k, cur);
    return { ok: true };
  }

  /** Check (without consuming) whether a paid call from ip/payer with estimated lifecycle gas can be admitted. */
  checkPaid(ip, payer, estGasWei) {
    this._roll();
    const ipN = this.ip.get(this.ipKey(ip)) ?? 0;
    const aN = this.addr.get(String(payer).toLowerCase()) ?? 0;
    if (this.paid >= this.globalPaidPerDay) return { ok: false, reason: "global_daily_paid_call_cap", limit: this.globalPaidPerDay, used: this.paid };
    if (ipN >= this.perIpPerDay) return { ok: false, reason: "per_ip_daily_cap", limit: this.perIpPerDay, used: ipN };
    if (aN >= this.perAddressPerDay) return { ok: false, reason: "per_address_daily_cap", limit: this.perAddressPerDay, used: aN };
    if (this.gasSpent + this.gasReserved + BigInt(estGasWei) > this.globalGasWeiPerDay) return { ok: false, reason: "global_daily_gas_cap", limit: this.globalGasWeiPerDay.toString(), used: (this.gasSpent + this.gasReserved).toString(), unit: "wei" };
    return { ok: true };
  }

  /** Consume one paid-call slot and reserve gas. Returns a reservation handle or a rejection. opts.bucket "facilitator" also checks the sub-budget. */
  admitPaid(ip, payer, estGasWei, { bucket = null } = {}) {
    const r = this.checkPaid(ip, payer, estGasWei);
    if (!r.ok) return r;
    if (bucket === "facilitator") {
      const L = this.facilitatorLimits();
      if (this.fac.paid >= L.paidPerDay) return { ok: false, reason: "facilitator_daily_paid_call_cap", limit: L.paidPerDay, used: this.fac.paid };
      if (this.fac.gasSpent + this.fac.gasReserved + BigInt(estGasWei) > L.gasWeiPerDay) return { ok: false, reason: "facilitator_daily_gas_cap", limit: L.gasWeiPerDay.toString(), used: (this.fac.gasSpent + this.fac.gasReserved).toString(), unit: "wei" };
    }
    const k = this.ipKey(ip);
    const a = String(payer).toLowerCase();
    this.ip.set(k, (this.ip.get(k) ?? 0) + 1);
    this.addr.set(a, (this.addr.get(a) ?? 0) + 1);
    this.paid++;
    const res = { day: this.day, reserved: BigInt(estGasWei), ...(bucket === "facilitator" ? { bucket } : {}) };
    this.gasReserved += res.reserved;
    if (bucket === "facilitator") {
      this.fac.paid++;
      this.fac.gasReserved += res.reserved;
    }
    return { ok: true, reservation: res };
  }

  /** Undo an admission (e.g. settle failed before any tx landed). */
  release(reservation, { ip, payer } = {}) {
    if (!reservation || reservation.day !== this.day) return;
    this.gasReserved -= reservation.reserved;
    if (this.gasReserved < 0n) this.gasReserved = 0n;
    if (reservation.bucket === "facilitator") {
      this.fac.gasReserved -= reservation.reserved;
      if (this.fac.gasReserved < 0n) this.fac.gasReserved = 0n;
      this.fac.paid = Math.max(0, this.fac.paid - 1);
    }
    reservation.reserved = 0n;
    if (ip !== undefined) {
      const k = this.ipKey(ip);
      this.ip.set(k, Math.max(0, (this.ip.get(k) ?? 1) - 1));
    }
    if (payer !== undefined) {
      const a = String(payer).toLowerCase();
      this.addr.set(a, Math.max(0, (this.addr.get(a) ?? 1) - 1));
    }
    this.paid = Math.max(0, this.paid - 1);
  }

  /** Job finished (settled/disputed/terminal): return any unspent reserved gas to the pool; admission counts stay. */
  finish(reservation) {
    if (!reservation) return;
    if (reservation.day === this.day && reservation.reserved > 0n) {
      this.gasReserved -= reservation.reserved;
      if (this.gasReserved < 0n) this.gasReserved = 0n;
      if (reservation.bucket === "facilitator") {
        this.fac.gasReserved -= reservation.reserved;
        if (this.fac.gasReserved < 0n) this.fac.gasReserved = 0n;
      }
    }
    reservation.reserved = 0n;
  }

  /** Record actual gas spent by a service-signed tx; draws down the reservation first. */
  spend(weiSpent, reservation) {
    this._roll();
    const w = BigInt(weiSpent);
    this.gasSpent += w;
    if (reservation && reservation.day === this.day && reservation.bucket === "facilitator") this.fac.gasSpent += w;
    if (reservation && reservation.day === this.day && reservation.reserved > 0n) {
      const d = w < reservation.reserved ? w : reservation.reserved;
      reservation.reserved -= d;
      this.gasReserved -= d;
      if (reservation.bucket === "facilitator") this.fac.gasReserved -= d;
    }
  }

  /** Whether a background (non-admission) tx may spend: verdict/finalize for already-admitted jobs are always allowed
   *  up to 2x the daily budget so admitted jobs are never stranded (a missed verdict would slash the evaluator). */
  canSpendBackground(estWei) {
    this._roll();
    return this.gasSpent + BigInt(estWei) <= this.globalGasWeiPerDay * 2n;
  }

  /** Seconds and ISO time until the window of a rejection resets (hourly for the free cap, UTC midnight for paid caps). */
  resetInfo(code) {
    const nowMs = this.now();
    const next = code === "free_ip_hourly" ? (Math.floor(nowMs / 3_600_000) + 1) * 3_600_000 : (Math.floor(nowMs / 86_400_000) + 1) * 86_400_000;
    return { resets_at: new Date(next).toISOString(), retry_after_seconds: Math.max(1, Math.ceil((next - nowMs) / 1000)) };
  }

  /**
   * AD-071: uniform machine-readable body for any cap rejection (a result of checkFree/checkPaid/admitPaid with ok:false).
   * Shape: {error, reason_code, limit, used, resets_at, retry_after_seconds, next_step, retryable, settled}. No IPs or payer
   * addresses. `settled` is whether a payment already moved (false for every rejection made before settlement).
   * @param altUrl base URL of the testnet service, named in next_step for the global caps (omit on the testnet itself).
   */
  rejection(r, { altUrl = null, settled = false } = {}) {
    const code = capReasonCode(r.reason);
    const { resets_at, retry_after_seconds } = this.resetInfo(code);
    const window = code === "free_ip_hourly" ? "hour" : "day";
    const unit = r.unit ? ` ${r.unit}` : "";
    const used = r.limit != null ? `${r.used}${unit} of ${r.limit}${unit} used this ${window}` : null;
    const alt = altUrl && (code === "paid_global_daily" || code === "gas_budget") ? `; the same endpoints on Base Sepolia testnet are at ${altUrl}` : "";
    const paid = settled ? "; the payment authorization was already used on-chain and no second payment is taken" : code === "free_ip_hourly" ? "" : "; nothing was settled or charged";
    const next_step = `${REASON_TEXT[code]}${used ? ` (${used})` : ""}; resets ${resets_at} (in ${retry_after_seconds} s)${paid}${alt}`;
    return { error: r.reason, reason_code: code, limit: r.limit ?? null, used: r.used ?? null, ...(r.unit ? { unit: r.unit } : {}), resets_at, retry_after_seconds, retryable: true, settled: !!settled, next_step };
  }

  /** 429 headers for a rejection body. */
  static retryHeaders(body) {
    return { "Retry-After": String(body.retry_after_seconds) };
  }

  /** Cap state for the 402 body (AD-071): whether a paid call is admitted now, from the same counters as checkPaid. */
  paidStatus(ip, { altUrl = null, estGasWei = 0n } = {}) {
    this._roll();
    const ipN = this.ip.get(this.ipKey(ip)) ?? 0;
    const globalLeft = Math.max(0, this.globalPaidPerDay - this.paid);
    const ipLeft = Math.max(0, this.perIpPerDay - ipN);
    const gasLeft = this.globalGasWeiPerDay - this.gasSpent - this.gasReserved;
    const out = { window: "UTC day", resets_at: this.resetInfo("paid_global_daily").resets_at, paid_calls_remaining_global: globalLeft, paid_calls_remaining_this_client: ipLeft, paid_calls_per_address_limit: this.perAddressPerDay, admitting: globalLeft > 0 && ipLeft > 0 && gasLeft >= BigInt(estGasWei) && gasLeft > 0n };
    if (!out.admitting) {
      const r = globalLeft <= 0 ? { reason: "global_daily_paid_call_cap", limit: this.globalPaidPerDay, used: this.paid } : ipLeft <= 0 ? { reason: "per_ip_daily_cap", limit: this.perIpPerDay, used: ipN } : { reason: "global_daily_gas_cap", limit: this.globalGasWeiPerDay.toString(), used: (this.gasSpent + this.gasReserved).toString(), unit: "wei" };
      const b = this.rejection(r, { altUrl });
      out.reason_code = b.reason_code;
      out.next_step = b.next_step;
    }
    return out;
  }

  snapshot() {
    this._roll();
    return {
      day: this.day,
      limits: { perIpPaidPerDay: this.perIpPerDay, perAddressPaidPerDay: this.perAddressPerDay, globalPaidPerDay: this.globalPaidPerDay, globalGasWeiPerDay: this.globalGasWeiPerDay.toString(), freeRequestsPerIpPerHour: this.freePerIpPerHour },
      usage: { paidCalls: this.paid, gasSpentWei: this.gasSpent.toString(), gasReservedWei: this.gasReserved.toString() },
    };
  }
}
