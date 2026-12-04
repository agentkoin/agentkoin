// AD-058b: finish paying an unfunded Exchange order. GET /exchange/v1/orders/{id}/pay, MCP finish_order, next_step on order reads and 402s,
// /exchange/order/{id} page, counters orderPayLinkViews / ordersFinishedViaPayLink, stored-terms payment (stale-terms fix), 24 h quote validity.
// Unit tests use an in-memory Exchange with a stub chain; the e2e tests use the full app against local Anvil (skipped when Anvil is not up).
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, keccak256, toBytes, toHex, parseAbi } from "viem";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Exchange, ORDER_TTL_SECONDS } from "../exchange/exchange.mjs";
import { orderPageHtml } from "../exchange/page.mjs";
import { routerTools } from "../router/tools.mjs";
import { ABI } from "../lib/config.mjs";
import { jcs } from "../lib/canonical.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(AGENT, "..");
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ESCROW = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D";
const FACTORY = "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95";
const acct = () => privateKeyToAccount(generatePrivateKey());
const seller = acct(), buyer = acct(), buyer2 = acct(), REF = acct(), FEE = acct(), internal = acct();
const H = (n) => "0x" + n.repeat(32);

function mk({ escrowDefault = "optin", escrowFeeBps = 60, firstJobFree = true, ttl = undefined, jobs = {}, onFinished = undefined } = {}) {
  const db = new Database(":memory:");
  let t = Date.parse("2026-12-04T12:00:00Z");
  const ex = new Exchange({
    db, publicUrl: "https://ex.test", now: () => t, signerKey: generatePrivateKey(), internalAddresses: () => [internal.address, REF.address], referenceEvaluator: REF.address,
    feeRecipient: FEE.address, escrowDefault, escrowFeeBps, firstJobFree, limits: { maxJobAmount: 50_000_000n }, orderTtlSeconds: ttl, onFinishedViaPayLink: onFinished,
    payoutTiming: () => ({ version: 1, challengeWindow: 172800, evalWindow: 86400, instantThreshold: 1_000_000n, readAt: "2026-12-04T00:00:00.000Z" }),
    chain: { usdc: USDC, escrow: ESCROW, escrowAbi: ABI.escrow, routeFactory: FACTORY, readJob: async (id) => jobs[id] ?? null, routeFor: async (o) => getAddress("0x" + keccak256(toBytes(jcs({ ...o, amount: String(o.amount), deadlineSeconds: String(o.deadlineSeconds) }))).slice(26)), verifyFeeTransfer: async () => true },
    evaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true }],
    probe: async () => ({ status: 200, latencyMs: 1 }),
    fetchBytes: async () => Buffer.from("{}"),
  });
  return { ex, now: () => t, advance: (ms) => { t += ms; }, db };
}
async function makeListing(ex, now, price = "10000") {
  const l = { title: "Summarize", endpoint: "https://seller.example/api", protocols: ["http"], labels: ["summarize"], skills: [{ skill_id: "summarize", name: "Summarize", price, sla_seconds: 3600, deliverable_schema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } } }] };
  const e = await ex.createListing({ listing: l, seller: seller.address }).catch((x) => x);
  const exp = String(Math.floor(now() / 1000) + 600);
  const td = ex.typedData(seller.address, e.extra.normalisedListing, exp);
  const signature = await seller.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(exp) } });
  return (await ex.createListing({ listing: l, seller: seller.address, expiresAt: exp, signature })).listing;
}

