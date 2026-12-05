#!/usr/bin/env node
// AD-044: run ONE queued canary request end to end on Base Sepolia (84532) only, unattended and idempotent.
//   default (dry run): preflight only, sends nothing, loads no client key. Checks: request exists and is queued (or
//     funded but not yet submitted), evaluator registry.isActive, client USDC >= amount, client/provider ETH above
//     the gas floor, and the deadline math (submit deadline, verdict due = submittedAt + evalWindow) for a run now
//     or at --at <ISO>.
//   --live: same preflight, then USDC.approve + JobEscrow.createAndFund (client = deployer key read from STDIN, never
//     printed) and JobEscrow.submit(sha256("agentkoin-canary:<id>")) from the provider key, so the evaluator can judge
//     at once. Idempotent: a request already marked funded is never funded again (only its submit is retried).
// Prints one JSON line (ok, phase, jobId, deadline, verdictDueBy, txs | error). Exit 0 = done, 2 = retryable, 3 = fatal.
import { createHash } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { getAddress, parseEventLogs, formatEther } from "viem";
import { AGENT_DIR, NETWORK, CHAIN_ID, roleKey } from "../lib/config.mjs";
import { CanaryQueue } from "../lib/evaluator-onboarding.mjs";
import { jcs } from "../lib/canonical.mjs";
import { checkDeadlineSeconds } from "../lib/deadline-limit.mjs";

const { values: a } = parseArgs({ options: { request: { type: "string" }, live: { type: "boolean", default: false }, at: { type: "string" }, "deadline-seconds": { type: "string", default: "3600" }, "window-end": { type: "string" }, "min-client-eth": { type: "string", default: "0.00002" }, "min-provider-eth": { type: "string", default: "0.000005" } } });
checkDeadlineSeconds(a["deadline-seconds"], { field: "--deadline-seconds" }); // AD-076: our own jobs stay <= 30 days
const out = (o, code) => { console.log(JSON.stringify({ at: new Date().toISOString(), mode: a.live ? "live" : "dry-run", request: a.request, ...o }, (k, v) => (typeof v === "bigint" ? v.toString() : v))); process.exit(code); };
const fatal = (error, extra = {}) => out({ ok: false, fatal: true, error, ...extra }, 3);
const retry = (error, extra = {}) => out({ ok: false, retryable: true, error, ...extra }, 2);
const iso = (s) => new Date(Number(s) * 1000).toISOString();
if (CHAIN_ID !== 84532) fatal(`refusing chainId ${CHAIN_ID} (Base Sepolia only)`);
if (!a.request) fatal("--request <id> required");

const canarySpec = (r) => ({ v: "agentkoin-canary/v1", requestId: r.id, evaluator: r.address, amount: r.amount, deliverable: "sha256 of the UTF-8 string agentkoin-canary:<requestId>", outcome: "Complete if the submitted deliverableHash equals that sha256, else Reject" });
const specHashOf = (r) => "0x" + createHash("sha256").update(jcs(canarySpec(r))).digest("hex");
const deliverableOf = (r) => "0x" + createHash("sha256").update(`agentkoin-canary:${r.id}`).digest("hex");

const stateDir = process.env.SERVICE_STATE_DIR ?? path.join(AGENT_DIR, ".state", NETWORK);
const queue = new CanaryQueue(path.join(stateDir, "canary-queue.jsonl"));
const r = queue.entries().find((e) => e.id === a.request);
if (!r) fatal("request not found in queue", { queueFile: queue.file });
if (!["queued", "funded"].includes(r.status)) fatal(`request status ${r.status}`, { entry: r });

let chain;
try {
  chain = await import("../lib/chain.mjs");
  await chain.assertChain();
} catch (e) { retry(`rpc: ${String(e.shortMessage ?? e.message).slice(0, 160)}`); }
const { contracts, read, send, wallet, publicClient } = chain;
const { privateKeyToAccount } = await import("viem/accounts");
const c = contracts();
const S = ["None", "Open", "Funded", "Submitted", "Completed", "Rejected", "Partial", "Disputed", "Settled", "Expired", "Cancelled"];

let stdinKey = null;
if (a.live) { const chunks = []; for await (const ch of process.stdin) chunks.push(ch); stdinKey = Buffer.concat(chunks).toString("utf8").trim(); if (!/^0x[0-9a-fA-F]{64}$/.test(stdinKey)) fatal("--live needs the client key on stdin"); }
const CLIENT = "0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e"; // testnet deployer / canary client (job 41's client)
const clientAddr = stdinKey ? privateKeyToAccount(stdinKey).address : CLIENT;
if (getAddress(clientAddr) !== getAddress(CLIENT)) fatal("client key does not match the canary client address");
const providerKey = roleKey("provider");
const providerAddr = privateKeyToAccount(providerKey).address;
const ev = getAddress(r.address);

