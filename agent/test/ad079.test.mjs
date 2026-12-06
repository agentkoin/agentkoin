// AD-079 (Carter, Dec 5 9:01 PM ET: "Yes build"): the Done dashboard redesign. Rules v2 through the service (ask rules,
// full authorization, period budgets), "approve + always allow" in one signature, agents / sellers / tools / activity,
// alerts (web push RFC 8291/8292, email via Resend; both behind key files), "stop everything" answering waiting
// requests No, the dashboard pages under CSP script-src 'self', and the builder mapping in done-rules.js.
// Throwaway keys only; no outside network (fake fetch / fake notifier; local server on 127.0.0.1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createECDH, createHmac, createDecipheriv, generateKeyPairSync, createPublicKey, verify as cverify, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import { DoneService, DoneError, loadCore, makeMessageVerifier } from "../done/index.mjs";
import { encryptPush, vapidHeader, loadVapid, makeNotifier, pushEndpointOk, approvalEmail, b64u, unb64u } from "../done/notify.mjs";
import { createApp } from "../service/app.mjs";
import { DONE_PAGE_CSP, DONE_ASSETS } from "../done/pages.mjs";
import * as pageCore from "../done/assets/done-core.js";
import * as R from "../done/assets/done-rules.js";

const core = await loadCore();
const PRINCIPAL = privateKeyToAccount("0x" + "11".repeat(32));
const AGENT = privateKeyToAccount("0x" + "22".repeat(32));
const OTHER = privateKeyToAccount("0x" + "33".repeat(32));
const ISSUER = privateKeyToAccount("0x" + "44".repeat(32));
const SELLER = "0x" + "5a".repeat(20);
const CHAIN = 84532;
const T0 = 1_780_000_000; // 2026-05-28T20:26:40Z, a Thursday
const ZERO = "0x" + "0".repeat(64);

