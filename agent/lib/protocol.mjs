// Read-side protocol helpers shared by the MCP server, x402 server and scripts. All values are
// raw on-chain integers (USDC 6-decimal) serialized as decimal strings. Every response carries
// chainId, block and contract addresses so the caller can re-check it against the chain.
import { getAddress, keccak256 } from "viem";
import { publicClient, contracts, read, contractEvents } from "./chain.mjs";
import { STATES, OUTCOMES, CHAIN_ID, NETWORK, VALUE_LABEL } from "./config.mjs";

const s = (v) => (typeof v === "bigint" ? v.toString() : v);
const BPS = 10000n;

export function envelope(c, blockNumber) {
  return {
    chainId: CHAIN_ID,
    network: `eip155:${CHAIN_ID}`,
    networkName: NETWORK,
    ...VALUE_LABEL,
    blockNumber: s(blockNumber),
    contracts: {
      escrow: c.escrow.address,
      evaluatorRegistry: c.registry.address,
      token: c.usdc.address,
      arbitrator: c.arbitrator.address,
      identityRegistry: c.identity.address,
      evaluatorAdapter: c.adapter.address,
      depositRouteFactory: c.routeFactory.address,
    },
  };
}

export function configToJson(cfg) {
  return Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, typeof v === "number" || typeof v === "bigint" ? String(v) : v]));
}

export async function evaluatorSnapshot(c, evaluator) {
  const [info, active, available] = await Promise.all([
    read(c.registry, "evaluatorInfo", [evaluator]),
    read(c.registry, "isActive", [evaluator]),
    read(c.registry, "availableExposure", [evaluator]),
  ]);
  return {
    address: getAddress(evaluator),
    active,
    stake: s(info.stake),
    exposure: s(info.exposure),
    availableExposure: s(available),
    openJobs: Number(info.openJobs),
    unbondingEndsAt: s(info.unbondingEndsAt),
    slashedTotal: s(info.slashedTotal),
  };
}

export async function quote({ amount, providerBond = "0", evaluator }) {
  const c = contracts();
  const blockNumber = await publicClient.getBlockNumber();
  const a = BigInt(amount);
  const b = BigInt(providerBond);
  const [q, cfg, regCfg] = await Promise.all([
    read(c.escrow, "quote", [a, b]),
    read(c.escrow, "currentConfig"),
    read(c.registry, "config"),
  ]);
  const aq = await read(c.adapter, "quote", [a]);
  const [fee, evaluatorFee, net, challengeBond, arbitrationFee, instantEligible, configVersion] = q;
  const out = {
    ...envelope(c, blockNumber),
    unit: "USDC base units (6 decimals)",
    amount: s(a),
    providerBond: s(b),
    feeBps: Number(cfg.feeBps),
    feeAtFullPayout: s(fee),
    providerNetAtFullPayout: s(net),
    feeChargedOn: "payout to provider only; 0 on reject/refund",
    evaluatorFeeBps: Number(cfg.evaluatorFeeBps),
    evaluatorFeeAtFullPayout: s(evaluatorFee),
    evaluatorFeeChargedOn: "provider gross on settled Complete/Partial when the verdict stands; 0 on reject, overturn, instant release",
    challengeBond: s(challengeBond),
    arbitrationFee: s(arbitrationFee),
    challengeUpfrontTotal: s(challengeBond + arbitrationFee),
    arbitrationFeeModel: "challenger pays bond + quoted arbitration cost; both held by the contract until the ruling; on a ruling the cost goes to the arbitrator and the losing side reimburses it if the ruling is material; on a stale dispute both are refunded to the challenger",
    instantThreshold: s(cfg.instantThreshold),
    instantBondCoverBps: Number(cfg.instantBondCoverBps),
    instantEligible,
    requiredProviderBondForInstant: a <= cfg.instantThreshold ? s((a * BigInt(cfg.instantBondCoverBps)) / BPS) : null,
    evalWindowSeconds: Number(cfg.evalWindow),
    challengeWindowSeconds: Number(cfg.challengeWindow),
    configVersion: Number(configVersion),
    evaluatorMinStake: s(regCfg.minStake),
    exposureMultiplier: Number(regCfg.exposureMultiplier),
    // E-1a: for ERC-8183 kernel jobs evaluated through the adapter (budget = amount)
    erc8183Adapter: {
      challengeBond: s(aq[0]),
      arbitrationFee: s(aq[1]),
      requiredExpiryDurationSeconds: s(aq[2]),
      minKernelExpiry: s(aq[3]),
      minKernelExpiryRule: "kernel job expiredAt >= assign/accept time + evalWindow + challengeWindow + arbitrationTimeout + expiryMargin; assign and acceptAssignment revert ExpiryTooSoon otherwise",
      configVersion: Number(aq[4]),
    },
  };
  if (evaluator) {
    const ev = await evaluatorSnapshot(c, evaluator);
    out.evaluator = ev;
    out.evaluatorCanTakeAmount = ev.active && BigInt(ev.availableExposure) >= a;
  }
  return out;
}

