// AD-068 M2a: SQLite tables for AgentKoin Done (permission slips + sign-offs). Additive only: every table is new and
// named done_*; nothing here touches the Exchange or router tables. Created only when the Done flag is on.
// Privacy: slip bodies are kept only in the one-time mailbox (deleted on first read or after the TTL) or when the signer
// ticks "keep a copy" (deleted 30 days after the slip ends, or on request); drafts too large for a link are kept 1 h;
// spend rows are counters only; sign-off rows keep the agent's summary until retention drops it. M2b adds the
// principal's signed permission set, the approvals log (with rule ids) and callback URLs (8 days).

export const DONE_SCHEMA = `
CREATE TABLE IF NOT EXISTS done_spend (
  mandate_id TEXT PRIMARY KEY, principal TEXT NOT NULL, agent TEXT NOT NULL,
  total_spent TEXT NOT NULL DEFAULT '0', open_count INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS done_revocations (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, scope TEXT NOT NULL, mandate_id TEXT,
  revoked_at INTEGER NOT NULL, chain_id INTEGER NOT NULL, sig TEXT NOT NULL, received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS done_revocations_principal ON done_revocations(principal);
CREATE TABLE IF NOT EXISTS done_signoffs (
  id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, principal TEXT NOT NULL, agent TEXT NOT NULL, chain_id INTEGER NOT NULL,
  order_id TEXT NOT NULL DEFAULT '', proof_id TEXT NOT NULL, checklist_hash TEXT NOT NULL,
  not_before INTEGER NOT NULL, summary TEXT, amount TEXT, checker_json TEXT NOT NULL, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decision_json TEXT,
  UNIQUE (mandate_id, proof_id, order_id)
);
CREATE TABLE IF NOT EXISTS done_mailbox (nonce TEXT PRIMARY KEY, slip_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS done_nonces (mandate_id TEXT NOT NULL, nonce TEXT NOT NULL, used_at INTEGER NOT NULL, PRIMARY KEY (mandate_id, nonce));
CREATE TABLE IF NOT EXISTS done_drafts (id TEXT PRIMARY KEY, draft_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS done_challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, purpose TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS done_passkeys (
  credential_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, principal TEXT NOT NULL, passkey_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS done_slips (
  mandate_id TEXT PRIMARY KEY, principal TEXT NOT NULL, slip_json TEXT NOT NULL, expires_at INTEGER NOT NULL, kept_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS done_slips_principal ON done_slips(principal);
CREATE INDEX IF NOT EXISTS done_signoffs_principal ON done_signoffs(principal);
CREATE TABLE IF NOT EXISTS done_permissions (principal TEXT PRIMARY KEY, set_id TEXT NOT NULL, set_json TEXT NOT NULL, issued_at INTEGER NOT NULL, received_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS done_rule_disabled (principal TEXT NOT NULL, rule_id TEXT NOT NULL, disabled_at INTEGER NOT NULL, PRIMARY KEY (principal, rule_id));
CREATE TABLE IF NOT EXISTS done_rule_spend (principal TEXT NOT NULL, rule_id TEXT NOT NULL, total TEXT NOT NULL, PRIMARY KEY (principal, rule_id));
CREATE TABLE IF NOT EXISTS done_approvals (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, agent TEXT NOT NULL, mandate_id TEXT, action_json TEXT NOT NULL, amount TEXT,
  state TEXT NOT NULL, auto INTEGER NOT NULL, covered_by TEXT, rule_id TEXT, reasons_json TEXT NOT NULL, draft_nonce TEXT, review_url TEXT,
  callback_url TEXT, result_json TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS done_approvals_principal ON done_approvals(principal, created_at);
CREATE INDEX IF NOT EXISTS done_approvals_nonce ON done_approvals(draft_nonce);
CREATE TABLE IF NOT EXISTS done_callbacks (ref_id TEXT PRIMARY KEY, url TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS done_agents (
  principal TEXT NOT NULL, agent TEXT NOT NULL, label TEXT, host TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, last_tool TEXT,
  PRIMARY KEY (principal, agent)
);
CREATE TABLE IF NOT EXISTS done_notify_prefs (principal TEXT PRIMARY KEY, prefs_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS done_contacts (
  principal TEXT PRIMARY KEY, email TEXT NOT NULL, verified_at INTEGER, token_hash TEXT, token_expires_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS done_push_subs (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS done_push_subs_principal ON done_push_subs(principal);
CREATE TABLE IF NOT EXISTS done_notify_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL, approval_id TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, sent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS done_notify_log_principal ON done_notify_log(principal, sent_at);
CREATE INDEX IF NOT EXISTS done_notify_log_approval ON done_notify_log(approval_id);
`;