function fakeNotifier({ push = true, email = true } = {}) {
  const sent = [];
  return {
    sent,
    pushPublicKey: () => (push ? "BPub" : null),
    pushConfigured: () => push,
    emailConfigured: () => email,
    push: async (sub, payload) => (sent.push({ ch: "push", sub: sub.endpoint, payload }), { status: "sent" }),
    email: async (m) => (sent.push({ ch: "email", ...m }), { status: "sent" }),
  };
}
function mk({ now = T0 + 100, notifier = null, sellers } = {}) {
  const db = new Database(":memory:");
  const clock = { t: now };
  const cb = [];
  const svc = new DoneService({ db, chainId: CHAIN, publicUrl: "https://testnet.agentcoinhq.com", now: () => clock.t, messageVerifier: makeMessageVerifier({}), issuer: () => ({ address: ISSUER.address, account: ISSUER }), callback: async (url, payload) => (cb.push({ url, payload }), { sent: true }), ...(notifier ? { notifier } : {}), ...(sellers ? { sellers } : {}) });
  return { db, svc, clock, cb };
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
let n = 0;
const pres = (action, now, who = AGENT) => core.signPresentation({ v: "agentkoin-done-presentation/v1", mandateId: ZERO, action, nonce: "0x" + (++n).toString(16).padStart(64, "0"), issuedAt: now }, { account: who });
const tc = (tool, subject) => ({ type: "tool-call", tool, ...(subject !== undefined ? { subject } : {}), host: "claude-code", argsHash: "0x" + "cd".repeat(32) });
const pay = (amount, payee = SELLER) => ({ type: "pay-order", amount: String(amount), payee });
async function load(svc, rules, who = PRINCIPAL) {
  const pr = await svc.prepare({ kind: "permissions", principal: who.address, rules });
  return svc.loadPermissions(await walletSign(pr, who));
}
const ask = async (svc, clock, action, who = AGENT) => svc.approve({ presentation: await pres(action, clock.t, who), principal: PRINCIPAL.address });
async function signIn(svc) {
  const o = svc.webauthnOptions({ purpose: "sign-in" });
  return (await svc.signIn({ challengeId: o.challengeId, wallet: { address: PRINCIPAL.address, signature: await PRINCIPAL.signMessage({ message: o.message }) } })).token;
}
const flush = (svc) => Promise.all(svc.pendingAlerts);

// ---------------- rules through the service ----------------
test("AD-079 service: an ask rule sends a covered request to the person (asked-by-rule), block still beats ask, allow covers the rest", async () => {
  const { svc, clock } = mk();
  const exp = T0 + 86400 * 30;
  await load(svc, [
    { id: "git-all", effect: "allow", agent: AGENT.address, actions: ["tool-call"], tools: ["Bash(git:*)"], expiresAt: exp },
    { id: "ask-push", effect: "ask", agent: "*", actions: ["tool-call"], tools: ["Bash(git push:*)"] },
    { id: "no-force", effect: "block", agent: "*", actions: ["tool-call"], tools: ["Bash(git push --force:*)"] },
  ]);
  assert.equal((await svc.me(await signIn(svc))).permissions.rules.length, 3);
  const a = await ask(svc, clock, tc("Bash", "git status"));
  assert.equal(a.state, "approved");
  assert.equal(a.ruleId, "git-all");
  const b = await ask(svc, clock, tc("Bash", "git push origin main"));
  assert.equal(b.state, "pending");
  assert.ok(b.reasons.includes("asked-by-rule:ask-push"), b.reasons.join());
  assert.equal(b.ruleId, "ask-push");
  assert.match(b.reviewUrl, /\/done\/approval\/ap_/);
  assert.equal(b.suggestedRule, undefined, "no 'always allow' when an ask rule sent it (the ask rule would still win)");
  const c = await ask(svc, clock, tc("Bash", "git push --force origin main"));
  assert.equal(c.state, "denied");
  assert.ok(c.reasons.includes("blocked-by-rule:no-force"));
});

test("AD-079 service: full authorization covers any action for one agent up to its ceiling, skips ask rules, keeps block rules and the 5 USDC per-payment cap; off = back to normal", async () => {
  const { svc, clock } = mk();
  const full = R.fullAuthRule({ agent: AGENT.address, ceiling: 6, expiry: "24h", now: clock.t });
  assert.deepEqual(core.validateRule(full, 0, core.PERMISSIONS_VERSION_V2), []);
  await load(svc, [full, { id: "ask-pay", effect: "ask", agent: "*", actions: ["pay-order"] }, { id: "no-rm", effect: "block", agent: "*", actions: ["tool-call"], tools: ["Bash(rm:*)"] }]);
  const token = await signIn(svc);
  assert.equal((await ask(svc, clock, pay(4_000_000))).state, "approved", "full skips the ask rule");
  assert.equal((await ask(svc, clock, tc("Bash", "npm run build"))).state, "approved", "tool calls too");
  assert.equal((await ask(svc, clock, tc("Bash", "rm -rf /"))).state, "denied", "block still wins");
  const over = await ask(svc, clock, pay(3_000_000));
  assert.equal(over.state, "pending", "over the ceiling: the person decides");
  assert.ok(over.reasons.includes("asked-by-rule:ask-pay"), over.reasons.join());
  assert.equal((await ask(svc, clock, pay(6_000_000))).state, "pending", "never above the 5 USDC per-payment cap");
  assert.equal((await ask(svc, clock, pay(1_000_000), OTHER)).state, "pending", "only the one agent");
  let me = await svc.me(token);
  assert.equal(me.fullAuth.length, 1);
  assert.deepEqual({ ...me.fullAuth[0], expiresAt: 0 }, { ruleId: full.id, agent: AGENT.address, spent: "4000000", ceiling: "6000000", maxPerOrder: "5000000", expiresAt: 0 });
  svc.disableRule(token, full.id);
  me = await svc.me(token);
  assert.equal(me.fullAuth.length, 0);
  assert.equal((await ask(svc, clock, tc("Bash", "npm run build"))).state, "pending", "off: back to the normal rules");
  // and it ends by itself
  const { svc: s2, clock: c2 } = mk();
  await load(s2, [R.fullAuthRule({ agent: AGENT.address, ceiling: 25, expiry: "1h", now: c2.t })]);
  assert.equal((await ask(s2, c2, pay(1_000_000))).state, "approved");
  c2.t += 3601;
  assert.equal((await ask(s2, c2, pay(1_000_000))).state, "pending");
});

test("AD-079 rules: full authorization limits: <= 25 USDC, <= 7 days, one agent, no narrowing fields", async () => {
  const { svc, clock } = mk();
  const base = R.fullAuthRule({ agent: AGENT.address, ceiling: 25, expiry: "7d", now: clock.t });
  const prep = (rules) => svc.prepare({ kind: "permissions", principal: PRINCIPAL.address, rules });
  await prep([base]);
  const e1 = await rejects(prep([{ ...base, maxTotal: "25000001" }]), "PERMISSIONS_INVALID");
  assert.ok(e1.extra.errors.some((x) => /over-full-ceiling/.test(x)), e1.extra.errors.join());
  const e2 = await rejects(prep([{ ...base, expiresAt: clock.t + 7 * 86400 + 60 }]), "PERMISSIONS_INVALID");
  assert.ok(e2.extra.errors.some((x) => /full-over-7-days/.test(x)), e2.extra.errors.join());
  await rejects(prep([{ ...base, agent: "*" }]), "PERMISSIONS_INVALID");
  await rejects(prep([{ ...base, expiresAt: undefined }]), "PERMISSIONS_INVALID");
  await rejects(prep([{ ...base, sellers: [SELLER] }]), "PERMISSIONS_INVALID");
  assert.throws(() => R.fullAuthRule({ agent: AGENT.address, ceiling: 26, expiry: "24h", now: clock.t }), /\$25/);
  assert.throws(() => R.fullAuthRule({ agent: "*", ceiling: 5, expiry: "24h", now: clock.t }), /one agent/);
  assert.throws(() => R.fullAuthRule({ agent: AGENT.address, ceiling: 5, expiry: "30d", now: clock.t }), /turns off/);
});

test("AD-079 service: period budgets count per day / week in the rule's time zone; a new period starts at 0; time windows apply", async () => {
  const { svc, clock, db } = mk();
  await load(svc, [{ id: "daily", effect: "allow", agent: AGENT.address, actions: ["pay-order"], maxPerOrder: "2000000", maxTotal: "3000000", period: "day", tz: "America/New_York", expiresAt: T0 + 86400 * 30 }]);
  const token = await signIn(svc);
  assert.equal((await ask(svc, clock, pay(2_000_000))).state, "approved");
  assert.equal((await ask(svc, clock, pay(2_000_000))).state, "pending", "3 USDC per day");
  const keys = db.prepare("SELECT rule_id FROM done_rule_spend").all().map((r) => r.rule_id);
  assert.deepEqual(keys, ["daily@2026-05-28"], "spend key is id@period-start in the rule's zone");
  assert.equal((await svc.me(token)).permissions.spent.daily, "2000000");
  clock.t += 86400;
  assert.equal((await svc.me(await signIn(svc))).permissions.spent.daily, "0", "next day reads 0");
  assert.equal((await ask(svc, clock, pay(2_000_000))).state, "approved");
  // weekday window, New York hours 9..19
  const { svc: s2, clock: c2 } = mk({ now: Date.UTC(2026, 4, 28, 15, 0) / 1000 }); // Thu 11:00 New York
  await load(s2, [{ id: "wk", effect: "allow", agent: AGENT.address, actions: ["tool-call"], tools: ["Read"], tz: "America/New_York", days: [1, 2, 3, 4, 5], hours: [9, 19], expiresAt: c2.t + 86400 * 30 }]);
  assert.equal((await ask(s2, c2, tc("Read"))).state, "approved");
  c2.t = Date.UTC(2026, 4, 29, 1, 0) / 1000; // Thu 21:00 New York
  assert.equal((await ask(s2, c2, tc("Read"))).state, "pending");
  c2.t = Date.UTC(2026, 4, 30, 15, 0) / 1000; // Sat 11:00 New York
  assert.equal((await ask(s2, c2, tc("Read"))).state, "pending");
});

// ---------------- approve + always allow ----------------
test("AD-079 approve + always allow: one v2 signature approves the call and loads current rules + the new rule; the next same call is automatic; tampering fails", async () => {
  const { svc, clock, cb } = mk();
  await load(svc, [{ id: "read", effect: "allow", agent: AGENT.address, actions: ["tool-call"], tools: ["Read"], expiresAt: T0 + 86400 * 30 }]);
  const p = await svc.approve({ presentation: await pres(tc("Bash", "npm test -- --watch"), clock.t), principal: PRINCIPAL.address, callbackUrl: "https://agent.example/cb" });
  assert.equal(p.state, "pending");
  assert.deepEqual(p.suggestedRule.tools, ["Bash(npm test:*)"]);
  assert.equal(p.suggestedRule.agent, AGENT.address);
  await rejects(svc.prepare({ kind: "approval", approvalId: p.approvalId, decision: "deny", principal: PRINCIPAL.address, alsoRule: p.suggestedRule }), "BAD_INPUT");
  const pr = await svc.prepare({ kind: "approval", approvalId: p.approvalId, decision: "approve", principal: PRINCIPAL.address, alsoRule: p.suggestedRule });
  assert.equal(pr.body.v, "agentkoin-done-approval-decision/v2");
  assert.equal(pr.typedData.primaryType, "DoneApprovalDecisionWithRules");
  assert.equal(pr.permissionSet.rules.length, 2);
  assert.equal(pr.body.permissionSetId, core.permissionSetId(pr.permissionSet));
  const signed = await walletSign(pr);
  // a different set under the same signature fails
  const evil = { ...pr.permissionSet, rules: [...pr.permissionSet.rules, { id: "evil", effect: "allow", agent: AGENT.address, actions: ["tool-call"], tools: ["Bash(*)"], expiresAt: T0 + 86400 }] };
  await rejects(svc.decideApproval(p.approvalId, { ...signed, permissionSet: evil }), "PERMISSIONS_MISMATCH");
  await rejects(svc.decideApproval(p.approvalId, signed), "BAD_INPUT");
  const out = await svc.decideApproval(p.approvalId, { ...signed, permissionSet: pr.permissionSet });
  assert.equal(out.state, "approved");
  assert.equal(out.decidedBy, "person");
  await Promise.all(svc.pendingCallbacks);
  assert.equal(cb.at(-1).payload.event, "approval.decided");
  const me = await svc.me(await signIn(svc));
  assert.equal(me.permissions.rules.length, 2);
  assert.equal(me.permissions.setId, pr.body.permissionSetId);
  const again = await ask(svc, clock, tc("Bash", "npm test -- --ci"));
  assert.equal(again.state, "approved");
  assert.equal(again.ruleId, p.suggestedRule.id);
  // a v1 decision (no alsoRule) still works
  const q = await ask(svc, clock, tc("Bash", "make"));
  const pr1 = await svc.prepare({ kind: "approval", approvalId: q.approvalId, decision: "deny", principal: PRINCIPAL.address });
  assert.equal(pr1.body.v, "agentkoin-done-approval-decision/v1");
  assert.equal((await svc.decideApproval(q.approvalId, await walletSign(pr1))).state, "denied");
});

// ---------------- stop everything ----------------
test("AD-079 stop everything: a scope-all revocation also answers every waiting request No (callbacks fire)", async () => {
  const { svc, clock, cb } = mk();
  const a = await svc.approve({ presentation: await pres(tc("Bash", "ls"), clock.t), principal: PRINCIPAL.address, callbackUrl: "https://agent.example/cb" });
  const b = await ask(svc, clock, tc("Edit"));
  assert.equal(a.state, "pending");
  const pr = await svc.prepare({ kind: "revocation", principal: PRINCIPAL.address, scope: "all" });
  const r = await svc.revoke(await walletSign(pr));
  assert.equal(r.deniedPending, 2);
  // a set loaded a moment ago (issuedAt bumped one second ahead) is still stopped
  const { svc: s3, clock: c3 } = mk();
  await load(s3, [R.fullAuthRule({ agent: AGENT.address, ceiling: 5, expiry: "1h", now: c3.t })]);
  await load(s3, [R.fullAuthRule({ agent: AGENT.address, ceiling: 6, expiry: "1h", now: c3.t })]);
  assert.equal((await ask(s3, c3, tc("Bash", "make"))).state, "approved");
  await s3.revoke(await walletSign(await s3.prepare({ kind: "revocation", principal: PRINCIPAL.address, scope: "all" })));
  assert.equal((await ask(s3, c3, tc("Bash", "make"))).state, "pending", "stop beats a set issued a second ahead");
  assert.equal(svc.getApproval(a.approvalId).state, "denied");
  assert.equal(svc.getApproval(b.approvalId).state, "denied");
  await Promise.all(svc.pendingCallbacks);
  assert.equal(cb.filter((x) => x.payload.event === "approval.decided").length, 1, "the one with a callback heard No");
});

// ---------------- agents, sellers, tools, activity ----------------
test("AD-079 agents / sellers / tools / activity: agents are seen on request and can be named; tools are grouped; activity pages; sellers come from the exchange", async () => {
  const { svc, clock } = mk({ sellers: () => [{ address: SELLER, title: "Market data", skills: ["research"] }, { address: "nope" }, { address: SELLER.toUpperCase().replace("0X", "0x") }] });
  for (const s of ["git status", "git status -s", "npm test", "git diff HEAD"]) await ask(svc, clock, tc("Bash", s));
  await ask(svc, clock, tc("Read"), OTHER);
  const token = await signIn(svc);
  const ag = svc.agents(token).agents;
  assert.equal(ag.length, 2);
  assert.ok(ag.find((x) => x.address === AGENT.address).host === "claude-code");
  assert.deepEqual(svc.labelAgent(token, AGENT.address, { label: "Claude Code" }), { address: AGENT.address, label: "Claude Code" });
  assert.equal(svc.agents(token).agents.find((x) => x.address === AGENT.address).label, "Claude Code");
  assert.throws(() => svc.labelAgent(token, AGENT.address, { label: "<b>x</b>" }), (e) => e.code === "BAD_INPUT");
  const tools = svc.tools(token, AGENT.address).tools;
  assert.deepEqual(tools.find((t) => t.pattern === "Bash(git status:*)"), { pattern: "Bash(git status:*)", seen: 2 });
  assert.ok(!tools.some((t) => t.pattern === "Read"), "OTHER's Read is not AGENT's");
  const act = svc.activity(token);
  assert.equal(act.items.length, 5);
  assert.equal(act.next, null);
  const sl = svc.sellers();
  assert.deepEqual(sl.sellers, [{ address: getAddress(SELLER), title: "Market data", skills: ["research"], minPrice: null }]);
  assert.equal(mk({ sellers: () => { throw new Error("down"); } }).svc.sellers().sellers.length, 0);
});

// ---------------- alerts ----------------
test("AD-079 alerts: settings defaults (unanswered = No), validation, email needs the key (503), email confirm link, push subscribe checks the endpoint", async () => {
  const { svc } = mk();
  const token = await signIn(svc);
  const s = svc.notifySettings(token);
  assert.equal(s.prefs.onTimeout, "deny");
  assert.deepEqual(s.channels, { push: false, email: false });
  assert.throws(() => svc.setNotifySettings(token, { onTimeout: "approve" }), (e) => e.code === "BAD_INPUT");
  assert.throws(() => svc.setNotifySettings(token, { quietFrom: 24 }), (e) => e.code === "BAD_INPUT");
  assert.throws(() => svc.setNotifySettings(token, { tz: "Mars/Base" }), (e) => e.code === "BAD_INPUT");
  assert.equal(svc.setNotifySettings(token, { quietFrom: 22, quietTo: 7, tz: "America/New_York", remind: false }).prefs.quietFrom, 22);
  await rejects(svc.setEmail(token, { email: "delivered@resend.dev" }), "EMAIL_NOT_CONFIGURED");
  assert.throws(() => svc.pushKey(), (e) => e.code === "PUSH_NOT_CONFIGURED");
  // with a (fake) notifier
  const fk = fakeNotifier();
  const { svc: s2 } = mk({ notifier: fk });
  const t2 = await signIn(s2);
  await rejects(s2.setEmail(t2, { email: "not an email" }), "BAD_INPUT");
  const r = await s2.setEmail(t2, { email: "delivered@resend.dev" });
  assert.equal(r.verified, false);
  const mail = fk.sent.at(-1);
  assert.equal(mail.to, "delivered@resend.dev");
  const t = mail.text.match(/verify\?t=([0-9a-f]{48})/)[1];
  assert.equal(s2.notifySettings(t2).email.verified, false);
  assert.deepEqual(s2.verifyEmail(t), { verified: true, email: "delivered@resend.dev" });
  assert.throws(() => s2.verifyEmail(t), (e) => e.code === "NOT_FOUND", "a link works once");
  assert.equal(s2.notifySettings(t2).email.verified, true);
  const keys = { p256dh: b64u(randomBytes(65)), auth: b64u(randomBytes(16)) };
  assert.throws(() => s2.pushSubscribe(t2, { endpoint: "https://evil.example/push", keys }), (e) => e.code === "BAD_ENDPOINT");
  assert.throws(() => s2.pushSubscribe(t2, { endpoint: "http://fcm.googleapis.com/x", keys }), (e) => e.code === "BAD_ENDPOINT");
  assert.equal(s2.pushSubscribe(t2, { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys }).subscribed, true);
  assert.equal(s2.notifySettings(t2).pushSubscriptions, 1);
  assert.equal(s2.pushUnsubscribe(t2, { endpoint: "https://fcm.googleapis.com/fcm/send/abc" }).unsubscribed, true);
  assert.equal(pushEndpointOk("https://web.push.apple.com/abc"), true);
  assert.equal(pushEndpointOk("https://fcm.googleapis.com:8443/abc"), false);
});

test("AD-079 alerts: a new request sends one push + one email; reminders 5 min before; quiet hours hold them; 30 per hour max; 'keep waiting' extends a tool call to 24 h", async () => {
  const fk = fakeNotifier();
  const { svc, clock } = mk({ notifier: fk });
  const token = await signIn(svc);
  await svc.setEmail(token, { email: "delivered@resend.dev" });
  svc.verifyEmail(fk.sent.at(-1).text.match(/verify\?t=([0-9a-f]{48})/)[1]);
  fk.sent.length = 0;
  svc.pushSubscribe(token, { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: b64u(randomBytes(65)), auth: b64u(randomBytes(16)) } });
  svc.labelAgent(token, AGENT.address, { label: "Claude Code" });
  const a = await ask(svc, clock, tc("Bash", "git push origin main"));
  await flush(svc);
  assert.deepEqual(fk.sent.map((x) => x.ch).sort(), ["email", "push"]);
  const push = fk.sent.find((x) => x.ch === "push").payload;
  assert.equal(push.title, "Claude Code wants to run Bash: git push origin main");
  assert.equal(push.url, `/done/approval/${a.approvalId}`);
  const em = fk.sent.find((x) => x.ch === "email");
  assert.equal(em.subject, "Claude Code wants to run Bash: git push origin main");
  assert.match(em.text, /treated as No/);
  assert.match(em.html, new RegExp(`/done/approval/${a.approvalId}`));
  assert.equal(/AgentCoin/.test(em.html + em.text), false);
  // no repeat for the same request
  await svc._sendAlerts(a.approvalId, "new");
  assert.equal(fk.sent.length, 2);
  // reminder once, 5 min before expiry
  assert.deepEqual(await svc.notifyTick(), []);
  clock.t = a.expiresAt - 200;
  assert.equal((await svc.notifyTick()).length, 2);
  assert.equal((await svc.notifyTick()).length, 0);
  assert.match(fk.sent.find((x) => x.ch === "push" && /5 minutes/.test(x.payload.body)).payload.body, /No answer counts as No/);
  clock.t = a.expiresAt;
  assert.equal(svc.getApproval(a.approvalId).state, "expired", "unanswered = No");
  assert.equal(svc.getApproval(a.approvalId).decision, "deny");
  // quiet hours (New York 22..7): T0 + 100 is 16:28 New York; move to 03:00
  clock.t = Date.UTC(2026, 4, 29, 7, 0) / 1000;
  const token2 = await signIn(svc);
  svc.setNotifySettings(token2, { quietFrom: 22, quietTo: 7, tz: "America/New_York" });
  fk.sent.length = 0;
  await ask(svc, clock, tc("Bash", "ls"));
  await flush(svc);
  assert.equal(fk.sent.length, 0, "quiet hours");
  svc.setNotifySettings(token2, { quietFrom: null, quietTo: null });
  // at most 30 per person per hour
  for (let i = 0; i < 20; i++) await ask(svc, clock, tc("Bash", `echo ${i}`));
  await flush(svc);
  assert.equal(fk.sent.length, 30);
  // keep waiting: tool calls get 24 h instead of a No
  const { svc: s2, clock: c2 } = mk({ notifier: fakeNotifier() });
  s2.setNotifySettings(await signIn(s2), { onTimeout: "wait" });
  const w = await ask(s2, c2, tc("Bash", "make"));
  c2.t = w.expiresAt - 100;
  await s2.notifyTick();
  assert.equal(s2.getApproval(w.approvalId).expiresAt, w.requestedAt + 86400);
  assert.equal(s2.getApproval(w.approvalId).state, "pending");
});

