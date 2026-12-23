// Dec 19 spec: zero-auth POST /v1/verify-bundle/dry-run. Pure function: hashes the supplied criteria and deliverable bytes,
// returns RFC 9530 Content-Digest values, an optional deterministic evaluation preview, and ready-to-send next-step payloads.
// No wallet, no payment, no chain reads, no state persisted.
import { createHash } from "node:crypto";
import { jcs } from "./canonical.mjs";

export const DRY_RUN_MAX_BYTES = 64 * 1024;
export const PREVIEW_SCHEMA = "verify-bundle-criteria/v1";

const sha = (b) => createHash("sha256").update(b).digest();
const hex = (d) => "0x" + d.toString("hex");
const cd = (d) => "sha-256=:" + d.toString("base64") + ":";

export class DryRunInputError extends Error {
  constructor(message, status = 400, code = "INVALID_INPUT") { super(message); this.status = status; this.code = code; }
}

/** Bytes a field stands for: a string = its UTF-8 bytes; an object/array = its RFC 8785 (JCS) UTF-8 bytes. */
export function fieldBytes(v, name) {
  if (typeof v === "string") return { bytes: Buffer.from(v, "utf8"), bytesOf: "utf8(string)" };
  if (v !== null && typeof v === "object") {
    let s;
    try { s = jcs(v); } catch { s = undefined; }
    if (typeof s !== "string") throw new DryRunInputError(`${name} cannot be canonicalized (RFC 8785)`);
    return { bytes: Buffer.from(s, "utf8"), bytesOf: "utf8(RFC8785(object))" };
  }
  throw new DryRunInputError(`${name} must be a JSON object, array or string`);
}

const asObject = (v) => {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) return v;
  if (typeof v === "string") { try { const o = JSON.parse(v); return o !== null && typeof o === "object" && !Array.isArray(o) ? o : null; } catch { return null; } }
  return null;
};

function pointer(doc, p) {
  if (p === "") return { found: true, value: doc };
  if (typeof p !== "string" || !p.startsWith("/")) return { found: false };
  let cur = doc;
  for (const raw of p.slice(1).split("/")) {
    const k = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, k)) return { found: false };
    cur = cur[k];
  }
  return { found: true, value: cur };
}
const eq = (a, b) => { try { return jcs(a) === jcs(b); } catch { return false; } };

/** Deterministic preview for criteria.schema === "verify-bundle-criteria/v1". Supported check types are listed in the response. */
export function evaluationPreview(criteria, deliverable, deliverableBytes) {
  const c = asObject(criteria);
  if (!c || c.schema !== PREVIEW_SCHEMA) return { available: false, reason: `criteria.schema is not "${PREVIEW_SCHEMA}"; no preview computed`, previewSchema: PREVIEW_SCHEMA };
  const checks = Array.isArray(c.checks) ? c.checks : null;
  if (!checks || checks.length === 0 || checks.length > 64) return { available: false, reason: "criteria.checks must be a non-empty array of at most 64 checks", previewSchema: PREVIEW_SCHEMA };
  let dDoc; let dParsed = false;
  const doc = () => {
    if (!dParsed) { dParsed = true; if (deliverable !== null && typeof deliverable === "object") dDoc = deliverable; else { try { dDoc = JSON.parse(deliverableBytes.toString("utf8")); } catch { dDoc = undefined; } } }
    return dDoc;
  };
  const out = checks.map((ck, i) => {
    const id = ck && typeof ck === "object" && ck.id !== undefined ? String(ck.id) : String(i);
    const r = (result, detail) => ({ id, type: ck?.type ?? null, result, detail });
    if (!ck || typeof ck !== "object") return r("fail", "check is not an object");
    switch (ck.type) {
      case "sha256": {
        const want = String(ck.equals ?? "").toLowerCase().replace(/^0x/, "");
        const got = sha(deliverableBytes).toString("hex");
        return /^[0-9a-f]{64}$/.test(want) ? r(want === got ? "pass" : "fail", `sha256(deliverable bytes) = 0x${got}`) : r("fail", "equals must be a 32-byte hex sha256");
      }
      case "equals": {
        const d = doc(); if (d === undefined) return r("fail", "deliverable is not JSON");
        const f = pointer(d, ck.path ?? "");
        return r(f.found && eq(f.value, ck.equals) ? "pass" : "fail", f.found ? `value at ${ck.path ?? ""} ${eq(f.value, ck.equals) ? "equals" : "does not equal"} the expected value` : `path ${ck.path} not found`);
      }
      case "required": {
        const d = doc(); if (d === undefined) return r("fail", "deliverable is not JSON");
        const paths = Array.isArray(ck.paths) ? ck.paths : [];
        const missing = paths.filter((p) => !pointer(d, p).found);
        return r(paths.length && !missing.length ? "pass" : "fail", missing.length ? `missing: ${missing.join(", ")}` : "all paths present");
      }
      case "contains": {
        const text = typeof deliverable === "string" ? deliverable : deliverableBytes.toString("utf8");
        return typeof ck.text === "string" ? r(text.includes(ck.text) ? "pass" : "fail", "substring check on the deliverable bytes") : r("fail", "text must be a string");
      }
      case "evidence": {
        // Dec 22 spec: a required artifact. Absent/null -> "unverifiable" (INDETERMINATE), never "pass" and not "fail".
        if (typeof ck.artifact !== "string" || !ck.artifact) return r("fail", "artifact must be a non-empty string");
        const d = doc();
        const arts = d && typeof d === "object" && d.artifacts && typeof d.artifacts === "object" ? d.artifacts : null;
        const present = Array.isArray(arts) ? arts.includes(ck.artifact) : !!arts && Object.prototype.hasOwnProperty.call(arts, ck.artifact) && arts[ck.artifact] !== null;
        return present ? r("pass", `artifact ${ck.artifact} present`) : r("unverifiable", `required artifact ${ck.artifact} missing`);
      }
      case "request_hash": {
        // Dec 22 spec: binds the deliverable to the buyer's original request. The deliverable names the request it answers.
        const want = String(ck.equals ?? "").toLowerCase().replace(/^0x/, "");
        if (!/^[0-9a-f]{64}$/.test(want)) return r("fail", "equals must be a 32-byte hex sha256 of the buyer request");
        const d = doc(); if (d === undefined) return r("fail", "deliverable is not JSON");
        const p = ck.path ?? "/requestHash";
        const f = pointer(d, p);
        if (!f.found) return r("fail", `path ${p} not found`);
        const got = String(f.value).toLowerCase().replace(/^0x/, "");
        return r(got === want ? "pass" : "fail", got === want ? "request_hash matches the buyer request" : "request_hash does not match the buyer request");
      }
      default:
        return r("fail", `unknown check type; supported: sha256, equals, required, contains, evidence, request_hash`);
    }
  });
  const anyFail = out.some((x) => x.result === "fail");
  const anyUnv = out.some((x) => x.result === "unverifiable");
  const verdict = anyFail ? "FAIL" : anyUnv ? "UNVERIFIABLE" : "PASS";
  const res = { available: true, previewSchema: PREVIEW_SCHEMA, verdict, checks: out, note: "deterministic preview only; not an evaluator verdict and not a signed receipt" };
  // Dec 22 spec: additive assessment (lowercase verdict, assessmentStatus, payoutBps) on every available preview; verdict PASS/FAIL unchanged.
    res.assessment = verdict === "UNVERIFIABLE"
      ? { verdict: "unverifiable", assessmentStatus: "INDETERMINATE", reasonCode: "MISSING_EVIDENCE", payoutBps: 0 }
      : { verdict: verdict === "PASS" ? "pass" : "fail", assessmentStatus: "DETERMINATE", payoutBps: verdict === "PASS" ? 10000 : 0 };
  if (typeof c.settlementPolicy === "string") res.enforcement = { settlementPolicy: c.settlementPolicy, applied: false, note: "dry-run reports the settlement policy; it does not enforce settlement" };
  return res;
}

