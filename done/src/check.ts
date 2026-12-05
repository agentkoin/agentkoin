// check_mandate: pure decision for one action under one mandate. Rules run in order; the first "denied" wins.
// "needs-human" reasons are all collected. Unknown action types fail closed (denied: unresolved).
// State (spend so far, open orders, revocations, known payees, used presentation nonces) is supplied by the caller.
import { getAddress, isAddress, type Hex } from "viem";
import { verifyMandate, type Mandate, type MandateLimits, type Rail } from "./mandate.ts";
import { isRevoked, type RevocationEntry } from "./revocation.ts";
import { verifyPresentation, type Presentation } from "./presentation.ts";
import type { TypedDataVerifier } from "./eip712.ts";

export const CHECK_VERSION = "agentkoin-done-check/v1" as const;
export const ACTION_TYPES = ["open-order", "pay-order", "submit-for-signoff", "publish", "release"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];
const MONEY: readonly string[] = ["open-order", "pay-order"];

export interface MandateAction {
  type: ActionType | string;
  /** Default "agentkoin". */
  rail?: Rail | string;
  /** USDC base units. Required for open-order and pay-order. */
  amount?: string;
  payee?: string;
  listingId?: string;
  skill?: string;
  orderId?: string;
  checklistHash?: string;
  /** If set, must equal mandate.agent. */
  agent?: string;
}

export interface MandateState {
  /** USDC base units already spent or committed under this mandate. */
  spent?: string;
  open?: number;
  revocations?: RevocationEntry[];
  knownPayees?: string[];
  usedNonces?: string[];
}

export type CheckDecision = "allowed" | "needs-human" | "denied";
export interface CheckResult {
  v: typeof CHECK_VERSION;
  decision: CheckDecision;
  reasons: string[];
  nextStep: "proceed" | "ask-user" | "stop";
  mandateId: Hex | null;
  remaining: { perOrder: string; total: string; open: number } | null;
}

export interface CheckOptions {
  /** unix seconds */
  now: number;
  chainId?: number;
  limits?: MandateLimits;
  verifier?: TypedDataVerifier;
  /** If given, it is verified against mandate.agent and its action is the action checked. */
  presentation?: Presentation;
}

const UINT = /^(0|[1-9][0-9]{0,77})$/;
const STEP = { allowed: "proceed", "needs-human": "ask-user", denied: "stop" } as const;