// ---------------- push crypto (RFC 8291 / 8292), checked by an independent decrypt ----------------
function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}
function decryptPush(body, ua, authSecret) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPub = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPub);
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPub, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = pt.length - 1;
  while (pt[end] === 0) end--;
  assert.equal(pt[end], 2, "last-record delimiter");
  return pt.subarray(0, end).toString();
}
test("AD-079 push crypto: aes128gcm payload decrypts with the subscriber key (RFC 8291); the VAPID JWT verifies with the public key (RFC 8292); the key file stays private", () => {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);
  const msg = JSON.stringify({ title: "Agent wants to run git push", url: "/done/approval/ap_x" });
  const body = encryptPush(msg, { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) });
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(decryptPush(body, ua, auth), msg);
  const dir = mkdtempSync(path.join(tmpdir(), "ad079-vapid-"));
  const file = path.join(dir, "done-vapid.key");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  writeFileSync(file, privateKey.export({ type: "sec1", format: "pem" }), { mode: 0o600 });
  const v = loadVapid(file);
  assert.equal(unb64u(v.publicKey).length, 65);
  const h = vapidHeader(v, "https://fcm.googleapis.com/fcm/send/abc", "mailto:hello@agentcoinhq.com", T0);
  const m = h.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  assert.ok(m, h);
  assert.equal(m[4], v.publicKey);
  assert.deepEqual(JSON.parse(unb64u(m[1])), { typ: "JWT", alg: "ES256" });
  const claims = JSON.parse(unb64u(m[2]));
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.exp, T0 + 12 * 3600);
  const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(unb64u(v.publicKey).subarray(1, 33)), y: b64u(unb64u(v.publicKey).subarray(33)) }, format: "jwk" });
  assert.equal(cverify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, unb64u(m[3])), true);
  // the notifier exposes only the public key
  const nt = makeNotifier({ vapidKeyFile: file });
  assert.equal(nt.pushPublicKey(), v.publicKey);
  assert.equal(JSON.stringify(nt).includes("PRIVATE"), false);
  assert.equal(makeNotifier({ vapidKeyFile: path.join(dir, "missing") }).pushConfigured(), false);
});