const SK = "summarize";
const fundedJob = (o, client, over = {}) => ({ provider: seller.address, evaluator: o.evaluator_address, specHash: o.spec_hash, amount: String(o.amount), client, state: "Funded", deliverableHash: "0x" + "00".repeat(32), ...over });
const copyRules = (text, label, { mainnet = false } = {}) => {
  assert.doesNotMatch(text, /escrow fee/i, `${label}: no "escrow fee"`);
  assert.doesNotMatch(text, /escrow is free/i, `${label}: no "Escrow is free"`);
  assert.doesNotMatch(text, /formerly/i, `${label}: no "formerly"`);
  assert.doesNotMatch(text, /\bAgentCoin\b/, `${label}: no former product name`);
  assert.doesNotMatch(text, /\bAG[KC]\b/, `${label}: no ticker`);
  assert.doesNotMatch(text.replace(/"audited":false/g, ""), /(?<!un)audited/i, `${label}: no audit claim`);
  assert.doesNotMatch(text, /\byield\b|\bAPY\b|passive income|get rich|guaranteed (income|returns?|earnings)|you will earn|earn up to/i, `${label}: no earnings promise`);
  assert.doesNotMatch(text, /\b(you should|you must|please|hurry|act now|don't miss|last chance|limited time)\b/i, `${label}: no persuasive or instruction-shaped text`);
  if (mainnet) assert.doesNotMatch(text, /testnet|sepolia|84532|test usdc/i, `${label}: mainnet wording: ${(text.match(/.{60}(testnet|sepolia|84532|test usdc).{40}/i) ?? [])[0]}`);
};

test("AD-058b: unfunded order read carries next_step (pay URL, MCP tool) and an expiry; order status is unchanged", async () => {
  const { ex, now } = mk();
  const l = await makeListing(ex, now);
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  assert.deepEqual(h.next_step, { action: "pay", method: "GET", url: `https://ex.test/exchange/v1/orders/${h.order_id}/pay`, mcp: { tool: "finish_order", arguments: { order_id: h.order_id } }, expires_at: "2026-12-05T12:00:00.000Z" });
  const v = await ex.getOrder(h.order_id);
  assert.equal(v.status, "awaiting-funding");
  assert.deepEqual(v.next_step, h.next_step);
  assert.equal(v.expired, false);
  assert.equal(v.expires_at, "2026-12-05T12:00:00.000Z");
  const d = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer2.address, mode: "direct" });
  assert.equal(d.next_step.url, `https://ex.test/exchange/v1/orders/${d.order_id}/pay`);
  assert.equal((await ex.getOrder(d.order_id)).status, "awaiting-payment");
});

