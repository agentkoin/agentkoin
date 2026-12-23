// Dec 23 spec: zero-auth GET /v1/verify-bundle/fixtures.tar.gz. Deterministic, self-contained offline archive of the
// verify-bundle fixture pack: manifest.json (SHA-256 of every member), fixtures.json (the full GET /v1/verify-bundle/fixtures
// body), artifacts/<vector>.json (exact raw deliverable bytes hashed by dry-run) and expected/<vector>.json (exact dry-run
// response bytes). Built once in memory; no wallet, no payment, no chain reads, nothing persisted.
//
// Determinism: ustar entries sorted by path (byte order), mtime 0, uid/gid 0, empty uname/gname, mode 0644 (dirs 0755),
// gzip with mtime 0, no file name, OS byte 3 (Unix), fixed compression level 9.
import { createHash } from "node:crypto";
import { gzipSync, constants as zc } from "node:zlib";
import { jcs } from "./canonical.mjs";
import { VERSION } from "./version.mjs";
import { FIXTURES, fixturePayloads, verifyBundleFixtures, CRITERIA_SCHEMA, REPO_COMMIT, REPO_COMMIT_NOTE } from "./verify-bundle-fixtures.mjs";
import { dryRunBundle } from "./verify-bundle-dry-run.mjs";

export const ARCHIVE_SCHEMA = "agentkoin-verify-bundle-fixtures-archive/v1";
export const ARCHIVE_CONTENT_TYPE = "application/gzip";
const sha256hex = (b) => createHash("sha256").update(b).digest("hex");

/** Same serialisation as the service JSON responses on testnet: 2-space indent + testnet/realValue label. */
const wireJson = (o) => Buffer.from(JSON.stringify({ ...o, testnet: true, realValue: false }, null, 2), "utf8");

