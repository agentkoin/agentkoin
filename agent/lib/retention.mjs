// AD-049: data retention enforcement (schedule approved by Carter Nov 29, 2026; spec ops/agentcoin-research/retention-and-audit-2026-11-29.md).
// One module holds the periods, the purge logic and the privacy-page wording, so the page can only state what this code enforces.
//
// In-app (this module, run daily by service/app.mjs and by scripts/retention.mjs):
//   - order, payment and job records: deleted 5 years after the order or job closes
//   - off-chain job content (order input, deliverable bytes, open-job posts, unreferenced criteria, notarize notes): removed 3 years after the job ends
//   - listings, agent identity links, evaluator profiles: removed listings and queued removal requests are deleted at the next daily run (< 30 days)
//   - in-memory rate-limit IP maps: pruned of entries outside their 1 hour window
// On the host (deploy/retention/agentcoin-retention-host.py, systemd timer): container logs 30 days, backup copies 35 days.
import { existsSync, readFileSync, writeFileSync, renameSync, appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export const RETENTION = Object.freeze({
  logsDays: 30,
  backupsDays: 35,
  recordsYears: 5,
  contentYears: 3,
  removalMaxDays: 30,
  unfundedQuoteDays: 30, // an unfunded quote (awaiting-*) counts as closed 30 days after its last update; no money moved
  rateLimitWindowMs: 3_600_000,
  runEveryMs: 86_400_000,
});

const DAY = 86_400_000;
export const yearsBefore = (now, n) => {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - n);
  return d.getTime();
};

// Exchange orders (exchange/exchange.mjs) and router orders (router/router.mjs)
export const CLOSED = new Set(["settled", "paid", "expired", "cancelled", "payment-unverified", "failed", "refunded", "rejected"]);
export const IN_FLIGHT = new Set(["funded", "submitted", "verdict", "disputed"]); // escrow job still open: never purged

/** Close time of an order row, or null while the job is open. */
export function orderClosedAt(status, lastMs) {
  if (lastMs == null) return null;
  const s = String(status ?? "");
  if (IN_FLIGHT.has(s)) return null;
  if (s.startsWith("awaiting-")) return lastMs + RETENTION.unfundedQuoteDays * DAY;
  if (CLOSED.has(s)) return lastMs;
  return null; // unknown status: keep
}

const hasTable = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const cols = (db, t) => db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name);

/**
 * Plan (and, unless dryRun, apply) every in-app purge.
 * ctx: { db (better-sqlite3, router.sqlite), jobs ({id: rec} map of jobs.json, mutated in place), stats (Stats instance or null),
 *        profiles (ProfileStore or null), removalFile (path or null), router (Router or null, for service opt-outs), now (ms), dryRun }
 * Returns { at, dryRun, cutoffs, counts, ids } with ids of affected records (order/job ids, never personal data).
 */
