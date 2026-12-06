// AD-068 M2a: AgentKoin Done server logic shared by the HTTP routes (http.mjs) and the MCP tools (tools.mjs).
// The pure rules live in done/src (TypeScript, run by Node type stripping, Node >= 22.18); they are loaded lazily, only
// when the Done flag is on, so a service with the flag off never imports them.
import { createHash, randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { getAddress, isAddress } from "viem";
import { DoneStore } from "./store.mjs";

/** AD-078: one plain line for a tool-call approval (shown to the person, signed in the decision). */
export function approvalSummary(action) {
  if (action?.type !== "tool-call") return `${action?.type ?? "action"}`.slice(0, 600);
  const subj = typeof action.subject === "string" && action.subject ? `: ${action.subject.length > 400 ? action.subject.slice(0, 400) + "…" : action.subject}` : "";
  return `Run ${action.tool}${action.host ? ` (${action.host})` : ""}${subj}`.slice(0, 600);
}

let corePromise = null;
/** done/src/index.ts, imported once. */
export function loadCore() {
  corePromise ??= import("../../done/src/index.ts");
  return corePromise;
}

export const DONE_LIMITS = Object.freeze({
  draftFragmentBytes: 8192,
  slipBytes: 16_384,
  summaryChars: 500,
  clockSkewSeconds: 300,
  revocationListMaxAgeSeconds: 60,
  storedDraftBytes: 65_536,
  sessionSeconds: 1800,
  sessions: 5000,
});

export class DoneError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = { code, ...extra };
  }
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const UINT = /^(0|[1-9][0-9]{0,30})$/;
const SIGNOFF_ID = /^so_[0-9a-f]{32}$/;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const plain = (x) => JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

/**
 * o: { db, chainId, publicUrl, now?: () => unix seconds, verifier?: TypedDataVerifier, issuer?: () => {address, account} | null }
 */
export class DoneService {
  constructor(o) {
    this.store = o.store ?? new DoneStore(o.db);
    this.chainId = Number(o.chainId);
    this.publicUrl = String(o.publicUrl ?? "").replace(/\/$/, "");
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.verifier = o.verifier;
    this.issuer = o.issuer ?? (() => null);
    this.messageVerifier = o.messageVerifier;
    this.webauthn = o.webauthn ?? {};
    this.sessions = new Map();
    this.callback = o.callback ?? null;
    this.pendingCallbacks = [];
    this._list = null;
  }
  url(p) {
    return `${this.publicUrl}${p}`;
  }

  // ---- draft_permission ----
  async draft(a) {
    const core = await loadCore();
    if (!isObj(a)) throw new DoneError(400, "BAD_INPUT", "input must be an object");
    if (typeof a.task !== "string" || a.task.trim().length < 2 || a.task.length > 2000) throw new DoneError(400, "BAD_INPUT", "task: 2..2000 chars");
    if (!isObj(a.agent) || !isAddress(String(a.agent.address ?? ""))) throw new DoneError(400, "BAD_INPUT", "agent.address must be an address");
    const now = this.now();
    let draft;
    try {
      draft = core.buildDraft({ task: a.task, agent: { address: a.agent.address, ...(a.agent.erc8004Id ? { erc8004Id: String(a.agent.erc8004Id) } : {}) }, chainId: this.chainId, now, checklist: a.checklist, hints: a.hints, context: a.context });
    } catch (e) {
      throw new DoneError(422, "DRAFT_INVALID", String(e.message).slice(0, 300));
    }
    const draftNonce = "0x" + randomBytes(32).toString("hex");
    const fragment = b64u(deflateRawSync(Buffer.from(core.jcs(draft), "utf8")));
    let storedId = null;
    if (fragment.length > DONE_LIMITS.draftFragmentBytes) {
      // too big for a link: keep the draft here for 1 h and link to it by id; the mailbox nonce stays in the fragment
      if (a.storeDraft === false) throw new DoneError(413, "DRAFT_TOO_LARGE", `draft is larger than ${DONE_LIMITS.draftFragmentBytes} bytes once encoded and storeDraft is false; shorten the task or the checklist`);
      if (Buffer.byteLength(core.jcs(draft)) > DONE_LIMITS.storedDraftBytes) throw new DoneError(413, "DRAFT_TOO_LARGE", `draft is larger than ${DONE_LIMITS.storedDraftBytes} bytes; shorten the task or the checklist`);
      storedId = "dr_" + randomBytes(16).toString("hex");
      this.store.putDraft(storedId, draft, now);
    }
    let typedData = null;
    if (draft.body.principal) {
      // the wallet is known: the exact EIP-712 request a wallet can sign without the review page
      const body = core.finalizeDraft(draft, { principal: draft.body.principal });
      typedData = plain({ domain: core.doneDomain(this.chainId), types: { DoneMandate: core.DONE_TYPES.DoneMandate }, primaryType: "DoneMandate", message: core.mandateMessage(body), mandate: body, mandateId: core.mandateId(body) });
    }
    return {
      draft,
      sentence: draft.sentence,
      warnings: draft.warnings,
      questions: draft.questions,
      draftHash: draft.draftHash,
      draftNonce,
      reviewUrl: storedId ? this.url(`/done/review?id=${storedId}#n=${draftNonce}`) : this.url(`/done/review#d=${fragment}&n=${draftNonce}`),
      mailbox: this.url(`/done/v1/mailbox/${draftNonce}`),
      typedData,
      expiresAt: now + 3600,
      storedOnServer: !!storedId,
      ...(storedId ? { draftId: storedId, deletedAfterSeconds: 3600 } : {}),
      nextStep: "user-review",
    };
  }

  // ---- mailbox: the review page leaves the signed slip (or a decline) for the agent ----
  async mailboxPut(nonce, payload) {
    if (!HEX32.test(String(nonce))) throw new DoneError(400, "BAD_NONCE", "mailbox id must be 0x + 64 hex chars");
    if (!isObj(payload)) throw new DoneError(400, "BAD_INPUT", "body must be {mandate} or {declined: true}");
    const now = this.now();
    let item;
    if (payload.declined === true && payload.mandate === undefined) item = { state: "declined", at: now };
    else {
      const m = payload.mandate;
      if (!isObj(m)) throw new DoneError(400, "BAD_INPUT", "body must be {mandate} or {declined: true}");
      if (Buffer.byteLength(JSON.stringify(m)) > DONE_LIMITS.slipBytes) throw new DoneError(413, "SLIP_TOO_LARGE", `slip is larger than ${DONE_LIMITS.slipBytes} bytes`);
      const core = await loadCore();
      const v = await core.verifyMandate(m, { verifier: this.verifier, chainId: this.chainId });
      if (!v.valid) throw new DoneError(422, "SLIP_INVALID", "slip does not verify", { reasons: v.reasons });
      item = { state: "signed", mandate: m, mandateId: v.mandateId, at: now };
    }
    if (!this.store.mailboxPut(nonce.toLowerCase(), item, now)) throw new DoneError(409, "MAILBOX_USED", "this mailbox already holds a reply or was already read");
    this._resolveApproval(nonce.toLowerCase(), item);
    const kept = item.state === "signed" && payload.keep === true;
    if (kept) this.store.keepSlip({ mandateId: item.mandateId, principal: getAddress(item.mandate.principal), slip: item.mandate, expiresAt: item.mandate.expiresAt }, now);
    return { accepted: true, state: item.state, ...(item.mandateId ? { mandateId: item.mandateId } : {}), kept, nextStep: "return-to-agent" };
  }
  mailboxTake(nonce) {
    if (!HEX32.test(String(nonce))) throw new DoneError(400, "BAD_NONCE", "mailbox id must be 0x + 64 hex chars");
    return this.store.mailboxTake(nonce.toLowerCase(), this.now());
  }

