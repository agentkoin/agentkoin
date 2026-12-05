// agentkoin-done-permissions/v1 (M2b): a set of permission rules a principal loads in one signature. "allow" rules let
// check_mandate answer "allowed" with no human step when they cover a request; "block" rules are the only rule-based
// "denied". Anything no slip and no rule covers is "needs-human". A new signed set replaces the previous one (edit =
// sign again); a single rule can be switched off without a signature because that only narrows what is allowed.
import { getAddress, isAddress, type Hex } from "viem";
import { sha256Jcs } from "./canonical.ts";
import { signTyped, typedDigest, verifyTyped, type Signer, type TypedDataVerifier, type TypedSignature } from "./eip712.ts";
import { SUPPORTED_CHAIN_IDS } from "./eip712.ts";
import { DEFAULT_LIMITS } from "./mandate.ts";

export const PERMISSIONS_VERSION = "agentkoin-done-permissions/v1" as const;
export const RULE_ACTIONS = ["open-order", "pay-order", "publish"] as const;
export const RULE_LIMITS = Object.freeze({ maxRules: 100, maxListItems: 50, maxLabelChars: 120, maxPerOrderCap: DEFAULT_LIMITS.maxPerOrderCap, maxTotalCap: DEFAULT_LIMITS.maxTotalCap, maxValiditySeconds: 90 * 86400 });

export interface PermissionRule {
  /** Stable id, shown in logs ("rule id"). Budget (maxTotal) is counted per id. */
  id: string;
  effect: "allow" | "block";
  /** Agent address, or "*" for any agent that holds a slip from this principal. */
  agent: string;
  /** Default ["open-order", "pay-order"]. */
  actions?: string[];
  /** allow: required for money actions (USDC base units). */
  maxPerOrder?: string;
  /** allow: optional total budget for this rule id. */
  maxTotal?: string;
  /** block: matches requests at or above this amount. */
  minAmount?: string;
  /** Allowed (or blocked) sellers / payees. Empty or missing = any. */
  sellers?: string[];
  /** Allowed (or blocked) categories (Exchange skill ids). Empty or missing = any. */
  categories?: string[];
  notBefore?: number;
  expiresAt?: number;
  /** Optional daily window in UTC hours [from, to), e.g. [9, 17]. */
  hoursUtc?: [number, number];
  label?: string;
}

export interface PermissionSetBody {
  v: typeof PERMISSIONS_VERSION;
  chainId: number;
  principal: string;
  rules: PermissionRule[];
  issuedAt: number;
  nonce: string;
}
export interface PermissionSet extends PermissionSetBody { signature: TypedSignature }

const UINT = /^(0|[1-9][0-9]{0,30})$/;
const RULE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const rulesHash = (rules: PermissionRule[]): Hex => sha256Jcs(rules);
export function permissionSetMessage(b: PermissionSetBody): Record<string, unknown> {
  return { principal: getAddress(b.principal), rulesHash: rulesHash(b.rules), ruleCount: b.rules.length, issuedAt: b.issuedAt, nonce: b.nonce };
}
export const permissionSetId = (b: PermissionSetBody | PermissionSet): Hex => typedDigest("DonePermissionSet", b.chainId, permissionSetMessage(b));
export function permissionSetBody(s: PermissionSet | PermissionSetBody): PermissionSetBody {
  return { v: s.v, chainId: s.chainId, principal: s.principal, rules: s.rules, issuedAt: s.issuedAt, nonce: s.nonce };
}