/** Build the dry-run response. body = parsed JSON request. */
export function dryRunBundle(body, { base, testnet }) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new DryRunInputError("body must be a JSON object { criteria, deliverable }");
  for (const k of ["criteria", "deliverable"]) if (body[k] === undefined) throw new DryRunInputError(`missing field: ${k}`);
  const c = fieldBytes(body.criteria, "criteria");
  const d = fieldBytes(body.deliverable, "deliverable");
  const ch = sha(c.bytes), dh = sha(d.bytes);
  const criteriaHash = hex(ch), deliverableHash = hex(dh);
  const B = base.replace(/\/$/, "");
  return {
    schema: "agentkoin-verify-bundle-dry-run/v1",
    criteriaHash,
    criteriaContentDigest: cd(ch),
    criteriaBytes: c.bytes.length,
    criteriaBytesOf: c.bytesOf,
    deliverableHash,
    deliverableContentDigest: cd(dh),
    deliverableBytes: d.bytes.length,
    deliverableBytesOf: d.bytesOf,
    hashRule: "sha256 of the field bytes: a JSON string is hashed as its UTF-8 bytes; an object or array as its RFC 8785 (JCS) UTF-8 bytes. Content-Digest is RFC 9530 sha-256=:<base64>:",
    evaluationPreview: evaluationPreview(body.criteria, body.deliverable, d.bytes),
    nextStep: {
      notarize: {
        method: "POST",
        url: `${B}/v1/notarize`,
        headers: { "content-type": "application/json" },
        body: { sha256: deliverableHash },
        payment: "x402 exact; without PAYMENT-SIGNATURE the response is 402 with accepts[]; price 0.012 USDC per call",
      },
      exchangeEscrowOrder: {
        method: "POST",
        url: `${B}/exchange/v1/orders`,
        headers: { "content-type": "application/json" },
        body: { mode: "escrow", listing_id: "<listing_id>", skill_id: "<skill_id>", buyer: "<buyer address>" },
        note: "listing_id, skill_id and buyer are placeholders; an EIP-712 OrderIntent signature is required (see the Exchange llms.txt). Criteria are pinned by the listing.",
        listings: `${B}/exchange/v1/listings`,
      },
      fees: {
        url: `${B}/.well-known/agentkoin-exchange.json`,
        buyerFee: "Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC",
        notarize: "Notarize 0.012 USDC per call",
      },
    },
    persisted: false,
    payment: "none",
    testnet: !!testnet,
  };
}