  // ---- state for check_mandate ----
  async _state(core, slip) {
    let id;
    try {
      id = core.mandateId(slip);
    } catch {
      return {};
    }
    const principal = isAddress(String(slip.principal ?? "")) ? getAddress(slip.principal) : null;
    const sp = this.store.spend(id);
    return { spent: sp.spent, open: sp.open, revocations: principal ? this.store.revocationEntries(principal) : [], usedNonces: this.store.usedNonces(id) };
  }

  // ---- check_mandate (pure decision; records nothing) ----
  async check({ slip, action, presentation } = {}) {
    if (!isObj(slip)) throw new DoneError(400, "BAD_INPUT", "slip (a signed agentkoin-done-mandate/v1) is required");
    const core = await loadCore();
    const state = await this._state(core, slip);
    const principal = isAddress(String(slip.principal ?? "")) ? getAddress(slip.principal) : null;
    const rules = this._rules(principal);
    const r = await core.checkMandate(slip, action, state, { now: this.now(), chainId: this.chainId, verifier: this.verifier, ...(presentation ? { presentation } : {}), ...(rules ?? {}) });
    if (r.decision === "needs-human") r.ask = { tool: "approve_action", http: this.url("/done/v1/approve"), note: "returns a review link for the person right away; keep working and poll get_signoff or take the callback" };
    return r;
  }

  // ---- get_permission_status ----
  async status(a = {}) {
    const core = await loadCore();
    if (a.draftNonce !== undefined) {
      const item = this.mailboxTake(a.draftNonce);
      if (!item) return { state: "waiting", nextStep: "wait-for-user", note: "no reply yet, or the reply was already read, or the 1 h mailbox expired" };
      if (item.state === "declined") return { state: "declined", nextStep: "stop" };
      const out = { state: "signed", slip: item.mandate, mandateId: item.mandateId, deliveredOnce: true, nextStep: "keep-slip" };
      if (a.draftHash !== undefined) out.matchesDraft = this._matchesDraft(core, item.mandate, a.draftHash);
      out.remaining = (await this.check({ slip: item.mandate, action: { type: "open-order", amount: "0" } }).catch(() => null))?.remaining ?? null;
      return out;
    }
    if (isObj(a.slip)) {
      const v = await core.verifyMandate(a.slip, { verifier: this.verifier, chainId: this.chainId });
      if (!v.valid) return { state: "invalid", reasons: v.reasons, nextStep: "stop" };
      const now = this.now();
      const st = await this._state(core, a.slip);
      const sp = BigInt(st.spent ?? "0");
      const remaining = { perOrder: a.slip.maxPerOrder, total: (BigInt(a.slip.maxTotal) > sp ? BigInt(a.slip.maxTotal) - sp : 0n).toString(), open: Math.max(0, a.slip.maxOpenOrders - (st.open ?? 0)) };
      if (core.isRevoked(a.slip, st.revocations).revoked) return { state: "revoked", mandateId: v.mandateId, remaining, nextStep: "stop" };
      if (now >= a.slip.expiresAt) return { state: "expired", mandateId: v.mandateId, remaining, nextStep: "stop" };
      if (now < a.slip.notBefore) return { state: "not-yet-valid", mandateId: v.mandateId, remaining, nextStep: "wait" };
      return { state: "active", mandateId: v.mandateId, remaining, expiresAt: a.slip.expiresAt, nextStep: "proceed" };
    }
    throw new DoneError(400, "BAD_INPUT", "give draftNonce (after draft_permission) or slip");
  }
  _matchesDraft(core, m, hash) {
    if (!HEX32.test(String(hash))) return false;
    const { signature: _s, nonce: _n, ...rest } = core.mandateBody(m);
    return [null, rest.principal].some((principal) => core.draftHash({ ...rest, principal }).toLowerCase() === String(hash).toLowerCase());
  }

  // ---- request_signoff ----
  async requestSignoff(a = {}) {
    const core = await loadCore();
    const { slip, proof, presentation } = a;
    if (!isObj(slip) || !isObj(proof) || !isObj(presentation)) throw new DoneError(400, "BAD_INPUT", "slip, proof (agentkoin-done-proof/v1) and presentation (agentkoin-done-presentation/v1, action submit-for-signoff) are required");
    const orderId = a.orderId === undefined || a.orderId === null ? "" : String(a.orderId);
    if (orderId.length > 80) throw new DoneError(400, "BAD_INPUT", "orderId: at most 80 chars");
    const summary = a.summary === undefined ? "" : a.summary;
    if (typeof summary !== "string" || summary.length > DONE_LIMITS.summaryChars) throw new DoneError(400, "BAD_INPUT", `summary: a string of at most ${DONE_LIMITS.summaryChars} chars`);
    if (a.amount !== undefined && !UINT.test(String(a.amount))) throw new DoneError(400, "BAD_INPUT", "amount: USDC base units, decimal string");
    const callbackUrl = this._validCallback(a.callbackUrl);
    const now = this.now();
    const mv = await core.verifyMandate(slip, { verifier: this.verifier, chainId: this.chainId });
    if (!mv.valid) throw new DoneError(422, "SLIP_INVALID", "slip does not verify", { reasons: mv.reasons });
    const id = mv.mandateId;
    if (now < slip.notBefore || now >= slip.expiresAt) throw new DoneError(409, now < slip.notBefore ? "SLIP_NOT_YET_VALID" : "SLIP_EXPIRED", "slip is outside its valid time");
    const st = await this._state(core, slip);
    if (core.isRevoked(slip, st.revocations).revoked) throw new DoneError(409, "SLIP_REVOKED", "slip was revoked by its signer");
    if (!slip.checklistHash) throw new DoneError(422, "SLIP_HAS_NO_CHECKLIST", "this slip has no checklist, so there is nothing to sign off");
    if (a.amount !== undefined && BigInt(a.amount) > BigInt(slip.maxPerOrder)) throw new DoneError(422, "OVER_PER_ORDER", "amount is above the slip's per-order limit");
    const pv = await core.verifyProof(proof);
    if (!pv.valid) throw new DoneError(422, "PROOF_INVALID", "proof does not verify", { reasons: pv.reasons });
    if (String(proof.checklistHash).toLowerCase() !== String(slip.checklistHash).toLowerCase()) throw new DoneError(422, "CHECKLIST_MISMATCH", "proof is for a different checklist than the slip");
    if (proof.outcome !== "done") throw new DoneError(422, "PROOF_NOT_DONE", `proof outcome is ${proof.outcome}; a sign-off needs outcome done`, { outcome: proof.outcome });
    const pr = await core.verifyPresentation(presentation, { expectedAgent: slip.agent, mandateId: id, now });
    if (!pr.valid) throw new DoneError(403, "PRESENTATION_INVALID", "presentation does not verify", { reasons: pr.reasons });
    if (presentation.action?.type !== "submit-for-signoff") throw new DoneError(403, "PRESENTATION_INVALID", "presentation action must be submit-for-signoff");
    if ((presentation.action.orderId ?? "") !== orderId) throw new DoneError(403, "PRESENTATION_INVALID", "presentation orderId differs from orderId");
    const proofId = pv.proofId.toLowerCase();
    const existing = this.store.findSignoff(id, proofId, orderId);
    if (existing) return { ...this._card(existing), idempotent: true };
    if (!this.store.useNonce(id, presentation.nonce, now)) throw new DoneError(409, "NONCE_REUSED", "presentation nonce was already used; sign a new presentation");
    const s = proof.summary ?? {};
    const checker = { outcome: proof.outcome, pass: s.pass ?? 0, fail: s.fail ?? 0, pending: s.pending ?? 0, skip: s.skip ?? 0 };
    const row = this.store.insertSignoff({
      id: "so_" + randomBytes(16).toString("hex"), mandate_id: id.toLowerCase(), principal: getAddress(slip.principal), agent: getAddress(slip.agent), chain_id: this.chainId,
      order_id: orderId, proof_id: proofId, checklist_hash: String(slip.checklistHash).toLowerCase(), not_before: slip.notBefore, summary, amount: a.amount ?? null,
      checker_json: JSON.stringify(checker), created_at: now, expires_at: now + Number(slip.signoffWindowSeconds),
    });
    if (callbackUrl) this.store.putCallback(row.id, callbackUrl, now);
    return { ...this._card(row), callbackRegistered: !!callbackUrl, retryAfterSeconds: 60 };
  }

