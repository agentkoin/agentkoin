// LOCAL ONLY configuration. Refuses any RPC that is not loopback and any chain that is not Anvil (31337).
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const AGENT_DIR = path.join(ROOT, "agent");
export const LOCAL_CHAIN_ID = 31337;
export const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";

export function assertLocalRpc(url = RPC_URL) {
  const u = new URL(url);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname)) {
    throw new Error(`LOCAL ONLY: refusing non-loopback RPC ${url}`);
  }
}
assertLocalRpc();

export function loadDeployment() {
  const p = path.join(ROOT, "deployments", "local.json");
  if (!existsSync(p)) throw new Error(`missing ${p}: run the local deploy first (see README)`);
  const d = JSON.parse(readFileSync(p, "utf8"));
  if (Number(d.chainId) !== LOCAL_CHAIN_ID) throw new Error(`LOCAL ONLY: deployment chainId ${d.chainId} != 31337`);
  return d;
}

function abiOf(file, name) {
  const p = path.join(ROOT, "out", file, `${name}.json`);
  return JSON.parse(readFileSync(p, "utf8")).abi;
}

export const ABI = {
  escrow: abiOf("JobEscrow.sol", "JobEscrow"),
  registry: abiOf("EvaluatorRegistry.sol", "EvaluatorRegistry"),
  usdc: abiOf("MockUSDC.sol", "MockUSDC"),
  arbitrator: abiOf("MockArbitrator.sol", "MockArbitrator"),
  identity: abiOf("MockIdentityRegistry.sol", "MockIdentityRegistry"),
};

// Enum orderings mirror src/JobEscrow.sol.
export const STATES = ["None", "Open", "Funded", "Submitted", "Completed", "Rejected", "Partial", "Disputed", "Settled", "Expired", "Cancelled"];
export const OUTCOMES = ["None", "Complete", "Reject", "Partial"];

// Well-known public Anvil dev keys (deterministic mnemonic "test test ... junk"). Local only; never fund on a real network.
export const ANVIL_KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  client: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  provider: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  evaluator: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
};

export const PUBLIC_BASE_URL = process.env.AGENTCOIN_BASE_URL ?? "http://127.0.0.1:4020";
