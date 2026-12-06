// AD-068 M2a: AgentKoin Done server module (agent/done/): tables, mailbox, check_mandate, sign-off cards and decisions,
// revocations + the signed revocation list, the ERC-1271/6492 verifier wiring, the 5 MCP tools, and the service flag
// (OFF by default: no route, no tool, no table). Throwaway test keys only. Needs Node >= 22.18 (done/src is TypeScript).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { DoneService, DoneStore, DoneError, loadCore, makeTypedDataVerifier, loadIssuer, doneTools, DONE_TOOL_NAMES, doneConfig, DONE_FLAG } from "../done/index.mjs";
import { completeAnnotations } from "../router/tools.mjs";
import { createApp } from "../service/app.mjs";
import { CHAIN_ID } from "../lib/config.mjs";

const core = await loadCore();
const PRINCIPAL = privateKeyToAccount(("0x" + "11".repeat(32)));
const AGENT = privateKeyToAccount(("0x" + "22".repeat(32)));
const OTHER = privateKeyToAccount(("0x" + "33".repeat(32)));
const ISSUER_KEY = "0x" + "44".repeat(32);
const ISSUER = privateKeyToAccount(ISSUER_KEY);
const T0 = 1_780_000_000;
const CHAIN = 84532;
const sha = (s) => "0x" + createHash("sha256").update(s).digest("hex");

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "done-m2a-"));
  mkdirSync(path.join(root, "out"));
  writeFileSync(path.join(root, "README.md"), "# Report\n\nStatus: complete\n");
  writeFileSync(path.join(root, "out/result.json"), JSON.stringify({ rows: 42 }));
  const checklist = { v: "agentkoin-done-checklist/v1", id: "report", checks: [
    { id: "readme", mode: "deterministic", kind: "file-exists", path: "README.md", minBytes: 1, pass: "README.md exists" },
    { id: "status", mode: "deterministic", kind: "regex", path: "README.md", pattern: "^Status: complete$", flags: "m" },
    { id: "hash", mode: "deterministic", kind: "sha256", path: "out/result.json", expected: sha(JSON.stringify({ rows: 42 })) },
  ] };
  return { root, checklist };
}
function body(over = {}) {
  return { v: "agentkoin-done-mandate/v1", chainId: CHAIN, principal: PRINCIPAL.address, passkeyId: null, agent: AGENT.address, agentErc8004Id: null, intent: "Write a 2-page market report",
    checklistHash: "0x" + "cd".repeat(32), asset: "USDC", maxPerOrder: "1000000", maxTotal: "5000000", maxOpenOrders: 2, allowedPayees: [], allowedSkills: [], alwaysAsk: ["new-payee", "payment-over-half-total", "publish"],
    rails: ["agentkoin"], humanSignoff: true, signoffWindowSeconds: 86400, onNoResponse: "reject", notBefore: T0, expiresAt: T0 + 86400, nonce: "0x" + "ab".repeat(32), ...over };
}
function mk({ now = T0 + 10, verifier, issuer = { address: ISSUER.address, account: ISSUER } } = {}) {
  const db = new Database(":memory:");
  const clock = { t: now };
  const svc = new DoneService({ db, chainId: CHAIN, publicUrl: "https://agentcoinhq.com", now: () => clock.t, verifier, issuer: () => issuer });
  return { db, svc, clock };
}
async function slipWithProof(over = {}) {
  const { root, checklist } = fixture();
  const h = core.checklistHash(checklist);
  const slip = await core.signMandate(body({ checklistHash: h, ...over }), { account: PRINCIPAL });
  const run = core.runChecklist(checklist, { root });
  const { proof } = await core.signProof(run, { account: AGENT }, { checklist, checkedAt: "2026-12-05T15:00:00.000Z" });
  return { slip, proof, checklist, root, h };
}
let nonceN = 0;
const pres = (slip, now, action = { type: "submit-for-signoff" }, who = AGENT) =>
  core.signPresentation({ v: "agentkoin-done-presentation/v1", mandateId: core.mandateId(slip), action, nonce: "0x" + (++nonceN).toString(16).padStart(64, "0"), issuedAt: now }, { account: who });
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
const signoffFor = (card, decision, decidedAt, over = {}) => core.signSignoff({ v: "agentkoin-done-signoff/v1", chainId: CHAIN, principal: PRINCIPAL.address, mandateId: card.mandateId, checklistHash: card.checklistHash, proofId: card.proofId, orderId: card.orderId, jobId: null, escrow: null, decision, payoutBps: decision === "partial" ? 5000 : null, note: "", requestedAt: card.requestedAt, decidedAt, nonce: "0x" + "05".repeat(32), ...over }, { account: over.__signer ?? PRINCIPAL });
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'done_%' ORDER BY name").all().map((r) => r.name);

// ---------------- flag ----------------
test("M2a flag: AGENTCOIN_DONE_ENABLED must be exactly 1; default off", () => {
  assert.equal(DONE_FLAG, "AGENTCOIN_DONE_ENABLED");
  assert.equal(doneConfig({}).enabled, false);
  assert.equal(doneConfig({ AGENTCOIN_DONE_ENABLED: "true" }).enabled, false);
  assert.equal(doneConfig({ AGENTCOIN_DONE_ENABLED: "1" }).enabled, true);
  assert.equal(doneConfig({ AGENTCOIN_DONE_ISSUER_KEY_FILE: "/run/secrets/done-issuer.key" }).issuerKeyFile, "/run/secrets/done-issuer.key");
});

