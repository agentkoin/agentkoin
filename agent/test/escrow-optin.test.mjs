// Escrow opt-in (base default) vs always (testnet default): direct order shape, escrow:true flag, fee discount,
// escrow-protected badge, direct receipt check, and unchanged testnet behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { decodeFunctionData, erc20Abi, getAddress, keccak256, toBytes } from "viem";
import { Exchange } from "../exchange/exchange.mjs";
import { OpenJobs } from "../exchange/openjobs.mjs";
import { Beta } from "../exchange/beta.mjs";
import { ABI } from "../lib/config.mjs";
import { jcs } from "../lib/canonical.mjs";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ESCROW = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D";
const FACTORY = "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95";
const acct = () => privateKeyToAccount(generatePrivateKey());
const seller = acct(), buyer = acct(), REF = acct(), internal = acct(), FEE = acct();
function mk({ escrowDefault = undefined, escrowFeeBps = undefined, fee = true, betaEnd = "2027-01-01T04:59:59Z", betaStart = null, credit = null, maxBal = null, feeTxOk = () => true, feeBps = undefined, feeMin = undefined, firstJobFree = false } = {}) {
  const jobs = new Map();
  const db = new Database(":memory:");
  let t = Date.parse("2026-11-23T12:00:00Z");
  const ex = new Exchange({
    db, publicUrl: "https://ex.test", now: () => t, signerKey: generatePrivateKey(), internalAddresses: () => [internal.address, REF.address], referenceEvaluator: REF.address,
    feeRecipient: fee ? FEE.address : null, feeBps, feeMin, escrowDefault, escrowFeeBps, firstJobFree, limits: { maxJobAmount: 100_000_000n },
    chain: { usdc: USDC, escrow: ESCROW, escrowAbi: ABI.escrow, routeFactory: FACTORY, readJob: async (id) => jobs.get(String(id)) ?? null, routeFor: async (o) => getAddress("0x" + keccak256(toBytes(jcs({ ...o, amount: String(o.amount), deadlineSeconds: String(o.deadlineSeconds) }))).slice(26)), verifyFeeTransfer: async (h, a) => feeTxOk(h, a) },
    evaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true }],
    probe: async () => ({ status: 200, latencyMs: 1 }),
    fetchBytes: async () => Buffer.from("{}"),
  });
  const beta = new Beta(ex, { start: betaStart, end: betaEnd, creditPerJob: credit, maxCreditBalance: maxBal });
  const oj = new OpenJobs(ex, { evaluatorOnboarding: async () => ({ minStake: "1000000", steps: [{ step: "stake" }] }) });
  ex.jobs = oj;
  return { ex, beta, oj, jobs, tick: (ms) => (t += ms), now: () => t, setNow: (ms) => (t = ms) };
}
async function makeListing(ex, now, price = "20000") {
  const l = { title: "Summarize", endpoint: "https://seller.example/api", protocols: ["http"], labels: ["summarize"], skills: [{ skill_id: "summarize", name: "Summarize", price, sla_seconds: 3600, deliverable_schema: { type: "object", required: ["summary"] } }] };
  const e = await ex.createListing({ listing: l, seller: seller.address }).catch((x) => x);
  const exp = String(Math.floor(now() / 1000) + 600);
  const td = ex.typedData(seller.address, e.extra.normalisedListing, exp);
  const signature = await seller.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(exp) } });
  return (await ex.createListing({ listing: l, seller: seller.address, expiresAt: exp, signature })).listing;
}

test("always (testnet default): mode required; escrow order with checkout head, no opt-in fields; direct is 400", async () => {
  const { ex, now } = mk();
  const l = await makeListing(ex, now, "20000000");
  const miss = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address }).catch((e) => e);
  assert.equal(miss.status, 400);
  assert.equal(miss.extra.code, "MODE_REQUIRED");
  assert.deepEqual(miss.extra.options.map((o) => [o.mode, o.available]), [["escrow", true], ["direct", false]]);
  const dir = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, mode: "direct" }).catch((e) => e);
  assert.equal(dir.status, 400);
  assert.equal(dir.extra.code, "MODE_UNAVAILABLE");
  const o = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, mode: "escrow" });
  assert.deepEqual(Object.keys(o).slice(0, 5), ["network", "mode", "total_usdc", "evaluator", "appeal"]);
  assert.equal(o.network, "Base Sepolia (84532)");
  assert.equal(o.mode, "escrow");
  assert.equal(o.total_usdc, "20.16");
  assert.equal(o.evaluator.address, REF.address);
  assert.equal(typeof o.evaluator.related_to_seller, "boolean");
  assert.equal(o.status, "awaiting-funding");
  assert.equal(o.escrow_opt_in, undefined);
  assert.equal(o.quote.fee, "160000"); // 0.8% (escrow-only instance: list bps)
});

