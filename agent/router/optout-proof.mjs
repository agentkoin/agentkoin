// AD-074 (H1): proof of control for POST /v1/optout listing removal.
//  - A request without proof records a do-not-contact entry only (the door-knocker honours it). It removes nothing and blocks nothing.
//  - Listing removal and the re-listing block need one of:
//      eip712:     OptOut{match, signer, action, expiresAt} signed by the seller / payTo address. match must be that address or a
//                  listing / service id whose seller or payTo is that address. Scope: that address or that id.
//      well-known: the host serves a live token at https://<host>/.well-known/agentcoin-claim (same file as the listing claim flow).
//                  Scope: that exact host (no parent or sibling hosts).
//  - Blocks are reversible with the same proof and action "undo".
import { getAddress, isAddress, recoverTypedDataAddress } from "viem";
import { randomBytes } from "node:crypto";
import { normalizeMatch } from "./optout.mjs";

export const OPTOUT_TYPES = { OptOut: [{ name: "match", type: "string" }, { name: "signer", type: "address" }, { name: "action", type: "string" }, { name: "expiresAt", type: "uint256" }] };
export const optOutDomain = (chainId) => ({ name: "AgentKoin OptOut", version: "1", chainId });
export const OPTOUT_ACTIONS = ["optout", "undo"];
export const LISTING_ID_RE = /^lst_[0-9a-f]{16}$/;

export function optOutTypedData({ chainId, match, signer, action = "optout", expiresAt }) {
  return { domain: optOutDomain(chainId), types: OPTOUT_TYPES, primaryType: "OptOut", message: { match, signer: getAddress(signer), action, expiresAt: String(expiresAt) } };
}

/** Classify a match string for proof purposes. */
export function proofTarget(match) {
  const s = String(match).trim();
  if (LISTING_ID_RE.test(s.toLowerCase())) return { kind: "listing", v: s.toLowerCase() };
  const nm = normalizeMatch(s);
  if (nm.kind === "address") return { kind: "address", v: getAddress(nm.v) };
  if (nm.kind === "service") return { kind: "service", v: nm.v };
  if (nm.kind === "host") return { kind: "host", v: nm.v.replace(/:\d+$/, "") };
  return { kind: nm.kind === "none" ? "none" : "unsupported", v: null, nmKind: nm.kind };
}

/** In-memory well-known tokens: host -> [{token, issuedAt}] (<= 3 per host, <= 5000 hosts, 1 h). An issue never overwrites a live token. */
export class OptOutTokens {
  constructor({ now = () => Date.now(), ttlMs = 3600_000, perHost = 3, maxHosts = 5000 } = {}) {
    Object.assign(this, { now, ttlMs, perHost, maxHosts, m: new Map() });
  }
  live(host) {
    const t = this.now();
    const xs = (this.m.get(host) ?? []).filter((x) => t - x.issuedAt < this.ttlMs);
    if (xs.length) this.m.set(host, xs);
    else this.m.delete(host);
    return xs;
  }
  issue(host) {
    const xs = this.live(host);
    if (xs.length >= this.perHost) return xs[xs.length - 1];
    if (!this.m.has(host) && this.m.size >= this.maxHosts) {
      for (const h of [...this.m.keys()]) this.live(h);
      if (this.m.size >= this.maxHosts) return null;
    }
    const x = { token: `agentkoin-optout-v1:${host}:${randomBytes(12).toString("hex")}`, issuedAt: this.now() };
    xs.push(x);
    this.m.set(host, xs);
    return x;
  }
}

/** What an agent sends to remove listings (or undo a block) for this match. Factual, machine-readable. */
export function proofOptions({ chainId, url, match, action = "optout", target, token = null, now = Date.now() }) {
  const out = { required_for: action === "undo" ? "undoing a listing block" : "removing listings and blocking re-listing", url, method: "POST" };
  const exp = Math.floor(now / 1000) + 3600;
  if (target.kind === "address" || target.kind === "listing" || target.kind === "service") {
    const signer = target.kind === "address" ? target.v : "<seller or payTo address of the listing>";
    out.eip712 = {
      typedData: target.kind === "address" ? optOutTypedData({ chainId, match, signer, action, expiresAt: exp }) : { domain: optOutDomain(chainId), types: OPTOUT_TYPES, primaryType: "OptOut", message: { match, signer, action, expiresAt: String(exp) } },
      body: { match, action, proof: { method: "eip712", signer, expiresAt: String(exp), signature: "0x<65-byte EIP-712 signature over typedData>" } },
      rule: "signer must be the listing seller or payTo address (for an address match: the address itself); expiresAt is unix seconds, in the future and at most 24 h ahead; match and action must be the exact strings that were signed",
    };
  }
  if (target.kind === "host") {
    out.wellKnown = token
      ? { serve: { url: `https://${target.v}/.well-known/agentcoin-claim`, content: token.token, validForSeconds: 3600 }, body: { match: target.v, action, proof: { method: "well-known" } }, rule: "the file must be served over https by this exact host with HTTP 200 and contain the token; scope is this exact host only" }
      : { error: "token store full; retry later" };
  }
  if (!out.eip712 && !out.wellKnown) out.supported_matches = ["listing id (lst_...)", "service id (svc_...)", "seller or payTo address (0x...)", "exact host or URL (https://host/...)"];
  return out;
}

