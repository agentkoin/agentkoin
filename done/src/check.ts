// check_mandate: pure decision for one action under one mandate (M2b semantics).
//   denied      only for: a bad or invalid signature (slip or presentation), a wrong chain, a wrong agent/principal, a
//               revoked or expired slip, or an explicit block rule.
//   allowed     when the slip itself covers the request, or a loaded allow rule (agentkoin-done-permissions/v1) does.
//   needs-human for everything else (over a limit, unknown seller or category, always-ask items, unresolved inputs):
//               the caller asks the person (approve_action / request_signoff / the review link). Never a silent deny.
// State (spend so far, open orders, revocations, known payees, used presentation nonces, rule spend) is supplied by the caller.
import { getAddress, isAddress, type Hex } from "viem";
import { verifyMandate, type Mandate, type MandateLimits, type Rail } from "./mandate.ts";
import { isRevoked, type RevocationEntry } from "./revocation.ts";
import { verifyPresentation, type Presentation } from "./presentation.ts";
import type { TypedDataVerifier } from "./eip712.ts";
import { matchRules, type PermissionRule } from "./rules.ts";

export const CHECK_VERSION = "agentkoin-done-check/v1" as const;
export const ACTION_TYPES = ["open-order", "pay-order", "submit-for-signoff", "publish", "release", "tool-call"] as const;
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
  /** AD-078 tool-call: tool name (e.g. "Bash", "mcp__github__create_issue"). */
  tool?: string;
  /** AD-078 tool-call: the agent host (e.g. "claude-code", "openai-agents"). */
  host?: string;
  /** AD-078 tool-call: what rule argument patterns are matched against (Bash: the command; file tools: the path; fetch: the URL). */
  subject?: string;
  /** AD-078 tool-call: keccak256 of the RFC 8785 JSON of the full tool input. */
  argsHash?: string;
  /** AD-078 tool-call: a short line shown to the person. */
  summary?: string;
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
  /** M2b: what made it "allowed": the slip itself or a loaded rule; null otherwise. */
  coveredBy: "slip" | "rule" | null;
  /** M2b: the allow rule that covered it, or the block rule that denied it. */
  ruleId: string | null;
}

export interface CheckOptions {
  /** unix seconds */
  now: number;
  chainId?: number;
  limits?: MandateLimits;
  verifier?: TypedDataVerifier;
  /** If given, it is verified against mandate.agent and its action is the action checked. */
  presentation?: Presentation;
  /** M2b: the principal's loaded rules (already verified), the rule ids switched off, and spend per rule id. */
  rules?: PermissionRule[];
  disabledRules?: string[];
  ruleSpent?: Record<string, string>;
}

const UINT = /^(0|[1-9][0-9]{0,77})$/;
const STEP = { allowed: "proceed", "needs-human": "ask-user", denied: "stop" } as const;

/** Reasons a loaded allow rule may cover (limits, lists and always-ask items); anything else still needs the person. */
const RULE_COVERABLE = /^(over-per-order|over-total|too-many-open|payee-not-allowed|skill-not-allowed|new-payee|payment-over-half-total|publish|tool-call|anything-not-listed:.*)$/;

