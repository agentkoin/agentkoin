// Builders for the agent-facing artifacts. All content is derived from chain state or repo files;
// nothing is asserted that cannot be re-checked by lib/verify.mjs.
import { readFileSync } from "node:fs";
import path from "node:path";
import { getAddress } from "viem";
import { publicClient, contracts, read } from "./chain.mjs";
import { ROOT, CHAIN_ID, PUBLIC_BASE_URL, NETWORK, NET } from "./config.mjs";
import { configToJson, evaluatorSnapshot, codeHashes, manifestContracts } from "./protocol.mjs";
import { sha256Hex } from "./canonical.mjs";
import { signEip191, signAgentCard, jwksFor } from "./sign.mjs";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

export const URLS = {
  base: PUBLIC_BASE_URL,
  registration: `${PUBLIC_BASE_URL}/.well-known/agent-registration.json`,
  agentCard: `${PUBLIC_BASE_URL}/.well-known/agent-card.json`,
  jwks: `${PUBLIC_BASE_URL}/.well-known/jwks.json`,
  trustManifest: `${PUBLIC_BASE_URL}/.well-known/agentcoin-trust.json`,
  trustManifestSchema: `${PUBLIC_BASE_URL}/schemas/trust-manifest-0.1.json`,
  quote: `${PUBLIC_BASE_URL}/v1/quote`,
  demoResource: `${PUBLIC_BASE_URL}/v1/demo/resource`,
  discovery: `${PUBLIC_BASE_URL}/discovery/resources`,
  mcp: "stdio:node agent/mcp/server.mjs",
};

const LOCAL = NETWORK === "local";
const fileHash = (rel) => ({ path: rel, sha256: sha256Hex(readFileSync(path.join(ROOT, rel))) });

/** Operator-signed, individually verifiable claim about on-chain state at a block. */
export async function attestation(claim, privateKey) {
  return signEip191({ v: "agentcoin-attestation/0.1", chainId: CHAIN_ID, ...claim }, privateKey);
}

export async function buildTrustManifest({ operator, agentId, evaluators }) {
  const c = contracts();
  const blockNumber = await publicClient.getBlockNumber();
  const [adapterCfgVersion, adapterCfg, arbFee, slasherTimelock] = await Promise.all([
    read(c.adapter, "currentConfigVersion"),
    read(c.adapter, "currentConfig"),
    read(c.arbitrator, "arbitrationCost", [0n, 0n]),
    read(c.registry, "slasherTimelock"),
  ]);
  const adapterRequired = await read(c.adapter, "requiredExpiryDuration", [adapterCfgVersion]);
  const [cfgVersion, escrowCfg, regCfg, treasury, arbitrator] = await Promise.all([
    read(c.escrow, "currentConfigVersion"),
    read(c.escrow, "currentConfig"),
    read(c.registry, "config"),
    read(c.escrow, "treasury"),
    read(c.escrow, "arbitrator"),
  ]);
  const hashes = await codeHashes(c);
  const evs = [];
  const atts = [];
  for (const e of evaluators) {
    const snap = await evaluatorSnapshot(c, e);
    evs.push({ ...snap, snapshotBlock: blockNumber.toString() });
    atts.push(
      await attestation({ type: "evaluator-stake", subject: snap.address, contract: c.registry.address, blockNumber: blockNumber.toString(), claim: { stake: snap.stake, active: snap.active, slashedTotal: snap.slashedTotal } }, operator.privateKey),
    );
  }
  for (const [name, codeHash] of Object.entries(hashes)) {
    if (codeHash === undefined) continue;
    const address = manifestContracts(c)[name].address;
    atts.push(await attestation({ type: "contract-code", subject: address, blockNumber: blockNumber.toString(), claim: { name, codeHash } }, operator.privateKey));
  }
  const manifest = {
    $schema: URLS.trustManifestSchema,
    v: "agentcoin-trust/0.1",
    issuer: getAddress(operator.address),
    agent: c.identity.address && agentId != null ? { agentRegistry: `eip155:${CHAIN_ID}:${c.identity.address}`, agentId: String(agentId) } : null,
    chainId: CHAIN_ID,
    network: `eip155:${CHAIN_ID}`,
    issuedAt: new Date().toISOString(),
    snapshotBlock: blockNumber.toString(),
    contracts: {
      escrow: { address: c.escrow.address, codeHash: hashes.escrow },
      evaluatorRegistry: { address: c.registry.address, codeHash: hashes.evaluatorRegistry },
      token: LOCAL
        ? { address: c.usdc.address, codeHash: hashes.token, symbol: "mUSDC", decimals: 6, note: "MockUSDC test token, not Circle USDC" }
        : { address: c.usdc.address, codeHash: hashes.token, symbol: "USDC", decimals: 6, note: "Circle test USDC on Base Sepolia (testnet, no value); proxy contract, codeHash is of the proxy" },
      arbitrator: { address: arbitrator, codeHash: hashes.arbitrator, kind: "MockArbitrator (owner-ruled stub for Kleros/UMA)" },
      ...(c.identity.address ? { identityRegistry: { address: c.identity.address, codeHash: hashes.identityRegistry, kind: "MockIdentityRegistry (ERC-8004 subset, local)" } } : {}),
      evaluatorAdapter: { address: c.adapter.address, codeHash: hashes.evaluatorAdapter, kind: "ERC8183EvaluatorAdapter (staked evaluator for external ERC-8183 kernels)" },
      depositRouteFactory: { address: c.routeFactory.address, codeHash: hashes.depositRouteFactory, kind: "EscrowDepositRouteFactory (x402 exact payTo routes)" },
      treasury,
    },
    fees: {
      feeBps: Number(escrowCfg.feeBps),
      chargedOn: "provider payout (settlement or instant release); 0 on reject or refund",
      evaluatorFeeBps: Number(escrowCfg.evaluatorFeeBps),
      evaluatorFeeChargedOn: "provider gross on settled Complete/Partial when the verdict stands",
      arbitrationFee: arbFee.toString(),
      arbitrationFeeModel: "challenger pays bond + quoted arbitration cost; both held by the contract until the ruling; on a ruling the cost goes to the arbitrator and the losing side reimburses it if the ruling is material; on a stale dispute both are refunded to the challenger",
      buyerBond: "none",
    },
    escrowConfig: { version: Number(cfgVersion), ...configToJson(escrowCfg) },
    adapterConfig: { version: Number(adapterCfgVersion), ...configToJson(adapterCfg), requiredExpiryDuration: adapterRequired.toString() },
    registryConfig: { ...configToJson(regCfg), slasherTimelockSeconds: slasherTimelock.toString() },
    evaluators: evs,
    sla: { quoteP95Ms: null, note: "not measured" },
    disputeRules: [fileHash("specs/SPEC-v0.md"), fileHash("docs/ASSUMPTIONS.md")],
    audits: [],
    attestations: atts,
    endpoints: { agentRegistration: URLS.registration, agentCard: URLS.agentCard, quote: URLS.quote, mcp: URLS.mcp },
    limitations: [
      LOCAL ? "local Anvil prototype (chainId 31337); not deployed to any public network" : `${NET.name} (chainId ${CHAIN_ID}) TESTNET deployment only; no mainnet deployment; test USDC has no value`,
      ...(LOCAL ? [] : ["no ERC-8004 identity registry on this network", "endpoints (x402, A2A, MCP) run locally on 127.0.0.1 only; not hosted", "single keeper (k=1, deployer)"]),
      "contracts unaudited",
      "arbitrator is an owner-controlled mock",
      "throwaway operator key",
    ],
  };
  return signEip191(manifest, operator.privateKey);
}

