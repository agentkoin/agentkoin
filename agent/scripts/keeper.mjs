#!/usr/bin/env node
// LOCAL ONLY keeper CLI (A-1b, A-1e). The signer must be an allowlisted keeper on the route factory
// (DeployLocal allowlists the deployer, Anvil key #0, by default). It verifies each Transfer log into
// a watched route off-chain and submits factory.attestDeposit(offer, txHash, logIndex, from, value, refundOnly).
// Usage:
//   node scripts/keeper.mjs [--once] [--interval-ms 2000] [--from-block N] [--offers offers.json] [--start-sweep] [--sweep] [--refund]
// Default offer set = the x402 demo offer (agent/x402/server.mjs). --refund attests in refund mode only.
import { readFileSync } from "node:fs";
import { contracts, wallet, assertChain } from "../lib/chain.mjs";
import { ANVIL_KEYS } from "../lib/config.mjs";
import { keeperPass } from "../lib/keeper.mjs";
import { offer } from "../x402/server.mjs";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : d);

await assertChain();
const c = contracts();
const signer = wallet(process.env.AGENTCOIN_KEEPER_KEY ?? ANVIL_KEYS.deployer);
const offers = flag("--offers")
  ? JSON.parse(readFileSync(opt("--offers"), "utf8")).map((o) => ({ ...o, amount: BigInt(o.amount), deadlineSeconds: BigInt(o.deadlineSeconds) }))
  : [offer()];
let fromBlock = BigInt(opt("--from-block", c.d.deployBlock ?? 0));
const intervalMs = Number(opt("--interval-ms", 2000));
const ser = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

do {
  const out = await keeperPass({ c, offers, signer, fromBlock, startSweep: flag("--start-sweep"), sweep: flag("--sweep"), refund: flag("--refund") });
  console.log(ser(out));
  fromBlock = BigInt(out.nextFromBlock);
  if (flag("--once")) break;
  await new Promise((r) => setTimeout(r, intervalMs));
} while (true);
