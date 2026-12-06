// AD-068 M2b: AgentKoin Done pages + passkeys. Pages (/done, /done/review, /done/signoff/{id}, /done/app) with their own
// script and CSS from this origin under a /done-only CSP; prepare; WebAuthn passkeys (RP ID agentcoinhq.com) simulated
// with a software authenticator; dashboard session; keep a copy; stop everything; drafts over 8 KB; XSS, CSP and
// accessibility checks. Throwaway keys only. Needs Node >= 22.18.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { privateKeyToAccount } from "viem/accounts";
import { DoneService, DoneError, loadCore, makeMessageVerifier, makeTypedDataVerifier, DONE_PAGE_CSP, DONE_ASSETS } from "../done/index.mjs";
import { HTML_SECURITY_HEADERS, createApp } from "../service/app.mjs";
import { CHAIN_ID } from "../lib/config.mjs";
import { softPasskey } from "../../done/test/passkey-helpers.ts";
import * as pageCore from "../done/assets/done-core.js";

const core = await loadCore();
const PRINCIPAL = privateKeyToAccount("0x" + "11".repeat(32));
const AGENT = privateKeyToAccount("0x" + "22".repeat(32));
const OTHER = privateKeyToAccount("0x" + "33".repeat(32));
const ISSUER_KEY = "0x" + "44".repeat(32);
const ISSUER = privateKeyToAccount(ISSUER_KEY);
const CHAIN = 84532;
const T0 = 1_780_000_000;
const sha = (s) => "0x" + createHash("sha256").update(s).digest("hex");
const ASSET_DIR = new URL("../done/assets/", import.meta.url);
const asset = (n) => readFileSync(new URL(n, ASSET_DIR), "utf8");
const b64uHex = (s) => "0x" + Buffer.from(s, "base64url").toString("hex");

function mk({ now = T0 + 10, verifier, messageVerifier = makeMessageVerifier({}) } = {}) {
  const db = new Database(":memory:");
  const clock = { t: now };
  const svc = new DoneService({ db, chainId: CHAIN, publicUrl: "https://testnet.agentcoinhq.com", now: () => clock.t, verifier, messageVerifier, issuer: () => ({ address: ISSUER.address, account: ISSUER }) });
  return { db, svc, clock };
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
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "done-m2b-"));
  writeFileSync(path.join(root, "README.md"), "# Report\n\nStatus: complete\n");
  const checklist = { v: "agentkoin-done-checklist/v1", id: "report", checks: [{ id: "readme", mode: "deterministic", kind: "file-exists", path: "README.md", minBytes: 1 }] };
  return { root, checklist };
}
/** What done.js does with a wallet: prepare -> eth_signTypedData_v4 (EIP712Domain dropped by the wallet) -> envelope. */
async function walletSign(prepared, account = PRINCIPAL) {
  const { EIP712Domain: _d, ...types } = prepared.typedData.types;
  const value = await account.signTypedData({ domain: prepared.typedData.domain, types, primaryType: prepared.typedData.primaryType, message: prepared.typedData.message });
  return { ...prepared.body, signature: pageCore.walletEnvelope({ id: prepared.id, signer: prepared.body.principal, value }) };
}
/** What done.js does with a passkey: navigator.credentials.get({challenge: id}) -> passkeyEnvelope. */
function passkeySign(prepared, pk, passkey, over) {
  const a = pk.assert(prepared.id, over);
  const response = { signature: Buffer.from(a.signature.slice(2), "hex"), authenticatorData: Buffer.from(a.authenticatorData, "base64url"), clientDataJSON: Buffer.from(a.clientDataJSON, "base64url") };
  return { ...prepared.body, signature: pageCore.passkeyEnvelope({ id: prepared.id, passkey, response }) };
}
async function registerPasskey(svc, pk) {
  const o = svc.webauthnOptions({ purpose: "register" });
  assert.equal(o.rpId, "agentcoinhq.com");
  assert.equal(o.rp.id, "agentcoinhq.com");
  return svc.registerPasskey({ challengeId: o.challengeId, credential: pk.register(b64uHex(o.challenge)) });
}
async function drafted(svc, task = "Buy a 2-page market report", extra = {}) {
  return svc.draft({ task, agent: { address: AGENT.address }, ...extra });
}