export function runRetention(ctx) {
  const now = ctx.now ?? Date.now();
  const dry = !!ctx.dryRun;
  const recCut = yearsBefore(now, RETENTION.recordsYears);
  const conCut = yearsBefore(now, RETENTION.contentYears);
  const out = { at: new Date(now).toISOString(), dryRun: dry, cutoffs: { records: new Date(recCut).toISOString(), content: new Date(conCut).toISOString() }, counts: {}, ids: {}, checked: {} };
  const bump = (k, id) => { out.counts[k] = (out.counts[k] ?? 0) + 1; if (id != null) (out.ids[k] ??= []).push(String(id)); };
  const checked = (k, n) => (out.checked[k] = n);
  const db = ctx.db;
  const tx = (fn) => (db ? db.transaction(fn)() : fn());

  if (db) tx(() => {
    // ---- Exchange orders ----
    const deletedOrders = new Set();
    const goneLedgers = new Set();
    if (hasTable(db, "ex_orders")) {
      const rows = db.prepare("SELECT id, status, updated_at, created_at, spec_hash, input IS NOT NULL OR deliverable IS NOT NULL AS has_content FROM ex_orders").all();
      checked("ex_orders", rows.length);
      for (const r of rows) {
        const c = orderClosedAt(r.status, r.updated_at ?? r.created_at);
        if (c == null) continue;
        if (c < recCut) {
          bump("ex_orders.deleted", r.id);
          deletedOrders.add(r.id);
          if (!dry) db.prepare("DELETE FROM ex_orders WHERE id = ?").run(r.id);
        } else if (c < conCut && r.has_content) {
          bump("ex_orders.contentRemoved", r.id);
          if (!dry) db.prepare("UPDATE ex_orders SET input = NULL, deliverable = NULL WHERE id = ?").run(r.id);
        }
      }
    }
    if (hasTable(db, "ex_order_intents")) {
      const rows = db.prepare("SELECT buyer, nonce, order_id, created_at FROM ex_order_intents").all();
      checked("ex_order_intents", rows.length);
      for (const r of rows) {
        const orderGone = r.order_id && (deletedOrders.has(r.order_id) || (hasTable(db, "ex_orders") && !db.prepare("SELECT 1 FROM ex_orders WHERE id = ?").get(r.order_id)));
        if ((r.order_id && orderGone && r.created_at < recCut) || (!r.order_id && r.created_at < recCut)) {
          bump("ex_order_intents.deleted", `${r.order_id ?? "-"}`);
          if (!dry) db.prepare("DELETE FROM ex_order_intents WHERE buyer = ? AND nonce = ?").run(r.buyer, r.nonce);
        }
      }
    }
    if (hasTable(db, "ex_first_free")) {
      const rows = db.prepare("SELECT buyer, order_ref, claimed_at FROM ex_first_free").all();
      checked("ex_first_free", rows.length);
      for (const r of rows) {
        if (r.claimed_at < recCut && (deletedOrders.has(r.order_ref) || (hasTable(db, "ex_orders") && !db.prepare("SELECT 1 FROM ex_orders WHERE id = ?").get(r.order_ref)))) {
          bump("ex_first_free.deleted", r.order_ref);
          if (!dry) db.prepare("DELETE FROM ex_first_free WHERE buyer = ?").run(r.buyer);
        }
      }
    }
    // beta fee credits: an address's ledger is deleted as a whole once its newest entry is older than 5 years (balances never change)
    if (hasTable(db, "ex_fee_credits")) {
      const rows = db.prepare("SELECT address, MAX(created_at) last, COUNT(*) n FROM ex_fee_credits GROUP BY address").all();
      checked("ex_fee_credits.addresses", rows.length);
      for (const r of rows) if (r.last < recCut) { bump("ex_fee_credits.ledgersDeleted"); goneLedgers.add(r.address); if (!dry) db.prepare("DELETE FROM ex_fee_credits WHERE address = ?").run(r.address); }
    }
    if (hasTable(db, "ex_beta")) {
      const rows = db.prepare("SELECT address, status, updated_at FROM ex_beta").all();
      checked("ex_beta", rows.length);
      for (const r of rows) {
        const credits = hasTable(db, "ex_fee_credits") && !goneLedgers.has(r.address) && db.prepare("SELECT 1 FROM ex_fee_credits WHERE address = ?").get(r.address);
        if (r.updated_at < recCut && !credits) { bump("ex_beta.deleted"); if (!dry) db.prepare("DELETE FROM ex_beta WHERE address = ?").run(r.address); }
      }
    }
    // ---- router orders (index buy-through) ----
    if (hasTable(db, "orders")) {
      const rows = db.prepare("SELECT id, status, created_at, settled_at, request IS NOT NULL AS has_content FROM orders").all();
      checked("orders", rows.length);
      for (const r of rows) {
        const c = orderClosedAt(r.status, r.settled_at ?? r.created_at);
        if (c == null) continue;
        if (c < recCut) { bump("orders.deleted", r.id); if (!dry) db.prepare("DELETE FROM orders WHERE id = ?").run(r.id); }
        else if (c < conCut && r.has_content) { bump("orders.contentRemoved", r.id); if (!dry) db.prepare("UPDATE orders SET request = NULL WHERE id = ?").run(r.id); }
      }
    }
    // ---- open-job posts (job content): 3 years after they end ----
    if (hasTable(db, "ex_open_jobs")) {
      const rows = db.prepare("SELECT id, status, expires_at, updated_at FROM ex_open_jobs").all();
      checked("ex_open_jobs", rows.length);
      for (const r of rows) {
        const end = Math.max(r.expires_at ?? 0, r.updated_at ?? 0);
        if (end < conCut) { bump("ex_open_jobs.deleted", r.id); if (!dry) db.prepare("DELETE FROM ex_open_jobs WHERE id = ?").run(r.id); }
      }
    }
    // ---- listings: removed listings are deleted at the next run ----
    if (hasTable(db, "ex_listings")) {
      const rows = db.prepare("SELECT id FROM ex_listings WHERE status = 'removed'").all();
      checked("ex_listings.removed", rows.length);
      for (const r of rows) { bump("ex_listings.deleted", r.id); if (!dry) db.prepare("DELETE FROM ex_listings WHERE id = ?").run(r.id); }
    }
    // ---- criteria bytes (job content): 3 years old, listing gone or removed, no open or recently closed order uses them ----
    if (hasTable(db, "ex_criteria")) {
      const rows = db.prepare("SELECT sha256, listing_id, created_at FROM ex_criteria").all();
      checked("ex_criteria", rows.length);
      const hasOrders = hasTable(db, "ex_orders");
      for (const r of rows) {
        if (r.created_at >= conCut) continue;
        const live = r.listing_id && db.prepare("SELECT 1 FROM ex_listings WHERE id = ? AND status != 'removed'").get(r.listing_id);
        if (live) continue;
        const users = hasOrders ? db.prepare("SELECT status, updated_at, created_at FROM ex_orders WHERE lower(spec_hash) = lower(?)").all(r.sha256) : [];
        if (users.some((o) => { const c = orderClosedAt(o.status, o.updated_at ?? o.created_at); return c == null || c >= conCut; })) continue;
        bump("ex_criteria.deleted", r.sha256);
        if (!dry) db.prepare("DELETE FROM ex_criteria WHERE sha256 = ?").run(r.sha256);
      }
    }
  });

  // ---- service jobs (jobs.json): records 5 years, notarize notes 3 years ----
  if (ctx.jobs) {
    let n = 0;
    for (const [id, j] of Object.entries(ctx.jobs)) {
      n++;
      const closed = (j.status === "settled" || j.status === "failed") && !j.submitTxInFlight;
      if (!closed || typeof j.createdAt !== "number") continue;
      if (j.createdAt < recCut) { bump("jobs.deleted", id); if (!dry) delete ctx.jobs[id]; }
      else if (j.createdAt < conCut && j.receipt && j.receipt.note != null) { bump("jobs.noteRemoved", id); if (!dry) { j.receipt.note = null; j.receipt.noteRemoved = "retention"; } }
    }
    checked("jobs", n);
  }

  // ---- payer addresses in the usage stats: dropped 5 years after first seen ----
  if (ctx.stats?.prunePayers) {
    const r = ctx.stats.prunePayers(recCut, { dryRun: dry });
    checked("stats.payers", r.checked);
    if (r.pruned) out.counts["stats.payersPruned"] = r.pruned;
  }

  // ---- removal requests (listings, evaluator profiles, indexed services, verified-agent links) ----
  if (ctx.removalFile) {
    const q = readRemovalQueue(ctx.removalFile);
    let changed = false;
    checked("removalRequests.pending", q.requests.filter((r) => !r.doneAt).length);
    for (const r of q.requests) {
      if (r.doneAt) continue;
      const res = applyRemoval(r, ctx, dry);
      bump(`removal.${r.kind}.${res.ok ? "done" : "failed"}`, r.id);
      if (!res.ok && now - Date.parse(r.requestedAt) > (RETENTION.removalMaxDays - 3) * DAY) bump("removal.overdueAlarm", r.id);
      if (!dry && res.ok) { r.doneAt = new Date(now).toISOString(); r.result = res.result; changed = true; }
    }
    if (changed) writeAtomic(ctx.removalFile, JSON.stringify(q, null, 2) + "\n");
  }
  return out;
}