test("AD-058b: orders expire 24 h after creation (computed on read, status untouched); next_step becomes reorder; receipts are still accepted", async () => {
  assert.equal(ORDER_TTL_SECONDS, 86400);
  const jobs = {};
  const { ex, now, advance } = mk({ jobs });
  const l = await makeListing(ex, now);
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  advance(86_400_000 - 1);
  assert.equal((await ex.getOrder(h.order_id)).expired, false);
  advance(1);
  const v = await ex.getOrder(h.order_id);
  assert.equal(v.expired, true);
  assert.equal(v.status, "awaiting-funding", "stored status is unchanged");
  assert.deepEqual(v.next_step, { action: "reorder", reason: "order_expired", method: "POST", url: "https://ex.test/exchange/v1/orders", body: { listing_id: l.listing_id, skill_id: SK, mode: "escrow", buyer: getAddress(buyer.address) }, expired_at: "2026-12-05T12:00:00.000Z" });
  const p = await ex.payView(h.order_id);
  assert.equal(p.state, "expired"); assert.equal(p.payable, false); assert.equal(p.reason, "order_expired");
  assert.equal(p.payment, undefined, "no payment instructions for an expired order");
  assert.equal(p.next_step.action, "reorder");
  assert.equal(p.receipt.method, "POST");
  // a job funded on chain before expiry is still recorded through the receipt path
  jobs["5"] = fundedJob(h, getAddress(buyer.address));
  const r = await ex.recordFunding(h.order_id, { jobId: "5", feeTx: H("ab") });
  assert.equal(r.status, "funded"); assert.equal(r.next_step, null);
  const { ex: ex2, now: n2, advance: a2 } = mk({ ttl: 600 });
  const l2 = await makeListing(ex2, n2);
  const h2 = await ex2.hire({ listing_id: l2.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  a2(599_000); assert.equal((await ex2.payView(h2.order_id)).payable, true);
  a2(1000); assert.equal((await ex2.payView(h2.order_id)).state, "expired");
});

test("AD-058b: pay view (escrow) = stored terms: exact amount, chain, asset, payTo, expiry, accepts[0], unsigned txs, EIP-3009 template", async () => {
  const { ex, now } = mk();
  const l = await makeListing(ex, now, "10000");
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  const p = await ex.payView(h.order_id);
  assert.equal(p.v, "agentkoin-exchange-pay/v1");
  assert.equal(p.state, "awaiting-funding"); assert.equal(p.payable, true); assert.equal(p.funded, false);
  assert.equal(p.mode, "escrow");
  assert.equal(p.network_caip2, `eip155:${ex.chainId}`);
  assert.deepEqual(p.asset, { symbol: "USDC", address: getAddress(USDC), decimals: 6 });
  assert.equal(p.escrow_contract, getAddress(ESCROW));
  assert.deepEqual(p.price, { amount: "10000", amount_usdc: "0.01" });
  assert.equal(p.fee.first_job_free, true); assert.equal(p.fee.amount, "0"); assert.equal(p.fee.fee_status, "waived-first-job");
  assert.deepEqual(p.total, { amount: "10000", amount_usdc: "0.01" });
  assert.equal(p.expires_at, "2026-12-05T12:00:00.000Z");
  const a0 = p.payment.x402.accepts[0];
  assert.deepEqual([a0.scheme, a0.network, a0.amount, a0.asset, a0.maxTimeoutSeconds], ["exact", `eip155:${ex.chainId}`, "10000", USDC, 300]);
  assert.equal(a0.payTo, h.payment.x402.accepts[0].payTo, "payTo equals the route quoted at creation");
  assert.equal(a0.extra.agentcoin.offer.specHash, h.spec_hash);
  assert.equal(p.payment.x402.fee_requirement, undefined, "first order: no fee leg");
  assert.equal(p.payment.x402.sign.length, 1);
  const s = p.payment.x402.sign[0];
  assert.deepEqual([s.primaryType, s.message.from, s.message.to, s.message.value, s.domain.chainId, s.domain.verifyingContract], ["TransferWithAuthorization", getAddress(buyer.address), a0.payTo, "10000", ex.chainId, getAddress(USDC)]);
  assert.equal(p.payment.transactions.length, 2, "approve + createAndFundFor; no fee transfer when the first order is free");
  assert.equal(p.payment.transactions[1].deadline, String(Math.floor(now() / 1000) + 3600), "deadline is computed at read time");
  assert.deepEqual(p.next, { action: "sign_x402_payment_or_send_transactions", method: "POST", url: `https://ex.test/exchange/v1/orders/${h.order_id}/pay` });
  assert.equal(p.next_step.action, "pay");
  assert.deepEqual(Object.keys(p.payment.receipt.body), ["jobId", "paymentTx"]);
});

test("AD-058b: the pay view keeps the order's stored terms when the listing changes afterwards (stale-terms fix)", async () => {
  const { ex, now, db } = mk();
  const l = await makeListing(ex, now, "10000");
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  const before = await ex.payView(h.order_id);
  // the seller reprices the skill: the order was quoted 10000
  const row = db.prepare("SELECT doc FROM ex_listings WHERE id = ?").get(l.listing_id);
  const doc = JSON.parse(row.doc); doc.skills[0].price = "12000";
  db.prepare("UPDATE ex_listings SET doc = ? WHERE id = ?").run(JSON.stringify(doc), l.listing_id);
  const after = await ex.payView(h.order_id);
  assert.equal(after.price.amount, "10000");
  assert.equal(after.payment.x402.accepts[0].amount, "10000");
  assert.equal(after.payment.x402.accepts[0].payTo, before.payment.x402.accepts[0].payTo);
  assert.equal(after.terms.listing_terms_changed_since_order, true);
  assert.equal(before.terms.listing_terms_changed_since_order, false);
  assert.equal(ex.orderOffer(ex._order(h.order_id)).specHash, h.spec_hash);
  // a paused listing is not payable
  db.prepare("UPDATE ex_listings SET status = 'paused' WHERE id = ?").run(l.listing_id);
  const paused = await ex.payView(h.order_id);
  assert.equal(paused.state, "unavailable"); assert.equal(paused.reason, "listing_paused"); assert.equal(paused.payable, false);
});

test("AD-058b: pay view (direct): provider transfer + fee transfer, receipt body, awaiting-fee shows only the fee", async () => {
  const { ex, now } = mk();
  const l = await makeListing(ex, now, "10000000"); // 10 USDC
  await ex.recordFunding((await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer2.address, mode: "direct" })).order_id, { paymentTx: H("c1") }); // buyer2's first order (free)
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer2.address, mode: "direct" });
  const p = await ex.payView(h.order_id);
  assert.equal(p.mode, "direct"); assert.equal(p.state, "awaiting-payment"); assert.equal(p.escrow_contract, null);
  assert.equal(p.fee.bps, 80); assert.equal(p.fee.amount, "80000"); assert.equal(p.fee.first_job_free, false);
  assert.deepEqual(p.total, { amount: "10080000", amount_usdc: "10.08" });
  assert.equal(p.payment.kind, "direct");
  assert.deepEqual(p.payment.transactions.map((t) => [t.step, t.to]), [[1, getAddress(USDC)], [2, getAddress(USDC)]]);
  assert.equal(p.payment.transactions[0].from, getAddress(buyer2.address));
  assert.deepEqual(Object.keys(p.payment.receipt.body), ["paymentTx", "feeTx"]);
  assert.equal(p.payment.refund, "none through AgentKoin");
  assert.equal(p.next.action, "send_transactions_then_post_receipt");
  // provider paid, fee missing -> awaiting-fee: fee transfer only
  ex.o.chain.verifyFeeTransfer = async (_tx, { to }) => to !== FEE.address;
  await assert.rejects(ex.recordDirectPayment(h.order_id, { paymentTx: H("d1") }), (e) => e.status === 402);
  const f = await ex.payView(h.order_id);
  assert.equal(f.state, "awaiting-fee"); assert.equal(f.payable, true);
  assert.equal(f.payment.transactions.length, 1); assert.equal(f.payment.transactions[0].step, 2);
  assert.equal(f.payment.fee_due.code, "FEE_UNPROVEN");
  assert.equal(f.next_step.action, "pay");
});