export function validateRule(r: any, i = 0): string[] {
  const e: string[] = [];
  const at = (m: string) => e.push(`rules[${i}]:${m}`);
  if (!r || typeof r !== "object" || Array.isArray(r)) return [`rules[${i}]:not-an-object`];
  const known = new Set(["id", "effect", "agent", "actions", "maxPerOrder", "maxTotal", "minAmount", "sellers", "categories", "notBefore", "expiresAt", "hoursUtc", "label"]);
  for (const k of Object.keys(r)) if (!known.has(k)) at(`unknown-field:${k}`);
  if (typeof r.id !== "string" || !RULE_ID.test(r.id)) at("id");
  if (r.effect !== "allow" && r.effect !== "block") at("effect");
  if (r.agent !== "*" && !(typeof r.agent === "string" && isAddress(r.agent))) at("agent");
  if (r.actions !== undefined && (!Array.isArray(r.actions) || r.actions.length === 0 || r.actions.some((a: any) => !(RULE_ACTIONS as readonly string[]).includes(a)))) at("actions");
  for (const k of ["maxPerOrder", "maxTotal", "minAmount"]) if (r[k] !== undefined && !(typeof r[k] === "string" && UINT.test(r[k]))) at(k);
  const acts: string[] = r.actions ?? ["open-order", "pay-order"];
  const money = acts.some((a) => a !== "publish");
  if (r.effect === "allow") {
    if (r.minAmount !== undefined) at("minAmount:block-only");
    if (money && r.maxPerOrder === undefined) at("maxPerOrder:required");
    if (typeof r.maxPerOrder === "string" && UINT.test(r.maxPerOrder)) {
      const per = BigInt(r.maxPerOrder);
      if (per === 0n) at("maxPerOrder:zero");
      if (per > RULE_LIMITS.maxPerOrderCap) at("maxPerOrder:over-cap");
      if (typeof r.maxTotal === "string" && UINT.test(r.maxTotal) && BigInt(r.maxTotal) < per) at("maxTotal:below-maxPerOrder");
    }
    if (typeof r.maxTotal === "string" && UINT.test(r.maxTotal) && BigInt(r.maxTotal) > RULE_LIMITS.maxTotalCap) at("maxTotal:over-cap");
  } else if (r.maxPerOrder !== undefined || r.maxTotal !== undefined) at("limits:allow-only");
  for (const k of ["sellers", "categories"]) {
    if (r[k] === undefined) continue;
    if (!Array.isArray(r[k]) || r[k].length > RULE_LIMITS.maxListItems) at(k);
    else if (k === "sellers" && r[k].some((a: any) => typeof a !== "string" || !isAddress(a))) at("sellers:address");
    else if (k === "categories" && r[k].some((a: any) => typeof a !== "string" || a.length < 1 || a.length > 200)) at("categories:item");
  }
  for (const k of ["notBefore", "expiresAt"]) if (r[k] !== undefined && !(Number.isInteger(r[k]) && r[k] >= 0)) at(k);
  if (Number.isInteger(r.notBefore) && Number.isInteger(r.expiresAt) && r.expiresAt <= r.notBefore) at("expiresAt:not-after-notBefore");
  if (r.effect === "allow" && !Number.isInteger(r.expiresAt)) at("expiresAt:required-for-allow");
  if (r.hoursUtc !== undefined && !(Array.isArray(r.hoursUtc) && r.hoursUtc.length === 2 && r.hoursUtc.every((h: any) => Number.isInteger(h) && h >= 0 && h <= 24) && r.hoursUtc[0] !== r.hoursUtc[1])) at("hoursUtc");
  if (r.label !== undefined && !(typeof r.label === "string" && r.label.length <= RULE_LIMITS.maxLabelChars)) at("label");
  return e;
}

export function validatePermissionSetBody(b: any): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!b || typeof b !== "object") return { valid: false, errors: ["not-an-object"] };
  const known = new Set(["v", "chainId", "principal", "rules", "issuedAt", "nonce", "signature"]);
  for (const k of Object.keys(b)) if (!known.has(k)) errors.push(`unknown-field:${k}`);
  if (b.v !== PERMISSIONS_VERSION) errors.push("v");
  if (!(SUPPORTED_CHAIN_IDS as readonly number[]).includes(b.chainId)) errors.push("chainId:unsupported");
  if (typeof b.principal !== "string" || !isAddress(b.principal)) errors.push("principal");
  if (!Number.isInteger(b.issuedAt) || b.issuedAt <= 0) errors.push("issuedAt");
  if (typeof b.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(b.nonce)) errors.push("nonce");
  if (!Array.isArray(b.rules) || b.rules.length > RULE_LIMITS.maxRules) errors.push("rules");
  else {
    b.rules.forEach((r: any, i: number) => errors.push(...validateRule(r, i)));
    const ids = b.rules.map((r: any) => r?.id);
    if (new Set(ids).size !== ids.length) errors.push("rules:duplicate-id");
    for (const r of b.rules) if (Number.isInteger(r?.notBefore ?? b.issuedAt) && Number.isInteger(r?.expiresAt) && r.expiresAt - (r.notBefore ?? b.issuedAt) > RULE_LIMITS.maxValiditySeconds) errors.push(`rules:${r.id}:validity-over-cap`);
  }
  return { valid: errors.length === 0, errors };
}