/**
 * Verify a proof. ctx: { chainId, now(), tokens: OptOutTokens, fetchDoc(url, {text}), ownerOfListing(id) -> [addresses], ownerOfService(id) -> [addresses] }.
 * Returns { ok: true, scope: {kind: "address"|"listing"|"service"|"host", v}, method, signer? } or { ok: false, status, error }.
 */
export async function verifyOptOutProof(ctx, { match, action, proof, target }) {
  if (!proof || typeof proof !== "object") return { ok: false, status: 400, error: "proof must be an object {method: eip712|well-known, ...}" };
  if (proof.method === "eip712") {
    if (!["address", "listing", "service"].includes(target.kind)) return { ok: false, status: 400, error: "eip712 proof works for a listing id, service id or seller/payTo address match; for a host use proof.method well-known" };
    const { signer, expiresAt, signature } = proof;
    if (!signer || !isAddress(String(signer), { strict: false })) return { ok: false, status: 400, error: "proof.signer (EVM address) required" };
    if (!/^[0-9]{1,12}$/.test(String(expiresAt ?? ""))) return { ok: false, status: 400, error: "proof.expiresAt (unix seconds) required" };
    const nowS = Math.floor(ctx.now() / 1000);
    if (Number(expiresAt) < nowS || Number(expiresAt) > nowS + 86400) return { ok: false, status: 400, error: "proof.expiresAt must be in the future and at most 24 h ahead" };
    if (!/^0x[0-9a-fA-F]{130}$/.test(String(signature ?? ""))) return { ok: false, status: 400, error: "proof.signature must be 0x + 130 hex" };
    const td = optOutTypedData({ chainId: ctx.chainId, match, signer, action, expiresAt });
    let rec;
    try {
      rec = getAddress(await recoverTypedDataAddress({ ...td, message: { ...td.message, expiresAt: BigInt(expiresAt) }, signature }));
    } catch {
      return { ok: false, status: 400, error: "proof.signature does not parse" };
    }
    const s = getAddress(signer);
    if (rec !== s) return { ok: false, status: 403, error: "proof.signature is not by proof.signer", recovered: rec };
    if (target.kind === "address") {
      if (target.v !== s) return { ok: false, status: 403, error: "for an address match the signer must be that address" };
    } else {
      const owners = (target.kind === "listing" ? await ctx.ownerOfListing(target.v) : await ctx.ownerOfService(target.v)) ?? null;
      if (owners == null) return { ok: false, status: 404, error: `unknown ${target.kind} id` };
      if (owners === "seed") return { ok: false, status: 409, error: "AgentKoin seed listing" };
      if (!owners.map((a) => getAddress(a)).includes(s)) return { ok: false, status: 403, error: `signer is not the seller or payTo address of this ${target.kind}` };
    }
    return { ok: true, scope: { kind: target.kind, v: target.v }, method: "eip712", signer: s };
  }
  if (proof.method === "well-known") {
    if (target.kind !== "host") return { ok: false, status: 400, error: "well-known proof works for a host or URL match" };
    const live = ctx.tokens.live(target.v);
    if (!live.length) return { ok: false, status: 400, error: "no live token for this host: POST /v1/optout {match, action} without proof first to get one" };
    const res = await ctx.fetchDoc(`https://${target.v}/.well-known/agentcoin-claim`, { text: true });
    const body = typeof res?.body === "string" ? res.body : "";
    if (res?.status !== 200 || !live.some((x) => body.includes(x.token))) return { ok: false, status: 403, error: `token not found at https://${target.v}/.well-known/agentcoin-claim (HTTP ${res?.status ?? 0}${res?.error ? ", " + res.error : ""})` };
    return { ok: true, scope: { kind: "host", v: target.v }, method: "well-known" };
  }
  return { ok: false, status: 400, error: "proof.method must be eip712 or well-known" };
}
