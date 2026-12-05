// AD-068 M2b (Carter, Dec 5 2:55 PM ET): loaded permissions + the approver. "allowed" when a loaded rule (or the slip)
// covers a request, with no human step; otherwise "pending" right away with a review link, poll hints and an optional
// signed callback, so the agent keeps working; "denied" only for block rules, bad signatures, wrong chain/agent,
// revoked or expired slips. Auto-approvals are logged with the rule id, shown on the dashboard and revocable there.
// Throwaway keys only; no network (callbacks use an injected poster or an injected DNS answer).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DoneService, DoneError, loadCore, makeMessageVerifier, makeCallbackSender } from "../done/index.mjs";
import { safePost, SafeFetchError } from "../lib/safe-fetch.mjs";
import { createApp } from "../service/app.mjs";
import { CHAIN_ID } from "../lib/config.mjs";
import * as pageCore from "../done/assets/done-core.js";

const core = await loadCore();
const PRINCIPAL = privateKeyToAccount("0x" + "11".repeat(32));
const AGENT = privateKeyToAccount("0x" + "22".repeat(32));
const OTHER = privateKeyToAccount("0x" + "33".repeat(32));
const ISSUER = privateKeyToAccount("0x" + "44".repeat(32));
const CHAIN = 84532;
const T0 = 1_780_000_000;
const SELLER = "0x00000000000000000000000000000000000000A1";
const SELLER2 = "0x00000000000000000000000000000000000000b2";
const ZERO = "0x" + "0".repeat(64);
const CB = "https://agent.example/hooks/done";

function mk({ now = T0 + 100 } = {}) {
  const db = new Database(":memory:");
  const clock = { t: now };
  const sent = [];
  const callback = async (url, payload) => (sent.push({ url, payload }), { sent: true });
  const svc = new DoneService({ db, chainId: CHAIN, publicUrl: "https://testnet.agentcoinhq.com", now: () => clock.t, messageVerifier: makeMessageVerifier({}), issuer: () => ({ address: ISSUER.address, account: ISSUER }), callback });
  return { db, svc, clock, sent };
}
const rejects = async (p, code) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof DoneError, `DoneError expected, got ${e?.message}`);
    assert.equal(e.code, code, e.message);
    return e;
  }
  assert.fail(`expected ${code}`);
};
async function walletSign(prepared, account = PRINCIPAL) {
  const { EIP712Domain: _d, ...types } = prepared.typedData.types;
  const value = await account.signTypedData({ domain: prepared.typedData.domain, types, primaryType: prepared.typedData.primaryType, message: prepared.typedData.message });
  return { ...prepared.body, signature: pageCore.walletEnvelope({ id: prepared.id, signer: prepared.body.principal, value }) };
}
const body = (o = {}) => ({ v: "agentkoin-done-mandate/v1", chainId: CHAIN, principal: PRINCIPAL.address, passkeyId: null, agent: AGENT.address, agentErc8004Id: null, intent: "Weekly groceries", checklistHash: null, asset: "USDC", maxPerOrder: "1000000", maxTotal: "5000000", maxOpenOrders: 2, allowedPayees: [], allowedSkills: [], alwaysAsk: ["new-payee", "payment-over-half-total", "publish"], rails: ["agentkoin"], humanSignoff: false, signoffWindowSeconds: 3600, onNoResponse: "reject", notBefore: T0, expiresAt: T0 + 86400 * 7, nonce: "0x" + "ab".repeat(32), ...o });
const slip = (o) => core.signMandate(body(o), { account: PRINCIPAL });
let n = 0;
const pres = (mandateId, action, now, who = AGENT) => core.signPresentation({ v: "agentkoin-done-presentation/v1", mandateId, action, nonce: "0x" + (++n).toString(16).padStart(64, "0"), issuedAt: now }, { account: who });
const allow = (o = {}) => ({ id: "groceries", effect: "allow", agent: AGENT.address, maxPerOrder: "3000000", maxTotal: "5000000", sellers: [SELLER], expiresAt: T0 + 86400 * 30, ...o });
async function load(svc, clock, rules, who = PRINCIPAL) {
  const pr = await svc.prepare({ kind: "permissions", principal: who.address, rules });
  return svc.loadPermissions(await walletSign(pr, who));
}
async function signIn(svc) {
  const o = svc.webauthnOptions({ purpose: "sign-in" });
  return (await svc.signIn({ challengeId: o.challengeId, wallet: { address: PRINCIPAL.address, signature: await PRINCIPAL.signMessage({ message: o.message }) } })).token;
}
/** The person answers a pending approval on the review page: draft from the link -> prepare -> wallet sign -> mailbox. */
async function personSigns(svc, approval, account = PRINCIPAL) {
  const u = new URL(approval.reviewUrl);
  const loc = pageCore.parseReviewLocation(u.search, u.hash);
  const draft = loc.draftId ? svc.getDraft(loc.draftId).draft : await pageCore.inflateDraft(loc.fragment);
  const pr = await svc.prepare({ kind: "mandate", draft, principal: account.address });
  return svc.mailboxPut(loc.nonce, { mandate: await walletSign(pr, account) });
}

