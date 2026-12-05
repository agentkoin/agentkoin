import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkMandate, matchRules, permissionSetId, signMandate, signPermissionSet, validatePermissionSetBody, verifyPermissionSet, typedDigest, mandateId,
  type PermissionRule,
} from "../src/index.ts";
import { AGENT, OTHER, PRINCIPAL, SELLER, SELLER2, T0, body } from "./perm-helpers.ts";

const NOW = T0 + 100;
const slip = (o: any = {}) => signMandate(body(o), { account: PRINCIPAL });
const order = (o: any = {}) => ({ type: "open-order", amount: "500000", payee: SELLER, ...o });
const allow = (o: Partial<PermissionRule> = {}): PermissionRule => ({ id: "groceries", effect: "allow", agent: AGENT.address, maxPerOrder: "3000000", maxTotal: "10000000", sellers: [SELLER], expiresAt: T0 + 86400 * 30, ...o });
const set = (rules: PermissionRule[], o: any = {}) => ({ v: "agentkoin-done-permissions/v1" as const, chainId: 84532, principal: PRINCIPAL.address, rules, issuedAt: T0, nonce: "0x" + "ab".repeat(32), ...o });

test("permissions: a set of rules is signed once (EIP-712 DonePermissionSet) and verifies; tampering a rule breaks it", async () => {
  const s = await signPermissionSet(set([allow(), { id: "no-casino", effect: "block", agent: "*", categories: ["gambling"] }]), { account: PRINCIPAL });
  const v = await verifyPermissionSet(s, { chainId: 84532 });
  assert.deepEqual(v.reasons, []);
  assert.equal(v.setId, permissionSetId(s));
  assert.equal(s.signature.digest, v.setId);
  const t = { ...s, rules: [{ ...s.rules[0], maxPerOrder: "5000000" }, s.rules[1]] };
  assert.ok((await verifyPermissionSet(t)).reasons.includes("digest-mismatch"));
  assert.ok((await verifyPermissionSet(s, { chainId: 8453 })).reasons.includes("wrong-chain"));
  await assert.rejects(signPermissionSet(set([allow()]), { account: OTHER }), /not the principal/);
  // adding the type did not change the other typed structs (mandate vector is pinned in mandate.test.ts)
  assert.equal(mandateId(body()), "0x6f65954e5bd0069df5702cd02b814d5011c1740128b1ed180530b8318517313e");
  void typedDigest;
});

test("permissions: rule validation (caps, ids, windows, allow needs limits + expiry, block-only fields)", () => {
  const e = (rules: any[]) => validatePermissionSetBody(set(rules)).errors.join(" ");
  assert.equal(validatePermissionSetBody(set([allow()])).valid, true);
  assert.match(e([allow({ maxPerOrder: "5000001" })]), /maxPerOrder:over-cap/);
  assert.match(e([allow({ maxPerOrder: undefined })]), /maxPerOrder:required/);
  assert.match(e([allow({ expiresAt: undefined })]), /expiresAt:required-for-allow/);
  assert.match(e([allow({ id: "Bad Id" })]), /id/);
  assert.match(e([allow(), allow()]), /duplicate-id/);
  assert.match(e([allow({ minAmount: "1" })]), /minAmount:block-only/);
  assert.match(e([{ id: "b", effect: "block", agent: "*", maxPerOrder: "1" }]), /limits:allow-only/);
  assert.match(e([allow({ hoursUtc: [9, 9] as any })]), /hoursUtc/);
  assert.match(e([{ ...allow(), extra: 1 }]), /unknown-field:extra/);
  assert.match(e(Array.from({ length: 101 }, (_, i) => allow({ id: `r${i}` }))), /rules/);
});

