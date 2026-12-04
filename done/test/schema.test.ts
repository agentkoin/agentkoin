import test from "node:test";
import assert from "node:assert/strict";
import { validateChecklist, isSafeRelPath } from "../src/index.ts";
import { fixtureRoot, goodChecklist } from "./helpers.ts";

const base = () => goodChecklist(fixtureRoot());

test("schema: a valid checklist with every deterministic kind and an evaluator check passes", () => {
  const c = base();
  c.checks.push({ id: "tests", mode: "deterministic", kind: "command", argv: ["node", "-e", "0"], exitCode: 0, timeoutMs: 5000 });
  c.checks.push({ id: "summary-accurate", mode: "evaluator", kind: "evaluator", question: "Does README.md summarize out/result.json accurately?", evidence: ["README.md", "out/result.json"], paid: true });
  const r = validateChecklist(c);
  assert.deepEqual(r, { valid: true, errors: [] });
});

test("schema: wrong version, empty checks and unknown top-level fields are rejected", () => {
  assert.equal(validateChecklist({ ...base(), v: "agentkoin-done-checklist/v2" }).valid, false);
  assert.equal(validateChecklist({ ...base(), checks: [] }).valid, false);
  assert.equal(validateChecklist({ ...base(), extra: 1 }).valid, false);
  assert.equal(validateChecklist(null).valid, false);
});

test("schema: unknown kind, mode/kind mismatch and missing required fields are rejected", () => {
  const c1 = base(); c1.checks[0] = { id: "x", mode: "deterministic", kind: "http-ok", url: "https://example.com" };
  assert.equal(validateChecklist(c1).valid, false);
  const c2 = base(); c2.checks[0] = { id: "x", mode: "evaluator", kind: "file-exists", path: "README.md" };
  assert.equal(validateChecklist(c2).valid, false);
  const c3 = base(); c3.checks[0] = { id: "x", mode: "deterministic", kind: "sha256", path: "README.md" };
  assert.equal(validateChecklist(c3).valid, false);
  const c4 = base(); c4.checks[0] = { id: "x", mode: "deterministic", kind: "json-range", path: "a.json", pointer: "/a" };
  assert.equal(validateChecklist(c4).valid, false, "json-range needs min or max");
});

test("schema: evaluator checks must be marked paid", () => {
  const c = base();
  c.checks.push({ id: "judge", mode: "evaluator", kind: "evaluator", question: "q" });
  assert.equal(validateChecklist(c).valid, false);
  c.checks[c.checks.length - 1].paid = false;
  assert.equal(validateChecklist(c).valid, false);
});

test("schema: bad sha256 format and bad ids are rejected", () => {
  const c1 = base(); c1.checks[1].expected = "0xABC";
  assert.equal(validateChecklist(c1).valid, false);
  const c2 = base(); c2.checks[0].id = "Has Spaces";
  assert.equal(validateChecklist(c2).valid, false);
});

test("schema: duplicate ids, unsafe paths, invalid regex, min>max and uncompilable schema are reported", () => {
  const c = base();
  c.checks[1].id = "readme";
  c.checks[0].path = "../etc/passwd";
  c.checks[4].pattern = "(unclosed";
  c.checks[3].min = 10; c.checks[3].max = 1;
  c.checks[2].schema = { type: "not-a-type" };
  const r = validateChecklist(c);
  assert.equal(r.valid, false);
  const all = r.errors.join("\n");
  assert.match(all, /duplicate id "readme"/);
  assert.match(all, /\/checks\/0\/path must be a relative path/);
  assert.match(all, /invalid regular expression/);
  assert.match(all, /min is greater than max/);
  assert.match(all, /schema does not compile/);
});

test("schema: isSafeRelPath", () => {
  for (const ok of ["a", "a/b.json", "./a", "a/./b", "a..b"]) assert.equal(isSafeRelPath(ok), true, ok);
  for (const bad of ["", "/etc/passwd", "../a", "a/../../b", "a\\b", "C:/x", "a\0b", 3]) assert.equal(isSafeRelPath(bad), false, String(bad));
});

test("schema: examples/report.checklist.json is valid", async () => {
  const { readFileSync } = await import("node:fs");
  const ex = JSON.parse(readFileSync(new URL("../examples/report.checklist.json", import.meta.url), "utf8"));
  assert.deepEqual(validateChecklist(ex), { valid: true, errors: [] });
});