test("M2b permissions: many rules loaded with one signature; newest set wins; tampered, stale or future sets refused", async () => {
  const { svc, clock, db } = mk();
  const rules = [allow(), allow({ id: "reports", sellers: undefined, categories: ["report"], maxPerOrder: "2000000", maxTotal: undefined }), { id: "no-b2", effect: "block", agent: "*", sellers: [SELLER2] }];
  const r = await load(svc, clock, rules);
  assert.equal(r.rules, 3);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM done_permissions").get().n, 1);
  const pr = await svc.prepare({ kind: "permissions", principal: PRINCIPAL.address, rules });
  const signed = await walletSign(pr);
  await rejects(svc.loadPermissions({ ...signed, rules: [allow({ maxPerOrder: "5000000" })] }), "PERMISSIONS_INVALID");
  await rejects(svc.loadPermissions(await walletSign(await svc.prepare({ kind: "permissions", principal: PRINCIPAL.address, rules }), OTHER).catch(() => ({ ...signed, principal: OTHER.address }))), "PERMISSIONS_INVALID");
  await rejects(svc.prepare({ kind: "permissions", principal: PRINCIPAL.address, rules: [allow({ maxPerOrder: "9000000" })] }), "PERMISSIONS_INVALID");
  // edit = sign a new set (later issuedAt); the older one cannot come back
  clock.t += 10;
  await load(svc, clock, [allow({ maxPerOrder: "2000000" })]);
  await rejects(svc.loadPermissions(signed), "PERMISSIONS_STALE");
  clock.t += 3700;
  await rejects(svc.loadPermissions(signed), "ISSUED_AT");
});