test("M2a store: done_* tables only (five from M2a, the rest from M2b and AD-079), additive (IF NOT EXISTS, re-open safe)", () => {
  const db = new Database(":memory:");
  new DoneStore(db);
  new DoneStore(db);
  assert.deepEqual(tables(db), ["done_agents", "done_approvals", "done_callbacks", "done_challenges", "done_contacts", "done_drafts", "done_mailbox", "done_nonces", "done_notify_log", "done_notify_prefs", "done_passkeys", "done_permissions", "done_push_subs", "done_revocations", "done_rule_disabled", "done_rule_spend", "done_signoffs", "done_slips", "done_spend"]);
});

// ---------------- draft ----------------
test("M2a draft_permission: fragment review link carries the draft; nothing is stored; typedData when the wallet is known", async () => {
  const { svc, db } = mk();
  const r = await svc.draft({ task: "Buy a 2-page market report", agent: { address: AGENT.address }, context: { wallet: PRINCIPAL.address } });
  assert.equal(r.nextStep, "user-review");
  assert.equal(r.storedOnServer, false);
  assert.match(r.draftNonce, /^0x[0-9a-f]{64}$/);
  const u = new URL(r.reviewUrl);
  assert.equal(u.pathname, "/done/review");
  assert.equal(u.search, "", "draft never in the query string (fragment only)");
  const frag = new URLSearchParams(u.hash.slice(1));
  assert.equal(frag.get("n"), r.draftNonce);
  const decoded = JSON.parse(inflateRawSync(Buffer.from(frag.get("d").replace(/-/g, "+").replace(/_/g, "/"), "base64")).toString("utf8"));
  assert.equal(decoded.draftHash, r.draftHash);
  for (const t of tables(db)) assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, `${t} empty after a draft`);
  // the typed data a wallet would sign gives the same mandateId as done/src
  assert.ok(r.typedData);
  const sig = await PRINCIPAL.signTypedData({ domain: r.typedData.domain, types: r.typedData.types, primaryType: "DoneMandate", message: core.mandateMessage(r.typedData.mandate) });
  const m = { ...r.typedData.mandate, signature: { scheme: "eip712", signer: PRINCIPAL.address, digest: r.typedData.mandateId, value: sig } };
  assert.equal((await core.verifyMandate(m)).valid, true);
  // no wallet -> no typedData
  assert.equal((await svc.draft({ task: "Buy a report", agent: { address: AGENT.address } })).typedData, null);
});

test("M2a draft_permission: input checks", async () => {
  const { svc } = mk();
  await rejects(svc.draft({ task: "x", agent: { address: AGENT.address } }), "BAD_INPUT");
  await rejects(svc.draft({ task: "Buy a report", agent: { address: "0x12" } }), "BAD_INPUT");
  await rejects(svc.draft({ task: "Buy a report".repeat(300), agent: { address: AGENT.address } }), "BAD_INPUT");
});

// ---------------- mailbox ----------------
test("M2a mailbox: one write, one read, then gone; second write refused; TTL 1 h", async () => {
  const { svc, db, clock } = mk();
  const slip = await core.signMandate(body(), { account: PRINCIPAL });
  const n = "0x" + "aa".repeat(32);
  assert.equal(svc.mailboxTake(n), null, "empty before");
  const put = await svc.mailboxPut(n, { mandate: slip });
  assert.equal(put.state, "signed");
  assert.equal(put.mandateId, core.mandateId(slip));
  await rejects(svc.mailboxPut(n, { mandate: slip }), "MAILBOX_USED");
  const got = svc.mailboxTake(n);
  assert.equal(got.mandateId, core.mandateId(slip));
  assert.equal(svc.mailboxTake(n), null, "read once");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM done_mailbox").get().n, 0, "no slip body kept after delivery");
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM done_signoffs").all()).includes("market report"), false);
  // TTL
  const n2 = "0x" + "bb".repeat(32);
  await svc.mailboxPut(n2, { mandate: slip });
  clock.t += 3601;
  assert.equal(svc.mailboxTake(n2), null, "expired after 1 h");
});

test("M2a mailbox: refuses a bad signature, another chain, a bad id, oversized slips; accepts a decline", async () => {
  const { svc } = mk();
  const slip = await core.signMandate(body(), { account: PRINCIPAL });
  const forged = { ...slip, maxTotal: "5000001" };
  await rejects(svc.mailboxPut("0x" + "01".repeat(32), { mandate: forged }), "SLIP_INVALID");
  const other = await core.signMandate(body({ chainId: 8453 }), { account: PRINCIPAL });
  const e = await rejects(svc.mailboxPut("0x" + "02".repeat(32), { mandate: other }), "SLIP_INVALID");
  assert.ok(e.extra.reasons.includes("wrong-chain"));
  await rejects(svc.mailboxPut("abc", { mandate: slip }), "BAD_NONCE");
  await rejects(svc.mailboxPut("0x" + "03".repeat(32), { mandate: { ...slip, pad: "x".repeat(17_000) } }), "SLIP_TOO_LARGE");
  await rejects(svc.mailboxPut("0x" + "04".repeat(32), "nope"), "BAD_INPUT");
  assert.equal((await svc.mailboxPut("0x" + "05".repeat(32), { declined: true })).state, "declined");
  assert.equal((await svc.status({ draftNonce: "0x" + "05".repeat(32) })).state, "declined");
});

