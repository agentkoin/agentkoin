// agentkoin-done-revocation/v1 (principal-signed) and agentkoin-done-revocation-list/v1 (issuer-signed list).
// The list format and verify are implemented; which production key signs a hosted list is undecided (needs Carter's
// yes). Tests use throwaway keys only.
import { getAddress, verifyMessage, type Hex } from "viem";
import { jcs, keccakJcs } from "./canonical.ts";
import { schemaValidator } from "./permschema.ts";
import { ZERO_BYTES32, accountOf, signTyped, typedDigest, verifyTyped, type Signer, type TypedDataVerifier, type TypedSignature } from "./eip712.ts";
import type { MandateBody } from "./mandate.ts";
import { mandateId as computeMandateId } from "./mandate.ts";
import type { Eip191Signature } from "./types.ts";

export const REVOCATION_VERSION = "agentkoin-done-revocation/v1" as const;
export const REVOCATION_LIST_VERSION = "agentkoin-done-revocation-list/v1" as const;

export interface RevocationBody {
  v: typeof REVOCATION_VERSION;
  chainId: number;
  principal: string;
  scope: "one" | "all";
  mandateId: string | null;
  revokedAt: number;
  nonce: string;
}
export interface Revocation extends RevocationBody { signature: TypedSignature }
/** Unsigned form held in caller state or carried in a revocation list. */
export type RevocationEntry = Pick<RevocationBody, "scope" | "principal" | "mandateId" | "revokedAt"> & { chainId?: number };

const KEYS: (keyof RevocationBody)[] = ["v", "chainId", "principal", "scope", "mandateId", "revokedAt", "nonce"];
export function revocationBody(r: RevocationBody | Revocation): RevocationBody {
  const o: any = {};
  for (const k of KEYS) o[k] = (r as any)[k];
  return o;
}
export function revocationMessage(r: RevocationBody): Record<string, unknown> {
  return { principal: getAddress(r.principal), scope: r.scope, mandateId: r.mandateId ?? ZERO_BYTES32, revokedAt: BigInt(r.revokedAt), nonce: r.nonce };
}
export const revocationId = (r: RevocationBody | Revocation): Hex => typedDigest("DoneRevocation", r.chainId, revocationMessage(revocationBody(r)));

export function validateRevocationBody(doc: unknown): { valid: boolean; errors: string[] } {
  const v = schemaValidator("revocation");
  if (!v(doc)) return { valid: false, errors: [...new Set<string>((v.errors ?? []).map((e: any) => `${e.instancePath || "/"} ${e.message}`))] };
  const r = doc as RevocationBody;
  const errors: string[] = [];
  if (r.scope === "one" && !r.mandateId) errors.push("mandateId:required-for-scope-one");
  if (r.scope === "all" && r.mandateId) errors.push("mandateId:must-be-null-for-scope-all");
  return { valid: errors.length === 0, errors };
}

export async function signRevocation(body: RevocationBody, signer: Signer): Promise<Revocation> {
  const b = revocationBody(body);
  const val = validateRevocationBody(b);
  if (!val.valid) throw new Error(`revocation body invalid: ${val.errors.join("; ")}`);
  const signature = await signTyped("DoneRevocation", b.chainId, revocationMessage(b), signer);
  if (getAddress(signature.signer) !== getAddress(b.principal)) throw new Error("signing key is not the principal");
  return { ...b, signature };
}

export async function verifyRevocation(r: Revocation, opts: { verifier?: TypedDataVerifier } = {}): Promise<{ valid: boolean; reasons: string[] }> {
  if (!r || typeof r !== "object") return { valid: false, reasons: ["not-an-object"] };
  const b = revocationBody(r);
  const val = validateRevocationBody(b);
  if (!val.valid) return { valid: false, reasons: val.errors.map((e) => `invalid:${e}`) };
  const sig = await verifyTyped("DoneRevocation", b.chainId, revocationMessage(b), r.signature, b.principal, opts);
  return sig.ok ? { valid: true, reasons: [] } : { valid: false, reasons: [sig.reason ?? "signature-invalid"] };
}

