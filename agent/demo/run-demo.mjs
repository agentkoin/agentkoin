// End-to-end LOCAL demo (Anvil 31337). Requires: anvil, deployed contracts, seeded actors, signed artifacts,
// x402 server on 127.0.0.1:4020. demo/run.sh sets all of that up. Exits non-zero if any expectation fails.
//  A.  x402 `exact` (EIP-3009): 402 -> client signs TransferWithAuthorization to the offer's deposit route ->
//      mock facilitator verifies + settles (escrow job opened, client = payer) -> delivery -> provider submits
//      -> evaluator verdict Complete -> challenge window -> finalize -> provider net, protocol fee, evaluator fee
//  A2. MCP open_job returns unsigned txs (A-6); the client wallet signs; paid via the `agentcoin-escrow` scheme
//  B.  slash (missed verdict): timeoutRelease -> evaluator slashed (pinned slash base), client refunded
//  C.  slash (overturned verdict): wrong Reject -> provider challenges (bond + arbitration fee) -> arbitrator
//      rules 100% -> evaluator slashed, arbitration fee reimbursed to the challenger from evaluator stake
//  D.  ERC-8183 adapter: an external kernel mock names the adapter as evaluator -> staked evaluator assigned and
//      accepts -> provider submits on the kernel -> verdict held through the challenge window -> finalize ->
//      adapter calls kernel.complete -> kernel job Completed, provider paid by the kernel
import { keccak256, toBytes, parseEventLogs, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";
import { connectMcp, call } from "../mcp/client-smoke.mjs";
import { contracts, wallet, send, read, increaseTime, fmt6, publicClient } from "../lib/chain.mjs";
import { ANVIL_KEYS, PUBLIC_BASE_URL, ADAPTER_STATES, KERNEL_STATES, LOCAL_CHAIN_ID } from "../lib/config.mjs";
import { jcs, omit } from "../lib/canonical.mjs";
import { readFileSync } from "node:fs";

const c = contracts();
const W = { client: wallet(ANVIL_KEYS.client), provider: wallet(ANVIL_KEYS.provider), evaluator: wallet(ANVIL_KEYS.evaluator), deployer: wallet(ANVIL_KEYS.deployer) };
const A = Object.fromEntries(Object.entries(ANVIL_KEYS).map(([k, v]) => [k, privateKeyToAccount(v).address]));
const treasury = c.d.treasury;
let failures = 0;
const log = (...a) => console.log(...a);
const expect = (label, actual, expected) => {
  const ok = String(actual) === String(expected);
  if (!ok) failures++;
  log(`  ${ok ? "PASS" : "FAIL"} ${label}: ${actual}${ok ? "" : ` (expected ${expected})`}`);
};
const bal = (a) => read(c.usdc, "balanceOf", [a]);
const stakeOf = async (a) => (await read(c.registry, "evaluatorInfo", [a])).stake;
const cfg = await read(c.escrow, "currentConfig");
const minStake = (await read(c.registry, "config")).minStake;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString());

