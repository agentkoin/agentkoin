// AD-058b local end-to-end (Anvil + DeployLocal, no network access): the finish-paying flow through the real app.
//   escrow: create order -> GET /pay -> listing repriced -> POST /pay (unsigned 402 on the stored terms) -> wrong-network payload rejected ->
//   sign the template from the pay view -> funded on chain -> GET /pay again (funded, same tx) -> POST /pay again (409, next_step null)
//   second order of the same wallet: fee leg paid (0.05 USDC minimum) ; expired order: 410, next_step reorder ; direct orders: transfer + receipt, awaiting-fee.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, toHex } from "viem";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(AGENT, "..");
async function anvilUp() {
  try {
    const d = JSON.parse(readFileSync(path.join(ROOT, "deployments/local.json"), "utf8"));
    const r = await fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [d.escrow, "latest"] }) });
    return (await r.json()).result?.length > 2;
  } catch {
    return false;
  }
}
const localReady = (process.env.AGENTCOIN_NETWORK ?? "local") === "local" && existsSync(path.join(ROOT, "deployments/local.json")) && (await anvilUp());
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

test("AD-058b e2e (Anvil): finish paying escrow and direct orders through the pay view", { skip: !localReady && "needs Anvil with DeployLocal" }, async () => {
  const { createApp } = await import("../service/app.mjs");
  const { contracts, read, send, wallet, publicClient } = await import("../lib/chain.mjs");
  const { ANVIL_KEYS } = await import("../lib/config.mjs");
  const c = contracts();
  const rpc = (method, params) => fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const keeper = wallet(ANVIL_KEYS.keeper0);
  const minStake = await read(c.registry, "minStake", []);
  const refEv = privateKeyToAccount(ANVIL_KEYS.evaluator).address;
  if (!(await read(c.registry, "isActive", [refEv]))) {
    await send(keeper, c.usdc, "mint", [refEv, minStake]);
    await send(wallet(ANVIL_KEYS.evaluator), c.usdc, "approve", [c.registry.address, minStake]);
    await send(wallet(ANVIL_KEYS.evaluator), c.registry, "stake", [minStake]);
  }
  const FEE = privateKeyToAccount(generatePrivateKey()).address;
  const fresh = async () => {
    const pk = generatePrivateKey();
    const a = privateKeyToAccount(pk);
    await rpc("anvil_setBalance", [a.address, "0x56BC75E2D63100000"]);
    await send(keeper, c.usdc, "mint", [a.address, 5_000_000n]);
    return { pk, a };
  };
  const bal = async (who) => read(c.usdc, "balanceOf", [who]);
  const mkApp = async (extra = {}) => {
    const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "ad058b-")), publicUrl: "http://127.0.0.1:0", caps: { perAddressPerDay: 50, perIpPerDay: 100, globalGasWeiPerDay: 10n ** 20n, globalPaidPerDay: 1000 }, loopMs: 1e9, exchangeFeeRecipient: FEE, ...extra });
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    await app.registerNotarySeed();
    const ls = await (await fetch(base + "/exchange/v1/listings?q=notary")).json();
    return { app, base, listingId: ls.results[0].listing_id };
  };
  const apps = [];
  try {
    // ---------- escrow ----------
    const { app, base, listingId } = await mkApp();
    apps.push(app);
    const post = (p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) });
    const stats = async () => (await (await fetch(base + "/v1/stats")).json()).counters;
    const s0 = await stats();
    assert.equal(s0.orderPayLinkViews, 0); assert.equal(s0.ordersFinishedViaPayLink, 0);
    const input = { digest: "0x" + "22".repeat(32) };
    const lst = await (await fetch(base + `/exchange/v1/listings/${listingId}`)).json();
    const skillId = lst.skills[0].skill_id;
    const price = lst.skills[0].price;
    const B = await fresh();
    const mkOrder = async (who, mode = "escrow") => { const r = await post("/exchange/v1/orders", { listing_id: listingId, skill_id: skillId, mode, buyer: who.a.address, input }); assert.equal(r.status, 201, JSON.stringify(await r.clone().json())); return r.json(); };
    const o1 = await mkOrder(B);
    assert.match(o1.next_step.url, new RegExp(`/exchange/v1/orders/${o1.order_id}/pay$`));
    // order read and the unsigned 402 both carry next_step
    const rd = await (await fetch(base + `/exchange/v1/orders/${o1.order_id}`)).json();
    assert.equal(rd.next_step.action, "pay"); assert.equal(rd.expired, false);
    const pv = await (await fetch(base + `/exchange/v1/orders/${o1.order_id}/pay`)).json();
    assert.equal(pv.state, "awaiting-funding"); assert.equal(pv.payable, true);
    assert.deepEqual([pv.price.amount, pv.fee.amount, pv.fee.first_job_free, pv.total.amount], [price, "0", true, price]);
    assert.equal(pv.network_caip2, `eip155:${c.escrow ? 31337 : 31337}`);
    assert.equal(pv.asset.address, getAddress(c.usdc.address)); assert.equal(pv.escrow_contract, getAddress(c.escrow.address));
    const a0 = pv.payment.x402.accepts[0];
    assert.equal(a0.payTo, o1.payment.x402.accepts[0].payTo, "payTo is the route quoted at creation");
    // listing repriced after the order: the stored terms still apply on /pay (stale-terms regression)
    const row = app.exchange.db.prepare("SELECT doc FROM ex_listings WHERE id = ?").get(listingId);
    const doc = JSON.parse(row.doc); doc.skills[0].price = String(BigInt(price) + 2000n);
    app.exchange.db.prepare("UPDATE ex_listings SET doc = ? WHERE id = ?").run(JSON.stringify(doc), listingId);
    const r402 = await post(`/exchange/v1/orders/${o1.order_id}/pay`, {});
    assert.equal(r402.status, 402);
    const b402 = await r402.json();
    assert.equal(b402.accepts[0].amount, price, "402 shows the order's stored amount");
    assert.equal(b402.accepts[0].payTo, a0.payTo); assert.equal(b402.next_step.action, "pay"); assert.equal(b402.order_id, o1.order_id);
    assert.equal((await (await fetch(base + `/exchange/v1/orders/${o1.order_id}/pay`)).json()).terms.listing_terms_changed_since_order, true);
    // sign exactly the template from the pay view
    const ts = Number((await publicClient.getBlock()).timestamp);
    const signT = async (acc, t) => {
      const nonce = toHex(randomBytes(32));
      const message = { ...t.message, nonce, validBefore: String(ts + 300) };
      const signature = await acc.signTypedData({ domain: t.domain, types: t.types, primaryType: t.primaryType, message: { from: message.from, to: message.to, value: BigInt(message.value), validAfter: BigInt(message.validAfter), validBefore: BigInt(message.validBefore), nonce } });
      return { signature, authorization: message };
    };
    const payload = async (view, acc, over = {}) => {
      const [p, f] = [await signT(acc, view.payment.x402.sign[0]), view.payment.x402.sign[1] ? await signT(acc, view.payment.x402.sign[1]) : null];
      return { x402Version: 2, accepted: { ...view.payment.x402.accepts[0], ...over }, payload: { signature: p.signature, authorization: p.authorization, ...(f ? { feeAuthorization: f } : {}) } };
    };
    // wrong network: an authorization declared for another chain is rejected before anything is submitted
    const wrong = await post(`/exchange/v1/orders/${o1.order_id}/pay`, {}, { "PAYMENT-SIGNATURE": b64(await payload(pv, B.a, { network: "eip155:84532" })) });
    assert.equal(wrong.status, 402);
    const wb = await wrong.json();
    assert.match(wb.error, /network/i);
    assert.equal(wb.next_step.action, "pay");
    assert.equal((await read(c.usdc, "balanceOf", [B.a.address])), 5_000_000n, "nothing was spent");
    assert.equal((await (await fetch(base + `/exchange/v1/orders/${o1.order_id}`)).json()).status, "awaiting-funding");
    // pay
    const ok = await post(`/exchange/v1/orders/${o1.order_id}/pay`, {}, { "PAYMENT-SIGNATURE": b64(await payload(pv, B.a)) });
    const okb = await ok.json();
    assert.equal(ok.status, 201, JSON.stringify(okb).slice(0, 400));
    assert.equal(okb.status, "funded"); assert.equal(okb.next_step, null); assert.equal(okb.fee_status, "waived-first-job");
    assert.equal(BigInt(await bal(B.a.address)), 5_000_000n - BigInt(price), "buyer paid the price only (first order free)");
    const job = await read(c.escrow, "getJob", [BigInt(okb.job_id)]);
    assert.equal(getAddress(job.client), getAddress(B.a.address)); assert.equal(BigInt(job.amount), BigInt(price));
    assert.equal(job.specHash.toLowerCase(), o1.spec_hash.toLowerCase(), "job bound to the stored spec hash");
    // idempotent: funded state and tx hash; second pay is refused with next_step null
    const fv = await (await fetch(base + `/exchange/v1/orders/${o1.order_id}/pay`)).json();
    assert.equal(fv.state, "funded"); assert.equal(fv.funded_tx, okb.txs.fund); assert.equal(fv.job_id, okb.job_id); assert.equal(fv.payment, undefined); assert.equal(fv.next_step, null);
    const { order: _a, ...fvCore } = fv; // the embedded order record moves with the background evaluator loop (updated_at, job state)
    const { order: _b, ...fv2Core } = await (await fetch(base + `/exchange/v1/orders/${o1.order_id}/pay`)).json();
    assert.deepEqual(fv2Core, fvCore);
    const again = await post(`/exchange/v1/orders/${o1.order_id}/pay`, {}, { "PAYMENT-SIGNATURE": b64(await payload(pv, B.a)) });
    assert.equal(again.status, 409); const ab = await again.json(); assert.equal(ab.funded, true); assert.equal(ab.next_step, null);
    // second order of the same wallet: fee due (0.8% of the price, minimum 0.05 USDC), both authorizations from the template
    const o2 = await mkOrder(B);
    const pv2 = await (await fetch(base + `/exchange/v1/orders/${o2.order_id}/pay`)).json();
    assert.deepEqual([pv2.fee.first_job_free, pv2.fee.amount, pv2.fee.fee_status], [false, "50000", "due"]);
    assert.equal(pv2.price.amount, String(BigInt(price) + 2000n), "a new order after the repricing is quoted the new price");
    assert.equal(pv2.total.amount, String(BigInt(price) + 2000n + 50000n));
    assert.equal(pv2.payment.x402.sign.length, 2);
    const feeBefore = await bal(FEE);
    const ok2 = await post(`/exchange/v1/orders/${o2.order_id}/pay`, {}, { "PAYMENT-SIGNATURE": b64(await payload(pv2, B.a)) });
    const ok2b = await ok2.json();
    assert.equal(ok2.status, 201, JSON.stringify(ok2b).slice(0, 400));
    assert.equal((await bal(FEE)) - feeBefore, 50000n, "fee recipient received the fee leg");
    // missing fee authorization: 402 names the fee leg and keeps next_step
    const o3 = await mkOrder(B);
    const pv3 = await (await fetch(base + `/exchange/v1/orders/${o3.order_id}/pay`)).json();
    const p3 = await payload(pv3, B.a); delete p3.payload.feeAuthorization;
    const miss = await post(`/exchange/v1/orders/${o3.order_id}/pay`, {}, { "PAYMENT-SIGNATURE": b64(p3) });
    assert.equal(miss.status, 402); assert.match((await miss.json()).error, /fee authorization/);
    // expired: 24 h after creation the order is not payable; next_step is reorder; stored status unchanged
    app.exchange.db.prepare("UPDATE ex_orders SET created_at = created_at - ? WHERE id = ?").run(86_400_000 + 1000, o3.order_id);
    const ev = await (await fetch(base + `/exchange/v1/orders/${o3.order_id}/pay`)).json();
    assert.equal(ev.state, "expired"); assert.equal(ev.payable, false); assert.equal(ev.next_step.action, "reorder"); assert.equal(ev.next_step.body.buyer, getAddress(B.a.address));
    assert.equal((await (await fetch(base + `/exchange/v1/orders/${o3.order_id}`)).json()).status, "awaiting-funding");
    const exp = await post(`/exchange/v1/orders/${o3.order_id}/pay`, {}, { "PAYMENT-SIGNATURE": b64(await payload(pv3, B.a)) });
    assert.equal(exp.status, 410); const eb = await exp.json(); assert.equal(eb.code, "ORDER_EXPIRED"); assert.equal(eb.next_step.action, "reorder");
    assert.equal((await bal(B.a.address)) < 5_000_000n, true);
    // buyer check on the endpoint; page and JSON variants; MCP tool
    assert.equal((await fetch(base + `/exchange/v1/orders/${o1.order_id}/pay?buyer=${(await fresh()).a.address}`)).status, 403);
    assert.equal((await fetch(base + `/exchange/v1/orders/${o1.order_id}/pay?buyer=${B.a.address}`)).status, 200);
    const o4 = await mkOrder(B);
    const pg = await fetch(base + `/exchange/order/${o4.order_id}`, { headers: { accept: "text/html" } });
    assert.equal(pg.status, 200); assert.match(pg.headers.get("content-type"), /text\/html/);
    const html = await pg.text();
    assert.match(html, new RegExp(`Order ${o4.order_id}`)); assert.doesNotMatch(html, /<script/); assert.match(html, /TransferWithAuthorization/);
    assert.equal((await (await fetch(base + `/exchange/order/${o4.order_id}?format=json`)).json()).order_id, o4.order_id);
    assert.equal((await fetch(base + "/exchange/order/xo_0000000000000000")).status, 404);
    const hm = { accept: "application/json, text/event-stream" };
    const tl = await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, hm)).json();
    const fo = tl.result.tools.find((t) => t.name === "finish_order");
    assert.ok(fo); assert.equal(fo.annotations.readOnlyHint, true);
    const mc = await (await post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "finish_order", arguments: { order_id: o4.order_id } } }, hm)).json();
    assert.equal(mc.result.structuredContent.order_id, o4.order_id); assert.equal(mc.result.structuredContent.state, "awaiting-funding");
    const mro = await (await fetch(base + "/mcp/readonly", { method: "POST", headers: { "content-type": "application/json", ...hm }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) })).json();
    assert.ok(mro.result.tools.some((t) => t.name === "finish_order"), "read-only endpoint serves finish_order");
    // counters: views counted on every view; finished-via-link only for o1 and o2 (viewed before funding), once each
    const s1 = await stats();
    assert.ok(s1.orderPayLinkViews >= 8, `views ${s1.orderPayLinkViews}`);
    assert.equal(s1.ordersFinishedViaPayLink, 2);

    // ---------- direct (separate app: escrow opt-in, as on Base) ----------
    const d = await mkApp({ escrowDefault: "optin" });
    apps.push(d.app);
    const dpost = (p, b) => fetch(d.base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    const D = await fresh();
    const dord = async () => { const r = await dpost("/exchange/v1/orders", { listing_id: d.listingId, skill_id: skillId, mode: "direct", buyer: D.a.address, input }); assert.equal(r.status, 201, JSON.stringify(await r.clone().json())); return r.json(); };
    const d1 = await dord();
    const dv1 = await (await fetch(d.base + `/exchange/v1/orders/${d1.order_id}/pay`)).json();
    assert.equal(dv1.mode, "direct"); assert.equal(dv1.state, "awaiting-payment"); assert.equal(dv1.fee.first_job_free, true); assert.equal(dv1.payment.transactions.length, 1);
    const w = wallet(D.pk);
    const t1 = dv1.payment.transactions[0];
    const prov = await send(w, c.usdc, "transfer", [getAddress("0x" + t1.data.slice(34, 74)), BigInt("0x" + t1.data.slice(74))]);
    const rc = await dpost(`/exchange/v1/orders/${d1.order_id}/receipt`, { paymentTx: prov.hash });
    assert.equal(rc.status, 200, JSON.stringify(await rc.clone().json()));
    const fv1 = await (await fetch(d.base + `/exchange/v1/orders/${d1.order_id}/pay`)).json();
    assert.equal(fv1.state, "funded"); assert.equal(fv1.funded_tx, prov.hash); assert.equal(fv1.next_step, null);
    // second direct order: fee due; provider paid but no fee -> awaiting-fee -> pay the fee only -> paid
    const d2 = await dord();
    const dv2 = await (await fetch(d.base + `/exchange/v1/orders/${d2.order_id}/pay`)).json();
    assert.deepEqual([dv2.fee.amount, dv2.payment.transactions.length], ["50000", 2]);
    const t2 = dv2.payment.transactions[0];
    const prov2 = await send(w, c.usdc, "transfer", [getAddress("0x" + t2.data.slice(34, 74)), BigInt("0x" + t2.data.slice(74))]);
    const rNoFee = await dpost(`/exchange/v1/orders/${d2.order_id}/receipt`, { paymentTx: prov2.hash });
    assert.equal(rNoFee.status, 402);
    const af = await (await fetch(d.base + `/exchange/v1/orders/${d2.order_id}/pay`)).json();
    assert.equal(af.state, "awaiting-fee"); assert.equal(af.payment.transactions.length, 1); assert.equal(af.next_step.action, "pay");
    const t3 = af.payment.transactions[0];
    const feeSend = await send(w, c.usdc, "transfer", [getAddress("0x" + t3.data.slice(34, 74)), BigInt("0x" + t3.data.slice(74))]);
    const rc2 = await dpost(`/exchange/v1/orders/${d2.order_id}/receipt`, { paymentTx: prov2.hash, feeTx: feeSend.hash });
    assert.equal(rc2.status, 200, JSON.stringify(await rc2.clone().json()));
    const ds = (await (await fetch(d.base + "/v1/stats")).json()).counters;
    assert.equal(ds.ordersFinishedViaPayLink, 2, "both direct orders were viewed before they were paid; the awaiting-fee retry is not counted twice");
    const done = await (await fetch(d.base + `/exchange/v1/orders/${d2.order_id}/pay`)).json();
    assert.equal(done.state, "funded"); assert.equal(done.fee_tx, feeSend.hash);
  } finally {
    for (const a of apps) await new Promise((r) => a.server.close(r));
  }
});
