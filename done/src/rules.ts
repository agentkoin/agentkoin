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
/** AD-079: v2 adds effect "ask", full authorization rules (mode "full"), periodic budgets (period) and local time windows (tz, days, hours). v1 sets still verify. */
export const PERMISSIONS_VERSION_V2 = "agentkoin-done-permissions/v2" as const;
export const PERMISSIONS_VERSIONS = [PERMISSIONS_VERSION, PERMISSIONS_VERSION_V2] as const;
export const RULE_PERIODS = ["day", "week", "month", "total"] as const;
/** AD-079: full authorization limits: ceiling at most the beta total cap (25 USDC), at most 7 days. */
export const FULL_AUTH_LIMITS = Object.freeze({ maxCeiling: 25_000_000n, maxSeconds: 7 * 86400 });
export const RULE_ACTIONS = ["open-order", "pay-order", "publish", "tool-call"] as const;
/** AD-078: tool-call rules. tools: "Name" or "Name(argGlob)" (Claude Code permission syntax); * and ? are globs; a trailing ":*" inside the parentheses means "this prefix, then a space and anything, or nothing". */
export const TOOL_RULE_LIMITS = Object.freeze({ maxPatterns: 50, maxPatternChars: 300, maxHosts: 10 });
export const RULE_LIMITS = Object.freeze({ maxRules: 100, maxListItems: 50, maxLabelChars: 120, maxPerOrderCap: DEFAULT_LIMITS.maxPerOrderCap, maxTotalCap: DEFAULT_LIMITS.maxTotalCap, maxValiditySeconds: 90 * 86400 });

export interface PermissionRule {
  /** Stable id, shown in logs ("rule id"). Budget (maxTotal) is counted per id. */
  id: string;
  effect: "allow" | "ask" | "block";
  /** AD-079: "full" = full authorization for one agent: covers every action type up to maxTotal until expiresAt (at most 7 days). Block rules still win; ask rules are skipped. */
  mode?: "full";
  /** AD-079: budget period for maxTotal (default "total" = lifetime of the rule id). day/week/month reset at the local boundary in tz (UTC when tz is missing). */
  period?: "day" | "week" | "month" | "total";
  /** AD-079: IANA time zone for days/hours and period boundaries, e.g. "America/New_York". */
  tz?: string;
  /** AD-079: local weekdays the rule applies on, 0 = Sunday ... 6 = Saturday. */
  days?: number[];
  /** AD-079: local daily window [from, to) in whole hours, e.g. [9, 19]. */
  hours?: [number, number];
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
  /** AD-078 tool-call rules only: tool patterns, e.g. ["Bash(git status*)", "mcp__github__*"]. Required for tool-call rules. */
  tools?: string[];
  /** AD-078 tool-call rules only: agent hosts the rule applies to (e.g. "claude-code", "openai-agents"). Empty or missing = any. */
  hosts?: string[];
  /** Optional daily window in UTC hours [from, to), e.g. [9, 17]. */
  hoursUtc?: [number, number];
  label?: string;
}

