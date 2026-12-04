import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, symlinkSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runChecklist, checklistHash, jsonPointer, DoneError, sha256Jcs } from "../src/index.ts";
import { fixtureRoot, goodChecklist, sha } from "./helpers.ts";

const byId = (run: any, id: string) => run.results.find((r: any) => r.id === id);

test("checker: all deterministic checks pass -> outcome done, artifacts hashed", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  const run = runChecklist(c, { root });
  assert.equal(run.outcome, "done");
  assert.deepEqual(run.summary, { total: 6, pass: 6, fail: 0, skip: 0, pending: 0 });
  assert.equal(run.checklistHash, sha256Jcs(c));
  assert.deepEqual(run.artifacts.map((a) => a.path), ["README.md", "out/notes.txt", "out/result.json"]);
  assert.equal(run.artifacts[0].sha256, sha("# Report\n\nStatus: complete\n"));
  assert.equal(run.artifacts[0].bytes, 27);
});

test("checker: each kind fails on a broken artifact -> outcome not-done", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  writeFileSync(path.join(root, "README.md"), "");
  writeFileSync(path.join(root, "out/result.json"), JSON.stringify({ rows: 500, items: [] }));
  writeFileSync(path.join(root, "out/notes.txt"), "TODO: finish\n");
  const run = runChecklist(c, { root });
  assert.equal(run.outcome, "not-done");
  assert.equal(byId(run, "readme").status, "fail");
  assert.match(byId(run, "readme").reason, /smaller than minBytes/);
  assert.equal(byId(run, "result-hash").status, "fail");
  assert.equal(byId(run, "result-hash").actual, sha(JSON.stringify({ rows: 500, items: [] })));
  assert.equal(byId(run, "result-shape").status, "fail");
  assert.equal(byId(run, "rows-range").status, "fail");
  assert.equal(byId(run, "rows-range").actual, 500);
  assert.equal(byId(run, "status-line").status, "fail");
  assert.equal(byId(run, "no-todo").status, "fail");
  assert.equal(run.summary.fail, 6);
});

test("checker: missing files fail with a reason and hash as null", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  c.checks = [{ id: "gone", mode: "deterministic", kind: "file-exists", path: "out/missing.csv" }, { id: "gone-hash", mode: "deterministic", kind: "sha256", path: "out/missing.csv", expected: sha("") }];
  const run = runChecklist(c, { root });
  assert.equal(run.outcome, "not-done");
  assert.equal(byId(run, "gone").status, "fail");
  assert.equal(byId(run, "gone-hash").reason, "file not found");
  assert.deepEqual(run.artifacts, [{ path: "out/missing.csv", sha256: null, bytes: null }]);
});

test("checker: invalid JSON, missing pointer and non-number values fail", () => {
  const root = fixtureRoot();
  writeFileSync(path.join(root, "bad.json"), "{not json");
  const c = goodChecklist(root);
  c.checks = [
    { id: "a", mode: "deterministic", kind: "json-schema", path: "bad.json", schema: true },
    { id: "b", mode: "deterministic", kind: "json-range", path: "out/result.json", pointer: "/nope", min: 0 },
    { id: "c", mode: "deterministic", kind: "json-range", path: "out/result.json", pointer: "/items/0/name", min: 0 },
    { id: "d", mode: "deterministic", kind: "json-range", path: "out/result.json", pointer: "/score", min: 0.9, max: 1 },
  ];
  const run = runChecklist(c, { root });
  assert.match(byId(run, "a").reason, /not valid JSON/);
  assert.equal(byId(run, "b").reason, "pointer not found");
  assert.equal(byId(run, "c").reason, "value is not a finite number");
  assert.equal(byId(run, "d").status, "pass");
});

test("checker: evaluator checks are pending and never run -> outcome needs-evaluator", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  c.checks.push({ id: "accurate", mode: "evaluator", kind: "evaluator", question: "Is the summary accurate?", evidence: ["out/result.json", "out/extra.md"], paid: true });
  const run = runChecklist(c, { root });
  assert.equal(run.outcome, "needs-evaluator");
  assert.equal(byId(run, "accurate").status, "pending");
  assert.match(byId(run, "accurate").reason, /paid/);
  assert.ok(run.artifacts.some((a) => a.path === "out/extra.md" && a.sha256 === null));
});

test("checker: a failure outranks pending evaluator checks", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  c.checks.push({ id: "accurate", mode: "evaluator", kind: "evaluator", question: "q", paid: true });
  c.checks[0].path = "nope.md";
  assert.equal(runChecklist(c, { root }).outcome, "not-done");
});