test("AD-079 notifier: email goes to Resend only with a key file (from hello@agentcoinhq.com); push posts encrypted to the subscription; 404/410 = gone", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ad079-n-"));
  const calls = [];
  const fetch = async (url, init) => (calls.push({ url, init }), { ok: !String(url).includes("gone"), status: String(url).includes("gone") ? 410 : 200 });
  assert.equal((await makeNotifier({ fetch }).email({ to: "delivered@resend.dev", subject: "s", text: "t", html: "h" })).status, "not-configured");
  writeFileSync(path.join(dir, "bad.key"), "nope\n");
  assert.equal(makeNotifier({ fetch, resendKeyFile: path.join(dir, "bad.key") }).emailConfigured(), false);
  writeFileSync(path.join(dir, "resend.key"), "re_test_throwaway_0000\n", { mode: 0o600 });
  const nt = makeNotifier({ fetch, resendKeyFile: path.join(dir, "resend.key") });
  assert.equal((await nt.email({ to: "delivered@resend.dev", ...approvalEmail({ who: "Claude Code", sentence: "run git push", reviewUrl: "https://testnet.agentcoinhq.com/done/approval/ap_1", expiresAt: T0 }) })).status, "sent");
  const withId = makeNotifier({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ id: "msg_test_123" }) }), resendKeyFile: path.join(dir, "resend.key") });
  assert.deepEqual(await withId.email({ to: "delivered@resend.dev", subject: "s", text: "t", html: "h" }), { status: "sent", code: 200, id: "msg_test_123" });
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  const sentBody = JSON.parse(calls[0].init.body);
  assert.equal(sentBody.from, "AgentKoin Done <hello@agentcoinhq.com>");
  assert.deepEqual(sentBody.to, ["delivered@resend.dev"]);
  assert.equal(sentBody.subject, "Claude Code wants to run git push");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  writeFileSync(path.join(dir, "vapid.key"), privateKey.export({ type: "sec1", format: "pem" }), { mode: 0o600 });
  const np = makeNotifier({ fetch, vapidKeyFile: path.join(dir, "vapid.key") });
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) };
  assert.equal((await np.push(sub, { title: "x" }, T0)).status, "sent");
  const pc = calls.at(-1);
  assert.equal(pc.init.headers["Content-Encoding"], "aes128gcm");
  assert.match(pc.init.headers.Authorization, /^vapid t=/);
  assert.equal(decryptPush(pc.init.body, ua, auth), JSON.stringify({ title: "x" }));
  assert.equal((await np.push({ ...sub, endpoint: "https://fcm.googleapis.com/gone" }, { title: "x" }, T0)).status, "gone");
  assert.equal((await np.push({ ...sub, endpoint: "https://evil.example/x" }, { title: "x" }, T0)).status, "failed");
});