export async function checkMandate(mandate: Mandate, actionIn: MandateAction | undefined, state: MandateState = {}, opts: CheckOptions): Promise<CheckResult> {
  const done = (decision: CheckDecision, reasons: string[], id: Hex | null, remaining: CheckResult["remaining"], extra: { coveredBy?: "slip" | "rule" | null; ruleId?: string | null } = {}): CheckResult => ({
    v: CHECK_VERSION, decision, reasons, nextStep: STEP[decision], mandateId: id, remaining, coveredBy: extra.coveredBy ?? null, ruleId: extra.ruleId ?? null,
  });
  if (!Number.isInteger(opts?.now)) throw new Error("opts.now (unix seconds) is required");
  // 1. signature and chain (denied)
  const mv = await verifyMandate(mandate, { limits: opts.limits, verifier: opts.verifier, chainId: opts.chainId });
  if (!mv.valid) return done("denied", mv.reasons.includes("wrong-chain") ? ["wrong-chain"] : ["invalid", ...mv.reasons], mv.mandateId ?? null, null);
  const id = mv.mandateId as Hex;
  const spentOk = UINT.test(state.spent ?? "0");
  const spent = spentOk ? BigInt(state.spent ?? "0") : 0n;
  const open = Number.isInteger(state.open ?? 0) && (state.open ?? 0) >= 0 ? (state.open ?? 0) : 0;
  const maxPer = BigInt(mandate.maxPerOrder);
  const maxTot = BigInt(mandate.maxTotal);
  const remaining = { perOrder: mandate.maxPerOrder, total: (maxTot > spent ? maxTot - spent : 0n).toString(), open: Math.max(0, mandate.maxOpenOrders - open) };
  // 2. expired / revoked (denied)
  if (opts.now >= mandate.expiresAt) return done("denied", ["expired"], id, remaining);
  if (isRevoked(mandate, state.revocations).revoked) return done("denied", ["revoked"], id, remaining);
  // presentation: agent binding, replay, skew (a bad presentation is a bad signature: denied)
  let action = actionIn;
  if (opts.presentation) {
    const pv = await verifyPresentation(opts.presentation, { expectedAgent: mandate.agent, mandateId: id, now: opts.now, usedNonces: state.usedNonces });
    if (!pv.valid) return done("denied", pv.reasons.map((r) => `presentation:${r}`), id, remaining);
    if (action && JSON.stringify(action) !== JSON.stringify(opts.presentation.action)) return done("denied", ["presentation:action-mismatch"], id, remaining);
    action = opts.presentation.action;
  }
  if (action && typeof action === "object" && action.agent !== undefined && (!isAddress(action.agent) || getAddress(action.agent) !== getAddress(mandate.agent))) return done("denied", ["wrong-agent"], id, remaining);
  // everything below is "needs-human" unless the slip or a loaded rule covers it
  const human: string[] = [];
  if (!spentOk || !(Number.isInteger(state.open ?? 0) && (state.open ?? 0) >= 0)) human.push("unresolved:state");
  if (opts.now < mandate.notBefore) human.push("not-yet-valid");
  if (!action || typeof action !== "object" || !(ACTION_TYPES as readonly string[]).includes(action.type)) return done("needs-human", [...human, "unresolved:action-type"], id, remaining);
  // 3. explicit block rules (denied)
  const ruleQuery = { agent: mandate.agent, agentHasSlip: true, action: { type: action.type, amount: action.amount, payee: action.payee, skill: action.skill, tool: action.tool, host: action.host, subject: action.subject }, now: opts.now, ruleSpent: opts.ruleSpent, disabled: opts.disabledRules };
  const rm = opts.rules?.length ? matchRules(opts.rules, ruleQuery) : null;
  if (rm?.blocked) return done("denied", [`blocked-by-rule:${rm.blocked.id}`], id, remaining, { ruleId: rm.blocked.id });
  // AD-079: an "ask" rule that names this request always sends it to the person (block wins over ask; full authorization skips ask)
  if (rm?.asked) return done("needs-human", [...human, `asked-by-rule:${rm.asked.id}`], id, remaining, { ruleId: rm.asked.id });
  const rail = action.rail ?? "agentkoin";
  if (!(mandate.rails as string[]).includes(rail)) human.push("rail-not-allowed");
  // 4. checklist binding
  if (action.checklistHash !== undefined) {
    if (mandate.checklistHash === null) human.push("no-checklist");
    else if (action.checklistHash.toLowerCase() !== mandate.checklistHash.toLowerCase()) human.push("checklist-mismatch");
  } else if (action.type === "submit-for-signoff" && mandate.checklistHash === null) human.push("no-checklist");
  // 5. limits
  let amount = 0n;
  const has = (a: string) => (mandate.alwaysAsk as string[]).includes(a);
  if (MONEY.includes(action.type)) {
    if (action.amount === undefined || !UINT.test(action.amount) || BigInt(action.amount) === 0n) human.push("unresolved:amount");
    else {
      amount = BigInt(action.amount);
      if (amount > maxPer) human.push("over-per-order");
      if (spent + amount > maxTot) human.push("over-total");
    }
    if (action.type === "open-order" && open >= mandate.maxOpenOrders) human.push("too-many-open");
    // 6. payee and skill lists
    let payee: string | undefined;
    if (action.payee !== undefined && !isAddress(action.payee)) human.push("unresolved:payee");
    else payee = action.payee ? getAddress(action.payee) : undefined;
    if (mandate.allowedPayees.length > 0) {
      if (!payee || !mandate.allowedPayees.some((a) => getAddress(a) === payee)) human.push("payee-not-allowed");
    } else {
      const known = (state.knownPayees ?? []).some((a) => isAddress(a) && getAddress(a) === payee);
      if (has("new-payee") && (!payee || !known)) human.push("new-payee");
      if (has("anything-not-listed")) human.push("anything-not-listed:payee");
    }
    if (mandate.allowedSkills.length > 0) {
      if (!action.skill || !mandate.allowedSkills.includes(action.skill)) human.push("skill-not-allowed");
    } else if (has("anything-not-listed")) human.push("anything-not-listed:skill");
    // 7. always-ask
    if (has("payment-over-half-total") && amount * 2n > maxTot) human.push("payment-over-half-total");
  }
  if (action.type === "publish" && has("publish")) human.push("publish");
  // AD-078: a slip never covers a tool call by itself; only a loaded tool-call rule does
  if (action.type === "tool-call") human.push("tool-call");
  if (action.type === "release") {
    if (mandate.humanSignoff) human.push("human-signoff-required");
    else if (has("any-release")) human.push("any-release");
  }
  if (!human.length) return done("allowed", [], id, remaining, { coveredBy: "slip" });
  // 8. a loaded allow rule covers what the slip does not (only limit, list and always-ask reasons)
  if (rm?.allowed && human.every((r) => RULE_COVERABLE.test(r))) return done("allowed", [], id, remaining, { coveredBy: "rule", ruleId: rm.allowed.id });
  return done("needs-human", rm?.notCovered.length ? [...human, ...rm.notCovered.map((x) => `rule-not-covering:${x}`)] : human, id, remaining);
}
