#!/usr/bin/env node
// Offline verifier for the SYNTHETIC verify-bundle FAIL fixture. Recomputes every hash from the artifact bytes and
// re-decodes the raw receipts in chain/ (it does not trust the decoded fields in bundle.json). No RPC, no keys.
// Usage: node verify-fixture.mjs [fixtureDir]   exit 0 = all checks pass, 1 = any check fails.
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeEventLog, decodeAbiParameters, parseAbi } from "../../../agent/node_modules/viem/_esm/index.js";

const DIR = path.resolve(process.argv[2] ?? path.dirname(fileURLToPath(import.meta.url)));
const rd = (p) => readFileSync(path.join(DIR, p));
const rj = (p) => JSON.parse(rd(p).toString("utf8"));
const sha = (b) => "0x" + createHash("sha256").update(b).digest("hex");
const lc = (s) => String(s ?? "").toLowerCase();
const num = (x) => Number(BigInt(x));

const ABI = parseAbi([
  "event JobCreated(uint256 indexed jobId, address indexed client, address indexed provider, address evaluator, uint256 amount, uint64 deadline, bytes32 specHash, uint32 configVersion)",
  "event JobFunded(uint256 indexed jobId, address indexed client, uint256 amount)",
  "event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverableHash)",
  "event Verdict(uint256 indexed jobId, address indexed evaluator, uint8 outcome, uint16 payoutBps, bytes32 reasonHash)",
  "event Refunded(uint256 indexed jobId, address indexed client, uint256 amount)",
  "event Settled(uint256 indexed jobId, uint16 payoutBps)",
  "event PaymentReleased(uint256 indexed jobId, address indexed provider, uint256 net, uint256 fee)",
  "event EvaluatorFeePaid(uint256 indexed jobId, address indexed evaluator, uint256 amount)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const JOB_TUPLE = [{ type: "tuple", components: [
  { name: "client", type: "address" }, { name: "provider", type: "address" }, { name: "evaluator", type: "address" },
  { name: "configVersion", type: "uint32" }, { name: "state", type: "uint8" }, { name: "outcome", type: "uint8" },
  { name: "accepted", type: "bool" }, { name: "instant", type: "bool" }, { name: "payoutBps", type: "uint16" },
  { name: "deadline", type: "uint64" }, { name: "submittedAt", type: "uint64" }, { name: "verdictAt", type: "uint64" },
  { name: "disputedAt", type: "uint64" }, { name: "amount", type: "uint256" }, { name: "providerBond", type: "uint256" },
  { name: "slashBase", type: "uint256" }, { name: "specHash", type: "bytes32" }, { name: "deliverableHash", type: "bytes32" },
  { name: "reasonHash", type: "bytes32" }] }];

