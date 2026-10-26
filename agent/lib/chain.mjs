import { createPublicClient, createWalletClient, http, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { RPC_URL, LOCAL_CHAIN_ID, loadDeployment, ABI } from "./config.mjs";

export const anvil = defineChain({
  id: LOCAL_CHAIN_ID,
  name: "Anvil (local)",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
});

// cacheTime 0: getBlockNumber must not return a cached (stale) head; indexer toBlock depends on it.
export const publicClient = createPublicClient({ chain: anvil, transport: http(RPC_URL), cacheTime: 0 });

export async function assertChain() {
  const id = await publicClient.getChainId();
  if (id !== LOCAL_CHAIN_ID) throw new Error(`LOCAL ONLY: connected chainId ${id} != 31337`);
  return id;
}

export function wallet(privateKey) {
  const account = privateKeyToAccount(privateKey);
  return createWalletClient({ account, chain: anvil, transport: http(RPC_URL) });
}

export function contracts() {
  const d = loadDeployment();
  return {
    d,
    escrow: { address: d.escrow, abi: ABI.escrow },
    registry: { address: d.registry, abi: ABI.registry },
    usdc: { address: d.usdc, abi: ABI.usdc },
    arbitrator: { address: d.arbitrator, abi: ABI.arbitrator },
    identity: { address: d.identityRegistry, abi: ABI.identity },
    adapter: { address: d.adapter, abi: ABI.adapter },
    kernel: { address: d.externalKernel, abi: ABI.kernel },
    routeFactory: { address: d.depositRouteFactory, abi: ABI.routeFactory },
    vault: { address: d.recoveryVault, abi: ABI.vault },
  };
}

/** Send a contract write and wait for the receipt. Throws on revert. */
export async function send(w, c, functionName, args = []) {
  const { request } = await publicClient.simulateContract({ ...c, functionName, args, account: w.account });
  const hash = await w.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
  return { hash, receipt };
}

export const read = (c, functionName, args = []) => publicClient.readContract({ ...c, functionName, args });

/** Local-only time travel helper (Anvil RPC). */
export async function increaseTime(seconds) {
  await publicClient.request({ method: "evm_increaseTime", params: [seconds] });
  await publicClient.request({ method: "evm_mine", params: [] });
}

/** Local-only: mine n empty blocks (Anvil RPC), e.g. to reach the keeper confirmation depth. */
export async function mine(n = 1) {
  for (let i = 0; i < n; i++) await publicClient.request({ method: "evm_mine", params: [] });
}

export const usdc6 = (n) => BigInt(Math.round(n * 1e6));
export const fmt6 = (v) => (Number(v) / 1e6).toFixed(6);
