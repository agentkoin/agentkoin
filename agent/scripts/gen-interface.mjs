// Generates docs/interface.json: machine-readable lifecycle, functions, events, errors and defaults,
// derived from the compiled ABIs in out/ plus the state machine in src/JobEscrow.sol.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { ABI, ROOT, STATES, OUTCOMES, ADAPTER_STATES, KERNEL_STATES, TOKEN_EIP712 } from "../lib/config.mjs";

const fn = (abi) => abi.filter((x) => x.type === "function").map((f) => ({ name: f.name, stateMutability: f.stateMutability, inputs: f.inputs.map((i) => `${i.type} ${i.name}`), outputs: f.outputs.map((o) => o.type + (o.name ? ` ${o.name}` : "")) }));
const evs = (abi) => abi.filter((x) => x.type === "event").map((e) => ({ name: e.name, inputs: e.inputs.map((i) => `${i.type}${i.indexed ? " indexed" : ""} ${i.name}`) }));
const errs = (abi) => abi.filter((x) => x.type === "error").map((e) => e.name + "(" + e.inputs.map((i) => i.type).join(",") + ")");

const iface = {
  v: "agentcoin-interface/0.1",
  spec: "specs/SPEC-v0.md",
  units: { token: "USDC base units, 6 decimals", bps: "basis points, 10000 = 100%", time: "seconds (unix)" },
  states: STATES,
  outcomes: OUTCOMES,
  transitions: [
    { from: "None", to: "Open", fn: "createJob", by: "client" },
    { from: "None", to: "Funded", fn: "createAndFund", by: "client" },
    { from: "Open", to: "Funded", fn: "fund", by: "client" },
    { from: "Open", to: "Cancelled", fn: "cancel", by: "client" },
    { from: "Funded", to: "Cancelled", fn: "cancel", by: "client", when: "not accepted" },
    { from: "Funded", to: "Expired", fn: "cancel|claimRefund", by: "client|anyone", when: "block.timestamp >= deadline" },
    { from: "Funded", to: "Submitted", fn: "submit", by: "provider", when: "before deadline, not instant-eligible" },
    { from: "Funded", to: "Completed", fn: "submit", by: "provider", when: "amount <= instantThreshold and providerBond*10000 >= amount*instantBondCoverBps (instant release)" },
    { from: "Submitted", to: "Completed|Rejected|Partial", fn: "verdict|complete|reject", by: "evaluator", when: "within evalWindow of submit" },
    { from: "Submitted", to: "Expired", fn: "timeoutRelease", by: "anyone", when: "evalWindow elapsed; evaluator slashed missedVerdictSlashBps of minStake; client refunded" },
    { from: "Completed|Rejected|Partial", to: "Disputed", fn: "challenge", by: "client|provider (client only if instant)", when: "within challengeWindow of verdict; bond = max(amount*challengeBondBps/10000, minChallengeBond)" },
    { from: "Completed|Rejected|Partial", to: "Settled", fn: "finalize", by: "anyone", when: "challengeWindow elapsed" },
    { from: "Disputed", to: "Settled", fn: "rule", by: "snapshotted arbitrator" },
    { from: "Disputed", to: "Settled", fn: "resolveStaleDispute", by: "anyone", when: "arbitrationTimeout elapsed; settles per verdict, challenge bond returned; arbitration fee not recovered" },
  ],
  fees: {
    protocolFee: "feeBps of provider gross (to treasury); 0 on reject/refund",
    evaluatorFee: "evaluatorFeeBps of provider gross (to evaluator) on settled Complete/Partial when the verdict stands; 0 on reject, overturn, instant release",
    arbitrationFee: "IArbitrator.arbitrationFee(arbitrable, amount); challenger prepays with the bond; on a material ruling reimbursed from the losing side (evaluator stake on verdict path, provider bond on instant path); forfeited otherwise",
  },
  erc8183Adapter: {
    contract: "ERC8183EvaluatorAdapter",
    role: "evaluator address named by an external ERC-8183 kernel; a staked evaluator in EvaluatorRegistry makes the decision",
    states: ADAPTER_STATES,
    kernelStates: KERNEL_STATES,
    mapping: "payoutBps >= completeThresholdBps -> kernel.complete, else kernel.reject (lossy: ERC-8183 has no partial outcome)",
    transitions: [
      { from: "None", to: "Proposed", fn: "assign", by: "kernel client", when: "kernel.evaluator == adapter, kernel status Funded|Submitted, paymentToken == token, expiredAt >= now + minExpiryMargin, evaluator active" },
      { from: "Proposed", to: "Withdrawn", fn: "withdrawAssignment", by: "kernel client" },
      { from: "Proposed", to: "Active", fn: "acceptAssignment", by: "named evaluator", when: "locks exposure, pins slashBase = registry minStake" },
      { from: "Active", to: "Held", fn: "verdict", by: "evaluator", when: "kernel Submitted; within evalWindow of first observed submission" },
      { from: "Active", to: "Executed", fn: "timeoutRelease", by: "anyone", when: "evalWindow elapsed; evaluator slashed; kernel.reject" },
      { from: "Held", to: "Disputed", fn: "challenge", by: "kernel client|provider", when: "within challengeWindow; bond + arbitration fee" },
      { from: "Held", to: "Executed", fn: "finalize", by: "anyone", when: "challengeWindow elapsed; kernel.complete|reject" },
      { from: "Disputed", to: "Executed", fn: "rule", by: "snapshotted arbitrator", when: "overturned iff mapped binary outcome differs" },
      { from: "Disputed", to: "Executed", fn: "resolveStaleDispute", by: "anyone", when: "arbitrationTimeout elapsed" },
      { from: "Executed", to: "KernelCallFailed", fn: "(kernel call reverted, e.g. job already expired/refunded on the kernel)", by: "-" },
    ],
  },
  x402: {
    accepts: [
      { scheme: "exact", assetTransferMethod: "eip3009", eip712Domain: { ...TOKEN_EIP712, chainId: 31337, verifyingContract: "token" }, payTo: "EscrowDepositRouteFactory.routeFor(offer) (CREATE2, offer-bound)", settle: "EscrowDepositRouteFactory.settle(offer, from, value, validAfter, validBefore, nonce, signature) -> escrow job with client = from" },
      { scheme: "agentcoin-escrow", payload: "{jobId, txHash}", note: "non-standard alternative; buyer funds the escrow job itself" },
    ],
  },
  contracts: {
    JobEscrow: { functions: fn(ABI.escrow), events: evs(ABI.escrow), errors: errs(ABI.escrow) },
    EvaluatorRegistry: { functions: fn(ABI.registry), events: evs(ABI.registry), errors: errs(ABI.registry) },
    ERC8183EvaluatorAdapter: { functions: fn(ABI.adapter), events: evs(ABI.adapter), errors: errs(ABI.adapter) },
    EscrowDepositRouteFactory: { functions: fn(ABI.routeFactory), events: evs(ABI.routeFactory), errors: errs(ABI.routeFactory) },
    EscrowDepositRoute: { functions: fn(ABI.route), events: evs(ABI.route), errors: errs(ABI.route) },
    MockUSDC: { note: "test token with EIP-3009", functions: fn(ABI.usdc), events: evs(ABI.usdc), errors: errs(ABI.usdc) },
    MockERC8183Kernel: { note: "test-only reference-style ERC-8183 kernel (no hooks)", functions: fn(ABI.kernel), events: evs(ABI.kernel), errors: errs(ABI.kernel) },
    IArbitrator: {
      functions: [
        { name: "arbitrationFee", stateMutability: "view", inputs: ["address arbitrable", "uint256 amount"], outputs: ["uint256"] },
        { name: "requestRuling", inputs: ["uint256 jobId", "address challenger", "uint16 verdictPayoutBps", "bytes32 reasonHash"], outputs: ["uint256 disputeId"], note: "caller transfers arbitrationFee to the arbitrator before calling" },
      ],
    },
    IArbitrable: { functions: [{ name: "rule", inputs: ["uint256 jobId", "uint16 payoutBps"], outputs: [] }] },
  },
  defaults: { source: "script/Defaults.sol", table: "docs/ASSUMPTIONS.md" },
  agentInterfaces: {
    mcp: { transport: "stdio", command: "node agent/mcp/server.mjs", tools: ["quote", "open_job", "get_job_status", "get_evaluator_reputation", "verify_attestation"], open_job: "returns unsigned EIP-1559 txs; server signing only with AGENTCOIN_DEMO_SIGN=1 and demoSign:true" },
    http: { base: "http://127.0.0.1:4020", routes: ["GET /v1/quote", "GET /v1/demo/resource (x402)", "GET /discovery/resources", "GET /facilitator/supported", "POST /a2a/v1/message:send", "GET /.well-known/agent-card.json", "GET /.well-known/jwks.json", "GET /.well-known/agent-registration.json", "GET /.well-known/agentcoin-trust.json", "GET /schemas/trust-manifest-0.1.json", "GET /docs/interface.json"] },
  },
};
writeFileSync(path.join(ROOT, "docs", "interface.json"), JSON.stringify(iface, null, 2) + "\n");
console.log(`wrote docs/interface.json (${iface.contracts.JobEscrow.functions.length} escrow fns, ${iface.contracts.JobEscrow.events.length} events)`);