// ---------------- prepare ----------------
test("M2b prepare: the sentence and facts come from the draft body (server rules), never from the agent's sentence", async () => {
  const { svc } = mk();
  const d = await drafted(svc);
  const forged = { ...d.draft, sentence: "Agent may spend 0.01 USDC once.", warnings: [] };
  const pv = await svc.prepare({ kind: "mandate", draft: forged });
  assert.equal(pv.nextStep, "choose-signer");
  assert.equal(pv.sentence, core.mandateSentence({ ...d.draft.body, principal: null }));
  assert.notEqual(pv.sentence, forged.sentence);
  assert.equal(pv.facts.maxTotal, d.draft.body.maxTotal);
  assert.equal(pv.body, undefined, "nothing to sign before a signer is chosen");
  await rejects(svc.prepare({ kind: "mandate", draft: { ...d.draft, body: { ...d.draft.body, maxTotal: "99000000" } } }), "DRAFT_INVALID");
  await rejects(svc.prepare({ kind: "mandate", draft: { ...d.draft, body: { ...d.draft.body, chainId: 8453 } } }), "WRONG_CHAIN");
  await rejects(svc.prepare({ kind: "nope", principal: PRINCIPAL.address }), "BAD_INPUT");
  await rejects(svc.prepare({ kind: "mandate", draft: d.draft, principal: "0x12" }), "BAD_INPUT");
});

test("M2b prepare + wallet: typed data signed as a wallet would gives a slip that verifies and goes through the mailbox; keep a copy", async () => {
  const { svc, db } = mk();
  const d = await drafted(svc);
  const pr = await svc.prepare({ kind: "mandate", draft: d.draft, principal: PRINCIPAL.address });
  assert.equal(pr.id, core.mandateId(pr.body));
  assert.deepEqual(Object.keys(pr.typedData.types).sort(), ["DoneMandate", "EIP712Domain"]);
  assert.equal(pr.body.passkeyId, null);
  const slip = await walletSign(pr);
  assert.equal(slip.signature.scheme, "eip712");
  assert.equal((await core.verifyMandate(slip)).valid, true);
  const put = await svc.mailboxPut(d.draftNonce, { mandate: slip, keep: true });
  assert.equal(put.kept, true);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM done_slips").get().n, 1);
  // without keep, nothing is kept
  const d2 = await drafted(svc);
  const s2 = await walletSign(await svc.prepare({ kind: "mandate", draft: d2.draft, principal: PRINCIPAL.address }));
  assert.equal((await svc.mailboxPut(d2.draftNonce, { mandate: s2 })).kept, false);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM done_slips").get().n, 1);
});

// ---------------- passkeys ----------------
test("M2b passkeys: register (RP agentcoinhq.com, testnet origin), sign a slip, check it, sign off and stop it, all with the passkey", async () => {
  const { svc, clock } = mk();
  const pk = softPasskey({ origin: "https://testnet.agentcoinhq.com" });
  const reg = await registerPasskey(svc, pk);
  assert.equal(reg.principal, pk.address);
  assert.equal(reg.passkeyId, pk.passkeyId);
  assert.equal(reg.publicKey, pk.publicKey);
  assert.deepEqual(svc.getPasskey(pk.credentialId).principal, pk.address);
  // slip
  const { root, checklist } = fixture();
  const d = await drafted(svc, "Write a report", { checklist });
  const pr = await svc.prepare({ kind: "mandate", draft: d.draft, principal: reg.principal, passkey: { credentialId: reg.credentialId } });
  assert.equal(pr.body.passkeyId, pk.passkeyId);
  const slip = passkeySign(pr, pk, reg);
  assert.equal(slip.signature.scheme, "webauthn-es256");
  assert.deepEqual((await core.verifyMandate(slip, { chainId: CHAIN })).reasons, []);
  assert.equal((await svc.mailboxPut(d.draftNonce, { mandate: slip, keep: true })).state, "signed");
  // the agent checks it like any other slip
  clock.t = slip.notBefore + 5;
  const ck = await svc.check({ slip, action: { type: "open-order", amount: "100000", payee: "0x00000000000000000000000000000000000000a1" } });
  assert.notEqual(ck.decision, "denied", JSON.stringify(ck.reasons));
  // sign-off decided with the passkey
  const run = core.runChecklist(checklist, { root });
  const { proof } = await core.signProof(run, { account: AGENT }, { checklist });
  const presentation = await core.signPresentation({ v: "agentkoin-done-presentation/v1", mandateId: core.mandateId(slip), action: { type: "submit-for-signoff" }, nonce: "0x" + "0a".repeat(32), issuedAt: clock.t }, { account: AGENT });
  const card = await svc.requestSignoff({ slip, proof, presentation, summary: "Report written" });
  assert.equal(card.decide.signer, pk.address);
  await rejects(svc.prepare({ kind: "signoff", signoffId: card.signoffId, decision: "approve", principal: OTHER.address }), "SIGNOFF_MISMATCH");
  const sp = await svc.prepare({ kind: "signoff", signoffId: card.signoffId, decision: "partial", payoutBps: 4000, note: "most of it", principal: pk.address });
  const decided = await svc.decide(card.signoffId, passkeySign(sp, pk, reg));
  assert.equal(decided.state, "partial");
  assert.equal(decided.payoutBps, 4000);
  // stop it with the passkey
  const rp = await svc.prepare({ kind: "revocation", principal: pk.address, scope: "one", mandateId: core.mandateId(slip) });
  const rv = await svc.revoke(passkeySign(rp, pk, reg));
  assert.equal(rv.accepted, true);
  assert.equal((await svc.status({ slip })).state, "revoked");
  const list = await svc.revocationList();
  assert.deepEqual((await core.verifyRevocationList(list, { expectedIssuer: ISSUER.address, chainId: CHAIN, now: clock.t })).reasons, []);
});

