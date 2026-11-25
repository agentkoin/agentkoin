// AD-045: send 0.2 test USDC (200000 units) on Base Sepolia from the testnet deployer to babyblueviper1. Key on stdin.
import { getAddress } from "viem";
import { CHAIN_ID } from "../lib/config.mjs";
import { contracts, read, publicClient, wallet } from "../lib/chain.mjs";
import { privateKeyToAccount } from "viem/accounts";
const TO = getAddress("0xB87b0d6AD3B17A8a1795d6640317c7997140d140"), AMT = 200000n, FROM = getAddress("0x78e2C0164A80F3e337AE17e3bA4b8EA2C0Fa488e");
const live = process.argv.includes("--live");
const j = (o) => console.log(JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
if (CHAIN_ID !== 84532 || (await publicClient.getChainId()) !== 84532) { j({ ok: false, error: "not Base Sepolia" }); process.exit(3); }
const chunks = []; for await (const ch of process.stdin) chunks.push(ch);
const key = Buffer.concat(chunks).toString("utf8").trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) { j({ ok: false, error: "bad key on stdin" }); process.exit(3); }
const acct = privateKeyToAccount(key);
if (getAddress(acct.address) !== FROM) { j({ ok: false, error: "key is not the testnet deployer" }); process.exit(3); }
const c = contracts();
const before = { from: await read(c.usdc, "balanceOf", [FROM]), to: await read(c.usdc, "balanceOf", [TO]) };
const sim = await publicClient.simulateContract({ account: acct, address: c.usdc.address, abi: c.usdc.abi, functionName: "transfer", args: [TO, AMT] });
if (!live) { j({ ok: true, mode: "simulate", usdc: c.usdc.address, simResult: sim.result, before }); process.exit(0); }
const w = wallet(key);
const hash = await w.writeContract(sim.request);
const rc = await publicClient.waitForTransactionReceipt({ hash });
const after = { from: await read(c.usdc, "balanceOf", [FROM]), to: await read(c.usdc, "balanceOf", [TO]) };
j({ ok: rc.status === "success", mode: "live", hash, status: rc.status, block: rc.blockNumber, before, after });
