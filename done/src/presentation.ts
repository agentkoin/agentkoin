// agentkoin-done-presentation/v1: what an agent sends with an action. The agent wallet signs (EIP-191, same scheme as
// done proofs) {v, mandateId, action, nonce, issuedAt}, proving this agent takes this action under this mandate.
import { getAddress, verifyMessage, type Hex } from "viem";
import { keccakJcs } from "./canonical.ts";
import { schemaValidator } from "./permschema.ts";
import { accountOf, type Signer } from "./eip712.ts";
import type { Eip191Signature } from "./types.ts";
import type { MandateAction } from "./check.ts";

export const PRESENTATION_VERSION = "agentkoin-done-presentation/v1" as const;
export const PRESENTATION_MAX_SKEW_SECONDS = 300;

export interface PresentationBody { v: typeof PRESENTATION_VERSION; mandateId: string; action: MandateAction; nonce: string; issuedAt: number }
export interface Presentation extends PresentationBody { agentSig: Eip191Signature }

function bodyOf(p: PresentationBody | Presentation): PresentationBody {
  return JSON.parse(JSON.stringify({ v: p.v, mandateId: p.mandateId, action: p.action, nonce: p.nonce, issuedAt: p.issuedAt }));
}

export async function signPresentation(body: PresentationBody, agent: Signer): Promise<Presentation> {
  const b = bodyOf(body);
  const v = schemaValidator("presentation");
  const account = accountOf(agent);
  const digest = keccakJcs(b);
  const value = await account.signMessage({ message: { raw: digest } });
  const p = { ...b, agentSig: { scheme: "eip191", canonicalization: "RFC8785", digest: "keccak256", signer: account.address, signedDigest: digest, value } } as Presentation;
  if (!v(p)) throw new Error("presentation does not match schema");
  return p;
}

export interface PresentationCheck { valid: boolean; agent?: string; reasons: string[] }

/**
 * Verifies a presentation: schema, digest, agent signature, agent = expectedAgent, issuedAt within +-300 s of now, and the
 * nonce not in usedNonces (replay). The caller records the nonce after a successful use.
 */
export async function verifyPresentation(p: Presentation, opts: { expectedAgent: string; mandateId?: string; now: number; usedNonces?: Iterable<string> }): Promise<PresentationCheck> {
  const v = schemaValidator("presentation");
  if (!v(p)) return { valid: false, reasons: ["invalid:schema"] };
  const reasons: string[] = [];
  const digest = keccakJcs(bodyOf(p));
  if (p.agentSig.signedDigest.toLowerCase() !== digest.toLowerCase()) reasons.push("digest-mismatch");
  else {
    const ok = await verifyMessage({ address: getAddress(p.agentSig.signer), message: { raw: digest }, signature: p.agentSig.value as Hex }).catch(() => false);
    if (!ok) reasons.push("signature-invalid");
  }
  if (getAddress(p.agentSig.signer) !== getAddress(opts.expectedAgent)) reasons.push("wrong-agent");
  if (opts.mandateId && opts.mandateId.toLowerCase() !== p.mandateId.toLowerCase()) reasons.push("mandate-id-mismatch");
  if (Math.abs(opts.now - p.issuedAt) > PRESENTATION_MAX_SKEW_SECONDS) reasons.push("issued-at-skew");
  const used = new Set([...(opts.usedNonces ?? [])].map((n) => n.toLowerCase()));
  if (used.has(p.nonce.toLowerCase())) reasons.push("nonce-reused");
  return { valid: reasons.length === 0, agent: getAddress(p.agentSig.signer), reasons };
}
