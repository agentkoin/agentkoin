// AD-049: retention enforcement (lib/retention.mjs) on the real Exchange/Beta/OpenJobs/OrderIntents schemas, the privacy §7 render, and the host log/backup job.
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Exchange } from "../exchange/exchange.mjs";
import { OrderIntents } from "../exchange/orderintent.mjs";
import { Beta } from "../exchange/beta.mjs";
import { OpenJobs } from "../exchange/openjobs.mjs";
import { ABI } from "../lib/config.mjs";
import { runRetention, orderClosedAt, pruneHitMap, queueRemoval, retentionSectionMd, withRetentionSection, PRIVACY_ROWS, RETENTION, yearsBefore } from "../lib/retention.mjs";
import { Stats } from "../service/stats.mjs";
import { ProfileStore } from "../lib/evaluator-onboarding.mjs";
import { privacyDraftHtml, privacyHtml } from "../service/landing.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(AGENT, "..");
const NOW = Date.parse("2032-06-01T00:00:00Z");
const Y = 365 * 86400_000, D = 86400_000;
const a = () => privateKeyToAccount(generatePrivateKey()).address;

function mkdb() {
  const db = new Database(":memory:");
  const ex = new Exchange({ db, publicUrl: "https://ex.test", now: () => NOW, signerKey: generatePrivateKey(), internalAddresses: () => [], referenceEvaluator: a(), feeRecipient: a(),
    chain: { usdc: a(), escrow: a(), escrowAbi: ABI.escrow, routeFactory: a(), readJob: async () => null, routeFor: async () => a(), verifyFeeTransfer: async () => true },
    evaluators: async () => [], probe: async () => ({ status: 200, latencyMs: 1 }), fetchBytes: async () => Buffer.from("{}") });
  new OrderIntents(ex, {});
  new Beta(ex, {});
  ex.jobs = new OpenJobs(ex, {});
  db.exec(`CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, buyer TEXT, service_id TEXT NOT NULL, skill_id TEXT, mode TEXT NOT NULL, price TEXT, asset TEXT, network TEXT, pay_to TEXT,
    payment_tx TEXT, job_id TEXT, deliverable_hash TEXT, verdict TEXT, origin TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, settled_at INTEGER, latency_ms INTEGER, request TEXT, receipt TEXT)`);
  return { db, ex };
}
const exOrder = (db, id, status, updated, extra = {}) => db.prepare(`INSERT INTO ex_orders (id, listing_id, skill_id, buyer, seller, evaluator, amount, escrow, spec_hash, deadline_seconds, channel, origin, status, txs, input, deliverable, deliverable_hash, created_at, updated_at, job_id)
  VALUES (?, 'lst_1', 's', '0xb', '0xs', '0xe', '1', '0xesc', ?, 3600, 'http', 'external', ?, '{}', ?, ?, '0xhash', ?, ?, ?)`).run(id, extra.spec ?? "0xspec", status, extra.input ?? "in", extra.deliverable ?? Buffer.from("out"), updated, updated, extra.job ?? id);

test("AD-049 close rules: in-flight escrow jobs never close; unfunded quotes close 30 days after last update; unknown statuses kept", () => {
  for (const s of ["funded", "submitted", "verdict", "disputed"]) assert.equal(orderClosedAt(s, 1), null);
  assert.equal(orderClosedAt("awaiting-payment", 0), 30 * D);
  assert.equal(orderClosedAt("settled", 5), 5);
  assert.equal(orderClosedAt("paid", 5), 5);
  assert.equal(orderClosedAt("something-new", 5), null);
  assert.equal(new Date(yearsBefore(Date.parse("2032-02-29T00:00:00Z"), 5)).toISOString().slice(0, 10), "2027-03-01");
});