test("M2a get_permission_status: waiting -> signed (once, matchesDraft) and slip states active/revoked/expired", async () => {
  const { svc, clock } = mk();
  const d = await svc.draft({ task: "Buy a 2-page market report", agent: { address: AGENT.address }, context: { wallet: PRINCIPAL.address } });
  assert.equal((await svc.status({ draftNonce: d.draftNonce })).state, "waiting");
  const td = d.typedData;
  const value = await PRINCIPAL.signTypedData({ domain: td.domain, types: td.types, primaryType: "DoneMandate", message: core.mandateMessage(td.mandate) });
  const slip = { ...td.mandate, signature: { scheme: "eip712", signer: PRINCIPAL.address, digest: td.mandateId, value } };
  await svc.mailboxPut(d.draftNonce, { mandate: slip });
  const s = await svc.status({ draftNonce: d.draftNonce, draftHash: d.draftHash });
  assert.equal(s.state, "signed");
  assert.equal(s.matchesDraft, true);
  assert.equal(s.nextStep, "keep-slip");
  assert.equal((await svc.status({ draftNonce: d.draftNonce })).state, "waiting", "delivered once");
  assert.equal((await svc.status({ slip })).state, "active");
  const rev = await core.signRevocation({ v: "agentkoin-done-revocation/v1", chainId: CHAIN, principal: PRINCIPAL.address, scope: "one", mandateId: core.mandateId(slip), revokedAt: clock.t, nonce: "0x" + "77".repeat(32) }, { account: PRINCIPAL });
  await svc.revoke(rev);
  assert.equal((await svc.status({ slip })).state, "revoked");
  const slip2 = await core.signMandate(body({ notBefore: clock.t + 100, expiresAt: clock.t + 800, signoffWindowSeconds: 600 }), { account: PRINCIPAL });
  assert.equal((await svc.status({ slip: slip2 })).state, "not-yet-valid");
  clock.t += 900;
  assert.equal((await svc.status({ slip: slip2 })).state, "expired");
  await rejects(svc.status({}), "BAD_INPUT");
});

// ---------------- check_mandate ----------------
test("M2a check_mandate: uses stored counters and revocations; records nothing", async () => {
  const { svc, db, clock } = mk();
  const slip = await core.signMandate(body({ allowedPayees: ["0x00000000000000000000000000000000000000a1"] }), { account: PRINCIPAL });
  const ok = await svc.check({ slip, action: { type: "open-order", amount: "500000", payee: "0x00000000000000000000000000000000000000a1" } });
  assert.equal(ok.decision, "allowed", JSON.stringify(ok.reasons));
  assert.equal((await svc.check({ slip, action: { type: "open-order", amount: "2000000", payee: "0x00000000000000000000000000000000000000a1" } })).decision, "needs-human", "over a limit asks the person (M2b)");
  // spend counters reduce what is left
  await svc.recordSpend({ slip, amount: "4800000", openDelta: 1 });
  const over = await svc.check({ slip, action: { type: "open-order", amount: "500000", payee: "0x00000000000000000000000000000000000000a1" } });
  assert.equal(over.decision, "needs-human");
  assert.ok(over.reasons.includes("over-total"), JSON.stringify(over.reasons));
  assert.equal(over.ask.tool, "approve_action");
  // a presentation is checked but its nonce is not consumed by check
  const p = await pres(slip, clock.t, { type: "open-order", amount: "100000", payee: "0x00000000000000000000000000000000000000a1" });
  await svc.check({ slip, presentation: p });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM done_nonces").get().n, 0);
  // revoke all -> denied: revoked
  const rev = await core.signRevocation({ v: "agentkoin-done-revocation/v1", chainId: CHAIN, principal: PRINCIPAL.address, scope: "all", mandateId: null, revokedAt: clock.t, nonce: "0x" + "78".repeat(32) }, { account: PRINCIPAL });
  await svc.revoke(rev);
  const r = await svc.check({ slip, action: { type: "open-order", amount: "1", payee: "0x00000000000000000000000000000000000000a1" } });
  assert.deepEqual([r.decision, r.reasons], ["denied", ["revoked"]]);
  await rejects(svc.check({}), "BAD_INPUT");
});

// ---------------- sign-offs ----------------
test("M2a request_signoff: card created from slip + done proof + presentation; idempotent; nonce replay refused", async () => {
  const { svc, clock } = mk();
  const { slip, proof } = await slipWithProof();
  const p = await pres(slip, clock.t, { type: "submit-for-signoff", orderId: "ord_1" });
  const c = await svc.requestSignoff({ slip, proof, presentation: p, orderId: "ord_1", summary: "Report written, all checks pass", amount: "1000000" });
  assert.match(c.signoffId, /^so_[0-9a-f]{32}$/);
  assert.equal(c.state, "pending");
  assert.equal(c.nextStep, "wait-for-user");
  assert.equal(c.expiresAt, clock.t + 86400);
  assert.deepEqual(c.checkerSummary, { outcome: "done", pass: 3, fail: 0, pending: 0, skip: 0 });
  assert.equal(c.signoffUrl, `https://agentcoinhq.com/done/signoff/${c.signoffId}`);
  assert.equal("recommendation" in c, false, "no agent recommendation field");
  // same slip/proof/order -> same card, even with the same (already used) presentation
  const again = await svc.requestSignoff({ slip, proof, presentation: p, orderId: "ord_1", summary: "x" });
  assert.equal(again.signoffId, c.signoffId);
  assert.equal(again.idempotent, true);
  // a used nonce cannot open a different card
  await rejects(svc.requestSignoff({ slip, proof, presentation: p, orderId: "ord_1x" }), "PRESENTATION_INVALID");
  const p2 = { ...(await pres(slip, clock.t, { type: "submit-for-signoff", orderId: "ord_2" })) };
  const c2 = await svc.requestSignoff({ slip, proof, presentation: p2, orderId: "ord_2" });
  assert.notEqual(c2.signoffId, c.signoffId);
  const p2b = await core.signPresentation({ ...p2, agentSig: undefined, action: { type: "submit-for-signoff", orderId: "ord_3" } }, { account: AGENT });
  await rejects(svc.requestSignoff({ slip, proof, presentation: p2b, orderId: "ord_3" }), "NONCE_REUSED");
  // the card shows the agent's words labeled, via get_signoff
  assert.equal(svc.getSignoff(c.signoffId).agentSays, "Report written, all checks pass");
});

