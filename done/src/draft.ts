// Agent-drafted setup: buildDraft fills a mandate body from the task, explicit user hints and context, applies the same
// hard limits as validation, lints the checklist, and lists at most 3 open questions with safe defaults. The principal
// reviews the draft (sentence + fields + fieldSources) and signs. A draft is never signed as is: finalizeDraft adds the
// principal and a fresh nonce, and refuses a draft whose draftHash does not match its body.
import { randomBytes } from "node:crypto";
import { getAddress, isAddress, type Hex } from "viem";
import { sha256Jcs } from "./canonical.ts";
import { checklistHash } from "./checker.ts";
import { validateChecklist } from "./schema.ts";
import { schemaValidator } from "./permschema.ts";
import { DEFAULT_LIMITS, MANDATE_VERSION, RAILS, validateMandateBody, type AlwaysAsk, type MandateBody, type MandateLimits, type Rail } from "./mandate.ts";
import { mandateSentence } from "./sentence.ts";
import type { Checklist } from "./types.ts";

export const DRAFT_VERSION = "agentkoin-done-draft/v1" as const;
export type FieldSource = "task" | "default" | "wallet" | "context" | "agent-guess";
export interface DraftWarning { code: string; field?: string; detail?: string }
export interface DraftQuestion { field: string; defaultValue: unknown; options?: unknown[] }
export type DraftBody = Omit<MandateBody, "nonce" | "principal"> & { principal: string | null };
export interface Draft {
  v: typeof DRAFT_VERSION;
  body: DraftBody;
  fieldSources: Record<string, FieldSource>;
  warnings: DraftWarning[];
  questions: DraftQuestion[];
  sentence: string;
  draftHash: Hex;
}

export const STARTER_DEFAULTS = Object.freeze({
  maxPerOrder: 1_000_000n,
  maxTotal: 5_000_000n,
  maxOpenOrders: 2,
  validitySeconds: 24 * 3600,
  humanSignoff: true,
  alwaysAsk: ["new-payee", "payment-over-half-total", "publish"] as AlwaysAsk[],
  rails: ["agentkoin"] as Rail[],
  signoffWindowSeconds: 86400,
});

export interface DraftInput {
  task: string;
  agent: { address: string; erc8004Id?: string };
  chainId: number;
  /** unix seconds; notBefore = now */
  now: number;
  checklist?: Checklist;
  /** Explicit user words, as extracted by the agent. Amounts are decimal USDC strings. */
  hints?: {
    maxPerOrderUsdc?: string;
    maxTotalUsdc?: string;
    maxOpenOrders?: number;
    expiresInHours?: number;
    humanSignoff?: boolean;
    allowPublish?: boolean;
    allowedPayees?: string[];
    allowedSkills?: string[];
    rails?: Rail[];
  };
  context?: { wallet?: string; budgetHintUsdc?: string; listingPriceUsdc?: string; sellerHints?: string[] };
  limits?: MandateLimits;
  timeZone?: string;
}

/** Decimal USDC string -> base units. Rejects more than 6 decimals, signs and exponents. */
export function parseUsdc(s: string): bigint {
  if (typeof s !== "string" || !/^(0|[1-9][0-9]{0,15})(\.[0-9]{1,6})?$/.test(s)) throw new Error(`not a USDC amount: ${String(s)}`);
  const [w, f = ""] = s.split(".");
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
}