// ---------------- done-rules.js (the builder) ----------------
test("AD-079 builder: dropdown choices map to valid v2 rules and back; templates and full authorization validate; Other inputs parse", () => {
  const now = T0;
  const body = (rules) => ({ v: core.PERMISSIONS_VERSION_V2, chainId: CHAIN, principal: PRINCIPAL.address, rules, issuedAt: now, nonce: "0x" + "ab".repeat(32) });
  const ok = (rules) => {
    const v = core.validatePermissionSetBody(body(rules));
    assert.ok(v.valid, JSON.stringify(v.errors));
  };
  const cases = [
    { agent: AGENT.address, action: "pay", sellers: [SELLER], per: 2, budget: R.BUDGETS[0], when: "30d", hours: "weekdays", decide: "allow" },
    { agent: AGENT.address, action: "pay", sellers: [], per: 5, budget: R.BUDGETS[1], when: "today", hours: "any", decide: "allow" },
    { agent: AGENT.address, action: "order", sellers: [], per: 1, budget: R.BUDGETS[4], when: "1h", hours: "nights-off", decide: "allow" },
    { agent: "*", action: "tool", tools: ["Bash(git push:*)"], when: "30d", hours: "any", decide: "ask" },
    { agent: "*", action: "tool", tools: ["Bash(rm -rf:*)"], when: "30d", hours: "any", decide: "block" },
    { agent: AGENT.address, action: "publish", when: "7d", hours: { hours: [8, 18], days: [1, 2, 3] }, decide: "allow" },
    { agent: AGENT.address, action: "tool", tools: R.TOOL_CATALOG.map((t) => t.pattern), when: "30d", hours: "any", decide: "allow" },
  ];
  const rules = cases.map((s, i) => R.builderToRule(s, { now, tz: "America/New_York", taken: [], names: {} }));
  rules.forEach((r, i) => (r.id = `${r.id}-${i}`));
  ok(rules);
  assert.equal(rules[0].period, "week");
  assert.equal(rules[0].tz, "America/New_York");
  assert.deepEqual(rules[0].days, [1, 2, 3, 4, 5]);
  assert.equal(rules[3].effect, "ask");
  for (const [i, s] of cases.entries()) {
    const back = R.ruleToBuilder(rules[i], now);
    assert.equal(back.action, s.action);
    assert.equal(back.decide, s.decide);
    if (typeof s.hours === "string") assert.equal(back.hours, s.hours);
  }
  assert.throws(() => R.builderToRule({ ...cases[0], per: 6 }, { now }), /beta limit/);
  assert.throws(() => R.builderToRule({ ...cases[0], agent: "bob" }, { now }), /0x address/);
  assert.throws(() => R.builderToRule({ ...cases[0], sellers: ["bob"] }, { now }), /0x address/);
  assert.throws(() => R.builderToRule({ ...cases[3], tools: [] }, { now }), /at least one tool/);
  for (const t of R.TEMPLATES) ok(t.id === "blank" ? [] : R.templateRules(t.id, { agent: AGENT.address, sellers: [SELLER], tz: "America/New_York", now }));
  ok([R.fullAuthRule({ agent: AGENT.address, ceiling: 25, expiry: "7d", now })]);
  assert.equal(R.sentenceText(cases[0], { [AGENT.address]: "Claude Code" }).startsWith("Claude Code"), true);
  assert.deepEqual(R.parseHoursOther("9-17"), { hours: [9, 17] });
  assert.equal(R.parseHoursOther("whenever"), null);
  for (const t of R.TEMPLATES) assert.equal(/AgentCoin|guarantee|earn/i.test(t.title + t.line), false);
});