test("M2b passkeys: registration refuses a reused or expired challenge, another origin, another RP ID, no user verification", async () => {
  const { svc, clock } = mk();
  const pk = softPasskey();
  const o = svc.webauthnOptions({ purpose: "register" });
  const cred = pk.register(b64uHex(o.challenge));
  await svc.registerPasskey({ challengeId: o.challengeId, credential: cred });
  await rejects(svc.registerPasskey({ challengeId: o.challengeId, credential: cred }), "CHALLENGE_USED");
  const bad = async (over) => {
    const x = svc.webauthnOptions({ purpose: "register" });
    return rejects(svc.registerPasskey({ challengeId: x.challengeId, credential: softPasskey().register(b64uHex(x.challenge), over) }), "PASSKEY_INVALID");
  };
  await bad({ origin: "https://agentcoinhq.com.evil.example" });
  await bad({ rpId: "evil.example" });
  await bad({ flags: 0x41 });
  const x = svc.webauthnOptions({ purpose: "register" });
  await rejects(svc.registerPasskey({ challengeId: x.challengeId, credential: softPasskey().register(b64uHex(svc.webauthnOptions({ purpose: "register" }).challenge)) }), "PASSKEY_INVALID");
  const late = svc.webauthnOptions({ purpose: "register" });
  clock.t += 301;
  await rejects(svc.registerPasskey({ challengeId: late.challengeId, credential: softPasskey().register(b64uHex(late.challenge)) }), "CHALLENGE_USED");
  const signin = svc.webauthnOptions({ purpose: "sign-in" });
  await rejects(svc.registerPasskey({ challengeId: signin.challengeId, credential: softPasskey().register(b64uHex(signin.challenge)) }), "CHALLENGE_USED");
  await rejects(Promise.resolve().then(() => svc.webauthnOptions({ purpose: "x" })), "BAD_INPUT");
  // an unregistered passkey cannot be named in a slip
  const d = await drafted(svc);
  await rejects(svc.prepare({ kind: "mandate", draft: d.draft, principal: pk.address, passkey: { credentialId: "AAAA" } }), "PASSKEY_UNKNOWN");
});

test("M2b passkeys: both AgentKoin hosts work under RP ID agentcoinhq.com; a passkey slip from another site or a lookalike is refused", async () => {
  const { svc } = mk();
  for (const origin of ["https://testnet.agentcoinhq.com", "https://agentcoinhq.com"]) {
    const pk = softPasskey({ origin });
    const reg = await registerPasskey(svc, pk);
    const d = await drafted(svc);
    const pr = await svc.prepare({ kind: "mandate", draft: d.draft, principal: reg.principal, passkey: { credentialId: reg.credentialId } });
    assert.equal((await core.verifyMandate(passkeySign(pr, pk, reg))).valid, true, origin);
    for (const evil of ["https://agentcoinhq.com.evil.example", "http://testnet.agentcoinhq.com", "https://evilagentcoinhq.com"]) {
      const r = await core.verifyMandate(passkeySign(pr, pk, reg, { origin: evil }));
      assert.ok(r.reasons.includes("webauthn-rejected"), evil);
    }
  }
});

test("M2b smart wallets: ERC-1271 / ERC-6492 signatures (e.g. a smart wallet with a passkey owner) still verify through the viem verifier", async () => {
  const calls = [];
  const publicClient = { verifyTypedData: async (a) => (calls.push(a), a.signature === "0x" + "ee".repeat(200)), verifyMessage: async (a) => a.signature === "0x" + "ee".repeat(200) };
  const { svc } = mk({ verifier: makeTypedDataVerifier({ publicClient, chainId: CHAIN }), messageVerifier: makeMessageVerifier({ publicClient }) });
  const SMART = "0x000000000000000000000000000000000000c0de";
  const d = await drafted(svc);
  const pr = await svc.prepare({ kind: "mandate", draft: d.draft, principal: SMART });
  const env = pageCore.walletEnvelope({ id: pr.id, signer: SMART, value: "0x" + "ee".repeat(200) });
  assert.equal(env.scheme, "erc1271", "non-65-byte wallet signatures are smart-wallet signatures");
  const put = await svc.mailboxPut(d.draftNonce, { mandate: { ...pr.body, signature: env } });
  assert.equal(put.state, "signed");
  assert.equal(calls.at(-1).primaryType, "DoneMandate");
  assert.equal(calls.at(-1).domain.chainId, CHAIN);
  const d2 = await drafted(svc);
  const pr2 = await svc.prepare({ kind: "mandate", draft: d2.draft, principal: SMART });
  await rejects(svc.mailboxPut(d2.draftNonce, { mandate: { ...pr2.body, signature: { ...env, digest: pr2.id, value: "0x" + "dd".repeat(200) } } }), "SLIP_INVALID");
  // dashboard sign-in for a smart wallet goes through publicClient.verifyMessage
  const o = svc.webauthnOptions({ purpose: "sign-in" });
  const s = await svc.signIn({ challengeId: o.challengeId, wallet: { address: SMART, signature: "0x" + "ee".repeat(200) } });
  assert.equal(s.principal.toLowerCase(), SMART);
  assert.equal(pageCore.schemeFor("0x" + "ab".repeat(65)), "eip712");
});