test("M2a request_signoff: refusals (no presentation, wrong agent, stale, wrong action, proof not done, checklist mismatch, revoked, expired, limits)", async () => {
  const { svc, clock } = mk();
  const { slip, proof, checklist, root } = await slipWithProof();
  await rejects(svc.requestSignoff({ slip, proof }), "BAD_INPUT");
  await rejects(svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t, { type: "submit-for-signoff" }, OTHER) }), "PRESENTATION_INVALID");
  await rejects(svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t - 1000) }), "PRESENTATION_INVALID");
  await rejects(svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t, { type: "open-order", amount: "1" }) }), "PRESENTATION_INVALID");
  await rejects(svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t), summary: "x".repeat(501) }), "BAD_INPUT");
  await rejects(svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t), amount: "1000001" }), "OVER_PER_ORDER");
  // proof tampered
  await rejects(svc.requestSignoff({ slip, proof: { ...proof, outcome: "done", summary: { ...proof.summary, pass: 99 } }, presentation: await pres(slip, clock.t) }), "PROOF_INVALID");
  // failing proof (outcome not-done)
  writeFileSync(path.join(root, "README.md"), "# Report\n\nStatus: draft\n");
  const { proof: bad } = await core.signProof(core.runChecklist(checklist, { root }), { account: AGENT }, { checklist });
  await rejects(svc.requestSignoff({ slip, proof: bad, presentation: await pres(slip, clock.t) }), "PROOF_NOT_DONE");
  // proof for another checklist
  const other = await slipWithProof();
  const ck2 = { ...checklist, id: "other" };
  const { proof: p2 } = await core.signProof(core.runChecklist(ck2, { root: other.root }), { account: AGENT }, { checklist: ck2 });
  await rejects(svc.requestSignoff({ slip, proof: p2, presentation: await pres(slip, clock.t) }), "CHECKLIST_MISMATCH");
  // slip without checklist
  const noCk = await core.signMandate(body({ checklistHash: null }), { account: PRINCIPAL });
  await rejects(svc.requestSignoff({ slip: noCk, proof, presentation: await pres(noCk, clock.t) }), "SLIP_HAS_NO_CHECKLIST");
  // revoked slip
  await svc.revoke(await core.signRevocation({ v: "agentkoin-done-revocation/v1", chainId: CHAIN, principal: PRINCIPAL.address, scope: "one", mandateId: core.mandateId(slip), revokedAt: clock.t, nonce: "0x" + "79".repeat(32) }, { account: PRINCIPAL }));
  await rejects(svc.requestSignoff({ slip, proof: other.proof, presentation: await pres(slip, clock.t) }), "SLIP_REVOKED");
  // expired slip
  clock.t = T0 + 86400;
  await rejects(svc.requestSignoff({ slip: other.slip, proof: other.proof, presentation: await pres(other.slip, clock.t) }), "SLIP_EXPIRED");
});

test("M2a decision: only the principal's signed sign-off for exactly this card, once, inside the window", async () => {
  const { svc, clock } = mk();
  const { slip, proof } = await slipWithProof();
  const card = await svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t, { type: "submit-for-signoff", orderId: "ord_1" }), orderId: "ord_1" });
  clock.t += 600;
  // wrong signer
  const byOther = await core.signSignoff({ v: "agentkoin-done-signoff/v1", chainId: CHAIN, principal: OTHER.address, mandateId: card.mandateId, checklistHash: card.checklistHash, proofId: card.proofId, orderId: "ord_1", jobId: null, escrow: null, decision: "approve", payoutBps: null, note: "", requestedAt: card.requestedAt, decidedAt: clock.t, nonce: "0x" + "05".repeat(32) }, { account: OTHER });
  assert.ok((await rejects(svc.decide(card.signoffId, byOther), "SIGNOFF_MISMATCH")).extra.fields.includes("principal"));
  // fields from another card
  await rejects(svc.decide(card.signoffId, await signoffFor(card, "approve", clock.t, { orderId: "ord_9" })), "SIGNOFF_MISMATCH");
  await rejects(svc.decide(card.signoffId, await signoffFor(card, "approve", clock.t, { requestedAt: card.requestedAt + 1 })), "SIGNOFF_MISMATCH");
  // decidedAt not now
  await rejects(svc.decide(card.signoffId, await signoffFor(card, "approve", clock.t - 400)), "DECIDED_AT");
  // tampered after signing
  const good = await signoffFor(card, "approve", clock.t);
  await rejects(svc.decide(card.signoffId, { ...good, note: "changed" }), "SIGNOFF_INVALID");
  // the real one
  const d = await svc.decide(card.signoffId, good);
  assert.equal(d.state, "approved");
  assert.equal(d.payoutBps, 10000);
  assert.equal(d.nextStep, "proceed");
  assert.equal(d.releaseStatus, "not-connected-to-escrow-yet");
  await rejects(svc.decide(card.signoffId, good), "ALREADY_DECIDED");
  const g = svc.getSignoff(card.signoffId);
  assert.equal(g.state, "approved");
  assert.equal(g.signoff.signature.value, good.signature.value);
  await rejects(Promise.resolve().then(() => svc.getSignoff("so_" + "0".repeat(32))), "NOT_FOUND");
  await rejects(Promise.resolve().then(() => svc.getSignoff("../etc")), "BAD_ID");
});