const mcp = await connectMcp();
const { tools } = await mcp.listTools();
log(`MCP tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);
expect("MCP tool count", tools.length, 5);

/** A-6: ask MCP for unsigned txs, sign + broadcast with the client's own wallet. */
async function openJobAsClient(args) {
  const built = await call(mcp, "open_job", { client: A.client, ...args });
  let last;
  for (const t of built.transactions) {
    const hash = await W.client.sendTransaction({ to: t.to, data: t.data, value: BigInt(t.value), nonce: t.nonce, ...(t.gas ? { gas: BigInt(t.gas) } : {}), maxFeePerGas: BigInt(t.maxFeePerGas), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas) });
    last = await publicClient.waitForTransactionReceipt({ hash });
    if (last.status !== "success") throw new Error(`${t.label} reverted`);
  }
  const jobId = parseEventLogs({ abi: c.escrow.abi, logs: last.logs, eventName: "JobCreated" })[0].args.jobId.toString();
  return { built, jobId, txHash: last.transactionHash };
}

// ---------------- A. x402 exact ----------------
log("\nA. x402 `exact` (EIP-3009) -> escrow deposit route -> evaluator verdict -> release");
const q = await call(mcp, "quote", { amount: "2000000", evaluator: A.evaluator });
log(`  quote: amount ${q.amount} fee ${q.feeAtFullPayout} evaluatorFee ${q.evaluatorFeeAtFullPayout} providerNet ${q.providerNetAtFullPayout} challengeBond ${q.challengeBond} arbitrationFee ${q.arbitrationFee} instantEligible ${q.instantEligible}`);

const r402 = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`);
const pr = await r402.json();
expect("GET /v1/demo/resource without payment -> HTTP", r402.status, 402);
expect("PAYMENT-REQUIRED header decodes to body", JSON.stringify(unb64(r402.headers.get("payment-required"))) === JSON.stringify(pr), true);
expect("accepts[] schemes", pr.accepts.map((x) => x.scheme).join(","), "exact,agentcoin-escrow");
const ex = pr.accepts[0];
log(`  accepts[0]: scheme ${ex.scheme} network ${ex.network} amount ${ex.amount} asset ${ex.asset} payTo ${ex.payTo} extra.name "${ex.extra.name}" version ${ex.extra.version} assetTransferMethod ${ex.extra.assetTransferMethod}`);
const routeCheck = await read(c.routeFactory, "routeFor", [{ ...ex.extra.agentcoin.offer, amount: BigInt(ex.extra.agentcoin.offer.amount), deadlineSeconds: BigInt(ex.extra.agentcoin.offer.deadlineSeconds) }]);
expect("payTo == routeFactory.routeFor(offer) (recomputed by buyer)", routeCheck, ex.payTo);
expect("bazaar extension present", !!pr.extensions?.bazaar?.info, true);

const now = (await publicClient.getBlock()).timestamp;
const authorization = { from: A.client, to: ex.payTo, value: ex.amount, validAfter: "0", validBefore: String(now + BigInt(ex.maxTimeoutSeconds)), nonce: toHex(randomBytes(32)) };
const clientAcct = privateKeyToAccount(ANVIL_KEYS.client);
const signature = await clientAcct.signTypedData({
  domain: { name: ex.extra.name, version: ex.extra.version, chainId: LOCAL_CHAIN_ID, verifyingContract: ex.asset },
  types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
  primaryType: "TransferWithAuthorization",
  message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
});
const exactPayload = { x402Version: 2, resource: pr.resource, accepted: ex, payload: { signature, authorization } };

const bad = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`, { headers: { "PAYMENT-SIGNATURE": b64({ ...exactPayload, payload: { signature, authorization: { ...authorization, value: "1" } } }) } });
expect("exact payment with altered value -> HTTP", bad.status, 402);
log(`  rejection reason: ${(await bad.json()).error}`);

const cA0 = await bal(A.client), pA0 = await bal(A.provider), tA0 = await bal(treasury), eA0 = await bal(A.evaluator);
const r200 = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`, { headers: { "PAYMENT-SIGNATURE": b64(exactPayload) } });
const delivered = await r200.json();
expect("exact paid GET -> HTTP", r200.status, 200);
const settle = unb64(r200.headers.get("payment-response"));
log(`  PAYMENT-RESPONSE: success ${settle.success} settleTx ${settle.transaction} payer ${settle.payer} jobId ${settle.extensions.agentcoin.jobId} submitTx ${settle.extensions.agentcoin.submitTx}`);
expect("client debited by price (USDC)", fmt6(cA0 - (await bal(A.client))), fmt6(BigInt(ex.amount)));
const jobAId = settle.extensions.agentcoin.jobId;
const jA = await call(mcp, "get_job_status", { jobId: jobAId });
expect("escrow job client == x402 payer", jA.client, A.client);
expect("escrow job provider == offer.provider", jA.provider, ex.extra.agentcoin.offer.provider);
expect("job A state after delivery", jA.state, "Submitted");
expect("job A slashBase pinned at fund (E-22)", jA.slashBase, minStake.toString());
const recomputed = keccak256(toBytes(jcs(omit(delivered, ["deliverableHash"]))));
expect("evaluator recomputed deliverableHash == on-chain", recomputed, jA.deliverableHash);