test("M2b approver with a slip: allowed by the slip, allowed by a loaded rule (logged with the rule id, budget counted), pending when nothing covers it", async () => {
  const { svc, clock, sent } = mk();
  const s = await slip();
  const id = core.mandateId(s);
  await load(svc, clock, [allow()]);
  // 1) the slip covers it (allowed seller is not new: allowedPayees in slip)
  const s2 = await slip({ allowedPayees: [SELLER], nonce: "0x" + "cd".repeat(32) });
  const a1 = await svc.approve({ slip: s2, presentation: await pres(core.mandateId(s2), { type: "open-order", amount: "400000", payee: SELLER }, clock.t) });
  assert.deepEqual([a1.decision, a1.auto, a1.coveredBy, a1.ruleId, a1.nextStep], ["approve", true, "slip", null, "proceed"]);
  // 2) over the slip's 1 USDC limit, covered by rule "groceries" -> approve at once, no human
  const a2 = await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "2500000", payee: SELLER }, clock.t), callbackUrl: CB });
  assert.deepEqual([a2.decision, a2.coveredBy, a2.ruleId, a2.state], ["approve", "rule", "groceries", "approved"]);
  assert.equal(svc.store.getPermissions(PRINCIPAL.address).ruleSpent.groceries, "2500000");
  // 3) the rule budget (5 USDC) is now short -> pending, never denied
  const a3 = await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "3000000", payee: SELLER }, clock.t), reason: "big weekly shop", callbackUrl: CB });
  assert.equal(a3.decision, "pending");
  assert.equal(a3.nextStep, "keep-working-and-poll");
  assert.match(a3.approvalId, /^ap_[0-9a-f]{32}$/);
  assert.ok(a3.reasons.includes("rule-not-covering:groceries:over-total"), JSON.stringify(a3.reasons));
  assert.equal(a3.retryAfterSeconds, 30);
  assert.deepEqual(a3.poll, { tool: "get_signoff", signoffId: a3.approvalId });
  assert.match(a3.reviewUrl, /^https:\/\/testnet\.agentcoinhq\.com\/done\/review/);
  assert.equal(svc.getSignoff(a3.approvalId).state, "pending", "get_signoff polls approvals too");
  // the person says yes on the review page -> approved with a one-off slip for exactly this order; callback fired
  await personSigns(svc, a3);
  await Promise.all(svc.pendingCallbacks);
  const done3 = svc.getApproval(a3.approvalId);
  assert.equal(done3.state, "approved");
  assert.equal(done3.slip.maxPerOrder, "3000000");
  assert.equal(done3.slip.maxTotal, "3000000");
  assert.deepEqual(done3.slip.allowedPayees.map((x) => x.toLowerCase()), [SELLER.toLowerCase()]);
  assert.equal(done3.slip.maxOpenOrders, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].url, sent[0].payload.event, sent[0].payload.state, sent[0].payload.id], [CB, "approval.decided", "approved", a3.approvalId]);
  // a decline -> denied
  const a4 = await svc.approve({ slip: s, presentation: await pres(id, { type: "pay-order", amount: "900000", payee: SELLER2 }, clock.t), callbackUrl: CB });
  assert.equal(a4.decision, "pending");
  const u = new URL(a4.reviewUrl);
  const loc = pageCore.parseReviewLocation(u.search, u.hash);
  await svc.mailboxPut(loc.nonce, { declined: true });
  await Promise.all(svc.pendingCallbacks);
  assert.equal(svc.getApproval(a4.approvalId).decision, "deny");
  assert.equal(sent.at(-1).payload.state, "denied");
  // pending expires after 1 h
  const a5 = await svc.approve({ slip: s, presentation: await pres(id, { type: "publish" }, clock.t) });
  assert.equal(a5.decision, "pending");
  clock.t += 3601;
  assert.equal(svc.getApproval(a5.approvalId).state, "expired");
});