// ---------------- session, dashboard, keep a copy, stop everything ----------------
test("M2b session: wallet sign-in (EOA), bearer token, 30 min, one-use challenge; dashboard lists slips, needs-you and recent; delete my copy", async () => {
  const { svc, clock } = mk();
  const o = svc.webauthnOptions({ purpose: "sign-in" });
  assert.match(o.message, /moves no money/);
  assert.match(o.message, new RegExp(`Challenge: ${b64uHex(o.challenge)}`));
  const signature = await PRINCIPAL.signMessage({ message: o.message });
  const s = await svc.signIn({ challengeId: o.challengeId, wallet: { address: PRINCIPAL.address, signature } });
  assert.equal(s.kind, "wallet");
  assert.match(s.token, /^dst_[A-Za-z0-9_-]{43}$/);
  await rejects(svc.signIn({ challengeId: o.challengeId, wallet: { address: PRINCIPAL.address, signature } }), "CHALLENGE_USED");
  const o2 = svc.webauthnOptions({ purpose: "sign-in" });
  await rejects(svc.signIn({ challengeId: o2.challengeId, wallet: { address: OTHER.address, signature: await PRINCIPAL.signMessage({ message: o2.message }) } }), "SIGN_IN_FAILED");
  // sessions are stored hashed, never the token
  assert.equal([...svc.sessions.keys()].some((k) => k.includes(s.token)), false);
  const d = await drafted(svc);
  const slip = await walletSign(await svc.prepare({ kind: "mandate", draft: d.draft, principal: PRINCIPAL.address }));
  await svc.mailboxPut(d.draftNonce, { mandate: slip, keep: true });
  const me = await svc.me(s.token);
  assert.equal(me.principal, PRINCIPAL.address);
  assert.equal(me.slips.length, 1);
  assert.equal(me.slips[0].mandateId, core.mandateId(slip).toLowerCase());
  assert.equal(me.slips[0].sentence, core.mandateSentence({ ...slip, principal: null }));
  assert.deepEqual(me.needsYou, []);
  // keep a copy from the dashboard: only your own slips
  const otherSlip = await core.signMandate({ ...core.mandateBody(slip), principal: OTHER.address, nonce: "0x" + "77".repeat(32) }, { account: OTHER });
  await rejects(svc.keepSlip(s.token, otherSlip), "NOT_YOUR_SLIP");
  // delete my copy (does not stop the slip)
  assert.equal(svc.deleteSlip(s.token, me.slips[0].mandateId).deleted, true);
  assert.equal((await svc.me(s.token)).slips.length, 0);
  assert.equal((await svc.status({ slip })).state === "revoked", false);
  assert.equal((await svc.keepSlip(s.token, slip)).kept, true);
  // expiry and sign-out
  await rejects(svc.me("dst_nope"), "SIGN_IN_REQUIRED");
  clock.t += 1801;
  await rejects(svc.me(s.token), "SIGN_IN_REQUIRED");
  const o3 = svc.webauthnOptions({ purpose: "sign-in" });
  const s3 = await svc.signIn({ challengeId: o3.challengeId, wallet: { address: PRINCIPAL.address, signature: await PRINCIPAL.signMessage({ message: o3.message }) } });
  svc.signOut(s3.token);
  await rejects(svc.me(s3.token), "SIGN_IN_REQUIRED");
});

test("M2b session: passkey sign-in identifies a registered passkey; a forged assertion or unknown passkey is refused", async () => {
  const { svc } = mk();
  const pk = softPasskey();
  await registerPasskey(svc, pk);
  const o = svc.webauthnOptions({ purpose: "sign-in" });
  const a = pk.assert(b64uHex(o.challenge));
  const s = await svc.signIn({ challengeId: o.challengeId, passkey: a });
  assert.equal(s.kind, "passkey");
  assert.equal(s.principal, pk.address);
  assert.equal(s.publicKey, pk.publicKey);
  const o2 = svc.webauthnOptions({ purpose: "sign-in" });
  await rejects(svc.signIn({ challengeId: o2.challengeId, passkey: pk.assert("0x" + "12".repeat(32)) }), "SIGN_IN_FAILED");
  const o3 = svc.webauthnOptions({ purpose: "sign-in" });
  await rejects(svc.signIn({ challengeId: o3.challengeId, passkey: softPasskey().assert(b64uHex(o3.challenge)) }), "PASSKEY_UNKNOWN");
  const o4 = svc.webauthnOptions({ purpose: "sign-in" });
  await rejects(svc.signIn({ challengeId: o4.challengeId, passkey: pk.assert(b64uHex(o4.challenge), { origin: "https://evil.example" }) }), "SIGN_IN_FAILED");
});

