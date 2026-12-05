import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRevocationList, isRevoked, mandateId, proofId, runChecklist, signMandate, signProof, signRevocation, signSignoff,
  verifyRevocation, verifyRevocationList, verifySignoff, signoffId, type SignoffBody,
} from "../src/index.ts";
import { fixtureRoot, goodChecklist } from "./helpers.ts";
import { checklistHash } from "../src/checker.ts";
import { AGENT, ISSUER, OTHER, PRINCIPAL, T0, body } from "./perm-helpers.ts";

async function setup(decision: SignoffBody["decision"] = "approve", payoutBps: number | null = null, over: Partial<SignoffBody> = {}) {
  const root = fixtureRoot();
  const ck = goodChecklist(root);
  const h = checklistHash(ck);
  const m = await signMandate(body({ checklistHash: h }), { account: PRINCIPAL });
  const run = await runChecklist(ck, { root });
  const { proof } = await signProof(run, { account: AGENT }, { checklist: ck, checkedAt: "2026-12-05T15:00:00.000Z" });
  const sb: SignoffBody = {
    v: "agentkoin-done-signoff/v1", chainId: 84532, principal: PRINCIPAL.address, mandateId: mandateId(m), checklistHash: h, proofId: proofId(proof),
    orderId: "ord_1", jobId: null, escrow: null, decision, payoutBps, note: "", requestedAt: T0 + 1000, decidedAt: T0 + 2000, nonce: "0x" + "05".repeat(32), ...over,
  };
  return { m, proof, sb };
}

test("signoff: approve signed by principal verifies against mandate and proof", async () => {
  const { m, proof, sb } = await setup();
  const s = await signSignoff(sb, { account: PRINCIPAL });
  const r = await verifySignoff(s, { mandate: m, proof });
  assert.deepEqual(r.reasons, []);
  assert.equal(r.payoutBps, 10000);
  assert.equal(r.signoffId, signoffId(s));
});

test("signoff: partial needs payoutBps 1..9999; approve/reject fixed", async () => {
  const { sb } = await setup();
  await assert.rejects(() => signSignoff({ ...sb, decision: "partial", payoutBps: null }, { account: PRINCIPAL }), /partial/);
  await assert.rejects(() => signSignoff({ ...sb, decision: "partial", payoutBps: 10000 }, { account: PRINCIPAL }), /partial/);
  await assert.rejects(() => signSignoff({ ...sb, decision: "approve", payoutBps: 5000 }, { account: PRINCIPAL }), /approve/);
  const p = await signSignoff({ ...sb, decision: "partial", payoutBps: 2500 }, { account: PRINCIPAL });
  assert.equal((await verifySignoff(p)).payoutBps, 2500);
});

test("signoff: wrong signer, other mandate, checklist mismatch, late decision, proof mismatch", async () => {
  const { m, proof, sb } = await setup();
  await assert.rejects(() => signSignoff(sb, { account: OTHER }), /not the principal/);
  const s = await signSignoff(sb, { account: PRINCIPAL });
  const m2 = await signMandate(body({ checklistHash: sb.checklistHash, nonce: "0x" + "99".repeat(32) }), { account: PRINCIPAL });
  assert.ok((await verifySignoff(s, { mandate: m2 })).reasons.includes("mandate-id-mismatch"));
  const late = await signSignoff({ ...sb, decidedAt: sb.requestedAt + 86401 }, { account: PRINCIPAL });
  assert.ok((await verifySignoff(late, { mandate: m })).reasons.includes("decided-after-window"));
  const wrongCk = await signSignoff({ ...sb, checklistHash: "0x" + "77".repeat(32) }, { account: PRINCIPAL });
  const r = await verifySignoff(wrongCk, { mandate: m, proof });
  assert.ok(r.reasons.includes("checklist-mismatch") && r.reasons.includes("proof-checklist-mismatch"));
  const wrongProof = await signSignoff({ ...sb, proofId: "0x" + "66".repeat(32) }, { account: PRINCIPAL });
  assert.ok((await verifySignoff(wrongProof, { proof })).reasons.includes("proof-id-mismatch"));
});