test("optin: mode direct (USDC.transfer to provider, list fee); mode escrow / escrow:true with badge and 0.6% fee; bad mode 400", async () => {
  const { ex, now } = mk({ escrowDefault: "optin", escrowFeeBps: 60 });
  const l = await makeListing(ex, now, "20000000");
  for (const [args, code] of [[{}, "MODE_REQUIRED"], [{ mode: "fast" }, "MODE_UNSUPPORTED"], [{ mode: "direct", escrow: true }, "MODE_CONFLICT"]]) {
    const e = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, ...args }).catch((x) => x);
    assert.equal(e.status, 400);
    assert.equal(e.extra.code, code);
    assert.deepEqual(e.extra.options.map((o) => [o.mode, o.available, o.fee_bps]), [["escrow", true, 60], ["direct", true, 80]]);
  }
  const d = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, mode: "direct" });
  assert.equal(d.network, "Base Sepolia (84532)");
  assert.equal(d.evaluator, null);
  assert.match(d.appeal, /^none/);
  assert.equal(d.mode, "direct");
  assert.equal(d.escrow_protected, false);
  assert.equal(d.status, "awaiting-payment");
  assert.equal(d.quote.fee, "160000");
  const t1 = decodeFunctionData({ abi: erc20Abi, data: d.payment.transactions[0].data });
  assert.equal(t1.functionName, "transfer");
  assert.equal(getAddress(t1.args[0]), getAddress(d.provider));
  assert.equal(t1.args[1], 20000000n);
  assert.equal(d.escrow_opt_in.benefits.exchangeFeeBps, 60);
  assert.equal(d.risks_url, "https://ex.test/risks");
  for (const flag of [{ escrow: true }, { escrow: "true" }, { mode: "escrow" }]) {
    const e = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, ...flag });
    assert.equal(e.mode, "escrow");
    assert.equal(e.escrow_protected, true);
    assert.deepEqual(e.badges, ["escrow-protected"]);
    assert.equal(e.status, "awaiting-funding");
    assert.equal(e.quote.fee, "120000"); // 0.6%
    assert.equal(decodeFunctionData({ abi: ABI.escrow, data: e.payment.transactions[1].data }).functionName, "createAndFundFor");
  }
  const small = await makeListing(ex, now, "1000000");
  assert.equal((await ex.hire({ listing_id: small.listing_id, buyer: buyer.address, escrow: true })).quote.fee, "50000"); // min 0.05 kept
  const e2 = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, escrow: false });
  assert.equal(e2.mode, "direct");
});

test("optin: direct receipt is checked on chain; order view keeps mode and badge", async () => {
  const { ex, now } = mk({ escrowDefault: "optin", escrowFeeBps: 60, feeTxOk: (h) => h === "0x" + "a".repeat(64) });
  const l = await makeListing(ex, now, "20000000");
  const d = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, mode: "direct" });
  const r0 = await ex.recordFunding(d.order_id, { paymentTx: "0x" + "b".repeat(64) }).then((x) => ({ ok: x }), (e) => ({ e }));
  assert.ok(r0.e, JSON.stringify(r0.ok));
  assert.match(r0.e.message, /no USDC Transfer/);
  const v = await ex.recordFunding(d.order_id, { paymentTx: "0x" + "a".repeat(64), feeTx: "0x" + "a".repeat(64) });
  assert.equal(v.status, "paid");
  assert.equal(v.mode, "direct");
  assert.equal(v.escrow_protected, false);
  const e = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, escrow: true });
  const ev = await ex.getOrder(e.order_id);
  assert.equal(ev.escrow_protected, true);
  assert.deepEqual(ev.badges, ["escrow-protected"]);
});

test("ESCROW_DEFAULT: always on testnets, optin on base, env override", async () => {
  const { spawnSync } = await import("node:child_process");
  const run = (env) => JSON.parse(spawnSync(process.execPath, ["--input-type=module", "-e", 'const n = await import("./lib/network.mjs"); console.log(JSON.stringify([n.ESCROW_DEFAULT, n.ESCROW_FEE_BPS]))'], { cwd: new URL("..", import.meta.url).pathname, env: { PATH: process.env.PATH, ...env }, encoding: "utf8" }).stdout.trim());
  assert.deepEqual(run({ AGENTCOIN_NETWORK: "base-sepolia" }), ["always", 60]);
  assert.deepEqual(run({ AGENTCOIN_NETWORK: "local" }), ["always", 60]);
  assert.deepEqual(run({ AGENTCOIN_NETWORK: "base" }), ["optin", 60]);
  assert.deepEqual(run({ AGENTCOIN_NETWORK: "base", AGENTCOIN_ESCROW_DEFAULT: "always", AGENTCOIN_ESCROW_FEE_BPS: "50" }), ["always", 50]);
});

