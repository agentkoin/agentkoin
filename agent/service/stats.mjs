// Anonymous service statistics. Stored: counters, unique payer addresses (public on-chain data), coarse
// user-agent product tokens and referrer hostnames. Not stored: IP addresses, full user-agent strings, URLs with
// query strings, request bodies, or any other personal data.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import path from "node:path";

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

const COUNTERS = ["requests", "paymentRequired402", "paidCalls", "paidCallsRejected", "jobsOpened", "jobsSubmitted", "verdicts", "jobsSettled", "jobsDisputed", "mcpSessions", "mcpRequests", "facilitatorVerify", "facilitatorSettle", "capRejections"];
const MAX_BUCKETS = 200;

export class Stats {
  constructor({ file = null, now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.data = { since: new Date(now()).toISOString(), counters: Object.fromEntries(COUNTERS.map((k) => [k, 0])), payers: [], userAgents: {}, referrers: {}, endpoints: {} };
    if (file && existsSync(file)) {
      try {
        const d = JSON.parse(readFileSync(file, "utf8"));
        this.data = { ...this.data, ...d, counters: { ...this.data.counters, ...(d.counters ?? {}) } };
      } catch {}
    }
    this.payers = new Set(this.data.payers);
    this.dirty = false;
  }

  inc(name, n = 1) {
    this.data.counters[name] = (this.data.counters[name] ?? 0) + n;
    this.dirty = true;
  }

  _bucket(map, key) {
    if (map[key] === undefined && Object.keys(map).length >= MAX_BUCKETS) key = "(overflow)";
    map[key] = (map[key] ?? 0) + 1;
  }

  request({ userAgent, referer, endpoint }) {
    this.inc("requests");
    this._bucket(this.data.userAgents, uaBucket(userAgent));
    this._bucket(this.data.referrers, refBucket(referer));
    if (endpoint) this._bucket(this.data.endpoints, endpoint);
  }

  payer(addr) {
    const a = String(addr).toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a)) return;
    if (!this.payers.has(a)) {
      this.payers.add(a);
      this.data.payers = [...this.payers];
      this.dirty = true;
    }
  }

  snapshot() {
    return {
      since: this.data.since,
      generatedAt: new Date(this.now()).toISOString(),
      counters: { ...this.data.counters },
      uniquePayerAddresses: this.payers.size,
      userAgents: { ...this.data.userAgents },
      referrers: { ...this.data.referrers },
      endpoints: { ...this.data.endpoints },
      privacy: "no IP addresses or personal data stored; user agents reduced to the first product token, referrers to hostname",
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
