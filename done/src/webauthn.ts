// Raw passkey (WebAuthn ES256) signatures on Done objects (M2b). The passkey signs the object's EIP-712 digest as its
// WebAuthn challenge, so a wallet and a passkey sign the same 32 bytes. The signer "address" of a passkey is derived from
// its P-256 public key (last 20 bytes of keccak256(x || y)), and a slip names the passkey with
// passkeyId = sha256(credential id bytes). Verification is offline (ox WebAuthn + P-256); no network code.
import { getAddress, keccak256, type Hex } from "viem";
import { Authentication, Registration } from "ox/webauthn";
import { Base64, Bytes, Hash, Hex as OxHex, PublicKey, Signature } from "ox";

/** Relying party for AgentKoin Done passkeys. testnet.agentcoinhq.com is a subdomain of it, so both hosts can use it. */
export const DONE_RP_ID = "agentcoinhq.com";
export const DONE_ORIGINS = ["https://agentcoinhq.com", "https://testnet.agentcoinhq.com"] as const;

export interface WebAuthnOptions {
  rpId?: string;
  origins?: readonly string[];
}

const PUB = /^0x04[0-9a-fA-F]{128}$/;
const B64U = /^[A-Za-z0-9_-]+$/;

export function b64uToBytes(s: string): Uint8Array {
  if (typeof s !== "string" || !B64U.test(s)) throw new Error("not base64url");
  return Base64.toBytes(s);
}
export function bytesToB64u(b: Uint8Array): string {
  return Base64.fromBytes(b, { url: true, pad: false });
}

/** Address-shaped id of a P-256 passkey key: last 20 bytes of keccak256(x || y). */
export function passkeyAddress(publicKey: string): string {
  if (!PUB.test(publicKey)) throw new Error("publicKey must be 0x04 + 128 hex");
  return getAddress(("0x" + keccak256(("0x" + publicKey.slice(4)) as Hex).slice(-40)) as Hex);
}

/** passkeyId for a slip: sha256 of the raw credential id bytes. */
export function passkeyIdOf(credentialIdB64u: string): Hex {
  return Hash.sha256(b64uToBytes(credentialIdB64u), { as: "Hex" }) as Hex;
}

/** Uncompressed 0x04 hex of an ox public key object {x, y}. */
export function publicKeyHex(pk: { x: bigint; y: bigint }): string {
  return PublicKey.toHex({ prefix: 4, x: pk.x, y: pk.y } as any);
}

export interface WebAuthnSig {
  signer: string;
  value: string;
  credentialId?: string;
  authenticatorData?: string;
  clientDataJSON?: string;
  publicKey?: string;
}

/**
 * Checks a webauthn-es256 envelope over `digest`: the public key gives the signer address, the assertion's challenge is
 * the digest, rpIdHash is sha256(rpId), clientData.type is webauthn.get, origin is allowed, user presence and user
 * verification are set, and the P-256 signature (DER, as browsers return it) is valid.
 */
export function verifyWebAuthnDigest(digest: Hex, sig: WebAuthnSig, expectedSigner: string, opts: WebAuthnOptions = {}): { ok: boolean; reason?: string } {
  if (!sig.publicKey || !PUB.test(sig.publicKey)) return { ok: false, reason: "webauthn-public-key-missing" };
  if (!sig.credentialId || !sig.authenticatorData || !sig.clientDataJSON) return { ok: false, reason: "webauthn-fields-missing" };
  let addr: string;
  try {
    addr = passkeyAddress(sig.publicKey);
  } catch {
    return { ok: false, reason: "webauthn-public-key-missing" };
  }
  if (addr !== getAddress(expectedSigner) || addr !== getAddress(sig.signer)) return { ok: false, reason: "signer-not-principal" };
  try {
    const authenticatorData = OxHex.fromBytes(b64uToBytes(sig.authenticatorData));
    const clientDataJSON = Bytes.toString(b64uToBytes(sig.clientDataJSON));
    const raw = String(sig.value);
    const signature = Signature.fromDerHex(raw as any);
    const ok = Authentication.verify({
      challenge: digest.toLowerCase() as any,
      publicKey: PublicKey.fromHex(sig.publicKey as any),
      signature,
      metadata: { authenticatorData, clientDataJSON, userVerificationRequired: true } as any,
      rpId: opts.rpId ?? DONE_RP_ID,
      origin: [...(opts.origins ?? DONE_ORIGINS)],
    } as any);
    return ok ? { ok: true } : { ok: false, reason: "webauthn-rejected" };
  } catch {
    return { ok: false, reason: "webauthn-rejected" };
  }
}

export interface RegistrationResponse { id: string; clientDataJSON: string; attestationObject: string }

/**
 * Checks a navigator.credentials.create() response (base64url fields) against a one-use challenge: type
 * webauthn.create, challenge, origin, rpIdHash, user presence + verification, ES256 P-256 key, attestation "none" or
 * packed self-attestation. Returns the credential's public key, signer address and passkeyId.
 */
export function verifyRegistration(r: RegistrationResponse, opts: WebAuthnOptions & { challenge: Hex }): { credentialId: string; publicKey: string; address: string; passkeyId: Hex } {
  if (!r || typeof r !== "object" || typeof r.id !== "string" || r.id.length > 1400) throw new Error("credential id missing");
  const ab = (s: string) => {
    const b = b64uToBytes(s);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const out = Registration.verify({
    credential: { id: r.id, clientDataJSON: ab(r.clientDataJSON), attestationObject: ab(r.attestationObject) } as any,
    challenge: opts.challenge as any,
    origin: [...(opts.origins ?? DONE_ORIGINS)],
    rpId: opts.rpId ?? DONE_RP_ID,
    userVerification: "required",
    attestation: "none",
  } as any) as any;
  const publicKey = publicKeyHex(out.credential.publicKey);
  return { credentialId: r.id, publicKey, address: passkeyAddress(publicKey), passkeyId: passkeyIdOf(r.id) };
}