test("AD-049 records 5y / content 3y on Exchange orders, intents, first-free, router orders, open jobs, criteria; dry run changes nothing", () => {
  const { db } = mkdb();
  exOrder(db, "xo_old_settled", "settled", NOW - 5 * Y - 10 * D);        // > 5y: delete
  exOrder(db, "xo_mid_settled", "settled", NOW - 4 * Y);                 // 3..5y: content removed, row kept
  exOrder(db, "xo_new_settled", "settled", NOW - 1 * Y);                 // keep everything
  exOrder(db, "xo_old_funded", "funded", NOW - 9 * Y);                   // open escrow job: keep
  exOrder(db, "xo_old_quote", "awaiting-payment", NOW - 5 * Y - 40 * D); // closes +30d => > 5y: delete
  exOrder(db, "xo_edge_quote", "awaiting-payment", NOW - 5 * Y + 10 * D); // closes +30d => < 5y ago: keep (content > 3y removed)
  db.prepare("INSERT INTO ex_order_intents (buyer, nonce, order_id, listing_id, signature, intent, created_at) VALUES ('0xb','1','xo_old_settled','lst_1','0xsig','{}',?)").run(NOW - 6 * Y);
  db.prepare("INSERT INTO ex_order_intents (buyer, nonce, order_id, listing_id, signature, intent, created_at) VALUES ('0xb','2','xo_new_settled','lst_1','0xsig','{}',?)").run(NOW - 6 * Y);
  db.prepare("INSERT INTO ex_first_free (buyer, order_ref, claimed_at) VALUES ('0xb','xo_old_settled',?)").run(NOW - 6 * Y);
  db.prepare("INSERT INTO orders (id, service_id, mode, origin, status, created_at, settled_at, request) VALUES ('o_old','svc','direct','external','settled',?,?, '{\"q\":1}')").run(NOW - 7 * Y, NOW - 6 * Y);
  db.prepare("INSERT INTO orders (id, service_id, mode, origin, status, created_at, settled_at, request) VALUES ('o_mid','svc','direct','external','settled',?,?, '{\"q\":1}')").run(NOW - 4 * Y, NOW - 4 * Y);
  db.prepare("INSERT INTO ex_open_jobs (id, buyer, doc, category, budget, spec_hash, status, expires_at, created_at, updated_at) VALUES ('oj_old','0xb','{}','c','1','0x','expired',?,?,?)").run(NOW - 3 * Y - 10 * D, NOW - 4 * Y, NOW - 3 * Y - 10 * D);
  db.prepare("INSERT INTO ex_open_jobs (id, buyer, doc, category, budget, spec_hash, status, expires_at, created_at, updated_at) VALUES ('oj_new','0xb','{}','c','1','0x','open',?,?,?)").run(NOW + D, NOW - D, NOW - D);
  db.prepare("INSERT INTO ex_criteria (sha256, bytes, listing_id, skill_id, machine_checkable, created_at) VALUES ('0xold', x'00', 'lst_gone', 's', 1, ?)").run(NOW - 4 * Y);
  db.prepare("INSERT INTO ex_criteria (sha256, bytes, listing_id, skill_id, machine_checkable, created_at) VALUES ('0xspec', x'00', 'lst_gone', 's', 1, ?)").run(NOW - 4 * Y); // used by the 1y-old order: keep
  const jobs = { 1: { status: "settled", createdAt: NOW - 6 * Y, receipt: { note: "n" } }, 2: { status: "settled", createdAt: NOW - 4 * Y, receipt: { note: "secret note" } }, 3: { status: "settled", createdAt: NOW - D, receipt: { note: "x" } }, 4: { status: "pending", createdAt: NOW - 9 * Y } };

  const before = db.prepare("SELECT COUNT(*) n FROM ex_orders").get().n;
  const dry = runRetention({ db, jobs, now: NOW, dryRun: true });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ex_orders").get().n, before, "dry run deletes nothing");
  assert.equal(jobs[2].receipt.note, "secret note");
  assert.deepEqual(dry.ids["ex_orders.deleted"].sort(), ["xo_old_quote", "xo_old_settled"]);

  const r = runRetention({ db, jobs, now: NOW });
  assert.deepEqual(r.counts, dry.counts, "real run does what the dry run planned");
  const ids = db.prepare("SELECT id FROM ex_orders ORDER BY id").all().map((x) => x.id);
  assert.deepEqual(ids, ["xo_edge_quote", "xo_mid_settled", "xo_new_settled", "xo_old_funded"]);
  const mid = db.prepare("SELECT input, deliverable, deliverable_hash FROM ex_orders WHERE id = 'xo_mid_settled'").get();
  assert.equal(mid.input, null); assert.equal(mid.deliverable, null); assert.equal(mid.deliverable_hash, "0xhash");
  assert.ok(db.prepare("SELECT input FROM ex_orders WHERE id = 'xo_new_settled'").get().input);
  assert.deepEqual(db.prepare("SELECT nonce FROM ex_order_intents").all().map((x) => x.nonce), ["2"]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ex_first_free").get().n, 0);
  assert.deepEqual(db.prepare("SELECT id, request FROM orders").all(), [{ id: "o_mid", request: null }]);
  assert.deepEqual(db.prepare("SELECT id FROM ex_open_jobs").all().map((x) => x.id), ["oj_new"]);
  assert.deepEqual(db.prepare("SELECT sha256 FROM ex_criteria").all().map((x) => x.sha256), ["0xspec"]);
  assert.deepEqual(Object.keys(jobs).sort(), ["2", "3", "4"]);
  assert.equal(jobs[2].receipt.note, null); assert.equal(jobs[3].receipt.note, "x");
  const again = runRetention({ db, jobs, now: NOW });
  assert.deepEqual(again.counts, {}, "second run is a no-op");
});

test("AD-049 beta ledgers are deleted only whole and only after 5 idle years; removed listings and queued removals are deleted at the next run", () => {
  const { db } = mkdb();
  db.prepare("INSERT INTO ex_fee_credits (address, kind, amount, ref, created_at) VALUES ('0xold','grant','1','r1',?), ('0xold','debit','1','r2',?), ('0xmix','grant','1','r3',?), ('0xmix','debit','1','r4',?)").run(NOW - 7 * Y, NOW - 6 * Y, NOW - 7 * Y, NOW - Y);
  db.prepare("INSERT INTO ex_beta (address, status, claim, updated_at) VALUES ('0xold','opted-out','{}',?), ('0xmix','opted-in','{}',?)").run(NOW - 6 * Y, NOW - 6 * Y);
  db.prepare("INSERT INTO ex_listings (id, seller, doc, status, origin, metadata_hash, created_at, updated_at) VALUES ('lst_rm','0xs','{}','removed','external','0x',?,?), ('lst_ok','0xs','{}','active','external','0x',?,?), ('lst_req','0xs','{}','active','external','0x',?,?)").run(NOW - D, NOW - D, NOW - D, NOW - D, NOW - D, NOW - D);
  const dir = mkdtempSync(path.join(os.tmpdir(), "ad049-"));
  const pf = path.join(dir, "evaluator-profiles.json");
  const ev = privateKeyToAccount(generatePrivateKey()).address;
  writeFileSync(pf, JSON.stringify({ v: 1, profiles: { [ev]: { name: "x", contact: "a@b.c", signer: ev, issuedAt: 1 } } }));
  const profiles = new ProfileStore(pf);
  const rq = path.join(dir, "removal-requests.json");
  queueRemoval(rq, { kind: "listing", id: "lst_req", requestedAt: new Date(NOW - 2 * D).toISOString() });
  queueRemoval(rq, { kind: "evaluator-profile", id: ev, requestedAt: new Date(NOW - 2 * D).toISOString() });
  assert.throws(() => queueRemoval(rq, { kind: "everything", id: "x" }));
  const r = runRetention({ db, profiles, removalFile: rq, now: NOW });
  assert.deepEqual(db.prepare("SELECT DISTINCT address FROM ex_fee_credits").all().map((x) => x.address), ["0xmix"]);
  assert.deepEqual(db.prepare("SELECT address FROM ex_beta").all().map((x) => x.address), ["0xmix"]);
  assert.deepEqual(db.prepare("SELECT id FROM ex_listings").all().map((x) => x.id), ["lst_ok"]);
  assert.equal(profiles.get(ev), null);
  assert.equal(JSON.parse(readFileSync(pf, "utf8")).profiles[ev], undefined, "profile gone from disk");
  const q = JSON.parse(readFileSync(rq, "utf8")).requests;
  assert.ok(q.every((x) => x.doneAt), "requests marked done");
  assert.equal(r.counts["removal.listing.done"], 1);
  assert.equal(r.counts["removal.evaluator-profile.done"], 1);
});

test("AD-049 stats payer addresses: first-seen tracked, pruned after 5 years, unique-payer count preserved", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ad049s-"));
  const f = path.join(dir, "stats.json");
  writeFileSync(f, JSON.stringify({ since: "2026-11-23T16:43:39.201Z", payers: ["0x" + "1".repeat(40)] }));
  let t = Date.parse("2030-01-01T00:00:00Z");
  const s = new Stats({ file: f, now: () => t });
  s.payer("0x" + "2".repeat(40));
  assert.equal(s.data.payerFirstSeen["0x" + "1".repeat(40)], "2026-11-23T16:43:39.201Z");
  t = Date.parse("2032-01-01T00:00:00Z");
  const r = s.prunePayers(yearsBefore(t, 5));
  assert.equal(r.pruned, 1);
  assert.deepEqual([...s.payers], ["0x" + "2".repeat(40)]);
  assert.equal(s.snapshot().uniquePayerAddresses, 2);
  assert.ok(!JSON.parse(readFileSync(f, "utf8")).payers.includes("0x" + "1".repeat(40)), "flushed to disk");
});

