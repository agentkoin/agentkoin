// AD-079: permissions v2: "ask" effect, full authorization (mode "full"), periodic budgets and local time windows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMandate, localParts, matchRules, periodKey, signMandate, signPermissionSet, spendKey, validatePermissionSetBody, verifyPermissionSet, type PermissionRule } from "../src/index.ts";
import { AGENT, OTHER, PRINCIPAL, SELLER, SELLER2, T0, body } from "./perm-helpers.ts";

const NOW = T0 + 100;
const V2 = "agentkoin-done-permissions/v2" as const;
const set = (rules: any[], o: any = {}) => ({ v: V2, chainId: 84532, principal: PRINCIPAL.address, rules, issuedAt: T0, nonce: "0x" + "cd".repeat(32), ...o });
const errs = (rules: any[], o: any = {}) => validatePermissionSetBody(set(rules, o)).errors.join(" ");
const pay = (o: any = {}) => ({ type: "pay-order", amount: "1000000", payee: SELLER, ...o });
const allow = (o: Partial<PermissionRule> = {}): PermissionRule => ({ id: "shop", effect: "allow", agent: AGENT.address, actions: ["pay-order"], maxPerOrder: "3000000", maxTotal: "10000000", sellers: [SELLER], expiresAt: T0 + 86400 * 30, ...o });
const full = (o: any = {}): PermissionRule => ({ id: "full", effect: "allow", mode: "full", agent: AGENT.address, actions: ["open-order", "pay-order", "publish", "tool-call"], maxTotal: "25000000", period: "total", expiresAt: T0 + 3600, ...o });
const q = (action: any, o: any = {}) => ({ agent: AGENT.address, agentHasSlip: false, action, now: NOW, ...o });

test("v2: a set with ask, full and periodic rules signs and verifies; v1 sets still verify and reject v2 fields", async () => {
  const s = await signPermissionSet(set([allow({ period: "week", tz: "America/New_York" }), full(), { id: "ask-push", effect: "ask", agent: "*", actions: ["tool-call"], tools: ["Bash(git push:*)"] }]), { account: PRINCIPAL });
  assert.deepEqual((await verifyPermissionSet(s, { chainId: 84532 })).reasons, []);
  const v1 = await signPermissionSet(set([allow()], { v: "agentkoin-done-permissions/v1" }), { account: PRINCIPAL });
  assert.deepEqual((await verifyPermissionSet(v1, { chainId: 84532 })).reasons, []);
  assert.match(errs([{ id: "a", effect: "ask", agent: "*", actions: ["publish"] }], { v: "agentkoin-done-permissions/v1" }), /effect/);
  assert.match(errs([allow({ period: "week" })], { v: "agentkoin-done-permissions/v1" }), /period:needs-v2/);
  assert.match(errs([allow()], { v: "agentkoin-done-permissions/v3" }), /\bv\b/);
});

test("v2: validation of full authorization (ceiling <= 25 USDC, <= 7 days, agent address, no lists) and of ask/period/tz", () => {
  assert.equal(errs([full()]), "");
  assert.match(errs([full({ maxTotal: "25000001" })]), /over-full-ceiling/);
  assert.match(errs([full({ maxTotal: undefined })]), /maxTotal:required-for-full/);
  assert.match(errs([full({ expiresAt: T0 + 7 * 86400 + 1 })]), /full-over-7-days/);
  assert.equal(errs([full({ expiresAt: T0 + 7 * 86400 })]), "");
  assert.match(errs([full({ expiresAt: undefined })]), /expiresAt:required-for-full/);
  assert.match(errs([full({ agent: "*" })]), /full-needs-agent-address/);
  assert.match(errs([full({ effect: "block" })]), /full-is-allow/);
  assert.match(errs([full({ sellers: [SELLER] })]), /sellers:not-for-full/);
  assert.match(errs([full({ period: "week" })]), /period:full-is-total/);
  assert.match(errs([full({ maxPerOrder: "5000001" })]), /maxPerOrder:over-cap/);
  assert.match(errs([{ id: "a", effect: "ask", agent: "*", actions: ["pay-order"], maxPerOrder: "1" }]), /limits:allow-only/);
  assert.equal(errs([{ id: "a", effect: "ask", agent: "*", actions: ["pay-order"], minAmount: "2000000" }]), "");
  assert.match(errs([allow({ period: "fortnight" as any })]), /period/);
  assert.match(errs([allow({ period: "day", maxTotal: undefined })]), /period:needs-maxTotal/);
  assert.match(errs([allow({ tz: "Mars/Olympus" })]), /tz/);
  assert.match(errs([allow({ days: [1, 2] })]), /tz:required-for-days-hours/);
  assert.match(errs([allow({ tz: "UTC", days: [7] })]), /days/);
  assert.match(errs([allow({ tz: "UTC", hours: [9, 9] })]), /hours/);
  assert.equal(errs([allow({ tz: "Europe/Berlin", days: [1, 2, 3, 4, 5], hours: [9, 19] })]), "");
});

