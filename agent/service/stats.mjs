// Anonymous service statistics. Stored: counters, unique payer addresses (public on-chain data), coarse
// user-agent product tokens and referrer hostnames. Not stored: IP addresses, full user-agent strings, URLs with
// query strings, request bodies, or any other personal data.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import path from "node:path";
import { TESTNET } from "../lib/network.mjs";
import { inTestTraffic } from "../lib/test-traffic.mjs";
// mainnet stats: our own test-service hostname is reported under a neutral bucket name (counts unchanged)
const ownTestHost = (refs) => (TESTNET ? refs : Object.entries(refs).reduce((o, [k, v]) => { const key = /^testnet\.agent(coin|koin)hq\.com$/i.test(k) ? "(AgentKoin test service)" : k; o[key] = (o[key] ?? 0) + v; return o; }, {}));

export function uaBucket(ua) {
  if (!ua || typeof ua !== "string") return "(none)";
  const tok = ua.trim().split(/[\s/;()]+/)[0] ?? "";
  const clean = tok.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
  return clean || "(other)";
}

export function refBucket(ref) {
  if (!ref || typeof ref !== "string") return "(none)";
  try {
    const u = new URL(ref);
    return u.hostname.toLowerCase().slice(0, 64) || "(other)";
  } catch {
    return "(invalid)";
  }
}

const COUNTERS = ["requests", "paymentRequired402", "paidCalls", "paidCallsRejected", "jobsOpened", "jobsSubmitted", "verdicts", "jobsSettled", "jobsDisputed", "mcpSessions", "mcpRequests", "facilitatorVerify", "facilitatorSettle", "capRejections", "orderPayLinkViews", "ordersFinishedViaPayLink", "chainRpcStaleServed", "chainRpcUnavailable"];
const MAX_BUCKETS = 200;
// AD-071b: what the cumulative counters mean (events are request attempts, not rows; /exchange/v1/stats counts rows)
const COUNTER_NOTES = {
  capRejections: "total of free-path and paid-path cap refusals (HTTP 429); split in capRejectionsByReason. capRejectionsUnattributed = refusals counted before reason codes existed",
  exchangeOrders: "POST /exchange/v1/orders attempts, including refused requests; /exchange/v1/stats counts created order rows",
  exchangeJobPosts: "POST /exchange/v1/jobs attempts, including refused requests",
  facilitatorSettle: "POST /facilitator/settle calls. Each facilitator endpoint counts its own calls; settle is self-contained (a client may settle without calling verify first), so settle can exceed verify",
};
// AD-071: reason codes for cap rejections (fixed set; mirrors CAP_REASON_CODES in caps.mjs)
const MAX_CAP_UA_TOKENS = 60; // bounded separately from the 200-token userAgents map (which is full: new tokens land in its "(overflow)")
const CAP_REASONS = ["free_ip_hourly", "paid_ip_daily", "paid_address_daily", "paid_global_daily", "gas_budget", "facilitator_paid_daily", "facilitator_gas_budget", "other"];
// Door-knocker v2 attribution: an opaque ref id carried in our links (?ref=) or header (x-agentcoin-ref).
// Format <channel:2><framing:1>-<8 hex>, e.g. "a1b-1f2e3d4c". Only refs in this format are counted (bounded), no IPs.
export const REF_RE = /^(a3|a1|mc|xt)([abcd])-([0-9a-f]{8})$/;
export const REF_FIELDS = ["requests", "quickstart", "llms", "agentCard", "openapi", "mcpSessions", "mcpRequests", "paymentRequired402", "paidCalls", "jobsOpened", "optouts"];
const MAX_REFS = 1000;
export function parseRef(v) {
  const s = String(Array.isArray(v) ? v[0] : (v ?? "")).trim().toLowerCase();
  return REF_RE.test(s) ? s : null;
}