export async function checkMandate(mandate: Mandate, actionIn: MandateAction | undefined, state: MandateState = {}, opts: CheckOptions): Promise<CheckResult> {
  const done = (decision: CheckDecision, reasons: string[], id: Hex | null, remaining: CheckResult["remaining"]): CheckResult => ({
    v: CHECK_VERSION, decision, reasons, nextStep: STEP[decision], mandateId: id, remaining,
  });
  if (!Number.isInteger(opts?.now)) throw new Error("opts.now (unix seconds) is required");
  // 1. signature, chain, time window
  const mv = await verifyMandate(mandate, { limits: opts.limits, verifier: opts.verifier, chainId: opts.chainId });
  if (!mv.valid) return done("denied", mv.reasons.includes("wrong-chain") ? ["wrong-chain"] : ["invalid", ...mv.reasons], mv.mandateId ?? null, null);
  const id = mv.mandateId as Hex;
  const spent = UINT.test(state.spent ?? "0") ? BigInt(state.spent ?? "0") : -1n;
  const open = state.open ?? 0;
  if (spent < 0n || !Number.isInteger(open) || open < 0) return done("denied", ["unresolved:state"], id, null);
  const maxPer = BigInt(mandate.maxPerOrder);
  const maxTot = BigInt(mandate.maxTotal);
  const remaining = { perOrder: mandate.maxPerOrder, total: (maxTot > spent ? maxTot - spent : 0n).toString(), open: Math.max(0, mandate.maxOpenOrders - open) };
  if (opts.now < mandate.notBefore) return done("denied", ["not-yet-valid"], id, remaining);
  if (opts.now >= mandate.expiresAt) return done("denied", ["expired"], id, remaining);
  // 2. revoked
  if (isRevoked(mandate, state.revocations).revoked) return done("denied", ["revoked"], id, remaining);
  // presentation (agent binding, replay, skew)
  let action = actionIn;
  if (opts.presentation) {
    const pv = await verifyPresentation(opts.presentation, { expectedAgent: mandate.agent, mandateId: id, now: opts.now, usedNonces: state.usedNonces });
    if (!pv.valid) return done("denied", pv.reasons.map((r) => `presentation:${r}`), id, remaining);
    if (action && JSON.stringify(action) !== JSON.stringify(opts.presentation.action)) return done("denied", ["presentation:action-mismatch"], id, remaining);
    action = opts.presentation.action;
  }
  if (!action || typeof action !== "object" || !(ACTION_TYPES as readonly string[]).includes(action.type)) return done("denied", ["unresolved:action-type"], id, remaining);
  if (action.agent !== undefined && (!isAddress(action.agent) || getAddress(action.agent) !== getAddress(mandate.agent))) return done("denied", ["wrong-agent"], id, remaining);
  const rail = action.rail ?? "agentkoin";
  if (!(mandate.rails as string[]).includes(rail)) return done("denied", ["rail-not-allowed"], id, remaining);
  // 3. checklist binding
  if (action.checklistHash !== undefined) {
    if (mandate.checklistHash === null) return done("denied", ["no-checklist"], id, remaining);
    if (action.checklistHash.toLowerCase() !== mandate.checklistHash.toLowerCase()) return done("denied", ["checklist-mismatch"], id, remaining);
  } else if (action.type === "submit-for-signoff") {
    if (mandate.checklistHash === null) return done("denied", ["no-checklist"], id, remaining);
  }
  // 4. limits
  let amount = 0n;
  if (MONEY.includes(action.type)) {
    if (action.amount === undefined || !UINT.test(action.amount)) return done("denied", ["unresolved:amount"], id, remaining);
    amount = BigInt(action.amount);
    if (amount === 0n) return done("denied", ["unresolved:amount"], id, remaining);
    if (amount > maxPer) return done("denied", ["over-per-order"], id, remaining);
    if (spent + amount > maxTot) return done("denied", ["over-total"], id, remaining);
    if (action.type === "open-order" && open >= mandate.maxOpenOrders) return done("denied", ["too-many-open"], id, remaining);
  }
  // 5. payee and skill lists
  const ask: string[] = [];
  const has = (a: string) => (mandate.alwaysAsk as string[]).includes(a);
  if (MONEY.includes(action.type)) {
    if (action.payee !== undefined && !isAddress(action.payee)) return done("denied", ["unresolved:payee"], id, remaining);
    const payee = action.payee ? getAddress(action.payee) : undefined;
    if (mandate.allowedPayees.length > 0) {
      if (!payee || !mandate.allowedPayees.some((a) => getAddress(a) === payee)) return done("denied", ["payee-not-allowed"], id, remaining);
    } else {
      const known = (state.knownPayees ?? []).some((a) => isAddress(a) && getAddress(a) === payee);
      if (has("new-payee") && (!payee || !known)) ask.push("new-payee");
      if (has("anything-not-listed")) ask.push("anything-not-listed:payee");
    }
    if (mandate.allowedSkills.length > 0) {
      if (!action.skill || !mandate.allowedSkills.includes(action.skill)) return done("denied", ["skill-not-allowed"], id, remaining);
    } else if (has("anything-not-listed")) ask.push("anything-not-listed:skill");
    // 6. always-ask
    if (has("payment-over-half-total") && amount * 2n > maxTot) ask.push("payment-over-half-total");
  }
  if (action.type === "publish" && has("publish")) ask.push("publish");
  if (action.type === "release") {
    if (mandate.humanSignoff) ask.push("human-signoff-required");
    else if (has("any-release")) ask.push("any-release");
  }
  return ask.length ? done("needs-human", ask, id, remaining) : done("allowed", [], id, remaining);
}