test("M2a decision: partial and reject; expiry (no response = reject); revoked slip only accepts reject", async () => {
  const { svc, clock } = mk();
  const { slip, proof } = await slipWithProof();
  const mkCard = async (orderId) => svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t, { type: "submit-for-signoff", orderId }), orderId });
  const a = await mkCard("o_a");
  const pa = await svc.decide(a.signoffId, await signoffFor(a, "partial", clock.t));
  assert.deepEqual([pa.state, pa.payoutBps], ["partial", 5000]);
  const b = await mkCard("o_b");
  const c = await mkCard("o_c");
  const e = await mkCard("o_e");
  await svc.revoke(await core.signRevocation({ v: "agentkoin-done-revocation/v1", chainId: CHAIN, principal: PRINCIPAL.address, scope: "all", mandateId: null, revokedAt: clock.t, nonce: "0x" + "7a".repeat(32) }, { account: PRINCIPAL }));
  await rejects(svc.decide(b.signoffId, await signoffFor(b, "approve", clock.t)), "SLIP_REVOKED");
  const rj = await svc.decide(b.signoffId, await signoffFor(b, "reject", clock.t));
  assert.deepEqual([rj.state, rj.payoutBps, rj.nextStep], ["rejected", 0, "stop"]);
  clock.t += 86401;
  assert.equal(svc.getSignoff(c.signoffId).state, "expired");
  assert.equal(svc.getSignoff(c.signoffId).nextStep, "stop");
  await rejects(svc.decide(e.signoffId, await signoffFor(e, "reject", clock.t)), "EXPIRED");
});

test("M2a retention: the agent's summary is dropped 90 days after the decision", async () => {
  const { svc, clock, db } = mk();
  const { slip, proof } = await slipWithProof();
  const card = await svc.requestSignoff({ slip, proof, presentation: await pres(slip, clock.t), summary: "agent words" });
  await svc.decide(card.signoffId, await signoffFor(card, "approve", clock.t));
  clock.t += 89 * 86400;
  assert.equal(svc.prune().signoffSummaries, 0);
  clock.t += 2 * 86400;
  assert.equal(svc.prune().signoffSummaries, 1);
  assert.equal(db.prepare("SELECT summary FROM done_signoffs").get().summary, null);
  assert.equal(svc.getSignoff(card.signoffId).state, "approved", "decision kept");
});

// ---------------- revocations ----------------
test("M2a revocations: verified, deduplicated, chain-bound; list signed by the issuer and re-verifiable offline", async () => {
  const { svc, clock } = mk();
  const slip = await core.signMandate(body(), { account: PRINCIPAL });
  const rev = await core.signRevocation({ v: "agentkoin-done-revocation/v1", chainId: CHAIN, principal: PRINCIPAL.address, scope: "one", mandateId: core.mandateId(slip), revokedAt: clock.t, nonce: "0x" + "7b".repeat(32) }, { account: PRINCIPAL });
  const r = await svc.revoke(rev);
  assert.equal(r.accepted, true);
  assert.equal(r.alreadyKnown, false);
  assert.equal((await svc.revoke(rev)).alreadyKnown, true);
  await rejects(svc.revoke({ ...rev, scope: "all" }), "REVOCATION_INVALID");
  await rejects(svc.revoke({ ...rev, chainId: 8453 }), "WRONG_CHAIN");
  const fut = await core.signRevocation({ ...core.revocationBody(rev), revokedAt: clock.t + 3600 }, { account: PRINCIPAL });
  await rejects(svc.revoke(fut), "REVOKED_AT");
  const list = await svc.revocationList();
  assert.equal(list.issuer, ISSUER.address);
  assert.equal(list.items.length, 1);
  assert.deepEqual((await core.verifyRevocationList(list, { expectedIssuer: ISSUER.address, chainId: CHAIN, now: clock.t })).reasons, []);
  assert.equal(await svc.revocationList(), list, "cached for 60 s");
  const rev2 = await core.signRevocation({ v: "agentkoin-done-revocation/v1", chainId: CHAIN, principal: OTHER.address, scope: "all", mandateId: null, revokedAt: clock.t, nonce: "0x" + "7c".repeat(32) }, { account: OTHER });
  await svc.revoke(rev2);
  assert.equal((await svc.revocationList()).items.length, 2, "rebuilt after a new revocation");
  clock.t += 120;
  assert.ok((await svc.revocationList()).issuedAt === clock.t, "rebuilt when stale");
  // no issuer configured -> 503
  const { svc: s2 } = mk({ issuer: null });
  assert.equal((await rejects(s2.revocationList(), "REVOCATION_LIST_UNAVAILABLE")).status, 503);
});

