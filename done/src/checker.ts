// Keyless local deterministic checker for agentkoin-done-checklist/v1. Reads files under a caller-chosen root and, only when
// the caller sets allowCommands, runs command checks without a shell. No network access. Evaluator checks are reported as
// "pending" and never executed here.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import Ajv2020Mod from "ajv/dist/2020.js";
import { sha256Hex, sha256Jcs } from "./canonical.ts";
import { validateChecklist } from "./schema.ts";
import type { ArtifactHash, Check, CheckResult, CheckRun, Checklist, CommandCheck, Outcome } from "./types.ts";

const Ajv2020 = ((Ajv2020Mod as any).default ?? Ajv2020Mod) as any;

export class DoneError extends Error {
  errors: string[];
  constructor(message: string, errors: string[] = []) {
    super(message);
    this.errors = errors;
  }
}

export interface CheckOptions {
  /** Directory that every checklist path is resolved against. Paths may not leave it (symlinks included). */
  root: string;
  /** Run command checks. Default false: command checks are skipped, since a checklist from another party could run anything. */
  allowCommands?: boolean;
  /** Environment for command checks. Default: PATH, HOME and LANG from this process only. */
  env?: Record<string, string>;
  /** Largest file read for content checks (bytes). Default 50 MiB. */
  maxFileBytes?: number;
}

/** sha256 over the RFC 8785 canonical form of the checklist (same rule as the Exchange criteria specHash). */
export const checklistHash = (c: Checklist): string => sha256Jcs(c);

type Resolved = { ok: true; abs: string } | { ok: false; reason: string };

function resolveInside(rootReal: string, rel: string): Resolved {
  const abs = path.resolve(rootReal, rel);
  if (abs !== rootReal && !abs.startsWith(rootReal + path.sep)) return { ok: false, reason: "path escapes root" };
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return { ok: true, abs }; // absent; callers report it
  }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return { ok: false, reason: "path resolves outside root (symlink)" };
  return { ok: true, abs: real };
}

interface FileRead { exists: boolean; isFile: boolean; size: number | null; bytes: Buffer | null; reason?: string }

function readInside(rootReal: string, rel: string, maxBytes: number, wantBytes: boolean): FileRead {
  const r = resolveInside(rootReal, rel);
  if (!r.ok) return { exists: false, isFile: false, size: null, bytes: null, reason: r.reason };
  let st;
  try {
    st = statSync(r.abs);
  } catch {
    return { exists: false, isFile: false, size: null, bytes: null, reason: "file not found" };
  }
  if (!st.isFile()) return { exists: true, isFile: false, size: null, bytes: null, reason: "not a regular file" };
  if (!wantBytes) return { exists: true, isFile: true, size: st.size, bytes: null };
  if (st.size > maxBytes) return { exists: true, isFile: true, size: st.size, bytes: null, reason: `file larger than maxFileBytes (${maxBytes})` };
  return { exists: true, isFile: true, size: st.size, bytes: readFileSync(r.abs) };
}

/** RFC 6901 JSON Pointer lookup. */
export function jsonPointer(doc: unknown, pointer: string): { found: boolean; value?: unknown } {
  if (pointer === "") return { found: true, value: doc };
  let cur: any = doc;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object") return { found: false };
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= cur.length) return { found: false };
      cur = cur[Number(key)];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, key)) return { found: false };
      cur = cur[key];
    }
  }
  return { found: true, value: cur };
}

function parseJson(f: FileRead): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (!f.bytes) return { ok: false, reason: f.reason ?? "file not found" };
  try {
    return { ok: true, value: JSON.parse(f.bytes.toString("utf8")) };
  } catch (e: any) {
    return { ok: false, reason: `not valid JSON: ${e.message}` };
  }
}

