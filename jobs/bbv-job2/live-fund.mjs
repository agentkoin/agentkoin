#!/usr/bin/env node
// bbv-job2: USDC.approve(v06, 500000) + JobEscrow v0.6 createAndFundScheduled.
//
// Two modes, same code path:
//   REHEARSAL=1 RPC_URL=http://127.0.0.1:8547  -> anvil fork only; impersonated deployer; no key read.
//   CONFIRM=1   RPC_URL=https://sepolia.base.org -> LIVE Base Sepolia (needs Carter's typed yes).
// Never prints keys. Refuses chainId != 84532. Refuses loopback RPC in live mode and non-loopback in rehearsal.
// Refuses unless: registry.isSlasher(v06) (executeSlasher ran), evaluator active with exposure room,
// criteria_id from POST /work-acceptance/criteria == sha256(criteria.json) == schedule.criteria_sha256,
// and the on-chain schedule args are re-derived from schedule.json/criteria.json and match.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DIR, "..", "..");
const req = createRequire(path.join(ROOT, "agent", "package.json"));
const viem = await import(pathToFileURL(req.resolve("viem")).href);
const { createPublicClient, createWalletClient, http, getAddress, defineChain, parseEventLogs } = viem;
const { privateKeyToAccount } = await import(pathToFileURL(req.resolve("viem/accounts")).href);

const ESCROW = getAddress("0xd6E00d3419C16a3bEE1B8CC030A7062bf2014b2c");
const REGISTRY = getAddress("0x30576DE005df028D1947C56dEcc85a2a5612036a");
const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const CLIENT = getAddress("0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e");
const PROVIDER = getAddress("0x745528C4E0CBdA5759175A660da06d0aaA72db7F");
const EVAL = getAddress("0xB87b0d6AD3B17A8a1795d6640317c7997140d140");
const AMOUNT = 500_000n; // 0.5 test USDC (AD-014 job 2 runbook)
const DEADLINE_SECS = 604_800n; // 7 days
const GAS_CAP = 500_000n; // fork: approve 55,437 + createAndFundScheduled 390,930
const j = (o) => JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v));
const log = (o) => console.log(j(o));
const sha = (b) => createHash("sha256").update(b).digest("hex");
const die = (m) => { console.error("REFUSING: " + m); process.exit(1); };

const REHEARSAL = process.env.REHEARSAL === "1";
const RPC_URL = process.env.RPC_URL ?? (REHEARSAL ? "http://127.0.0.1:8547" : "https://sepolia.base.org");
const loop = ["127.0.0.1", "localhost"].includes(new URL(RPC_URL).hostname);
if (REHEARSAL && !loop) die("REHEARSAL=1 needs a loopback (anvil fork) RPC");
if (!REHEARSAL) {
  if (process.env.CONFIRM !== "1") die("live broadcast needs CONFIRM=1 (and Carter's typed yes)");
  if (loop) die("loopback RPC in live mode");
}

// ---- documents -> on-chain args (re-derived, never typed by hand)
const scheduleBytes = readFileSync(path.join(DIR, "schedule.json"));
const criteriaBytes = readFileSync(path.join(DIR, "criteria.json"));
const schedule = JSON.parse(scheduleBytes.toString("utf8"));
const criteria = JSON.parse(criteriaBytes.toString("utf8"));
const docHash = "0x" + sha(scheduleBytes);
const criteriaSha = sha(criteriaBytes);
const derived = criteria.criteria.filter((c) => c.required === true).map((c) => c.id);
if (j(derived) !== j(schedule.required)) die("schedule.required != criteria required ids in order");
if (schedule.onchain.requiredTotal !== derived.length) die("requiredTotal != derived required count");
if (schedule.bps_by_pass_count.length !== derived.length + 1) die("bps table length");
let packed = 0n;
schedule.bps_by_pass_count.forEach((b, k) => { packed |= BigInt(b) << BigInt(16 * k); });
if (packed !== BigInt(schedule.onchain.bpsTable)) die("packed bps_by_pass_count != schedule.onchain.bpsTable");
if (schedule.criteria_sha256 !== criteriaSha) die("schedule.criteria_sha256 != sha256(criteria.json)");
if (getAddress(schedule.escrow) !== ESCROW || getAddress(schedule.asset) !== USDC) die("schedule escrow/asset");

// ---- criteria_id from the POST response (live) or the proposed hash (rehearsal)
const respPath = process.env.CRITERIA_RESPONSE ?? path.join(DIR, "criteria-commit-response.json");
let criteriaId;
if (existsSync(respPath)) {
  const r = JSON.parse(readFileSync(respPath, "utf8"));
  criteriaId = String(r.criteria_id ?? "").toLowerCase().replace(/^0x/, "");
} else if (REHEARSAL) {
  criteriaId = criteriaSha;
} else die("missing criteria-commit-response.json; POST the criteria first");
if (criteriaId !== criteriaSha) die(`criteria_id ${criteriaId} != sha256(criteria.json) ${criteriaSha}; rebuild schedule, do not fund`);
const specHash = "0x" + criteriaId;
const sched = { docHash, requiredTotal: derived.length, bpsTable: packed };

