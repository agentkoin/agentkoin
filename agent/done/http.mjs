// AD-068: HTTP routes for AgentKoin Done. Mounted by service/app.mjs only when the Done flag is on.
// M2a: the agent API under /done/v1/*. M2b: the human pages (/done, /done/review, /done/signoff/{id}, /done/app), their
// assets (/done/assets/*), passkeys, the dashboard session, kept copies and stored drafts. Public counters are M3.
import { DoneError } from "./service.mjs";
import { DONE_PAGE_HEADERS } from "./pages.mjs";

export const DONE_PATH = /^\/done\/v1(\/|$)/;
export const DONE_PAGE_PATH = /^\/done(\/(review|app|signoff\/[^/]+|assets\/[^/]+))?$/;
const SIGNOFF_ID = /^so_[0-9a-f]{32}$/;
export const DONE_WRITES_PER_IP_PER_HOUR = 120;

/**
 * d: { service: () => Promise<DoneService>, json(res,status,body,headers), rawJson(res,status,body,headers),
 *      readBody(req,max) -> Buffer, isOperator(req) -> bool, admitWrite(ip) -> bool }
 */
export function makeDoneHttp(d) {
  const parse = (buf) => {
    if (!buf?.length) throw new DoneError(400, "BAD_INPUT", "body must be JSON");
    let b;
    try {
      b = JSON.parse(buf.toString("utf8"));
    } catch {
      throw new DoneError(400, "BAD_INPUT", "body must be JSON");
    }
    if (b === null || typeof b !== "object" || Array.isArray(b)) throw new DoneError(400, "BAD_INPUT", "body must be a JSON object");
    return b;
  };
  const noStore = { "cache-control": "no-store" };

  const bearer = (req) => {
    const h = String(req.headers.authorization ?? "");
    return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  };
  const pageCtx = () => ({ chainId: d.chainId, rpId: d.rpId ?? "agentcoinhq.com" });
  const html = (res, status, body) => (d.raw(res, status, body, "text/html; charset=utf-8", DONE_PAGE_HEADERS), true);

  async function pages(req, res, p) {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    let m;
    if ((m = p.match(/^\/done\/assets\/([^/]+)$/))) {
      const a = d.asset(m[1]);
      if (!a) return d.json(res, 404, { error: "no such asset", code: "NOT_FOUND" }), true;
      return d.raw(res, 200, a.body, a.type, a.headers), true;
    }
    if ((m = p.match(/^\/done\/signoff\/([^/]+)$/))) {
      if (!SIGNOFF_ID.test(m[1])) return html(res, 404, d.page("index", pageCtx()).replace("<h1>Permission slips for your agent</h1>", "<h1>No such sign-off</h1>"));
      const svc = await d.service();
      let card;
      try {
        card = svc.getSignoff(m[1]);
      } catch (e) {
        if (e instanceof DoneError && e.status === 404) return html(res, 404, d.page("index", pageCtx()).replace("<h1>Permission slips for your agent</h1>", "<h1>No such sign-off</h1>"));
        throw e;
      }
      return html(res, 200, d.page("signoff", pageCtx(), card));
    }
    const name = p === "/done" ? "index" : p === "/done/review" ? "review" : p === "/done/app" ? "app" : null;
    if (!name) return false;
    return html(res, 200, d.page(name, pageCtx()));
  }

  return async function handle(req, res, { p, ip }) {
    if (DONE_PAGE_PATH.test(p)) return pages(req, res, p);
    if (!DONE_PATH.test(p)) return false;
    const J = (s, b, h = {}) => (d.json(res, s, b, { ...noStore, ...h }), true);
    try {
      const svc = await d.service();
      let m;
      const write = req.method === "POST";
      if (write && !d.admitWrite(ip)) throw new DoneError(429, "RATE_LIMIT", `Done writes are capped at ${DONE_WRITES_PER_IP_PER_HOUR} per IP per hour`, { retryAfterSeconds: 3600 });
      const body = write ? parse(await d.readBody(req, 65_536)) : null;
      if (req.method === "GET" || req.method === "HEAD") {
        if (p === "/done/v1/revocations.json") {
          const list = await svc.revocationList();
          return d.rawJson(res, 200, list, { "cache-control": "public, max-age=60" }), true;
        }
        if ((m = p.match(/^\/done\/v1\/mailbox\/([^/]+)$/))) {
          const item = svc.mailboxTake(m[1]);
          if (!item) throw new DoneError(404, "MAILBOX_EMPTY", "no reply yet, already read, or expired (1 h)");
          return J(200, item.state === "signed" ? { state: "signed", slip: item.mandate, mandateId: item.mandateId, nextStep: "keep-slip" } : { state: "declined", nextStep: "stop" });
        }
        if ((m = p.match(/^\/done\/v1\/signoffs\/([^/]+)$/))) return J(200, svc.getSignoff(m[1]));
        if ((m = p.match(/^\/done\/v1\/drafts\/([^/]+)$/))) return J(200, svc.getDraft(m[1]));
        if ((m = p.match(/^\/done\/v1\/passkeys\/([^/]+)$/))) return J(200, svc.getPasskey(decodeURIComponent(m[1])));
        if (p === "/done/v1/me") return J(200, await svc.me(bearer(req)));
        if ((m = p.match(/^\/done\/v1\/approvals\/([^/]+)$/))) return J(200, svc.getApproval(m[1]));
        if (p === "/done/v1/permissions") return J(200, await svc.me(bearer(req)).then((x) => ({ principal: x.principal, permissions: x.permissions })));
        if (p === "/done/v1") return J(200, { v: "agentkoin-done-index/v1", chainId: svc.chainId, issuer: svc.issuerAddress(), endpoints: ["POST /done/v1/drafts", "POST|GET /done/v1/mailbox/{draftNonce}", "POST /done/v1/check", "POST /done/v1/revocations", "GET /done/v1/revocations.json", "POST /done/v1/signoffs", "GET /done/v1/signoffs/{id}", "POST /done/v1/signoffs/{id}/decision", "GET /done/v1/drafts/{id}", "POST /done/v1/prepare", "POST /done/v1/webauthn/options", "POST /done/v1/webauthn/register", "GET /done/v1/passkeys/{credentialId}", "POST /done/v1/session", "POST /done/v1/session/end", "GET /done/v1/me", "POST /done/v1/slips", "POST /done/v1/slips/{mandateId}/delete", "POST /done/v1/approve", "GET /done/v1/approvals/{id}", "POST /done/v1/permissions", "GET /done/v1/permissions", "POST /done/v1/rules/{id}/disable", "POST /done/v1/approvals/{id}/revoke"], approver: { http: "POST /done/v1/approve", mcpTool: "approve_action", answers: ["approve", "pending", "deny"], poll: "GET /done/v1/approvals/{id} or get_signoff", callback: "optional callbackUrl (https); body signed EIP-191 by the issuer key; headers x-agentkoin-done-signer, x-agentkoin-done-signature; at most 3 attempts" }, pages: ["/done", "/done/review", "/done/signoff/{id}", "/done/app"], passkeys: { rpId: pageCtx().rpId, scheme: "webauthn-es256" } });
      }
      if (write) {
        if (p === "/done/v1/drafts") return J(200, await svc.draft(body));
        if ((m = p.match(/^\/done\/v1\/mailbox\/([^/]+)$/))) return J(201, await svc.mailboxPut(m[1], body));
        if (p === "/done/v1/check") return J(200, await svc.check(body));
        if (p === "/done/v1/revocations") return J(201, await svc.revoke(body));
        if (p === "/done/v1/signoffs") {
          const r = await svc.requestSignoff(body);
          return J(r.idempotent ? 200 : 201, r);
        }
        if ((m = p.match(/^\/done\/v1\/signoffs\/([^/]+)\/decision$/))) return J(200, await svc.decide(m[1], body));
        if (p === "/done/v1/prepare") return J(200, await svc.prepare(body));
        if (p === "/done/v1/approve") return J(200, await svc.approve(body));
        if (p === "/done/v1/permissions") return J(201, await svc.loadPermissions(body));
        if ((m = p.match(/^\/done\/v1\/rules\/([^/]+)\/disable$/))) return J(200, svc.disableRule(bearer(req), m[1]));
        if ((m = p.match(/^\/done\/v1\/approvals\/([^/]+)\/revoke$/))) return J(200, svc.revokeApproval(bearer(req), m[1]));
        if (p === "/done/v1/webauthn/options") return J(200, svc.webauthnOptions(body));
        if (p === "/done/v1/webauthn/register") return J(201, await svc.registerPasskey(body));
        if (p === "/done/v1/session") return J(201, await svc.signIn(body));
        if (p === "/done/v1/session/end") return J(200, svc.signOut(bearer(req)));
        if (p === "/done/v1/slips") return J(201, await svc.keepSlip(bearer(req), body.mandate));
        if ((m = p.match(/^\/done\/v1\/slips\/([^/]+)\/delete$/))) return J(200, svc.deleteSlip(bearer(req), m[1]));
        if (p === "/done/v1/spend") {
          if (!d.isOperator(req)) throw new DoneError(403, "INTERNAL_ONLY", "spend counters are recorded by the service itself");
          return J(200, await svc.recordSpend(body));
        }
      }
      throw new DoneError(404, "NOT_FOUND", "no such Done endpoint", { index: "/done/v1" });
    } catch (e) {
      if (e instanceof DoneError || e?.status === 413) {
        const status = e.status ?? 400;
        const h = status === 429 ? { "retry-after": "3600" } : {};
        return J(status, { error: e.message, ...(e.extra ?? { code: "BODY_TOO_LARGE" }) }, h);
      }
      throw e;
    }
  };
}