export class Stats {
  constructor({ file = null, now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.data = { since: new Date(now()).toISOString(), counters: Object.fromEntries(COUNTERS.map((k) => [k, 0])), payers: [], userAgents: {}, referrers: {}, endpoints: {}, refs: {} };
    if (file && existsSync(file)) {
      try {
        const d = JSON.parse(readFileSync(file, "utf8"));
        this.data = { ...this.data, ...d, counters: { ...this.data.counters, ...(d.counters ?? {}) } };
      } catch {}
    }
    this.payers = new Set(this.data.payers);
    // AD-049: first-seen time per payer address (retention: 5 years). Addresses stored before this field existed get the stats start date.
    this.data.payerFirstSeen ??= {};
    for (const a of this.payers) this.data.payerFirstSeen[a] ??= this.data.since;
    this.dirty = false;
  }

  /** AD-049 retention: drop payer addresses first seen before cutoffMs; the unique-payer count keeps them (payersPruned). */
  prunePayers(cutoffMs, { dryRun = false } = {}) {
    const old = [...this.payers].filter((a) => Date.parse(this.data.payerFirstSeen?.[a] ?? this.data.since) < cutoffMs);
    if (!dryRun && old.length) {
      for (const a of old) { this.payers.delete(a); delete this.data.payerFirstSeen[a]; }
      this.data.payers = [...this.payers];
      this.data.payersPruned = (this.data.payersPruned ?? 0) + old.length;
      this.dirty = true;
      this.flush();
    }
    return { checked: this.payers.size + (dryRun ? 0 : old.length), pruned: old.length };
  }

  inc(name, n = 1) {
    // AD-082: AgentKoin's own checkers (private header, see lib/test-traffic.mjs) are counted in testCounts, never in counters
    const into = inTestTraffic() ? (this.data.testCounts ??= {}) : this.data.counters;
    into[name] = (into[name] ?? 0) + n;
    this.dirty = true;
  }

  /** AD-082: count the status or outcome of one attempt on a watched route (bounded: fixed routes, short outcome tokens). Test traffic is left out. */
  outcome(route, token) {
    if (inTestTraffic()) return;
    const by = ((this.data.outcomes ??= {})[route] ??= {});
    const k = String(token).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 24) || "unknown";
    if (by[k] === undefined && Object.keys(by).length >= 24) return;
    by[k] = (by[k] ?? 0) + 1;
    this.dirty = true;
  }

  _bucket(map, key) {
    if (map[key] === undefined && Object.keys(map).length >= MAX_BUCKETS) key = "(overflow)";
    map[key] = (map[key] ?? 0) + 1;
  }

  request({ userAgent, referer, endpoint }) {
    if (inTestTraffic()) { // AD-082: test requests: total and route only (no user agent, referrer or ref)
      this.inc("requests");
      if (endpoint) this._bucket((this.data.testEndpoints ??= {}), endpoint);
      return;
    }
    this.inc("requests");
    this._bucket(this.data.userAgents, uaBucket(userAgent));
    this._bucket(this.data.referrers, refBucket(referer));
    if (endpoint) this._bucket(this.data.endpoints, endpoint);
  }

  /** Count one attributed event for a valid ref (ignored otherwise). */
  ref(ref, field) {
    if (inTestTraffic() || !ref || !REF_FIELDS.includes(field)) return;
    const refs = (this.data.refs ??= {});
    if (!refs[ref]) {
      if (Object.keys(refs).length >= MAX_REFS) return;
      refs[ref] = {};
    }
    refs[ref][field] = (refs[ref][field] ?? 0) + 1;
    this.dirty = true;
  }

  doorknock() {
    const refs = this.data.refs ?? {};
    const byVariant = {};
    for (const [r, c] of Object.entries(refs)) {
      const v = r.split("-")[0];
      const agg = (byVariant[v] ??= { refsSeen: 0 });
      agg.refsSeen++;
      for (const [k, n] of Object.entries(c)) agg[k] = (agg[k] ?? 0) + n;
    }
    return { refFormat: String(REF_RE), variantKey: `channel a3=A2A v0.3, a1=A2A v1.0, mc=MCP, xt=x402${TESTNET ? " testnet" : " (test-network outreach)"}; framing a=factual, b=value-first, c=task-first, d=machine JSON`, byVariant, byRef: { ...refs } };
  }