export interface PermissionSetBody {
  v: (typeof PERMISSIONS_VERSIONS)[number];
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

let TZS: Set<string> | null = null;
export function validTimeZone(tz: unknown): boolean {
  if (typeof tz !== "string" || tz.length > 64) return false;
  if (!TZS) {
    try {
      TZS = new Set([...(Intl as any).supportedValuesOf("timeZone"), "UTC", "Etc/UTC"]);
    } catch {
      TZS = new Set(["UTC", "Etc/UTC"]);
    }
  }
  return TZS.has(tz);
}
const V2_FIELDS = ["mode", "period", "tz", "days", "hours"];
export function validateRule(r: any, i = 0, version: string = PERMISSIONS_VERSION_V2): string[] {
  const e: string[] = [];
  const at = (m: string) => e.push(`rules[${i}]:${m}`);
  if (!r || typeof r !== "object" || Array.isArray(r)) return [`rules[${i}]:not-an-object`];
  const known = new Set(["id", "effect", "agent", "actions", "maxPerOrder", "maxTotal", "minAmount", "sellers", "categories", "notBefore", "expiresAt", "hoursUtc", "label", "tools", "hosts", ...V2_FIELDS]);
  for (const k of Object.keys(r)) if (!known.has(k)) at(`unknown-field:${k}`);
  const v1 = version === PERMISSIONS_VERSION;
  if (v1) for (const k of V2_FIELDS) if (r[k] !== undefined) at(`${k}:needs-v2`);
  if (typeof r.id !== "string" || !RULE_ID.test(r.id)) at("id");
  if (!(r.effect === "allow" || r.effect === "block" || (r.effect === "ask" && !v1))) at("effect");
  // AD-079 local time window and period
  if (r.tz !== undefined && !validTimeZone(r.tz)) at("tz");
  if ((r.days !== undefined || r.hours !== undefined) && r.tz === undefined) at("tz:required-for-days-hours");
  if (r.days !== undefined && !(Array.isArray(r.days) && r.days.length >= 1 && r.days.length <= 7 && r.days.every((d: any) => Number.isInteger(d) && d >= 0 && d <= 6) && new Set(r.days).size === r.days.length)) at("days");
  if (r.hours !== undefined && !(Array.isArray(r.hours) && r.hours.length === 2 && r.hours.every((h: any) => Number.isInteger(h) && h >= 0 && h <= 24) && r.hours[0] !== r.hours[1])) at("hours");
  if (r.period !== undefined) {
    if (!(RULE_PERIODS as readonly string[]).includes(r.period)) at("period");
    else if (r.maxTotal === undefined) at("period:needs-maxTotal");
  }
  if (r.mode !== undefined) {
    if (r.mode !== "full") at("mode");
    else return e.concat(validateFullRule(r, i));
  }
  if (r.agent !== "*" && !(typeof r.agent === "string" && isAddress(r.agent))) at("agent");
  if (r.actions !== undefined && (!Array.isArray(r.actions) || r.actions.length === 0 || r.actions.some((a: any) => !(RULE_ACTIONS as readonly string[]).includes(a)))) at("actions");
  for (const k of ["maxPerOrder", "maxTotal", "minAmount"]) if (r[k] !== undefined && !(typeof r[k] === "string" && UINT.test(r[k]))) at(k);
  const acts: string[] = r.actions ?? ["open-order", "pay-order"];
  const toolRule = Array.isArray(r.actions) && r.actions.includes("tool-call");
  if (r.effect === "ask" && (r.maxPerOrder !== undefined || r.maxTotal !== undefined || r.period !== undefined)) at("limits:allow-only");
  if (toolRule) {
    // tool-call rules stand alone: no money fields, at least one tool pattern
    if (r.actions.length !== 1) at("actions:tool-call-alone");
    for (const k of ["maxPerOrder", "maxTotal", "minAmount", "sellers", "categories"]) if (r[k] !== undefined) at(`${k}:not-for-tool-call`);
    if (!Array.isArray(r.tools) || r.tools.length === 0 || r.tools.length > TOOL_RULE_LIMITS.maxPatterns) at("tools");
    else r.tools.forEach((t: any, j: number) => {
      if (typeof t !== "string" || t.length < 1 || t.length > TOOL_RULE_LIMITS.maxPatternChars || !parseToolPattern(t)) at(`tools[${j}]`);
    });
    if (r.hosts !== undefined && (!Array.isArray(r.hosts) || r.hosts.length > TOOL_RULE_LIMITS.maxHosts || r.hosts.some((h: any) => typeof h !== "string" || !TOOL_HOST.test(h)))) at("hosts");
  } else {
    if (r.tools !== undefined) at("tools:tool-call-only");
    if (r.hosts !== undefined) at("hosts:tool-call-only");
  }
  const money = acts.some((a) => a !== "publish" && a !== "tool-call");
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
  } else if (r.effect === "block" && (r.maxPerOrder !== undefined || r.maxTotal !== undefined)) at("limits:allow-only");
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

/** AD-079: a full authorization rule: one agent address, all action types (or a subset), a ceiling (maxTotal <= 25 USDC), expiresAt required (the set check limits it to 7 days). */
function validateFullRule(r: any, i: number): string[] {
  const e: string[] = [];
  const at = (m: string) => e.push(`rules[${i}]:${m}`);
  if (r.effect !== "allow") at("mode:full-is-allow");
  if (!(typeof r.agent === "string" && isAddress(r.agent))) at("mode:full-needs-agent-address");
  if (r.actions !== undefined && (!Array.isArray(r.actions) || r.actions.length === 0 || r.actions.some((a: any) => !(RULE_ACTIONS as readonly string[]).includes(a)))) at("actions");
  if (!(typeof r.maxTotal === "string" && UINT.test(r.maxTotal) && BigInt(r.maxTotal) > 0n)) at("maxTotal:required-for-full");
  else if (BigInt(r.maxTotal) > FULL_AUTH_LIMITS.maxCeiling) at("maxTotal:over-full-ceiling");
  if (r.maxPerOrder !== undefined) {
    if (!(typeof r.maxPerOrder === "string" && UINT.test(r.maxPerOrder)) || BigInt(r.maxPerOrder) === 0n) at("maxPerOrder");
    else if (BigInt(r.maxPerOrder) > RULE_LIMITS.maxPerOrderCap) at("maxPerOrder:over-cap");
  }
  if (r.period !== undefined && r.period !== "total") at("period:full-is-total");
  for (const k of ["minAmount", "sellers", "categories", "tools", "hosts"]) if (r[k] !== undefined) at(`${k}:not-for-full`);
  if (!Number.isInteger(r.expiresAt) || r.expiresAt < 0) at("expiresAt:required-for-full");
  if (r.notBefore !== undefined && !(Number.isInteger(r.notBefore) && r.notBefore >= 0)) at("notBefore");
  if (Number.isInteger(r.notBefore) && Number.isInteger(r.expiresAt) && r.expiresAt <= r.notBefore) at("expiresAt:not-after-notBefore");
  if (r.label !== undefined && !(typeof r.label === "string" && r.label.length <= RULE_LIMITS.maxLabelChars)) at("label");
  return e;
}

export function validatePermissionSetBody(b: any): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!b || typeof b !== "object") return { valid: false, errors: ["not-an-object"] };
  const known = new Set(["v", "chainId", "principal", "rules", "issuedAt", "nonce", "signature"]);
  for (const k of Object.keys(b)) if (!known.has(k)) errors.push(`unknown-field:${k}`);
  if (!(PERMISSIONS_VERSIONS as readonly string[]).includes(b.v)) errors.push("v");
  if (!(SUPPORTED_CHAIN_IDS as readonly number[]).includes(b.chainId)) errors.push("chainId:unsupported");
  if (typeof b.principal !== "string" || !isAddress(b.principal)) errors.push("principal");
  if (!Number.isInteger(b.issuedAt) || b.issuedAt <= 0) errors.push("issuedAt");
  if (typeof b.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(b.nonce)) errors.push("nonce");
  if (!Array.isArray(b.rules) || b.rules.length > RULE_LIMITS.maxRules) errors.push("rules");
  else {
    b.rules.forEach((r: any, i: number) => errors.push(...validateRule(r, i, b.v)));
    const ids = b.rules.map((r: any) => r?.id);
    if (new Set(ids).size !== ids.length) errors.push("rules:duplicate-id");
    for (const r of b.rules) if (Number.isInteger(r?.notBefore ?? b.issuedAt) && Number.isInteger(r?.expiresAt) && r.expiresAt - (r.notBefore ?? b.issuedAt) > RULE_LIMITS.maxValiditySeconds) errors.push(`rules:${r.id}:validity-over-cap`);
    for (const r of b.rules) if (r?.mode === "full" && Number.isInteger(r?.expiresAt) && r.expiresAt - Math.max(r.notBefore ?? 0, b.issuedAt) > FULL_AUTH_LIMITS.maxSeconds) errors.push(`rules:${r.id}:full-over-7-days`);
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

/** Tool names: letters, digits and _ . : / - (MCP tools look like mcp__server__tool). */
export const TOOL_NAME = /^[A-Za-z0-9_.:\/-]{1,200}$/;
export const TOOL_HOST = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** Shell control characters: an allow pattern with arguments never covers a subject that contains one (it could chain a second command). */
export const SUBJECT_CONTROL = /[;&|`<>\n\r]|\$\(/;

function globRe(glob: string): RegExp {
  let src = "";
  let g = glob;
  let prefix = false;
  if (g.endsWith(":*")) {
    prefix = true;
    g = g.slice(0, -2);
  }
  for (const ch of g) src += ch === "*" ? "[\\s\\S]*" : ch === "?" ? "[\\s\\S]" : ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(prefix ? `^${src}(?: [\\s\\S]*)?$` : `^${src}$`);
}
export interface ToolPattern { name: RegExp; arg: RegExp | null; raw: string }
/** "Bash", "mcp__github__*", "Bash(git status*)", "Bash(npm run test:*)". null when malformed. */
export function parseToolPattern(p: string): ToolPattern | null {
  const m = /^([A-Za-z0-9_.:\/*?-]{1,200})(?:\(([\s\S]{1,280})\))?$/.exec(p);
  if (!m) return null;
  return { name: globRe(m[1]), arg: m[2] === undefined ? null : globRe(m[2]), raw: p };
}
/** Segments of a shell-like subject, split on ; && || | newlines $( ` ( and ) (used so block rules also catch a chained command). */
export function subjectSegments(subject: string): string[] {
  return [subject, ...subject.split(/;|&&|\|\||\||\n|\r|\$\(|`|\(|\)/).map((x) => x.trim()).filter(Boolean)];
}
/** Does one tool pattern cover this call? allow=true applies the stricter rule for argument patterns. */
export function toolPatternMatches(p: ToolPattern, tool: string, subject: string | undefined, allow: boolean): boolean {
  if (!p.name.test(tool)) return false;
  if (!p.arg) return true;
  if (typeof subject !== "string") return false;
  if (allow) return !SUBJECT_CONTROL.test(subject) && p.arg.test(subject);
  return subjectSegments(subject).some((x) => p.arg!.test(x));
}

export interface RuleRequest {
  agent: string;
  /** true when a verified slip from this principal names this agent; "*" rules apply only then. */
  agentHasSlip: boolean;
  action: { type: string; amount?: string; payee?: string; skill?: string; tool?: string; host?: string; subject?: string };
  now: number;
  /** USDC base units already auto-approved under each rule id. */
  ruleSpent?: Record<string, string>;
  /** Rule ids the principal switched off. */
  disabled?: string[];
}
export interface RuleMatch { blocked: PermissionRule | null; allowed: PermissionRule | null; notCovered: string[]; asked?: PermissionRule | null; full?: boolean }

const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const dtfCache = new Map<string, Intl.DateTimeFormat>();
/** Local calendar parts of a unix time in an IANA zone: { y, m, d, wd (0 = Sunday), h }. */
export function localParts(now: number, tz = "UTC"): { y: number; m: number; d: number; wd: number; h: number } {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", hourCycle: "h23" });
    dtfCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(now * 1000)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), wd: WD[p.weekday] ?? 0, h: Number(p.hour) % 24 };
}
/** AD-079: the key of the budget period a time falls in ("total", "2026-12-05", or the Monday / first day of the month), in the rule's tz. */
export function periodKey(r: Pick<PermissionRule, "period" | "tz">, now: number): string {
  const per = r.period ?? "total";
  if (per === "total") return "total";
  const { y, m, d, wd } = localParts(now, r.tz ?? "UTC");
  const iso = (Y: number, M: number, D: number) => `${Y}-${String(M).padStart(2, "0")}-${String(D).padStart(2, "0")}`;
  if (per === "day") return iso(y, m, d);
  if (per === "month") return iso(y, m, 1);
  const t = Date.UTC(y, m - 1, d) - ((wd + 6) % 7) * 86400000; // back to Monday
  const x = new Date(t);
  return iso(x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate());
}
const inHours = ([a, b]: [number, number], h: number) => (a < b ? h >= a && h < b : h >= a || h < b);
function inWindow(r: PermissionRule, now: number): boolean {
  if (r.notBefore !== undefined && now < r.notBefore) return false;
  if (r.expiresAt !== undefined && now >= r.expiresAt) return false;
  if (r.hoursUtc && !inHours(r.hoursUtc, new Date(now * 1000).getUTCHours())) return false;
  if (r.tz && (r.days || r.hours)) {
    const lp = localParts(now, r.tz);
    if (r.days && !r.days.includes(lp.wd)) return false;
    if (r.hours && !inHours(r.hours, lp.h)) return false;
  }
  return true;
}
/** AD-079: spend key used for ruleSpent: rule id for lifetime budgets, "id@period" for day/week/month budgets. */
export function spendKey(r: PermissionRule, now: number): string {
  const k = periodKey(r, now);
  return k === "total" ? r.id : `${r.id}@${k}`;
}
const sameAddr = (a: string, b?: string) => !!b && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);

/** Block rules first (any match = blocked), then the first allow rule that fully covers the request. AD-078: a block rule
 * with agent "*" applies to every agent, with or without a slip (blocking only narrows); an allow rule with "*" still
 * needs a slip from this principal. */
const ALL_ACTIONS = RULE_ACTIONS as readonly string[];
const spentOf = (r: PermissionRule, q: RuleRequest) => BigInt(q.ruleSpent?.[spendKey(r, q.now)] ?? "0");
/** AD-079: does a live full-authorization rule cover this request? Returns the rule or a not-covered reason. */
function fullCovers(r: PermissionRule, q: RuleRequest, amount: bigint | null): true | string {
  if (q.action.type === "tool-call" || q.action.type === "publish") return true;
  if (amount === null || amount === 0n) return "amount-unknown";
  if (amount > BigInt(r.maxPerOrder ?? String(RULE_LIMITS.maxPerOrderCap))) return "over-per-order";
  if (spentOf(r, q) + amount > BigInt(r.maxTotal ?? "0")) return "full-over-ceiling";
  return true;
}

/** Order (AD-079): block (any match) -> full authorization (live, under its ceiling) -> ask (any match) -> first allow that covers. */
export function matchRules(rules: PermissionRule[], q: RuleRequest): RuleMatch {
  const off = new Set(q.disabled ?? []);
  const live = rules.filter((r) => !off.has(r.id) && inWindow(r, q.now) && (r.agent === "*" ? q.agentHasSlip || r.effect === "block" || r.effect === "ask" : sameAddr(r.agent, q.agent)) && (r.mode === "full" ? (r.actions ?? ALL_ACTIONS) : (r.actions ?? ["open-order", "pay-order"])).includes(q.action.type));
  const amount = q.action.amount !== undefined && UINT.test(q.action.amount) ? BigInt(q.action.amount) : null;
  if (q.action.type === "tool-call") return matchToolRules(live, q, amount);
  const moneyMatch = (r: PermissionRule) => {
    if (r.sellers?.length && !r.sellers.some((s) => sameAddr(s, q.action.payee))) return false;
    if (r.categories?.length && !(q.action.skill && r.categories.includes(q.action.skill))) return false;
    if (r.minAmount !== undefined && !(amount !== null && amount >= BigInt(r.minAmount))) return false;
    return true;
  };
  for (const r of live.filter((x) => x.effect === "block")) if (moneyMatch(r)) return { blocked: r, allowed: null, notCovered: [] };
  const notCovered: string[] = [];
  for (const r of live.filter((x) => x.mode === "full")) {
    const c = fullCovers(r, q, amount);
    if (c === true) return { blocked: null, allowed: r, notCovered: [], full: true };
    notCovered.push(`${r.id}:${c}`);
  }
  for (const r of live.filter((x) => x.effect === "ask")) if (moneyMatch(r)) return { blocked: null, allowed: null, notCovered: [], asked: r };
  for (const r of live.filter((x) => x.effect === "allow" && x.mode !== "full")) {
    if (q.action.type !== "publish") {
      if (amount === null || amount === 0n) {
        notCovered.push(`${r.id}:amount-unknown`);
        continue;
      }
      if (amount > BigInt(r.maxPerOrder ?? "0")) {
        notCovered.push(`${r.id}:over-per-order`);
        continue;
      }
      if (r.maxTotal !== undefined && spentOf(r, q) + amount > BigInt(r.maxTotal)) {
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

function hostOk(r: PermissionRule, host?: string): boolean {
  return !r.hosts?.length || (!!host && r.hosts.includes(host));
}
/** AD-078: tool-call matching. Block rules first (any pattern on the full subject or any chained segment), then the first allow rule with a pattern that covers the call. */
function matchToolRules(live: PermissionRule[], q: RuleRequest, amount: bigint | null): RuleMatch {
  const tool = String(q.action.tool ?? "");
  if (!TOOL_NAME.test(tool)) return { blocked: null, allowed: null, notCovered: ["tool-call:tool-name"] };
  const subject = typeof q.action.subject === "string" ? q.action.subject : undefined;
  const pats = (r: PermissionRule) => (r.tools ?? []).map(parseToolPattern).filter((x): x is ToolPattern => !!x);
  for (const r of live.filter((x) => x.effect === "block")) {
    if (!hostOk(r, q.action.host)) continue;
    if (pats(r).some((p) => toolPatternMatches(p, tool, subject, false))) return { blocked: r, allowed: null, notCovered: [] };
  }
  for (const r of live.filter((x) => x.mode === "full")) if (fullCovers(r, q, amount) === true) return { blocked: null, allowed: r, notCovered: [], full: true };
  // ask rules match like block rules (any chained segment): a person always sees a call an ask pattern names
  for (const r of live.filter((x) => x.effect === "ask")) {
    if (!hostOk(r, q.action.host)) continue;
    if (pats(r).some((p) => toolPatternMatches(p, tool, subject, false))) return { blocked: null, allowed: null, notCovered: [], asked: r };
  }
  const notCovered: string[] = [];
  for (const r of live.filter((x) => x.effect === "allow" && x.mode !== "full")) {
    if (!hostOk(r, q.action.host)) {
      notCovered.push(`${r.id}:host-not-listed`);
      continue;
    }
    const ps = pats(r);
    if (ps.some((p) => toolPatternMatches(p, tool, subject, true))) return { blocked: null, allowed: r, notCovered: [] };
    if (subject !== undefined && SUBJECT_CONTROL.test(subject) && ps.some((p) => p.arg && p.name.test(tool) && p.arg.test(subject))) notCovered.push(`${r.id}:subject-has-shell-operators`);
    else notCovered.push(`${r.id}:tool-not-listed`);
  }
  return { blocked: null, allowed: null, notCovered };
}
