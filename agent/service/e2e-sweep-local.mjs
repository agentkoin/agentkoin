#!/usr/bin/env node
// AD-030 LOCAL check (Anvil, after deploy + seed): mainnet job 1 was paid, then the notary's submit failed because the
// provider wallet held 0 ETH, and nothing ever refunded the expired Funded job. Verifies:
//   1. a failed submit is retried by tick() before the deadline (job -> Submitted with the stored deliverableHash)
//   2. an expired Funded job of this notary is refunded by tick() (claimRefund; client gets the USDC back)
//   3. with the provider at 0 ETH, POST /v1/notarize refuses with 503 PROVIDER_GAS_LOW before any payment
process.env.SWEEP_MS = "0";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { keccak256, toBytes } from "viem";
import { NETWORK, STATES, ANVIL_KEYS } from "../lib/config.mjs";
import { contracts, read, send, wallet, publicClient, increaseTime } from "../lib/chain.mjs";
const { createApp, notaryOffer } = await import("./app.mjs"); // after SWEEP_MS is set (CONFIG is read at import)
import { payExact } from "../x402/pay-client.mjs";

if (NETWORK !== "local") throw new Error("local Anvil only");
const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "acsvc-sweep-")), publicUrl: "http://127.0.0.1:0", caps: { globalGasWeiPerDay: 10n ** 20n }, loopMs: 1e9 });
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const c = contracts();
const o = notaryOffer();
const client = wallet(ANVIL_KEYS.client);
const out = {};
const fund = async (deadlineSeconds) => {
  const now = (await publicClient.getBlock()).timestamp;
  await send(client, c.usdc, "approve", [c.escrow.address, o.amount]);
  const t = await send(client, c.escrow, "createAndFund", [o.provider, o.evaluator, o.amount, now + deadlineSeconds, o.specHash]);
  return BigInt(await read(c.escrow, "jobCount"));
};
try {
  // 1. retry of a failed submit
  const id1 = await fund(o.deadlineSeconds);
  const dh = keccak256(toBytes("ad-030 retry deliverable"));
  app.jobs.put(String(id1), { status: "failed", deliverableHash: dh, error: "The amount of gas provided for the transaction is too low." });
  await app.tick();
  let j = await read(c.escrow, "getJob", [id1]);
  assert.ok(["Submitted", "Completed"].includes(STATES[j.state]), `job ${id1} state ${STATES[j.state]} (${app.lastTickError})`);
  assert.equal(j.deliverableHash, dh);
  out.retry = { jobId: String(id1), state: STATES[j.state], local: app.jobs.get(String(id1)).status, submitTx: app.jobs.get(String(id1)).submitTx };

  // 2. auto-refund of an expired Funded job (nothing local, like a job whose delivery never started)
  const id2 = await fund(o.deadlineSeconds);
  await increaseTime(Number(o.deadlineSeconds) + 5);
  const before = await read(c.usdc, "balanceOf", [client.account.address]);
  await app.tick();
  j = await read(c.escrow, "getJob", [id2]);
  const after = await read(c.usdc, "balanceOf", [client.account.address]);
  assert.equal(STATES[j.state], "Expired", `job ${id2} (${app.lastTickError})`);
  assert.equal(after - before, o.amount);
  out.refund = { jobId: String(id2), state: STATES[j.state], clientDelta: String(after - before) };

  // 3. provider at 0 ETH -> 503 before payment, no job opened
  const bal = await publicClient.getBalance({ address: o.provider });
  await publicClient.request({ method: "anvil_setBalance", params: [o.provider, "0x0"] });
  const n0 = await read(c.escrow, "jobCount");
  // payExact throws on any non-200; the 503 must come back before the client signs anything settleable
  const r = await payExact(base + "/v1/notarize", { method: "POST", body: { data: "no gas", note: "ad-030" } }).then((x) => ({ status: x.status, body: x.resource }), (e) => ({ status: Number(/\((\d{3})\)/.exec(e.message)?.[1] ?? 0), body: { code: /PROVIDER_GAS_LOW|provider wallet cannot pay gas/.test(e.message) ? "PROVIDER_GAS_LOW" : null }, message: e.message.slice(0, 200) }));
  const n1 = await read(c.escrow, "jobCount");
  await publicClient.request({ method: "anvil_setBalance", params: [o.provider, "0x" + bal.toString(16)] });
  assert.equal(r.status, 503, JSON.stringify(r).slice(0, 300));
  assert.equal(n1, n0);
  out.preflight = { status: r.status, code: r.body?.code ?? null, message: r.message, jobsOpened: String(n1 - n0) };
  console.log(JSON.stringify({ ok: true, ...out }, null, 1));
} finally {
  app.server.close();
}
process.exit(0);