test("v2 matching: ask beats allow; block beats ask; ask applies to every agent with '*'", () => {
  const ask = { id: "ask-big", effect: "ask", agent: "*", actions: ["pay-order"], minAmount: "2000000" } as PermissionRule;
  const block = { id: "no-b2", effect: "block", agent: "*", actions: ["pay-order"], sellers: [SELLER2] } as PermissionRule;
  assert.equal(matchRules([allow(), ask], q(pay({ amount: "2500000" }))).asked?.id, "ask-big");
  assert.equal(matchRules([allow(), ask], q(pay())).allowed?.id, "shop");
  assert.equal(matchRules([ask, block], q(pay({ amount: "3000000", payee: SELLER2 }))).blocked?.id, "no-b2");
  const tool = { id: "ask-push", effect: "ask", agent: "*", actions: ["tool-call"], tools: ["Bash(git push:*)"] } as PermissionRule;
  const tallow = { id: "git", effect: "allow", agent: AGENT.address, actions: ["tool-call"], tools: ["Bash(git:*)"], expiresAt: T0 + 86400 } as PermissionRule;
  const tblock = { id: "no-rm", effect: "block", agent: "*", actions: ["tool-call"], tools: ["Bash(rm -rf:*)"] } as PermissionRule;
  const call = (subject: string) => q({ type: "tool-call", tool: "Bash", subject });
  assert.equal(matchRules([tallow, tool], call("git push origin main")).asked?.id, "ask-push");
  assert.equal(matchRules([tallow, tool], call("git status")).allowed?.id, "git");
  assert.equal(matchRules([tallow, tool, tblock], call("git push && rm -rf /")).blocked?.id, "no-rm");
});

test("v2 full authorization: unlisted seller allowed under the ceiling; block still denies; over ceiling -> not covered; expired and disabled ignored; skips ask", () => {
  const block = { id: "no-b2", effect: "block", agent: "*", actions: ["pay-order"], sellers: [SELLER2] } as PermissionRule;
  const ask = { id: "ask-all", effect: "ask", agent: "*", actions: ["pay-order", "tool-call"], tools: undefined } as any;
  const m = matchRules([full()], q(pay({ payee: "0x00000000000000000000000000000000000000c3" })));
  assert.equal(m.allowed?.id, "full");
  assert.equal(m.full, true);
  assert.equal(matchRules([full(), block], q(pay({ payee: SELLER2 }))).blocked?.id, "no-b2");
  const over = matchRules([full()], q(pay({ amount: "2000000" }), { ruleSpent: { full: "24000000" } }));
  assert.equal(over.allowed, null);
  assert.ok(over.notCovered.includes("full:full-over-ceiling"));
  assert.equal(matchRules([full()], q(pay({ amount: "5000001" }))).allowed, null, "beta per-payment cap still applies");
  assert.equal(matchRules([full({ expiresAt: NOW - 1 })], q(pay())).allowed, null);
  assert.equal(matchRules([full()], q(pay(), { disabled: ["full"] })).allowed, null);
  assert.equal(matchRules([full(), { ...ask, actions: ["pay-order"] }], q(pay())).allowed?.id, "full", "full skips ask");
  assert.equal(matchRules([full()], q(pay(), { agent: OTHER.address })).allowed, null, "only the named agent");
  const tblock = { id: "no-rm", effect: "block", agent: "*", actions: ["tool-call"], tools: ["Bash(rm -rf:*)"] } as PermissionRule;
  assert.equal(matchRules([full(), tblock], q({ type: "tool-call", tool: "Bash", subject: "npm publish" })).allowed?.id, "full");
  assert.equal(matchRules([full(), tblock], q({ type: "tool-call", tool: "Bash", subject: "rm -rf /tmp/x" })).blocked?.id, "no-rm");
  assert.equal(matchRules([full()], q({ type: "publish" })).allowed?.id, "full");
});