export function verifyFixture(dir = DIR) {
  try { return verifyFixtureInner(dir); } catch (e) { return [{ id: "fixture-readable", status: "fail", detail: String(e.message) }]; }
}
function verifyFixtureInner(dir) {
  const results = [];
  const check = (id, ok, detail) => results.push({ id, status: ok ? "pass" : "fail", detail });
  const R = (p) => JSON.parse(readFileSync(path.join(dir, p), "utf8"));
  const B = (p) => readFileSync(path.join(dir, p));
  const bundle = R("bundle.json");
  const run = R("chain/run-summary.json");
  const escrow = lc(bundle.escrow), token = lc(run.contracts.mockUsdc);
  const ev = (receipt, name, contract) => {
    const out = [];
    for (const l of R("chain/" + receipt).logs) {
      if (contract && lc(l.address) !== contract) continue;
      try { const d = decodeEventLog({ abi: ABI, topics: l.topics, data: l.data }); if (d.eventName === name) out.push(d.args); } catch { /* other event */ }
    }
    return out;
  };
  const rc = (n) => R("chain/receipt-" + n + ".json");
  const blk = (n) => { const b = R("chain/block-" + n + ".json"); return { number: num(b.number), timestamp: num(b.timestamp), hash: lc(b.hash) }; };

  // labels
  check("synthetic-label", bundle.synthetic === true && /SYNTHETIC/.test(bundle.label ?? "") && bundle.chainId === 31337 && bundle.network === "eip155:31337" && bundle.schema === "agentkoin-job-evidence-bundle/v1",
    `schema=${bundle.schema} chainId=${bundle.chainId} synthetic=${bundle.synthetic}`);

  // hashes
  const crit = B("artifacts/criteria.json"), del = B("artifacts/deliverable.json"), rea = B("artifacts/verdict-reason.json");
  const job = decodeAbiParameters(JOB_TUPLE, run.getJobRaw.trim())[0];
  check("deliverable-sha256", sha(del) === lc(bundle.deliverableHash) && sha(del) === lc(job.deliverableHash), `sha256(deliverable.json)=${sha(del)} bundle.deliverableHash=${bundle.deliverableHash} getJob.deliverableHash=${job.deliverableHash}`);
  check("criteria-sha256", sha(crit) === lc(bundle.criteriaHash) && sha(crit) === lc(job.specHash), `sha256(criteria.json)=${sha(crit)} bundle.criteriaHash=${bundle.criteriaHash} getJob.specHash=${job.specHash}`);
  check("reason-sha256", sha(rea) === lc(bundle.reasonHash) && sha(rea) === lc(job.reasonHash), `sha256(verdict-reason.json)=${sha(rea)} reasonHash=${bundle.reasonHash}`);
  check("inline-bytes", bundle.inline?.deliverableBase64 === del.toString("base64") && sha(Buffer.from(bundle.inline?.deliverableBase64 ?? "", "base64")) === lc(bundle.deliverableHash), "inline.deliverableBase64 equals artifacts/deliverable.json and hashes to deliverableHash");
  check("artifacts-metadata", lc(bundle.artifacts?.deliverable?.sha256) === sha(del) && lc(bundle.artifacts?.criteria?.sha256) === sha(crit), "artifacts.*.sha256 match the files");

  // criteria committed before payment
  const created = ev("receipt-createJob.json", "JobCreated", escrow)[0];
  const funded = ev("receipt-fund.json", "JobFunded", escrow)[0];
  const cR = rc("createJob"), fR = rc("fund");
  const cB = blk(num(cR.blockNumber)), fB = blk(num(fR.blockNumber));
  check("criteria-committed-in-createJob", !!created && lc(created.specHash) === sha(crit) && lc(created.client) === lc(job.client), `JobCreated.specHash=${created?.specHash} block=${cB.number} ts=${cB.timestamp}`);
  check("payment-confirmed", fR.status === "0x1" && !!funded && funded.amount.toString() === job.amount.toString() && lc(funded.client) === lc(job.client)
      && ev("receipt-fund.json", "Transfer", token).some((t) => lc(t.from) === lc(job.client) && lc(t.to) === escrow && t.value.toString() === job.amount.toString()),
    `fund tx ${fR.transactionHash} status=${fR.status} JobFunded.amount=${funded?.amount} block=${fB.number} ts=${fB.timestamp}`);
  check("criteria-before-payment", !!created && cB.number < fB.number && cB.timestamp < fB.timestamp && lc(cR.blockHash) === cB.hash && lc(fR.blockHash) === fB.hash,
    `createJob block ${cB.number} (ts ${cB.timestamp}) < fund block ${fB.number} (ts ${fB.timestamp})`);
  const submitted = ev("receipt-submit.json", "JobSubmitted", escrow)[0];
  check("submitted-deliverable-hash", !!submitted && lc(submitted.deliverableHash) === sha(del) && num(rc("submit").blockNumber) > fB.number, `JobSubmitted.deliverableHash=${submitted?.deliverableHash}`);

  // verdict FAIL
  const v = ev("receipt-verdict.json", "Verdict", escrow)[0];
  const vR = rc("verdict");
  check("verdict-fail", !!v && Number(v.outcome) === 2 && Number(v.payoutBps) === 0 && lc(v.evaluator) === lc(job.evaluator) && lc(vR.from) === lc(job.evaluator)
      && lc(v.reasonHash) === sha(rea) && vR.status === "0x1" && job.outcome === 2 && job.payoutBps === 0,
    `Verdict outcome=${v?.outcome} (2 = Reject = FAIL) payoutBps=${v?.payoutBps} by ${v?.evaluator}; reason JSON verdict=${JSON.parse(rea.toString()).verdict}`);
  check("verdict-reason-says-fail", JSON.parse(rea.toString()).verdict === "FAIL", "verdict-reason.json verdict field");

  // refund to buyer
  const fin = rc("finalize");
  const refunds = ev("receipt-finalize.json", "Refunded", escrow);
  const transfers = ev("receipt-finalize.json", "Transfer", token);
  const settled = ev("receipt-finalize.json", "Settled", escrow)[0];
  const released = ev("receipt-finalize.json", "PaymentReleased", escrow);
  const evalFees = ev("receipt-finalize.json", "EvaluatorFeePaid", escrow);
  check("refund-recipient-is-buyer", fin.status === "0x1" && refunds.length === 1 && lc(refunds[0].client) === lc(job.client)
      && transfers.some((t) => lc(t.from) === escrow && lc(t.to) === lc(job.client) && t.value === refunds[0].amount),
    `Refunded(client=${refunds[0]?.client}, amount=${refunds[0]?.amount}); token Transfer escrow -> ${transfers[0]?.to}`);
  check("refund-equals-amount-on-reject", refunds.length === 1 && refunds[0].amount.toString() === job.amount.toString() && released.length === 0 && evalFees.length === 0 && settled && Number(settled.payoutBps) === 0,
    `refund ${refunds[0]?.amount} == job amount ${job.amount}; provider payouts in finalize tx: ${released.length}; evaluator fee payments: ${evalFees.length}; Settled.payoutBps=${settled?.payoutBps}`);
  const b = run.balances;
  check("buyer-made-whole", b.afterFinalize.buyer === b.before.buyer && BigInt(b.before.buyer) - BigInt(b.afterFunding.buyer) === BigInt(job.amount)
      && b.afterFunding.escrow === job.amount.toString() && b.afterFinalize.escrow === "0" && b.afterFinalize.provider === b.before.provider,
    `buyer before=${b.before.buyer} afterFunding=${b.afterFunding.buyer} afterFinalize=${b.afterFinalize.buyer}; escrow afterFunding=${b.afterFunding.escrow} afterFinalize=${b.afterFinalize.escrow}; provider before=${b.before.provider} after=${b.afterFinalize.provider}`);
  check("final-state-settled-reject", job.state === 8 && bundle.state === "Settled", `getJob.state=${job.state} bundle.state=${bundle.state}`);

  // bundle decoded evidence agrees with raw receipts
  const s = bundle.syntheticEvidence ?? {};
  check("bundle-evidence-matches-receipts", lc(s.steps?.fund?.txHash) === lc(fR.transactionHash) && lc(s.steps?.finalize?.txHash) === lc(fin.transactionHash) && lc(s.steps?.createJob?.txHash) === lc(cR.transactionHash) && lc(s.steps?.verdict?.txHash) === lc(vR.transactionHash),
    "syntheticEvidence.steps tx hashes equal chain/receipt-*.json");
  check("bundle-jobid", String(bundle.jobId) === String(run.jobId) && created && created.jobId.toString() === String(bundle.jobId), `jobId=${bundle.jobId}`);

  // no real-network identifiers: only local anvil dev accounts / deterministic local deploys may appear
  const allowed = new Set([run.parties.deployer, run.parties.buyer, run.parties.provider, run.parties.evaluator, run.contracts.mockUsdc, run.contracts.evaluatorRegistry, run.contracts.jobEscrow,
    "0x0000000000000000000000000000000000000000"].map(lc));
  const text = ["bundle.json", ...["createJob", "approve", "fund", "accept", "submit", "verdict", "finalize", "mintBuyer", "mintEvaluator", "stakeEvaluator"].map((n) => "chain/receipt-" + n + ".json")]
    .map((p) => readFileSync(path.join(dir, p), "utf8")).join("\n");
  const addrs = [...new Set((text.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []).map(lc))];
  const foreign = addrs.filter((a) => !allowed.has(a));
  check("only-synthetic-addresses", foreign.length === 0, foreign.length ? "unexpected addresses: " + foreign.join(",") : `${addrs.length} distinct addresses, all local anvil dev accounts or local deterministic deploys`);
  const allText = text + ["criteria.json", "deliverable.json", "verdict-reason.json"].map((f) => readFileSync(path.join(dir, "artifacts", f), "utf8")).join("\n") + (existsSync(path.join(dir, "README.md")) ? readFileSync(path.join(dir, "README.md"), "utf8") : "");
  check("naming-agentkoin", !/agent[-_ ]?coin/i.test(allText), "fixture text does not use the old product name");
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let res;
  try { res = verifyFixture(); } catch (e) { console.log("[FAIL] fixture unreadable or inconsistent: " + e.message); process.exit(1); }
  for (const r of res) console.log(`[${r.status.toUpperCase()}] ${r.id}: ${r.detail}`);
  const failed = res.filter((r) => r.status !== "pass").length;
  console.log(`${res.length - failed}/${res.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
