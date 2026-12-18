// Dec 18 spec: deterministic job artifact bytes (deliverable, criteria) for GET /v1/jobs/{id}/{deliverable,criteria,bundle}.
// Bytes are only served when their hash equals the on-chain hash, so every 200 response is verifiable by the caller.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { getAddress, keccak256, toBytes } from "viem";
import { jcs } from "./canonical.mjs";
import { canarySpec, KNOWN_CANARY_REQUESTS } from "./job-proof.mjs";

export const sha256Hex = (b) => "0x" + createHash("sha256").update(b).digest("hex");
export const ARTIFACT_MAX_BYTES = 256 * 1024;
export const INLINE_MAX_BYTES = 64 * 1024;
// Canary request ids beyond KNOWN_CANARY_REQUESTS that are published (x402#2887: holistis canary = testnet job 41).
export const EXTRA_CANARY_REQUESTS = ["cr_3aa24277f7c4059e"];
const ZERO = "0x" + "0".repeat(64);
const lc = (s) => String(s ?? "").toLowerCase();

// Packaged files (under agent/static): [relative path, content-type, kind]
export const PACKAGED_ARTIFACTS = [
  ["jobs/1/deliverable.json", "application/json", "deliverable"], // bbv-job1 = testnet job 29
  ["jobs/artifacts/bbv-job1-criteria.json", "application/json", "criteria"], // bbv-job1 criteria document, sha256 = job 29 specHash
  ["jobs/stipulatio/delivery.csv", "text/csv; charset=utf-8", "deliverable"],
  ["jobs/stipulatio/contract.txt", "text/plain; charset=utf-8", "criteria"], // specHash preimage of the Stipulatio job (contract_hash)
  ["jobs/stipulatio/program.json", "application/json", "program"],
];

export function createArtifactStore({ agentDir, storeDir, packaged = PACKAGED_ARTIFACTS }) {
  const files = [];
  for (const [rel, type, kind] of packaged) {
    try { const bytes = readFileSync(path.join(agentDir, "static", rel)); files.push({ rel, type, kind, bytes, sha256: sha256Hex(bytes) }); } catch { /* not packaged in this build */ }
  }
  const casPath = (h) => path.join(storeDir, h.slice(2) + ".bin");
  const casMeta = (h) => path.join(storeDir, h.slice(2) + ".json");

  function byHash(hash, kinds) {
    const h = lc(hash);
    if (!h || h === ZERO) return null;
    for (const f of files) if (f.sha256 === h && (!kinds || kinds.includes(f.kind))) return { bytes: f.bytes, contentType: f.type, source: "packaged:" + f.rel, sha256: h };
    try {
      if (existsSync(casPath(h))) {
        const bytes = readFileSync(casPath(h));
        if (sha256Hex(bytes) !== h) return null;
        let type = "application/octet-stream";
        try { type = JSON.parse(readFileSync(casMeta(h), "utf8")).contentType ?? type; } catch { /* default */ }
        return { bytes, contentType: type, source: "uploaded", sha256: h };
      }
    } catch { /* unreadable */ }
    return null;
  }

  /** Canary jobs: spec = JCS(canary spec), deliverable = UTF-8 "agentkoin-canary:<requestId>". Accepted only if the recomputed hash equals the on-chain hash. */
  function canary(job) {
    if (!job?.specHash || !job?.evaluator) return null;
    for (const requestId of [...KNOWN_CANARY_REQUESTS, ...EXTRA_CANARY_REQUESTS]) {
      let spec;
      try { spec = canarySpec({ requestId, evaluator: job.evaluator, amount: job.amount }); } catch { continue; }
      if (sha256Hex(jcs(spec)) === lc(job.specHash)) return { requestId, specBytes: Buffer.from(jcs(spec), "utf8"), deliverableBytes: Buffer.from("agentkoin-canary:" + requestId, "utf8") };
    }
    return null;
  }

  function deliverable(job) {
    const h = lc(job?.deliverableHash);
    if (!h || h === ZERO) return null;
    const f = byHash(h, ["deliverable"]);
    if (f) return f;
    const c = canary(job);
    if (c && sha256Hex(c.deliverableBytes) === h) return { bytes: c.deliverableBytes, contentType: "text/plain; charset=utf-8", source: "canary:" + c.requestId, sha256: h };
    return null;
  }

  function criteria(job) {
    const h = lc(job?.specHash);
    if (!h || h === ZERO) return null;
    const f = byHash(h, ["criteria", "program"]);
    if (f) return { ...f, hashAlgorithm: "sha256" };
    const c = canary(job);
    if (c && sha256Hex(c.specBytes) === h) return { bytes: c.specBytes, contentType: "application/json", source: "canary:" + c.requestId, sha256: h, hashAlgorithm: "sha256(RFC8785(agentkoin-canary/v1 canary spec))" };
    return null;
  }

  function put(bytes, contentType) {
    const h = sha256Hex(bytes);
    mkdirSync(storeDir, { recursive: true });
    const tmp = casPath(h) + "." + process.pid + ".tmp";
    writeFileSync(tmp, bytes);
    renameSync(tmp, casPath(h));
    const t = String(contentType ?? "").split(";")[0].trim().toLowerCase();
    writeFileSync(casMeta(h), JSON.stringify({ contentType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(t) ? t : "application/octet-stream", bytes: bytes.length, storedAt: new Date().toISOString() }));
    return h;
  }

  return { deliverable, criteria, put, byHash, files };
}

export const digestHeader = (bytes) => "sha-256=:" + createHash("sha256").update(bytes).digest("base64") + ":";
export { keccak256, toBytes, getAddress };
