// agentkoin-done-mandate/v1: a principal-signed permission slip for one agent. It points to a done-checklist/v1 by hash,
// sets USDC limits, lists what always needs the principal, and names the payment rails it may be presented on.
// The body is rail-neutral; rail-specific exports live in adapters.ts. Local only: nothing here sends or stores anything.
import { getAddress, isAddress, type Hex } from "viem";
import { jcs } from "./canonical.ts";
import { schemaValidator } from "./permschema.ts";
import {
  SUPPORTED_CHAIN_IDS,
  ZERO_BYTES32,
  signTyped,
  typedDigest,
  verifyTyped,
  type Signer,
  type TypedDataVerifier,
  type TypedSignature,
} from "./eip712.ts";
import { passkeyIdOf } from "./webauthn.ts";

export const MANDATE_VERSION = "agentkoin-done-mandate/v1" as const;

export const ALWAYS_ASK = ["new-payee", "payment-over-half-total", "publish", "any-release", "anything-not-listed"] as const;
export type AlwaysAsk = (typeof ALWAYS_ASK)[number];

/**
 * Rail slots. "agentkoin" (AgentKoin Exchange orders and escrow jobs) and "base-spend-permission" (export to a Base
 * SpendPermission for wallet-side enforcement) are implemented. "ap2", "stripe" and "card-network" are reserved slots:
 * accepted in a signed slip, but their adapters return status "not-implemented".
 */
export const RAILS = ["agentkoin", "base-spend-permission", "ap2", "stripe", "card-network"] as const;
export type Rail = (typeof RAILS)[number];

/** Hard limits shared by validation and drafting (USDC base units, 6 decimals; seconds). */
export interface MandateLimits {
  maxPerOrderCap: bigint;
  maxTotalCap: bigint;
  maxValiditySeconds: number;
  maxOpenOrdersCap: number;
  minSignoffWindowSeconds: number;
  maxSignoffWindowSeconds: number;
  maxIntentChars: number;
  maxListItems: number;
}
export const DEFAULT_LIMITS: MandateLimits = Object.freeze({
  maxPerOrderCap: 5_000_000n, // AgentKoin Exchange per-job cap (agent/exchange/exchange.mjs maxJobAmount), beta value
  maxTotalCap: 25_000_000n,
  maxValiditySeconds: 30 * 86400,
  maxOpenOrdersCap: 10,
  minSignoffWindowSeconds: 600,
  maxSignoffWindowSeconds: 604800,
  maxIntentChars: 1000,
  maxListItems: 50,
});

export interface MandateBody {
  v: typeof MANDATE_VERSION;
  chainId: number;
  principal: string;
  /** Signer-type slot for a raw passkey principal (sha256 of the credential id). null for wallet principals. */
  passkeyId: string | null;
  agent: string;
  agentErc8004Id: string | null;
  intent: string;
  /** sha256 JCS hash of a done-checklist/v1; null = permission-only slip. */
  checklistHash: string | null;
  asset: "USDC";
  maxPerOrder: string;
  maxTotal: string;
  maxOpenOrders: number;
  allowedPayees: string[];
  allowedSkills: string[];
  alwaysAsk: AlwaysAsk[];
  rails: Rail[];
  humanSignoff: boolean;
  signoffWindowSeconds: number;
  onNoResponse: "reject";
  notBefore: number;
  expiresAt: number;
  nonce: string;
}
export interface Mandate extends MandateBody { signature: TypedSignature }

const BODY_KEYS: (keyof MandateBody)[] = [
  "v", "chainId", "principal", "passkeyId", "agent", "agentErc8004Id", "intent", "checklistHash", "asset", "maxPerOrder", "maxTotal",
  "maxOpenOrders", "allowedPayees", "allowedSkills", "alwaysAsk", "rails", "humanSignoff", "signoffWindowSeconds", "onNoResponse",
  "notBefore", "expiresAt", "nonce",
];

/** The signed body only (drops signature and any unknown keys). */
export function mandateBody(m: MandateBody | Mandate): MandateBody {
  const o: any = {};
  for (const k of BODY_KEYS) o[k] = (m as any)[k];
  return o as MandateBody;
}

/** EIP-712 message for the DoneMandate struct. */
export function mandateMessage(m: MandateBody): Record<string, unknown> {
  return {
    principal: getAddress(m.principal),
    passkeyId: m.passkeyId ?? ZERO_BYTES32,
    agent: getAddress(m.agent),
    agentErc8004Id: m.agentErc8004Id ?? "",
    intent: m.intent,
    checklistHash: m.checklistHash ?? ZERO_BYTES32,
    asset: m.asset,
    maxPerOrder: BigInt(m.maxPerOrder),
    maxTotal: BigInt(m.maxTotal),
    maxOpenOrders: m.maxOpenOrders,
    allowedPayees: m.allowedPayees.map((a) => getAddress(a)),
    allowedSkills: [...m.allowedSkills],
    alwaysAsk: [...m.alwaysAsk],
    rails: [...m.rails],
    humanSignoff: m.humanSignoff,
    signoffWindowSeconds: m.signoffWindowSeconds,
    onNoResponse: m.onNoResponse,
    notBefore: BigInt(m.notBefore),
    expiresAt: BigInt(m.expiresAt),
    nonce: m.nonce,
  };
}

/** mandateId = EIP-712 digest of the DoneMandate struct under the AgentKoin Done domain for m.chainId. */
export function mandateId(m: MandateBody | Mandate): Hex {
  return typedDigest("DoneMandate", m.chainId, mandateMessage(mandateBody(m)));
}