test("checker: command checks are skipped unless allowCommands (outcome incomplete)", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  c.checks = [{ id: "tests", mode: "deterministic", kind: "command", argv: [process.execPath, "-e", "require('fs').writeFileSync('ran.txt','x')"] }];
  const run = runChecklist(c, { root });
  assert.equal(run.outcome, "incomplete");
  assert.equal(run.results[0].status, "skip");
  assert.equal(runChecklist({ ...c, checks: [{ id: "f", mode: "deterministic", kind: "file-exists", path: "ran.txt" }] }, { root }).outcome, "not-done", "command did not run");
});

test("checker: command exit code pass/fail, no shell, minimal env, timeout", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  c.checks = [
    { id: "ok", mode: "deterministic", kind: "command", argv: [process.execPath, "-e", "process.stdout.write('hi')"] },
    { id: "exit3", mode: "deterministic", kind: "command", argv: [process.execPath, "-e", "process.exit(3)"] },
    { id: "exit3-expected", mode: "deterministic", kind: "command", argv: [process.execPath, "-e", "process.exit(3)"], exitCode: 3 },
    { id: "noshell", mode: "deterministic", kind: "command", argv: ["echo hi && true"] },
    { id: "env", mode: "deterministic", kind: "command", argv: [process.execPath, "-e", "process.exit(process.env.DONE_TEST_SECRET ? 1 : 0)"] },
    { id: "slow", mode: "deterministic", kind: "command", argv: [process.execPath, "-e", "setTimeout(()=>{}, 5000)"], timeoutMs: 200 },
  ];
  process.env.DONE_TEST_SECRET = "should-not-leak";
  try {
    const run = runChecklist(c, { root, allowCommands: true });
    assert.equal(byId(run, "ok").status, "pass");
    assert.equal(byId(run, "ok").actual.stdoutSha256, sha("hi"));
    assert.equal(byId(run, "exit3").status, "fail");
    assert.equal(byId(run, "exit3").actual.exitCode, 3);
    assert.equal(byId(run, "exit3-expected").status, "pass");
    assert.equal(byId(run, "noshell").status, "fail");
    assert.match(byId(run, "noshell").reason, /could not run/);
    assert.equal(byId(run, "env").status, "pass", "parent env var not passed to the command");
    assert.equal(byId(run, "slow").status, "fail");
    assert.match(byId(run, "slow").reason, /timed out/);
  } finally {
    delete process.env.DONE_TEST_SECRET;
  }
});

test("checker: symlink out of root is refused", () => {
  const root = fixtureRoot();
  const outside = mkdtempSync(path.join(tmpdir(), "done-outside-"));
  writeFileSync(path.join(outside, "secret.txt"), "s");
  symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
  const c = goodChecklist(root);
  c.checks = [{ id: "l", mode: "deterministic", kind: "sha256", path: "link.txt", expected: sha("s") }];
  const run = runChecklist(c, { root });
  assert.equal(run.results[0].status, "fail");
  assert.match(run.results[0].reason, /outside root/);
  assert.equal(run.artifacts[0].sha256, null);
});

test("checker: maxFileBytes limits content reads", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  const run = runChecklist(c, { root, maxFileBytes: 10 });
  assert.match(byId(run, "result-hash").reason, /larger than maxFileBytes/);
  assert.equal(byId(run, "readme").status, "pass", "file-exists does not read content");
});

test("checker: invalid checklist throws DoneError with errors; missing root throws", () => {
  const root = fixtureRoot();
  assert.throws(() => runChecklist({ v: "x", checks: [] } as any, { root }), (e: any) => e instanceof DoneError && e.errors.length > 0);
  assert.throws(() => runChecklist(goodChecklist(root), {} as any), DoneError);
});

test("checker: checklistHash ignores key order", () => {
  const root = fixtureRoot();
  const c = goodChecklist(root);
  const shuffled = { checks: c.checks.map((ck: any) => Object.fromEntries(Object.entries(ck).reverse())), title: c.title, subject: c.subject, id: c.id, v: c.v };
  assert.equal(checklistHash(shuffled as any), checklistHash(c));
});

test("checker: jsonPointer follows RFC 6901 escapes", () => {
  const doc = { "a/b": { "m~n": [10, 20] } };
  assert.deepEqual(jsonPointer(doc, "/a~1b/m~0n/1"), { found: true, value: 20 });
  assert.deepEqual(jsonPointer(doc, ""), { found: true, value: doc });
  assert.equal(jsonPointer(doc, "/a~1b/m~0n/2").found, false);
  assert.equal(jsonPointer(doc, "/a~1b/m~0n/01").found, false);
});