// ---- clients
const abiE = JSON.parse(readFileSync(path.join(ROOT, "out/JobEscrow.sol/JobEscrow.json"), "utf8")).abi;
const abiR = JSON.parse(readFileSync(path.join(ROOT, "out/EvaluatorRegistry.sol/EvaluatorRegistry.json"), "utf8")).abi;
const abiU = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
];
const chain = defineChain({ id: 84532, name: "Base Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
const pc = createPublicClient({ chain, transport: http(RPC_URL, { retryCount: 4, retryDelay: 400 }), cacheTime: 0 });
if ((await pc.getChainId()) !== 84532) die("chainId != 84532");
let account;
if (REHEARSAL) {
  await pc.request({ method: "anvil_impersonateAccount", params: [CLIENT] });
  account = CLIENT;
} else {
  account = privateKeyToAccount(readFileSync(path.join(ROOT, ".secrets", "testnet-deployer.key"), "utf8").trim());
  if (getAddress(account.address) !== CLIENT) die("deployer key does not match expected client address");
}
const wc = createWalletClient({ account, chain, transport: http(RPC_URL) });
const E = { address: ESCROW, abi: abiE }, R = { address: REGISTRY, abi: abiR }, U = { address: USDC, abi: abiU };
const rd = (c, f, a = []) => pc.readContract({ ...c, functionName: f, args: a });

// ---- preflight
if ((await pc.getCode({ address: ESCROW }))?.length < 100) die("no code at v0.6 escrow");
const isSlasher = await rd(R, "isSlasher", [ESCROW]);
if (!isSlasher) die("registry.isSlasher(v0.6) is false: executeSlasher has not run; lockExposure would revert");
if (!(await rd(R, "isActive", [EVAL]))) die("evaluator not active");
const avail = await rd(R, "availableExposure", [EVAL]);
if (avail < AMOUNT) die(`evaluator exposure room ${avail} < ${AMOUNT}`);
const blk = await pc.getBlock();
const prio = 1_000_000n; // 0.001 gwei cap, same as agent/lib/chain.mjs
const fees = { maxPriorityFeePerGas: prio, maxFeePerGas: blk.baseFeePerGas * 2n + prio };
const eth = await pc.getBalance({ address: CLIENT });
const usdc = await rd(U, "balanceOf", [CLIENT]);
const jobCount = await rd(E, "jobCount");
const deadline = blk.timestamp + DEADLINE_SECS;
const costCap = GAS_CAP * fees.maxFeePerGas * 2n + 100_000n; // + L1 data fee margin
log({ mode: REHEARSAL ? "REHEARSAL (anvil fork)" : "LIVE", rpc: new URL(RPC_URL).host, block: blk.number, client: CLIENT, eth, usdc, jobCount, nextJobId: jobCount + 1n, deadline, specHash, schedule: sched, fees, costCap });
if (usdc < AMOUNT) die(`client USDC ${usdc} < ${AMOUNT}`);
if (eth < costCap) die(`client ETH ${eth} < conservative cap ${costCap}`);

async function tx(c, f, a) {
  const { request } = await pc.simulateContract({ ...c, functionName: f, args: a, account, ...fees });
  const hash = await wc.writeContract(request);
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== "success") die(`${f} reverted ${hash}`);
  return { hash, block: r.blockNumber, gasUsed: r.gasUsed, costWei: r.gasUsed * r.effectiveGasPrice + (r.l1Fee ?? 0n), logs: r.logs };
}
const allowance = await rd(U, "allowance", [CLIENT, ESCROW]);
const t1 = allowance >= AMOUNT ? { skipped: "allowance already >= amount", allowance } : await tx(U, "approve", [ESCROW, AMOUNT]);
log({ approve: t1 });
const t2 = await tx(E, "createAndFundScheduled", [PROVIDER, EVAL, AMOUNT, deadline, specHash, sched]);
const created = parseEventLogs({ abi: abiE, logs: t2.logs, eventName: "JobCreated" }).filter((l) => getAddress(l.address) === ESCROW);
if (created.length !== 1) die("could not find exactly one JobCreated log in the funding receipt");
delete t1.logs; delete t2.logs;
log({ createAndFundScheduled: t2, jobIdFromEvent: created[0].args.jobId });

// ---- read back: what babyblueviper1 checks before signing
const jobId = created[0].args.jobId; // from the event, not jobCount (no race with other creators)
const job = await rd(E, "getJob", [jobId]);
const gs = await rd(E, "getSchedule", [jobId]);
const checks = {
  docHash_eq_sha256_schedule_json: gs.docHash.toLowerCase() === docHash,
  requiredTotal_eq_4: Number(gs.requiredTotal) === derived.length,
  bpsTable_eq_packed: gs.bpsTable === BigInt(schedule.onchain.bpsTable),
  specHash_eq_criteria_sha256: job.specHash.toLowerCase() === specHash,
  evaluator_eq_bbv: getAddress(job.evaluator) === EVAL,
  provider_eq: getAddress(job.provider) === PROVIDER,
  amount_eq: job.amount === AMOUNT,
  state_Funded: Number(job.state) === 2,
};
const out = {
  mode: REHEARSAL ? "rehearsal" : "live", chainId: 84532, escrow: ESCROW, jobId, client: CLIENT, provider: PROVIDER, evaluator: EVAL,
  amount: AMOUNT, deadline, specHash, schedule: { docHash: gs.docHash, requiredTotal: gs.requiredTotal, bpsTable: "0x" + gs.bpsTable.toString(16) },
  txs: { approve: t1, createAndFundScheduled: t2 }, checks,
  balancesAfter: { eth: await pc.getBalance({ address: CLIENT }), usdc: await rd(U, "balanceOf", [CLIENT]) },
};
const outPath = path.join(DIR, REHEARSAL ? "fork-fund.json" : "live-fund.json");
writeFileSync(outPath, JSON.stringify(JSON.parse(j(out)), null, 2) + "\n");
log({ wrote: path.relative(ROOT, outPath), jobId, checks });
if (!Object.values(checks).every(Boolean)) die("post-fund read-back mismatch: do NOT submit; tell bbv");
