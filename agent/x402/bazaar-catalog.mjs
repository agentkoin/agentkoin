// x402 Bazaar catalog status for /v1/stats (bazaarCatalog). Factual counters only; no outbound call is made unless a payment verify
// was forwarded or a status refresh runs (at most once per ttl, started by a /v1/stats read, never awaited by it).
// Discovery check: CDP discovery API, GET /discovery/merchant?payTo=<our offer-bound deposit route> (one small request),
// plus the PayAI discovery list filtered by payTo. listed = a resource with our URL on our network at our price is present.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export const CDP_DISCOVERY_URL = "https://api.cdp.coinbase.com/platform/v2/x402/discovery";
export const PAYAI_DISCOVERY_URL = "https://facilitator.payai.network/discovery";

export function createBazaarCatalog({ stateDir, resourceUrl, network, getAccept, fetchImpl = (...a) => fetch(...a), nowMs = () => Date.now(), ttlMs = 24 * 3600 * 1000, timeoutMs = 8000 }) {
  const file = stateDir ? path.join(stateDir, "bazaar-catalog.json") : null;
  let state = { lastVerifyForwarded: null, lastExtensionResponse: null, discovery: { checkedAt: null, listed: null, sources: {} } };
  if (file) {
    try {
      state = { ...state, ...JSON.parse(readFileSync(file, "utf8")) };
    } catch {}
  }
  let inflight = null;
  const save = () => {
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(state));
    } catch {}
  };
  const matches = (items) => (items ?? []).some((r) => (r.resource === resourceUrl || r.url === resourceUrl) && (r.accepts ?? []).some((a) => a.network === network.id && String(a.amount) === String(network.amount)));
  async function get(url) {
    const r = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
  async function refresh() {
    const a = await getAccept();
    const payTo = a?.payTo;
    const sources = {};
    if (!payTo) {
      state.discovery = { checkedAt: new Date(nowMs()).toISOString(), listed: null, sources: { error: "no payTo" } };
      save();
      return state.discovery;
    }
    const probes = [
      ["cdp", CDP_DISCOVERY_URL + "/merchant?payTo=" + payTo, (b) => b?.resources],
      ["payai", PAYAI_DISCOVERY_URL + "/resources?limit=20&payTo=" + payTo, (b) => b?.items],
    ];
    for (const [name, url, pick] of probes) {
      try {
        const r = await get(url);
        sources[name] = { status: r.status, listed: r.status === 200 ? matches(pick(r.body)) : null };
      } catch (e) {
        sources[name] = { status: null, listed: null, error: String(e?.message ?? e).slice(0, 80) };
      }
    }
    const known = Object.values(sources).filter((s) => s.listed !== null);
    state.discovery = { checkedAt: new Date(nowMs()).toISOString(), listed: known.length ? known.some((s) => s.listed) : null, resource: resourceUrl, network: network.id, amount: network.amount, payTo, sources };
    save();
    return state.discovery;
  }
  return {
    /** Called after a verify was forwarded to a facilitator. */
    recordVerify({ facilitator, status, extensionResponses }) {
      state.lastVerifyForwarded = { at: new Date(nowMs()).toISOString(), facilitator, httpStatus: status ?? null };
      if (extensionResponses) state.lastExtensionResponse = { at: new Date(nowMs()).toISOString(), response: extensionResponses };
      save();
    },
    refresh,
    /** Snapshot for /v1/stats; kicks a background refresh when the last check is older than ttl. */
    snapshot() {
      const last = state.discovery.checkedAt ? Date.parse(state.discovery.checkedAt) : 0;
      if (!inflight && nowMs() - last > ttlMs) inflight = refresh().catch(() => {}).finally(() => { inflight = null; });
      return { listed: state.discovery.listed, checkedAt: state.discovery.checkedAt, lastVerifyForwarded: state.lastVerifyForwarded, lastExtensionResponse: state.lastExtensionResponse, discovery: state.discovery };
    },
  };
}