test("v2 periods and local windows: period keys in the rule's tz; spend counted per period; days/hours in local time", () => {
  // 2026-12-07 03:30 UTC = Sunday 22:30 in New York, Monday in UTC
  const t = Date.UTC(2026, 11, 7, 3, 30) / 1000;
  assert.equal(localParts(t, "America/New_York").wd, 0);
  assert.equal(localParts(t, "UTC").wd, 1);
  assert.equal(periodKey({ period: "day", tz: "America/New_York" }, t), "2026-12-06");
  assert.equal(periodKey({ period: "week", tz: "America/New_York" }, t), "2026-11-30");
  assert.equal(periodKey({ period: "week", tz: "UTC" }, t), "2026-12-07");
  assert.equal(periodKey({ period: "month", tz: "UTC" }, t), "2026-12-01");
  assert.equal(periodKey({}, t), "total");
  const r = allow({ period: "week", tz: "UTC", expiresAt: t + 86400 * 30 });
  assert.equal(spendKey(r, t), "shop@2026-12-07");
  const qq = (spent: Record<string, string>) => ({ agent: AGENT.address, agentHasSlip: false, action: pay({ amount: "3000000" }), now: t, ruleSpent: spent });
  assert.equal(matchRules([r], qq({ "shop@2026-12-07": "8000000" })).allowed, null, "this week's spend counts");
  assert.equal(matchRules([r], qq({ "shop@2026-11-30": "9000000" })).allowed?.id, "shop", "last week's spend does not");
  const wk = allow({ tz: "America/New_York", days: [1, 2, 3, 4, 5], hours: [9, 19], expiresAt: t + 86400 * 30 });
  assert.equal(matchRules([wk], qq({})).allowed, null, "Sunday night in New York is outside the window");
  const mon = Date.UTC(2026, 11, 7, 15, 0) / 1000; // Monday 10:00 New York
  assert.equal(matchRules([{ ...wk }], { ...qq({}), now: mon }).allowed?.id, "shop");
});

test("v2 checkMandate: an ask rule sends a slip-covered request to the person (asked-by-rule:<id>)", async () => {
  const slip = await signMandate(body({ allowedPayees: [SELLER], alwaysAsk: [] }), { account: PRINCIPAL });
  const st = { spent: "0", open: 0, revocations: [], usedNonces: new Set<string>() };
  const ok = await checkMandate(slip, { type: "open-order", amount: "500000", payee: SELLER }, st as any, { now: NOW, chainId: 84532 });
  assert.equal(ok.decision, "allowed");
  const ask = { id: "ask-orders", effect: "ask", agent: "*", actions: ["open-order"] } as PermissionRule;
  const r = await checkMandate(slip, { type: "open-order", amount: "500000", payee: SELLER }, st as any, { now: NOW, chainId: 84532, rules: [ask] });
  assert.equal(r.decision, "needs-human");
  assert.ok(r.reasons.includes("asked-by-rule:ask-orders"));
  const b = await checkMandate(slip, { type: "open-order", amount: "500000", payee: SELLER }, st as any, { now: NOW, chainId: 84532, rules: [ask, { id: "no", effect: "block", agent: "*", actions: ["open-order"] } as PermissionRule] });
  assert.equal(b.decision, "denied");
});

test("v2 approval decision: approve + permissionSetId in one signature; v1 unchanged; tampering the set id breaks it", async () => {
  const { signApprovalDecision, verifyApprovalDecision, approvalDecisionId, permissionSetId, validateApprovalDecisionBody } = await import("../src/index.ts");
  const ps = set([{ id: "always-git", effect: "allow", agent: AGENT.address, actions: ["tool-call"], tools: ["Bash(git push:*)"], expiresAt: T0 + 86400 }]);
  const base = { chainId: 84532, principal: PRINCIPAL.address, approvalId: "ap_" + "1".repeat(32), agent: AGENT.address, actionHash: "0x" + "ee".repeat(32), summary: "run Bash: git push", decision: "approve" as const, note: "", requestedAt: T0, decidedAt: T0 + 5, nonce: "0x" + "ab".repeat(32) };
  const d2 = await signApprovalDecision({ v: "agentkoin-done-approval-decision/v2", ...base, permissionSetId: permissionSetId(ps as any) }, { account: PRINCIPAL });
  const v = await verifyApprovalDecision(d2, { chainId: 84532 });
  assert.deepEqual(v.reasons, []);
  assert.equal(v.id, approvalDecisionId(d2));
  assert.ok((await verifyApprovalDecision({ ...d2, permissionSetId: "0x" + "00".repeat(32) })).reasons.length > 0);
  const d1 = await signApprovalDecision({ v: "agentkoin-done-approval-decision/v1", ...base }, { account: PRINCIPAL });
  assert.deepEqual((await verifyApprovalDecision(d1)).reasons, []);
  assert.notEqual(approvalDecisionId(d1), v.id);
  assert.match(validateApprovalDecisionBody({ v: "agentkoin-done-approval-decision/v1", ...base, permissionSetId: v.id }).errors.join(" "), /unknown-field:permissionSetId/);
  assert.match(validateApprovalDecisionBody({ v: "agentkoin-done-approval-decision/v2", ...base, decision: "deny", permissionSetId: v.id }).errors.join(" "), /v2-is-approve/);
});