test("first job free: new buyer wallet pays no fee on its first funded order (claimed on payment, not on quote), then max(ceil(p*bps), 0.05)", async () => {
  const { ex, now } = mk({ escrowDefault: "optin", escrowFeeBps: 60, firstJobFree: true, feeTxOk: () => true });
  const l = await makeListing(ex, now, "20000000");
  const b = acct();
  const d1 = await ex.hire({ listing_id: l.listing_id, buyer: b.address, mode: "direct" });
  assert.equal(d1.quote.fee, "0");
  assert.equal(d1.quote.first_job_free, true);
  const d2 = await ex.hire({ listing_id: l.listing_id, buyer: b.address, mode: "direct" }); // quoting twice does not consume it
  assert.equal(d2.quote.fee, "0");
  const paid = await ex.recordFunding(d1.order_id, { paymentTx: "0x" + "c".repeat(64) });
  assert.equal(paid.status, "paid");
  assert.equal(paid.quote.fee, "0");
  // the second order is no longer free: the claim belongs to d1
  const v2 = await ex.recordFunding(d2.order_id, { paymentTx: "0x" + "d".repeat(64), feeTx: "0x" + "e".repeat(64) });
  assert.equal(v2.quote.fee, "160000");
  const d3 = await ex.hire({ listing_id: l.listing_id, buyer: b.address, mode: "escrow" });
  assert.equal(d3.quote.fee, "120000");
  assert.equal(d3.quote.first_job_free, false);
  const small = await makeListing(ex, now, "1000000");
  assert.equal((await ex.hire({ listing_id: small.listing_id, buyer: b.address, mode: "escrow" })).quote.fee, "50000"); // minimum, no cap
  // reusing a payment tx for another order is refused
  const d4 = await ex.hire({ listing_id: l.listing_id, buyer: b.address, mode: "direct" });
  const re = await ex.recordFunding(d4.order_id, { paymentTx: "0x" + "c".repeat(64) }).catch((e) => e);
  assert.equal(re.status, 409);
  // claim is atomic per wallet
  const c = acct();
  assert.equal(ex.claimFirstFree(c.address, "x402:0x01"), true);
  assert.equal(ex.claimFirstFree(c.address, "x402:0x02"), false);
  ex.releaseFirstFree(c.address, "x402:0x01");
  assert.equal(ex.claimFirstFree(c.address, "x402:0x02"), true);
});

test("fees: escrow orders and x402 fee requirement use the escrow bps; fee summary has no cap and no 5% ceiling", async () => {
  const { ex, now } = mk({ escrowDefault: "optin", escrowFeeBps: 60 });
  const l = await makeListing(ex, now, "20000000");
  assert.equal(ex.feeRequirement("20000000").amount, "120000");
  assert.equal(ex.fee("20000000"), 120000n);
  const f = ex.fees().exchangeFee;
  assert.equal(f.cap, null);
  assert.deepEqual(f.byMode, { escrow: { bps: 60, min: "50000", cap: null }, direct: { bps: 80, min: "50000", cap: null } });
  assert.doesNotMatch(JSON.stringify(ex.fees()), /5%|ceiling/);
  const g = await ex.getListing(l.listing_id);
  const sk = g.skills[0];
  assert.deepEqual(Object.keys(sk).slice(0, 5), ["network", "mode", "total_usdc", "evaluator", "appeal"]);
  assert.equal(sk.quotes.escrow.total_usdc, "20.12");
  assert.equal(sk.quotes.direct.total_usdc, "20.16");
  assert.match(sk.hire.x402.url, /mode=escrow/);
  const card = ex.search({}).results.find((r) => r.listing_id === l.listing_id);
  assert.equal(card.network, "Base Sepolia (84532)");
  assert.ok(card.skills[0].quotes.escrow.total_usdc);
});

test("label/payment network mismatch fails checkout", async () => {
  const { ex } = mk();
  assert.throws(() => ex.checkoutHead({ mode: "escrow", total: 1n, requirementNetwork: "eip155:8453" }), (e) => e.code === "NETWORK_LABEL_MISMATCH" || e.extra?.code === "NETWORK_LABEL_MISMATCH" || /NETWORK_LABEL_MISMATCH|mismatch/i.test(e.message));
  assert.equal(ex.checkoutHead({ mode: "escrow", total: 1n, requirementNetwork: "eip155:84532" }).network, "Base Sepolia (84532)");
});