  payer(addr) {
    if (inTestTraffic()) return this.inc("payerEvents"); // AD-082: a test payer address is not added to the payer set
    const a = String(addr).toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a)) return;
    if (!this.payers.has(a)) {
      this.payers.add(a);
      this.data.payers = [...this.payers];
      (this.data.payerFirstSeen ??= {})[a] = new Date(this.now()).toISOString();
      this.dirty = true;
    }
  }

  /** AD-071: reason-coded cap rejections. Rejections counted before reason codes existed are reported as capRejectionsUnattributed. */
  capBreakdown() {
    const by = { ...Object.fromEntries(CAP_REASONS.map((k) => [k, 0])), ...(this.data.capRejectionsByReason ?? {}) };
    const sum = Object.values(by).reduce((a, b) => a + b, 0);
    const nowH = Math.floor(this.now() / 3_600_000);
    const last = Object.fromEntries(CAP_REASONS.map((k) => [k, 0]));
    for (const [h, cell] of Object.entries(this.data.capRejectionsHourly ?? {})) if (Number(h) > nowH - 24) for (const [k, n] of Object.entries(cell)) last[k] = (last[k] ?? 0) + n;
    const lastTotal = Object.values(last).reduce((a, b) => a + b, 0);
    return {
      capRejectionsByReason: by,
      capRejectionsByRoute: { ...(this.data.capRejectionsByRoute ?? {}) },
      capRejectionsByUserAgentToken: { ...(this.data.capRejectionsByUserAgentToken ?? {}) },
      capRejectionsLast24h: { total: lastTotal, byReason: last, window: "rolling 24 h of reason-coded rejections (hourly buckets)", since: this.data.capRejectionsReasonCodedSince ?? null },
      capRejectionsUnattributed: Math.max(0, (this.data.counters.capRejections ?? 0) - sum),
      counterNotes: COUNTER_NOTES,
    };
  }

  /**
   * AD-071/AD-071b: count one cap rejection: total + by reason code + by route label + by user-agent product token + last-24h hourly
   * buckets. Stored: counts only (route label, first UA product token, reason code). No IPs, no addresses.
   */
  capRejection(reasonCode, route, userAgent = null) {
    if (inTestTraffic()) return this.inc("capRejections"); // AD-082c marker: our own checks count in testCounts only (not in by-reason/route/UA/24 h)
    const code = CAP_REASONS.includes(reasonCode) ? reasonCode : "other";
    this.inc("capRejections");
    const by = (this.data.capRejectionsByReason ??= Object.fromEntries(CAP_REASONS.map((k) => [k, 0])));
    by[code] = (by[code] ?? 0) + 1;
    this.data.capRejectionsReasonCodedSince ??= new Date(this.now()).toISOString();
    this._bucket((this.data.capRejectionsByRoute ??= {}), String(route ?? "(unknown)").slice(0, 80));
    const tok = uaBucket(userAgent);
    const ua = (this.data.capRejectionsByUserAgentToken ??= {});
    if (ua[tok] === undefined && Object.keys(ua).length >= MAX_CAP_UA_TOKENS) ua["(overflow)"] = (ua["(overflow)"] ?? 0) + 1;
    else ua[tok] = (ua[tok] ?? 0) + 1;
    const hr = String(Math.floor(this.now() / 3_600_000));
    const h = (this.data.capRejectionsHourly ??= {});
    const cell = (h[hr] ??= {});
    cell[code] = (cell[code] ?? 0) + 1;
    const oldest = Math.floor(this.now() / 3_600_000) - 48; // keep 48 h, report 24 h
    for (const k of Object.keys(h)) if (Number(k) < oldest) delete h[k];
  }

  snapshot() {
    return {
      since: this.data.since,
      generatedAt: new Date(this.now()).toISOString(),
      counters: { ...this.data.counters },
      ...this.capBreakdown(),
      uniquePayerAddresses: this.payers.size + (this.data.payersPruned ?? 0),
      userAgents: { ...this.data.userAgents },
      referrers: ownTestHost({ ...this.data.referrers }),
      endpoints: { ...this.data.endpoints },
      doorknock: this.doorknock(),
      testCounts: { ...(this.data.testCounts ?? {}) },
      testEndpoints: { ...(this.data.testEndpoints ?? {}) },
      testCountsNote: "Requests from AgentKoin's own deploy, soak, smoke and post-check runs (marked with a private key) are counted here only. They are not included in counters, userAgents, referrers, endpoints, refs or payers.",
      outcomes: JSON.parse(JSON.stringify(this.data.outcomes ?? {})),
      privacy: "no IP addresses or personal data stored; user agents reduced to the first product token, referrers to hostname; doorknock refs are opaque ids we put in our own links",
    };
  }

  flush() {
    if (!this.file || !this.dirty) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.file);
    this.dirty = false;
  }
}

/** Split recorded payer addresses into internal (AgentCoin / STOS-operated) vs outside. */
export function classifyPayers(payers, internalAddresses = []) {
  const internal = new Set(
    [...internalAddresses]
      .map((a) => String(a).toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a)),
  );
  const seen = new Set();
  let uniqueInternalPayerAddresses = 0;
  let uniqueOutsidePayerAddresses = 0;
  for (const p of payers ?? []) {
    const a = String(p).toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a) || seen.has(a)) continue;
    seen.add(a);
    if (internal.has(a)) uniqueInternalPayerAddresses++;
    else uniqueOutsidePayerAddresses++;
  }
  return { uniqueInternalPayerAddresses, uniqueOutsidePayerAddresses };
}

/** Parse AGENTCOIN_DEMO_BUYERS="label:0xabc...,label2:0xdef...". Labels are public; keys are never accepted. */
export function parseDemoBuyers(raw) {
  const out = [];
  const seen = new Set();
  for (const part of String(raw ?? "").split(",")) {
    const s = part.trim();
    if (!s) continue;
    const i = s.lastIndexOf(":");
    if (i <= 0) continue;
    const label = s.slice(0, i).trim();
    const address = s.slice(i + 1).trim();
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(label)) continue;
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) continue;
    const k = address.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ label, address, operatedBy: "STOS Technologies LLC", kind: "internal-demo" });
  }
  return out;
}