function tarHeader(name, size, typeflag, mode) {
  const h = Buffer.alloc(512);
  const put = (s, off, len) => h.write(s, off, len, "ascii");
  const oct = (n, off, len) => put(n.toString(8).padStart(len - 1, "0") + "\0", off, len);
  if (Buffer.byteLength(name) > 100) throw new Error("tar name too long: " + name);
  put(name, 0, 100);
  oct(mode, 100, 8);
  oct(0, 108, 8); // uid
  oct(0, 116, 8); // gid
  oct(size, 124, 12);
  oct(0, 136, 12); // mtime
  h.write("        ", 148, 8, "ascii"); // checksum placeholder
  put(typeflag, 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

/** Deterministic ustar archive of [{path, bytes}] (+ directory entries for parent dirs), sorted by path. */
export function deterministicTar(files) {
  const dirs = new Set();
  for (const f of files) { const i = f.path.lastIndexOf("/"); if (i > 0) dirs.add(f.path.slice(0, i + 1)); }
  const entries = [
    ...[...dirs].map((d) => ({ path: d, dir: true })),
    ...files.map((f) => ({ path: f.path, bytes: Buffer.from(f.bytes) })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parts = [];
  for (const e of entries) {
    if (e.dir) { parts.push(tarHeader(e.path, 0, "5", 0o755)); continue; }
    parts.push(tarHeader(e.path, e.bytes.length, "0", 0o644), e.bytes);
    const pad = (512 - (e.bytes.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function deterministicGzip(buf) {
  const gz = gzipSync(buf, { level: 9 });
  gz.writeUInt32LE(0, 4); // mtime
  gz[8] = 2; // XFL: maximum compression
  gz[9] = 3; // OS: Unix
  return gz;
}

/** Members of the archive except manifest.json, as [{path, bytes, vector?, kind}]. */
export function archiveMembers(base, opts = {}) {
  const B = String(base).replace(/\/$/, "");
  const pack = verifyBundleFixtures(B, opts);
  const members = [{ path: "fixtures.json", bytes: wireJson(pack), kind: "fixtures" }];
  for (const f of FIXTURES) {
    const ps = fixturePayloads(f);
    const artifacts = new Map();
    const exp = [];
    for (const [name, payload] of ps) {
      const deliverable = payload.deliverable;
      const artifact = typeof deliverable === "string" ? Buffer.from(deliverable, "utf8") : Buffer.from(jcs(deliverable), "utf8");
      artifacts.set(sha256hex(artifact), { artifact, name });
      const resp = dryRunBundle(structuredClone(payload), { base: B, testnet: true });
      if (ps.length === 1) members.push({ path: "expected/" + f.id + ".json", bytes: wireJson(resp), kind: "expected", vector: name, fixture: f.id });
      else exp.push([name.slice(f.id.length + 1), resp]);
    }
    if (ps.length > 1) {
      // Multi-variant case: one expected file per case holding each variant's exact dry-run response, keyed by variant id.
      const obj = Object.fromEntries(exp.map(([k, v]) => [k, { ...v, testnet: true, realValue: false }]));
      members.push({ path: "expected/" + f.id + ".json", bytes: wireJson(obj), kind: "expected", fixture: f.id, variants: Object.keys(obj), note: "object keyed by variant id; each value is the exact dry-run response body of that variant" });
    }
    if (artifacts.size === 1) {
      const { artifact } = [...artifacts.values()][0];
      members.push({ path: "artifacts/" + f.id + ".json", bytes: artifact, kind: "artifact", fixture: f.id, vectors: ps.map(([n]) => n) });
    } else {
      for (const [name, payload] of ps) {
        const deliverable = payload.deliverable;
        const artifact = typeof deliverable === "string" ? Buffer.from(deliverable, "utf8") : Buffer.from(jcs(deliverable), "utf8");
        members.push({ path: "artifacts/" + name + ".json", bytes: artifact, kind: "artifact", fixture: f.id, vectors: [name] });
      }
    }
  }
  return members;
}

let cache = new Map();
export function fixturesArchive(base, opts = {}) {
  const key = JSON.stringify([String(base).replace(/\/$/, ""), opts]);
  if (cache.has(key)) return cache.get(key);
  const B = String(base).replace(/\/$/, "");
  const members = archiveMembers(B, opts);
  const files = members.map((m) => ({
    path: m.path,
    bytes: m.bytes.length,
    sha256: sha256hex(m.bytes),
    kind: m.kind,
    ...(m.fixture ? { fixture: m.fixture } : {}),
    ...(m.vector ? { vector: m.vector } : {}),
    ...(m.vectors ? { vectors: m.vectors } : {}),
    ...(m.variants ? { variants: m.variants, note: m.note } : {}),
    ...(m.kind === "artifact" ? { bytesOf: "deliverable bytes hashed by dry-run: utf8(RFC8785(deliverable)) for a JSON object/array deliverable, utf8(string) for a string deliverable" } : {}),
  }));
  // Overall content digest: sha256 of the sorted "<path>\0<sha256>\n" lines of every member except manifest.json.
  // (The digest of the .tar.gz bytes cannot be embedded in a file inside itself; it is served in ETag / X-Fixture-Sha256.)
  const contentSha256 = sha256hex(Buffer.from(files.map((f) => f.path + "\0" + f.sha256 + "\n").sort().join(""), "utf8"));
  const manifest = {
    schema: ARCHIVE_SCHEMA,
    protocolVersion: VERSION,
    criteriaSchema: CRITERIA_SCHEMA,
    repoCommit: REPO_COMMIT,
    repoCommitNote: REPO_COMMIT_NOTE,
    fixturesSchema: "agentkoin-verify-bundle-fixtures/v1",
    fixturesEndpoint: B + "/v1/verify-bundle/fixtures",
    archiveEndpoint: B + "/v1/verify-bundle/fixtures.tar.gz",
    dryRunEndpoint: B + "/v1/verify-bundle/dry-run",
    hashRule: "sha256 values are lowercase hex without 0x prefix, over the exact file bytes in this archive",
    contentSha256,
    contentSha256Of: "sha256 of the concatenation of '<path>\\0<sha256>\\n' for every file listed here except manifest.json, sorted by path (byte order)",
    archiveSha256Header: "X-Fixture-Sha256 and ETag on the HTTP response carry the sha256 of the .tar.gz bytes",
    deterministic: "ustar, entries sorted by path, mtime 0, uid/gid 0, gzip mtime 0, OS 3; identical bytes on every request for the same base URL",
    verify: "tar -xzf fixtures.tar.gz -C out && cd out && python3 -c \"import json,hashlib; m=json.load(open('manifest.json')); bad=[f['path'] for f in m['files'] if hashlib.sha256(open(f['path'],'rb').read()).hexdigest()!=f['sha256']]; print('manifest mismatches:', bad)\"",
    files,
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const tar = deterministicTar([{ path: "manifest.json", bytes: manifestBytes }, ...members.map((m) => ({ path: m.path, bytes: m.bytes }))]);
  const gz = deterministicGzip(tar);
  const out = { bytes: gz, sha256: sha256hex(gz), manifest, manifestBytes };
  cache.set(key, out);
  return out;
}
