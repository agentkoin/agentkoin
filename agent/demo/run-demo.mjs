// End-to-end LOCAL demo (Anvil 31337). Requires: anvil, deployed contracts, seeded actors, signed artifacts,
// x402 server on 127.0.0.1:4020. demo/run.sh sets all of that up. Exits non-zero if any expectation fails.
//  A. happy path: MCP quote -> x402 402 -> MCP open_job (escrow) -> x402 paid delivery (provider submits)
//     -> evaluator checks deliverable hash -> verdict Complete -> challenge window -> finalize -> release
//  B. slash (missed verdict): evaluator silent past evalWindow -> timeoutRelease -> evaluator slashed, client refunded
//  C. slash (overturned verdict): wrong Reject -> provider challenges -> arbitrator rules 100% -> evaluator slashed
import { keccak256, toBytes, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { connectMcp, call } from "../mcp/client-smoke.mjs";
import { contracts, wallet, send, read, increaseTime, fmt6 } from "../lib/chain.mjs";
import { ANVIL_KEYS, PUBLIC_BASE_URL } from "../lib/config.mjs";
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
const cfg = await read(c.escrow, "currentConfig");
const minStake = (await read(c.registry, "config")).minStake;

const mcp = await connectMcp();
const { tools } = await mcp.listTools();
log(`MCP tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);
expect("MCP tool count", tools.length, 5);

// ---------------- A. happy path ----------------
log("\nA. happy path (MCP + x402 + evaluator verdict + release)");
const q = await call(mcp, "quote", { amount: "2000000", evaluator: A.evaluator });
log(`  quote: amount ${q.amount} fee ${q.feeAtFullPayout} providerNet ${q.providerNetAtFullPayout} challengeBond ${q.challengeBond} instantEligible ${q.instantEligible} evaluatorStake ${q.evaluator.stake}`);

const r402 = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`);
const pr = await r402.json();
expect("GET /v1/demo/resource without payment -> HTTP", r402.status, 402);
expect("PAYMENT-REQUIRED header decodes to body", JSON.stringify(JSON.parse(Buffer.from(r402.headers.get("payment-required"), "base64").toString())) === JSON.stringify(pr), true);
const req = pr.accepts[0];
log(`  402 accepts[0]: scheme ${req.scheme} network ${req.network} amount ${req.amount} payTo ${req.payTo} escrow ${req.extra.escrowContract} evaluator ${req.extra.evaluator} stake ${req.extra.evaluatorStake} feeBps ${req.extra.feeBps}`);
expect("bazaar extension present", !!pr.extensions?.bazaar?.info, true);

const opened = await call(mcp, "open_job", { provider: req.payTo, evaluator: req.extra.evaluator, amount: req.amount, deadlineSeconds: req.extra.deadlineSeconds, specHash: req.extra.specHash });
log(`  open_job: jobId ${opened.jobId} state ${opened.state} tx ${opened.txHashes.createAndFund}`);
expect("job state after open_job", opened.state, "Funded");

const p0 = await bal(A.provider), t0 = await bal(treasury);
const paymentPayload = { x402Version: 2, resource: pr.resource, accepted: req, payload: { jobId: opened.jobId, txHash: opened.txHashes.createAndFund } };
const r200 = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`, { headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(paymentPayload)).toString("base64") } });
const delivered = await r200.json();
expect("paid GET -> HTTP", r200.status, 200);
const settle = JSON.parse(Buffer.from(r200.headers.get("payment-response"), "base64").toString());
log(`  PAYMENT-RESPONSE: success ${settle.success} submitTx ${settle.extensions.agentcoin.submitTx}`);

const replay = await fetch(`${PUBLIC_BASE_URL}/v1/demo/resource`, { headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(paymentPayload)).toString("base64") } });
expect("replayed payment -> HTTP", replay.status, 402);

// Evaluator: recompute the deliverable hash from the delivered content and compare with chain.
const job = await call(mcp, "get_job_status", { jobId: opened.jobId });
const recomputed = keccak256(toBytes(jcs(omit(delivered, ["deliverableHash"]))));
expect("job state after delivery", job.state, "Submitted");
expect("evaluator recomputed deliverableHash == on-chain", recomputed, job.deliverableHash);
const v = await send(W.evaluator, c.escrow, "verdict", [BigInt(opened.jobId), 1, 10000, keccak256(toBytes("deliverable matches spec"))]);
log(`  verdict Complete tx ${v.hash}`);
await increaseTime(Number(cfg.challengeWindow) + 1);
const fin = await send(W.client, c.escrow, "finalize", [BigInt(opened.jobId)]);
log(`  finalize tx ${fin.hash}`);
const jobA = await call(mcp, "get_job_status", { jobId: opened.jobId });
expect("job state after finalize", jobA.state, "Settled");
expect("provider received (USDC)", fmt6((await bal(A.provider)) - p0), fmt6(BigInt(q.providerNetAtFullPayout)));
expect("treasury fee (USDC)", fmt6((await bal(treasury)) - t0), fmt6(BigInt(q.feeAtFullPayout)));
log(`  evidence events: ${jobA.evidence.map((e) => e.event).join(" > ")}`);

// ---------------- B. missed verdict slash ----------------
log("\nB. slash: missed verdict (timeoutRelease)");
const stake0 = (await read(c.registry, "evaluatorInfo", [A.evaluator])).stake;
const jb = await call(mcp, "open_job", { provider: A.provider, evaluator: A.evaluator, amount: "5000000", deadlineSeconds: 3600, spec: "demo job B" });
await send(W.provider, c.escrow, "submit", [BigInt(jb.jobId), keccak256(toBytes("deliverable B"))]);
const c0 = await bal(A.client), pB0 = await bal(A.provider);
await increaseTime(Number(cfg.evalWindow) + 1);
const to = await send(W.deployer, c.escrow, "timeoutRelease", [BigInt(jb.jobId)]);
const missedSlash = (minStake * BigInt(cfg.missedVerdictSlashBps)) / 10000n;
const stake1 = (await read(c.registry, "evaluatorInfo", [A.evaluator])).stake;
log(`  timeoutRelease tx ${to.hash}`);
expect("job B state", (await call(mcp, "get_job_status", { jobId: jb.jobId })).state, "Expired");
expect("evaluator slashed (USDC)", fmt6(stake0 - stake1), fmt6(missedSlash));
expect("client refunded (USDC)", fmt6((await bal(A.client)) - c0), "5.000000");
log(`  provider (harmed party) received ${fmt6((await bal(A.provider)) - pB0)} USDC of the slash`);

// ---------------- C. overturned verdict slash ----------------
log("\nC. slash: verdict overturned by arbitrator");
const jc = await call(mcp, "open_job", { provider: A.provider, evaluator: A.evaluator, amount: "20000000", deadlineSeconds: 3600, spec: "demo job C" });
await send(W.provider, c.escrow, "submit", [BigInt(jc.jobId), keccak256(toBytes("deliverable C"))]);
await send(W.evaluator, c.escrow, "verdict", [BigInt(jc.jobId), 2, 0, keccak256(toBytes("wrong reject"))]);
const quoteC = await call(mcp, "quote", { amount: "20000000" });
await send(W.provider, c.usdc, "approve", [c.escrow.address, BigInt(quoteC.challengeBond)]);
const ch = await send(W.provider, c.escrow, "challenge", [BigInt(jc.jobId), keccak256(toBytes("deliverable meets spec"))]);
const disputeId = parseEventLogs({ abi: c.escrow.abi, logs: ch.receipt.logs, eventName: "Challenged" })[0].args.disputeId;
log(`  challenge tx ${ch.hash} disputeId ${disputeId} bond ${quoteC.challengeBond}`);
const s0 = (await read(c.registry, "evaluatorInfo", [A.evaluator])).stake;
const pC0 = await bal(A.provider);
const ruling = await send(W.deployer, c.arbitrator, "giveRuling", [disputeId, 10000]);
const s1 = (await read(c.registry, "evaluatorInfo", [A.evaluator])).stake;
log(`  giveRuling(100%) tx ${ruling.hash}`);
const jobC = await call(mcp, "get_job_status", { jobId: jc.jobId });
expect("job C state", jobC.state, "Settled");
expect("job C payoutBps", jobC.payoutBps, 10000);
expect("evaluator slashed (USDC)", fmt6(s0 - s1), fmt6((minStake * BigInt(cfg.wrongVerdictSlashBps)) / 10000n));
log(`  provider received ${fmt6((await bal(A.provider)) - pC0)} USDC (payout net of fee + challenge bond back + harmed share of slash)`);

// ---------------- reputation + verification ----------------
log("\nReputation (get_evaluator_reputation)");
const rep = await call(mcp, "get_evaluator_reputation", { evaluator: A.evaluator });
log(`  counts ${JSON.stringify(rep.counts)}`);
log(`  currentStake ${rep.currentStake} slashedTotal ${rep.slashedTotal} totalVolume ${rep.totalVolume} avgTimeToVerdictSeconds ${rep.avgTimeToVerdictSeconds}`);
expect("verdictsOverturned", rep.counts.verdictsOverturned, 1);
expect("missedVerdicts", rep.counts.missedVerdicts, 1);
expect("slash evidence entries", rep.evidence.slashes.length, 2);
log(`  slash tx evidence: ${rep.evidence.slashes.map((s) => s.txHash).join(", ")}`);

log("\nverify_attestation on trust manifest");
const manifest = JSON.parse(readFileSync(new URL("../artifacts/trust-manifest.json", import.meta.url)));
const ver = await call(mcp, "verify_attestation", { document: manifest });
expect("manifest valid", ver.valid, true);
log(`  ${ver.checks.length} checks; stake note: ${ver.checks.find((x) => x.check.includes("stake@latest")).detail}`);

await mcp.close();
log(`\n${failures === 0 ? "DEMO OK" : `DEMO FAILED (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