  _card(row, { full = false } = {}) {
    const now = this.now();
    const state = row.state === "pending" && now > row.expires_at ? "expired" : row.state;
    const decision = row.decision_json ? JSON.parse(row.decision_json) : null;
    const STEP = { pending: "wait-for-user", approved: "proceed", partial: "proceed", rejected: "stop", expired: "stop" };
    const out = {
      signoffId: row.id,
      signoffUrl: this.url(`/done/signoff/${row.id}`),
      state,
      mandateId: row.mandate_id,
      proofId: row.proof_id,
      checklistHash: row.checklist_hash,
      orderId: row.order_id || null,
      amount: row.amount,
      requestedAt: row.created_at,
      expiresAt: row.expires_at,
      checkerSummary: JSON.parse(row.checker_json),
      nextStep: STEP[state],
    };
    if (state === "pending") {
      out.decide = {
        method: "POST",
        url: this.url(`/done/v1/signoffs/${row.id}/decision`),
        signer: row.principal,
        body: "signed agentkoin-done-signoff/v1 with these fields fixed: chainId, principal, mandateId, checklistHash, proofId, orderId, requestedAt",
        fixed: { chainId: row.chain_id, principal: row.principal, mandateId: row.mandate_id, checklistHash: row.checklist_hash, proofId: row.proof_id, orderId: row.order_id || null, requestedAt: row.created_at },
      };
    }
    if (decision) Object.assign(out, { signoff: decision, payoutBps: decision.decision === "approve" ? 10000 : decision.decision === "reject" ? 0 : decision.payoutBps, decidedAt: row.decided_at, releaseStatus: "not-connected-to-escrow-yet" });
    if (full) out.agentSays = row.summary;
    return out;
  }

  // ---- get_signoff ----
  getSignoff(id) {
    if (/^ap_[0-9a-f]{32}$/.test(String(id))) return this.getApproval(id);
    if (!SIGNOFF_ID.test(String(id))) throw new DoneError(400, "BAD_ID", "signoffId looks like so_ + 32 hex chars (or ap_ + 32 hex for an approval)");
    const row = this.store.getSignoff(id);
    if (!row) throw new DoneError(404, "NOT_FOUND", "no such sign-off");
    return this._card(row, { full: true });
  }

  // ---- decision (user-signed only; not an agent tool) ----
  async decide(id, signoff) {
    const core = await loadCore();
    if (!SIGNOFF_ID.test(String(id))) throw new DoneError(400, "BAD_ID", "signoffId looks like so_ + 32 hex chars");
    if (!isObj(signoff)) throw new DoneError(400, "BAD_INPUT", "body must be a signed agentkoin-done-signoff/v1");
    const row = this.store.getSignoff(id);
    if (!row) throw new DoneError(404, "NOT_FOUND", "no such sign-off");
    const now = this.now();
    if (row.state !== "pending") throw new DoneError(409, "ALREADY_DECIDED", `sign-off is already ${row.state}`);
    if (now > row.expires_at) throw new DoneError(409, "EXPIRED", "sign-off window has closed; no response counts as reject");
    const mism = [];
    const eq = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
    if (Number(signoff.chainId) !== row.chain_id) mism.push("chainId");
    if (!isAddress(String(signoff.principal ?? "")) || getAddress(signoff.principal) !== row.principal) mism.push("principal");
    if (!eq(signoff.mandateId, row.mandate_id)) mism.push("mandateId");
    if (!eq(signoff.proofId, row.proof_id)) mism.push("proofId");
    if (!eq(signoff.checklistHash, row.checklist_hash)) mism.push("checklistHash");
    if ((signoff.orderId ?? "") !== row.order_id) mism.push("orderId");
    if (signoff.requestedAt !== row.created_at) mism.push("requestedAt");
    if (mism.length) throw new DoneError(422, "SIGNOFF_MISMATCH", "signed sign-off does not match this card", { fields: mism });
    if (!(signoff.decidedAt >= row.created_at && signoff.decidedAt <= row.expires_at && Math.abs(signoff.decidedAt - now) <= DONE_LIMITS.clockSkewSeconds)) throw new DoneError(422, "DECIDED_AT", "decidedAt must be now (within 5 min) and inside the sign-off window");
    const v = await core.verifySignoff(signoff, { verifier: this.verifier });
    if (!v.valid) throw new DoneError(422, "SIGNOFF_INVALID", "sign-off does not verify", { reasons: v.reasons });
    if (signoff.decision !== "reject" && this.store.isMandateRevoked({ principal: row.principal, mandateId: row.mandate_id, notBefore: row.not_before, chainId: row.chain_id })) throw new DoneError(409, "SLIP_REVOKED", "the slip was revoked; only reject is accepted");
    const state = { approve: "approved", reject: "rejected", partial: "partial" }[signoff.decision];
    if (!this.store.decideSignoff(id, state, signoff, now)) throw new DoneError(409, "ALREADY_DECIDED", "sign-off was decided by another request");
    const card = this._card(this.store.getSignoff(id), { full: true });
    this._notify(id, "signoff.decided", { state: card.state, signoff: card });
    return card;
  }

  // ---- revocations ----
  async revoke(r) {
    const core = await loadCore();
    if (!isObj(r)) throw new DoneError(400, "BAD_INPUT", "body must be a signed agentkoin-done-revocation/v1");
    if (Number(r.chainId) !== this.chainId) throw new DoneError(422, "WRONG_CHAIN", `this service is chainId ${this.chainId}`);
    const now = this.now();
    if (!Number.isInteger(r.revokedAt) || r.revokedAt > now + DONE_LIMITS.clockSkewSeconds) throw new DoneError(422, "REVOKED_AT", "revokedAt must not be in the future");
    const v = await core.verifyRevocation(r, { verifier: this.verifier });
    if (!v.valid) throw new DoneError(422, "REVOCATION_INVALID", "revocation does not verify", { reasons: v.reasons });
    const revocationId = core.revocationId(r);
    const added = this.store.addRevocation({ id: revocationId, principal: getAddress(r.principal), scope: r.scope, mandateId: r.mandateId, revokedAt: r.revokedAt, chainId: r.chainId, revocation: r }, now);
    if (added) this._list = null;
    return { accepted: true, revocationId, alreadyKnown: !added, list: this.url("/done/v1/revocations.json"), nextStep: "stop" };
  }