test("check + rules: allowed when a loaded rule covers what the slip does not; needs-human when nothing covers it; block rule denies", async () => {
  const m = await slip();
  const run = (a: any, o: any = {}, st: any = {}) => checkMandate(m, a, st, { now: NOW, ...o });
  // slip alone: over its 1 USDC per-order limit -> needs-human
  const big = order({ amount: "2500000" });
  const r0 = await run(big);
  assert.equal(r0.decision, "needs-human");
  assert.ok(r0.reasons.includes("over-per-order"));
  // a loaded rule covers it -> allowed, with the rule id, no human step
  const r1 = await run(big, { rules: [allow()] });
  assert.deepEqual([r1.decision, r1.coveredBy, r1.ruleId, r1.nextStep], ["allowed", "rule", "groceries", "proceed"]);
  // the slip itself covers small known-payee orders
  const r2 = await run(order(), {}, { knownPayees: [SELLER] });
  assert.deepEqual([r2.decision, r2.coveredBy, r2.ruleId], ["allowed", "slip", null]);
  // rule does not cover: other seller, over the rule limit, over the rule budget, switched off, outside its window
  const nc = async (a: any, o: any, why: string) => {
    const r = await run(a, { rules: [allow()], ...o });
    assert.equal(r.decision, "needs-human", why);
    assert.ok(r.reasons.some((x) => x.includes(why)), `${why} in ${r.reasons}`);
  };
  await nc(order({ amount: "2500000", payee: SELLER2 }), {}, "seller-not-listed");
  await nc(order({ amount: "3500000" }), {}, "over-per-order");
  await nc(big, { ruleSpent: { groceries: "9000000" } }, "over-total");
  await nc(big, { disabledRules: ["groceries"] }, "over-per-order");
  await nc(big, { rules: [allow({ notBefore: NOW + 10 })] }, "over-per-order");
  await nc(big, { rules: [allow({ hoursUtc: [(new Date(NOW * 1000).getUTCHours() + 1) % 24, (new Date(NOW * 1000).getUTCHours() + 2) % 24] })] }, "over-per-order");
  // categories
  const cat = allow({ id: "reports", sellers: undefined, categories: ["report"] });
  assert.equal((await run(order({ amount: "2500000", skill: "report" }), { rules: [cat] })).decision, "allowed");
  await nc(order({ amount: "2500000", skill: "video" }), { rules: [cat] }, "category-not-listed");
  // explicit block rule -> denied (and it wins over an allow rule)
  const block: PermissionRule = { id: "no-seller2", effect: "block", agent: "*", sellers: [SELLER2] };
  const b = await run(order({ payee: SELLER2 }), { rules: [allow({ sellers: undefined }), block] }, { knownPayees: [SELLER2] });
  assert.deepEqual([b.decision, b.reasons, b.ruleId], ["denied", ["blocked-by-rule:no-seller2"], "no-seller2"]);
  const overCap: PermissionRule = { id: "over-2", effect: "block", agent: AGENT.address, minAmount: "2000000" };
  assert.equal((await run(order({ amount: "2000000" }), { rules: [allow(), overCap] })).decision, "denied");
  assert.equal((await run(order({ amount: "1999999" }), { rules: [allow(), overCap] })).decision, "allowed");
  // rules never cover a human sign-off, a slip that has not started, or a wrong checklist
  const so = await slip({ humanSignoff: true });
  const rel = await checkMandate(so, { type: "release" } as any, {}, { now: NOW, rules: [allow({ actions: ["open-order", "pay-order", "publish"] })] });
  assert.equal(rel.decision, "needs-human");
  const early = await checkMandate(m, big, {}, { now: T0 - 5, rules: [allow()] });
  assert.equal(early.decision, "needs-human");
  assert.ok(early.reasons.includes("not-yet-valid"));
  // still denied: expired, revoked, bad signature, wrong chain, wrong agent - rules do not change those
  assert.equal((await checkMandate(m, big, {}, { now: T0 + 86400, rules: [allow()] })).decision, "denied");
  assert.equal((await checkMandate(m, big, {}, { now: NOW, chainId: 8453, rules: [allow()] })).decision, "denied");
  assert.equal((await checkMandate({ ...m, maxTotal: "6000000" }, big, {}, { now: NOW, rules: [allow()] })).decision, "denied");
  assert.equal((await checkMandate(m, { ...big, agent: OTHER.address }, {}, { now: NOW, rules: [allow()] })).decision, "denied");
});

test("rules: '*' rules apply only to agents holding a slip from the principal; named-agent rules apply without one", () => {
  const q = (o: any) => matchRules([allow({ agent: "*" })], { agent: OTHER.address, agentHasSlip: false, action: order({ amount: "1000000" }), now: NOW, ...o });
  assert.equal(q({}).allowed, null);
  assert.equal(q({ agentHasSlip: true }).allowed?.id, "groceries");
  const named = matchRules([allow({ agent: OTHER.address })], { agent: OTHER.address, agentHasSlip: false, action: order({ amount: "1000000" }), now: NOW });
  assert.equal(named.allowed?.id, "groceries");
  assert.equal(matchRules([allow()], { agent: AGENT.address, agentHasSlip: true, action: { type: "publish" }, now: NOW }).allowed, null, "publish needs publish in actions");
  assert.equal(matchRules([allow({ actions: ["publish"], maxPerOrder: undefined, sellers: undefined })], { agent: AGENT.address, agentHasSlip: true, action: { type: "publish" }, now: NOW }).allowed?.id, "groceries");
});
