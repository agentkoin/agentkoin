// EIP-712 typed data for the Done permission objects (agentkoin-done-mandate/v1, -signoff/v1, -revocation/v1).
// Domain follows the Exchange pattern (agent/exchange/exchange.mjs LISTING_DOMAIN): { name, version, chainId }, no
// verifyingContract, because nothing here is enforced by a contract. Every readable field is a typed field so a wallet
// shows real values. Verification is offline for EOAs; smart-contract wallets (ERC-1271 / ERC-6492) need an injected
// verifier because done/ contains no network code.
import { getAddress, hashTypedData, recoverTypedDataAddress, type Hex } from "viem";
import { privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { verifyWebAuthnDigest, type WebAuthnOptions } from "./webauthn.ts";

export const DONE_DOMAIN_NAME = "AgentKoin Done";
export const DONE_DOMAIN_VERSION = "1";
export const SUPPORTED_CHAIN_IDS = [8453, 84532, 31337] as const;
export const ZERO_BYTES32 = ("0x" + "0".repeat(64)) as Hex;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export function doneDomain(chainId: number) {
  return { name: DONE_DOMAIN_NAME, version: DONE_DOMAIN_VERSION, chainId } as const;
}

export const DONE_TYPES = {
  DoneMandate: [
    { name: "principal", type: "address" },
    { name: "passkeyId", type: "bytes32" },
    { name: "agent", type: "address" },
    { name: "agentErc8004Id", type: "string" },
    { name: "intent", type: "string" },
    { name: "checklistHash", type: "bytes32" },
    { name: "asset", type: "string" },
    { name: "maxPerOrder", type: "uint256" },
    { name: "maxTotal", type: "uint256" },
    { name: "maxOpenOrders", type: "uint32" },
    { name: "allowedPayees", type: "address[]" },
    { name: "allowedSkills", type: "string[]" },
    { name: "alwaysAsk", type: "string[]" },
    { name: "rails", type: "string[]" },
    { name: "humanSignoff", type: "bool" },
    { name: "signoffWindowSeconds", type: "uint32" },
    { name: "onNoResponse", type: "string" },
    { name: "notBefore", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
  DoneSignoff: [
    { name: "principal", type: "address" },
    { name: "mandateId", type: "bytes32" },
    { name: "checklistHash", type: "bytes32" },
    { name: "proofId", type: "bytes32" },
    { name: "orderId", type: "string" },
    { name: "jobId", type: "string" },
    { name: "escrow", type: "address" },
    { name: "decision", type: "string" },
    { name: "payoutBps", type: "uint16" },
    { name: "note", type: "string" },
    { name: "requestedAt", type: "uint64" },
    { name: "decidedAt", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
  DoneRevocation: [
    { name: "principal", type: "address" },
    { name: "scope", type: "string" },
    { name: "mandateId", type: "bytes32" },
    { name: "revokedAt", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
  // M2b: a principal's loaded permission rules, signed once as a set (rulesHash = sha256 of the RFC 8785 rules array)
  DonePermissionSet: [
    { name: "principal", type: "address" },
    { name: "rulesHash", type: "bytes32" },
    { name: "ruleCount", type: "uint32" },
    { name: "issuedAt", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
  // AD-078: a person's signed answer to one pending approval (tool calls); actionHash = keccak256(RFC 8785 action)
  DoneApprovalDecision: [
    { name: "principal", type: "address" },
    { name: "approvalId", type: "string" },
    { name: "agent", type: "address" },
    { name: "actionHash", type: "bytes32" },
    { name: "summary", type: "string" },
    { name: "decision", type: "string" },
    { name: "note", type: "string" },
    { name: "requestedAt", type: "uint64" },
    { name: "decidedAt", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
  // AD-079: "approve and always allow" in one signature: the decision plus the id (EIP-712 digest) of the new permission set
  DoneApprovalDecisionWithRules: [
    { name: "principal", type: "address" },
    { name: "approvalId", type: "string" },
    { name: "agent", type: "address" },
    { name: "actionHash", type: "bytes32" },
    { name: "summary", type: "string" },
    { name: "decision", type: "string" },
    { name: "note", type: "string" },
    { name: "requestedAt", type: "uint64" },
    { name: "decidedAt", type: "uint64" },
    { name: "nonce", type: "bytes32" },
    { name: "permissionSetId", type: "bytes32" },
  ],
} as const;

export type DonePrimaryType = keyof typeof DONE_TYPES;

/**
 * Signer-type slot. "eip712" = EOA signature over the typed digest (verified offline). "erc1271" = smart-contract wallet
 * (for example Coinbase Smart Wallet with a passkey owner); verified only through an injected verifier, typically viem
 * publicClient.verifyTypedData, which also handles ERC-6492 for wallets not deployed yet. "webauthn-es256" = raw passkey
 * principal (M2b): the passkey signs the digest as its WebAuthn challenge; verified offline (see webauthn.ts).
 */
export type SignatureScheme = "eip712" | "erc1271" | "webauthn-es256";
export const SIGNATURE_SCHEMES: readonly SignatureScheme[] = ["eip712", "erc1271", "webauthn-es256"];

export interface TypedSignature {
  scheme: SignatureScheme;
  signer: string;
  /** EIP-712 digest of the typed struct (0x + 32 bytes). Also the object id. */
  digest: string;
  /** Hex signature. eip712: 65-byte r,s,v. erc1271: wallet-specific bytes (may be ERC-6492 wrapped). */
  value: string;
  /** webauthn-es256 only. base64url fields; value is the DER signature hex; publicKey is 0x04 || x || y. */
  credentialId?: string;
  authenticatorData?: string;
  clientDataJSON?: string;
  publicKey?: string;
}

/** Injected verifier for smart-contract wallets. Must return true only if the wallet accepts the signature. */
export type TypedDataVerifier = (args: {
  address: Hex;
  domain: ReturnType<typeof doneDomain>;
  types: typeof DONE_TYPES;
  primaryType: DonePrimaryType;
  message: Record<string, unknown>;
  signature: Hex;
}) => Promise<boolean>;

export type Signer = { privateKey: Hex } | { account: LocalAccount };

export function accountOf(s: Signer): LocalAccount {
  if (s && "account" in s && s.account) return s.account;
  if (s && "privateKey" in s && s.privateKey) return privateKeyToAccount(s.privateKey);
  throw new Error("a privateKey or a local account is required to sign");
}

export function typedDigest(primaryType: DonePrimaryType, chainId: number, message: Record<string, unknown>): Hex {
  return hashTypedData({ domain: doneDomain(chainId), types: DONE_TYPES, primaryType, message } as any);
}

export async function signTyped(primaryType: DonePrimaryType, chainId: number, message: Record<string, unknown>, signer: Signer): Promise<TypedSignature> {
  const account = accountOf(signer);
  if (!account.signTypedData) throw new Error("account cannot sign typed data");
  const value = await account.signTypedData({ domain: doneDomain(chainId), types: DONE_TYPES, primaryType, message } as any);
  return { scheme: "eip712", signer: account.address, digest: typedDigest(primaryType, chainId, message), value };
}

export interface SigCheck { ok: boolean; signer?: string; reason?: string }

const SECP256K1_N_DIV_2 = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Checks a typed signature against an expected signer. Recomputes the digest from the message (never trusts the
 * envelope's digest), rejects high-s (malleable) EOA signatures, and fails closed for schemes it cannot check.
 */
export async function verifyTyped(
  primaryType: DonePrimaryType,
  chainId: number,
  message: Record<string, unknown>,
  sig: TypedSignature | undefined,
  expectedSigner: string,
  opts: { verifier?: TypedDataVerifier; webauthn?: WebAuthnOptions } = {},
): Promise<SigCheck> {
  if (!sig || typeof sig !== "object") return { ok: false, reason: "signature-missing" };
  if (!SIGNATURE_SCHEMES.includes(sig.scheme)) return { ok: false, reason: "signature-scheme-unknown" };
  let expected: string;
  try {
    expected = getAddress(expectedSigner);
  } catch {
    return { ok: false, reason: "principal-not-address" };
  }
  let digest: Hex;
  try {
    digest = typedDigest(primaryType, chainId, message);
  } catch (e: any) {
    return { ok: false, reason: "message-not-encodable" };
  }
  if (typeof sig.digest !== "string" || sig.digest.toLowerCase() !== digest.toLowerCase()) return { ok: false, reason: "digest-mismatch" };
  let sigSigner: string;
  try {
    sigSigner = getAddress(sig.signer);
  } catch {
    return { ok: false, reason: "signature-signer-not-address" };
  }
  if (sigSigner !== expected) return { ok: false, reason: "signer-not-principal" };
  if (typeof sig.value !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig.value)) return { ok: false, reason: "signature-value-not-hex" };
  if (sig.scheme === "webauthn-es256") {
    const w = verifyWebAuthnDigest(digest, sig, expected, opts.webauthn);
    return w.ok ? { ok: true, signer: expected } : { ok: false, reason: w.reason };
  }
  if (sig.scheme === "erc1271") {
    if (!opts.verifier) return { ok: false, reason: "erc1271-verifier-required" };
    const ok = await opts.verifier({ address: expected as Hex, domain: doneDomain(chainId), types: DONE_TYPES, primaryType, message, signature: sig.value as Hex }).catch(() => false);
    return ok ? { ok: true, signer: expected } : { ok: false, reason: "erc1271-rejected" };
  }
  // eip712 (EOA)
  if (sig.value.length !== 132) return { ok: false, reason: "signature-length" };
  const s = BigInt("0x" + sig.value.slice(66, 130));
  if (s > SECP256K1_N_DIV_2) return { ok: false, reason: "signature-high-s" };
  let recovered: string;
  try {
    recovered = await recoverTypedDataAddress({ domain: doneDomain(chainId), types: DONE_TYPES, primaryType, message, signature: sig.value as Hex } as any);
  } catch {
    return { ok: false, reason: "signature-invalid" };
  }
  if (getAddress(recovered) !== expected) return { ok: false, reason: "signature-invalid" };
  return { ok: true, signer: expected };
}
