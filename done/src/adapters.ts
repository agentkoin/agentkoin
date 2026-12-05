// Rail adapters: map a rail-neutral done-mandate/v1 to a rail-specific request the principal signs in their own wallet
// or account. Base SpendPermission is implemented (unsigned typed data only; nothing is sent, no contract is called).
// AP2, Stripe and card-network mandates are slots that return status "not-implemented".
import { getAddress, hexToBigInt, type Hex } from "viem";
import { mandateId, type Mandate, type Rail } from "./mandate.ts";

/** Coinbase SpendPermissionManager (same address on Base and Base Sepolia, per github.com/coinbase/spend-permissions README). */
export const SPEND_PERMISSION_MANAGER = "0xf85210B21cC50302F477BA56686d2019dC9b67Ad";
export const USDC_BY_CHAIN: Record<number, string> = {
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Circle USDC, Base (agent/lib/network.mjs BASE_MAINNET_USDC)
  84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Circle USDC, Base Sepolia
};
export const SPEND_PERMISSION_TYPES = {
  SpendPermission: [
    { name: "account", type: "address" },
    { name: "spender", type: "address" },
    { name: "token", type: "address" },
    { name: "allowance", type: "uint160" },
    { name: "period", type: "uint48" },
    { name: "start", type: "uint48" },
    { name: "end", type: "uint48" },
    { name: "salt", type: "uint256" },
    { name: "extraData", type: "bytes" },
  ],
} as const;

export type AdapterResult =
  | { rail: Rail; status: "ok"; kind: string; request: unknown; notes: string[] }
  | { rail: Rail; status: "not-implemented" | "rail-not-in-mandate" | "unsupported-chain"; notes: string[] };

/**
 * Base SpendPermission request for wallet-side enforcement: account = principal, spender = agent, token = USDC,
 * allowance = maxTotal over one period spanning the mandate window, salt = nonce, extraData = mandateId.
 * maxPerOrder, payee/skill lists and always-ask rules are NOT enforceable by a SpendPermission; they stay with check_mandate.
 */
export function exportBaseSpendPermission(m: Mandate): AdapterResult {
  if (!m.rails.includes("base-spend-permission")) return { rail: "base-spend-permission", status: "rail-not-in-mandate", notes: [] };
  const token = USDC_BY_CHAIN[m.chainId];
  if (!token) return { rail: "base-spend-permission", status: "unsupported-chain", notes: [`chainId ${m.chainId} has no USDC address configured`] };
  const id = mandateId(m);
  const message = {
    account: getAddress(m.principal),
    spender: getAddress(m.agent),
    token: getAddress(token),
    allowance: m.maxTotal,
    period: m.expiresAt - m.notBefore,
    start: m.notBefore,
    end: m.expiresAt,
    salt: hexToBigInt(m.nonce as Hex).toString(),
    extraData: id,
  };
  return {
    rail: "base-spend-permission",
    status: "ok",
    kind: "eip712-typed-data",
    request: {
      domain: { name: "Spend Permission Manager", version: "1", chainId: m.chainId, verifyingContract: SPEND_PERMISSION_MANAGER },
      types: SPEND_PERMISSION_TYPES,
      primaryType: "SpendPermission",
      message,
    },
    notes: [
      "enforced-by-wallet: total allowance and time window only",
      "not-enforced-by-wallet: maxPerOrder, maxOpenOrders, allowedPayees, allowedSkills, alwaysAsk, humanSignoff",
      "requires-smart-wallet: account must be a Coinbase Smart Wallet with SpendPermissionManager as an owner",
    ],
  };
}

const STUB = (rail: Rail): AdapterResult => ({ rail, status: "not-implemented", notes: ["slot reserved in done-mandate/v1; no adapter in M1"] });

export const ADAPTERS: Record<Rail, (m: Mandate) => AdapterResult> = {
  agentkoin: (m) => ({ rail: "agentkoin", status: "ok", kind: "done-mandate/v1", request: { mandateId: mandateId(m) }, notes: ["enforced-by: check_mandate on AgentKoin Exchange actions (M3 binding)"] }),
  "base-spend-permission": exportBaseSpendPermission,
  ap2: () => STUB("ap2"),
  stripe: () => STUB("stripe"),
  "card-network": () => STUB("card-network"),
};

export function exportForRail(m: Mandate, rail: Rail): AdapterResult {
  const f = ADAPTERS[rail];
  if (!f) throw new Error(`unknown rail ${rail}`);
  return f(m);
}