const replay = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`, { headers: { "PAYMENT-SIGNATURE": b64(exactPayload) } });
expect("replayed exact payment -> HTTP", replay.status, 402);
log(`  replay reason: ${(await replay.json()).error}`);

// ---------------- A2. unsigned open_job + agentcoin-escrow scheme ----------------
log("\nA2. open_job (unsigned txs, client signs) + `agentcoin-escrow` scheme");
let demoSignErr = "";
try { await call(mcp, "open_job", { provider: A.provider, evaluator: A.evaluator, amount: "1", deadlineSeconds: 60, spec: "x", demoSign: true }); } catch (e) { demoSignErr = e.message; }
expect("demoSign refused without AGENTCOIN_DEMO_SIGN=1", /AGENTCOIN_DEMO_SIGN/.test(demoSignErr), true);
const esc = pr.accepts[1];
const a2 = await openJobAsClient({ provider: esc.payTo, evaluator: esc.extra.evaluator, amount: esc.amount, deadlineSeconds: esc.extra.deadlineSeconds, specHash: esc.extra.specHash });
log(`  open_job mode ${a2.built.mode}: ${a2.built.transactions.map((t) => `${t.step}:${t.label} nonce ${t.nonce}`).join(" | ")}`);
expect("open_job mode", a2.built.mode, "unsigned");
expect("jobId == expectedJobId", a2.jobId, a2.built.expectedJobId);
const r200b = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`, { headers: { "PAYMENT-SIGNATURE": b64({ x402Version: 2, resource: pr.resource, accepted: esc, payload: { jobId: a2.jobId, txHash: a2.txHash } }) } });
expect("agentcoin-escrow paid GET -> HTTP", r200b.status, 200);
await r200b.json();

// verdicts for A and A2, then one challenge window
await send(W.evaluator, c.escrow, "verdict", [BigInt(jobAId), 1, 10000, keccak256(toBytes("deliverable matches spec"))]);
await send(W.evaluator, c.escrow, "verdict", [BigInt(a2.jobId), 1, 10000, keccak256(toBytes("deliverable matches spec"))]);
const pA1 = await bal(A.provider), tA1 = await bal(treasury), eA1 = await bal(A.evaluator);
await increaseTime(Number(cfg.challengeWindow) + 1);
const fin = await send(W.client, c.escrow, "finalize", [BigInt(jobAId)]);
log(`  finalize job ${jobAId} tx ${fin.hash}`);
const jobA = await call(mcp, "get_job_status", { jobId: jobAId });
expect("job A state after finalize", jobA.state, "Settled");
expect("provider received (USDC)", fmt6((await bal(A.provider)) - pA1), fmt6(BigInt(q.providerNetAtFullPayout)));
expect("treasury protocol fee (USDC)", fmt6((await bal(treasury)) - tA1), fmt6(BigInt(q.feeAtFullPayout)));
expect("evaluator fee (USDC, E-18)", fmt6((await bal(A.evaluator)) - eA1), fmt6(BigInt(q.evaluatorFeeAtFullPayout)));
log(`  evidence events: ${jobA.evidence.map((e) => e.event).join(" > ")}`);
await send(W.client, c.escrow, "finalize", [BigInt(a2.jobId)]);
expect("job A2 state after finalize", (await call(mcp, "get_job_status", { jobId: a2.jobId })).state, "Settled");
void cA0, pA0, tA0, eA0;

// ---------------- B. missed verdict slash ----------------
log("\nB. slash: missed verdict (timeoutRelease)");
const stake0 = await stakeOf(A.evaluator);
const jb = await openJobAsClient({ provider: A.provider, evaluator: A.evaluator, amount: "5000000", deadlineSeconds: 3600, spec: "demo job B" });
await send(W.provider, c.escrow, "submit", [BigInt(jb.jobId), keccak256(toBytes("deliverable B"))]);
const c0 = await bal(A.client), pB0 = await bal(A.provider);
await increaseTime(Number(cfg.evalWindow) + 1);
const to = await send(W.deployer, c.escrow, "timeoutRelease", [BigInt(jb.jobId)]);
const missedSlash = (minStake * BigInt(cfg.missedVerdictSlashBps)) / 10000n;
log(`  timeoutRelease tx ${to.hash}`);
expect("job B state", (await call(mcp, "get_job_status", { jobId: jb.jobId })).state, "Expired");
expect("evaluator slashed (USDC)", fmt6(stake0 - (await stakeOf(A.evaluator))), fmt6(missedSlash));
expect("client refunded (USDC)", fmt6((await bal(A.client)) - c0), "5.000000");
log(`  provider (harmed party) received ${fmt6((await bal(A.provider)) - pB0)} USDC of the slash`);