// ---------------- HTTP: pages, CSP, routes ----------------
async function startApp(extra = {}) {
  const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "ad079-app-")), publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 100000 }, loopMs: 1e9, doneNotifyTimer: false, ...extra });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, close: () => new Promise((r) => app.server.close(r)) };
}
test("AD-079 HTTP: dashboard pages under CSP script-src 'self' (+ worker-src 'self'), no inline style or script, dropdown builder with Other, full authorization sheet; sw.js scope; routes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ad079-k-"));
  const vapidKeyFile = path.join(dir, "done-vapid.key");
  writeFileSync(vapidKeyFile, generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" }), { mode: 0o600 });
  const issuerKeyFile = path.join(dir, "done-issuer.key");
  writeFileSync(issuerKeyFile, "0x" + "44".repeat(32) + "\n", { mode: 0o600 });
  const { base, close } = await startApp({ done: { enabled: true, issuerKeyFile, vapidKeyFile } });
  try {
    assert.ok(DONE_PAGE_CSP.startsWith("default-src 'none'; script-src 'self';"));
    assert.match(DONE_PAGE_CSP, /; worker-src 'self'$/);
    const r = await fetch(base + "/done/app");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-security-policy"), DONE_PAGE_CSP);
    const html = await r.text();
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.equal(/\sstyle=/.test(html) || /<style\b/.test(html), false, "no inline style");
    assert.equal([...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].every((m) => m[1] === ""), true, "no inline script");
    assert.match(html, /<script type="module" src="\/done\/assets\/done-app\.js"><\/script>/);
    assert.equal(/AgentCoin|escrow fee|audited|[Ee]scrow is free/.test(html), false);
    assert.match(html, /AgentKoin/);
    for (const s of ['data-sheet="builder"', 'data-sheet="fullauth"', 'data-sheet="stop"', 'data-k="agent"', 'data-other="agent"', 'data-screen="settings"', 'data-screen="activity"', 'data-screen="rules"']) assert.ok(html.includes(s), s);
    for (const m of html.matchAll(/<input class="other" data-other=[^>]*>/g)) assert.match(m[0], /\shidden[\s>]/, `Other inputs start hidden: ${m[0]}`);
    const ap = await fetch(base + "/done/approval", { redirect: "manual" });
    assert.equal(ap.status, 302);
    assert.equal(ap.headers.get("location"), "/done/app#home");
    const sw = await fetch(base + "/done/sw.js");
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get("service-worker-allowed"), "/done/");
    assert.match(sw.headers.get("content-type"), /javascript/);
    for (const n of ["done-app.js", "done-rules.js", "done-app.css", "symbol.svg", "symbol-on-dark.svg", "sw.js"]) {
      assert.ok(DONE_ASSETS[n], n);
      assert.equal((await fetch(base + `/done/assets/${n}`)).status, 200, n);
    }
    for (const f of ["Geist-679c1e46b3.woff2", "GeistMono-ad7e7de820.woff2"]) assert.ok(readFileSync(new URL(`../done/assets/done-app.css`, import.meta.url), "utf8").includes(f), f);
    const key = await (await fetch(base + "/done/v1/push/key")).json();
    assert.equal(unb64u(key.publicKey).length, 65);
    const sl = await fetch(base + "/done/v1/sellers");
    assert.equal(sl.status, 200);
    assert.equal(sl.headers.get("cache-control"), "public, max-age=60");
    assert.equal((await sl.json()).v, "agentkoin-done-sellers/v1");
    for (const p of ["/done/v1/agents", "/done/v1/tools", "/done/v1/activity", "/done/v1/notify"]) assert.equal((await fetch(base + p)).status, 401, p);
    assert.equal((await fetch(base + "/done/v1/notify/email", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
    const bad = await fetch(base + "/done/v1/notify/email/verify?t=" + "0".repeat(48), { redirect: "manual" });
    assert.ok([404, 303].includes(bad.status));
    // AD-079 follow-up: the new endpoints are in /done/openapi.json only; the pinned main /openapi.json does not list them
    const oa = await (await fetch(base + "/done/openapi.json")).json();
    for (const p of ["/done/v1/sellers", "/done/v1/agents", "/done/v1/agents/{address}", "/done/v1/tools", "/done/v1/activity", "/done/v1/notify", "/done/v1/notify/email", "/done/v1/notify/email/verify", "/done/v1/push/key", "/done/v1/push/subscribe", "/done/v1/push/unsubscribe"]) assert.ok(oa.paths[p], p);
    assert.match(JSON.stringify(oa), /DoneApprovalDecisionWithRules/);
    assert.equal(/AgentCoin|escrow fee|audited/.test(JSON.stringify(oa)), false);
    const main = await (await fetch(base + "/openapi.json")).text();
    assert.equal(main.includes("/done/v1/notify"), false, "pinned /openapi.json is untouched");
    // the sidebar is a full-height column (sticky content inside a stretched aside)
    assert.match(html, /<aside class="side"[^>]*>\s*<div class="side-in">/);
    assert.match(readFileSync(new URL("../done/assets/done-app.css", import.meta.url), "utf8"), /\.side\{[^}]*align-self:stretch/);
    // the v1 index is unchanged by AD-079
    assert.match(await (await fetch(base + "/done/v1")).text(), /POST \/done\/v1\/approvals\/\{id\}\/decision/);
  } finally {
    await close();
  }
});