test("signoff: tampered decision or wrong chain fails", async () => {
  const { sb } = await setup();
  const s = await signSignoff(sb, { account: PRINCIPAL });
  assert.equal((await verifySignoff({ ...s, decision: "reject" })).valid, false);
  assert.equal((await verifySignoff({ ...s, chainId: 8453 })).valid, false);
  assert.equal((await verifySignoff({ ...s, note: "changed" })).valid, false);
});

test("signoff: approve of a not-done proof is flagged; reject is fine", async () => {
  const root = fixtureRoot();
  const ck = goodChecklist(root);
  ck.checks[0].path = "missing.md";
  const h = checklistHash(ck);
  const run = await runChecklist(ck, { root });
  const { proof } = await signProof(run, { account: AGENT }, { checklist: ck });
  assert.equal(proof.outcome, "not-done");
  const base = { v: "agentkoin-done-signoff/v1", chainId: 84532, principal: PRINCIPAL.address, mandateId: "0x" + "01".repeat(32), checklistHash: h, proofId: proofId(proof), orderId: null, jobId: null, escrow: null, payoutBps: null, note: "", requestedAt: T0, decidedAt: T0, nonce: "0x" + "05".repeat(32) } as any;
  const a = await signSignoff({ ...base, decision: "approve" }, { account: PRINCIPAL });
  assert.ok((await verifySignoff(a, { proof })).reasons.includes("approve-needs-done-proof"));
  const rj = await signSignoff({ ...base, decision: "reject" }, { account: PRINCIPAL });
  assert.equal((await verifySignoff(rj, { proof })).valid, true);
});

test("revocation: sign, verify, tamper; scope rules", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const rb = { v: "agentkoin-done-revocation/v1" as const, chainId: 84532, principal: PRINCIPAL.address, scope: "one" as const, mandateId: mandateId(m), revokedAt: T0 + 5, nonce: "0x" + "03".repeat(32) };
  const r = await signRevocation(rb, { account: PRINCIPAL });
  assert.equal((await verifyRevocation(r)).valid, true);
  assert.equal((await verifyRevocation({ ...r, revokedAt: T0 + 6 })).valid, false);
  await assert.rejects(() => signRevocation({ ...rb, scope: "one", mandateId: null }, { account: PRINCIPAL }), /required-for-scope-one/);
  await assert.rejects(() => signRevocation({ ...rb, scope: "all" }, { account: PRINCIPAL }), /must-be-null/);
  await assert.rejects(() => signRevocation(rb, { account: OTHER }), /not the principal/);
  assert.equal(isRevoked(m, [r]).revoked, true);
});

test("revocation list: issuer-signed, verifies, refuses unsigned input, detects stale/tamper/wrong issuer (test key only)", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const r = await signRevocation({ v: "agentkoin-done-revocation/v1", chainId: 84532, principal: PRINCIPAL.address, scope: "all", mandateId: null, revokedAt: T0 + 5, nonce: "0x" + "04".repeat(32) }, { account: PRINCIPAL });
  const list = await buildRevocationList([r], { account: ISSUER }, { chainId: 84532, issuedAt: T0 + 10 });
  assert.deepEqual((await verifyRevocationList(list, { expectedIssuer: ISSUER.address, chainId: 84532, now: T0 + 60 })).reasons, []);
  assert.ok((await verifyRevocationList(list, { expectedIssuer: ISSUER.address, now: T0 + 71 })).reasons.includes("stale"));
  assert.ok((await verifyRevocationList(list, { expectedIssuer: OTHER.address })).reasons.includes("issuer-mismatch"));
  assert.ok((await verifyRevocationList({ ...list, items: [] }, { expectedIssuer: ISSUER.address })).reasons.includes("digest-mismatch"));
  assert.equal(isRevoked(m, list.items).revoked, true);
  await assert.rejects(() => buildRevocationList([{ ...r, revokedAt: 1 }], { account: ISSUER }, { chainId: 84532, issuedAt: T0 }), /does not verify/);
  await assert.rejects(() => buildRevocationList([r], { account: ISSUER }, { chainId: 8453, issuedAt: T0 }), /another chain/);
});