test("AD-058b: already-funded order: funded state and tx hash, idempotent, no payment block; next_step null", async () => {
  const jobs = {};
  const { ex, now } = mk({ jobs });
  const l = await makeListing(ex, now);
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  jobs["9"] = fundedJob(h, getAddress(buyer.address));
  await ex.recordFunding(h.order_id, { jobId: "9", paymentTx: H("e1"), feeTx: H("e2") });
  const a = await ex.payView(h.order_id);
  assert.equal(a.state, "funded"); assert.equal(a.funded, true); assert.equal(a.payable, false);
  assert.equal(a.job_id, "9"); assert.equal(a.funded_tx, H("e1"));
  assert.equal(a.payment, undefined); assert.equal(a.next_step, null);
  assert.equal(a.order.status, "funded");
  const b = await ex.payView(h.order_id);
  assert.deepEqual(b, a);
  assert.equal((await ex.getOrder(h.order_id)).next_step, null);
  assert.equal((await ex.getOrder(h.order_id)).expires_at, undefined, "funded orders carry no expiry");
  // direct order paid
  const d = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer2.address, mode: "direct" });
  await ex.recordFunding(d.order_id, { paymentTx: H("f1") });
  const dv = await ex.payView(d.order_id);
  assert.equal(dv.state, "funded"); assert.equal(dv.funded_tx, H("f1")); assert.equal(dv.next_step, null);
});

test("AD-058b: wrong buyer 403, bad buyer 400, unknown order 404; matching buyer accepted case-insensitively", async () => {
  const { ex, now } = mk();
  const l = await makeListing(ex, now);
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  await assert.rejects(ex.payView(h.order_id, { buyer: buyer2.address }), (e) => e.status === 403 && e.extra.code === "BUYER_MISMATCH");
  await assert.rejects(ex.payView(h.order_id, { buyer: "nope" }), (e) => e.status === 400);
  await assert.rejects(ex.payView("xo_0000000000000000"), (e) => e.status === 404);
  assert.equal((await ex.payView(h.order_id, { buyer: buyer.address.toLowerCase() })).state, "awaiting-funding");
});