  /** Signed agentkoin-done-revocation-list/v1 (EIP-191 by the issuer key), rebuilt at most every 60 s or after a new revocation. */
  async revocationList() {
    const issuer = this.issuer();
    if (!issuer) throw new DoneError(503, "REVOCATION_LIST_UNAVAILABLE", "the revocation list issuer key is not configured on this service");
    const now = this.now();
    if (this._list && now < this._list.issuedAt + DONE_LIMITS.revocationListMaxAgeSeconds) return this._list;
    const core = await loadCore();
    this._list = await core.buildRevocationList(this.store.allRevocations(this.chainId), { account: issuer.account }, { chainId: this.chainId, issuedAt: now, maxAgeSeconds: DONE_LIMITS.revocationListMaxAgeSeconds, verifier: this.verifier });
    return this._list;
  }
  issuerAddress() {
    return this.issuer()?.address ?? null;
  }

  // ---- spend counters (internal; the Exchange hooks call this in M3) ----
  async recordSpend(a = {}) {
    const core = await loadCore();
    if (!isObj(a.slip)) throw new DoneError(400, "BAD_INPUT", "slip is required");
    if (a.amount !== undefined && !UINT.test(String(a.amount))) throw new DoneError(400, "BAD_INPUT", "amount: USDC base units, decimal string");
    if (a.openDelta !== undefined && ![-1, 0, 1].includes(a.openDelta)) throw new DoneError(400, "BAD_INPUT", "openDelta: -1, 0 or 1");
    const v = await core.verifyMandate(a.slip, { verifier: this.verifier, chainId: this.chainId });
    if (!v.valid) throw new DoneError(422, "SLIP_INVALID", "slip does not verify", { reasons: v.reasons });
    const r = this.store.recordSpend({ mandateId: v.mandateId, principal: getAddress(a.slip.principal), agent: getAddress(a.slip.agent), amount: String(a.amount ?? "0"), openDelta: a.openDelta ?? 0, expiresAt: a.slip.expiresAt }, this.now());
    return { mandateId: v.mandateId, ...r };
  }

  // ---- M2b: stored drafts (only drafts too large for a link) ----
  getDraft(id) {
    if (!/^dr_[0-9a-f]{32}$/.test(String(id))) throw new DoneError(400, "BAD_ID", "draft id looks like dr_ + 32 hex chars");
    const r = this.store.getDraft(id, this.now());
    if (!r) throw new DoneError(404, "NOT_FOUND", "no such draft, or it expired (1 h)");
    return { draft: r.draft, expiresAt: r.expiresAt };
  }