test("M2b approver: denied only for a block rule, a bad or replayed presentation, a revoked or expired slip, another chain", async () => {
  const { svc, clock } = mk();
  const s = await slip();
  const id = core.mandateId(s);
  await load(svc, clock, [allow({ sellers: undefined }), { id: "no-b2", effect: "block", agent: "*", sellers: [SELLER2] }]);
  const b = await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "100000", payee: SELLER2 }, clock.t) });
  assert.deepEqual([b.decision, b.ruleId, b.reasons], ["deny", "no-b2", ["blocked-by-rule:no-b2"]]);
  const bad = await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "100000", payee: SELLER }, clock.t, OTHER) });
  assert.equal(bad.decision, "deny");
  assert.ok(bad.reasons.some((r) => r.startsWith("presentation:")));
  const p = await pres(id, { type: "open-order", amount: "100000", payee: SELLER }, clock.t);
  assert.equal((await svc.approve({ slip: s, presentation: p })).decision, "approve");
  const replay = await svc.approve({ slip: s, presentation: p });
  assert.equal(replay.decision, "deny", "replayed nonce");
  assert.ok(replay.reasons.includes("presentation:nonce-reused"));
  const wrongChain = await core.signMandate(body({ chainId: 8453 }), { account: PRINCIPAL });
  assert.equal((await svc.approve({ slip: wrongChain, presentation: await pres(core.mandateId(wrongChain), { type: "open-order", amount: "1", payee: SELLER }, clock.t) })).decision, "deny");
  const rv = await svc.prepare({ kind: "revocation", principal: PRINCIPAL.address, scope: "one", mandateId: id });
  await svc.revoke(await walletSign(rv));
  const r = await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "100000", payee: SELLER }, clock.t) });
  assert.deepEqual([r.decision, r.reasons], ["deny", ["revoked"]]);
  clock.t = s.expiresAt;
  const s3 = await slip({ nonce: "0x" + "ef".repeat(32) });
  assert.equal((await svc.approve({ slip: s3, presentation: await pres(core.mandateId(s3), { type: "open-order", amount: "1", payee: SELLER }, clock.t) })).reasons[0], "expired");
  await rejects(svc.approve({ slip: s3, presentation: await pres(core.mandateId(s3), { type: "release" }, clock.t) }), "USE_REQUEST_SIGNOFF");
  await rejects(svc.approve({ slip: s3, presentation: await pres(core.mandateId(s3), { type: "publish" }, clock.t), callbackUrl: "http://agent.example/x" }), "BAD_CALLBACK");
});

test("M2b approver without a slip: only rules naming the agent apply; '*' rules need a slip; otherwise pending for the person", async () => {
  const { svc, clock } = mk();
  await load(svc, clock, [allow({ agent: OTHER.address, id: "other-agent" }), allow({ agent: "*", id: "any-agent-with-slip", maxPerOrder: "5000000", maxTotal: undefined, sellers: undefined })]);
  const a = await svc.approve({ principal: PRINCIPAL.address, presentation: await pres(ZERO, { type: "open-order", amount: "1000000", payee: SELLER }, clock.t, OTHER) });
  assert.deepEqual([a.decision, a.ruleId], ["approve", "other-agent"]);
  const b = await svc.approve({ principal: PRINCIPAL.address, presentation: await pres(ZERO, { type: "open-order", amount: "1000000", payee: SELLER }, clock.t, AGENT) });
  assert.equal(b.decision, "pending", "'*' does not cover an agent without a slip");
  assert.ok(b.reasons.includes("no-slip"));
  await rejects(svc.approve({ presentation: await pres(ZERO, { type: "open-order", amount: "1", payee: SELLER }, clock.t) }), "BAD_INPUT");
  const wrong = await svc.approve({ principal: PRINCIPAL.address, presentation: await pres("0x" + "12".repeat(32), { type: "open-order", amount: "1", payee: SELLER }, clock.t, OTHER) });
  assert.equal(wrong.decision, "deny");
});