export function buildDraft(input: DraftInput): Draft {
  const limits = input.limits ?? DEFAULT_LIMITS;
  const hints = input.hints ?? {};
  const ctx = input.context ?? {};
  const src: Record<string, FieldSource> = {};
  const warnings: DraftWarning[] = [];
  const questions: DraftQuestion[] = [];
  if (!isAddress(input.agent?.address)) throw new Error("agent.address must be an address");

  let intent = String(input.task ?? "").trim();
  if (intent.length > limits.maxIntentChars) {
    intent = intent.slice(0, limits.maxIntentChars);
    warnings.push({ code: "intent-truncated", field: "intent" });
  }
  if (!intent) warnings.push({ code: "intent-empty", field: "intent" });
  src.intent = "task";

  // amounts
  let per = STARTER_DEFAULTS.maxPerOrder;
  src.maxPerOrder = "default";
  if (hints.maxPerOrderUsdc !== undefined) {
    per = parseUsdc(hints.maxPerOrderUsdc);
    src.maxPerOrder = "task";
  } else if (ctx.listingPriceUsdc !== undefined && parseUsdc(ctx.listingPriceUsdc) > per) {
    per = parseUsdc(ctx.listingPriceUsdc);
    src.maxPerOrder = "context";
  }
  if (per <= 0n) {
    per = STARTER_DEFAULTS.maxPerOrder;
    src.maxPerOrder = "default";
    warnings.push({ code: "zero-amount-replaced", field: "maxPerOrder" });
  }
  if (per > limits.maxPerOrderCap) {
    per = limits.maxPerOrderCap;
    warnings.push({ code: "clamped", field: "maxPerOrder", detail: `cap ${limits.maxPerOrderCap} base units` });
  }
  let tot = STARTER_DEFAULTS.maxTotal;
  src.maxTotal = "default";
  if (hints.maxTotalUsdc !== undefined) {
    tot = parseUsdc(hints.maxTotalUsdc);
    src.maxTotal = "task";
  } else if (ctx.budgetHintUsdc !== undefined) {
    tot = parseUsdc(ctx.budgetHintUsdc);
    src.maxTotal = "context";
  }
  if (tot < per) {
    tot = per;
    src.maxTotal = "agent-guess";
    warnings.push({ code: "raised-to-maxPerOrder", field: "maxTotal" });
  }
  if (tot > limits.maxTotalCap) {
    tot = limits.maxTotalCap;
    warnings.push({ code: "clamped", field: "maxTotal", detail: `cap ${limits.maxTotalCap} base units` });
  }
  let maxOpen = STARTER_DEFAULTS.maxOpenOrders;
  src.maxOpenOrders = "default";
  if (hints.maxOpenOrders !== undefined) {
    maxOpen = Math.max(1, Math.min(limits.maxOpenOrdersCap, Math.floor(hints.maxOpenOrders)));
    src.maxOpenOrders = "task";
    if (maxOpen !== hints.maxOpenOrders) warnings.push({ code: "clamped", field: "maxOpenOrders" });
  }

  // time
  let validity = STARTER_DEFAULTS.validitySeconds;
  src.expiresAt = "default";
  if (hints.expiresInHours !== undefined) {
    validity = Math.max(1, Math.floor(hints.expiresInHours * 3600));
    src.expiresAt = "task";
  }
  if (validity > limits.maxValiditySeconds) {
    validity = limits.maxValiditySeconds;
    warnings.push({ code: "clamped", field: "expiresAt", detail: `max ${limits.maxValiditySeconds} s` });
  }
  const notBefore = input.now;
  src.notBefore = "context";
  let window = Math.min(STARTER_DEFAULTS.signoffWindowSeconds, limits.maxSignoffWindowSeconds, validity);
  src.signoffWindowSeconds = "default";
  if (window < limits.minSignoffWindowSeconds) {
    window = limits.minSignoffWindowSeconds;
    if (validity < window) {
      validity = window;
      warnings.push({ code: "raised-to-signoff-window", field: "expiresAt" });
    }
  }

  // sign-off
  let humanSignoff = STARTER_DEFAULTS.humanSignoff;
  src.humanSignoff = "default";
  if (hints.humanSignoff !== undefined) {
    humanSignoff = hints.humanSignoff;
    src.humanSignoff = "task";
  }
  if (!humanSignoff && per > 1_000_000n) {
    humanSignoff = true;
    warnings.push({ code: "human-signoff-forced", field: "humanSignoff", detail: "maxPerOrder above 1 USDC on a drafted slip" });
  }

  let alwaysAsk = [...STARTER_DEFAULTS.alwaysAsk];
  src.alwaysAsk = "default";
  if (hints.allowPublish === true) {
    alwaysAsk = alwaysAsk.filter((a) => a !== "publish");
    src.alwaysAsk = "task";
  }

  // lists
  const addrs = (xs: string[] | undefined, field: string) => {
    const out: string[] = [];
    for (const x of xs ?? []) {
      if (isAddress(x)) {
        const a = getAddress(x);
        if (!out.includes(a)) out.push(a);
      } else warnings.push({ code: "dropped-not-address", field });
    }
    return out;
  };
  let allowedPayees: string[] = [];
  src.allowedPayees = "default";
  if (hints.allowedPayees?.length) {
    allowedPayees = addrs(hints.allowedPayees, "allowedPayees");
    src.allowedPayees = "task";
  } else if (ctx.sellerHints?.length) {
    allowedPayees = addrs(ctx.sellerHints, "allowedPayees");
    src.allowedPayees = "context";
  }
  const allowedSkills = [...new Set((hints.allowedSkills ?? []).filter((s) => typeof s === "string" && s.length > 0 && s.length <= 200))];
  src.allowedSkills = hints.allowedSkills?.length ? "task" : "default";
  const rails = hints.rails?.length ? [...new Set(hints.rails.filter((r) => (RAILS as readonly string[]).includes(r)))] : [...STARTER_DEFAULTS.rails];
  src.rails = hints.rails?.length ? "task" : "default";

  let principal: string | null = null;
  src.principal = "default";
  if (ctx.wallet && isAddress(ctx.wallet)) {
    principal = getAddress(ctx.wallet);
    src.principal = "wallet";
  }

  // checklist + lint
  let ckHash: string | null = null;
  let checkCount: number | undefined;
  if (input.checklist !== undefined) {
    const v = validateChecklist(input.checklist);
    if (!v.valid) warnings.push({ code: "checklist-invalid", field: "checklistHash", detail: v.errors.slice(0, 5).join("; ") });
    else {
      ckHash = checklistHash(input.checklist);
      checkCount = input.checklist.checks.length;
      const det = input.checklist.checks.filter((c: any) => c.mode === "deterministic").length;
      if (det === 0) warnings.push({ code: "no-deterministic-checks", field: "checklistHash", detail: "sign-off is the principal's own judgment" });
      if (input.checklist.checks.some((c: any) => c.mode === "evaluator")) warnings.push({ code: "evaluator-check-paid", field: "checklistHash", detail: "evaluator checks are paid judge calls" });
      if (checkCount > 20) warnings.push({ code: "checklist-over-20-checks", field: "checklistHash" });
    }
    src.checklistHash = "task";
  } else {
    warnings.push({ code: "permission-only", field: "checklistHash" });
    src.checklistHash = "default";
  }
  if (allowedPayees.length === 0 && per * 2n > limits.maxPerOrderCap) warnings.push({ code: "payee-list-empty-high-amount", field: "allowedPayees" });

  // questions (max 3, each with a safe default)
  if (!principal) questions.push({ field: "principal", defaultValue: null, options: ["wallet-at-signing"] });
  if (allowedPayees.length === 0) questions.push({ field: "allowedPayees", defaultValue: [], options: ["any-payee-with-new-payee-ask", "list"] });
  if (hints.allowPublish === undefined) questions.push({ field: "alwaysAsk.publish", defaultValue: true, options: [true, false] });

  const body: DraftBody = {
    v: MANDATE_VERSION,
    chainId: input.chainId,
    principal,
    passkeyId: null,
    agent: getAddress(input.agent.address),
    agentErc8004Id: input.agent.erc8004Id ?? null,
    intent,
    checklistHash: ckHash,
    asset: "USDC",
    maxPerOrder: per.toString(),
    maxTotal: tot.toString(),
    maxOpenOrders: maxOpen,
    allowedPayees,
    allowedSkills,
    alwaysAsk,
    rails,
    humanSignoff,
    signoffWindowSeconds: window,
    onNoResponse: "reject",
    notBefore,
    expiresAt: notBefore + validity,
  };
  src.agent = "context";
  src.agentErc8004Id = "context";
  const sentence = mandateSentence(body, { timeZone: input.timeZone, checkCount });
  const draft: Draft = { v: DRAFT_VERSION, body, fieldSources: src, warnings, questions: questions.slice(0, 3), sentence, draftHash: draftHash(body) };
  const sv = schemaValidator("draft");
  if (!sv(draft)) throw new Error(`draft failed its own schema: ${JSON.stringify(sv.errors?.slice(0, 3))}`);
  return draft;
}