export function readRemovalQueue(file) {
  if (!file || !existsSync(file)) return { v: 1, requests: [] };
  const d = JSON.parse(readFileSync(file, "utf8"));
  return { v: 1, requests: Array.isArray(d.requests) ? d.requests : [] };
}
const REMOVAL_KINDS = ["listing", "evaluator-profile", "service", "verified-agent"];
/** Queue a removal request (operator tool; requests arrive by email or API). */
export function queueRemoval(file, { kind, id, requestedAt = new Date().toISOString(), via = "email" }) {
  if (!REMOVAL_KINDS.includes(kind)) throw new Error(`kind must be one of ${REMOVAL_KINDS.join(", ")}`);
  if (!id || typeof id !== "string") throw new Error("id required");
  const q = readRemovalQueue(file);
  q.requests.push({ kind, id, requestedAt, via });
  writeAtomic(file, JSON.stringify(q, null, 2) + "\n");
  return q.requests.at(-1);
}
function applyRemoval(r, ctx, dry) {
  const db = ctx.db;
  try {
    if (r.kind === "listing") {
      if (!db || !hasTable(db, "ex_listings")) return { ok: false };
      const n = dry ? db.prepare("SELECT COUNT(*) n FROM ex_listings WHERE id = ?").get(r.id).n : db.prepare("DELETE FROM ex_listings WHERE id = ?").run(r.id).changes;
      return { ok: true, result: `deleted ${n} listing row(s)` };
    }
    if (r.kind === "verified-agent") {
      if (!db || !hasTable(db, "ex_verified_agents")) return { ok: false };
      const n = dry ? db.prepare("SELECT COUNT(*) n FROM ex_verified_agents WHERE lower(address) = lower(?)").get(r.id).n : db.prepare("DELETE FROM ex_verified_agents WHERE lower(address) = lower(?)").run(r.id).changes;
      return { ok: true, result: `deleted ${n} row(s)` };
    }
    if (r.kind === "evaluator-profile") {
      if (!ctx.profiles?.remove) return { ok: false };
      const had = !!ctx.profiles.get(r.id);
      if (!dry) ctx.profiles.remove(r.id);
      return { ok: true, result: had ? "profile deleted" : "no profile stored" };
    }
    if (r.kind === "service") {
      if (!ctx.router?.optOut) return { ok: false };
      if (dry) return { ok: true, result: "would opt out" };
      const o = ctx.router.optOut(r.id);
      return { ok: true, result: `delisted ${o?.delisted?.length ?? 0}` };
    }
  } catch (e) {
    return { ok: false, result: String(e.message).slice(0, 120) };
  }
  return { ok: false };
}
function writeAtomic(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", text);
  renameSync(file + ".tmp", file);
}

