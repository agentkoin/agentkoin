// AD-068 M2a: AgentKoin Done server logic shared by the HTTP routes (http.mjs) and the MCP tools (tools.mjs).
// The pure rules live in done/src (TypeScript, run by Node type stripping, Node >= 22.18); they are loaded lazily, only
// when the Done flag is on, so a service with the flag off never imports them.
import { randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { getAddress, isAddress } from "viem";
import { DoneStore } from "./store.mjs";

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
    if (fragment.length > DONE_LIMITS.draftFragmentBytes) throw new DoneError(413, "DRAFT_TOO_LARGE", `draft is larger than ${DONE_LIMITS.draftFragmentBytes} bytes once encoded; shorten the task or the checklist`);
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
      reviewUrl: this.url(`/done/review#d=${fragment}&n=${draftNonce}`),
      mailbox: this.url(`/done/v1/mailbox/${draftNonce}`),
      typedData,
      expiresAt: now + 3600,
      storedOnServer: false,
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
    return { accepted: true, state: item.state, ...(item.mandateId ? { mandateId: item.mandateId } : {}), nextStep: "return-to-agent" };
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
    return core.checkMandate(slip, action, state, { now: this.now(), chainId: this.chainId, verifier: this.verifier, ...(presentation ? { presentation } : {}) });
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
    return this._card(row);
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
    if (!SIGNOFF_ID.test(String(id))) throw new DoneError(400, "BAD_ID", "signoffId looks like so_ + 32 hex chars");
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
    return this._card(this.store.getSignoff(id), { full: true });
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

  prune() {
    const now = this.now();
    return { mailbox: this.store.pruneMailbox(now), signoffSummaries: this.store.pruneSignoffs(now) };
  }
}