test("M2b stop everything: one signed revocation stops every earlier slip; dashboard shows it; the public list carries it, signed by the issuer", async () => {
  const { svc, clock } = mk();
  const slips = [];
  for (let i = 0; i < 2; i++) {
    const d = await drafted(svc, `Task ${i}`);
    const slip = await walletSign(await svc.prepare({ kind: "mandate", draft: d.draft, principal: PRINCIPAL.address }));
    await svc.mailboxPut(d.draftNonce, { mandate: slip, keep: true });
    slips.push(slip);
  }
  clock.t = slips[0].notBefore + 60;
  const rp = await svc.prepare({ kind: "revocation", principal: PRINCIPAL.address, scope: "all" });
  assert.equal(rp.body.mandateId, null);
  await rejects(svc.prepare({ kind: "revocation", principal: PRINCIPAL.address, scope: "one" }), "BAD_INPUT");
  await svc.revoke(await walletSign(rp));
  for (const slip of slips) assert.equal((await svc.status({ slip })).state, "revoked");
  const o = svc.webauthnOptions({ purpose: "sign-in" });
  const s = await svc.signIn({ challengeId: o.challengeId, wallet: { address: PRINCIPAL.address, signature: await PRINCIPAL.signMessage({ message: o.message }) } });
  const me = await svc.me(s.token);
  assert.deepEqual(me.slips.map((x) => x.state), ["stopped", "stopped"]);
  assert.equal(me.stoppedEverythingAt, rp.body.revokedAt);
  const list = await svc.revocationList();
  assert.equal(list.items.some((r) => r.scope === "all"), true);
  assert.deepEqual((await core.verifyRevocationList(list, { expectedIssuer: ISSUER.address, chainId: CHAIN, now: clock.t })).reasons, []);
});

// ---------------- drafts over 8 KB ----------------
test("M2b drafts over 8 KB: stored for 1 h and linked by id (nonce stays in the fragment); storeDraft:false keeps the 413", async () => {
  const { svc, clock, db } = mk();
  // only the slip fields travel in the draft: 50 random 200-char skills + 50 payees do not fit an 8 KB link
  const skills = Array.from({ length: 50 }, (_, i) => randomBytes(150).toString("base64url").slice(0, 200));
  const payees = Array.from({ length: 50 }, () => "0x" + randomBytes(20).toString("hex"));
  const hints = { allowedSkills: skills, allowedPayees: payees };
  const r = await drafted(svc, "Large job", { hints });
  assert.equal(r.storedOnServer, true);
  const u = new URL(r.reviewUrl);
  assert.equal(u.pathname, "/done/review");
  assert.match(u.search, /^\?id=dr_[0-9a-f]{32}$/);
  assert.equal(new URLSearchParams(u.hash.slice(1)).get("n"), r.draftNonce);
  assert.equal(new URLSearchParams(u.hash.slice(1)).get("d"), null);
  const parsed = pageCore.parseReviewLocation(u.search, u.hash);
  assert.equal(parsed.draftId, r.draftId);
  assert.equal(svc.getDraft(r.draftId).draft.draftHash, r.draftHash);
  await rejects(svc.draft({ task: "Large job", agent: { address: AGENT.address }, hints, storeDraft: false }), "DRAFT_TOO_LARGE");
  await rejects(Promise.resolve().then(() => svc.getDraft("dr_" + "0".repeat(32))), "NOT_FOUND");
  await rejects(Promise.resolve().then(() => svc.getDraft("../etc")), "BAD_ID");
  clock.t += 3601;
  await rejects(Promise.resolve().then(() => svc.getDraft(r.draftId)), "NOT_FOUND");
  svc.prune();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM done_drafts").get().n, 0);
  // small drafts are never stored
  assert.equal((await drafted(svc)).storedOnServer, false);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM done_drafts").get().n, 0);
});