test("M2b dashboard: auto-approvals listed with rule ids; one can be revoked (callback); a rule can be switched off; stop everything voids rules", async () => {
  const { svc, clock, sent } = mk();
  const s = await slip();
  const id = core.mandateId(s);
  await load(svc, clock, [allow()]);
  const a = await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "2000000", payee: SELLER }, clock.t), callbackUrl: CB });
  const p = await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "4000000", payee: SELLER }, clock.t) });
  const token = await signIn(svc);
  const me = await svc.me(token);
  assert.equal(me.permissions.rules.length, 1);
  assert.equal(me.permissions.active, true);
  assert.deepEqual(me.autoApprovals.map((x) => [x.approvalId, x.ruleId]), [[a.approvalId, "groceries"]]);
  assert.deepEqual(me.approvalsWaiting.map((x) => x.approvalId), [p.approvalId]);
  // revoke the auto-approval
  const rv = svc.revokeApproval(token, a.approvalId);
  await Promise.all(svc.pendingCallbacks);
  assert.equal(rv.state, "revoked");
  assert.equal(rv.decision, "deny");
  assert.equal(sent.at(-1).payload.event, "approval.revoked");
  await rejects(Promise.resolve().then(() => svc.revokeApproval(token, a.approvalId)), "NOT_APPROVED");
  // switch the rule off: the next request needs the person
  svc.disableRule(token, "groceries");
  assert.equal((await svc.approve({ slip: s, presentation: await pres(id, { type: "open-order", amount: "2000000", payee: SELLER }, clock.t) })).decision, "pending");
  await rejects(Promise.resolve().then(() => svc.disableRule(token, "nope")), "NOT_FOUND");
  // a new signed set brings rules back; stop everything voids them again
  clock.t += 5;
  await load(svc, clock, [allow({ id: "groceries-2" })]);
  const s2 = await slip({ nonce: "0x" + "c2".repeat(32), notBefore: clock.t - 1 });
  assert.equal((await svc.approve({ slip: s2, presentation: await pres(core.mandateId(s2), { type: "open-order", amount: "2000000", payee: SELLER }, clock.t) })).decision, "approve");
  clock.t += 5;
  await svc.revoke(await walletSign(await svc.prepare({ kind: "revocation", principal: PRINCIPAL.address, scope: "all" })));
  assert.equal((await svc.me(token)).permissions.active, false);
  const named = await svc.approve({ principal: PRINCIPAL.address, presentation: await pres(ZERO, { type: "open-order", amount: "1000000", payee: SELLER }, clock.t) });
  assert.equal(named.decision, "pending", "stop everything also stops loaded rules");
});

test("M2b sign-off callback: request_signoff with callbackUrl -> the person decides -> signed callback event; get_signoff polling unchanged", async () => {
  const { svc, clock, sent } = mk();
  const root = mkdtempSync(path.join(tmpdir(), "done-cb-"));
  writeFileSync(path.join(root, "README.md"), "ok\n");
  const checklist = { v: "agentkoin-done-checklist/v1", id: "r", checks: [{ id: "readme", mode: "deterministic", kind: "file-exists", path: "README.md", minBytes: 1 }] };
  const s = await slip({ checklistHash: core.checklistHash(checklist) });
  const { proof } = await core.signProof(core.runChecklist(checklist, { root }), { account: AGENT }, { checklist });
  const card = await svc.requestSignoff({ slip: s, proof, presentation: await pres(core.mandateId(s), { type: "submit-for-signoff" }, clock.t), callbackUrl: CB });
  assert.equal(card.callbackRegistered, true);
  assert.equal(card.retryAfterSeconds, 60);
  const sp = await svc.prepare({ kind: "signoff", signoffId: card.signoffId, decision: "approve", principal: PRINCIPAL.address });
  await svc.decide(card.signoffId, await walletSign(sp));
  await Promise.all(svc.pendingCallbacks);
  assert.deepEqual([sent.at(-1).payload.event, sent.at(-1).payload.state, sent.at(-1).url], ["signoff.decided", "approved", CB]);
  assert.equal(svc.getSignoff(card.signoffId).state, "approved");
});