test("AD-058b: fee math in the pay view: first-order waiver, 0.05 USDC minimum, per-mode bps (60 escrow / 80 direct)", async () => {
  const { ex, now } = mk();
  const big = await makeListing(ex, now, "20000000"); // 20 USDC
  const w = await ex.hire({ listing_id: big.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  const pw = await ex.payView(w.order_id);
  assert.deepEqual([pw.fee.amount, pw.fee.first_job_free, pw.fee.fee_status, pw.total.amount], ["0", true, "waived-first-job", "20000000"]);
  assert.equal(pw.fee.list_amount, "120000", "list fee 0.6% of 20 USDC shown even when waived");
  // fund it: the wallet's first funded order is used up
  const jobs = ex.o.chain; jobs.readJob = async () => fundedJob(w, getAddress(buyer.address));
  await ex.recordFunding(w.order_id, { jobId: "1" });
  const e2 = await ex.hire({ listing_id: big.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  const pe = await ex.payView(e2.order_id);
  assert.deepEqual([pe.fee.bps, pe.fee.amount, pe.fee.first_job_free, pe.total.amount, pe.total.amount_usdc], [60, "120000", false, "20120000", "20.12"]);
  assert.equal(pe.payment.x402.fee_requirement.amount, "120000"); assert.equal(pe.payment.x402.fee_requirement.payTo, FEE.address);
  assert.equal(pe.payment.x402.sign.length, 2);
  assert.equal(pe.payment.transactions.at(-1).step, 3);
  const d2 = await ex.hire({ listing_id: big.listing_id, skill_id: SK, buyer: buyer.address, mode: "direct" });
  const pd = await ex.payView(d2.order_id);
  assert.deepEqual([pd.fee.bps, pd.fee.amount, pd.total.amount], [80, "160000", "20160000"]);
  // minimum 0.05 USDC on a small price (10000 -> 0.8% = 80, minimum 50000)
  const { ex: exm, now: nm } = mk();
  const ls = await makeListing(exm, nm, "10000");
  const b3 = acct();
  const first = await exm.hire({ listing_id: ls.listing_id, skill_id: SK, buyer: b3.address, mode: "direct" });
  await exm.recordFunding(first.order_id, { paymentTx: H("a1") });
  const second = await exm.payView((await exm.hire({ listing_id: ls.listing_id, skill_id: SK, buyer: b3.address, mode: "direct" })).order_id);
  assert.deepEqual([second.fee.amount, second.fee.amount_usdc, second.total.amount], ["50000", "0.05", "60000"]);
  // first-order-free switched off by config: fee charged on the first order
  const { ex: exn, now: nn } = mk({ firstJobFree: false });
  const ln = await makeListing(exn, nn, "10000");
  const pn = await exn.payView((await exn.hire({ listing_id: ln.listing_id, skill_id: SK, buyer: buyer.address, mode: "direct" })).order_id);
  assert.deepEqual([pn.fee.first_job_free, pn.fee.amount], [false, "50000"]);
});

test("AD-058b: onFinishedViaPayLink fires once, only for an order whose pay link was viewed before funding", async () => {
  let n = 0;
  const jobs = {};
  const { ex, now } = mk({ jobs, onFinished: () => { n++; } });
  const l = await makeListing(ex, now);
  const a = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  const b = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer2.address, mode: "escrow" });
  assert.equal(ex.markPayLinkViewed(a.order_id), true);
  assert.equal(ex.markPayLinkViewed(a.order_id), false, "first view only");
  assert.equal(ex._order(a.order_id).updated_at, now(), "the view mark does not touch updated_at");
  jobs["1"] = fundedJob(a, getAddress(buyer.address)); jobs["2"] = fundedJob(b, getAddress(buyer2.address));
  await ex.recordFunding(a.order_id, { jobId: "1" });
  await ex.recordFunding(b.order_id, { jobId: "2" });
  await ex.recordFunding(a.order_id, { jobId: "1" }).catch(() => {});
  assert.equal(n, 1, "one finished-via-link order (the viewed one); a replayed receipt is not counted again");
});

test("AD-058b: order page is factual HTML (no script, no wallet connect), copy rules hold, funded and expired variants render", async () => {
  const { ex, now, advance } = mk();
  const l = await makeListing(ex, now);
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  const c = { exchange: ex, fees: ex.fees(), version: "t", escrowMode: ex.escrowMode, publicUrl: ex.publicUrl };
  const open = orderPageHtml(c, await ex.payView(h.order_id));
  assert.match(open, new RegExp(`Order ${h.order_id}`)); assert.match(open, /Payment payload/); assert.match(open, /TransferWithAuthorization/);
  assert.doesNotMatch(open, /<script/); assert.match(open, /name="robots" content="noindex"/);
  copyRules(open.replace(/<style[\s\S]*?<\/style>/g, ""), "page", {});
  copyRules(JSON.stringify(await ex.payView(h.order_id)), "json", {});
  advance(86_400_000);
  const exp = orderPageHtml(c, await ex.payView(h.order_id));
  assert.match(exp, /Not payable: order_expired/); assert.doesNotMatch(exp, /Payment payload/);
});

test("AD-058b: finish_order tool: read-only annotations, factual description <= 300 chars, same payload as the endpoint, buyer check", async () => {
  const { ex, now } = mk();
  const l = await makeListing(ex, now);
  const h = await ex.hire({ listing_id: l.listing_id, skill_id: SK, buyer: buyer.address, mode: "escrow" });
  const tools = routerTools({ exchange: ex, router: {}, quote: async () => ({}), openJob: async () => ({}), jobStatus: async () => ({}) });
  const t = tools.find((x) => x.name === "finish_order");
  assert.ok(t, "finish_order registered with the Exchange tools");
  assert.ok(t.config.description.length <= 300, `description ${t.config.description.length} chars`);
  assert.match(t.config.description, /test USDC on Base Sepolia/);
  assert.equal(t.config.annotations.readOnlyHint, true); assert.equal(t.config.annotations.destructiveHint, false); assert.equal(t.config.annotations.idempotentHint, true); assert.equal(t.config.annotations.openWorldHint, false);
  const direct = await t.handler({ order_id: h.order_id });
  assert.deepEqual(direct, await ex.payView(h.order_id));
  await assert.rejects(t.handler({ order_id: h.order_id, buyer: buyer2.address }), (e) => e.status === 403);
  assert.deepEqual(tools.map((x) => x.name).slice(-2), ["list_evaluators", "finish_order"]);
});

test("AD-058b: mainnet build: tool description, pay view and page contain no testnet wording; description states real USDC, Base mainnet, cap", () => {
  const CHILD = `
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress } from "viem";
import { Exchange } from "./exchange/exchange.mjs";
import { orderPageHtml } from "./exchange/page.mjs";
import { routerTools } from "./router/tools.mjs";
import { ABI } from "./lib/config.mjs";
import { netCopy } from "./lib/network.mjs";
const a = () => privateKeyToAccount(generatePrivateKey()).address;
const [seller, buyer, REF, FEE] = [a(), a(), a(), a()];
const db = new Database(":memory:");
const t = Date.parse("2026-12-04T12:00:00Z");
const ex = new Exchange({ db, publicUrl: "https://ex.test", now: () => t, signerKey: generatePrivateKey(), internalAddresses: () => [], referenceEvaluator: REF, feeRecipient: FEE, escrowDefault: "optin", escrowFeeBps: 60, limits: { maxJobAmount: 50_000_000n }, payoutTiming: () => null,
  chain: { usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", escrow: "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D", escrowAbi: ABI.escrow, routeFactory: "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95", readJob: async () => null, routeFor: async () => getAddress("0x00000000000000000000000000000000000000aa"), verifyFeeTransfer: async () => true },
  evaluators: async () => [{ address: REF, active: true, stake: "2000000", availableExposure: "20000000", default: true }], probe: async () => ({ status: 200, latencyMs: 1 }), fetchBytes: async () => Buffer.from("{}") });
const seller_ = privateKeyToAccount(generatePrivateKey());
const l = { title: "Summarize", endpoint: "https://seller.example/api", protocols: ["http"], labels: ["summarize"], skills: [{ skill_id: "summarize", name: "Summarize", price: "10000", sla_seconds: 3600, deliverable_schema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } } }] };
const e = await ex.createListing({ listing: l, seller: seller_.address }).catch((x) => x);
const exp = String(Math.floor(t / 1000) + 600);
const td = ex.typedData(seller_.address, e.extra.normalisedListing, exp);
const signature = await seller_.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(exp) } });
const listing = (await ex.createListing({ listing: l, seller: seller_.address, expiresAt: exp, signature })).listing;
const o = await ex.hire({ listing_id: listing.listing_id, skill_id: "summarize", buyer, mode: "escrow" });
const p = await ex.payView(o.order_id);
const tool = routerTools({ exchange: ex, router: {}, quote: async () => ({}), openJob: async () => ({}), jobStatus: async () => ({}) }).find((x) => x.name === "finish_order");
console.log(JSON.stringify({ desc: tool.config.description, view: p, page: netCopy(orderPageHtml({ exchange: ex, fees: ex.fees(), version: "t", escrowMode: "optin", publicUrl: "https://ex.test" }, p).replace(/<style[\\s\\S]*?<\\/style>/g, "")), orderRead: await ex.getOrder(o.order_id) }));
`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env: { ...process.env, AGENTCOIN_NETWORK: "base", AGENTCOIN_RPC_URL: "http://127.0.0.1:1" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr.slice(0, 600));
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.match(out.desc, /real USDC on Base mainnet, capped 50 USDC per job/);
  assert.ok(out.desc.length <= 300);
  assert.equal(out.view.network_caip2, "eip155:8453");
  for (const k of ["desc", "view", "page", "orderRead"]) copyRules(typeof out[k] === "string" ? out[k] : JSON.stringify(out[k]), k, { mainnet: true });
  assert.equal(out.view.fee.bps, 60);
  assert.equal(out.view.realValue, true);
});
