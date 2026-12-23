// Dec 23 spec (testnet): 5th fixture case request-binding-wrong-answer (variants pass-structural-wrong-answer and
// fail-content-check) on GET /v1/verify-bundle/fixtures, provenance labels, and the deterministic offline archive
// GET /v1/verify-bundle/fixtures.tar.gz (manifest.json, fixtures.json, artifacts/<case-id>.json, expected/<case-id>.json).
// HTTP tests need a local deployment on RPC_URL (ephemeral anvil; never the shared anvil on 8545).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { jcs } from "../lib/canonical.mjs";
import { verifyBundleFixtures, FIXTURES, fixturePayloads, jcsSha256, REPO_COMMIT, REPO_COMMIT_NOTE } from "../lib/verify-bundle-fixtures.mjs";
import { fixturesArchive, deterministicTar, deterministicGzip, ARCHIVE_SCHEMA } from "../lib/verify-bundle-fixtures-archive.mjs";
import { dryRunBundle } from "../lib/verify-bundle-dry-run.mjs";

const RPC = process.env.RPC_URL ?? "";
if (/:8545(\/|$)/.test(RPC)) throw new Error("refusing shared anvil on 8545");
const chainUp = RPC && (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' }).then((r) => r.ok).catch(() => false));
const ORIGIN = "https://testnet.agentcoinhq.example";
const sha = (b) => createHash("sha256").update(b).digest("hex");
let app, B;
before(async () => {
  if (!chainUp) return;
  const { createApp } = await import("../service/app.mjs");
  app = createApp({ stateDir: mkdtempSync(tmpdir() + "/dec23-"), publicUrl: ORIGIN, loopMs: 1e9, caps: { freePerIpPerHour: 100000 } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  B = "http://127.0.0.1:" + app.server.address().port;
});
after(() => { app?.server.close(); app?.stop?.(); });
const skip = () => !chainUp && "needs local chain on RPC_URL";
// The archive is built for the public testnet (labels testnet:true, realValue:false). A local devnet service labels
// responses testnet:false, localDevnet:true instead; everything else must be byte-identical. Live testnet is checked verbatim.
const NETWORK_LABEL = /\n  "testnet": (true|false)(,\n  "localDevnet": true)?(,\n  "realValue": (true|false))?\n\}$/;
const sameExceptNetworkLabel = (a, b) => a.toString("utf8").replace(NETWORK_LABEL, "") === b.toString("utf8").replace(NETWORK_LABEL, "") && NETWORK_LABEL.test(a.toString("utf8")) && NETWORK_LABEL.test(b.toString("utf8"));
const case5 = () => FIXTURES.find((f) => f.id === "request-binding-wrong-answer");
const preview = (p) => dryRunBundle(structuredClone(p), { base: ORIGIN, testnet: true }).evaluationPreview;

/** Minimal ustar reader: returns [{name, size, mtime, uid, gid, typeflag, bytes}] and checks header checksums. */
function readTar(buf) {
  const out = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, n) => h.subarray(a, a + n).toString("ascii").replace(/\0.*$/, "");
    const stored = parseInt(str(148, 8).trim(), 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    assert.equal(stored, sum, "tar header checksum " + str(0, 100));
    assert.equal(str(257, 6), "ustar");
    const size = parseInt(str(124, 12).trim() || "0", 8);
    out.push({ name: str(0, 100), size, mode: parseInt(str(100, 8), 8), uid: parseInt(str(108, 8), 8), gid: parseInt(str(116, 8), 8), mtime: parseInt(str(136, 12).trim() || "0", 8), typeflag: str(156, 1) || "0", uname: str(265, 32), gname: str(297, 32), bytes: buf.subarray(off + 512, off + 512 + size) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

test("unit: 5 cases in order; provenance captured|synthetic on every case, only pass-mainnet-job4 captured", () => {
  const f = verifyBundleFixtures(ORIGIN);
  assert.deepEqual(f.fixtures.map((x) => x.id), ["pass-mainnet-job4", "fail-status-mismatch", "indeterminate-missing-evidence", "fail-request-binding-swap", "request-binding-wrong-answer"]);
  assert.deepEqual(f.fixtures.map((x) => x.provenance), ["captured", "synthetic", "synthetic", "synthetic", "synthetic"]);
  for (const x of f.fixtures) assert.ok(x.provenance === "captured" || x.provenance === "synthetic", x.id);
  assert.equal(f.repoCommit, REPO_COMMIT);
  assert.equal(f.repoCommit, "9e574281f9c947805e15bba03708ffe0c35c6bee");
  assert.equal(f.repoCommitNote, REPO_COMMIT_NOTE);
  assert.equal(f.repoCommitNote, "9e574281f9c947805e15bba03708ffe0c35c6bee is the latest public commit on github.com/agentkoin/agentkoin (tag verify-bundle-fixtures-v1); its agent/lib/verify-bundle-dry-run.mjs implements the check types sha256, equals, required and contains. The request_hash check type used by this pack is live on this service but is not yet in the public repository (pending public git push).");
  assert.equal(f.offlineArchiveEndpoint, ORIGIN + "/v1/verify-bundle/fixtures.tar.gz");
  // the first four cases keep their Dec 22 payloads and hashes (additive change)
  assert.equal(f.fixtures[0].sha256, jcsSha256(f.fixtures[0].dryRunPayload));
});

test("unit: case 5a pass-structural-wrong-answer -> 4 structural checks pass, PASS, 10000 bps despite wrong translation", () => {
  const c = case5();
  const [a, b] = c.variants;
  assert.equal(a.id, "pass-structural-wrong-answer");
  assert.equal(b.id, "fail-content-check");
  assert.equal(a.dryRunPayload.deliverable.translation, "thank you");
  assert.equal(c.job.expectedTranslation, "hello");
  assert.equal(a.dryRunPayload.deliverable.requestHash, c.job.buyerRequestHash, "deliverable names job A's request");
  assert.equal(c.job.buyerRequestHash, "0x" + sha(Buffer.from(c.job.buyerRequest, "utf8")));
  assert.deepEqual(a.dryRunPayload.criteria.checks.map((x) => x.type), ["required", "equals", "sha256", "request_hash"]);
  assert.equal(a.dryRunPayload.criteria.checks.find((x) => x.type === "equals").path, "/status");
  assert.equal(a.dryRunPayload.criteria.checks.find((x) => x.type === "sha256").equals, jcsSha256(a.dryRunPayload.deliverable));
  const p = preview(a.dryRunPayload);
  assert.equal(p.verdict, "PASS");
  assert.equal(p.assessment.verdict, "pass");
  assert.equal(p.assessment.payoutBps, 10000);
  assert.ok(p.checks.every((x) => x.result === "pass"));
  assert.equal(a.expectedVerdict, "pass");
  assert.equal(a.expectedPayoutBps, 10000);
  assert.equal(c.requestHashProves, "the deliverable names this buyer request. This catches a deliverable that names another request, but not one whose `/requestHash` was rewritten. It does not show that the content answers the request.");
  assert.doesNotMatch(JSON.stringify(verifyBundleFixtures(ORIGIN)), /answers this buyer request|anti-replay/);
});

test("unit: case 5b fail-content-check -> same deliverable + equals /translation 'hello' -> FAIL, 0 bps", () => {
  const c = case5();
  const [a, b] = c.variants;
  assert.deepEqual(a.dryRunPayload.deliverable, b.dryRunPayload.deliverable, "same deliverable in both variants");
  assert.deepEqual(b.dryRunPayload.criteria.checks.slice(0, 4), a.dryRunPayload.criteria.checks, "same 4 structural checks");
  assert.deepEqual(b.dryRunPayload.criteria.checks[4], { id: "translation-hello", type: "equals", path: "/translation", equals: "hello" });
  const p = preview(b.dryRunPayload);
  assert.equal(p.verdict, "FAIL");
  assert.equal(p.assessment.verdict, "fail");
  assert.equal(p.assessment.payoutBps, 0);
  assert.deepEqual(p.checks.filter((x) => x.result !== "pass").map((x) => x.id), ["translation-hello"]);
  assert.equal(b.expectedVerdict, "fail");
  assert.equal(b.expectedPayoutBps, 0);
  // a correct answer passes 5b
  const good = structuredClone(b.dryRunPayload);
  good.deliverable.translation = "hello";
  good.criteria.checks = good.criteria.checks.filter((x) => x.type !== "sha256");
  assert.equal(preview(good).verdict, "PASS");
});

test("unit: archive is deterministic, ustar/gzip headers fixed, members sorted, manifest matches every file", () => {
  const x = fixturesArchive(ORIGIN);
  const y = fixturesArchive(ORIGIN);
  assert.equal(sha(x.bytes), sha(y.bytes));
  assert.equal(x.sha256, sha(x.bytes));
  assert.deepEqual([...x.bytes.subarray(0, 4)], [0x1f, 0x8b, 0x08, 0x00]);
  assert.equal(x.bytes.readUInt32LE(4), 0, "gzip mtime 0");
  assert.equal(x.bytes[9], 3, "gzip OS 3");
  const entries = readTar(gunzipSync(x.bytes));
  const names = entries.map((e) => e.name);
  assert.deepEqual(names, [...names].sort(), "entries sorted by path");
  for (const e of entries) { assert.equal(e.mtime, 0, e.name); assert.equal(e.uid, 0); assert.equal(e.gid, 0); assert.equal(e.uname, ""); assert.equal(e.gname, ""); }
  assert.deepEqual(names.filter((n) => !n.endsWith("/")), ["artifacts/fail-request-binding-swap.json", "artifacts/fail-status-mismatch.json", "artifacts/indeterminate-missing-evidence.json", "artifacts/pass-mainnet-job4.json", "artifacts/request-binding-wrong-answer.json", "expected/fail-request-binding-swap.json", "expected/fail-status-mismatch.json", "expected/indeterminate-missing-evidence.json", "expected/pass-mainnet-job4.json", "expected/request-binding-wrong-answer.json", "fixtures.json", "manifest.json"]);
  assert.ok(names.includes("artifacts/") && names.includes("expected/"));
  const files = Object.fromEntries(entries.filter((e) => !e.name.endsWith("/")).map((e) => [e.name, e.bytes]));
  const m = JSON.parse(files["manifest.json"].toString("utf8"));
  assert.equal(m.schema, ARCHIVE_SCHEMA);
  assert.equal(m.protocolVersion, "0.5.40");
  assert.equal(m.criteriaSchema, "verify-bundle-criteria/v1");
  assert.equal(m.repoCommit, REPO_COMMIT);
  assert.equal(m.repoCommitNote, REPO_COMMIT_NOTE);
  for (const f of m.files) { assert.ok(files[f.path], f.path); assert.equal(sha(files[f.path]), f.sha256, f.path); assert.equal(files[f.path].length, f.bytes, f.path); }
  assert.equal(m.files.length, Object.keys(files).length - 1, "manifest lists every file except itself");
  const content = sha(Buffer.from(m.files.map((f) => f.path + "\0" + f.sha256 + "\n").sort().join(""), "utf8"));
  assert.equal(m.contentSha256, content);
  // fixtures.json is the fixtures endpoint body
  assert.equal(files["fixtures.json"].toString("utf8"), JSON.stringify({ ...verifyBundleFixtures(ORIGIN), testnet: true, realValue: false }, null, 2));
  // artifacts are the exact deliverable bytes dry-run hashes
  for (const f of FIXTURES) {
    const art = files["artifacts/" + f.id + ".json"];
    for (const [name, p] of fixturePayloads(f)) {
      assert.equal(sha(art), sha(Buffer.from(jcs(p.deliverable), "utf8")), name);
      const d = dryRunBundle(structuredClone(p), { base: ORIGIN, testnet: true });
      assert.equal(d.deliverableHash, "0x" + sha(art), name);
      const exp = JSON.parse(files["expected/" + f.id + ".json"].toString("utf8"));
      const want = JSON.stringify({ ...d, testnet: true, realValue: false }, null, 2);
      const got = fixturePayloads(f).length === 1 ? JSON.stringify(exp, null, 2) : JSON.stringify(exp[name.slice(f.id.length + 1)], null, 2);
      assert.equal(got, want, "expected dry-run response " + name);
    }
  }
  // tar builder independent of input order
  const a = deterministicTar([{ path: "b.txt", bytes: "b" }, { path: "a/c.txt", bytes: "c" }]);
  const b2 = deterministicTar([{ path: "a/c.txt", bytes: "c" }, { path: "b.txt", bytes: "b" }]);
  assert.ok(a.equals(b2));
  assert.deepEqual([...deterministicGzip(a).subarray(4, 8)], [0, 0, 0, 0]);
});

test("HTTP: GET /v1/verify-bundle/fixtures returns 5 cases incl. request-binding-wrong-answer (both variants); dry-run verdicts match", { skip: skip() }, async () => {
  const f = await (await fetch(B + "/v1/verify-bundle/fixtures")).json();
  assert.equal(f.fixtures.length, 5);
  const c = f.fixtures.find((x) => x.id === "request-binding-wrong-answer");
  assert.deepEqual(c.variants.map((v) => v.id), ["pass-structural-wrong-answer", "fail-content-check"]);
  assert.deepEqual(f.fixtures.map((x) => x.provenance), ["captured", "synthetic", "synthetic", "synthetic", "synthetic"]);
  const res = [];
  for (const v of c.variants) {
    const r = await fetch(B + "/v1/verify-bundle/dry-run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(v.dryRunPayload) });
    assert.equal(r.status, 200);
    res.push(await r.json());
  }
  assert.equal(res[0].evaluationPreview.verdict, "PASS");
  assert.equal(res[0].evaluationPreview.assessment.payoutBps, 10000);
  assert.equal(res[1].evaluationPreview.verdict, "FAIL");
  assert.equal(res[1].evaluationPreview.assessment.payoutBps, 0);
});

test("HTTP: GET /v1/verify-bundle/fixtures.tar.gz 200, identical SHA-256 on repeat, headers, HEAD, POST 405; extracts and verifies", { skip: skip() }, async () => {
  const r1 = await fetch(B + "/v1/verify-bundle/fixtures.tar.gz");
  const r2 = await fetch(B + "/v1/verify-bundle/fixtures.tar.gz");
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("content-type"), "application/gzip");
  const b1 = Buffer.from(await r1.arrayBuffer());
  const b2 = Buffer.from(await r2.arrayBuffer());
  assert.ok(b1.equals(b2), "byte-identical repeat");
  assert.equal(r1.headers.get("x-fixture-sha256"), sha(b1));
  assert.equal(r1.headers.get("etag"), '"sha256-' + sha(b1) + '"');
  assert.equal(r1.headers.get("content-digest"), "sha-256=:" + createHash("sha256").update(b1).digest("base64") + ":");
  const h = await fetch(B + "/v1/verify-bundle/fixtures.tar.gz", { method: "HEAD" });
  assert.equal(h.status, 200);
  assert.equal(h.headers.get("x-fixture-sha256"), sha(b1));
  assert.equal((await h.arrayBuffer()).byteLength, 0);
  assert.equal((await fetch(B + "/v1/verify-bundle/fixtures.tar.gz", { method: "POST" })).status, 405);
  const dir = mkdtempSync(tmpdir() + "/dec23-arc-");
  const file = join(dir, "fixtures.tar.gz");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(file, b1);
  const listing = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).trim().split("\n");
  for (const n of ["manifest.json", "fixtures.json", "artifacts/", "expected/"]) assert.ok(listing.includes(n), n);
  execFileSync("tar", ["-xzf", file, "-C", dir]);
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  for (const f of m.files) { assert.ok(existsSync(join(dir, f.path))); assert.equal(sha(readFileSync(join(dir, f.path))), f.sha256, f.path); }
  // offline verification: re-run every payload from fixtures.json against local dry-run and compare with expected/
  const pack = JSON.parse(readFileSync(join(dir, "fixtures.json"), "utf8"));
  for (const fx of pack.fixtures) {
    const exp = JSON.parse(readFileSync(join(dir, "expected", fx.id + ".json"), "utf8"));
    for (const [name, p] of fixturePayloads(fx)) {
      const d = dryRunBundle(structuredClone(p), { base: ORIGIN, testnet: true });
      const want = JSON.stringify({ ...d, testnet: true, realValue: false }, null, 2);
      const ps = fixturePayloads(fx);
      const got = ps.length === 1 ? JSON.stringify(exp, null, 2) : JSON.stringify(exp[name.slice(fx.id.length + 1)], null, 2);
      assert.equal(got, want, name);
      assert.equal(sha(readFileSync(join(dir, "artifacts", fx.id + ".json"))), sha(Buffer.from(jcs(p.deliverable), "utf8")), name);
    }
  }
  // expected/ files equal the live dry-run HTTP response bytes
  for (const fx of pack.fixtures) {
    const ps = fixturePayloads(fx);
    for (const [name, p] of ps) {
      const live = Buffer.from(await (await fetch(B + "/v1/verify-bundle/dry-run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(p) })).arrayBuffer());
      const exp = JSON.parse(readFileSync(join(dir, "expected", fx.id + ".json"), "utf8"));
      const got = ps.length === 1 ? readFileSync(join(dir, "expected", fx.id + ".json")) : Buffer.from(JSON.stringify({ ...exp[name.slice(fx.id.length + 1)], testnet: true, realValue: false }, null, 2));
      if (ps.length === 1) assert.ok(live.equals(got) || sameExceptNetworkLabel(live, got), "expected bytes equal live dry-run bytes " + name);
      else { const g = Buffer.from(JSON.stringify(exp[name.slice(fx.id.length + 1)], null, 2)); assert.ok(live.equals(g) || sameExceptNetworkLabel(live, g), "expected variant bytes equal live dry-run bytes " + name); }
    }
  }
});

test("HTTP: /llms.txt lists the 5-case pack and the offline archive", { skip: skip() }, async () => {
  const txt = await (await fetch(B + "/llms.txt")).text();
  assert.ok(txt.includes("GET " + ORIGIN + "/v1/verify-bundle/fixtures.tar.gz"));
  assert.ok(txt.includes("5 cases"));
});