test("AD-047b: a direct order is paid only with a proven fee (or first job free); unproven fee -> awaiting-fee 402 with requirement, retryable; reused fee tx 409", async () => {
  const PAY1 = "0x" + "1".repeat(64), PAY2 = "0x" + "2".repeat(64), PAY3 = "0x" + "3".repeat(64), FEEOK = "0x" + "f".repeat(64), FEEBAD = "0x" + "9".repeat(64);
  const { ex, now } = mk({ escrowDefault: "optin", escrowFeeBps: 60, firstJobFree: true, feeTxOk: (h) => h !== FEEBAD });
  const l = await makeListing(ex, now, "20000000");
  const b = acct();
  // first-free: no fee due, paid on the provider transfer alone
  const d0 = await ex.hire({ listing_id: l.listing_id, buyer: b.address, mode: "direct" });
  assert.equal(d0.paid, false);
  assert.equal(d0.status, "awaiting-payment");
  const v0 = await ex.recordFunding(d0.order_id, { paymentTx: PAY1 });
  assert.equal(v0.status, "paid");
  assert.equal(v0.paid, true);
  assert.equal(v0.txs.firstJobFree, true);
  assert.equal(v0.txs.feeVerified, true);
  // unproven fee (missing): 402 FEE_UNPROVEN, order awaiting-fee, payment recorded, fee requirement included
  const d1 = await ex.hire({ listing_id: l.listing_id, buyer: b.address, mode: "direct" });
  assert.equal(d1.quote.fee, "160000");
  const e1 = await ex.recordFunding(d1.order_id, { paymentTx: PAY2 }).catch((e) => e);
  assert.equal(e1.status, 402);
  assert.equal(e1.extra.code, "FEE_UNPROVEN");
  assert.equal(e1.extra.reason, "fee_tx_missing");
  assert.equal(e1.extra.paid, false);
  assert.equal(e1.extra.fee_requirement.amount, "160000");
  assert.equal(e1.extra.fee_requirement.recipient, FEE.address);
  const call = decodeFunctionData({ abi: erc20Abi, data: e1.extra.fee_requirement.transaction.data });
  assert.deepEqual([call.functionName, getAddress(call.args[0]), call.args[1]], ["transfer", FEE.address, 160000n]);
  assert.match(e1.extra.retry.url, new RegExp(`/exchange/v1/orders/${d1.order_id}/receipt$`));
  let g = await ex.getOrder(d1.order_id);
  assert.equal(g.status, "awaiting-fee");
  assert.equal(g.paid, false);
  assert.equal(g.fee_due.reason, "fee_tx_missing");
  assert.equal(g.txs.feeVerified, false);
  // unproven fee (tx without the transfer): still awaiting-fee
  const e2 = await ex.recordFunding(d1.order_id, { paymentTx: PAY2, feeTx: FEEBAD }).catch((e) => e);
  assert.equal(e2.status, 402);
  assert.equal(e2.extra.reason, "fee_transfer_not_found");
  assert.equal((await ex.getOrder(d1.order_id)).status, "awaiting-fee");
  // a malformed fee tx is not proof either
  assert.equal((await ex.recordFunding(d1.order_id, { paymentTx: PAY2, feeTx: "0x12" }).catch((e) => e)).extra.reason, "fee_tx_malformed");
  // the payment tx of an awaiting-fee order cannot be reused by another order
  const d2 = await ex.hire({ listing_id: l.listing_id, buyer: b.address, mode: "direct" });
  assert.equal((await ex.recordFunding(d2.order_id, { paymentTx: PAY2, feeTx: FEEOK }).catch((e) => e)).status, 409);
  // retry with a proven fee: paid
  g = await ex.recordFunding(d1.order_id, { paymentTx: PAY2, feeTx: FEEOK });
  assert.equal(g.status, "paid");
  assert.equal(g.paid, true);
  assert.equal(g.txs.feeVerified, true);
  assert.equal(g.txs.fee, FEEOK);
  assert.equal(g.fee_due, undefined);
  // idempotent once paid
  assert.equal((await ex.recordFunding(d1.order_id, { paymentTx: PAY2, feeTx: FEEOK })).status, "paid");
  // reused fee tx on another order: 409 FEE_TX_REUSED, order unchanged
  const e3 = await ex.recordFunding(d2.order_id, { paymentTx: PAY3, feeTx: FEEOK }).catch((e) => e);
  assert.equal(e3.status, 409);
  assert.equal(e3.extra.code, "FEE_TX_REUSED");
  assert.equal((await ex.getOrder(d2.order_id)).status, "awaiting-payment");
});
