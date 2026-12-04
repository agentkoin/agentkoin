import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

export const sha = (s: string | Buffer) => "0x" + createHash("sha256").update(s).digest("hex");

/** Temp work directory with a small finished-task layout. */
export function fixtureRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "done-test-"));
  mkdirSync(path.join(root, "out"));
  writeFileSync(path.join(root, "README.md"), "# Report\n\nStatus: complete\n");
  writeFileSync(path.join(root, "out/result.json"), JSON.stringify({ rows: 42, score: 0.93, items: [{ name: "a" }, { name: "b" }] }));
  writeFileSync(path.join(root, "out/notes.txt"), "no TODO markers here\n");
  return root;
}

export function goodChecklist(root: string) {
  return {
    v: "agentkoin-done-checklist/v1" as const,
    id: "report-2026-12-04",
    title: "Report finished",
    subject: { task: "weekly-report" },
    checks: [
      { id: "readme", mode: "deterministic", kind: "file-exists", path: "README.md", minBytes: 1, pass: "README.md exists and is not empty" },
      { id: "result-hash", mode: "deterministic", kind: "sha256", path: "out/result.json", expected: sha(JSON.stringify({ rows: 42, score: 0.93, items: [{ name: "a" }, { name: "b" }] })) },
      { id: "result-shape", mode: "deterministic", kind: "json-schema", path: "out/result.json", schema: { type: "object", required: ["rows", "items"], properties: { rows: { type: "integer" }, items: { type: "array", minItems: 1 } } } },
      { id: "rows-range", mode: "deterministic", kind: "json-range", path: "out/result.json", pointer: "/rows", min: 1, max: 100 },
      { id: "status-line", mode: "deterministic", kind: "regex", path: "README.md", pattern: "^Status: complete$", flags: "m" },
      { id: "no-todo", mode: "deterministic", kind: "regex", path: "out/notes.txt", pattern: "\\bTODO:", expect: "no-match" },
    ],
  } as any;
}
