// AD-068 M2a: HTTP routes for AgentKoin Done under /done/v1/*. Mounted by service/app.mjs only when the Done flag is on.
// Pages (/done, /done/review, /done/signoff/{id}, /done/app), passkeys and public counters are M2b/M3 and need their own yes.
import { DoneError } from "./service.mjs";

export const DONE_PATH = /^\/done\/v1(\/|$)/;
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

  return async function handle(req, res, { p, ip }) {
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
        if (p === "/done/v1") return J(200, { v: "agentkoin-done-index/v1", chainId: svc.chainId, issuer: svc.issuerAddress(), endpoints: ["POST /done/v1/drafts", "POST|GET /done/v1/mailbox/{draftNonce}", "POST /done/v1/check", "POST /done/v1/revocations", "GET /done/v1/revocations.json", "POST /done/v1/signoffs", "GET /done/v1/signoffs/{id}", "POST /done/v1/signoffs/{id}/decision"] });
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
