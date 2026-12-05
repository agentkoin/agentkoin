// Test-only software passkey: a P-256 key that produces WebAuthn registration and assertion responses the same way a
// browser authenticator does (attestation "none", DER signatures, base64url fields). Never used outside tests.
import { randomBytes } from "node:crypto";
import { Base64, Bytes, Cbor, CoseKey, Hash, Hex, P256, PublicKey, Signature } from "ox";
import { DONE_RP_ID, passkeyAddress, passkeyIdOf, publicKeyHex } from "../src/webauthn.ts";

const b64u = (b: Uint8Array) => Base64.fromBytes(b, { url: true, pad: false });
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

export interface SoftPasskeyOpts { rpId?: string; origin?: string }

export function softPasskey(o: SoftPasskeyOpts = {}) {
  const privateKey = P256.randomPrivateKey();
  const pub = P256.getPublicKey({ privateKey });
  const rawId = new Uint8Array(randomBytes(16));
  const credentialId = b64u(rawId);
  const publicKey = publicKeyHex(pub as any);
  let counter = 0;
  const rpId = o.rpId ?? DONE_RP_ID;
  const origin = o.origin ?? "https://testnet.agentcoinhq.com";
  const clientData = (type: string, challengeHex: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({ type, challenge: b64u(Bytes.fromHex(challengeHex as any)), origin, crossOrigin: false, ...over });
  return {
    credentialId,
    publicKey,
    address: passkeyAddress(publicKey),
    passkeyId: passkeyIdOf(credentialId),
    /** navigator.credentials.create() response, serialized for the register endpoint. */
    register(challengeHex: string, over: { origin?: string; rpId?: string; flags?: number } = {}) {
      const cose = Bytes.fromHex(CoseKey.fromPublicKey(pub as any) as any);
      const authData = Bytes.concat(
        Hash.sha256(Bytes.fromString(over.rpId ?? rpId), { as: "Bytes" }),
        new Uint8Array([over.flags ?? 0x45]),
        u32(counter),
        new Uint8Array(16),
        new Uint8Array([rawId.length >> 8, rawId.length & 255]),
        rawId,
        cose,
      );
      const attestationObject = Bytes.fromHex(Cbor.encode({ fmt: "none", attStmt: {}, authData }) as any);
      const cdj = JSON.stringify({ type: "webauthn.create", challenge: b64u(Bytes.fromHex(challengeHex as any)), origin: over.origin ?? origin, crossOrigin: false });
      return { id: credentialId, clientDataJSON: b64u(Bytes.fromString(cdj)), attestationObject: b64u(attestationObject) };
    },
    /** navigator.credentials.get() response for a challenge (hex). */
    assert(challengeHex: string, over: { origin?: string; rpId?: string; flags?: number; type?: string } = {}) {
      counter += 1;
      const authData = Bytes.concat(Hash.sha256(Bytes.fromString(over.rpId ?? rpId), { as: "Bytes" }), new Uint8Array([over.flags ?? 0x05]), u32(counter));
      const cdj = clientData(over.type ?? "webauthn.get", challengeHex, over.origin ? { origin: over.origin } : {});
      const payload = Bytes.concat(authData, Hash.sha256(Bytes.fromString(cdj), { as: "Bytes" }));
      const sig = P256.sign({ payload, privateKey, hash: true });
      return { credentialId, authenticatorData: b64u(authData), clientDataJSON: b64u(Bytes.fromString(cdj)), signature: Signature.toDerHex(sig as any) };
    },
    /** A complete webauthn-es256 envelope over an object digest. */
    envelope(digest: string, over: Parameters<ReturnType<typeof softPasskey>["assert"]>[1] = {}) {
      const a = this.assert(digest, over);
      return { scheme: "webauthn-es256" as const, signer: passkeyAddress(publicKey), digest, value: a.signature, credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, publicKey };
    },
  };
}
void Hex; void PublicKey;
