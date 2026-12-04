// Signed done proofs (agentkoin-done-proof/v1) and the opt-in publish envelope (agentkoin-done-publish/v1).
// Signature: EIP-191 personal_sign over the raw 32-byte keccak256(RFC 8785(document without "signature")), the same scheme
// as the trust manifest and job proofs. The key is held by the caller; nothing here sends or stores a proof anywhere.
import { getAddress, verifyMessage, type Hex } from "viem";
import { privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { keccakJcs, omit, sha256Jcs } from "./canonical.ts";
import { checklistHash } from "./checker.ts";
import {
  DEFAULT_VISIBILITY,
  PROOF_VERSION,
  PUBLISH_VERSION,
  type CheckResult,
  type CheckRun,
  type Checklist,
  type DoneProof,
  type DoneProofBody,
  type Eip191Signature,
  type Outcome,
  type PublishEnvelope,
  type PublishEnvelopeBody,
  type Visibility,
} from "./types.ts";

export const CHECKER = { name: "@agentkoin/done", version: "0.0.1-local" } as const;

export type Signer = { privateKey: Hex } | { account: LocalAccount };

function accountOf(s: Signer): LocalAccount {
  if ("account" in s && s.account) return s.account;
  if ("privateKey" in s && s.privateKey) return privateKeyToAccount(s.privateKey);
  throw new Error("a privateKey or a local account is required to sign");
}

/** Remove undefined values so the canonical form never depends on how a caller spelled "absent". */
function clean<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

async function signDoc<T extends Record<string, unknown>>(body: T, account: LocalAccount): Promise<T & { signature: Eip191Signature }> {
  const digest = keccakJcs(body);
  const value = await account.signMessage({ message: { raw: digest } });
  return { ...body, signature: { scheme: "eip191", canonicalization: "RFC8785", digest: "keccak256", signer: account.address, signedDigest: digest, value } };
}

async function checkSig(doc: Record<string, unknown>): Promise<{ ok: boolean; signer?: string; reason?: string }> {
  const s = doc?.signature as Eip191Signature | undefined;
  if (!s || s.scheme !== "eip191" || typeof s.value !== "string" || typeof s.signer !== "string") return { ok: false, reason: "no eip191 signature" };
  const digest = keccakJcs(omit(doc, ["signature"]));
  if (typeof s.signedDigest === "string" && s.signedDigest.toLowerCase() !== digest.toLowerCase()) return { ok: false, reason: "digest mismatch (document modified)" };
  let signer: string;
  try {
    signer = getAddress(s.signer);
  } catch {
    return { ok: false, reason: "signature.signer is not an address" };
  }
  let ok = false;
  try {
    ok = await verifyMessage({ address: signer as Hex, message: { raw: digest }, signature: s.value as Hex });
  } catch {
    ok = false;
  }
  return ok ? { ok, signer } : { ok, signer, reason: "signature does not match signer" };
}

/** Stable id of a proof: "0x" + sha256 of RFC 8785(proof without "signature"). The body includes the signer address. Visibility is not part of it. */
export const proofId = (proof: DoneProof | DoneProofBody): string => sha256Jcs(omit(proof as any, ["signature"]));

export interface SignOptions {
  checklist: Checklist;
  /** ISO 8601 timestamp; default now. */
  checkedAt?: string;
  /** Overrides checklist.subject. */
  subject?: Record<string, unknown>;
}

/** Builds and signs a done proof from a check run. Returns the proof, its proofId and visibility "private" (the default: nothing is shared). */
export async function signProof(run: CheckRun, signer: Signer, opts: SignOptions): Promise<{ proof: DoneProof; proofId: string; visibility: Visibility }> {
  const account = accountOf(signer);
  const h = checklistHash(opts.checklist);
  if (h !== run.checklistHash) throw new Error("check run does not belong to this checklist (checklistHash differs)");
  const subject = opts.subject ?? opts.checklist.subject;
  const body: DoneProofBody = clean({
    v: PROOF_VERSION,
    checklistHash: h,
    ...(opts.checklist.id ? { checklistId: opts.checklist.id } : {}),
    ...(subject ? { subject } : {}),
    artifacts: run.artifacts,
    results: run.results,
    outcome: run.outcome,
    summary: run.summary,
    checker: { ...CHECKER },
    checkedAt: opts.checkedAt ?? new Date().toISOString(),
    signer: account.address,
  });
  const proof = (await signDoc(body as unknown as Record<string, unknown>, account)) as unknown as DoneProof;
  return { proof, proofId: proofId(proof), visibility: DEFAULT_VISIBILITY };
}

function recomputeOutcome(results: CheckResult[]): Outcome {
  if (results.some((r) => r.status === "fail")) return "not-done";
  if (results.some((r) => r.status === "pending")) return "needs-evaluator";
  if (results.some((r) => r.status === "skip")) return "incomplete";
  return "done";
}

export interface VerifyOptions {
  /** Require this signer address. */
  expectedSigner?: string;
  /** Require the proof to be for this checklist. */
  checklist?: Checklist;
}
export interface VerifyResult { valid: boolean; proofId?: string; signer?: string; outcome?: Outcome; reasons: string[] }

/** Offline verification of a done proof: signature, signer binding, internal consistency, and optional signer/checklist expectations. */
export async function verifyProof(proof: DoneProof, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const reasons: string[] = [];
  if (!proof || typeof proof !== "object") return { valid: false, reasons: ["not an object"] };
  if (proof.v !== PROOF_VERSION) reasons.push(`v is not ${PROOF_VERSION}`);
  const sig = await checkSig(proof as unknown as Record<string, unknown>);
  if (!sig.ok) reasons.push(sig.reason ?? "invalid signature");
  let bodySigner: string | undefined;
  try {
    bodySigner = getAddress(proof.signer);
  } catch {
    reasons.push("signer is not an address");
  }
  if (sig.signer && bodySigner && sig.signer !== bodySigner) reasons.push("signer field differs from signature.signer");
  if (opts.expectedSigner && (!bodySigner || bodySigner.toLowerCase() !== opts.expectedSigner.toLowerCase())) reasons.push("signer is not the expected signer");
  if (opts.checklist && checklistHash(opts.checklist) !== proof.checklistHash) reasons.push("checklistHash does not match the given checklist");
  if (Array.isArray(proof.results)) {
    const sum = { total: proof.results.length, pass: 0, fail: 0, skip: 0, pending: 0 } as Record<string, number>;
    for (const r of proof.results) sum[r.status] = (sum[r.status] ?? 0) + 1;
    const s = proof.summary as Record<string, number> | undefined;
    if (!s || ["total", "pass", "fail", "skip", "pending"].some((k) => s[k] !== sum[k])) reasons.push("summary does not match results");
    if (proof.outcome !== recomputeOutcome(proof.results)) reasons.push("outcome does not match results");
  } else reasons.push("results missing");
  return { valid: reasons.length === 0, proofId: proofId(proof), signer: bodySigner, outcome: proof.outcome, reasons };
}

export interface PublishOptions {
  visibility: Exclude<Visibility, "private">;
  publishedAt?: string;
}

/**
 * Opt-in: wraps a signed proof in a publish envelope carrying the proof signer's signed consent to share it at the given
 * visibility. Builds the envelope locally only; it does not send it. The signing key must be the proof's signer.
 */
export async function createPublishEnvelope(proof: DoneProof, signer: Signer, opts: PublishOptions): Promise<PublishEnvelope> {
  if (opts?.visibility !== "unlisted" && opts?.visibility !== "public") throw new Error('visibility must be "unlisted" or "public"; private proofs are not enveloped');
  const v = await verifyProof(proof);
  if (!v.valid) throw new Error(`proof does not verify: ${v.reasons.join("; ")}`);
  const account = accountOf(signer);
  if (account.address !== v.signer) throw new Error("only the proof signer can consent to publishing it");
  const body: PublishEnvelopeBody = { v: PUBLISH_VERSION, proofId: v.proofId as string, visibility: opts.visibility, publishedAt: opts.publishedAt ?? new Date().toISOString(), proof };
  return (await signDoc(body as unknown as Record<string, unknown>, account)) as unknown as PublishEnvelope;
}

/** Offline verification of a publish envelope: inner proof valid, proofId recomputed, consent signed by the proof signer. */
export async function verifyPublishEnvelope(env: PublishEnvelope): Promise<VerifyResult & { visibility?: Visibility }> {
  const reasons: string[] = [];
  if (!env || typeof env !== "object") return { valid: false, reasons: ["not an object"] };
  if (env.v !== PUBLISH_VERSION) reasons.push(`v is not ${PUBLISH_VERSION}`);
  if (env.visibility !== "unlisted" && env.visibility !== "public") reasons.push("visibility must be unlisted or public");
  const inner = await verifyProof(env.proof);
  for (const r of inner.reasons) reasons.push(`proof: ${r}`);
  if (inner.proofId !== env.proofId) reasons.push("proofId does not match the proof");
  const sig = await checkSig(env as unknown as Record<string, unknown>);
  if (!sig.ok) reasons.push(`envelope: ${sig.reason}`);
  if (sig.signer && inner.signer && sig.signer !== inner.signer) reasons.push("envelope signer is not the proof signer");
  return { valid: reasons.length === 0, proofId: inner.proofId, signer: inner.signer, outcome: inner.outcome, visibility: env.visibility, reasons };
}