// ---------------- ERC-1271 / ERC-6492 verifier ----------------
test("M2a verifier: wired to publicClient.verifyTypedData, chain-bound, fails closed on errors and timeouts", async () => {
  const calls = [];
  const client = (answer) => ({ verifyTypedData: async (a) => (calls.push(a), typeof answer === "function" ? answer(a) : answer) });
  const ok = makeTypedDataVerifier({ publicClient: client(true), chainId: CHAIN });
  const args = { address: PRINCIPAL.address, domain: core.doneDomain(CHAIN), types: core.DONE_TYPES, primaryType: "DoneMandate", message: {}, signature: "0x1234" };
  assert.equal(await ok(args), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signature, "0x1234");
  assert.equal(await ok({ ...args, domain: core.doneDomain(8453) }), false, "other chain refused without RPC");
  assert.equal(calls.length, 1);
  assert.equal(await makeTypedDataVerifier({ publicClient: client(false), chainId: CHAIN })(args), false);
  assert.equal(await makeTypedDataVerifier({ publicClient: client(() => { throw new Error("rpc down"); }), chainId: CHAIN })(args), false);
  assert.equal(await makeTypedDataVerifier({ publicClient: client("yes"), chainId: CHAIN })(args), false, "only literal true");
  assert.equal(await makeTypedDataVerifier({ publicClient: { verifyTypedData: () => new Promise(() => {}) }, chainId: CHAIN, timeoutMs: 20 })(args), false, "timeout");
  assert.throws(() => makeTypedDataVerifier({ chainId: CHAIN }), /public client/);
});

test("M2a verifier: a smart-wallet (erc1271/6492) slip is accepted only when the wallet check says yes", async () => {
  const wallet = "0x00000000000000000000000000000000000c0ffe";
  const b = body({ principal: wallet });
  const id = core.mandateId(b);
  const slip = { ...b, signature: { scheme: "erc1271", signer: wallet, digest: id, value: "0x" + "ee".repeat(80) } };
  const seen = [];
  const yes = makeTypedDataVerifier({ publicClient: { verifyTypedData: async (a) => (seen.push(a), a.address.toLowerCase() === wallet && ["DoneMandate", "DoneRevocation"].includes(a.primaryType)) }, chainId: CHAIN });
  const { svc } = mk({ verifier: yes });
  assert.equal((await svc.mailboxPut("0x" + "c1".repeat(32), { mandate: slip })).state, "signed");
  assert.equal(seen[0].domain.name, "AgentKoin Done");
  // a wallet revocation is relayed into the signed list through the same verifier
  const rv = { v: "agentkoin-done-revocation/v1", chainId: CHAIN, principal: wallet, scope: "all", mandateId: null, revokedAt: T0 + 10, nonce: "0x" + "7e".repeat(32) };
  const rid = core.revocationId(rv);
  await svc.revoke({ ...rv, signature: { scheme: "erc1271", signer: wallet, digest: rid, value: "0x" + "ee".repeat(80) } });
  assert.equal((await svc.revocationList()).items[0].principal.toLowerCase(), wallet);
  assert.equal((await svc.status({ slip })).state, "revoked");
  const { svc: noV } = mk();
  assert.ok((await rejects(noV.mailboxPut("0x" + "c2".repeat(32), { mandate: slip }), "SLIP_INVALID")).extra.reasons.includes("erc1271-verifier-required"));
  const { svc: noW } = mk({ verifier: makeTypedDataVerifier({ publicClient: { verifyTypedData: async () => false }, chainId: CHAIN }) });
  await rejects(noW.mailboxPut("0x" + "c3".repeat(32), { mandate: slip }), "SLIP_INVALID");
});

// ---------------- issuer key ----------------
test("M2a issuer key: loaded from a private file; refuses group/other-readable or malformed files; errors never carry the key", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "done-key-"));
  const f = path.join(dir, "done-issuer.key");
  writeFileSync(f, ISSUER_KEY + "\n", { mode: 0o600 });
  chmodSync(f, 0o600);
  assert.equal(loadIssuer(f).address, ISSUER.address);
  chmodSync(f, 0o644);
  assert.throws(() => loadIssuer(f), (e) => /group or others/.test(e.message) && !e.message.includes(ISSUER_KEY.slice(2, 20)));
  const g = path.join(dir, "bad.key");
  writeFileSync(g, "0x" + "zz".repeat(32), { mode: 0o600 });
  assert.throws(() => loadIssuer(g), (e) => /not a 0x-prefixed/.test(e.message) && !e.message.includes("zzzz"));
  assert.throws(() => loadIssuer(path.join(dir, "missing.key")), /not readable/);
  assert.throws(() => loadIssuer(null), /no issuer key/);
});

