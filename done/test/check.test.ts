import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMandate, mandateId, signMandate, signPresentation, signRevocation, type MandateAction } from "../src/index.ts";
import { AGENT, CK, OTHER, PRINCIPAL, SELLER, SELLER2, T0, body } from "./perm-helpers.ts";

const NOW = T0 + 100;
const slip = (o: any = {}) => signMandate(body(o), { account: PRINCIPAL });
const run = async (m: any, a: MandateAction | undefined, st: any = {}, o: any = {}) => checkMandate(m, a, st, { now: NOW, ...o });
const order = (o: any = {}): MandateAction => ({ type: "open-order", amount: "500000", payee: SELLER, ...o });

test("check: known payee, small order -> allowed with remaining", async () => {
  const r = await run(await slip(), order(), { knownPayees: [SELLER], spent: "1000000", open: 1 });
  assert.equal(r.decision, "allowed");
  assert.equal(r.nextStep, "proceed");
  assert.deepEqual(r.remaining, { perOrder: "1000000", total: "4000000", open: 1 });
  assert.equal(r.v, "agentkoin-done-check/v1");
});

test("check: new payee with new-payee in alwaysAsk -> needs-human", async () => {
  const r = await run(await slip(), order());
  assert.equal(r.decision, "needs-human");
  assert.deepEqual(r.reasons, ["new-payee"]);
  assert.equal(r.nextStep, "ask-user");
});

test("check: invalid signature -> denied invalid", async () => {
  const m: any = await slip();
  m.maxTotal = "6000000";
  const r = await run(m, order());
  assert.equal(r.decision, "denied");
  assert.equal(r.reasons[0], "invalid");
  assert.equal(r.nextStep, "stop");
});

test("check: time window (not-yet-valid, expired at expiresAt exactly)", async () => {
  const m = await slip();
  const early = await run(m, order(), { knownPayees: [SELLER] }, { now: T0 - 1 });
  assert.deepEqual([early.decision, early.reasons], ["needs-human", ["not-yet-valid"]]);
  const late = await run(m, order(), {}, { now: T0 + 86400 });
  assert.deepEqual([late.decision, late.reasons], ["denied", ["expired"]]);
  assert.equal((await run(m, order(), { knownPayees: [SELLER] }, { now: T0 + 86399 })).decision, "allowed");
});

test("check: wrong chain -> denied", async () => {
  assert.deepEqual((await run(await slip(), order(), {}, { chainId: 8453 })).reasons, ["wrong-chain"]);
});

test("check: revoked one / all (all covers slips with notBefore <= revokedAt only)", async () => {
  const m = await slip();
  const id = mandateId(m);
  assert.deepEqual((await run(m, order(), { revocations: [{ scope: "one", principal: PRINCIPAL.address, mandateId: id, revokedAt: NOW }] })).reasons, ["revoked"]);
  assert.deepEqual((await run(m, order(), { revocations: [{ scope: "all", principal: PRINCIPAL.address, mandateId: null, revokedAt: T0 }] })).reasons, ["revoked"]);
  const later = await run(m, order(), { knownPayees: [SELLER], revocations: [{ scope: "all", principal: PRINCIPAL.address, mandateId: null, revokedAt: T0 - 1 }] });
  assert.equal(later.decision, "allowed");
  const otherPrincipal = await run(m, order(), { knownPayees: [SELLER], revocations: [{ scope: "all", principal: OTHER.address, mandateId: null, revokedAt: NOW }] });
  assert.equal(otherPrincipal.decision, "allowed");
  const otherChain = await run(m, order(), { knownPayees: [SELLER], revocations: [{ scope: "one", principal: PRINCIPAL.address, mandateId: id, revokedAt: NOW, chainId: 8453 }] });
  assert.equal(otherChain.decision, "allowed");
});

test("check: limits (per-order, total, open orders, zero/garbage amount) -> needs-human with reason codes, never denied", async () => {
  const m = await slip();
  const K = { knownPayees: [SELLER] };
  const nh = async (a: any, st: any, reason: string) => {
    const r = await run(m, a, st);
    assert.equal(r.decision, "needs-human", reason);
    assert.equal(r.nextStep, "ask-user");
    assert.ok(r.reasons.includes(reason), `${reason} in ${r.reasons}`);
  };
  await nh(order({ amount: "1000001" }), K, "over-per-order");
  await nh(order({ amount: "1000000" }), { ...K, spent: "4500000" }, "over-total");
  await nh(order(), { ...K, open: 2 }, "too-many-open");
  assert.equal((await run(m, order({ type: "pay-order" }), { open: 2, knownPayees: [SELLER] })).decision, "allowed");
  await nh(order({ amount: "0" }), K, "unresolved:amount");
  await nh(order({ amount: "1e6" }), K, "unresolved:amount");
  await nh({ type: "open-order", payee: SELLER }, K, "unresolved:amount");
  await nh(order(), { ...K, spent: "-1" }, "unresolved:state");
  assert.deepEqual((await run(m, order({ amount: "1000001" }), K)).reasons, ["over-per-order"]);
});

test("check: allowedPayees and allowedSkills", async () => {
  const m = await slip({ allowedPayees: [SELLER], allowedSkills: ["report"] });
  assert.equal((await run(m, order({ skill: "report" }))).decision, "allowed");
  assert.deepEqual((await run(m, order({ payee: SELLER2, skill: "report" }))).reasons, ["payee-not-allowed"]);
  assert.equal((await run(m, order({ payee: SELLER2, skill: "report" }))).decision, "needs-human");
  assert.deepEqual((await run(m, order({ payee: undefined, skill: "report" }))).reasons, ["payee-not-allowed"]);
  assert.deepEqual((await run(m, order({ skill: "other" }))).reasons, ["skill-not-allowed"]);
});

