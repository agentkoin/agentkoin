#!/usr/bin/env node
// LOCAL ONLY keeper CLI (A-1b, A-1e, v0.1.2 k-of-n). Run one process per keeper key: DeployLocal
// allowlists Anvil #7, #8, #9 with threshold 2, so a deposit is credited once two of them voted the same
// values. It verifies each Transfer log into a watched route off-chain (finality depth, canonical block
// hash, token/route/from/value) and votes factory.attestDeposit(offer, txHash, logIndex, from, value, refundOnly).
// Usage:
//   node scripts/keeper.mjs [--keeper 0|1|2] [--once] [--interval-ms 2000] [--from-block N]
//        [--confirmations N] [--finalized-tag] [--offers offers.json] [--start-sweep] [--sweep] [--refund]
// Key: --keeper i selects Anvil keeper key #(7+i); AGENTCOIN_KEEPER_KEY overrides. Default offer set =
// the x402 demo offer (agent/x402/server.mjs). --refund attests in refund mode only. --confirmations
// defaults to AGENTCOIN_KEEPER_CONFIRMATIONS or 2; --finalized-tag also bounds by the RPC `finalized`
// block (default off on Anvil 31337, where it falls back to depth).
import { readFileSync } from "node:fs";
import { contracts, wallet, assertChain } from "../lib/chain.mjs";
import { KEEPER_KEYS } from "../lib/config.mjs";
import { keeperPass, DEFAULT_CONFIRMATIONS } from "../lib/keeper.mjs";
import { offer } from "../x402/server.mjs";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);

await assertChain();
const c = contracts();
const idx = Number(opt("--keeper", 0));
if (!(idx in KEEPER_KEYS)) throw new Error(`--keeper must be 0..${KEEPER_KEYS.length - 1}`);
const signer = wallet(process.env.AGENTCOIN_KEEPER_KEY ?? KEEPER_KEYS[idx]);
const offers = flag("--offers")
  ? JSON.parse(readFileSync(opt("--offers"), "utf8")).map((o) => ({ ...o, amount: BigInt(o.amount), deadlineSeconds: BigInt(o.deadlineSeconds) }))
  : [offer()];
let fromBlock = BigInt(opt("--from-block", c.d.deployBlock ?? 0));
const confirmations = BigInt(opt("--confirmations", DEFAULT_CONFIRMATIONS));
const intervalMs = Number(opt("--interval-ms", 2000));
const ser = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

do {
  const out = await keeperPass({
    c,
    offers,
    signer,
    fromBlock,
    confirmations,
    useFinalizedTag: flag("--finalized-tag") ? true : undefined,
    startSweep: flag("--start-sweep"),
    sweep: flag("--sweep"),
    refund: flag("--refund"),
  });
  console.log(ser(out));
  fromBlock = BigInt(out.nextFromBlock);
  if (flag("--once")) break;
  await new Promise((r) => setTimeout(r, intervalMs));
} while (true);