test("M2b callback sender: signed body (issuer EIP-191), at most 3 attempts, stops on 4xx, AD-074 guards refuse http and private addresses", async () => {
  const calls = [];
  const issuer = () => ({ address: ISSUER.address, account: ISSUER });
  const mkPost = (statuses) => async (url, body, o) => (calls.push({ url, body, headers: o.headers }), { status: statuses.shift() ?? 500 });
  const send = (statuses) => makeCallbackSender({ issuer, post: mkPost(statuses), sleep: async () => {} })(CB, { v: "agentkoin-done-callback/v1", event: "approval.decided", id: "ap_x" });
  assert.deepEqual(await send([500, 503, 200]), { sent: true, attempts: 3 });
  const c = calls.at(-1);
  assert.equal(c.headers["x-agentkoin-done-signer"], ISSUER.address);
  assert.equal(await verifyMessage({ address: ISSUER.address, message: c.body, signature: c.headers["x-agentkoin-done-signature"] }), true);
  calls.length = 0;
  assert.equal((await send([500, 500, 500, 200])).sent, false);
  assert.equal(calls.length, 3, "never more than 3 attempts");
  calls.length = 0;
  assert.equal((await send([404])).sent, false);
  assert.equal(calls.length, 1, "a 4xx is final");
  assert.deepEqual(await makeCallbackSender({ issuer: () => null, post: mkPost([200]) })(CB, {}), { sent: false, reason: "no-issuer-key" });
  // the real poster: https only, public addresses only (DNS answer injected), never connects otherwise
  await assert.rejects(safePost("http://agent.example/x", "{}"), (e) => e instanceof SafeFetchError && e.code === "https_only");
  for (const ip of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::1", "fd00::1"]) {
    await assert.rejects(safePost("https://agent.example/x", "{}", { lookup: async () => [{ address: ip, family: ip.includes(":") ? 6 : 4 }] }), (e) => e.code === "private_address", ip);
  }
  await assert.rejects(safePost("https://user:pw@agent.example/x", "{}"), (e) => e.code === "bad_url");
});

test("M2b HTTP: POST /done/v1/approve answers at once; GET /done/v1/approvals/{id} polls; approve_action listed over MCP; permissions load over HTTP", async () => {
  const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "done-ap-")), publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 100000 }, loopMs: 1e9, done: { enabled: true }, donePublicClient: { verifyTypedData: async () => false } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...h }, body: JSON.stringify(b) });
  try {
    const now = Math.floor(Date.now() / 1000);
    const list = await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
    const names = (Array.isArray(list) ? list : [list]).flatMap((x) => x.result?.tools?.map((t) => t.name) ?? []);
    assert.ok(names.includes("approve_action"));
    const pr = await (await post("/done/v1/prepare", { kind: "permissions", principal: PRINCIPAL.address, rules: [allow({ expiresAt: now + 86400 })] })).json();
    assert.equal((await post("/done/v1/permissions", await walletSign(pr))).status, 201);
    const s = await core.signMandate(body({ chainId: CHAIN_ID, notBefore: now - 10, expiresAt: now + 3600 }), { account: PRINCIPAL });
    const id = core.mandateId(s);
    const yes = await (await post("/done/v1/approve", { slip: s, presentation: await pres(id, { type: "open-order", amount: "2000000", payee: SELLER }, now) })).json();
    assert.deepEqual([yes.decision, yes.ruleId], ["approve", "groceries"]);
    const wait = await (await post("/done/v1/approve", { slip: s, presentation: await pres(id, { type: "open-order", amount: "4000000", payee: SELLER }, now) })).json();
    assert.equal(wait.decision, "pending");
    const polled = await (await fetch(base + `/done/v1/approvals/${wait.approvalId}`)).json();
    assert.equal(polled.state, "pending");
    const no = await (await post("/done/v1/approve", { slip: { ...s, maxTotal: "1" }, presentation: await pres(id, { type: "open-order", amount: "1", payee: SELLER }, now) })).json();
    assert.equal(no.decision, "deny");
    // check_mandate over HTTP gives the same three answers
    const ck = async (amount, payee = SELLER) => (await (await post("/done/v1/check", { slip: s, action: { type: "open-order", amount, payee } })).json()).decision;
    assert.equal(await ck("2000000"), "allowed");
    assert.equal(await ck("4000000"), "needs-human");
    assert.equal((await (await post("/done/v1/check", { slip: { ...s, maxTotal: "1" }, action: { type: "open-order", amount: "1", payee: SELLER } })).json()).decision, "denied");
  } finally {
    await new Promise((r) => app.server.close(r));
  }
});
