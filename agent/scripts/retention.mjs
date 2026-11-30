#!/usr/bin/env node
// AD-049 retention CLI. The running service purges daily by itself (service/app.mjs startLoop); this tool is for
// dry runs against live data, offline runs on a copy, and queueing removal requests.
//   node scripts/retention.mjs --state-dir DIR [--now ISO] [--json]                 dry run (read-only DB, files untouched)
//   node scripts/retention.mjs --state-dir COPY --apply --offline-copy [--now ISO]  real run on a state dir no service is using
//   node scripts/retention.mjs queue --state-dir DIR --kind listing|evaluator-profile|service|verified-agent --id ID
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { runRetention, queueRemoval, logRun, RETENTION } from "../lib/retention.mjs";
import { Stats } from "../service/stats.mjs";
import { ProfileStore } from "../lib/evaluator-onboarding.mjs";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const dir = val("--state-dir");
if (!dir || !existsSync(dir)) { console.error("--state-dir DIR required"); process.exit(2); }
const removalFile = path.join(dir, "removal-requests.json");

if (argv[0] === "queue") {
  const r = queueRemoval(removalFile, { kind: val("--kind"), id: val("--id"), via: val("--via") ?? "email" });
  console.log(JSON.stringify({ queued: r, note: "the service deletes it at its next daily retention run (within 30 days, normally within 24 hours)" }));
  process.exit(0);
}

const apply = flag("--apply");
if (apply && !flag("--offline-copy")) { console.error("--apply only on a state dir no running service uses (add --offline-copy); the live service applies retention itself"); process.exit(2); }
const now = val("--now") ? Date.parse(val("--now")) : Date.now();
if (!Number.isFinite(now)) { console.error("bad --now"); process.exit(2); }

const dbFile = path.join(dir, "router.sqlite");
const db = existsSync(dbFile) ? new Database(dbFile, apply ? {} : { readonly: true, fileMustExist: true }) : null;
const jobsFile = path.join(dir, "jobs.json");
const jobs = existsSync(jobsFile) ? JSON.parse(readFileSync(jobsFile, "utf8")) : null;
const stats = existsSync(path.join(dir, "stats.json")) ? new Stats({ file: apply ? path.join(dir, "stats.json") : null, now: () => now }) : null;
if (stats && !apply) { const d = JSON.parse(readFileSync(path.join(dir, "stats.json"), "utf8")); Object.assign(stats.data, d); stats.payers = new Set(d.payers ?? []); stats.data.payerFirstSeen ??= {}; for (const a of stats.payers) stats.data.payerFirstSeen[a] ??= stats.data.since; }
const profFile = path.join(dir, "evaluator-profiles.json");
const profiles = existsSync(profFile) ? (apply ? new ProfileStore(profFile) : Object.assign(Object.create(ProfileStore.prototype), { file: null, d: JSON.parse(readFileSync(profFile, "utf8")) })) : null;

const r = runRetention({ db, jobs, stats, profiles, removalFile: existsSync(removalFile) ? removalFile : null, now, dryRun: !apply });
if (apply && jobs && (r.counts["jobs.deleted"] || r.counts["jobs.noteRemoved"])) { writeFileSync(jobsFile + ".tmp", JSON.stringify(jobs, null, 2)); renameSync(jobsFile + ".tmp", jobsFile); }
if (apply) logRun(path.join(dir, "retention-runs.jsonl"), { tool: "scripts/retention.mjs", ...r });
db?.close();
const summary = { stateDir: dir, mode: apply ? "apply (offline copy)" : "dry-run", simulatedNow: val("--now") ?? null, periods: RETENTION, ...r };
console.log(flag("--json") ? JSON.stringify(summary) : JSON.stringify(summary, null, 2));
