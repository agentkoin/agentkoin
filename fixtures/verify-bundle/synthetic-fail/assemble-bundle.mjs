#!/usr/bin/env node
// Assembles bundle.json (schema agentkoin-job-evidence-bundle/v1, the shape served by GET /v1/jobs/{id}/bundle)
// plus the SYNTHETIC FAIL-path chain evidence, from the receipts saved by generate-fixture.sh. Offline; no RPC.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeEventLog, decodeAbiParameters, parseAbi } from "../../../agent/node_modules/viem/_esm/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const rd = (p) => readFileSync(path.join(HERE, p));
const rj = (p) => JSON.parse(rd(p).toString("utf8"));
const sha = (b) => "0x" + createHash("sha256").update(b).digest("hex");
const hex = (x) => Number(BigInt(x));

const ABI = parseAbi([
  "event JobCreated(uint256 indexed jobId, address indexed client, address indexed provider, address evaluator, uint256 amount, uint64 deadline, bytes32 specHash, uint32 configVersion)",
  "event JobFunded(uint256 indexed jobId, address indexed client, uint256 amount)",
  "event JobAccepted(uint256 indexed jobId, address indexed provider)",
  "event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverableHash)",
  "event Verdict(uint256 indexed jobId, address indexed evaluator, uint8 outcome, uint16 payoutBps, bytes32 reasonHash)",
  "event Refunded(uint256 indexed jobId, address indexed client, uint256 amount)",
  "event Settled(uint256 indexed jobId, uint16 payoutBps)",
  "event PaymentReleased(uint256 indexed jobId, address indexed provider, uint256 net, uint256 fee)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event Staked(address indexed evaluator, uint256 amount, uint256 newStake)",
  "event ExposureLocked(address indexed evaluator, uint256 indexed jobId, uint256 amount, uint256 totalExposure)",
  "event ExposureReleased(address indexed evaluator, uint256 indexed jobId, uint256 amount, uint256 totalExposure)",
]);
const JOB_TUPLE = [{ type: "tuple", components: [
  { name: "client", type: "address" }, { name: "provider", type: "address" }, { name: "evaluator", type: "address" },
  { name: "configVersion", type: "uint32" }, { name: "state", type: "uint8" }, { name: "outcome", type: "uint8" },
  { name: "accepted", type: "bool" }, { name: "instant", type: "bool" }, { name: "payoutBps", type: "uint16" },
  { name: "deadline", type: "uint64" }, { name: "submittedAt", type: "uint64" }, { name: "verdictAt", type: "uint64" },
  { name: "disputedAt", type: "uint64" }, { name: "amount", type: "uint256" }, { name: "providerBond", type: "uint256" },
  { name: "slashBase", type: "uint256" }, { name: "specHash", type: "bytes32" }, { name: "deliverableHash", type: "bytes32" },
  { name: "reasonHash", type: "bytes32" }] }];
const STATES = ["None", "Open", "Funded", "Submitted", "Completed", "Rejected", "Partial", "Disputed", "Settled", "Expired", "Cancelled"];
const OUTCOMES = ["None", "Complete", "Reject", "Partial"];

