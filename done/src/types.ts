// agentkoin-done-checklist/v1, agentkoin-done-proof/v1 and agentkoin-done-publish/v1 types.

export const CHECKLIST_VERSION = "agentkoin-done-checklist/v1";
export const PROOF_VERSION = "agentkoin-done-proof/v1";
export const PUBLISH_VERSION = "agentkoin-done-publish/v1";

export type Mode = "deterministic" | "evaluator";

interface CheckBase {
  id: string;
  mode: Mode;
  kind: string;
  /** Plain-text pass condition (criteria/v1 field). */
  pass?: string;
}
export interface FileExistsCheck extends CheckBase { mode: "deterministic"; kind: "file-exists"; path: string; minBytes?: number }
export interface Sha256Check extends CheckBase { mode: "deterministic"; kind: "sha256"; path: string; expected: string }
export interface JsonSchemaCheck extends CheckBase { mode: "deterministic"; kind: "json-schema"; path: string; schema: object | boolean }
export interface JsonRangeCheck extends CheckBase { mode: "deterministic"; kind: "json-range"; path: string; pointer: string; min?: number; max?: number }
export interface RegexCheck extends CheckBase { mode: "deterministic"; kind: "regex"; path: string; pattern: string; flags?: string; expect?: "match" | "no-match" }
export interface CommandCheck extends CheckBase { mode: "deterministic"; kind: "command"; argv: string[]; cwd?: string; exitCode?: number; timeoutMs?: number }
export interface EvaluatorCheck extends CheckBase { mode: "evaluator"; kind: "evaluator"; question: string; evidence?: string[]; paid: true }

export type DeterministicCheck = FileExistsCheck | Sha256Check | JsonSchemaCheck | JsonRangeCheck | RegexCheck | CommandCheck;
export type Check = DeterministicCheck | EvaluatorCheck;

export interface Checklist {
  v: typeof CHECKLIST_VERSION;
  id?: string;
  title?: string;
  scope?: string;
  subject?: Record<string, unknown>;
  checks: Check[];
  outOfScope?: string[];
}

/** pass/fail/skip as in criteria/v1; "pending" = evaluator check not judged by the local checker. */
export type Status = "pass" | "fail" | "skip" | "pending";

export interface CheckResult {
  id: string;
  mode: Mode;
  kind: string;
  status: Status;
  expected?: unknown;
  actual?: unknown;
  reason?: string;
}

export interface ArtifactHash {
  path: string;
  /** sha256 of the file bytes, or null when the file is absent or unreadable. */
  sha256: string | null;
  bytes: number | null;
}

/**
 * done: every deterministic check passed and the list has no evaluator checks.
 * not-done: at least one deterministic check failed.
 * needs-evaluator: no deterministic check failed, and evaluator checks remain unjudged.
 * incomplete: no failure and no evaluator checks, but at least one deterministic check was skipped (for example a command check without allowCommands).
 */
export type Outcome = "done" | "not-done" | "needs-evaluator" | "incomplete";

export interface CheckRun {
  checklistHash: string;
  results: CheckResult[];
  artifacts: ArtifactHash[];
  outcome: Outcome;
  summary: { total: number; pass: number; fail: number; skip: number; pending: number };
}

export interface Eip191Signature {
  scheme: "eip191";
  canonicalization: "RFC8785";
  digest: "keccak256";
  signer: string;
  signedDigest: string;
  value: string;
}

export interface DoneProofBody {
  v: typeof PROOF_VERSION;
  checklistHash: string;
  checklistId?: string;
  subject?: Record<string, unknown>;
  artifacts: ArtifactHash[];
  results: CheckResult[];
  outcome: Outcome;
  summary: CheckRun["summary"];
  checker: { name: string; version: string };
  checkedAt: string;
  /** Address of the caller-held key that signs the proof. Part of the signed body, so proofId commits to it. */
  signer: string;
}
export interface DoneProof extends DoneProofBody { signature: Eip191Signature }

/**
 * Where a proof may be seen. private (default): the proof stays with the caller; nothing is uploaded or stored by AgentKoin.
 * unlisted: shareable by proofId to anyone who has it. public: may be listed and shown as a badge or link.
 * Visibility is not part of the proof body, so the proofId is the same whatever the visibility.
 */
export type Visibility = "private" | "unlisted" | "public";
export const DEFAULT_VISIBILITY: Visibility = "private";

/** Opt-in publish envelope: the proof plus the signer's signed consent to share it at a visibility. Design only in S1; no endpoint accepts it yet. */
export interface PublishEnvelopeBody {
  v: typeof PUBLISH_VERSION;
  proofId: string;
  visibility: Exclude<Visibility, "private">;
  publishedAt: string;
  proof: DoneProof;
}
export interface PublishEnvelope extends PublishEnvelopeBody { signature: Eip191Signature }