  // ---- M2b: prepare (what the review, sign-off and dashboard pages sign) ----
  /**
   * Builds the exact object a person signs, from server-side rules only (never from text an agent wrote): the body, its
   * id (EIP-712 digest, also the passkey challenge), the wallet typed-data request and, for slips, the plain sentence.
   */
  async prepare(a = {}) {
    const core = await loadCore();
    const now = this.now();
    const principal = a.principal === undefined || a.principal === null ? null : String(a.principal);
    if (principal !== null && !isAddress(principal)) throw new DoneError(400, "BAD_INPUT", "principal must be an address (wallet, or passkey address)");
    let passkeyId = null;
    if (a.passkey !== undefined) {
      const pk = this.store.getPasskey(String(a.passkey?.credentialId ?? ""));
      if (!pk) throw new DoneError(404, "PASSKEY_UNKNOWN", "this passkey is not registered here; register it first");
      if (principal && getAddress(principal) !== pk.principal) throw new DoneError(422, "PASSKEY_MISMATCH", "principal is not this passkey's address");
      passkeyId = pk.passkeyId;
    }
    const typed = (primaryType, message) => plain({ domain: core.doneDomain(this.chainId), types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }], [primaryType]: core.DONE_TYPES[primaryType] }, primaryType, message });
    if (a.kind === "mandate") {
      if (!isObj(a.draft)) throw new DoneError(400, "BAD_INPUT", "draft (agentkoin-done-draft/v1) is required");
      if (Number(a.draft.body?.chainId) !== this.chainId) throw new DoneError(422, "WRONG_CHAIN", `this service is chainId ${this.chainId}`);
      if (core.draftHash(a.draft.body).toLowerCase() !== String(a.draft.draftHash ?? "").toLowerCase()) throw new DoneError(422, "DRAFT_INVALID", "draftHash does not match the draft body");
      const b = a.draft.body;
      const facts = { agent: b.agent, agentErc8004Id: b.agentErc8004Id ?? null, intent: b.intent, maxPerOrder: b.maxPerOrder, maxTotal: b.maxTotal, maxOpenOrders: b.maxOpenOrders, notBefore: b.notBefore, expiresAt: b.expiresAt, signoffWindowSeconds: b.signoffWindowSeconds, rails: b.rails, alwaysAsk: b.alwaysAsk, checklistHash: b.checklistHash, chainId: b.chainId };
      let sentence;
      try {
        sentence = core.mandateSentence({ ...b, principal: null });
      } catch (e) {
        throw new DoneError(422, "DRAFT_INVALID", String(e.message).slice(0, 300));
      }
      if (!principal) return { kind: "mandate", sentence, facts, nextStep: "choose-signer" };
      let body;
      try {
        body = core.finalizeDraft(a.draft, { principal });
      } catch (e) {
        throw new DoneError(422, "DRAFT_INVALID", String(e.message).slice(0, 300));
      }
      if (passkeyId) body = { ...body, passkeyId };
      const id = core.mandateId(body);
      return { kind: "mandate", sentence, facts, body, id, typedData: typed("DoneMandate", core.mandateMessage(body)), nextStep: "sign" };
    }
    if (!principal) throw new DoneError(400, "BAD_INPUT", "principal is required");
    if (a.kind === "signoff") {
      const row = this.store.getSignoff(String(a.signoffId ?? ""));
      if (!row) throw new DoneError(404, "NOT_FOUND", "no such sign-off");
      if (getAddress(principal) !== row.principal) throw new DoneError(422, "SIGNOFF_MISMATCH", "only the slip's signer can decide this sign-off");
      if (!["approve", "reject", "partial"].includes(a.decision)) throw new DoneError(400, "BAD_INPUT", "decision: approve, reject or partial");
      const note = a.note === undefined ? "" : String(a.note);
      if (note.length > 500) throw new DoneError(400, "BAD_INPUT", "note: at most 500 chars");
      const payoutBps = a.decision === "partial" ? Number(a.payoutBps) : a.decision === "approve" ? 10000 : 0;
      if (a.decision === "partial" && !(Number.isInteger(payoutBps) && payoutBps >= 1 && payoutBps <= 9999)) throw new DoneError(400, "BAD_INPUT", "payoutBps: 1..9999 for partial");
      const body = { v: core.SIGNOFF_VERSION, chainId: row.chain_id, principal: row.principal, mandateId: row.mandate_id, checklistHash: row.checklist_hash, proofId: row.proof_id, orderId: row.order_id || null, jobId: null, escrow: null, decision: a.decision, payoutBps, note, requestedAt: row.created_at, decidedAt: now, nonce: "0x" + randomBytes(32).toString("hex") };
      const val = core.validateSignoffBody(body);
      if (!val.valid) throw new DoneError(422, "SIGNOFF_INVALID", "sign-off body invalid", { errors: val.errors });
      return { kind: "signoff", body, id: core.signoffId(body), typedData: typed("DoneSignoff", core.signoffMessage(body)), nextStep: "sign" };
    }
    if (a.kind === "revocation") {
      if (!["one", "all"].includes(a.scope)) throw new DoneError(400, "BAD_INPUT", "scope: one or all");
      if (a.scope === "one" && !HEX32.test(String(a.mandateId ?? ""))) throw new DoneError(400, "BAD_INPUT", "mandateId is required for scope one");
      const body = { v: core.REVOCATION_VERSION, chainId: this.chainId, principal: getAddress(principal), scope: a.scope, mandateId: a.scope === "one" ? String(a.mandateId).toLowerCase() : null, revokedAt: now, nonce: "0x" + randomBytes(32).toString("hex") };
      const val = core.validateRevocationBody(body);
      if (!val.valid) throw new DoneError(422, "REVOCATION_INVALID", "revocation body invalid", { errors: val.errors });
      return { kind: "revocation", body, id: core.revocationId(body), typedData: typed("DoneRevocation", core.revocationMessage(body)), nextStep: "sign" };
    }
    if (a.kind === "permissions") {
      const body = { v: core.PERMISSIONS_VERSION, chainId: this.chainId, principal: getAddress(principal), rules: Array.isArray(a.rules) ? a.rules : [], issuedAt: now, nonce: "0x" + randomBytes(32).toString("hex") };
      const val = core.validatePermissionSetBody(body);
      if (!val.valid) throw new DoneError(422, "PERMISSIONS_INVALID", "rules are not valid", { errors: val.errors.slice(0, 20) });
      return { kind: "permissions", body, id: core.permissionSetId(body), typedData: typed("DonePermissionSet", core.permissionSetMessage(body)), nextStep: "sign" };
    }
    if (a.kind === "approval") {
      const row = this.store.getApproval(String(a.approvalId ?? ""));
      if (!row) throw new DoneError(404, "NOT_FOUND", "no such approval");
      if (getAddress(principal) !== row.principal) throw new DoneError(422, "APPROVAL_MISMATCH", "only the person the agent asked can answer this approval");
      if (!["approve", "deny"].includes(a.decision)) throw new DoneError(400, "BAD_INPUT", "decision: approve or deny");
      const action = JSON.parse(row.action_json);
      if (a.decision === "approve" && action.type !== "tool-call") throw new DoneError(422, "USE_REVIEW_PAGE", "money and publish approvals are approved by signing the one-off slip on the review page");
      const note = a.note === undefined ? "" : String(a.note);
      if (note.length > 500) throw new DoneError(400, "BAD_INPUT", "note: at most 500 chars");
      const body = { v: core.APPROVAL_DECISION_VERSION, chainId: this.chainId, principal: row.principal, approvalId: row.id, agent: row.agent, actionHash: core.actionHash(action), summary: approvalSummary(action), decision: a.decision, note, requestedAt: row.created_at, decidedAt: now, nonce: "0x" + randomBytes(32).toString("hex") };
      const val = core.validateApprovalDecisionBody(body);
      if (!val.valid) throw new DoneError(422, "DECISION_INVALID", "decision body invalid", { errors: val.errors });
      return { kind: "approval", body, id: core.approvalDecisionId(body), typedData: typed("DoneApprovalDecision", core.approvalDecisionMessage(body)), nextStep: "sign" };
    }
    throw new DoneError(400, "BAD_INPUT", "kind: mandate, signoff, revocation, permissions or approval");
  }

  // ---- M2b: passkeys (RP ID agentcoinhq.com) ----
  webauthnOptions(a = {}) {
    const purpose = a.purpose === "register" ? "register" : a.purpose === "sign-in" ? "sign-in" : null;
    if (!purpose) throw new DoneError(400, "BAD_INPUT", "purpose: register or sign-in");
    const now = this.now();
    const challengeId = "ch_" + randomBytes(16).toString("hex");
    const challenge = "0x" + randomBytes(32).toString("hex");
    this.store.putChallenge(challengeId, challenge, purpose, now);
    const rpId = this.webauthn.rpId ?? "agentcoinhq.com";
    const out = { challengeId, challenge: b64u(Buffer.from(challenge.slice(2), "hex")), rpId, timeoutMs: 120_000, userVerification: "required", expiresAt: now + 300 };
    if (purpose === "sign-in") out.message = this.signInMessage(challenge);
    if (purpose === "register") Object.assign(out, { rp: { id: rpId, name: "AgentKoin Done" }, user: { id: b64u(randomBytes(16)), name: "Done passkey", displayName: "Done passkey" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], residentKey: "required", attestation: "none" });
    return out;
  }
  async registerPasskey(a = {}) {
    const core = await loadCore();
    const now = this.now();
    const challenge = this.store.takeChallenge(String(a.challengeId ?? ""), "register", now);
    if (!challenge) throw new DoneError(409, "CHALLENGE_USED", "challenge unknown, used or expired (5 min); ask for a new one");
    let r;
    try {
      r = core.verifyRegistration(a.credential, { challenge, ...this.webauthn });
    } catch (e) {
      throw new DoneError(422, "PASSKEY_INVALID", "passkey registration does not verify", { reason: String(e.message).slice(0, 200) });
    }
    this.store.putPasskey({ credentialId: r.credentialId, publicKey: r.publicKey, principal: r.address, passkeyId: r.passkeyId }, now);
    return { credentialId: r.credentialId, publicKey: r.publicKey, principal: r.address, passkeyId: r.passkeyId, nextStep: "sign" };
  }
  getPasskey(credentialId) {
    const pk = this.store.getPasskey(String(credentialId));
    if (!pk) throw new DoneError(404, "NOT_FOUND", "no such passkey");
    return pk;
  }

  // ---- M2b: dashboard session (bearer token, 30 min, memory only; no cookies) ----
  signInMessage(challenge) {
    return `AgentKoin Done sign-in\nChain: ${this.chainId}\nChallenge: ${challenge}\nThis only signs you in to see your permission slips. It moves no money.`;
  }
  async signIn(a = {}) {
    const core = await loadCore();
    const now = this.now();
    const challenge = this.store.takeChallenge(String(a.challengeId ?? ""), "sign-in", now);
    if (!challenge) throw new DoneError(409, "CHALLENGE_USED", "challenge unknown, used or expired (5 min); ask for a new one");
    let principal, kind, credentialId = null, publicKey = null, passkeyId = null;
    if (isObj(a.passkey)) {
      const pk = this.store.getPasskey(String(a.passkey.credentialId ?? ""));
      if (!pk) throw new DoneError(404, "PASSKEY_UNKNOWN", "this passkey is not registered here");
      const w = core.verifyWebAuthnDigest(challenge, { signer: pk.principal, value: String(a.passkey.signature ?? ""), credentialId: pk.credentialId, authenticatorData: a.passkey.authenticatorData, clientDataJSON: a.passkey.clientDataJSON, publicKey: pk.publicKey }, pk.principal, this.webauthn);
      if (!w.ok) throw new DoneError(401, "SIGN_IN_FAILED", "passkey sign-in does not verify", { reason: w.reason });
      ({ principal, credentialId, publicKey, passkeyId } = pk);
      kind = "passkey";
    } else if (isObj(a.wallet)) {
      if (!isAddress(String(a.wallet.address ?? "")) || !/^0x[0-9a-fA-F]+$/.test(String(a.wallet.signature ?? ""))) throw new DoneError(400, "BAD_INPUT", "wallet: {address, signature}");
      const ok = this.messageVerifier ? await this.messageVerifier({ address: getAddress(a.wallet.address), message: this.signInMessage(challenge), signature: a.wallet.signature }).catch(() => false) : false;
      if (ok !== true) throw new DoneError(401, "SIGN_IN_FAILED", "wallet sign-in does not verify");
      principal = getAddress(a.wallet.address);
      kind = "wallet";
    } else throw new DoneError(400, "BAD_INPUT", "give passkey {credentialId, authenticatorData, clientDataJSON, signature} or wallet {address, signature}");
    for (const [k, v] of this.sessions) if (v.exp <= now) this.sessions.delete(k);
    if (this.sessions.size >= DONE_LIMITS.sessions) this.sessions.delete(this.sessions.keys().next().value);
    const token = "dst_" + b64u(randomBytes(32));
    this.sessions.set(createHash("sha256").update(token).digest("hex"), { principal, kind, exp: now + DONE_LIMITS.sessionSeconds });
    return { token, principal, kind, credentialId, publicKey, passkeyId, expiresAt: now + DONE_LIMITS.sessionSeconds };
  }
  session(token) {
    const t = String(token ?? "");
    const s = t.startsWith("dst_") ? this.sessions.get(createHash("sha256").update(t).digest("hex")) : null;
    if (!s || s.exp <= this.now()) throw new DoneError(401, "SIGN_IN_REQUIRED", "sign in again (sessions last 30 min)");
    return s;
  }
  signOut(token) {
    this.sessions.delete(createHash("sha256").update(String(token ?? "")).digest("hex"));
    return { signedOut: true };
  }

  // ---- M2b: dashboard data ----
  async me(token) {
    const core = await loadCore();
    const s = this.session(token);
    const now = this.now();
    const revocations = this.store.revocationEntries(s.principal);
    const slips = [];
    for (const k of this.store.keptSlips(s.principal)) {
      const sp = this.store.spend(k.mandateId);
      const m = k.slip;
      const state = core.isRevoked(m, revocations).revoked ? "stopped" : now >= m.expiresAt ? "expired" : now < m.notBefore ? "not-yet-valid" : "active";
      slips.push({ mandateId: k.mandateId, state, agent: m.agent, intent: m.intent, maxPerOrder: m.maxPerOrder, maxTotal: m.maxTotal, spent: sp.spent, openOrders: sp.open, notBefore: m.notBefore, expiresAt: m.expiresAt, keptAt: k.keptAt, sentence: core.mandateSentence({ ...m, principal: null }) });
    }
    const cards = this.store.signoffsFor(s.principal).map((r) => ({ ...this._card(r), agentSays: r.summary }));
    const approvals = this.store.approvalsFor(s.principal).map((r) => this._approvalView(r));
    const perms = this.store.getPermissions(s.principal);
    const live = this._rules(s.principal);
    const permissions = perms ? { setId: perms.setId, issuedAt: perms.issuedAt, rules: perms.set.rules, disabled: perms.disabled, spent: perms.ruleSpent, active: !!live } : null;
    return { principal: s.principal, kind: s.kind, chainId: this.chainId, permissions, approvalsWaiting: approvals.filter((x) => x.state === "pending"), autoApprovals: approvals.filter((x) => x.auto && x.state !== "pending").slice(0, 50), needsYou: cards.filter((c) => c.state === "pending"), recent: cards.filter((c) => c.state !== "pending").slice(0, 20), slips, stoppedEverythingAt: revocations.filter((r) => r.scope === "all").reduce((x, r) => Math.max(x, r.revokedAt), 0) || null, sessionExpiresAt: s.exp };
  }
  async keepSlip(token, mandate) {
    const core = await loadCore();
    const s = this.session(token);
    if (!isObj(mandate)) throw new DoneError(400, "BAD_INPUT", "mandate (a signed slip) is required");
    if (Buffer.byteLength(JSON.stringify(mandate)) > DONE_LIMITS.slipBytes) throw new DoneError(413, "SLIP_TOO_LARGE", `slip is larger than ${DONE_LIMITS.slipBytes} bytes`);
    const v = await core.verifyMandate(mandate, { verifier: this.verifier, chainId: this.chainId });
    if (!v.valid) throw new DoneError(422, "SLIP_INVALID", "slip does not verify", { reasons: v.reasons });
    if (getAddress(mandate.principal) !== s.principal) throw new DoneError(403, "NOT_YOUR_SLIP", "you can only keep slips you signed");
    this.store.keepSlip({ mandateId: v.mandateId, principal: s.principal, slip: mandate, expiresAt: mandate.expiresAt }, this.now());
    return { kept: true, mandateId: v.mandateId };
  }
  deleteSlip(token, mandateId) {
    const s = this.session(token);
    if (!HEX32.test(String(mandateId))) throw new DoneError(400, "BAD_ID", "mandateId must be 0x + 64 hex chars");
    return { deleted: this.store.deleteSlip(mandateId, s.principal), note: "deleting your copy does not stop the slip; use stop to revoke it" };
  }

  // ---- M2b: loaded permission rules ----
  /** The principal's live rules for check_mandate: none when no set is loaded or "stop everything" came after it. */
  _rules(principal) {
    if (!principal) return null;
    const p = this.store.getPermissions(principal);
    if (!p) return null;
    const stoppedAt = this.store.revocationEntries(principal).filter((r) => r.scope === "all" && r.chainId === this.chainId).reduce((x, r) => Math.max(x, r.revokedAt), 0);
    if (stoppedAt && stoppedAt >= p.issuedAt) return null;
    return { rules: p.set.rules, disabledRules: p.disabled, ruleSpent: p.ruleSpent, setId: p.setId };
  }
  async loadPermissions(set) {
    const core = await loadCore();
    if (!isObj(set)) throw new DoneError(400, "BAD_INPUT", "body must be a signed agentkoin-done-permissions/v1");
    if (Buffer.byteLength(JSON.stringify(set)) > 65_536) throw new DoneError(413, "TOO_LARGE", "permission set is larger than 64 KB");
    const now = this.now();
    if (!Number.isInteger(set.issuedAt) || set.issuedAt > now + DONE_LIMITS.clockSkewSeconds || set.issuedAt < now - 3600) throw new DoneError(422, "ISSUED_AT", "issuedAt must be now (within 5 min ahead, 1 h behind)");
    const v = await core.verifyPermissionSet(set, { verifier: this.verifier, chainId: this.chainId });
    if (!v.valid) throw new DoneError(422, "PERMISSIONS_INVALID", "permission set does not verify", { reasons: v.reasons });
    const principal = getAddress(set.principal);
    if (!this.store.putPermissions({ principal, setId: v.setId, set, issuedAt: set.issuedAt }, now)) throw new DoneError(409, "PERMISSIONS_STALE", "a newer permission set is already loaded");
    return { loaded: true, setId: v.setId, principal, rules: set.rules.length, nextStep: "done" };
  }
  disableRule(token, ruleId) {
    const s = this.session(token);
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(String(ruleId))) throw new DoneError(400, "BAD_ID", "rule id");
    const p = this.store.getPermissions(s.principal);
    if (!p || !p.set.rules.some((r) => r.id === ruleId)) throw new DoneError(404, "NOT_FOUND", "no such rule in your loaded permissions");
    this.store.disableRule(s.principal, ruleId, this.now());
    return { disabled: true, ruleId, note: "switched off now; sign a new set to change or add rules" };
  }

  // ---- M2b: approver (approve_action tool, POST /done/v1/approve) ----
  _approvalView(row) {
    const now = this.now();
    const state = row.state === "pending" && now >= row.expires_at ? "expired" : row.state;
    const DEC = { approved: "approve", pending: "pending", denied: "deny", revoked: "deny", expired: "deny" };
    const STEP = { approved: "proceed", pending: "keep-working-and-poll", denied: "stop", revoked: "stop", expired: "stop" };
    const out = {
      approvalId: row.id, decision: DEC[state], state, auto: !!row.auto, coveredBy: row.covered_by, ruleId: row.rule_id, principal: row.principal, agent: row.agent,
      mandateId: row.mandate_id, action: JSON.parse(row.action_json), reasons: JSON.parse(row.reasons_json), requestedAt: row.created_at, expiresAt: row.expires_at, decidedAt: row.decided_at,
      pollUrl: this.url(`/done/v1/approvals/${row.id}`), callbackRegistered: !!row.callback_url, nextStep: STEP[state],
    };
    if (state === "pending") Object.assign(out, { reviewUrl: row.review_url, retryAfterSeconds: 30, poll: { tool: "get_signoff", signoffId: row.id } });
    const res = row.result_json ? JSON.parse(row.result_json) : null;
    if (res?.slip) out.slip = res.slip;
    if (res?.decision) Object.assign(out, { decidedBy: "person", signedDecision: res.decision, note: res.decision.note || null });
    if (state === "pending" && out.action?.type === "tool-call") out.decide = { method: "POST", url: this.url(`/done/v1/approvals/${row.id}/decision`), signer: row.principal, body: "signed agentkoin-done-approval-decision/v1 (prepare it with POST /done/v1/prepare kind approval)" };
    return out;
  }
  _validCallback(u) {
    if (u === undefined || u === null) return null;
    let x;
    try {
      x = new URL(String(u));
    } catch {
      throw new DoneError(400, "BAD_CALLBACK", "callbackUrl must be an https URL");
    }
    if (x.protocol !== "https:" || x.username || x.password || x.hash || String(u).length > 2000) throw new DoneError(400, "BAD_CALLBACK", "callbackUrl: https, no credentials, no fragment, at most 2000 chars");
    return x.toString();
  }
  _notify(refId, event, payload) {
    const url = this.store.getCallback(refId);
    if (!url || !this.callback) return;
    const p = Promise.resolve()
      .then(() => this.callback(url, { v: "agentkoin-done-callback/v1", event, id: refId, sentAt: this.now(), ...payload }))
      .catch(() => {});
    this.pendingCallbacks.push(p);
    if (this.pendingCallbacks.length > 100) this.pendingCallbacks.splice(0, 50);
  }
  getApproval(id) {
    if (!/^ap_[0-9a-f]{32}$/.test(String(id))) throw new DoneError(400, "BAD_ID", "approvalId looks like ap_ + 32 hex chars");
    const row = this.store.getApproval(id);
    if (!row) throw new DoneError(404, "NOT_FOUND", "no such approval");
    return this._approvalView(row);
  }
  /**
   * Answers an agent's "may I?" right away: approve when the slip or a loaded rule covers it (logged with the rule id),
   * deny only for a block rule / bad signature / wrong chain or agent / revoked or expired slip, otherwise pending with a
   * review link for the person and poll + callback hints, so the agent keeps working.
   */
  async approve(a = {}) {
    const core = await loadCore();
    if (!isObj(a.presentation)) throw new DoneError(400, "BAD_INPUT", "presentation (agentkoin-done-presentation/v1 signed by the agent, carrying the action) is required");
    const action = a.presentation.action;
    if (!isObj(action) || !["open-order", "pay-order", "publish", "tool-call"].includes(action.type)) throw new DoneError(400, "USE_REQUEST_SIGNOFF", "approve_action answers open-order, pay-order, publish and tool-call; finished work goes to request_signoff");
    if (action.type === "tool-call" && !core.TOOL_NAME.test(String(action.tool ?? ""))) throw new DoneError(400, "BAD_INPUT", "tool-call needs action.tool (letters, digits and _ . : / -, at most 200 chars)");
    const reason = a.reason === undefined ? "" : String(a.reason);
    if (reason.length > 500) throw new DoneError(400, "BAD_INPUT", "reason: at most 500 chars");
    const callbackUrl = this._validCallback(a.callbackUrl);
    const now = this.now();
    let principal, agent, mandateId = null, res;
    if (isObj(a.slip)) {
      const st = await this._state(core, a.slip);
      principal = isAddress(String(a.slip.principal ?? "")) ? getAddress(a.slip.principal) : null;
      const rules = this._rules(principal);
      res = await core.checkMandate(a.slip, undefined, st, { now, chainId: this.chainId, verifier: this.verifier, presentation: a.presentation, ...(rules ?? {}) });
      if (res.decision === "denied" && (res.reasons.some((r) => /^(invalid|wrong-chain|presentation:)/.test(r)) || !principal)) return { decision: "deny", reasons: res.reasons, nextStep: "stop", logged: false };
      agent = getAddress(a.slip.agent);
      mandateId = res.mandateId;
      if (!this.store.useNonce(mandateId, a.presentation.nonce, now)) throw new DoneError(409, "NONCE_REUSED", "presentation nonce was already used; sign a new presentation");
    } else {
      if (!isAddress(String(a.principal ?? ""))) throw new DoneError(400, "BAD_INPUT", "principal is required when no slip is given");
      principal = getAddress(a.principal);
      const ZERO = "0x" + "0".repeat(64);
      const signer = String(a.presentation.agentSig?.signer ?? "");
      if (!isAddress(signer)) throw new DoneError(400, "BAD_INPUT", "presentation.agentSig.signer must be the agent address");
      agent = getAddress(signer);
      const key = `agent:${agent.toLowerCase()}`;
      const pv = await core.verifyPresentation(a.presentation, { expectedAgent: agent, mandateId: ZERO, now, usedNonces: this.store.usedNonces(key) });
      if (!pv.valid) return { decision: "deny", reasons: pv.reasons.map((r) => `presentation:${r}`), nextStep: "stop", logged: false };
      if (!this.store.useNonce(key, a.presentation.nonce, now)) throw new DoneError(409, "NONCE_REUSED", "presentation nonce was already used; sign a new presentation");
      const rules = this._rules(principal);
      const m = rules ? core.matchRules(rules.rules, { agent, agentHasSlip: false, action, now, ruleSpent: rules.ruleSpent, disabled: rules.disabledRules }) : null;
      res = m?.blocked ? { decision: "denied", reasons: [`blocked-by-rule:${m.blocked.id}`], ruleId: m.blocked.id, coveredBy: null }
        : m?.allowed ? { decision: "allowed", reasons: [], ruleId: m.allowed.id, coveredBy: "rule" }
        : { decision: "needs-human", reasons: ["no-slip", ...(m?.notCovered ?? []).map((x) => `rule-not-covering:${x}`)], ruleId: null, coveredBy: null };
    }
    const id = "ap_" + randomBytes(16).toString("hex");
    const amount = action.amount !== undefined && UINT.test(String(action.amount)) ? String(action.amount) : null;
    const row = { id, principal, agent, mandate_id: mandateId ? String(mandateId).toLowerCase() : null, action_json: JSON.stringify(action), amount, auto: 1, covered_by: null, rule_id: res.ruleId ?? null, reasons_json: JSON.stringify(res.reasons), draft_nonce: null, review_url: null, callback_url: callbackUrl, result_json: null, created_at: now, expires_at: now + 3600, decided_at: now };
    if (callbackUrl) this.store.putCallback(id, callbackUrl, now);
    if (res.decision === "allowed") {
      if (res.coveredBy === "rule" && amount && action.type !== "publish") this.store.addRuleSpend(principal, res.ruleId, amount);
      this.store.insertApproval({ ...row, state: "approved", covered_by: res.coveredBy });
      return this._approvalView(this.store.getApproval(id));
    }
    if (res.decision === "denied") {
      this.store.insertApproval({ ...row, state: "denied" });
      return this._approvalView(this.store.getApproval(id));
    }
    // AD-078: a tool call the loaded permissions do not cover: the person answers it on /done/approval/{id} with one
    // signature (approve or deny); no slip is drafted because a slip never covers a tool call
    if (action.type === "tool-call") {
      this.store.insertApproval({ ...row, auto: 0, state: "pending", review_url: this.url(`/done/approval/${id}`), decided_at: null });
      return this._approvalView(this.store.getApproval(id));
    }
    // needs a person: a narrow one-off slip for exactly this request, reviewed and signed on the review page
    const usd = (b) => (b === null ? undefined : `${BigInt(b) / 1_000_000n}.${(BigInt(b) % 1_000_000n).toString().padStart(6, "0")}`.replace(/\.?0+$/, ""));
    const what = `${action.type}${amount ? ` of ${usd(amount)} USDC` : ""}${action.payee ? ` to ${action.payee}` : ""}${action.skill ? ` for ${action.skill}` : ""}`;
    let reviewUrl = null, draftNonce = null;
    try {
      const d = await this.draft({
        task: `Approve one ${what}${reason ? `. Agent's reason: ${reason}` : ""}`.slice(0, 2000),
        agent: { address: agent },
        hints: { ...(amount ? { maxPerOrderUsdc: usd(amount), maxTotalUsdc: usd(amount) } : {}), maxOpenOrders: 1, expiresInHours: 24, ...(action.payee ? { allowedPayees: [action.payee] } : {}), ...(action.skill ? { allowedSkills: [action.skill] } : {}), ...(action.type === "publish" ? { allowPublish: true } : {}) },
        context: { wallet: principal },
      });
      reviewUrl = d.reviewUrl;
      draftNonce = d.draftNonce.toLowerCase();
    } catch (e) {
      res.reasons.push(`cannot-draft:${String(e.code ?? e.message).slice(0, 60)}`);
    }
    this.store.insertApproval({ ...row, auto: 0, state: "pending", reasons_json: JSON.stringify(res.reasons), draft_nonce: draftNonce, review_url: reviewUrl, decided_at: null });
    return this._approvalView(this.store.getApproval(id));
  }
  /** Mailbox hook: a person signed (or declined) the one-off slip for a pending approval. */
  _resolveApproval(nonce, item) {
    const row = this.store.approvalByNonce(nonce);
    if (!row || this.now() >= row.expires_at) return;
    const ok = item.state === "signed";
    if (this.store.setApprovalState(row.id, "pending", ok ? "approved" : "denied", ok ? { slip: item.mandate, mandateId: item.mandateId } : { declined: true }, this.now())) {
      const v = this._approvalView(this.store.getApproval(row.id));
      this._notify(row.id, "approval.decided", { state: v.state, decision: v.decision, approval: v });
    }
  }
  /** AD-078: the person's signed answer to a pending approval (approve: tool calls only; deny: any pending approval). */
  async decideApproval(id, d) {
    const core = await loadCore();
    if (!/^ap_[0-9a-f]{32}$/.test(String(id))) throw new DoneError(400, "BAD_ID", "approvalId looks like ap_ + 32 hex chars");
    if (!isObj(d)) throw new DoneError(400, "BAD_INPUT", "body must be a signed agentkoin-done-approval-decision/v1");
    const row = this.store.getApproval(String(id));
    if (!row) throw new DoneError(404, "NOT_FOUND", "no such approval");
    const now = this.now();
    if (row.state !== "pending") throw new DoneError(409, "ALREADY_DECIDED", `approval is ${row.state}`);
    if (now >= row.expires_at) throw new DoneError(409, "EXPIRED", "approval expired; the agent must ask again");
    const action = JSON.parse(row.action_json);
    const mism = [];
    if (Number(d.chainId) !== this.chainId) mism.push("chainId");
    if (d.approvalId !== row.id) mism.push("approvalId");
    if (!isAddress(String(d.principal ?? "")) || getAddress(d.principal) !== row.principal) mism.push("principal");
    if (!isAddress(String(d.agent ?? "")) || getAddress(d.agent) !== row.agent) mism.push("agent");
    if (String(d.actionHash ?? "").toLowerCase() !== core.actionHash(action).toLowerCase()) mism.push("actionHash");
    if (d.requestedAt !== row.created_at) mism.push("requestedAt");
    if (mism.length) throw new DoneError(422, "DECISION_MISMATCH", "signed decision does not match this approval", { fields: mism });
    if (d.decision === "approve" && action.type !== "tool-call") throw new DoneError(422, "USE_REVIEW_PAGE", "money and publish approvals are approved by signing the one-off slip on the review page");
    if (!(Math.abs(Number(d.decidedAt) - now) <= DONE_LIMITS.clockSkewSeconds)) throw new DoneError(422, "DECIDED_AT", "decidedAt must be now (within 5 min)");
    const v = await core.verifyApprovalDecision(d, { verifier: this.verifier, webauthn: this.webauthn, chainId: this.chainId });
    if (!v.valid) throw new DoneError(422, "DECISION_INVALID", "decision does not verify", { reasons: v.reasons });
    const to = d.decision === "approve" ? "approved" : "denied";
    if (!this.store.setApprovalState(row.id, "pending", to, { decision: d, decisionId: v.id }, now)) throw new DoneError(409, "ALREADY_DECIDED", "approval was decided by another request");
    const out = this._approvalView(this.store.getApproval(row.id));
    this._notify(row.id, "approval.decided", { state: out.state, decision: out.decision, approval: out });
    return out;
  }
  revokeApproval(token, id) {
    const s = this.session(token);
    const row = this.store.getApproval(String(id));
    if (!row || row.principal !== s.principal) throw new DoneError(404, "NOT_FOUND", "no such approval of yours");
    if (!this.store.setApprovalState(row.id, "approved", "revoked", null, this.now())) throw new DoneError(409, "NOT_APPROVED", `approval is ${row.state}`);
    const v = this._approvalView(this.store.getApproval(row.id));
    this._notify(row.id, "approval.revoked", { state: v.state, decision: v.decision, approval: v });
    return v;
  }

  prune() {
    const now = this.now();
    return { mailbox: this.store.pruneMailbox(now), signoffSummaries: this.store.pruneSignoffs(now), ...this.store.pruneM2b(now) };
  }
}