export async function jobStatus(jobId) {
  const c = contracts();
  const blockNumber = await publicClient.getBlockNumber();
  const id = BigInt(jobId);
  const count = await read(c.escrow, "jobCount");
  if (id === 0n || id > count) return { ...envelope(c, blockNumber), jobId: s(id), exists: false };
  const [j, d] = await Promise.all([read(c.escrow, "getJob", [id]), read(c.escrow, "getDispute", [id])]);
  const cfg = await read(c.escrow, "config", [j.configVersion]);
  const logs = await contractEvents(c.escrow, { fromBlock: BigInt(c.d.deployBlock ?? 0), toBlock: blockNumber, args: { jobId: id } });
  const job = {
    jobId: s(id),
    exists: true,
    state: STATES[j.state],
    outcome: OUTCOMES[j.outcome],
    client: j.client,
    provider: j.provider,
    evaluator: j.evaluator,
    amount: s(j.amount),
    providerBond: s(j.providerBond),
    slashBase: s(j.slashBase),
    payoutBps: Number(j.payoutBps),
    instant: j.instant,
    accepted: j.accepted,
    configVersion: Number(j.configVersion),
    deadline: s(j.deadline),
    submittedAt: s(j.submittedAt),
    verdictAt: s(j.verdictAt),
    disputedAt: s(j.disputedAt),
    verdictDeadline: j.submittedAt > 0n ? s(j.submittedAt + cfg.evalWindow) : null,
    challengeDeadline: j.verdictAt > 0n ? s(j.verdictAt + cfg.challengeWindow) : null,
    specHash: j.specHash,
    deliverableHash: j.deliverableHash,
    reasonHash: j.reasonHash,
    dispute:
      d.challenger === "0x0000000000000000000000000000000000000000"
        ? null
        : { challenger: d.challenger, arbitrator: d.arbitrator, bond: s(d.bond), arbitrationFee: s(d.arbFee), disputeId: s(d.disputeId), reasonHash: d.reasonHash },
  };
  return {
    ...envelope(c, blockNumber),
    ...job,
    evidence: logs.map((l) => ({ event: l.eventName, txHash: l.transactionHash, blockNumber: s(l.blockNumber), logIndex: l.logIndex })),
  };
}

/** Bytecode hash of each deployed contract (keccak256 of eth_getCode). Lets a verifier check the manifest addresses. */
export async function codeHashes(c) {
  const out = {};
  for (const [k, v] of Object.entries(manifestContracts(c))) {
    if (!v.address) continue; // e.g. identityRegistry on networks without one
    const code = await publicClient.getCode({ address: v.address });
    out[k] = code ? keccak256(code) : null;
  }
  return out;
}

/** Contracts listed (with code hashes) in the trust manifest. externalKernel is a test mock and is excluded. */
export const manifestContracts = (c) => ({
  escrow: c.escrow,
  evaluatorRegistry: c.registry,
  token: c.usdc,
  arbitrator: c.arbitrator,
  identityRegistry: c.identity,
  evaluatorAdapter: c.adapter,
  depositRouteFactory: c.routeFactory,
});

/** Adapter (ERC-8183 evaluator) job view. */
export async function adapterJob(id) {
  const { ADAPTER_STATES } = await import("./config.mjs");
  const c = contracts();
  const blockNumber = await publicClient.getBlockNumber();
  const [j, d] = await Promise.all([read(c.adapter, "getJob", [BigInt(id)]), read(c.adapter, "getDispute", [BigInt(id)])]);
  return {
    ...envelope(c, blockNumber),
    id: s(BigInt(id)),
    kernel: j.kernel,
    kernelJobId: s(j.kernelJobId),
    state: ADAPTER_STATES[j.state],
    completes: j.completes,
    payoutBps: Number(j.payoutBps),
    budget: s(j.budget),
    slashBase: s(j.slashBase),
    evaluator: j.evaluator,
    dispute: d.challenger === "0x0000000000000000000000000000000000000000" ? null : { challenger: d.challenger, bond: s(d.bond), arbitrationFee: s(d.arbFee) },
  };
}
