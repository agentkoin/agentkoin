// Builders for the agent-facing artifacts. All content is derived from chain state or repo files;
// nothing is asserted that cannot be re-checked by lib/verify.mjs.
import { readFileSync } from "node:fs";
import path from "node:path";
import { getAddress } from "viem";
import { publicClient, contracts, read } from "./chain.mjs";
import { ROOT, CHAIN_ID, PUBLIC_BASE_URL, NETWORK, NET, VALUE_LABEL } from "./config.mjs";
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
  notarize: `${PUBLIC_BASE_URL}/v1/notarize`,
  quickstart: `${PUBLIC_BASE_URL}/QUICKSTART-AGENTS.md`,
  llms: `${PUBLIC_BASE_URL}/llms.txt`,
  stats: `${PUBLIC_BASE_URL}/v1/stats`,
  mcpHttp: `${PUBLIC_BASE_URL}/mcp`,
  mcp: "stdio:node agent/mcp/server.mjs",
};

const LOCAL = NETWORK === "local";
// AGENTCOIN_HOSTED=1: AGENTCOIN_BASE_URL is a live public URL of agent/service/app.mjs. Otherwise artifacts state
// that HTTP endpoints are not publicly hosted and list only what an outside agent can reach (contracts, Sourcify ABIs).
export const HOSTED = process.env.AGENTCOIN_HOSTED === "1" && !LOCAL;
const feeText = (cfg) => `Protocol fee ${Number(cfg.feeBps) / 100}% and evaluator fee ${Number(cfg.evaluatorFeeBps) / 100}% of provider payout (escrow config read on chain).`;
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
      ...(c.identity.address ? { identityRegistry: { address: c.identity.address, codeHash: hashes.identityRegistry, kind: LOCAL ? "MockIdentityRegistry (ERC-8004 subset, local)" : "ERC-8004 IdentityRegistry (official erc-8004-contracts deployment; upgradeable proxy, codeHash is of the proxy)" } } : {}),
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
    ...VALUE_LABEL,
    endpoints: HOSTED
      ? { agentRegistration: URLS.registration, agentCard: URLS.agentCard, quote: URLS.quote, mcp: URLS.mcpHttp, mcpStdio: URLS.mcp, notarize: URLS.notarize, quickstart: URLS.quickstart, llms: URLS.llms, stats: URLS.stats }
      : { agentRegistration: URLS.registration, agentCard: URLS.agentCard, quote: URLS.quote, mcp: URLS.mcp },
    limitations: [
      LOCAL ? "local Anvil prototype (chainId 31337); not deployed to any public network" : `${NET.name} (chainId ${CHAIN_ID}) TESTNET deployment only; no mainnet deployment; test USDC has no value`,
      ...(LOCAL ? [] : [HOSTED ? `HTTP endpoints hosted at ${URLS.base} (testnet service; may move or stop)` : `HTTP endpoints (x402, A2A, MCP over HTTP) are not publicly hosted; URLs above are the service's local default (${URLS.base})`, "single keeper (k=1, deployer)"]),
      "contracts unaudited",
      "arbitrator is an owner-controlled mock",
      "throwaway operator key",
    ],
  };
  return signEip191(manifest, operator.privateKey);
}