const pre = {};
try {
  const now = BigInt((await publicClient.getBlock()).timestamp);
  const at = a.at ? BigInt(Math.floor(Date.parse(a.at) / 1000)) : now;
  const cfgV = await read(c.escrow, "currentConfigVersion", []);
  const cfg = await read(c.escrow, "config", [cfgV]);
  const amount = BigInt(r.amount);
  Object.assign(pre, {
    escrow: c.escrow.address, evaluator: ev, client: clientAddr, provider: providerAddr, amount: r.amount, queueStatus: r.status,
    evaluatorActive: await read(c.registry, "isActive", [ev]), evaluatorStake: await read(c.registry, "stakeOf", [ev]), minStake: await read(c.registry, "minStake", []),
    clientUsdc: await read(c.usdc, "balanceOf", [clientAddr]), clientEth: formatEther(await publicClient.getBalance({ address: clientAddr })), providerEth: formatEther(await publicClient.getBalance({ address: providerAddr })),
    configVersion: cfgV, evalWindowSec: cfg.evalWindow, instantThreshold: cfg.instantThreshold,
    plannedAt: iso(at), plannedSubmitDeadline: iso(at + BigInt(a["deadline-seconds"])), plannedVerdictDueBy: iso(at + 60n + cfg.evalWindow),
  });
  if (a["window-end"]) pre.verdictDueInsideWindow = Number(at + 60n + cfg.evalWindow) * 1000 <= Date.parse(a["window-end"]);
  const problems = [];
  if (r.status === "queued") {
    if (!pre.evaluatorActive) problems.push(`evaluator not isActive (stake ${pre.evaluatorStake} < minStake ${pre.minStake}); createAndFund would revert EvaluatorNotActive`);
    if (pre.clientUsdc < amount) problems.push(`client test USDC ${pre.clientUsdc} < ${amount}`);
    if (Number(pre.clientEth) < Number(a["min-client-eth"])) problems.push(`client ETH ${pre.clientEth} < ${a["min-client-eth"]}`);
  }
  if (Number(pre.providerEth) < Number(a["min-provider-eth"])) problems.push(`provider ETH ${pre.providerEth} < ${a["min-provider-eth"]}`);
  pre.problems = problems;
  if (problems.length) retry("preflight: " + problems.join("; "), { preflight: pre });
} catch (e) { retry(`preflight rpc: ${String(e.shortMessage ?? e.message).slice(0, 160)}`, { preflight: pre }); }

if (!a.live) out({ ok: true, phase: "dry-run-ok", preflight: pre }, 0);

// ---- live ----
let jobId = r.jobId ? BigInt(r.jobId) : null;
const res = { approveTx: r.approveTx ?? null, fundTx: r.fundTx ?? null, submitTx: null };
if (r.status === "queued") {
  try {
    const w = wallet(stdinKey);
    const amount = BigInt(r.amount);
    const deadline = BigInt((await publicClient.getBlock()).timestamp) + BigInt(a["deadline-seconds"]);
    const t1 = await send(w, c.usdc, "approve", [c.escrow.address, amount]);
    res.approveTx = t1.hash;
    const t2 = await send(w, c.escrow, "createAndFund", [providerAddr, ev, amount, deadline, specHashOf(r)]);
    res.fundTx = t2.hash;
    const logs = parseEventLogs({ abi: c.escrow.abi, eventName: "JobCreated", logs: t2.receipt.logs });
    jobId = logs[0].args.jobId;
    queue.append({ id: r.id, status: "funded", approveTx: t1.hash, fundTx: t2.hash, jobId: String(jobId), jobIdHint: String(jobId), at: Math.floor(Date.now() / 1000), by: "canary-one.mjs (AD-044)" });
  } catch (e) {
    if (res.fundTx === null && res.approveTx !== null) retry(`createAndFund: ${String(e.shortMessage ?? e.message).slice(0, 160)}`, res);
    retry(`fund: ${String(e.shortMessage ?? e.message).slice(0, 160)}`, res);
  }
}
if (jobId === null) fatal("funded entry without jobId; check the queue by hand", { entry: r });
let j = await read(c.escrow, "getJob", [jobId]);
if (S[j.state] === "Funded") {
  try {
    const t3 = await send(wallet(providerKey), c.escrow, "submit", [jobId, deliverableOf(r)]);
    res.submitTx = t3.hash;
    j = await read(c.escrow, "getJob", [jobId]);
    queue.append({ id: r.id, status: "submitted", jobId: String(jobId), submitTx: t3.hash, at: Math.floor(Date.now() / 1000) });
  } catch (e) { retry(`submit job ${jobId}: ${String(e.shortMessage ?? e.message).slice(0, 160)}`, { jobId, ...res }); }
}
const cfg = await read(c.escrow, "config", [j.configVersion]);
out({ ok: S[j.state] === "Submitted", phase: "done", jobId, state: S[j.state], evaluator: ev, deadline: iso(j.deadline), submittedAt: j.submittedAt ? iso(j.submittedAt) : null, verdictDueBy: j.submittedAt ? iso(j.submittedAt + cfg.evalWindow) : null, deliverableHash: j.deliverableHash, ...res }, S[j.state] === "Submitted" ? 0 : 3);