export const DONE_RETENTION = Object.freeze({ mailboxSeconds: 3600, nonceSeconds: 3600, signoffSummaryDays: 90, draftSeconds: 3600, challengeSeconds: 300, keptSlipDaysAfterExpiry: 30 });

export class DoneStore {
  /** db: a better-sqlite3 handle (the service passes router.db). */
  constructor(db) {
    if (!db?.exec) throw new Error("DoneStore needs a better-sqlite3 database");
    this.db = db;
    db.exec(DONE_SCHEMA);
  }

  // ---- mailbox (one write, one read, TTL) ----
  mailboxPut(nonce, payload, now) {
    this.pruneMailbox(now);
    const r = this.db.prepare("INSERT INTO done_mailbox (nonce, slip_json, created_at) VALUES (?, ?, ?) ON CONFLICT(nonce) DO NOTHING").run(nonce, JSON.stringify(payload), now);
    return r.changes === 1;
  }
  /** Returns the payload once and deletes it; null when empty or expired. */
  mailboxTake(nonce, now) {
    this.pruneMailbox(now);
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT slip_json FROM done_mailbox WHERE nonce = ?").get(nonce);
      if (!row) return null;
      this.db.prepare("DELETE FROM done_mailbox WHERE nonce = ?").run(nonce);
      return JSON.parse(row.slip_json);
    })();
  }
  pruneMailbox(now) {
    return this.db.prepare("DELETE FROM done_mailbox WHERE created_at <= ?").run(now - DONE_RETENTION.mailboxSeconds).changes;
  }

  // ---- stored drafts (only for drafts too large for a link; 1 h) ----
  putDraft(id, draft, now) {
    this.db.prepare("DELETE FROM done_drafts WHERE created_at <= ?").run(now - DONE_RETENTION.draftSeconds);
    this.db.prepare("INSERT INTO done_drafts (id, draft_json, created_at) VALUES (?, ?, ?)").run(id, JSON.stringify(draft), now);
  }
  getDraft(id, now) {
    const r = this.db.prepare("SELECT draft_json, created_at FROM done_drafts WHERE id = ? AND created_at > ?").get(id, now - DONE_RETENTION.draftSeconds);
    return r ? { draft: JSON.parse(r.draft_json), expiresAt: r.created_at + DONE_RETENTION.draftSeconds } : null;
  }

  // ---- one-use passkey / sign-in challenges (5 min) ----
  putChallenge(id, challenge, purpose, now) {
    this.db.prepare("DELETE FROM done_challenges WHERE created_at <= ?").run(now - DONE_RETENTION.challengeSeconds);
    this.db.prepare("INSERT INTO done_challenges (id, challenge, purpose, created_at) VALUES (?, ?, ?, ?)").run(id, challenge, purpose, now);
  }
  /** Returns the challenge once and deletes it; null when unknown, used, expired or for another purpose. */
  takeChallenge(id, purpose, now) {
    return this.db.transaction(() => {
      const r = this.db.prepare("SELECT challenge, purpose, created_at FROM done_challenges WHERE id = ?").get(id);
      if (!r) return null;
      this.db.prepare("DELETE FROM done_challenges WHERE id = ?").run(id);
      if (r.purpose !== purpose || r.created_at <= now - DONE_RETENTION.challengeSeconds) return null;
      return r.challenge;
    })();
  }

  // ---- registered passkeys (public keys only) ----
  putPasskey({ credentialId, publicKey, principal, passkeyId }, now) {
    return this.db.prepare("INSERT INTO done_passkeys (credential_id, public_key, principal, passkey_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(credential_id) DO NOTHING")
      .run(credentialId, publicKey, principal, passkeyId, now).changes === 1;
  }
  getPasskey(credentialId) {
    const r = this.db.prepare("SELECT * FROM done_passkeys WHERE credential_id = ?").get(credentialId);
    return r ? { credentialId: r.credential_id, publicKey: r.public_key, principal: r.principal, passkeyId: r.passkey_id, createdAt: r.created_at } : null;
  }

  // ---- kept copies of signed slips ("keep a copy"; the signer can delete them) ----
  keepSlip({ mandateId, principal, slip, expiresAt }, now) {
    this.db.prepare("INSERT INTO done_slips (mandate_id, principal, slip_json, expires_at, kept_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(mandate_id) DO NOTHING")
      .run(mandateId.toLowerCase(), principal, JSON.stringify(slip), expiresAt, now);
  }
  keptSlips(principal) {
    return this.db.prepare("SELECT mandate_id, slip_json, kept_at FROM done_slips WHERE principal = ? ORDER BY kept_at DESC LIMIT 100").all(principal)
      .map((r) => ({ mandateId: r.mandate_id, slip: JSON.parse(r.slip_json), keptAt: r.kept_at }));
  }
  deleteSlip(mandateId, principal) {
    return this.db.prepare("DELETE FROM done_slips WHERE mandate_id = ? AND principal = ?").run(String(mandateId).toLowerCase(), principal).changes === 1;
  }
  signoffsFor(principal, limit = 50) {
    return this.db.prepare("SELECT * FROM done_signoffs WHERE principal = ? ORDER BY created_at DESC LIMIT ?").all(principal, limit);
  }
  pruneM2b(now) {
    return {
      drafts: this.db.prepare("DELETE FROM done_drafts WHERE created_at <= ?").run(now - DONE_RETENTION.draftSeconds).changes,
      challenges: this.db.prepare("DELETE FROM done_challenges WHERE created_at <= ?").run(now - DONE_RETENTION.challengeSeconds).changes,
      keptSlips: this.db.prepare("DELETE FROM done_slips WHERE expires_at <= ?").run(now - DONE_RETENTION.keptSlipDaysAfterExpiry * 86400).changes,
      callbacks: this.db.prepare("DELETE FROM done_callbacks WHERE created_at <= ?").run(now - 8 * 86400).changes,
      // AD-078: approvals (tool-call subjects included) are kept 8 days, like callback URLs
      approvals: this.db.prepare("DELETE FROM done_approvals WHERE created_at <= ?").run(now - 8 * 86400).changes,
      notifyLog: this.pruneNotify(now),
    };
  }

  // ---- loaded permission rules (one signed set per principal; newest wins) ----
  putPermissions({ principal, setId, set, issuedAt }, now) {
    const cur = this.db.prepare("SELECT issued_at FROM done_permissions WHERE principal = ?").get(principal);
    if (cur && cur.issued_at >= issuedAt) return false;
    this.db.prepare("INSERT INTO done_permissions (principal, set_id, set_json, issued_at, received_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(principal) DO UPDATE SET set_id = excluded.set_id, set_json = excluded.set_json, issued_at = excluded.issued_at, received_at = excluded.received_at")
      .run(principal, setId, JSON.stringify(set), issuedAt, now);
    // a new signed set is a fresh decision: switches made on the old set no longer apply
    this.db.prepare("DELETE FROM done_rule_disabled WHERE principal = ?").run(principal);
    return true;
  }
  getPermissions(principal) {
    const r = this.db.prepare("SELECT set_id, set_json, issued_at, received_at FROM done_permissions WHERE principal = ?").get(principal);
    if (!r) return null;
    const disabled = this.db.prepare("SELECT rule_id FROM done_rule_disabled WHERE principal = ?").all(principal).map((x) => x.rule_id);
    const ruleSpent = Object.fromEntries(this.db.prepare("SELECT rule_id, total FROM done_rule_spend WHERE principal = ?").all(principal).map((x) => [x.rule_id, x.total]));
    return { setId: r.set_id, set: JSON.parse(r.set_json), issuedAt: r.issued_at, receivedAt: r.received_at, disabled, ruleSpent };
  }
  disableRule(principal, ruleId, now) {
    return this.db.prepare("INSERT INTO done_rule_disabled (principal, rule_id, disabled_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(principal, ruleId, now).changes === 1;
  }
  addRuleSpend(principal, ruleId, amount) {
    this.db.prepare("INSERT INTO done_rule_spend (principal, rule_id, total) VALUES (?, ?, ?) ON CONFLICT(principal, rule_id) DO UPDATE SET total = CAST((CAST(total AS INTEGER) + CAST(excluded.total AS INTEGER)) AS TEXT)").run(principal, ruleId, String(amount));
  }

  // ---- approvals (approve_action / POST /done/v1/approve) ----
  insertApproval(row) {
    this.db.prepare(`INSERT INTO done_approvals (id, principal, agent, mandate_id, action_json, amount, state, auto, covered_by, rule_id, reasons_json, draft_nonce, review_url, callback_url, result_json, created_at, expires_at, decided_at)
      VALUES (@id, @principal, @agent, @mandate_id, @action_json, @amount, @state, @auto, @covered_by, @rule_id, @reasons_json, @draft_nonce, @review_url, @callback_url, @result_json, @created_at, @expires_at, @decided_at)`).run(row);
    return this.getApproval(row.id);
  }
  getApproval(id) {
    return this.db.prepare("SELECT * FROM done_approvals WHERE id = ?").get(id) ?? null;
  }
  approvalByNonce(nonce) {
    return this.db.prepare("SELECT * FROM done_approvals WHERE draft_nonce = ? AND state = 'pending'").get(nonce) ?? null;
  }
  setApprovalState(id, from, to, result, now) {
    return this.db.prepare("UPDATE done_approvals SET state = ?, result_json = COALESCE(?, result_json), decided_at = ? WHERE id = ? AND state = ?").run(to, result ? JSON.stringify(result) : null, now, id, from).changes === 1;
  }
  approvalsFor(principal, limit = 50) {
    return this.db.prepare("SELECT * FROM done_approvals WHERE principal = ? ORDER BY created_at DESC LIMIT ?").all(principal, limit);
  }
  putCallback(refId, url, now) {
    this.db.prepare("INSERT INTO done_callbacks (ref_id, url, created_at) VALUES (?, ?, ?) ON CONFLICT(ref_id) DO NOTHING").run(refId, url, now);
  }
  getCallback(refId) {
    return this.db.prepare("SELECT url FROM done_callbacks WHERE ref_id = ?").get(refId)?.url ?? null;
  }

  approvalsBefore(principal, before, limit = 30) {
    return this.db.prepare("SELECT * FROM done_approvals WHERE principal = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?").all(principal, before, limit);
  }
  /** AD-079: approvals still pending and not yet expired (for reminders and timeouts). */
  pendingApprovals(now) {
    return this.db.prepare("SELECT * FROM done_approvals WHERE state = 'pending' AND expires_at > ? ORDER BY expires_at LIMIT 500").all(now);
  }
  extendApproval(id, expiresAt) {
    return this.db.prepare("UPDATE done_approvals SET expires_at = ? WHERE id = ? AND state = 'pending'").run(expiresAt, id).changes === 1;
  }

  // ---- AD-079: agents seen per principal ----
  touchAgent(principal, agent, { host = null, tool = null } = {}, now) {
    this.db.prepare(`INSERT INTO done_agents (principal, agent, label, host, first_seen, last_seen, last_tool) VALUES (?, ?, NULL, ?, ?, ?, ?)
      ON CONFLICT(principal, agent) DO UPDATE SET last_seen = excluded.last_seen, host = COALESCE(excluded.host, host), last_tool = COALESCE(excluded.last_tool, last_tool)`).run(principal, agent, host, now, now, tool);
  }
  agentsFor(principal) {
    return this.db.prepare("SELECT agent, label, host, first_seen, last_seen, last_tool FROM done_agents WHERE principal = ? ORDER BY last_seen DESC LIMIT 100").all(principal)
      .map((r) => ({ address: r.agent, label: r.label, host: r.host, firstSeen: r.first_seen, lastSeen: r.last_seen, lastTool: r.last_tool }));
  }
  labelAgent(principal, agent, label, now) {
    return this.db.prepare(`INSERT INTO done_agents (principal, agent, label, host, first_seen, last_seen, last_tool) VALUES (?, ?, ?, NULL, ?, ?, NULL)
      ON CONFLICT(principal, agent) DO UPDATE SET label = excluded.label`).run(principal, agent, label, now, now).changes === 1;
  }
  toolsFor(principal, agent) {
    const rows = agent
      ? this.db.prepare("SELECT action_json FROM done_approvals WHERE principal = ? AND agent = ? ORDER BY created_at DESC LIMIT 200").all(principal, agent)
      : this.db.prepare("SELECT action_json FROM done_approvals WHERE principal = ? ORDER BY created_at DESC LIMIT 200").all(principal);
    return rows.map((r) => JSON.parse(r.action_json)).filter((a) => a.type === "tool-call");
  }

  // ---- AD-079: notification settings, contacts, push subscriptions, send log ----
  getNotifyPrefs(principal) {
    const r = this.db.prepare("SELECT prefs_json FROM done_notify_prefs WHERE principal = ?").get(principal);
    return r ? JSON.parse(r.prefs_json) : null;
  }
  putNotifyPrefs(principal, prefs, now) {
    this.db.prepare("INSERT INTO done_notify_prefs (principal, prefs_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(principal) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at").run(principal, JSON.stringify(prefs), now);
  }
  getContact(principal) {
    const r = this.db.prepare("SELECT * FROM done_contacts WHERE principal = ?").get(principal);
    return r ? { email: r.email, verifiedAt: r.verified_at, tokenHash: r.token_hash, tokenExpiresAt: r.token_expires_at, createdAt: r.created_at } : null;
  }
  putContact(principal, email, tokenHash, tokenExpiresAt, now) {
    this.db.prepare(`INSERT INTO done_contacts (principal, email, verified_at, token_hash, token_expires_at, created_at) VALUES (?, ?, NULL, ?, ?, ?)
      ON CONFLICT(principal) DO UPDATE SET email = excluded.email, verified_at = NULL, token_hash = excluded.token_hash, token_expires_at = excluded.token_expires_at, created_at = excluded.created_at`).run(principal, email, tokenHash, tokenExpiresAt, now);
  }
  verifyContact(tokenHash, now) {
    return this.db.transaction(() => {
      const r = this.db.prepare("SELECT principal, email FROM done_contacts WHERE token_hash = ? AND token_expires_at > ?").get(tokenHash, now);
      if (!r) return null;
      this.db.prepare("UPDATE done_contacts SET verified_at = ?, token_hash = NULL, token_expires_at = NULL WHERE principal = ?").run(now, r.principal);
      return { principal: r.principal, email: r.email };
    })();
  }
  deleteContact(principal) {
    return this.db.prepare("DELETE FROM done_contacts WHERE principal = ?").run(principal).changes === 1;
  }
  putPushSub({ id, principal, endpoint, p256dh, auth }, now) {
    this.db.prepare("INSERT INTO done_push_subs (id, principal, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET principal = excluded.principal, p256dh = excluded.p256dh, auth = excluded.auth").run(id, principal, endpoint, p256dh, auth, now);
  }
  pushSubsFor(principal) {
    return this.db.prepare("SELECT id, endpoint, p256dh, auth FROM done_push_subs WHERE principal = ? ORDER BY created_at DESC LIMIT 10").all(principal);
  }
  deletePushSub(id, principal) {
    return (principal ? this.db.prepare("DELETE FROM done_push_subs WHERE id = ? AND principal = ?").run(id, principal) : this.db.prepare("DELETE FROM done_push_subs WHERE id = ?").run(id)).changes === 1;
  }
  logNotify(principal, approvalId, channel, kind, status, now) {
    this.db.prepare("INSERT INTO done_notify_log (principal, approval_id, channel, kind, status, sent_at) VALUES (?, ?, ?, ?, ?, ?)").run(principal, approvalId, channel, kind, status, now);
  }
  notifySent(approvalId, channel, kind) {
    return this.db.prepare("SELECT COUNT(*) n FROM done_notify_log WHERE approval_id = ? AND channel = ? AND kind = ?").get(approvalId, channel, kind).n;
  }
  notifyCountSince(principal, since) {
    return this.db.prepare("SELECT COUNT(*) n FROM done_notify_log WHERE principal = ? AND sent_at > ? AND status = 'sent'").get(principal, since).n;
  }
  pruneNotify(now) {
    return this.db.prepare("DELETE FROM done_notify_log WHERE sent_at <= ?").run(now - 8 * 86400).changes;
  }

  // ---- presentation nonces (replay) ----
  usedNonces(mandateId) {
    return this.db.prepare("SELECT nonce FROM done_nonces WHERE mandate_id = ?").all(mandateId.toLowerCase()).map((r) => r.nonce);
  }
  /** Records a nonce; false if it was already used. Rows older than the presentation skew window can go. */
  useNonce(mandateId, nonce, now) {
    this.db.prepare("DELETE FROM done_nonces WHERE used_at <= ?").run(now - DONE_RETENTION.nonceSeconds);
    return this.db.prepare("INSERT INTO done_nonces (mandate_id, nonce, used_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(mandateId.toLowerCase(), nonce.toLowerCase(), now).changes === 1;
  }

  // ---- revocations ----
  addRevocation({ id, principal, scope, mandateId, revokedAt, chainId, revocation }, now) {
    return this.db.prepare("INSERT INTO done_revocations (id, principal, scope, mandate_id, revoked_at, chain_id, sig, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(id.toLowerCase(), principal, scope, mandateId ?? null, revokedAt, chainId, JSON.stringify(revocation), now).changes === 1;
  }
  revocationEntries(principal) {
    return this.db.prepare("SELECT principal, scope, mandate_id, revoked_at, chain_id FROM done_revocations WHERE principal = ?").all(principal)
      .map((r) => ({ scope: r.scope, principal: r.principal, mandateId: r.mandate_id, revokedAt: r.revoked_at, chainId: r.chain_id }));
  }
  allRevocations(chainId) {
    return this.db.prepare("SELECT sig FROM done_revocations WHERE chain_id = ? ORDER BY id").all(chainId).map((r) => JSON.parse(r.sig));
  }
  /** True if a stored revocation covers this mandate (same rule as done/src isRevoked, from stored columns). */
  isMandateRevoked({ principal, mandateId, notBefore, chainId }) {
    return !!this.db.prepare("SELECT 1 FROM done_revocations WHERE principal = ? AND chain_id = ? AND ((scope = 'one' AND mandate_id = ? COLLATE NOCASE) OR (scope = 'all' AND revoked_at >= ?)) LIMIT 1").get(principal, chainId, mandateId, notBefore);
  }
  revocationCount() {
    return this.db.prepare("SELECT COUNT(*) n FROM done_revocations").get().n;
  }

  // ---- spend counters ----
  spend(mandateId) {
    const r = this.db.prepare("SELECT total_spent, open_count FROM done_spend WHERE mandate_id = ?").get(mandateId.toLowerCase());
    return { spent: r?.total_spent ?? "0", open: r?.open_count ?? 0 };
  }
  /** amount: USDC base units added to the total (may be "0"); openDelta: +1 when an order opens, -1 when it closes. */
  recordSpend({ mandateId, principal, agent, amount = "0", openDelta = 0, expiresAt }, now) {
    return this.db.transaction(() => {
      const id = mandateId.toLowerCase();
      const cur = this.db.prepare("SELECT total_spent, open_count FROM done_spend WHERE mandate_id = ?").get(id);
      const total = (BigInt(cur?.total_spent ?? "0") + BigInt(amount)).toString();
      const open = Math.max(0, (cur?.open_count ?? 0) + openDelta);
      this.db.prepare(`INSERT INTO done_spend (mandate_id, principal, agent, total_spent, open_count, first_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mandate_id) DO UPDATE SET total_spent = excluded.total_spent, open_count = excluded.open_count`).run(id, principal, agent, total, open, now, expiresAt);
      return { spent: total, open };
    })();
  }

  // ---- sign-offs ----
  findSignoff(mandateId, proofId, orderId) {
    return this.db.prepare("SELECT * FROM done_signoffs WHERE mandate_id = ? AND proof_id = ? AND order_id = ?").get(mandateId.toLowerCase(), proofId.toLowerCase(), orderId ?? "") ?? null;
  }
  getSignoff(id) {
    return this.db.prepare("SELECT * FROM done_signoffs WHERE id = ?").get(id) ?? null;
  }
  insertSignoff(row) {
    this.db.prepare(`INSERT INTO done_signoffs (id, mandate_id, principal, agent, chain_id, order_id, proof_id, checklist_hash, not_before, summary, amount, checker_json, state, created_at, expires_at)
      VALUES (@id, @mandate_id, @principal, @agent, @chain_id, @order_id, @proof_id, @checklist_hash, @not_before, @summary, @amount, @checker_json, 'pending', @created_at, @expires_at)`).run(row);
    return this.getSignoff(row.id);
  }
  /** Moves a pending card to its decided state exactly once. */
  decideSignoff(id, state, decision, now) {
    return this.db.prepare("UPDATE done_signoffs SET state = ?, decision_json = ?, decided_at = ? WHERE id = ? AND state = 'pending'").run(state, JSON.stringify(decision), now, id).changes === 1;
  }
  /** Retention: drop the agent's summary 90 days after a decision (or after expiry for undecided cards). */
  pruneSignoffs(now) {
    const cut = now - DONE_RETENTION.signoffSummaryDays * 86400;
    return this.db.prepare("UPDATE done_signoffs SET summary = NULL WHERE summary IS NOT NULL AND COALESCE(decided_at, expires_at) <= ?").run(cut).changes;
  }
}
