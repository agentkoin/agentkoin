// Side-effect-free network profile (no file or RPC access), shared by config.mjs and the pure modules
// (exchange/, router/, service/site, lib/pages) that label their JSON. AGENTCOIN_NETWORK selects:
//   local | base-sepolia (testnets; labels unchanged) | base (Base mainnet, chainId 8453, real USDC).
// publicChainId / x402Network / explorer are what public JSON and pages show. local keeps the Base Sepolia
// labels it has always shown (byte-identical testnet/local output).
export const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // Circle USDC on Base
export const NETWORK_PROFILES = Object.freeze({
  local: Object.freeze({ chainId: 31337, publicChainId: 84532, x402Network: "eip155:84532", explorer: "https://sepolia.basescan.org", testnet: true }),
  "base-sepolia": Object.freeze({ chainId: 84532, publicChainId: 84532, x402Network: "eip155:84532", explorer: "https://sepolia.basescan.org", testnet: true }),
  base: Object.freeze({ chainId: 8453, publicChainId: 8453, x402Network: "eip155:8453", explorer: "https://basescan.org", testnet: false }),
});

export function resolveNetwork(name = process.env.AGENTCOIN_NETWORK ?? "local") {
  const p = NETWORK_PROFILES[name];
  if (!p) throw new Error(`unknown AGENTCOIN_NETWORK ${name}; expected ${Object.keys(NETWORK_PROFILES).join(" | ")}`);
  return { name, ...p };
}

export const PROFILE = resolveNetwork();
/** true on local and base-sepolia, false only on base. Used for every `testnet` flag (realValue = !TESTNET). */
export const TESTNET = PROFILE.testnet;
export const X402_NETWORK = PROFILE.x402Network;
export const PUBLIC_CHAIN_ID = PROFILE.publicChainId;
export const EXPLORER = PROFILE.explorer;

const ADDR = /^0x[0-9a-fA-F]{40}$/;
/**
 * Exchange buyer-fee recipient. Testnets/local: unchanged behaviour (explicit option, else a well-formed
 * AGENTCOIN_EXCHANGE_FEE_RECIPIENT, else the operator signer, else null). base: the env/option is REQUIRED,
 * must be a well-formed address and must not be the operator signer (no silent fallback); throws otherwise.
 */
export function resolveExchangeFeeRecipient({ network = PROFILE.name, option, env = process.env, operatorAddress = null } = {}) {
  const fromEnv = ADDR.test(String(env.AGENTCOIN_EXCHANGE_FEE_RECIPIENT ?? "")) ? env.AGENTCOIN_EXCHANGE_FEE_RECIPIENT : undefined;
  if (network !== "base") return option ?? (fromEnv ?? (operatorAddress ?? null));
  const r = option ?? env.AGENTCOIN_EXCHANGE_FEE_RECIPIENT;
  if (!r) throw new Error("AGENTCOIN_NETWORK=base: AGENTCOIN_EXCHANGE_FEE_RECIPIENT is required (the fee Safe); refusing to start");
  if (!ADDR.test(String(r))) throw new Error("AGENTCOIN_NETWORK=base: AGENTCOIN_EXCHANGE_FEE_RECIPIENT is not an address; refusing to start");
  if (operatorAddress && String(r).toLowerCase() === String(operatorAddress).toLowerCase()) {
    throw new Error("AGENTCOIN_NETWORK=base: AGENTCOIN_EXCHANGE_FEE_RECIPIENT must not be the operator signer; refusing to start");
  }
  return r;
}