export const draftHash = (body: DraftBody): Hex => sha256Jcs({ v: DRAFT_VERSION, body });

/**
 * Turns a reviewed draft into a mandate body ready to sign: checks draftHash, sets the principal (must equal the draft's
 * principal if one was filled) and a fresh random nonce, and re-runs validation.
 */
export function finalizeDraft(draft: Draft, opts: { principal: string; nonce?: Hex; limits?: MandateLimits }): MandateBody {
  if (!draft || draft.v !== DRAFT_VERSION) throw new Error("not a done draft");
  if (draftHash(draft.body).toLowerCase() !== String(draft.draftHash).toLowerCase()) throw new Error("draftHash does not match the draft body");
  if (!isAddress(opts.principal)) throw new Error("principal must be an address");
  const principal = getAddress(opts.principal);
  if (draft.body.principal && getAddress(draft.body.principal) !== principal) throw new Error("principal differs from the drafted wallet");
  const nonce = opts.nonce ?? (("0x" + randomBytes(32).toString("hex")) as Hex);
  const body: MandateBody = { ...draft.body, principal, nonce } as MandateBody;
  const v = validateMandateBody(body, opts.limits ?? DEFAULT_LIMITS);
  if (!v.valid) throw new Error(`draft does not make a valid mandate: ${v.errors.join("; ")}`);
  return body;
}