/**
 * True if any entry revokes this mandate. scope "one": same mandateId. scope "all": same principal and
 * mandate.notBefore <= revokedAt (a slip that becomes valid after the revocation is not covered). Chain must match when given.
 */
export function isRevoked(m: MandateBody, entries: RevocationEntry[] = []): { revoked: boolean; by?: RevocationEntry } {
  const id = computeMandateId(m).toLowerCase();
  const principal = getAddress(m.principal);
  for (const e of entries) {
    if (e.chainId !== undefined && e.chainId !== m.chainId) continue;
    let p: string;
    try {
      p = getAddress(e.principal);
    } catch {
      continue;
    }
    if (p !== principal) continue;
    if (e.scope === "one" && e.mandateId && e.mandateId.toLowerCase() === id) return { revoked: true, by: e };
    if (e.scope === "all" && m.notBefore <= e.revokedAt) return { revoked: true, by: e };
  }
  return { revoked: false };
}

// ---- Revocation list (design + local implementation; no hosted list exists) ----
export interface RevocationListBody {
  v: typeof REVOCATION_LIST_VERSION;
  chainId: number;
  issuer: string;
  issuedAt: number;
  /** Seconds a consumer may cache the list. */
  maxAgeSeconds: number;
  items: RevocationEntry[];
}
export interface RevocationList extends RevocationListBody { signature: Eip191Signature }

/**
 * Builds and signs a revocation list from principal-signed revocations. Every input must verify; unsigned entries are
 * refused so the issuer can only relay revocations, never invent them.
 */
export async function buildRevocationList(revs: Revocation[], signer: Signer, opts: { chainId: number; issuedAt: number; maxAgeSeconds?: number; verifier?: TypedDataVerifier }): Promise<RevocationList> {
  const items: RevocationEntry[] = [];
  for (const r of revs) {
    // M2a: an injected verifier (server: viem publicClient.verifyTypedData) lets erc1271/6492 wallet revocations be relayed too
    const v = await verifyRevocation(r, { verifier: opts.verifier });
    if (!v.valid) throw new Error(`revocation does not verify: ${v.reasons.join("; ")}`);
    if (r.chainId !== opts.chainId) throw new Error("revocation is for another chain");
    items.push({ scope: r.scope, principal: getAddress(r.principal), mandateId: r.mandateId, revokedAt: r.revokedAt, chainId: r.chainId });
  }
  items.sort((a, b) => jcs(a).localeCompare(jcs(b)));
  const account = accountOf(signer);
  const body: RevocationListBody = { v: REVOCATION_LIST_VERSION, chainId: opts.chainId, issuer: account.address, issuedAt: opts.issuedAt, maxAgeSeconds: opts.maxAgeSeconds ?? 60, items };
  const digest = keccakJcs(body);
  const value = await account.signMessage({ message: { raw: digest } });
  return { ...body, signature: { scheme: "eip191", canonicalization: "RFC8785", digest: "keccak256", signer: account.address, signedDigest: digest, value } };
}

/** Verifies a list: signature by the expected issuer, chain, and freshness (issuedAt + maxAgeSeconds >= now). */
export async function verifyRevocationList(list: RevocationList, opts: { expectedIssuer: string; chainId?: number; now?: number }): Promise<{ valid: boolean; reasons: string[] }> {
  const reasons: string[] = [];
  if (!list || list.v !== REVOCATION_LIST_VERSION) return { valid: false, reasons: ["not-a-revocation-list"] };
  const { signature, ...body } = list;
  const digest = keccakJcs(body);
  if (!signature || signature.signedDigest?.toLowerCase() !== digest.toLowerCase()) reasons.push("digest-mismatch");
  else {
    const ok = await verifyMessage({ address: getAddress(opts.expectedIssuer), message: { raw: digest }, signature: signature.value as Hex }).catch(() => false);
    if (!ok) reasons.push("signature-invalid");
  }
  if (getAddress(list.issuer) !== getAddress(opts.expectedIssuer)) reasons.push("issuer-mismatch");
  if (opts.chainId !== undefined && list.chainId !== opts.chainId) reasons.push("wrong-chain");
  if (opts.now !== undefined && list.issuedAt + list.maxAgeSeconds < opts.now) reasons.push("stale");
  return { valid: reasons.length === 0, reasons };
}
