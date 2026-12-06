// AD-078: agentkoin-done-approval-decision/v1, the person's signed answer to one pending approval (a tool call the
// loaded permissions did not cover). EIP-712 (DoneApprovalDecision, domain AgentKoin Done v1), so a wallet or passkey
// shows the real fields. actionHash binds the exact action the agent signed in its presentation.
import { getAddress, isAddress, type Hex } from "viem";
import { keccakJcs } from "./canonical.ts";
import { signTyped, typedDigest, verifyTyped, SUPPORTED_CHAIN_IDS, type Signer, type TypedDataVerifier, type TypedSignature } from "./eip712.ts";
import type { WebAuthnOptions } from "./webauthn.ts";

export const APPROVAL_DECISION_VERSION = "agentkoin-done-approval-decision/v1" as const;
/** AD-079: v2 = the decision plus permissionSetId, the EIP-712 id of a new permission set the person loads with the same signature ("approve and always allow"). */
export const APPROVAL_DECISION_VERSION_V2 = "agentkoin-done-approval-decision/v2" as const;
export const APPROVAL_DECISIONS = ["approve", "deny"] as const;

export interface ApprovalDecisionBody {
  v: typeof APPROVAL_DECISION_VERSION | typeof APPROVAL_DECISION_VERSION_V2;
  chainId: number;
  principal: string;
  approvalId: string;
  agent: string;
  actionHash: string;
  summary: string;
  decision: (typeof APPROVAL_DECISIONS)[number];
  note: string;
  requestedAt: number;
  decidedAt: number;
  nonce: string;
  /** v2 only: permissionSetId of the set loaded with this decision. */
  permissionSetId?: string;
}
export interface ApprovalDecision extends ApprovalDecisionBody { signature: TypedSignature }

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
export const actionHash = (action: unknown): Hex => keccakJcs(action);

export function approvalDecisionBody(d: ApprovalDecisionBody | ApprovalDecision): ApprovalDecisionBody {
  const out: ApprovalDecisionBody = { v: d.v, chainId: d.chainId, principal: d.principal, approvalId: d.approvalId, agent: d.agent, actionHash: d.actionHash, summary: d.summary, decision: d.decision, note: d.note, requestedAt: d.requestedAt, decidedAt: d.decidedAt, nonce: d.nonce };
  if (d.v === APPROVAL_DECISION_VERSION_V2) out.permissionSetId = d.permissionSetId;
  return out;
}
export const approvalDecisionType = (b: Pick<ApprovalDecisionBody, "v">) => (b.v === APPROVAL_DECISION_VERSION_V2 ? "DoneApprovalDecisionWithRules" : "DoneApprovalDecision") as "DoneApprovalDecision" | "DoneApprovalDecisionWithRules";
export function approvalDecisionMessage(b: ApprovalDecisionBody): Record<string, unknown> {
  const m: Record<string, unknown> = { principal: getAddress(b.principal), approvalId: b.approvalId, agent: getAddress(b.agent), actionHash: b.actionHash, summary: b.summary, decision: b.decision, note: b.note, requestedAt: b.requestedAt, decidedAt: b.decidedAt, nonce: b.nonce };
  if (b.v === APPROVAL_DECISION_VERSION_V2) m.permissionSetId = b.permissionSetId;
  return m;
}
export const approvalDecisionId = (b: ApprovalDecisionBody | ApprovalDecision): Hex => typedDigest(approvalDecisionType(b), b.chainId, approvalDecisionMessage(approvalDecisionBody(b)));

export function validateApprovalDecisionBody(b: any): { valid: boolean; errors: string[] } {
  const e: string[] = [];
  if (!b || typeof b !== "object") return { valid: false, errors: ["not-an-object"] };
  const known = new Set(["v", "chainId", "principal", "approvalId", "agent", "actionHash", "summary", "decision", "note", "requestedAt", "decidedAt", "nonce", "signature", ...(b.v === APPROVAL_DECISION_VERSION_V2 ? ["permissionSetId"] : [])]);
  for (const k of Object.keys(b)) if (!known.has(k)) e.push(`unknown-field:${k}`);
  if (b.v !== APPROVAL_DECISION_VERSION && b.v !== APPROVAL_DECISION_VERSION_V2) e.push("v");
  if (b.v === APPROVAL_DECISION_VERSION_V2) {
    if (typeof b.permissionSetId !== "string" || !HEX32.test(b.permissionSetId)) e.push("permissionSetId");
    if (b.decision !== "approve") e.push("decision:v2-is-approve");
  }
  if (!(SUPPORTED_CHAIN_IDS as readonly number[]).includes(b.chainId)) e.push("chainId:unsupported");
  for (const k of ["principal", "agent"]) if (typeof b[k] !== "string" || !isAddress(b[k])) e.push(k);
  if (typeof b.approvalId !== "string" || !/^ap_[0-9a-f]{32}$/.test(b.approvalId)) e.push("approvalId");
  if (typeof b.actionHash !== "string" || !HEX32.test(b.actionHash)) e.push("actionHash");
  if (typeof b.summary !== "string" || b.summary.length > 600) e.push("summary");
  if (!(APPROVAL_DECISIONS as readonly string[]).includes(b.decision)) e.push("decision");
  if (typeof b.note !== "string" || b.note.length > 500) e.push("note");
  for (const k of ["requestedAt", "decidedAt"]) if (!Number.isInteger(b[k]) || b[k] <= 0) e.push(k);
  if (Number.isInteger(b.requestedAt) && Number.isInteger(b.decidedAt) && b.decidedAt < b.requestedAt) e.push("decidedAt:before-requestedAt");
  if (typeof b.nonce !== "string" || !HEX32.test(b.nonce)) e.push("nonce");
  return { valid: e.length === 0, errors: e };
}

export async function signApprovalDecision(body: ApprovalDecisionBody, signer: Signer): Promise<ApprovalDecision> {
  const v = validateApprovalDecisionBody(body);
  if (!v.valid) throw new Error(`approval decision invalid: ${v.errors.join("; ")}`);
  const signature = await signTyped(approvalDecisionType(body), body.chainId, approvalDecisionMessage(body), signer);
  if (getAddress(signature.signer) !== getAddress(body.principal)) throw new Error("signing key is not the principal");
  return { ...approvalDecisionBody(body), signature };
}

export async function verifyApprovalDecision(d: ApprovalDecision, opts: { verifier?: TypedDataVerifier; webauthn?: WebAuthnOptions; chainId?: number } = {}): Promise<{ valid: boolean; id?: Hex; reasons: string[] }> {
  const val = validateApprovalDecisionBody(d);
  if (!val.valid) return { valid: false, reasons: val.errors.map((x) => `invalid:${x}`) };
  const b = approvalDecisionBody(d);
  const reasons: string[] = [];
  if (opts.chainId !== undefined && opts.chainId !== b.chainId) reasons.push("wrong-chain");
  const sig = await verifyTyped(approvalDecisionType(b), b.chainId, approvalDecisionMessage(b), d.signature, b.principal, { verifier: opts.verifier, webauthn: opts.webauthn });
  if (!sig.ok) reasons.push(sig.reason ?? "signature-invalid");
  return { valid: reasons.length === 0, id: approvalDecisionId(b), reasons };
}