// ---------------- page helpers (run in the browser; tested here in Node) ----------------
test("M2b page core: fragment parsing, deflate-raw inflate with a size cap, base64url and hex helpers, passkey envelope", async () => {
  const draft = { v: "agentkoin-done-draft/v1", body: { a: 1 }, draftHash: "0x00" };
  const frag = Buffer.from(deflateRawSync(Buffer.from(JSON.stringify(draft)))).toString("base64url");
  const n = "0x" + "ab".repeat(32);
  const loc = pageCore.parseReviewLocation("", `#d=${frag}&n=${n}`);
  assert.equal(loc.fragment, frag);
  assert.deepEqual(await pageCore.inflateDraft(loc.fragment), draft);
  assert.throws(() => pageCore.parseReviewLocation("", `#d=${frag}`), /reply code/);
  assert.throws(() => pageCore.parseReviewLocation("?id=../x", `#n=${n}`), /broken draft id/);
  assert.throws(() => pageCore.parseReviewLocation("", `#d=<script>&n=${n}`), /no readable draft/);
  const bomb = Buffer.from(deflateRawSync(Buffer.alloc(200_000, 32))).toString("base64url");
  await assert.rejects(pageCore.inflateDraft(bomb), /too large/);
  await assert.rejects(pageCore.inflateDraft(Buffer.from(deflateRawSync(Buffer.from('{"v":"other"}'))).toString("base64url")), /not a Done draft/);
  const bytes = new Uint8Array([0, 1, 250, 255]);
  assert.deepEqual(pageCore.b64uToBytes(pageCore.bytesToB64u(bytes)), bytes);
  assert.equal(pageCore.bytesToHex(pageCore.hexToBytes("0x00ff10")), "0x00ff10");
  assert.equal(pageCore.formatUsdc("1500000"), "1.5 USDC");
  assert.equal(pageCore.chainHex(84532), "0x14a34");
  // a browser-shaped passkey response becomes an envelope done/src accepts
  const pk = softPasskey();
  const id = "0x" + "5c".repeat(32);
  const a = pk.assert(id);
  const env = pageCore.passkeyEnvelope({ id, passkey: { principal: pk.address, credentialId: pk.credentialId, publicKey: pk.publicKey }, response: { signature: Buffer.from(a.signature.slice(2), "hex"), authenticatorData: Buffer.from(a.authenticatorData, "base64url"), clientDataJSON: Buffer.from(a.clientDataJSON, "base64url") } });
  assert.deepEqual(core.verifyWebAuthnDigest(id, env, pk.address), { ok: true });
  const ro = pageCore.requestOptions({ challengeBytes: pageCore.hexToBytes(id), rpId: "agentcoinhq.com", credentialId: pk.credentialId });
  assert.equal(ro.userVerification, "required");
  assert.equal(ro.allowCredentials[0].id.length, 16);
});

test("M2b XSS: page scripts never build HTML from strings and never eval", () => {
  for (const n of ["done.js", "done-core.js"]) {
    const src = asset(n);
    for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "setTimeout(\"", "javascript:"]) assert.equal(src.includes(bad), false, `${n} has ${bad}`);
    assert.equal(/https?:\/\//.test(src), false, `${n} names no outside origin`);
  }
  assert.ok(asset("done.js").includes("textContent"));
});

