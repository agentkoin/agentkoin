// AD-068 M2a: SQLite tables for AgentKoin Done (permission slips + sign-offs). Additive only: every table is new and
// named done_*; nothing here touches the Exchange or router tables. Created only when the Done flag is on.
// Privacy: no slip body is kept except in the one-time mailbox (deleted on first read or after the TTL); spend rows are
// counters only; sign-off rows keep the agent's summary until retention drops it.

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
`;

export const DONE_RETENTION = Object.freeze({ mailboxSeconds: 3600, nonceSeconds: 3600, signoffSummaryDays: 90 });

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