const UINT = /^(0|[1-9][0-9]{0,77})$/;

/**
 * Schema plus rules a schema cannot express. Returns machine codes ("<field>:<rule>"). Does not check the signature.
 */
export function validateMandateBody(doc: unknown, limits: MandateLimits = DEFAULT_LIMITS): { valid: boolean; errors: string[] } {
  const v = schemaValidator("mandate");
  if (!v(doc)) return { valid: false, errors: [...new Set<string>((v.errors ?? []).map((e: any) => `${e.instancePath || "/"} ${e.message}`))] };
  const m = doc as MandateBody;
  const errors: string[] = [];
  if (!(SUPPORTED_CHAIN_IDS as readonly number[]).includes(m.chainId)) errors.push("chainId:unsupported");
  if (!isAddress(m.principal)) errors.push("principal:not-address");
  if (!isAddress(m.agent)) errors.push("agent:not-address");
  for (const [i, a] of m.allowedPayees.entries()) if (!isAddress(a)) errors.push(`allowedPayees/${i}:not-address`);
  if (new Set(m.allowedPayees.map((a) => a.toLowerCase())).size !== m.allowedPayees.length) errors.push("allowedPayees:duplicate");
  if (new Set(m.alwaysAsk).size !== m.alwaysAsk.length) errors.push("alwaysAsk:duplicate");
  if (new Set(m.rails).size !== m.rails.length) errors.push("rails:duplicate");
  if (m.intent.length > limits.maxIntentChars) errors.push("intent:too-long");
  if (UINT.test(m.maxPerOrder) && UINT.test(m.maxTotal)) {
    const per = BigInt(m.maxPerOrder);
    const tot = BigInt(m.maxTotal);
    if (per <= 0n) errors.push("maxPerOrder:zero");
    if (per > limits.maxPerOrderCap) errors.push("maxPerOrder:over-cap");
    if (tot < per) errors.push("maxTotal:below-maxPerOrder");
    if (tot > limits.maxTotalCap) errors.push("maxTotal:over-cap");
  }
  if (m.maxOpenOrders > limits.maxOpenOrdersCap) errors.push("maxOpenOrders:over-cap");
  if (m.signoffWindowSeconds < limits.minSignoffWindowSeconds || m.signoffWindowSeconds > limits.maxSignoffWindowSeconds) errors.push("signoffWindowSeconds:out-of-range");
  if (m.expiresAt <= m.notBefore) errors.push("expiresAt:not-after-notBefore");
  if (m.expiresAt - m.notBefore > limits.maxValiditySeconds) errors.push("expiresAt:validity-over-cap");
  if (m.signoffWindowSeconds > m.expiresAt - m.notBefore) errors.push("signoffWindowSeconds:longer-than-validity");
  return { valid: errors.length === 0, errors };
}

/** A passkey slip names its passkey (passkeyId = sha256(credential id)); a wallet slip leaves passkeyId null. */
function passkeyMismatch(body: MandateBody, sig: TypedSignature | undefined): boolean {
  if (!sig || sig.scheme !== "webauthn-es256") return body.passkeyId !== null;
  try {
    return typeof body.passkeyId !== "string" || body.passkeyId.toLowerCase() !== passkeyIdOf(String(sig.credentialId)).toLowerCase();
  } catch {
    return true;
  }
}

/** Signs a mandate body with the principal's key. The key must belong to body.principal. */
export async function signMandate(body: MandateBody, signer: Signer, limits: MandateLimits = DEFAULT_LIMITS): Promise<Mandate> {
  const b = mandateBody(body);
  const val = validateMandateBody(b, limits);
  if (!val.valid) throw new Error(`mandate body invalid: ${val.errors.join("; ")}`);
  const signature = await signTyped("DoneMandate", b.chainId, mandateMessage(b), signer);
  if (getAddress(signature.signer) !== getAddress(b.principal)) throw new Error("signing key is not the principal");
  return { ...b, signature };
}

export interface MandateVerifyOptions {
  limits?: MandateLimits;
  /** Required for scheme "erc1271" (smart-contract wallets). Typically viem publicClient.verifyTypedData. */
  verifier?: TypedDataVerifier;
  /** If set, the slip must be for this chain. */
  chainId?: number;
}
export interface MandateVerifyResult { valid: boolean; mandateId?: Hex; reasons: string[] }

/** Offline verification: body rules, digest recomputed, signature by the principal, optional chain binding. Not time-based. */
export async function verifyMandate(m: Mandate, opts: MandateVerifyOptions = {}): Promise<MandateVerifyResult> {
  if (!m || typeof m !== "object") return { valid: false, reasons: ["not-an-object"] };
  const body = mandateBody(m);
  const val = validateMandateBody(body, opts.limits ?? DEFAULT_LIMITS);
  if (!val.valid) return { valid: false, reasons: val.errors.map((e) => `invalid:${e}`) };
  const reasons: string[] = [];
  if (opts.chainId !== undefined && opts.chainId !== body.chainId) reasons.push("wrong-chain");
  const id = mandateId(body);
  const sig = await verifyTyped("DoneMandate", body.chainId, mandateMessage(body), m.signature, body.principal, { verifier: opts.verifier });
  if (!sig.ok) reasons.push(sig.reason ?? "signature-invalid");
  if (passkeyMismatch(body, m.signature)) reasons.push("passkeyId-mismatch");
  return { valid: reasons.length === 0, mandateId: id, reasons };
}

/** Stable JSON form of a mandate (RFC 8785), for storage or transport. */
export const mandateJson = (m: Mandate) => jcs(m);