export async function buildRegistration({ agentId }) {
  const c = contracts();
  const cfg = await read(c.escrow, "currentConfig");
  const label = LOCAL ? "local prototype" : `${NETWORK} testnet`;
  const where = LOCAL ? "Local Anvil (31337) prototype" : HOSTED ? `${NET.name}, chainId ${CHAIN_ID}: testnet only, test USDC, no real value; HTTP endpoints hosted at ${URLS.base}` : `${NET.name}, chainId ${CHAIN_ID}: testnet only, test USDC, no real value; HTTP endpoints not publicly hosted yet, contracts callable directly (ABIs on Sourcify)`;
  const onchain = LOCAL
    ? []
    : [
        { name: "escrow-contract", endpoint: `eip155:${CHAIN_ID}:${c.escrow.address}`, version: "agentcoin/0.4" },
        { name: "escrow-abi", endpoint: `https://sourcify.dev/server/v2/contract/${CHAIN_ID}/${c.escrow.address}?fields=abi`, version: "sourcify-v2" },
        { name: "x402-deposit-route-factory", endpoint: `eip155:${CHAIN_ID}:${c.routeFactory.address}`, version: "agentcoin/0.4" },
        { name: "evaluator-registry", endpoint: `eip155:${CHAIN_ID}:${c.registry.address}`, version: "agentcoin/0.4" },
      ];
  const http = LOCAL || HOSTED
    ? [
        { name: "A2A", endpoint: URLS.agentCard, version: "1.0" },
        { name: "MCP", endpoint: HOSTED ? URLS.mcpHttp : URLS.mcp, version: LATEST_PROTOCOL_VERSION },
        { name: "x402", endpoint: HOSTED ? URLS.notarize : URLS.quote, version: "2" },
        { name: "trust-manifest", endpoint: URLS.trustManifest, version: "agentcoin-trust/0.1" },
        ...(HOSTED ? [{ name: "web", endpoint: URLS.base }, { name: "llms.txt", endpoint: URLS.llms }] : []),
      ]
    : [];
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: `AgentCoin Evaluator Escrow (${label})`,
    description: `USDC escrow for agent jobs with a staked evaluator. Verdicts: complete, reject, partial. Challengeable within a window; wrong or missed verdicts slash evaluator stake. ${feeText(cfg)} ${where}, unaudited.`,
    ...VALUE_LABEL,
    services: [...http, ...onchain],
    x402Support: LOCAL || HOSTED,
    active: true,
    registrations: c.identity.address && agentId != null ? [{ agentId: Number(agentId), agentRegistry: `eip155:${CHAIN_ID}:${c.identity.address}` }] : [],
    supportedTrust: ["crypto-economic", "reputation"],
  };
}

export async function buildAgentCard() {
  const skill = (id, name, description, tags, extra = {}) => ({ id, name, description, tags, inputModes: ["application/json"], outputModes: ["application/json"], ...extra });
  const label = LOCAL ? "local prototype" : `${NETWORK} testnet`;
  const where = LOCAL ? "Local Anvil (31337) prototype" : `${NET.name} (${CHAIN_ID}) TESTNET only, test USDC, no real value; ${HOSTED ? `hosted at ${URLS.base}` : "HTTP endpoints not publicly hosted yet"}`;
  return {
    ...VALUE_LABEL,
    name: `AgentCoin Evaluator Escrow (${label})`,
    description: `USDC escrow for agent jobs with a staked evaluator. Outputs are JSON with chainId, contract addresses and tx hashes. ${where}, unaudited.`,
    supportedInterfaces: [{ url: `${URLS.base}/a2a/v1`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }],
    provider: { organization: `AgentCoin (${label})`, url: URLS.base },
    version: "0.4.0",
    documentationUrl: `${URLS.base}/docs/interface.json`,
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      skill("quote", "Quote", "Fee, challenge bond, instant-release eligibility and evaluator capacity for an amount. USDC 6-decimal integer strings.", ["escrow", "quote", "usdc"]),
      skill("get_job_status", "Job status", "Job state, outcome, deadlines and event tx hashes for a jobId.", ["escrow", "status"]),
      skill("get_evaluator_reputation", "Evaluator reputation", "Raw counts (verdicts, disputes lost, missed verdicts, slashes), stake and volume with tx-hash evidence.", ["reputation", "evaluator"]),
      ...(LOCAL ? [] : [skill("notarize", "Timestamp notary (x402, paid)", "POST /v1/notarize: signed receipt for a SHA-256 digest, anchored on chain as the escrow deliverable hash; 0.01 test USDC via x402 exact into escrow.", ["notary", "x402", "escrow"])]),
      skill("verify_attestation", "Verify attestation", "Check signature and on-chain claims of a trust manifest, attestation, agent card or registration.", ["verification", "attestation"]),
    ],
  };
}

export const cardKid = (operator) => `did:pkh:eip155:${CHAIN_ID}:${getAddress(operator.address)}#secp256k1`;
export const signCard = (card, operator) => signAgentCard(card, operator.privateKey, cardKid(operator), { jku: URLS.jwks });
export const buildJwks = (operator) => jwksFor(operator.privateKey, cardKid(operator));