export async function signPermissionSet(body: PermissionSetBody, signer: Signer): Promise<PermissionSet> {
  const val = validatePermissionSetBody(body);
  if (!val.valid) throw new Error(`permission set invalid: ${val.errors.join("; ")}`);
  const signature = await signTyped("DonePermissionSet", body.chainId, permissionSetMessage(body), signer);
  if (getAddress(signature.signer) !== getAddress(body.principal)) throw new Error("signing key is not the principal");
  return { ...permissionSetBody(body), signature };
}

export async function verifyPermissionSet(s: PermissionSet, opts: { verifier?: TypedDataVerifier; chainId?: number } = {}): Promise<{ valid: boolean; setId?: Hex; reasons: string[] }> {
  const val = validatePermissionSetBody(s);
  if (!val.valid) return { valid: false, reasons: val.errors.map((e) => `invalid:${e}`) };
  const b = permissionSetBody(s);
  const reasons: string[] = [];
  if (opts.chainId !== undefined && opts.chainId !== b.chainId) reasons.push("wrong-chain");
  const sig = await verifyTyped("DonePermissionSet", b.chainId, permissionSetMessage(b), s.signature, b.principal, { verifier: opts.verifier });
  if (!sig.ok) reasons.push(sig.reason ?? "signature-invalid");
  return { valid: reasons.length === 0, setId: permissionSetId(b), reasons };
}

export interface RuleRequest {
  agent: string;
  /** true when a verified slip from this principal names this agent; "*" rules apply only then. */
  agentHasSlip: boolean;
  action: { type: string; amount?: string; payee?: string; skill?: string };
  now: number;
  /** USDC base units already auto-approved under each rule id. */
  ruleSpent?: Record<string, string>;
  /** Rule ids the principal switched off. */
  disabled?: string[];
}
export interface RuleMatch { blocked: PermissionRule | null; allowed: PermissionRule | null; notCovered: string[] }

function inWindow(r: PermissionRule, now: number): boolean {
  if (r.notBefore !== undefined && now < r.notBefore) return false;
  if (r.expiresAt !== undefined && now >= r.expiresAt) return false;
  if (r.hoursUtc) {
    const h = new Date(now * 1000).getUTCHours();
    const [a, b] = r.hoursUtc;
    if (a < b ? !(h >= a && h < b) : !(h >= a || h < b)) return false;
  }
  return true;
}
const sameAddr = (a: string, b?: string) => !!b && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);

/** Block rules first (any match = blocked), then the first allow rule that fully covers the request. */
export function matchRules(rules: PermissionRule[], q: RuleRequest): RuleMatch {
  const off = new Set(q.disabled ?? []);
  const live = rules.filter((r) => !off.has(r.id) && inWindow(r, q.now) && (r.agent === "*" ? q.agentHasSlip : sameAddr(r.agent, q.agent)) && (r.actions ?? ["open-order", "pay-order"]).includes(q.action.type));
  const amount = q.action.amount !== undefined && UINT.test(q.action.amount) ? BigInt(q.action.amount) : null;
  for (const r of live.filter((x) => x.effect === "block")) {
    if (r.sellers?.length && !r.sellers.some((s) => sameAddr(s, q.action.payee))) continue;
    if (r.categories?.length && !(q.action.skill && r.categories.includes(q.action.skill))) continue;
    if (r.minAmount !== undefined && !(amount !== null && amount >= BigInt(r.minAmount))) continue;
    return { blocked: r, allowed: null, notCovered: [] };
  }
  const notCovered: string[] = [];
  for (const r of live.filter((x) => x.effect === "allow")) {
    if (q.action.type !== "publish") {
      if (amount === null || amount === 0n) {
        notCovered.push(`${r.id}:amount-unknown`);
        continue;
      }
      if (amount > BigInt(r.maxPerOrder ?? "0")) {
        notCovered.push(`${r.id}:over-per-order`);
        continue;
      }
      if (r.maxTotal !== undefined && BigInt(q.ruleSpent?.[r.id] ?? "0") + amount > BigInt(r.maxTotal)) {
        notCovered.push(`${r.id}:over-total`);
        continue;
      }
    }
    if (r.sellers?.length && !r.sellers.some((s) => sameAddr(s, q.action.payee))) {
      notCovered.push(`${r.id}:seller-not-listed`);
      continue;
    }
    if (r.categories?.length && !(q.action.skill && r.categories.includes(q.action.skill))) {
      notCovered.push(`${r.id}:category-not-listed`);
      continue;
    }
    return { blocked: null, allowed: r, notCovered: [] };
  }
  return { blocked: null, allowed: null, notCovered };
}
