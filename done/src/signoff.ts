// agentkoin-done-signoff/v1: the principal's signed decision on finished work, bound to a mandate, the checklist hash and
// the done-proof/v1 proofId. A signoff is valid only if its signer is the mandate principal and it matches the proof.
import { getAddress, type Hex } from "viem";
import { proofId as computeProofId, verifyProof } from "./proof.ts";
import { schemaValidator } from "./permschema.ts";
import { ZERO_ADDRESS, ZERO_BYTES32, signTyped, typedDigest, verifyTyped, type Signer, type TypedDataVerifier, type TypedSignature } from "./eip712.ts";
import { mandateId as computeMandateId, verifyMandate, type Mandate } from "./mandate.ts";
import type { DoneProof } from "./types.ts";

export const SIGNOFF_VERSION = "agentkoin-done-signoff/v1" as const;
export type Decision = "approve" | "reject" | "partial";

export interface SignoffBody {
  v: typeof SIGNOFF_VERSION;
  chainId: number;
  principal: string;
  mandateId: string;
  checklistHash: string;
  proofId: string;
  orderId: string | null;
  jobId: string | null;
  escrow: string | null;
  decision: Decision;
  /** Required for partial (1..9999). approve = 10000, reject = 0 (or null). */
  payoutBps: number | null;
  note: string;
  requestedAt: number;
  decidedAt: number;
  nonce: string;
}
export interface Signoff extends SignoffBody { signature: TypedSignature }

const KEYS: (keyof SignoffBody)[] = ["v", "chainId", "principal", "mandateId", "checklistHash", "proofId", "orderId", "jobId", "escrow", "decision", "payoutBps", "note", "requestedAt", "decidedAt", "nonce"];
export function signoffBody(s: SignoffBody | Signoff): SignoffBody {
  const o: any = {};
  for (const k of KEYS) o[k] = (s as any)[k];
  return o;
}

/** Effective payout in basis points: approve 10000, reject 0, partial = payoutBps. */
export function effectiveBps(s: SignoffBody): number {
  return s.decision === "approve" ? 10000 : s.decision === "reject" ? 0 : (s.payoutBps as number);
}

export function signoffMessage(s: SignoffBody): Record<string, unknown> {
  return {
    principal: getAddress(s.principal),
    mandateId: s.mandateId,
    checklistHash: s.checklistHash,
    proofId: s.proofId,
    orderId: s.orderId ?? "",
    jobId: s.jobId ?? "",
    escrow: s.escrow ? getAddress(s.escrow) : ZERO_ADDRESS,
    decision: s.decision,
    payoutBps: effectiveBps(s),
    note: s.note,
    requestedAt: BigInt(s.requestedAt),
    decidedAt: BigInt(s.decidedAt),
    nonce: s.nonce,
  };
}

export const signoffId = (s: SignoffBody | Signoff): Hex => typedDigest("DoneSignoff", s.chainId, signoffMessage(signoffBody(s)));

export function validateSignoffBody(doc: unknown): { valid: boolean; errors: string[] } {
  const v = schemaValidator("signoff");
  if (!v(doc)) return { valid: false, errors: [...new Set<string>((v.errors ?? []).map((e: any) => `${e.instancePath || "/"} ${e.message}`))] };
  const s = doc as SignoffBody;
  const errors: string[] = [];
  if (s.decision === "partial" && (s.payoutBps === null || s.payoutBps < 1 || s.payoutBps > 9999)) errors.push("payoutBps:partial-needs-1-to-9999");
  if (s.decision === "approve" && s.payoutBps !== null && s.payoutBps !== 10000) errors.push("payoutBps:approve-is-10000");
  if (s.decision === "reject" && s.payoutBps !== null && s.payoutBps !== 0) errors.push("payoutBps:reject-is-0");
  if (s.decidedAt < s.requestedAt) errors.push("decidedAt:before-requestedAt");
  if (s.checklistHash === ZERO_BYTES32) errors.push("checklistHash:zero");
  return { valid: errors.length === 0, errors };
}

export async function signSignoff(body: SignoffBody, signer: Signer): Promise<Signoff> {
  const b = signoffBody(body);
  const val = validateSignoffBody(b);
  if (!val.valid) throw new Error(`signoff body invalid: ${val.errors.join("; ")}`);
  const signature = await signTyped("DoneSignoff", b.chainId, signoffMessage(b), signer);
  if (getAddress(signature.signer) !== getAddress(b.principal)) throw new Error("signing key is not the principal");
  return { ...b, signature };
}

export interface SignoffVerifyOptions {
  mandate?: Mandate;
  proof?: DoneProof;
  verifier?: TypedDataVerifier;
}
export interface SignoffVerifyResult { valid: boolean; signoffId?: Hex; payoutBps?: number; reasons: string[] }

/**
 * Offline verification of a signoff. With a mandate: same chain, mandateId matches, signer is the mandate principal,
 * checklistHash matches the mandate, decision inside the sign-off window. With a proof: proof verifies, proofId and
 * checklistHash match, and "approve"/"partial" need proof outcome "done" or "needs-evaluator".
 */
export async function verifySignoff(s: Signoff, opts: SignoffVerifyOptions = {}): Promise<SignoffVerifyResult> {
  if (!s || typeof s !== "object") return { valid: false, reasons: ["not-an-object"] };
  const b = signoffBody(s);
  const val = validateSignoffBody(b);
  if (!val.valid) return { valid: false, reasons: val.errors.map((e) => `invalid:${e}`) };
  const reasons: string[] = [];
  const sig = await verifyTyped("DoneSignoff", b.chainId, signoffMessage(b), s.signature, b.principal, { verifier: opts.verifier });
  if (!sig.ok) reasons.push(sig.reason ?? "signature-invalid");
  if (opts.mandate) {
    const m = opts.mandate;
    const mv = await verifyMandate(m, { verifier: opts.verifier });
    if (!mv.valid) reasons.push("mandate-invalid");
    if (m.chainId !== b.chainId) reasons.push("wrong-chain");
    if (computeMandateId(m).toLowerCase() !== b.mandateId.toLowerCase()) reasons.push("mandate-id-mismatch");
    if (getAddress(m.principal) !== getAddress(b.principal)) reasons.push("signer-not-principal");
    if (m.checklistHash === null) reasons.push("mandate-has-no-checklist");
    else if (m.checklistHash.toLowerCase() !== b.checklistHash.toLowerCase()) reasons.push("checklist-mismatch");
    if (b.decidedAt > b.requestedAt + m.signoffWindowSeconds) reasons.push("decided-after-window");
  }
  if (opts.proof) {
    const pv = await verifyProof(opts.proof);
    if (!pv.valid) reasons.push("proof-invalid");
    if (computeProofId(opts.proof).toLowerCase() !== b.proofId.toLowerCase()) reasons.push("proof-id-mismatch");
    if (opts.proof.checklistHash.toLowerCase() !== b.checklistHash.toLowerCase()) reasons.push("proof-checklist-mismatch");
    if (b.decision !== "reject" && !["done", "needs-evaluator"].includes(opts.proof.outcome)) reasons.push("approve-needs-done-proof");
  }
  return { valid: reasons.length === 0, signoffId: signoffId(b), payoutBps: effectiveBps(b), reasons };
}