// ---------------- C. overturned verdict slash + loser-pays arbitration fee ----------------
log("\nC. slash: verdict overturned by arbitrator (loser pays arbitration fee)");
const jc = await openJobAsClient({ provider: A.provider, evaluator: A.evaluator, amount: "20000000", deadlineSeconds: 3600, spec: "demo job C" });
await send(W.provider, c.escrow, "submit", [BigInt(jc.jobId), keccak256(toBytes("deliverable C"))]);
await send(W.evaluator, c.escrow, "verdict", [BigInt(jc.jobId), 2, 0, keccak256(toBytes("wrong reject"))]);
const quoteC = await call(mcp, "quote", { amount: "20000000" });
await send(W.provider, c.usdc, "approve", [c.escrow.address, BigInt(quoteC.challengeUpfrontTotal)]);
const pC0 = await bal(A.provider);
const ch = await send(W.provider, c.escrow, "challenge", [BigInt(jc.jobId), keccak256(toBytes("deliverable meets spec"))]);
const disputeId = parseEventLogs({ abi: c.escrow.abi, logs: ch.receipt.logs, eventName: "Challenged" })[0].args.disputeId;
expect("challenger paid bond + arbitration fee (USDC)", fmt6(pC0 - (await bal(A.provider))), fmt6(BigInt(quoteC.challengeUpfrontTotal)));
log(`  challenge tx ${ch.hash} disputeId ${disputeId} bond ${quoteC.challengeBond} arbitrationFee ${quoteC.arbitrationFee}`);
const s0 = await stakeOf(A.evaluator);
const pC1 = await bal(A.provider);
const ruling = await send(W.deployer, c.arbitrator, "giveRuling", [disputeId, 10000]);
const s1 = await stakeOf(A.evaluator);
log(`  giveRuling(100%) tx ${ruling.hash}`);
const jobC = await call(mcp, "get_job_status", { jobId: jc.jobId });
expect("job C state", jobC.state, "Settled");
expect("job C payoutBps", jobC.payoutBps, 10000);
const wrongSlash = (minStake * BigInt(cfg.wrongVerdictSlashBps)) / 10000n;
expect("evaluator stake reduced by slash + reimbursed fee (USDC)", fmt6(s0 - s1), fmt6(wrongSlash + BigInt(quoteC.arbitrationFee)));
expect("ArbitrationFeeReimbursed event", parseEventLogs({ abi: c.escrow.abi, logs: ruling.receipt.logs, eventName: "ArbitrationFeeReimbursed" }).length, 1);
log(`  provider received ${fmt6((await bal(A.provider)) - pC1)} USDC (net payout + bond back + fee back + harmed share of slash); no evaluator fee on an overturned verdict`);

