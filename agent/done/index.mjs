// AD-068 M2a: AgentKoin Done server module (permission slips + sign-offs). OFF by default.
// Turn on with AGENTCOIN_DONE_ENABLED=1 (needs Node >= 22.18 for done/src type stripping, and done/ resolving viem, ajv
// and canonicalize). With the flag off, service/app.mjs adds no route, no tool and no table, and never imports done/src.
import { DoneService } from "./service.mjs";
import { makeDoneHttp, DONE_PATH, DONE_WRITES_PER_IP_PER_HOUR } from "./http.mjs";
import { doneTools, DONE_TOOL_NAMES } from "./tools.mjs";
import { makeTypedDataVerifier, makeMessageVerifier } from "./verify.mjs";
import { donePage, doneAsset, quickstartMarkdown } from "./pages.mjs";
import { doneOpenapi } from "./openapi.mjs";
import { makeCallbackSender } from "./callback.mjs";
import { loadIssuer } from "./issuer.mjs";

export { DoneService, DoneError, loadCore, DONE_LIMITS } from "./service.mjs";
export { DoneStore, DONE_SCHEMA, DONE_RETENTION } from "./store.mjs";
export { makeDoneHttp, DONE_PATH, doneTools, DONE_TOOL_NAMES, makeTypedDataVerifier, makeMessageVerifier, loadIssuer };
export { DONE_PAGE_CSP, DONE_ASSETS } from "./pages.mjs";
export { makeCallbackSender, CALLBACK_ATTEMPTS } from "./callback.mjs";

export const DONE_FLAG = "AGENTCOIN_DONE_ENABLED";
export const DONE_ISSUER_KEY_ENV = "AGENTCOIN_DONE_ISSUER_KEY_FILE";

export function doneConfig(env = process.env) {
  return { enabled: env[DONE_FLAG] === "1", issuerKeyFile: env[DONE_ISSUER_KEY_ENV] || null };
}

/**
 * Wires Done for the service. o: { db, chainId, publicUrl, publicClient?, issuerKeyFile?, json, rawJson, raw, readBody,
 * isOperator, callerIp?, log?, webauthn? }. raw(res, status, body, type, headers) sends bytes as-is (pages, assets). Returns { http, tools, service(), hits }. Nothing is constructed until first use.
 */
export function createDone(o) {
  const hits = new Map();
  const admitWrite = (ip) => {
    const t = Date.now();
    const k = String(ip ?? "?");
    const a = (hits.get(k) ?? []).filter((x) => t - x < 3600_000);
    if (a.length >= (o.writesPerIpPerHour ?? DONE_WRITES_PER_IP_PER_HOUR)) return false;
    a.push(t);
    hits.set(k, a);
    if (hits.size > 10_000) hits.clear();
    return true;
  };
  let issuerCache;
  const issuer = () => {
    if (issuerCache !== undefined) return issuerCache;
    if (!o.issuerKeyFile) return (issuerCache = null);
    try {
      issuerCache = loadIssuer(o.issuerKeyFile);
      o.log?.({ evt: "done-issuer-loaded", issuer: issuerCache.address });
    } catch (e) {
      o.log?.({ evt: "done-issuer-unavailable", error: String(e.message).slice(0, 200) });
      issuerCache = null;
    }
    return issuerCache;
  };
  let svc = null;
  const service = async () => {
    svc ??= new DoneService({
      db: o.db, chainId: o.chainId, publicUrl: o.publicUrl, now: o.now, issuer, webauthn: o.webauthn,
      verifier: o.publicClient ? makeTypedDataVerifier({ publicClient: o.publicClient, chainId: o.chainId }) : undefined,
      messageVerifier: makeMessageVerifier({ publicClient: o.publicClient }),
      callback: o.callback ?? makeCallbackSender({ issuer, post: o.callbackPost, log: o.log }),
    });
    return svc;
  };
  const http = makeDoneHttp({ service, json: o.json, rawJson: o.rawJson, raw: o.raw, readBody: o.readBody, isOperator: o.isOperator ?? (() => false), admitWrite, page: donePage, asset: doneAsset, chainId: o.chainId, rpId: o.webauthn?.rpId, quickstart: quickstartMarkdown, openapi: () => doneOpenapi({ publicUrl: o.publicUrl, chainId: o.chainId, issuer: issuer()?.address ?? null }) });
  const tools = doneTools({ service, admitWrite, callerIp: o.callerIp });
  return { http, tools, service, hits, admitWrite };
}