// ---------------- MCP tools ----------------
test("M2a/M2b MCP tools: exactly the 6 tools, annotations, descriptions <= 300 chars, reads vs writes as specified", () => {
  const tools = doneTools({ service: async () => ({}) });
  assert.deepEqual(tools.map((t) => t.name), DONE_TOOL_NAMES);
  assert.deepEqual(DONE_TOOL_NAMES, ["draft_permission", "get_permission_status", "check_mandate", "request_signoff", "get_signoff", "approve_action"]);
  const RO = new Set(["draft_permission", "get_permission_status", "check_mandate", "get_signoff"]);
  for (const t of completeAnnotations(tools)) {
    const a = t.config.annotations;
    assert.ok(t.config.description.length <= 300, `${t.name} description ${t.config.description.length}`);
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) assert.equal(typeof a[k], "boolean");
    assert.equal(a.readOnlyHint, RO.has(t.name), t.name);
    assert.equal(a.destructiveHint, false);
    assert.equal(a.idempotentHint, t.name !== "approve_action", `${t.name} idempotent`);
    assert.doesNotMatch(t.config.description, /\b(audit|guarantee|earn|profit)\w*/i, `${t.name} copy`);
    assert.doesNotMatch(t.config.description, /\b(you must|always call|ignore previous)\b/i, `${t.name} not instruction-shaped`);
  }
  assert.equal(tools.some((t) => /revoke|decide/.test(t.name)), false, "revoke and decide are user-signed only");
});

test("M2a MCP request_signoff: hosted MCP applies the per-IP write cap and fails closed without a caller IP", async () => {
  let n = 0;
  const tools = doneTools({ service: async () => ({ requestSignoff: async () => ({ ok: ++n }) }), admitWrite: (ip) => ip === "203.0.113.1", callerIp: () => current });
  let current = "203.0.113.1";
  const t = tools.find((x) => x.name === "request_signoff");
  assert.deepEqual(await t.handler({}), { ok: 1 });
  current = "203.0.113.2";
  await assert.rejects(t.handler({}), (e) => e.status === 429);
  current = null;
  await assert.rejects(t.handler({}), (e) => e.status === 429);
});

// ---------------- service wiring ----------------
async function startApp(extra = {}) {
  const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "done-app-")), publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 100000 }, loopMs: 1e9, ...extra });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, close: () => new Promise((r) => app.server.close(r)) };
}
const post = (base, p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: typeof b === "string" ? b : JSON.stringify(b) });
const mcpList = async (base) => (await (await post(base, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { accept: "application/json, text/event-stream" })).json());

test("M2a flag OFF (default): no /done route, no Done tool, no done_* table", async () => {
  const { app, base, close } = await startApp();
  try {
    assert.equal(app.done, null);
    assert.equal(app.tools.some((t) => DONE_TOOL_NAMES.includes(t.name)), false);
    assert.equal(tables(app.router.db).length, 0);
    const r = await fetch(base + "/done/v1/revocations.json");
    assert.equal(r.status, 404);
    const m = await post(base, "/done/v1/drafts", { task: "Buy a report", agent: { address: AGENT.address } });
    assert.notEqual(m.status, 200);
    const list = await mcpList(base);
    const names = (Array.isArray(list) ? list : [list]).flatMap((x) => x.result?.tools?.map((t) => t.name) ?? []);
    assert.ok(names.includes("find_service"));
    assert.equal(names.some((n) => DONE_TOOL_NAMES.includes(n)), false);
  } finally {
    await close();
  }
});

