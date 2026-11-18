#!/usr/bin/env node
// bbv-job2 lifecycle steps after funding. ACTION=submit | finalize | status
//   submit  : provider submit(jobId, sha256(deliverable.json)). Starts the 1 h evalWindow. Coordinate with bbv first.
//   finalize: after the 600 s challenge window; checks payouts against schedule.json.
//   status  : read-only.
// REHEARSAL=1 (anvil fork, impersonation, reads fork-fund.json) or CONFIRM=1 (LIVE, needs Carter's yes; reads live-fund.json).
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DIR, "..", "..");
const req = createRequire(path.join(ROOT, "agent", "package.json"));
const { createPublicClient, createWalletClient, http, getAddress, defineChain } = await import(pathToFileURL(req.resolve("viem")).href);
const { privateKeyToAccount } = await import(pathToFileURL(req.resolve("viem/accounts")).href);
const j = (o) => JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v));
const log = (o) => console.log(j(o));
const die = (m) => { console.error("REFUSING: " + m); process.exit(1); };

const ACTION = process.env.ACTION ?? "status";
const REHEARSAL = process.env.REHEARSAL === "1";
const RPC_URL = process.env.RPC_URL ?? (REHEARSAL ? "http://127.0.0.1:8547" : "https://sepolia.base.org");
const loop = ["127.0.0.1", "localhost"].includes(new URL(RPC_URL).hostname);
if (REHEARSAL !== loop) die("REHEARSAL=1 needs loopback RPC; live needs a public RPC");
if (ACTION !== "status" && !REHEARSAL && process.env.CONFIRM !== "1") die("live write needs CONFIRM=1 (and Carter's typed yes)");

const fund = JSON.parse(readFileSync(path.join(DIR, REHEARSAL ? "fork-fund.json" : "live-fund.json"), "utf8"));
const ESCROW = getAddress("0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c");
const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const PROVIDER = getAddress("0x745528C4E0CBdA5759175A660da06d0aaA72db7F");
const CLIENT = getAddress("0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e");
const jobId = BigInt(fund.jobId);
const delivBytes = readFileSync(path.join(DIR, "deliverable.json"));
const DELIV = "0x" + createHash("sha256").update(delivBytes).digest("hex");
const schedule = JSON.parse(readFileSync(path.join(DIR, "schedule.json"), "utf8"));

const abiE = JSON.parse(readFileSync(path.join(ROOT, "out/JobEscrow.sol/JobEscrow.json"), "utf8")).abi;
const abiU = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }];
const chain = defineChain({ id: 84532, name: "Base Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
const pc = createPublicClient({ chain, transport: http(RPC_URL, { retryCount: 4, retryDelay: 400 }), cacheTime: 0 });
if ((await pc.getChainId()) !== 84532) die("chainId");
const E = { address: ESCROW, abi: abiE };
const rd = (f, a) => pc.readContract({ ...E, functionName: f, args: a });
const bal = (a) => pc.readContract({ address: USDC, abi: abiU, functionName: "balanceOf", args: [a] });
const STATES = ["None", "Open", "Funded", "Submitted", "Completed", "Rejected", "Partial", "Disputed", "Settled", "Expired", "Cancelled"];
const job = await rd("getJob", [jobId]);
const gs = await rd("getSchedule", [jobId]);
const snap = { jobId, state: STATES[job.state], payoutBps: job.payoutBps, submittedAt: job.submittedAt, verdictAt: job.verdictAt, deliverableHash: job.deliverableHash, reasonHash: job.reasonHash, schedule: gs };
log({ action: ACTION, mode: REHEARSAL ? "rehearsal" : "live", ...snap });
if (ACTION === "status") process.exit(0);

async function signer(role) {
  if (REHEARSAL) { await pc.request({ method: "anvil_impersonateAccount", params: [role] }); return role; }
  const file = role === PROVIDER ? "testnet-provider.key" : "testnet-deployer.key";
  const a = privateKeyToAccount(readFileSync(path.join(ROOT, ".secrets", file), "utf8").trim());
  if (getAddress(a.address) !== role) die("key/address mismatch");
  return a;
}
async function tx(account, f, a) {
  const blk = await pc.getBlock();
  const fees = { maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: blk.baseFeePerGas * 2n + 1_000_000n };
  const { request } = await pc.simulateContract({ ...E, functionName: f, args: a, account, ...fees });
  const wc = createWalletClient({ account, chain, transport: http(RPC_URL) });
  const hash = await wc.writeContract(request);
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== "success") die(`${f} reverted ${hash}`);
  return { hash, block: r.blockNumber, gasUsed: r.gasUsed };
}

if (ACTION === "submit") {
  if (STATES[job.state] !== "Funded") die(`state ${STATES[job.state]} != Funded`);
  if (gs.docHash.toLowerCase() !== fund.schedule.docHash.toLowerCase()) die("schedule changed?");
  if (!REHEARSAL) {
    const r = await fetch("https://agentcoinhq.com/jobs/2/deliverable.json");
    const b = Buffer.from(await r.arrayBuffer());
    const h = "0x" + createHash("sha256").update(b).digest("hex");
    log({ liveDeliverable: { status: r.status, contentType: r.headers.get("content-type"), bytes: b.length, sha256: h } });
    if (r.status !== 200 || h !== DELIV || b.length <= 256) die("live deliverable not served exactly (deploy /jobs/2/ first)");
  }
  const t = await tx(await signer(PROVIDER), "submit", [jobId, DELIV]);
  log({ submit: t, evalWindowEndsAt: (await rd("getJob", [jobId])).submittedAt + 3600n });
  writeFileSync(path.join(DIR, REHEARSAL ? "fork-submit.json" : "live-submit.json"), j({ jobId, deliverableHash: DELIV, ...t }) + "\n");
}
if (ACTION === "finalize") {
  if (!["Completed", "Rejected", "Partial"].includes(STATES[job.state])) die(`state ${STATES[job.state]} is not a verdict state`);
  const p0 = await bal(PROVIDER), c0 = await bal(CLIENT);
  const t = await tx(await signer(CLIENT), "finalize", [jobId]);
  const p1 = await bal(PROVIDER), c1 = await bal(CLIENT);
  const expP = (BigInt(fund.amount) * BigInt(job.payoutBps)) / 10000n;
  const inTable = schedule.bps_by_pass_count.includes(Number(job.payoutBps));
  const out = { jobId, finalize: t, payoutBps: job.payoutBps, inTable, providerDelta: p1 - p0, clientDelta: c1 - c0, expectedProvider: expP, expectedClient: BigInt(fund.amount) - expP };
  log(out);
  writeFileSync(path.join(DIR, REHEARSAL ? "fork-finalize.json" : "live-finalize.json"), j(out) + "\n");
  if (!inTable || p1 - p0 !== expP || c1 - c0 !== BigInt(fund.amount) - expP) die("payout mismatch");
}