function runCommand(ck: CommandCheck, rootReal: string, opts: CheckOptions): CheckResult {
  const base = { id: ck.id, mode: ck.mode, kind: ck.kind } as const;
  const expected = { exitCode: ck.exitCode ?? 0 };
  if (!opts.allowCommands) return { ...base, status: "skip", expected, reason: "command checks run only with allowCommands" };
  const cwd = resolveInside(rootReal, ck.cwd ?? ".");
  if (!cwd.ok) return { ...base, status: "fail", expected, reason: cwd.reason };
  const env = opts.env ?? Object.fromEntries(["PATH", "HOME", "LANG"].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k] as string]));
  const r = spawnSync(ck.argv[0], ck.argv.slice(1), { cwd: cwd.abs, env, shell: false, timeout: ck.timeoutMs ?? 60000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const timedOut = (r.error as any)?.code === "ETIMEDOUT";
  const actual = {
    exitCode: r.status,
    signal: r.signal ?? null,
    timedOut,
    stdoutSha256: r.stdout ? sha256Hex(r.stdout) : null,
    stderrSha256: r.stderr ? sha256Hex(r.stderr) : null,
  };
  if (r.error && !timedOut) return { ...base, status: "fail", expected, actual, reason: `could not run: ${(r.error as any).code ?? r.error.message}` };
  if (timedOut) return { ...base, status: "fail", expected, actual, reason: `timed out after ${ck.timeoutMs ?? 60000} ms` };
  return { ...base, status: r.status === expected.exitCode ? "pass" : "fail", expected, actual };
}

function runOne(ck: Check, rootReal: string, opts: CheckOptions): CheckResult {
  const max = opts.maxFileBytes ?? 50 * 1024 * 1024;
  const base = { id: ck.id, mode: ck.mode, kind: ck.kind } as const;
  switch (ck.kind) {
    case "evaluator":
      return { ...base, status: "pending", reason: "evaluator-judged (paid); not run by the local checker" };
    case "command":
      return runCommand(ck, rootReal, opts);
    case "file-exists": {
      const f = readInside(rootReal, ck.path, max, false);
      const minBytes = ck.minBytes ?? 0;
      if (!f.isFile) return { ...base, status: "fail", expected: { exists: true, minBytes }, actual: { exists: f.exists }, reason: f.reason };
      const ok = (f.size ?? 0) >= minBytes;
      return { ...base, status: ok ? "pass" : "fail", expected: { exists: true, minBytes }, actual: { exists: true, bytes: f.size }, ...(ok ? {} : { reason: "file smaller than minBytes" }) };
    }
    case "sha256": {
      const f = readInside(rootReal, ck.path, max, true);
      if (!f.bytes) return { ...base, status: "fail", expected: ck.expected, actual: null, reason: f.reason };
      const h = sha256Hex(f.bytes);
      return { ...base, status: h === ck.expected.toLowerCase() ? "pass" : "fail", expected: ck.expected.toLowerCase(), actual: h };
    }
    case "json-schema": {
      const j = parseJson(readInside(rootReal, ck.path, max, true));
      if (!j.ok) return { ...base, status: "fail", reason: j.reason };
      const v = new Ajv2020({ strict: false, allErrors: true }).compile(ck.schema);
      const ok = !!v(j.value);
      return ok
        ? { ...base, status: "pass" }
        : { ...base, status: "fail", actual: (v.errors ?? []).slice(0, 10).map((e: any) => `${e.instancePath || "/"} ${e.message}`), reason: "does not validate against schema" };
    }
    case "json-range": {
      const expected = { pointer: ck.pointer, ...(ck.min !== undefined ? { min: ck.min } : {}), ...(ck.max !== undefined ? { max: ck.max } : {}) };
      const j = parseJson(readInside(rootReal, ck.path, max, true));
      if (!j.ok) return { ...base, status: "fail", expected, reason: j.reason };
      const p = jsonPointer(j.value, ck.pointer);
      if (!p.found) return { ...base, status: "fail", expected, reason: "pointer not found" };
      if (typeof p.value !== "number" || !Number.isFinite(p.value)) return { ...base, status: "fail", expected, actual: p.value ?? null, reason: "value is not a finite number" };
      const ok = (ck.min === undefined || p.value >= ck.min) && (ck.max === undefined || p.value <= ck.max);
      return { ...base, status: ok ? "pass" : "fail", expected, actual: p.value, ...(ok ? {} : { reason: "value out of range" }) };
    }
    case "regex": {
      const expect = ck.expect ?? "match";
      const expected = { pattern: ck.pattern, flags: ck.flags ?? "", expect };
      const f = readInside(rootReal, ck.path, max, true);
      if (!f.bytes) return { ...base, status: "fail", expected, reason: f.reason };
      const matched = new RegExp(ck.pattern, ck.flags ?? "").test(f.bytes.toString("utf8"));
      const ok = expect === "match" ? matched : !matched;
      return { ...base, status: ok ? "pass" : "fail", expected, actual: { matched } };
    }
    default:
      return { ...(base as any), status: "fail", reason: `unknown kind` };
  }
}

function outcomeOf(results: CheckResult[]): Outcome {
  if (results.some((r) => r.status === "fail")) return "not-done";
  if (results.some((r) => r.status === "pending")) return "needs-evaluator";
  if (results.some((r) => r.status === "skip")) return "incomplete";
  return "done";
}

/** File paths the checklist names (deterministic file checks and evaluator evidence), sorted and de-duplicated. */
export function artifactPaths(c: Checklist): string[] {
  const s = new Set<string>();
  for (const ck of c.checks as any[]) {
    if (typeof ck.path === "string") s.add(ck.path);
    for (const p of ck.evidence ?? []) s.add(p);
  }
  return [...s].sort();
}

/** Evaluates the deterministic checks of a done-checklist/v1 against files under opts.root. Throws DoneError if the checklist is invalid. */
export function runChecklist(checklist: Checklist, opts: CheckOptions): CheckRun {
  const val = validateChecklist(checklist);
  if (!val.valid) throw new DoneError("invalid done-checklist/v1", val.errors);
  if (!opts?.root) throw new DoneError("root is required");
  const rootReal = realpathSync(opts.root);
  const max = opts.maxFileBytes ?? 50 * 1024 * 1024;
  const results = checklist.checks.map((ck) => runOne(ck, rootReal, opts));
  const artifacts: ArtifactHash[] = artifactPaths(checklist).map((p) => {
    const f = readInside(rootReal, p, max, true);
    return { path: p, sha256: f.bytes ? sha256Hex(f.bytes) : null, bytes: f.bytes ? f.bytes.length : null };
  });
  const summary = { total: results.length, pass: 0, fail: 0, skip: 0, pending: 0 };
  for (const r of results) summary[r.status]++;
  return { checklistHash: checklistHash(checklist), results, artifacts, outcome: outcomeOf(results), summary };
}