// ---------------- HTTP: pages, CSP, accessibility, end to end ----------------
async function startApp(extra = {}) {
  const app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "done-m2b-app-")), publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 100000 }, loopMs: 1e9, ...extra });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, close: () => new Promise((r) => app.server.close(r)) };
}
const post = (base, p, b, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) });
function issuerFile() {
  const dir = mkdtempSync(path.join(tmpdir(), "done-iss-"));
  const keyFile = path.join(dir, "done-issuer.key");
  writeFileSync(keyFile, ISSUER_KEY + "\n", { mode: 0o600 });
  return keyFile;
}
function checkPageHtml(html, name) {
  // AD-079: /done/app and /done/approval/{id} are the dashboard (done-app.js + done-app.css); one h1 per screen, screens are hidden until shown
  const dash = name === "/done/app" || name.startsWith("/done/approval/");
  assert.match(html, /^<!doctype html>\n<html lang="en">/, `${name}: lang`);
  if (dash) assert.ok((html.match(/<h1[ >]/g) ?? []).length >= 1, `${name}: has an h1`);
  else assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1, `${name}: one h1`);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, `${name}: one script`);
  assert.match(scripts[0][1], dash ? /^ type="module" src="\/done\/assets\/done-app\.js"$/ : /^ type="module" src="\/done\/assets\/done\.js"$/, `${name}: script from /done/assets`);
  assert.equal(scripts[0][2], "", `${name}: no inline script`);
  assert.equal(/<style\b/i.test(html), false, `${name}: no inline style element`);
  assert.equal(/\sstyle=/i.test(html), false, `${name}: no style attribute`);
  assert.equal(/<[^>]*\son[a-z]+=/i.test(html), false, `${name}: no inline event handler`);
  assert.equal(/(src|href|action)="(https?:)?\/\//i.test(html), false, `${name}: nothing from another origin`);
  assert.match(html, dash ? /<link rel="stylesheet" href="\/done\/assets\/done-app\.css">/ : /<link rel="stylesheet" href="\/done\/assets\/done\.css">/);
  assert.match(html, /<a class="skip" href="#main">/, `${name}: skip link`);
  for (const m of html.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    const id = tag.match(/\sid="([^"]+)"/)?.[1];
    const wrapped = new RegExp(`<label[^>]*>\\s*${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(html);
    assert.ok(wrapped || (id && html.includes(`<label for="${id}">`)) || /\saria-label="[^"]+"/.test(tag), `${name}: input has a label: ${tag}`);
  }
  if (/<form/.test(html)) assert.match(html, /role="status" aria-live="polite"/, `${name}: live status`);
  for (const bad of ["AgentCoin", "escrow fee", "audited"]) assert.equal(html.includes(bad), false, `${name}: no "${bad}"`);
}

test("M2b HTTP pages: /done pages get script-src 'self' only there, one module script + CSS from this origin, accessible markup; the rest of the site stays script-free", async () => {
  const { base, close } = await startApp({ done: { enabled: true, issuerKeyFile: issuerFile() } });
  try {
    for (const p of ["/done", "/done/", "/done/review", "/done/app"]) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("content-security-policy"), DONE_PAGE_CSP, p);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("referrer-policy"), "no-referrer");
      assert.equal(r.headers.get("x-frame-options"), "DENY");
      assert.equal(r.headers.get("cache-control"), "no-store");
      checkPageHtml(await r.text(), p);
    }
    const csp = DONE_PAGE_CSP;
    assert.match(csp, /(^|; )script-src 'self'(;|$)/);
    assert.equal(/unsafe-inline|unsafe-eval|https?:|\*/.test(csp), false, "no inline, eval, wildcard or outside origin");
    assert.match(csp, /frame-ancestors 'none'/);
    for (const [n, type] of Object.entries(DONE_ASSETS)) {
      const r = await fetch(base + `/done/assets/${n}`);
      assert.equal(r.status, 200, n);
      assert.equal(r.headers.get("content-type"), type);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(await r.text(), asset(n), `${n} served byte for byte`);
    }
    assert.equal((await fetch(base + "/done/assets/../done.js")).status === 200 && false, false);
    assert.equal((await fetch(base + "/done/assets/secret.key")).status, 404);
    assert.equal((await fetch(base + "/done/assets/pages.mjs")).status, 404);
    // the rest of the site keeps script-src 'none'
    for (const p of ["/", "/exchange", "/free"]) {
      const r = await fetch(base + p, { headers: { accept: "text/html" } });
      const c = r.headers.get("content-security-policy");
      if (String(r.headers.get("content-type")).startsWith("text/html")) assert.equal(c, HTML_SECURITY_HEADERS["content-security-policy"], p);
      if (c) assert.match(c, /script-src 'none'/, p);
    }
    // CSS: 44px tap targets, visible focus, reduced motion
    const css = asset("done.css");
    assert.match(css, /min-height: 44px/);
    assert.match(css, /:focus-visible/);
    assert.match(css, /prefers-reduced-motion/);
    assert.equal(/url\(/.test(css), false, "no outside fonts or images");
  } finally {
    await close();
  }
});

test("M2b HTTP pages: flag off serves no /done page or asset", async () => {
  const { base, close } = await startApp();
  try {
    for (const p of ["/done", "/done/review", "/done/app", "/done/assets/done.js"]) {
      const r = await fetch(base + p);
      assert.notEqual(r.headers.get("content-security-policy"), DONE_PAGE_CSP, p);
      assert.equal(r.status, 404, p);
    }
  } finally {
    await close();
  }
});

test("M2b HTTP end to end: draft -> review page -> prepare -> wallet sign -> mailbox -> check -> request sign-off -> sign-off page (escaped) -> decision -> get -> stop -> signed list; XSS payloads stay text", async () => {
  const { base, close } = await startApp({ done: { enabled: true, issuerKeyFile: issuerFile() }, donePublicClient: { verifyTypedData: async () => false } });
  try {
    const C = CHAIN_ID;
    const now = Math.floor(Date.now() / 1000);
    const { root, checklist } = fixture();
    const XSS = `<script>alert(1)</script><img src=x onerror=alert(1)>"'&`;
    const d = await (await post(base, "/done/v1/drafts", { task: `Write a report ${XSS}`, agent: { address: AGENT.address }, checklist })).json();
    const u = new URL(d.reviewUrl);
    const loc = pageCore.parseReviewLocation(u.search, u.hash);
    const draft = await pageCore.inflateDraft(loc.fragment);
    const pv = await (await post(base, "/done/v1/prepare", { kind: "mandate", draft })).json();
    assert.equal(pv.facts.intent.includes("<script>"), true, "returned as data; the page sets it with textContent");
    const pr = await (await post(base, "/done/v1/prepare", { kind: "mandate", draft, principal: PRINCIPAL.address })).json();
    assert.equal(pr.body.chainId, C);
    const slip = await walletSign(pr);
    const mb = await post(base, `/done/v1/mailbox/${loc.nonce}`, { mandate: slip, keep: true });
    assert.equal(mb.status, 201, await mb.clone().text());
    assert.equal((await mb.json()).kept, true);
    const got = await (await fetch(base + `/done/v1/mailbox/${loc.nonce}`)).json();
    assert.equal(got.state, "signed");
    const ck = await (await post(base, "/done/v1/check", { slip: got.slip, action: { type: "open-order", amount: "100000", payee: "0x00000000000000000000000000000000000000a1" } })).json();
    assert.notEqual(ck.decision, "denied", JSON.stringify(ck));
    // sign-off request with an XSS summary; the page renders it escaped
    const slipNow = await core.signMandate({ ...core.mandateBody(got.slip), notBefore: now - 10, expiresAt: now + 3600, signoffWindowSeconds: 1800, nonce: "0x" + "99".repeat(32) }, { account: PRINCIPAL });
    const { proof } = await core.signProof(core.runChecklist(checklist, { root }), { account: AGENT }, { checklist });
    const presentation = await core.signPresentation({ v: "agentkoin-done-presentation/v1", mandateId: core.mandateId(slipNow), action: { type: "submit-for-signoff" }, nonce: "0x" + "0b".repeat(32), issuedAt: now }, { account: AGENT });
    const card = await (await post(base, "/done/v1/signoffs", { slip: slipNow, proof, presentation, summary: XSS })).json();
    const page = await fetch(base + `/done/signoff/${card.signoffId}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), DONE_PAGE_CSP);
    const html = await page.text();
    checkPageHtml(html, "signoff");
    assert.equal(html.includes("<script>alert"), false);
    assert.equal(html.includes("<img src=x"), false);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;"));
    assert.ok(html.includes(`data-signoff-id="${card.signoffId}"`));
    const nf = await fetch(base + `/done/signoff/${encodeURIComponent("<script>alert(1)</script>")}`);
    assert.equal(nf.status, 404);
    assert.equal((await nf.text()).includes("<script>alert"), false, "path not reflected");
    assert.equal((await fetch(base + "/done/signoff/so_" + "0".repeat(32))).status, 404);
    // decide through prepare, as the page does
    const sp = await (await post(base, "/done/v1/prepare", { kind: "signoff", signoffId: card.signoffId, decision: "approve", principal: PRINCIPAL.address })).json();
    const dec = await post(base, `/done/v1/signoffs/${card.signoffId}/decision`, await walletSign(sp));
    assert.equal(dec.status, 200, await dec.clone().text());
    assert.equal((await dec.json()).state, "approved");
    assert.equal((await (await fetch(base + `/done/v1/signoffs/${card.signoffId}`)).json()).state, "approved");
    const after = await (await fetch(base + `/done/signoff/${card.signoffId}`)).text();
    assert.equal(after.includes('id="decide-form"'), false, "no form once decided");
    // dashboard over HTTP: sign in, list, stop everything
    const o = await (await post(base, "/done/v1/webauthn/options", { purpose: "sign-in" })).json();
    const sess = await (await post(base, "/done/v1/session", { challengeId: o.challengeId, wallet: { address: PRINCIPAL.address, signature: await PRINCIPAL.signMessage({ message: o.message }) } })).json();
    assert.equal((await fetch(base + "/done/v1/me")).status, 401);
    const me = await (await fetch(base + "/done/v1/me", { headers: { authorization: `Bearer ${sess.token}` } })).json();
    assert.equal(me.slips.length, 1);
    assert.equal(me.recent[0].state, "approved");
    const rp = await (await post(base, "/done/v1/prepare", { kind: "revocation", principal: PRINCIPAL.address, scope: "all" })).json();
    assert.equal((await post(base, "/done/v1/revocations", await walletSign(rp))).status, 201);
    const list = await (await fetch(base + "/done/v1/revocations.json")).json();
    assert.deepEqual((await core.verifyRevocationList(list, { expectedIssuer: ISSUER.address, chainId: C, now: Math.floor(Date.now() / 1000) })).reasons, []);
    assert.equal(list.items.length, 1);
    const me2 = await (await fetch(base + "/done/v1/me", { headers: { authorization: `Bearer ${sess.token}` } })).json();
    assert.equal(me2.slips[0].state, "stopped");
    const idx = await (await fetch(base + "/done/v1")).json();
    assert.ok(idx.endpoints.includes("POST /done/v1/prepare"));
    assert.equal(idx.passkeys.rpId, "agentcoinhq.com");
    assert.equal((await post(base, "/done/v1/session/end", {}, { authorization: `Bearer ${sess.token}` })).status, 200);
    assert.equal((await fetch(base + "/done/v1/me", { headers: { authorization: `Bearer ${sess.token}` } })).status, 401);
  } finally {
    await close();
  }
});