test("check: always-ask rules (over half total, publish, anything-not-listed)", async () => {
  const m = await slip({ maxTotal: "1500000" });
  const r = await run(m, order({ amount: "800000" }), { knownPayees: [SELLER] });
  assert.deepEqual(r.reasons, ["payment-over-half-total"]);
  assert.deepEqual((await run(m, { type: "publish" })).reasons, ["publish"]);
  const noPublishAsk = await slip({ alwaysAsk: ["new-payee"] });
  assert.equal((await run(noPublishAsk, { type: "publish" })).decision, "allowed");
  const anl = await slip({ alwaysAsk: ["anything-not-listed"] });
  assert.deepEqual((await run(anl, order())).reasons, ["anything-not-listed:payee", "anything-not-listed:skill"]);
});

test("check: release needs human sign-off when humanSignoff; any-release when not", async () => {
  assert.deepEqual((await run(await slip(), { type: "release" })).reasons, ["human-signoff-required"]);
  const m2 = await slip({ humanSignoff: false, alwaysAsk: ["any-release"] });
  assert.deepEqual((await run(m2, { type: "release" })).reasons, ["any-release"]);
  const m3 = await slip({ humanSignoff: false, alwaysAsk: [] });
  assert.equal((await run(m3, { type: "release" })).decision, "allowed");
});

test("check: checklist binding for submit-for-signoff", async () => {
  const m = await slip();
  assert.equal((await run(m, { type: "submit-for-signoff", checklistHash: CK })).decision, "allowed");
  assert.deepEqual((await run(m, { type: "submit-for-signoff", checklistHash: "0x" + "00".repeat(31) + "01" })).reasons, ["checklist-mismatch"]);
  const permOnly = await slip({ checklistHash: null });
  assert.deepEqual((await run(permOnly, { type: "submit-for-signoff" })).reasons, ["no-checklist"]);
});

test("check: wrong agent -> denied; unknown action type and rail not in slip -> needs-human (no deny by default)", async () => {
  const m = await slip();
  const K = { knownPayees: [SELLER] };
  const a = await run(m, { type: "transfer" } as any);
  assert.deepEqual([a.decision, a.reasons], ["needs-human", ["unresolved:action-type"]]);
  assert.deepEqual((await run(m, undefined)).reasons, ["unresolved:action-type"]);
  const w = await run(m, order({ agent: OTHER.address }));
  assert.deepEqual([w.decision, w.reasons], ["denied", ["wrong-agent"]]);
  const r = await run(m, order({ rail: "stripe" }), K);
  assert.deepEqual([r.decision, r.reasons], ["needs-human", ["rail-not-allowed"]]);
  assert.equal((await run(m, order({ rail: "base-spend-permission" }), K)).decision, "allowed");
});

test("check: presentation binds agent, action, nonce and time", async () => {
  const m = await slip();
  const id = mandateId(m);
  const a = order();
  const p = await signPresentation({ v: "agentkoin-done-presentation/v1", mandateId: id, action: a, nonce: "0x" + "01".repeat(32), issuedAt: NOW }, { account: AGENT });
  const ok = await checkMandate(m, undefined, { knownPayees: [SELLER] }, { now: NOW, presentation: p });
  assert.equal(ok.decision, "allowed");
  assert.deepEqual((await checkMandate(m, undefined, { usedNonces: [p.nonce] }, { now: NOW, presentation: p })).reasons, ["presentation:nonce-reused"]);
  assert.deepEqual((await checkMandate(m, undefined, {}, { now: NOW + 301, presentation: p })).reasons, ["presentation:issued-at-skew"]);
  assert.deepEqual((await checkMandate(m, order({ amount: "900000" }), {}, { now: NOW, presentation: p })).reasons, ["presentation:action-mismatch"]);
  const byOther = await signPresentation({ ...p, agentSig: undefined } as any, { account: OTHER });
  assert.deepEqual((await checkMandate(m, undefined, {}, { now: NOW, presentation: byOther })).reasons, ["presentation:wrong-agent"]);
  const tampered = { ...p, action: { ...p.action, amount: "999999" } };
  assert.ok((await checkMandate(m, undefined, {}, { now: NOW, presentation: tampered })).reasons.includes("presentation:digest-mismatch"));
  const otherSlip = await slip({ nonce: "0x" + "ee".repeat(32) });
  assert.deepEqual((await checkMandate(otherSlip, undefined, {}, { now: NOW, presentation: p })).reasons, ["presentation:mandate-id-mismatch"]);
});

test("check: revocation object signed by the principal feeds state", async () => {
  const m = await slip();
  const rev = await signRevocation({ v: "agentkoin-done-revocation/v1", chainId: 84532, principal: PRINCIPAL.address, scope: "one", mandateId: mandateId(m), revokedAt: NOW, nonce: "0x" + "02".repeat(32) }, { account: PRINCIPAL });
  assert.deepEqual((await run(m, order(), { revocations: [rev] })).reasons, ["revoked"]);
});

test("check: requires opts.now", async () => {
  await assert.rejects(() => checkMandate(undefined as any, order(), {}, {} as any), /opts.now/);
});