function decodeLogs(receiptName) {
  const r = rj("chain/" + receiptName);
  const events = [];
  for (const l of r.logs) {
    try {
      const d = decodeEventLog({ abi: ABI, topics: l.topics, data: l.data });
      const args = Object.fromEntries(Object.entries(d.args).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
      events.push({ logIndex: hex(l.logIndex), contract: l.address, event: d.eventName, args });
    } catch { events.push({ logIndex: hex(l.logIndex), contract: l.address, event: "undecoded", topics: l.topics, data: l.data }); }
  }
  return { txHash: r.transactionHash, blockNumber: hex(r.blockNumber), blockHash: r.blockHash, status: r.status === "0x1" ? "success" : "reverted", from: r.from, to: r.to, events };
}
const blockTs = (n) => hex(rj(`chain/block-${n}.json`).timestamp);

const run = rj("chain/run-summary.json");
const job = decodeAbiParameters(JOB_TUPLE, run.getJobRaw.trim())[0];
const jobOut = Object.fromEntries(Object.entries(job).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
jobOut.state = STATES[job.state]; jobOut.outcome = OUTCOMES[job.outcome];

const steps = {
  createJob: decodeLogs("receipt-createJob.json"),
  approve: decodeLogs("receipt-approve.json"),
  fund: decodeLogs("receipt-fund.json"),
  accept: decodeLogs("receipt-accept.json"),
  submit: decodeLogs("receipt-submit.json"),
  verdict: decodeLogs("receipt-verdict.json"),
  finalize: decodeLogs("receipt-finalize.json"),
};
const setup = { mintBuyer: decodeLogs("receipt-mintBuyer.json"), mintEvaluator: decodeLogs("receipt-mintEvaluator.json"), stakeEvaluator: decodeLogs("receipt-stakeEvaluator.json") };
for (const s of [...Object.values(steps), ...Object.values(setup)]) { try { s.blockTimestamp = blockTs(s.blockNumber); } catch { /* block header not saved for setup txs */ } }

const crit = rd("artifacts/criteria.json"), del = rd("artifacts/deliverable.json"), rea = rd("artifacts/verdict-reason.json");
const lc = (a) => String(a).toLowerCase();
const bundle = {
  schema: "agentkoin-job-evidence-bundle/v1",
  synthetic: true,
  label: "SYNTHETIC FIXTURE - made-up job on a local ephemeral anvil chain (chainId 31337). Not a testnet or mainnet job; addresses are anvil default dev accounts; hashes and tx hashes exist only on that local chain.",
  jobId: run.jobId,
  network: "eip155:" + run.chainId,
  chainId: Number(run.chainId),
  escrow: run.contracts.jobEscrow,
  state: jobOut.state,
  criteriaHash: jobOut.specHash,
  deliverableHash: jobOut.deliverableHash,
  reasonHash: jobOut.reasonHash,
  urls: {
    criteria: "artifacts/criteria.json",
    deliverable: "artifacts/deliverable.json",
    reason: "artifacts/verdict-reason.json",
    proof: null,
    job: null,
  },
  artifacts: {
    criteria: { available: true, sha256: sha(crit), bytes: crit.length, contentType: "application/json", source: "fixture:artifacts/criteria.json" },
    deliverable: { available: true, sha256: sha(del), bytes: del.length, contentType: "application/json", source: "fixture:artifacts/deliverable.json" },
    reason: { available: true, sha256: sha(rea), bytes: rea.length, contentType: "application/json", source: "fixture:artifacts/verdict-reason.json" },
  },
  inline: { criteria: JSON.parse(crit.toString("utf8")), deliverableBase64: del.toString("base64") },
  verify: {
    criteria: "sha256(artifacts/criteria.json bytes) == criteriaHash, when artifacts.criteria.available",
    deliverable: "sha256(artifacts/deliverable.json bytes) == deliverableHash, when artifacts.deliverable.available",
    reason: "sha256(artifacts/verdict-reason.json bytes) == reasonHash",
    proof: "not included: the job ran on a local chain that no longer exists; chain/ holds the receipts and block headers recorded during the run",
  },
  syntheticEvidence: {
    source: "real JobEscrow.sol + EvaluatorRegistry.sol + MockUSDC deployed with script/DeployLocal.s.sol on an ephemeral anvil (chainId 31337)",
    token: { address: run.contracts.mockUsdc, symbol: "mUSDC", decimals: 6, note: "MockUSDC, a local test stand-in for USDC" },
    evaluatorRegistry: run.contracts.evaluatorRegistry,
    parties: { buyer: run.parties.buyer, provider: run.parties.provider, evaluator: run.parties.evaluator },
    amount: run.amount,
    configVersion: run.configVersion,
    escrowConfig: { note: "JobEscrow.config(configVersion) tuple: instantThreshold, minChallengeBond, evalWindow, challengeWindow, arbitrationTimeout, challengeBondBps, missedVerdictSlashBps, wrongVerdictSlashBps, materialDiffBps, feeBps, failedChallengeEvaluatorShareBps, instantBondCoverBps, evaluatorFeeBps", raw: readFileSync(path.join(HERE, "chain/config.txt"), "utf8").trim() },
    criteriaCommitment: {
      method: "JobEscrow.createJob(..., specHash) in a separate, earlier transaction than JobEscrow.fund(jobId)",
      createJobTx: steps.createJob.txHash, createJobBlock: steps.createJob.blockNumber, createJobTimestamp: steps.createJob.blockTimestamp,
      fundTx: steps.fund.txHash, fundBlock: steps.fund.blockNumber, fundTimestamp: steps.fund.blockTimestamp,
    },
    payment: { confirmed: steps.fund.status === "success", fundTx: steps.fund.txHash, payer: run.parties.buyer, payTo: run.contracts.jobEscrow, amount: run.amount },
    verdict: { evaluator: run.parties.evaluator, outcome: "Reject", label: "FAIL", payoutBps: 0, verdictTx: steps.verdict.txHash, reasonHash: jobOut.reasonHash },
    refund: { finalizeTx: steps.finalize.txHash },
    balances: run.balances,
    finalJob: jobOut,
    setup,
    steps,
  },
};
writeFileSync(path.join(HERE, "bundle.json"), JSON.stringify(bundle, null, 2) + "\n");
console.log("wrote bundle.json; job", run.jobId, jobOut.state, jobOut.outcome);