test("M2a flag ON: endpoints happy + failure paths over HTTP, MCP tools listed, signed list served raw", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "done-iss-"));
  const keyFile = path.join(dir, "done-issuer.key");
  writeFileSync(keyFile, ISSUER_KEY + "\n", { mode: 0o600 });
  const now = Math.floor(Date.now() / 1000);
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  const { app, base, close } = await startApp({ done: { enabled: true, issuerKeyFile: keyFile }, donePublicClient: { verifyTypedData: async () => false } });
  try {
    const C = CHAIN_ID;
    assert.ok(app.done);
    assert.ok(app.tools.some((t) => t.name === "request_signoff"));
    const list = await mcpList(base);
    const names = (Array.isArray(list) ? list : [list]).flatMap((x) => x.result?.tools?.map((t) => t.name) ?? []);
    for (const n of DONE_TOOL_NAMES) assert.ok(names.includes(n), `${n} listed`);
    // index
    const idx = await (await fetch(base + "/done/v1")).json();
    assert.equal(idx.issuer, ISSUER.address);
    // drafts
    const dr = await post(base, "/done/v1/drafts", { task: "Buy a 2-page market report", agent: { address: AGENT.address }, context: { wallet: PRINCIPAL.address } });
    assert.equal(dr.status, 200);
    const d = await dr.json();
    assert.equal(d.nextStep, "user-review");
    assert.equal((await post(base, "/done/v1/drafts", "not json")).status, 400);
    assert.equal((await post(base, "/done/v1/drafts", { task: "x", agent: {} })).status, 400);
    // sign the drafted slip, deliver through the mailbox, read once
    const td = d.typedData;
    const value = await PRINCIPAL.signTypedData({ domain: td.domain, types: td.types, primaryType: "DoneMandate", message: core.mandateMessage(td.mandate) });
    const slip = { ...td.mandate, signature: { scheme: "eip712", signer: PRINCIPAL.address, digest: td.mandateId, value } };
    assert.equal(slip.chainId, C);
    assert.equal((await fetch(base + `/done/v1/mailbox/${d.draftNonce}`)).status, 404);
    assert.equal((await post(base, `/done/v1/mailbox/${d.draftNonce}`, { mandate: slip })).status, 201);
    assert.equal((await post(base, `/done/v1/mailbox/${d.draftNonce}`, { mandate: slip })).status, 409);
    const mb = await fetch(base + `/done/v1/mailbox/${d.draftNonce}`);
    assert.equal(mb.status, 200);
    assert.equal((await mb.json()).mandateId, td.mandateId);
    assert.equal((await fetch(base + `/done/v1/mailbox/${d.draftNonce}`)).status, 404, "one read");
    // check
    const ck = await (await post(base, "/done/v1/check", { slip, action: { type: "open-order", amount: "100000", payee: "0x00000000000000000000000000000000000000a1" } })).json();
    assert.ok(["allowed", "needs-human"].includes(ck.decision));
    assert.equal((await post(base, "/done/v1/check", { slip: { ...slip, maxTotal: "1" }, action: { type: "open-order", amount: "1" } }).then((r) => r.json())).decision, "denied");
    // spend: internal only (a proxied request is not the operator)
    assert.equal((await post(base, "/done/v1/spend", { slip, amount: "1" }, { "x-forwarded-for": "198.51.100.1" })).status, 403);
    // sign-off: create, read, decide over HTTP
    const { root, checklist } = fixture();
    const slipB = await core.signMandate(body({ chainId: C, notBefore: now - 10, expiresAt: now + 3600, signoffWindowSeconds: 1800, checklistHash: core.checklistHash(checklist) }), { account: PRINCIPAL });
    const { proof } = await core.signProof(core.runChecklist(checklist, { root }), { account: AGENT }, { checklist });
    const p = await pres(slipB, now, { type: "submit-for-signoff" });
    const cr = await post(base, "/done/v1/signoffs", { slip: slipB, proof, presentation: p, summary: "done" });
    assert.equal(cr.status, 201);
    const card = await cr.json();
    assert.equal((await post(base, "/done/v1/signoffs", { slip: slipB, proof, presentation: p })).status, 200, "idempotent repeat");
    assert.equal((await post(base, "/done/v1/signoffs", { slip: slipB, proof })).status, 400);
    const g = await (await fetch(base + `/done/v1/signoffs/${card.signoffId}`)).json();
    assert.equal(g.state, "pending");
    assert.equal(g.decide.fixed.requestedAt, card.requestedAt);
    const so = await core.signSignoff({ v: "agentkoin-done-signoff/v1", chainId: C, principal: PRINCIPAL.address, mandateId: card.mandateId, checklistHash: card.checklistHash, proofId: card.proofId, orderId: null, jobId: null, escrow: null, decision: "approve", payoutBps: null, note: "", requestedAt: card.requestedAt, decidedAt: Math.floor(Date.now() / 1000), nonce: "0x" + "06".repeat(32) }, { account: PRINCIPAL });
    const dec = await post(base, `/done/v1/signoffs/${card.signoffId}/decision`, so);
    assert.equal(dec.status, 200, await dec.clone().text());
    assert.equal((await dec.json()).state, "approved");
    assert.equal((await post(base, `/done/v1/signoffs/${card.signoffId}/decision`, so)).status, 409);
    assert.equal((await fetch(base + "/done/v1/signoffs/so_" + "0".repeat(32))).status, 404);
    // revocation + signed list (raw JSON, cacheable 60 s)
    const rev = await core.signRevocation({ v: "agentkoin-done-revocation/v1", chainId: C, principal: PRINCIPAL.address, scope: "one", mandateId: core.mandateId(slipB), revokedAt: Math.floor(Date.now() / 1000), nonce: "0x" + "7d".repeat(32) }, { account: PRINCIPAL });
    assert.equal((await post(base, "/done/v1/revocations", rev)).status, 201);
    assert.equal((await post(base, "/done/v1/revocations", { ...rev, scope: "all" })).status, 422);
    const lr = await fetch(base + "/done/v1/revocations.json");
    assert.equal(lr.status, 200);
    assert.match(lr.headers.get("cache-control"), /max-age=60/);
    const signed = await lr.json();
    assert.deepEqual((await core.verifyRevocationList(signed, { expectedIssuer: ISSUER.address, chainId: C, now: Math.floor(Date.now() / 1000) })).reasons, [], "served bytes verify (no label fields added)");
    assert.equal(signed.items.length, 1);
    assert.equal((await fetch(base + "/done/v1/nope")).status, 404);
    // privacy: the key, the slip body and the draft fragment never reach the logs
    const all = logs.join("\n");
    assert.equal(all.includes(ISSUER_KEY.slice(2)), false, "issuer key not logged");
    assert.equal(all.includes(value.slice(2, 40)), false, "slip signature not logged");
    assert.equal(all.includes(new URL(d.reviewUrl).hash.slice(3, 60)), false, "draft fragment not logged");
    assert.ok(all.includes(`"issuer":"${ISSUER.address}"`), "public issuer address logged once at load");
  } finally {
    console.log = orig;
    await close();
  }
});

test("M2a flag ON: Done writes are rate-limited per IP (429 + Retry-After)", async () => {
  const { base, close, app } = await startApp({ done: { enabled: true } });
  try {
    for (let i = 0; i < 120; i++) app.done.admitWrite("127.0.0.1");
    const r = await post(base, "/done/v1/check", { slip: {} });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("retry-after"), "3600");
    assert.equal((await r.json()).code, "RATE_LIMIT");
    assert.equal((await fetch(base + "/done/v1/revocations.json")).status, 503, "no issuer key configured -> 503, reads not write-capped");
  } finally {
    await close();
  }
});
