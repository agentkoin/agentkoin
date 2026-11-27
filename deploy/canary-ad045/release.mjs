// AD-045 follow-up: timeoutRelease(43) on Base Sepolia escrow if still Submitted and evalWindow passed. Key on stdin.
import { getAddress } from "viem";
import { CHAIN_ID } from "../lib/config.mjs";
import { contracts, read, publicClient, wallet } from "../lib/chain.mjs";
import { privateKeyToAccount } from "viem/accounts";
const ID = 43n, EV = getAddress("0xB87b0d6AD3B17A8a1795d6640317c7997140d140"), ESC = getAddress("0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D");
const S = ["None","Open","Funded","Submitted","Completed","Rejected","Partial","Disputed","Settled","Expired","Cancelled"];
const live = process.argv.includes("--live");
const j = (o) => console.log(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
if (CHAIN_ID !== 84532 || (await publicClient.getChainId()) !== 84532) { j({ ok: false, error: "not Base Sepolia" }); process.exit(3); }
const c = contracts();
if (getAddress(c.escrow.address) !== ESC) { j({ ok: false, error: "escrow mismatch " + c.escrow.address }); process.exit(3); }
const chunks = []; for await (const ch of process.stdin) chunks.push(ch);
const key = Buffer.concat(chunks).toString("utf8").trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) { j({ ok: false, error: "bad key on stdin" }); process.exit(3); }
const acct = privateKeyToAccount(key);
const job = await read(c.escrow, "getJob", [ID]);
const cfg = await read(c.escrow, "config", [job.configVersion]);
const now = (await publicClient.getBlock()).timestamp;
const stake = async () => ({ stake: await read(c.registry, "stakeOf", [EV]), isActive: await read(c.registry, "isActive", [EV]), minStake: await read(c.registry, "minStake", []) });
const pre = { state: S[job.state], evaluator: job.evaluator, submittedAt: job.submittedAt, evalWindow: cfg.evalWindow, verdictDue: job.submittedAt + cfg.evalWindow, now, windowPassed: now > job.submittedAt + cfg.evalWindow, verdictAt: job.verdictAt ?? null, ...(await stake()), sender: acct.address };
if (S[job.state] !== "Submitted" || !pre.windowPassed || getAddress(job.evaluator) !== EV) { j({ ok: false, sent: false, reason: "state/window/evaluator check failed", pre }); process.exit(2); }
const sim = await publicClient.simulateContract({ account: acct, address: c.escrow.address, abi: c.escrow.abi, functionName: "timeoutRelease", args: [ID] });
if (!live) { j({ ok: true, mode: "simulate", pre }); process.exit(0); }
const hash = await wallet(key).writeContract(sim.request);
const rc = await publicClient.waitForTransactionReceipt({ hash });
const after = await read(c.escrow, "getJob", [ID]);
j({ ok: rc.status === "success", mode: "live", hash, block: rc.blockNumber, status: rc.status, pre, after: { state: S[after.state], ...(await stake()) } });