test("AD-049 rate-limit IP maps are pruned of entries outside the 1 hour window", () => {
  const m = new Map([["1.2.3.4", [NOW - 2 * 3600_000]], ["5.6.7.8", [NOW - 60_000, NOW - 2 * 3600_000]]]);
  assert.equal(pruneHitMap(m, NOW), 1);
  assert.deepEqual([...m.keys()], ["5.6.7.8"]);
  assert.deepEqual(m.get("5.6.7.8"), [NOW - 60_000]);
});

test("AD-049 privacy §7: drafted wording, only enforced classes, rendered as a table on mainnet and testnet", () => {
  const md = "# P\n\n## 6. Who\nx\n\n## 7. Retention\n- **Server logs:** `[CARTER: choose]`.\n- **Email:** per `[RETENTION PERIOD]`.\n\n## 8. Security\ny\n";
  const out = withRetentionSection(md);
  assert.ok(!out.includes("CARTER") && !out.includes("RETENTION PERIOD"));
  assert.match(out, /## 7\. How long we keep information\n/);
  assert.match(out, /\n## 8\. Security/);
  const sec = retentionSectionMd();
  for (const unenforced of ["Emails and support messages", "Outreach contact", "sanctions screening", "accounting and tax", "Aggregate statistics", "IP address, user-agent"]) assert.ok(!sec.includes(unenforced), `not published: ${unenforced}`);
  assert.match(sec, /\| 5 years after the order or job is completed/);
  assert.match(sec, /3 years after the job ends/);
  assert.match(sec, /within 35 days/);
  assert.match(sec, /30 days, then automatically deleted/);
  assert.equal(PRIVACY_ROWS.length, 7);
  const h = privacyDraftHtml({ md, version: "t", alt: "" });
  assert.match(h, /<h3>7\. How long we keep information<\/h3>/);
  assert.match(h, /<table><thead><tr><th scope="col">Information<\/th>/);
  assert.match(h, /<td>Backups<\/td><td>Overwritten on a rolling basis within 35 days/);
  assert.ok(!/Retention<\/h3>/.test(h));
  const real = privacyDraftHtml({ md: "# P\n\n**Effective date:** `[DATE OF MAINNET LAUNCH]`\n**Operator:** STOS\n\n" + md.replace(/^# P\n/, ""), version: "t", alt: "" });
  assert.match(real, /<strong>Effective date:<\/strong> November 23, 2026<br>\n<strong>Last updated:<\/strong> November 29, 2026<br>\n<strong>Operator:<\/strong>/);
  assert.equal((real.match(/Last updated:/g) ?? []).length, 1);
  const tn = privacyHtml({ version: "t", alt: "" });
  assert.match(tn, /<h2 id="how-long-we-keep-information">How long we keep information<\/h2>/);
  assert.match(tn, /3 years after the job ends/);
  assert.ok(!tn.includes("kept only as long as needed for the purposes above"));
  assert.equal(RETENTION.logsDays, 30); assert.equal(RETENTION.backupsDays, 35);
});

test("AD-049 CLI: dry run on a state dir is read-only; --apply needs --offline-copy; offline apply with a future clock purges", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ad049c-"));
  const { db } = mkdb();
  exOrder(db, "xo_a", "settled", Date.parse("2026-11-20T00:00:00Z"));
  db.exec(`VACUUM INTO '${path.join(dir, "router.sqlite")}'`);
  writeFileSync(path.join(dir, "jobs.json"), JSON.stringify({ 7: { status: "settled", createdAt: Date.parse("2026-11-20T00:00:00Z"), receipt: { note: "n" } } }));
  const run = (...args) => spawnSync(process.execPath, ["scripts/retention.mjs", "--state-dir", dir, "--json", ...args], { cwd: AGENT, encoding: "utf8" });
  const d = run();
  assert.equal(d.status, 0, d.stderr);
  assert.deepEqual(JSON.parse(d.stdout).counts, {});
  assert.equal(run("--apply").status, 2);
  const f = run("--now", "2032-01-01T00:00:00Z");
  assert.deepEqual(JSON.parse(f.stdout).counts, { "ex_orders.deleted": 1, "jobs.deleted": 1 });
  assert.equal(new Database(path.join(dir, "router.sqlite")).prepare("SELECT COUNT(*) n FROM ex_orders").get().n, 1, "dry run left the row");
  const ap = run("--apply", "--offline-copy", "--now", "2032-01-01T00:00:00Z");
  assert.equal(ap.status, 0, ap.stderr);
  assert.equal(new Database(path.join(dir, "router.sqlite")).prepare("SELECT COUNT(*) n FROM ex_orders").get().n, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "jobs.json"), "utf8")), {});
  assert.ok(existsSync(path.join(dir, "retention-runs.jsonl")));
});

const HAS_PY = spawnSync("python3", ["--version"]).status === 0;
test("AD-049 host job: trims agentcoin-* docker json logs older than 30 days (keepers/canary skipped), deletes backups older than 35 days", { skip: HAS_PY ? false : "python3 not installed (the host job runs on the droplet host)" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ad049h-"));
  const ids = { main: "a".repeat(64), keep: "b".repeat(64) };
  const fakeDocker = path.join(root, "docker");
  writeFileSync(fakeDocker, `#!/bin/sh\necho "${ids.main} agentcoin-mainnet"\necho "${ids.keep} agentcoin-keeper-1"\n`, { mode: 0o755 });
  const line = (t, m) => JSON.stringify({ log: m + "\n", stream: "stdout", time: t }) + "\n";
  for (const id of Object.values(ids)) { mkdirSync(path.join(root, "c", id), { recursive: true }); writeFileSync(path.join(root, "c", id, `${id}-json.log`), line("2026-10-01T00:00:00.123456789Z", "old") + line("2026-11-28T00:00:00.1Z", "new")); }
  const st = path.join(root, "state"); mkdirSync(path.join(st, "legal"), { recursive: true });
  for (const [n, age] of [["jobs.json.bak-pre-x", 40], ["legal/p.md.bak-1", 50], ["stats.json.bak-new", 3], ["jobs.json", 400]]) { const p = path.join(st, n); writeFileSync(p, "x"); const t = (Date.parse("2026-11-29T00:00:00Z") - age * D) / 1000; utimesSync(p, t, t); }
  const py = (...args) => spawnSync("python3", [path.join(REPO, "deploy/retention/agentcoin-retention-host.py"), "--docker", fakeDocker, "--docker-root", path.join(root, "c"), "--state-dirs", st, "--backup-globs", "--now", "2026-11-29T00:00:00Z", ...args], { encoding: "utf8" });
  const dry = JSON.parse(py("--dry-run").stdout);
  assert.equal(dry.logs["agentcoin-mainnet"].removed, 1);
  assert.deepEqual(dry.logsSkipped, ["agentcoin-keeper-1"]);
  assert.equal(dry.backups.deleted.length, 2);
  assert.ok(readFileSync(path.join(root, "c", ids.main, `${ids.main}-json.log`), "utf8").includes("old"), "dry run keeps lines");
  const r = py();
  assert.equal(r.status, 0, r.stderr);
  const log = readFileSync(path.join(root, "c", ids.main, `${ids.main}-json.log`), "utf8");
  assert.ok(!log.includes("old") && log.includes("new"));
  assert.ok(readFileSync(path.join(root, "c", ids.keep, `${ids.keep}-json.log`), "utf8").includes("old"), "keeper log untouched");
  assert.ok(!existsSync(path.join(st, "jobs.json.bak-pre-x")) && !existsSync(path.join(st, "legal/p.md.bak-1")));
  assert.ok(existsSync(path.join(st, "stats.json.bak-new")) && existsSync(path.join(st, "jobs.json")), "young backups and live files kept");
});
