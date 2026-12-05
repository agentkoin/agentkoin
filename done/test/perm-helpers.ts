// Throwaway test keys only (never funded, never used outside tests).
import { privateKeyToAccount } from "viem/accounts";
import { MANDATE_VERSION, type MandateBody } from "../src/index.ts";

export const PRINCIPAL = privateKeyToAccount(("0x" + "11".repeat(32)) as `0x${string}`);
export const AGENT = privateKeyToAccount(("0x" + "22".repeat(32)) as `0x${string}`);
export const OTHER = privateKeyToAccount(("0x" + "33".repeat(32)) as `0x${string}`);
export const ISSUER = privateKeyToAccount(("0x" + "44".repeat(32)) as `0x${string}`);
export const SELLER = "0x00000000000000000000000000000000000000a1";
export const SELLER2 = "0x00000000000000000000000000000000000000b2";
export const T0 = 1_780_000_000;
export const CK = ("0x" + "cd".repeat(32)) as `0x${string}`;

export function body(over: Partial<MandateBody> = {}): MandateBody {
  return {
    v: MANDATE_VERSION,
    chainId: 84532,
    principal: PRINCIPAL.address,
    passkeyId: null,
    agent: AGENT.address,
    agentErc8004Id: null,
    intent: "Write a 2-page market report",
    checklistHash: CK,
    asset: "USDC",
    maxPerOrder: "1000000",
    maxTotal: "5000000",
    maxOpenOrders: 2,
    allowedPayees: [],
    allowedSkills: [],
    alwaysAsk: ["new-payee", "payment-over-half-total", "publish"],
    rails: ["agentkoin", "base-spend-permission"],
    humanSignoff: true,
    signoffWindowSeconds: 86400,
    onNoResponse: "reject",
    notBefore: T0,
    expiresAt: T0 + 86400,
    nonce: ("0x" + "ab".repeat(32)) as string,
    ...over,
  } as MandateBody;
}
