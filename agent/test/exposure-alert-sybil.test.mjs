// AD-118: interim live-v1 sybil-job and verdict-window alerts in the exposure watcher. Offline (fake chain reads, no Anvil).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { ExposureAlert, makeExposureWatcher, RULES, sybilConfigFromEnv, SYBIL_DEFAULTS } from "../service/exposure-alert.mjs";

const acct = () => privateKeyToAccount(generatePrivateKey());
const tmp = () => mkdtempSync(path.join(tmpdir(), "ac118-"));
const T0 = 1_800_000_000;

function mk(o = {}) {
  const d = tmp();
  const alert = new ExposureAlert({ file: path.join(d, "exposure-alerts.jsonl"), stateFile: path.join(d, "exposure-watch.json"), isKnown: () => false, ...o });
  return { alert, d };
}
const lines = (d) => existsSync(path.join(d, "exposure-alerts.jsonl")) ? readFileSync(path.join(d, "exposure-alerts.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

// Job record as the app's getJob mapping returns it (AD-118 adds submittedAt, providerBond, configVersion).
const job = (evaluator, { state = 2, amount = 5_000_000n, submittedAt = 0, client = acct().address, providerBond = 0n, deadline = T0 + 86400 } = {}) =>
  ({ client, evaluator, state, deadline: BigInt(deadline), amount: BigInt(amount), submittedAt: BigInt(submittedAt), providerBond: BigInt(providerBond), configVersion: 1 });

function fakeChain() {
  const c = { head: 1000n, time: T0, count: 0n, jobs: new Map(), infos: new Map(), mult: 5n, minStake: 10_000_000n, evalWindow: 86400, calls: [], fail: null };
  const rec = (k, f) => async (...a) => { c.calls.push(k); if (c.fail === k) throw new Error("RPC Request failed."); return f(...a); };
  c.reads = {
    getHead: rec("head", () => ({ number: c.head, timestamp: BigInt(c.time) })),
    getJobCount: rec("jobCount", () => c.count),
    getJob: rec("getJob", (id) => c.jobs.get(String(id))),
    getEvaluatorInfo: rec("evaluatorInfo", (ev) => c.infos.get(ev.toLowerCase()) ?? { stake: 0n, exposure: 0n, openJobs: 0, unbondingEndsAt: 0 }),
    getExposureMultiplier: rec("config", () => c.mult),
    getMinStake: rec("minStake", () => c.minStake),
    getEvalWindow: rec("evalWindow", () => c.evalWindow),
  };
  c.add = (id, j) => { c.jobs.set(String(id), j); if (BigInt(id) > c.count) c.count = BigInt(id); };
  c.active = (ev, stake = 100_000_000n) => c.infos.set(ev.toLowerCase(), { stake, exposure: 0n, openJobs: 0, unbondingEndsAt: 0 });
  c.advance = (sec = 60) => { c.time += sec; c.head += 30n; };
  return c;
}
const rules = (d, r) => lines(d).filter((l) => l.rule === r);

test("AD-118 config: defaults and env overrides; invalid values fall back", () => {
  assert.deepEqual(sybilConfigFromEnv({}), { tinyJobAmount: 1_000_000n, burstCount: 3, verdictWarnSeconds: 21600, verdictUrgentSeconds: 7200 });
  assert.equal(SYBIL_DEFAULTS.tinyJobAmount, 1_000_000n);
  const c = sybilConfigFromEnv({ AGENTCOIN_ALERT_TINY_JOB_USDC: "250000", AGENTCOIN_ALERT_EVALUATOR_BURST_COUNT: "5", AGENTCOIN_ALERT_VERDICT_WINDOW_REMAINING_SEC: "3600", AGENTCOIN_ALERT_VERDICT_WINDOW_URGENT_SEC: "600" });
  assert.deepEqual(c, { tinyJobAmount: 250_000n, burstCount: 5, verdictWarnSeconds: 3600, verdictUrgentSeconds: 600 });
  const bad = sybilConfigFromEnv({ AGENTCOIN_ALERT_TINY_JOB_USDC: "abc", AGENTCOIN_ALERT_EVALUATOR_BURST_COUNT: "0", AGENTCOIN_ALERT_VERDICT_WINDOW_REMAINING_SEC: "-5" });
  assert.deepEqual(bad, { tinyJobAmount: 1_000_000n, burstCount: 3, verdictWarnSeconds: 21600, verdictUrgentSeconds: 7200 });
});

test("AD-118 S1 tiny job: <= 1 USDC naming an active evaluator alerts once; above threshold, inactive evaluator and settled jobs do not", async () => {
  const ev = acct().address, inactive = acct().address;
  const { alert, d } = mk();
  const c = fakeChain();
  c.active(ev);
  c.add(1, job(ev, { amount: 10_000n, state: 1 }));            // 0.01 USDC Open
  c.add(2, job(ev, { amount: 1_000_000n, state: 3, submittedAt: T0 - 3600 })); // exactly 1 USDC, awaiting verdict
  c.add(3, job(ev, { amount: 1_000_001n, state: 2 }));          // just above threshold
  c.add(4, job(inactive, { amount: 1n, state: 2 }));            // tiny but evaluator not active (stake 0)
  c.add(5, job(ev, { amount: 1n, state: 8 }));                  // settled
  c.add(6, job(ev, { amount: 1n, state: 2, providerBond: 0n }));
  const w = makeExposureWatcher({ alert, ...c.reads, backfillJobs: 20 });
  await w.tick();
  const t = rules(d, RULES.tiny);
  assert.deepEqual(t.map((l) => l.jobId).sort(), ["1", "2", "6"]);
  assert.equal(t.find((l) => l.jobId === "2").awaitingVerdict, true);
  assert.equal(t.find((l) => l.jobId === "1").evaluator.toLowerCase(), ev.toLowerCase());
  assert.equal(t[0].thresholdAmount, "1000000");
  // next polls: no repeats
  for (let i = 0; i < 3; i++) { c.advance(); await w.tick(); }
  assert.equal(rules(d, RULES.tiny).length, 3, "deduplicated across polls");
  // restart from state file: still no repeats
  const again = new ExposureAlert({ file: alert.file, stateFile: path.join(d, "exposure-watch.json") });
  const w2 = makeExposureWatcher({ alert: again, ...c.reads });
  c.advance(); await w2.tick();
  assert.equal(rules(d, RULES.tiny).length, 3, "deduplicated after restart");
  assert.equal(again.snapshot().tinyJobActiveEvaluator, 3);
});

test("AD-118 S1 threshold is configurable", async () => {
  const ev = acct().address;
  const { alert, d } = mk({ sybil: sybilConfigFromEnv({ AGENTCOIN_ALERT_TINY_JOB_USDC: "5000000" }) });
  const c = fakeChain();
  c.active(ev);
  c.add(1, job(ev, { amount: 4_000_000n }));
  c.add(2, job(ev, { amount: 5_000_001n }));
  await makeExposureWatcher({ alert, ...c.reads }).tick();
  assert.deepEqual(rules(d, RULES.tiny).map((l) => l.jobId), ["1"]);
});

test("AD-118 S2 burst: 3 concurrently open jobs naming the same active evaluator alert once; 2 do not; re-arms after the count drops", async () => {
  const ev = acct().address, other = acct().address;
  const { alert, d } = mk();
  const c = fakeChain();
  c.active(ev); c.active(other);
  c.add(1, job(other, { amount: 9_000_000n }));
  c.add(2, job(other, { amount: 9_000_000n }));
  c.add(3, job(ev, { amount: 9_000_000n, state: 1 }));
  c.add(4, job(ev, { amount: 9_000_000n, state: 2 }));
  const w = makeExposureWatcher({ alert, ...c.reads });
  await w.tick();
  assert.equal(rules(d, RULES.burst).length, 0, "2 jobs each: no burst");
  c.add(5, job(ev, { amount: 9_000_000n, state: 3, submittedAt: c.time }));
  c.advance(); await w.tick();
  let b = rules(d, RULES.burst);
  assert.equal(b.length, 1);
  assert.equal(b[0].jobCount, 3);
  assert.deepEqual(b[0].jobIds.sort(), ["3", "4", "5"]);
  assert.equal(b[0].evaluator.toLowerCase(), ev.toLowerCase());
  for (let i = 0; i < 3; i++) { c.advance(); await w.tick(); }
  assert.equal(rules(d, RULES.burst).length, 1, "still bursting: not repeated");
  // jobs settle -> count drops -> re-arm; tracked jobs are re-read so the change is seen
  c.jobs.set("3", job(ev, { amount: 9_000_000n, state: 8 }));
  c.jobs.set("4", job(ev, { amount: 9_000_000n, state: 10 }));
  c.advance(); await w.tick();
  assert.equal(alert.snapshot().trackedJobs, 3, "settled/cancelled jobs leave the tracked set (5, 1, 2 remain)");
  c.add(6, job(ev, { amount: 9_000_000n }));
  c.add(7, job(ev, { amount: 9_000_000n }));
  c.advance(); await w.tick();
  b = rules(d, RULES.burst);
  assert.equal(b.length, 2, "new burst after re-arm alerts again");
});

test("AD-118 S2 burst ignores inactive evaluators and respects the configured count", async () => {
  const ev = acct().address;
  const { alert, d } = mk({ sybil: { burstCount: 4 } });
  const c = fakeChain();
  for (let i = 1; i <= 4; i++) c.add(i, job(ev, { amount: 9_000_000n }));
  const w = makeExposureWatcher({ alert, ...c.reads });
  await w.tick();
  assert.equal(rules(d, RULES.burst).length, 0, "inactive evaluator: no burst alert");
  c.active(ev);
  c.advance(); await w.tick();
  assert.equal(rules(d, RULES.burst).length, 1);
  assert.equal(rules(d, RULES.burst)[0].burstCount, 4);
});

test("AD-118 S3 verdict window: < 6 h left alerts warn with remaining time; 18 h left does not; urgent < 2 h escalates once; verdicted job does not", async () => {
  const ev = acct().address;
  const { alert, d } = mk();
  const c = fakeChain();
  c.active(ev);
  // submitted 6 h ago -> 18 h left
  c.add(1, job(ev, { state: 3, amount: 20_000_000n, submittedAt: T0 - 6 * 3600 }));
  // submitted 19 h ago -> 5 h left
  c.add(2, job(ev, { state: 3, amount: 20_000_000n, submittedAt: T0 - 19 * 3600 }));
  // submitted 23 h ago -> 1 h left
  c.add(3, job(ev, { state: 3, amount: 20_000_000n, submittedAt: T0 - 23 * 3600 }));
  // verdicted (Completed) long ago
  c.add(4, job(ev, { state: 4, amount: 20_000_000n, submittedAt: T0 - 23 * 3600 }));
  // settled
  c.add(5, job(ev, { state: 8, amount: 20_000_000n, submittedAt: T0 - 23 * 3600 }));
  const w = makeExposureWatcher({ alert, ...c.reads });
  await w.tick();
  const v = rules(d, RULES.verdict);
  assert.deepEqual(v.map((l) => [l.jobId, l.level]), [["2", "warn"], ["3", "urgent"]]);
  const w2 = v[0];
  assert.equal(w2.secondsRemaining, 5 * 3600);
  assert.equal(w2.hoursRemaining, 5);
  assert.equal(w2.evaluator.toLowerCase(), ev.toLowerCase());
  assert.equal(w2.amount, "20000000");
  assert.equal(w2.verdictDeadline, T0 - 19 * 3600 + 86400);
  assert.equal(v[1].secondsRemaining, 3600);
  for (let i = 0; i < 3; i++) { c.advance(60); await w.tick(); }
  assert.equal(rules(d, RULES.verdict).length, 2, "no repeat per poll");
  // job 2 reaches < 2 h: escalates to urgent once
  c.advance(3.5 * 3600); await w.tick();
  const v2 = rules(d, RULES.verdict);
  assert.deepEqual(v2.map((l) => [l.jobId, l.level]), [["2", "warn"], ["3", "urgent"], ["2", "urgent"], ["3", "overdue"]]); // job 3 had 1 h left, so 3.5 h later it is past the window
  // job 3 passes the window while still Submitted: overdue once
  const od = rules(d, RULES.verdict).filter((l) => l.level === "overdue");
  assert.equal(od.length, 1);
  assert.equal(od[0].jobId, "3");
  assert.ok(od[0].secondsRemaining < 0);
  // verdict arrives for job 2: leaves tracking, no more alerts
  c.jobs.set("2", job(ev, { state: 5, amount: 20_000_000n, submittedAt: T0 - 19 * 3600 }));
  c.advance(); await w.tick();
  c.advance(); await w.tick();
  assert.equal(rules(d, RULES.verdict).length, 4);
});

test("AD-118 S3 uses the evalWindow of the job's config version and the configurable warn threshold", async () => {
  const ev = acct().address;
  const { alert, d } = mk({ sybil: { verdictWarnSeconds: 12 * 3600 } });
  const c = fakeChain();
  c.active(ev);
  c.reads.getEvalWindow = async (v) => (v === 1 ? 86400 : 2 * 86400);
  c.add(1, job(ev, { state: 3, amount: 20_000_000n, submittedAt: T0 - 14 * 3600 })); // 10 h left, warn at 12 h
  const j2 = job(ev, { state: 3, amount: 20_000_000n, submittedAt: T0 - 38 * 3600 }); j2.configVersion = 2; // 48 h window: 10 h left (<= 12 h warn); with the 24 h default it would be overdue
  c.add(2, j2);
  await makeExposureWatcher({ alert, ...c.reads }).tick();
  assert.deepEqual(rules(d, RULES.verdict).map((l) => [l.jobId, l.level, l.evalWindowSeconds]), [["1", "warn", 86400], ["2", "warn", 172800]]);
});

test("AD-118 keeps R1/R2 behaviour and reads only plain calls; existing counters unchanged in meaning", async () => {
  const stranger = acct().address, ev = acct().address;
  const { alert, d } = mk();
  const c = fakeChain();
  c.active(ev);
  c.add(1, job(ev, { client: stranger, amount: 50_000_000n, deadline: T0 + 10 * 86400 }));
  const w = makeExposureWatcher({ alert, ...c.reads });
  await w.tick();
  assert.equal(alert.snapshot().farDeadlineUnknownClient, 1);
  assert.deepEqual([...new Set(c.calls)].sort(), ["config", "evaluatorInfo", "getJob", "head", "jobCount", "minStake"]);
  c.calls.length = 0;
  c.advance(); await w.tick();
  assert.equal(c.calls.filter((k) => k === "getJob").length, 1, "tracked funded job re-read once per tick");
  const s = alert.snapshot();
  for (const k of ["mode", "jobsRead", "jobFundedSeen", "evaluatorChecks", "evaluatorsWatched", "pendingUnfunded", "alerts", "farDeadlineUnknownClient", "evaluatorExposureOverHalf", "readErrors", "lastAlertAt", "lastTickAt", "lastJobId", "cursorBlock"]) assert.ok(k in s, k);
  assert.equal(JSON.stringify(s).includes(ev.slice(2, 10).toLowerCase()), false, "stats snapshot has no addresses");
  assert.ok(rules(d, RULES.far).length === 1);
});

test("AD-118 failed re-read of a tracked job throws and keeps the cursor", async () => {
  const ev = acct().address;
  const { alert } = mk();
  const c = fakeChain();
  c.active(ev);
  c.add(1, job(ev));
  const w = makeExposureWatcher({ alert, ...c.reads });
  await w.tick();
  c.advance(); c.fail = "getJob";
  await assert.rejects(w.tick(), /RPC Request failed/);
  assert.equal(alert.snapshot().lastJobId, "1");
});

test("AD-118 app wiring: testnet default-on, extra getJob fields, env thresholds; stdout alert log carries no addresses", () => {
  const src = readFileSync(new URL("../service/app.mjs", import.meta.url), "utf8");
  assert.match(src, /NETWORK === "base-sepolia"/);
  assert.match(src, /submittedAt: j\.submittedAt, providerBond: j\.providerBond, configVersion: j\.configVersion/);
  assert.match(src, /sybil: sybilConfigFromEnv\(env\)/);
  const logLine = src.split("\n").find((l) => l.includes('evt: x.evt, rule: x.rule'));
  assert.ok(logLine && !/evaluator|client|amount/.test(logLine.replace(/\/\/.*$/, "")), "stdout line has rule/jobId/level only");
  const mod = readFileSync(new URL("../service/exposure-alert.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(mod.replace(/^\/\/.*$/gm, ""), /getLogs|sendTransaction|writeContract|privateKey/);
});