export function buildRegistration({ agentId }) {
  const c = contracts();
  const label = LOCAL ? "local prototype" : `${NETWORK} testnet`;
  const where = LOCAL ? "Local Anvil (31337) prototype" : `${NET.name} (${CHAIN_ID}) testnet deployment; endpoints local-only (127.0.0.1)`;
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: `AgentCoin Evaluator Escrow (${label})`,
    description: `USDC escrow for agent jobs with a staked evaluator. Verdicts: complete, reject, partial. Challengeable within a window; wrong or missed verdicts slash evaluator stake. Fee 1% of provider payout. ${where}, unaudited.`,
    services: [
      { name: "A2A", endpoint: URLS.agentCard, version: "1.0" },
      { name: "MCP", endpoint: URLS.mcp, version: LATEST_PROTOCOL_VERSION },
      { name: "x402", endpoint: URLS.quote, version: "2" },
      { name: "trust-manifest", endpoint: URLS.trustManifest, version: "agentcoin-trust/0.1" },
    ],
    x402Support: true,
    active: true,
    registrations: c.identity.address && agentId != null ? [{ agentId: Number(agentId), agentRegistry: `eip155:${CHAIN_ID}:${c.identity.address}` }] : [],
    supportedTrust: ["crypto-economic", "reputation"],
  };
}

export function buildAgentCard() {
  const skill = (id, name, description, tags, extra = {}) => ({ id, name, description, tags, inputModes: ["application/json"], outputModes: ["application/json"], ...extra });
  const label = LOCAL ? "local prototype" : `${NETWORK} testnet`;
  const where = LOCAL ? "Local Anvil (31337) prototype" : `${NET.name} (${CHAIN_ID}) testnet; endpoints local-only (127.0.0.1)`;
  return {
    name: `AgentCoin Evaluator Escrow (${label})`,
    description: `USDC escrow for agent jobs with a staked evaluator. Outputs are JSON with chainId, contract addresses and tx hashes. ${where}, unaudited.`,
    supportedInterfaces: [{ url: `${URLS.base}/a2a/v1`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }],
    provider: { organization: `AgentCoin (${label})`, url: URLS.base },
    version: "0.1.0",
    documentationUrl: `${URLS.base}/docs/interface.json`,
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      skill("quote", "Quote", "Fee, challenge bond, instant-release eligibility and evaluator capacity for an amount. USDC 6-decimal integer strings.", ["escrow", "quote", "usdc"]),
      skill("get_job_status", "Job status", "Job state, outcome, deadlines and event tx hashes for a jobId.", ["escrow", "status"]),
      skill("get_evaluator_reputation", "Evaluator reputation", "Raw counts (verdicts, disputes lost, missed verdicts, slashes), stake and volume with tx-hash evidence.", ["reputation", "evaluator"]),
      skill("verify_attestation", "Verify attestation", "Check signature and on-chain claims of a trust manifest, attestation, agent card or registration.", ["verification", "attestation"]),
    ],
  };
}

export const cardKid = (operator) => `did:pkh:eip155:${CHAIN_ID}:${getAddress(operator.address)}#secp256k1`;
export const signCard = (card, operator) => signAgentCard(card, operator.privateKey, cardKid(operator), { jku: URLS.jwks });
export const buildJwks = (operator) => jwksFor(operator.privateKey, cardKid(operator));