/** Drop in-memory rate-limit entries (ip -> [timestamps]) that have no hit inside the window. Returns entries removed. */
export function pruneHitMap(map, now = Date.now(), windowMs = RETENTION.rateLimitWindowMs) {
  if (!map) return 0;
  let n = 0;
  for (const [k, v] of map) {
    const keep = Array.isArray(v) ? v.filter((t) => now - t < windowMs) : [];
    if (keep.length) map.set(k, keep);
    else { map.delete(k); n++; }
  }
  return n;
}

/** Append one run summary (counts and record ids only, no personal data) to the run log. */
export function logRun(file, summary) {
  if (!file) return;
  mkdirSync(path.dirname(file), { recursive: true });
  const { ids, ...rest } = summary;
  appendFileSync(file, JSON.stringify({ ...rest, idsSample: Object.fromEntries(Object.entries(ids ?? {}).map(([k, v]) => [k, v.slice(0, 5)])) }) + "\n");
}

/**
 * Privacy §7 rows, worded as drafted in the AD-049 spec (section 1.4), for the classes this code enforces.
 * Not published because not enforced by us today: raw reverse-proxy logs with IPs (host journal), emails and support
 * messages (mail provider), outreach contacts (kept in the code repository history), sanctions refusals (none recorded),
 * accounting records (kept outside this service), aggregate-statistics row (stats hold payer addresses).
 */
export const PRIVACY_ROWS = [
  ["Logs written by the AgentKoin service (these do not include IP addresses)", `${RETENTION.logsDays} days, then automatically deleted.`],
  ["IP addresses used for rate limiting", "Held in memory only, for a short time. Not stored."],
  ["Orders, payments and escrow job records (wallet addresses, amounts, signed orders and payment authorizations, job IDs and status)", `${RETENTION.recordsYears} years after the order or job is completed, cancelled or expires, to support refunds, disputes, accounting and possible legal record-keeping duties.`],
  ["Job content you send us (descriptions, criteria, deliverable links, notes)", `${RETENTION.contentYears} years after the job ends.`],
  ["Listings, agent cards and evaluator profiles", `While they are active. If you ask us to remove them, we delete them within ${RETENTION.removalMaxDays} days, except data written on-chain or kept as part of an order record above.`],
  ["Backups", `Overwritten on a rolling basis within ${RETENTION.backupsDays} days, so deleted data also leaves our backups.`],
  ["**Blockchain data**", "**Permanent.** Anything recorded on Base, including escrow deposits, releases, evaluator verdicts, stake and slashing, cannot be changed or deleted by anyone, including us. A deletion request cannot reach on-chain records."],
];
export function retentionSectionMd({ heading = "## 7. How long we keep information" } = {}) {
  return `${heading}
We keep personal information only as long as we need it for the purpose we collected it, and then we delete it or make it anonymous. Our periods are:

| Information | How long we keep it |
|---|---|
${PRIVACY_ROWS.map(([a, b]) => `| ${a} | ${b} |`).join("\n")}

We may keep information longer if the law requires it, or if we need it to establish, exercise or defend a legal claim (a "legal hold"). When a period ends, we securely delete or anonymize the information.
`;
}
/** Replace the "## 7. Retention" section of a policy draft (up to the next "## " heading) with the enforced schedule. */
export function withRetentionSection(md) {
  const re = /^## 7\.[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m;
  return re.test(md) ? md.replace(re, retentionSectionMd() + "\n") : md;
}