// ---------------- D. ERC-8183 adapter ----------------
log("\nD. ERC-8183 adapter: external kernel names the adapter as evaluator");
const acfg = await read(c.adapter, "currentConfig");
const BUDGET = 50_000_000n;
const t0 = (await publicClient.getBlock()).timestamp;
const expiredAt = t0 + BigInt(acfg.minExpiryMargin) + 86400n;
const kc = await send(W.client, c.kernel, "createJob", [A.provider, c.adapter.address, expiredAt, "demo job D: JSON summary of input", "0x0000000000000000000000000000000000000000"]);
const kjId = parseEventLogs({ abi: c.kernel.abi, logs: kc.receipt.logs, eventName: "JobCreated" })[0].args.jobId;
await send(W.client, c.kernel, "setBudget", [kjId, BUDGET, "0x"]);
await send(W.client, c.usdc, "approve", [c.kernel.address, BUDGET]);
await send(W.client, c.kernel, "fund", [kjId, BUDGET, "0x"]);
log(`  kernel ${c.kernel.address} job ${kjId}: evaluator ${(await read(c.kernel, "getJob", [kjId])).evaluator} (adapter ${c.adapter.address}), status ${KERNEL_STATES[(await read(c.kernel, "getJob", [kjId])).status]}`);
const as = await send(W.client, c.adapter, "assign", [c.kernel.address, kjId, A.evaluator]);
const aid = parseEventLogs({ abi: c.adapter.abi, logs: as.receipt.logs, eventName: "Assigned" })[0].args.id;
await send(W.evaluator, c.adapter, "acceptAssignment", [aid]);
expect("adapter job state after accept", ADAPTER_STATES[(await read(c.adapter, "getJob", [aid])).state], "Active");
await send(W.provider, c.kernel, "submit", [kjId, keccak256(toBytes("deliverable D")), "0x"]);
const vd = await send(W.evaluator, c.adapter, "verdict", [aid, 8000, keccak256(toBytes("80% of fields correct"))]);
const held = parseEventLogs({ abi: c.adapter.abi, logs: vd.receipt.logs, eventName: "VerdictHeld" })[0].args;
log(`  verdict payoutBps ${held.payoutBps} -> completes ${held.completes} (completeThresholdBps ${acfg.completeThresholdBps}; partial mapped to binary, lossy)`);
expect("adapter job held", ADAPTER_STATES[(await read(c.adapter, "getJob", [aid])).state], "Held");
expect("kernel job still Submitted during challenge window", KERNEL_STATES[(await read(c.kernel, "getJob", [kjId])).status], "Submitted");
let early = "";
try { await send(W.deployer, c.adapter, "finalize", [aid]); } catch (e) { early = e.shortMessage ?? e.message; }
expect("finalize before challenge window reverts", early.length > 0, true);
await increaseTime(Number(acfg.challengeWindow) + 1);
const pD0 = await bal(A.provider), eD0 = await bal(A.evaluator), tD0 = await bal(treasury);
const fd = await send(W.deployer, c.adapter, "finalize", [aid]);
log(`  finalize tx ${fd.hash}`);
expect("adapter job state", ADAPTER_STATES[(await read(c.adapter, "getJob", [aid])).state], "Executed");
expect("kernel job status", KERNEL_STATES[(await read(c.kernel, "getJob", [kjId])).status], "Completed");
const [kPlat, kEval] = await Promise.all([read(c.kernel, "platformFeeBP"), read(c.kernel, "evaluatorFeeBP")]);
const kFee = (BUDGET * kPlat) / 10000n, kEv = (BUDGET * kEval) / 10000n;
expect("provider paid by kernel (USDC)", fmt6((await bal(A.provider)) - pD0), fmt6(BUDGET - kFee - kEv));
expect("kernel evaluator fee forwarded to staked evaluator (USDC)", fmt6((await bal(A.evaluator)) - eD0), fmt6(kEv));
expect("kernel platform fee to kernel treasury (USDC)", fmt6((await bal(treasury)) - tD0), fmt6(kFee));
expect("evaluator exposure released", (await read(c.registry, "evaluatorInfo", [A.evaluator])).exposure, 0);

// ---------------- reputation + verification ----------------
log("\nReputation (get_evaluator_reputation)");
const rep = await call(mcp, "get_evaluator_reputation", { evaluator: A.evaluator });
log(`  counts ${JSON.stringify(rep.counts)}`);
log(`  currentStake ${rep.currentStake} slashedTotal ${rep.slashedTotal} totalVolume ${rep.totalVolume} avgTimeToVerdictSeconds ${rep.avgTimeToVerdictSeconds}`);
expect("verdictsOverturned", rep.counts.verdictsOverturned, 1);
expect("missedVerdicts", rep.counts.missedVerdicts, 1);
expect("slash evidence entries", rep.evidence.slashes.length, 2);
expect("arbitration fee reimbursement entries", rep.evidence.arbitrationFeeReimbursements.length, 1);
expect("adapter verdicts", rep.counts.adapter.verdicts, 1);
log(`  slash tx evidence: ${rep.evidence.slashes.map((s) => `${s.source}:${s.txHash}`).join(", ")}`);

log("\nverify_attestation on trust manifest and agent card (jku -> /.well-known/jwks.json)");
const manifest = JSON.parse(readFileSync(new URL("../artifacts/trust-manifest.json", import.meta.url)));
const ver = await call(mcp, "verify_attestation", { document: manifest });
expect("manifest valid", ver.valid, true);
log(`  ${ver.checks.length} checks; stake note: ${ver.checks.find((x) => x.check.includes("stake@latest")).detail}`);
const card = await (await fetch(`${PUBLIC_BASE_URL}/.well-known/agent-card.json`)).json();
const vc = await call(mcp, "verify_attestation", { document: card });
expect("agent card valid", vc.valid, true);
log(`  ${vc.checks.map((x) => `${x.pass ? "ok" : "FAIL"} ${x.check}`).join("; ")}`);

await mcp.close();
log(`\n${failures === 0 ? "DEMO OK" : `DEMO FAILED (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
