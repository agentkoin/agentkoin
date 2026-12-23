// Dec 22 spec (testnet): zero-auth GET /v1/verify-bundle/fixtures (agentkoin-verify-bundle-fixtures/v1, 4 deterministic vectors),
// Dec 23 update: 5 cases; expectations below updated for the additive 5th case.
// each vector runnable on POST /v1/verify-bundle/dry-run; linked from GET /v1/verify-bundle/example and /llms.txt.
// HTTP tests need a local deployment on RPC_URL (ephemeral anvil; never the shared anvil on 8545).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { keccak256, toBytes } from "viem";
import { jcs, keccakJcs } from "../lib/canonical.mjs";
import { verifyBundleFixtures, FIXTURES, fixturePayloads, jcsSha256, REPO_COMMIT } from "../lib/verify-bundle-fixtures.mjs";
import { dryRunBundle } from "../lib/verify-bundle-dry-run.mjs";

const RPC = process.env.RPC_URL ?? "";
if (/:8545(\/|$)/.test(RPC)) throw new Error("refusing shared anvil on 8545");
const chainUp = RPC && (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' }).then((r) => r.ok).catch(() => false));
const ORIGIN = "https://testnet.agentcoinhq.example";
const BAD_COPY = /fees are 0|fee 0|0 bps|\b0%|\bfree\b|no Exchange fee|charges no|waive/i;
let app, B;
before(async () => {
  if (!chainUp) return;
  const { createApp } = await import("../service/app.mjs");
  app = createApp({ stateDir: mkdtempSync(tmpdir() + "/dec22-"), publicUrl: ORIGIN, loopMs: 1e9, caps: { freePerIpPerHour: 100000 } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  B = "http://127.0.0.1:" + app.server.address().port;
});
after(() => { app?.server.close(); app?.stop?.(); });
const skip = () => !chainUp && "needs local chain on RPC_URL";
const byId = (id) => FIXTURES.find((f) => f.id === id);
const payloads = (f) => fixturePayloads(f); // Dec 23: also covers the variants[] of case 5
const preview = (p) => dryRunBundle(structuredClone(p), { base: ORIGIN, testnet: true }).evaluationPreview;
const run = (cmd) => new Promise((ok, bad) => execFile("bash", ["-c", cmd], { encoding: "utf8", timeout: 30000 }, (e, so) => (e ? bad(e) : ok(so))));

test("unit: pack metadata, schema names, 4 vectors in order, sources, pinned repoCommit", () => {
  const f = verifyBundleFixtures(ORIGIN + "/");
  assert.equal(f.schema, "agentkoin-verify-bundle-fixtures/v1");
  assert.equal(f.protocolVersion, "0.5.40");
  assert.equal(f.criteriaSchema, "verify-bundle-criteria/v1");
  assert.equal(f.contract, "JobEscrow");
  assert.match(f.contractAddress, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(f.chainId, 84532);
  assert.equal(f.repoCommit, REPO_COMMIT);
  assert.match(f.repoCommit, /^[0-9a-f]{40}$/);
  assert.equal(f.dryRunEndpoint, ORIGIN + "/v1/verify-bundle/dry-run");
  assert.equal(f.auth, "none");
  assert.deepEqual(f.fixtures.map((x) => x.id), ["pass-mainnet-job4", "fail-status-mismatch", "indeterminate-missing-evidence", "fail-request-binding-swap", "request-binding-wrong-answer"]); // Dec 23: 5th case
  assert.deepEqual(f.fixtures.map((x) => x.source), ["captured-mainnet", "synthetic", "synthetic", "synthetic", "synthetic"]);
  assert.ok(!f.curl.includes("\n"), "curl is one line");
  assert.ok(f.curl.includes(ORIGIN + "/v1/verify-bundle/fixtures") && f.curl.includes(ORIGIN + "/v1/verify-bundle/dry-run"));
  assert.doesNotMatch(JSON.stringify(f), /AgentCoin/);
  assert.doesNotMatch(JSON.stringify(f), BAD_COPY);
  // deterministic and a copy
  assert.equal(JSON.stringify(verifyBundleFixtures(ORIGIN)), JSON.stringify(verifyBundleFixtures(ORIGIN)));
  f.fixtures.length = 0;
  assert.equal(FIXTURES.length, 5);
});

test("unit: each fixture sha256 equals sha256(RFC 8785 JCS) of its dry-run payload(s)", () => {
  const h = (v) => "0x" + createHash("sha256").update(Buffer.from(jcs(v), "utf8")).digest("hex");
  for (const f of FIXTURES) {
    if (f.dryRunPayload) { assert.equal(f.sha256, h(f.dryRunPayload), f.id); assert.equal(f.sha256Of, "dryRunPayload"); }
    else {
      const ps = fixturePayloads(f);
      for (const [, p, holder] of ps) assert.equal(holder.sha256, h(p));
      assert.equal(f.sha256, h(Object.fromEntries(ps.map(([n, p]) => [n.slice(f.id.length + 1), p]))));
    }
    assert.equal(f.sha256, jcsSha256(f.dryRunPayload ?? Object.fromEntries(fixturePayloads(f).map(([n, p]) => [n.slice(f.id.length + 1), p]))));
  }
  assert.equal(new Set(FIXTURES.map((f) => f.sha256)).size, 5);
});

test("unit: pass-mainnet-job4 carries the captured mainnet job 4 receipt and spec; dry-run -> pass, 10000 bps", () => {
  const f = byId("pass-mainnet-job4");
  const c = f.captured;
  assert.equal(c.chainId, 8453);
  assert.equal(c.jobId, "4");
  assert.equal(keccakJcs(f.dryRunPayload.deliverable), c.deliverableHash, "keccak256(RFC8785(receipt)) = job 4 deliverableHash");
  assert.equal(keccak256(toBytes(c.criteriaText)), c.specHash, "keccak256(spec text) = job 4 specHash");
  assert.equal(c.deliverableSha256, jcsSha256(f.dryRunPayload.deliverable));
  assert.equal(f.expectedVerdict, "pass");
  assert.equal(f.expectedPayoutBps, 10000);
  const p = preview(f.dryRunPayload);
  assert.equal(p.verdict, "PASS");
  assert.equal(p.assessment.verdict, "pass");
  assert.equal(p.assessment.payoutBps, 10000);
  assert.ok(p.checks.every((x) => x.result === "pass"));
});

test("unit: fail-status-mismatch -> fail on /status, 0 bps; consistent with the synthetic FAIL fixture", () => {
  const f = byId("fail-status-mismatch");
  assert.equal(f.dryRunPayload.deliverable.status, "error");
  assert.equal(f.relatedFixture.path, "fixtures/verify-bundle/synthetic-fail");
  assert.deepEqual(f.dryRunPayload.deliverable.primes, [2, 3, 5, 7, 13]);
  const p = preview(f.dryRunPayload);
  assert.equal(p.verdict, "FAIL");
  assert.equal(p.assessment.verdict, "fail");
  assert.equal(p.assessment.payoutBps, 0);
  assert.equal(p.checks.find((x) => x.id === "status-ok").result, "fail");
  assert.equal(f.expectedVerdict, "fail");
  assert.equal(f.expectedPayoutBps, 0);
});

test("unit: indeterminate-missing-evidence -> unverifiable / INDETERMINATE / MISSING_EVIDENCE; settlement policy reported separately", () => {
  const f = byId("indeterminate-missing-evidence");
  const p = preview(f.dryRunPayload);
  assert.equal(p.verdict, "UNVERIFIABLE");
  assert.deepEqual(p.assessment, { verdict: "unverifiable", assessmentStatus: "INDETERMINATE", reasonCode: "MISSING_EVIDENCE", payoutBps: 0 });
  assert.equal(p.enforcement.settlementPolicy, "refund-client-on-indeterminate");
  assert.equal(p.enforcement.applied, false);
  assert.equal(p.checks.find((x) => x.id === "source-report-present").result, "unverifiable");
  assert.equal(f.expectedVerdict, "unverifiable");
  assert.equal(f.expectedAssessmentStatus, "INDETERMINATE");
  assert.equal(f.expectedReasonCode, "MISSING_EVIDENCE");
  assert.equal(f.settlementPolicy, "refund-client-on-indeterminate");
  // with the artifact present the same criteria are determinate PASS
  const full = structuredClone(f.dryRunPayload);
  full.deliverable.artifacts["source-report"] = { sha256: "0x" + "11".repeat(32) };
  const q = preview(full);
  assert.equal(q.verdict, "PASS");
  assert.equal(q.assessment.assessmentStatus, "DETERMINATE");
});

test("unit: fail-request-binding-swap -> without binding passes artifact checks; with binding fails request_hash", () => {
  const f = byId("fail-request-binding-swap");
  const { A, B: JB, sharedSpec, sharedSpecHash } = f.jobs;
  assert.equal(jcsSha256(sharedSpec), sharedSpecHash);
  assert.notEqual(A.buyerRequestHash, JB.buyerRequestHash);
  assert.equal(A.submittedDeliverable.requestHash, JB.buyerRequestHash, "A's deliverable answers B's request");
  assert.equal(JB.submittedDeliverable.requestHash, A.buyerRequestHash, "B's deliverable answers A's request");
  assert.equal(A.submittedDeliverable.translation, JB.expectedTranslation);
  assert.equal(JB.submittedDeliverable.translation, A.expectedTranslation);
  assert.equal(jcsSha256(A.submittedDeliverable), A.deliverableHash);
  assert.deepEqual(f.withoutRequestBinding.dryRunPayload.deliverable, f.withRequestBinding.dryRunPayload.deliverable, "same delivered bytes on both sides");
  const w = preview(f.withoutRequestBinding.dryRunPayload);
  assert.equal(w.verdict, "PASS");
  assert.equal(w.assessment.payoutBps, 10000);
  assert.ok(w.checks.every((x) => x.result === "pass"));
  const b = preview(f.withRequestBinding.dryRunPayload);
  assert.equal(b.verdict, "FAIL");
  assert.equal(b.assessment.verdict, "fail");
  assert.equal(b.assessment.payoutBps, 0);
  assert.deepEqual(b.checks.filter((x) => x.result !== "pass").map((x) => [x.id, x.type]), [["request-binding", "request_hash"]]);
  // the correctly bound deliverable for A passes with binding
  const good = structuredClone(f.withRequestBinding.dryRunPayload);
  good.deliverable = { ...good.deliverable, translation: "hello", requestHash: A.buyerRequestHash };
  good.criteria.checks = good.criteria.checks.filter((c) => c.type !== "sha256");
  assert.equal(preview(good).verdict, "PASS");
});

test("unit: dry-run stays backward compatible: existing criteria previews keep PASS/FAIL and unknown types fail", () => {
  const d = dryRunBundle({ criteria: { schema: "verify-bundle-criteria/v1", checks: [{ type: "nope" }] }, deliverable: {} }, { base: ORIGIN, testnet: true });
  assert.equal(d.evaluationPreview.verdict, "FAIL");
  const n = dryRunBundle({ criteria: { schema: "other" }, deliverable: {} }, { base: ORIGIN, testnet: true });
  assert.equal(n.evaluationPreview.available, false);
  assert.equal(n.evaluationPreview.assessment, undefined);
});

test("HTTP: GET /v1/verify-bundle/fixtures 200 JSON, zero-auth, HEAD 200, POST 405; deterministic bytes", { skip: skip() }, async () => {
  const t0 = performance.now();
  const r = await fetch(B + "/v1/verify-bundle/fixtures");
  const ms = performance.now() - t0;
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /application\/json/);
  const txt = await r.text();
  const f = JSON.parse(txt);
  assert.equal(f.schema, "agentkoin-verify-bundle-fixtures/v1");
  assert.equal(f.fixtures.length, 5);
  assert.equal(typeof f.testnet, "boolean");
  assert.equal(f.chainId, 31337, "chainId of the serving deployment");
  assert.ok(ms < 1000, "responds promptly (" + ms.toFixed(1) + " ms)");
  const r2 = await fetch(B + "/v1/verify-bundle/fixtures");
  assert.equal(await r2.text(), txt, "byte-identical repeat response");
  assert.equal((await fetch(B + "/v1/verify-bundle/fixtures", { method: "HEAD" })).status, 200);
  assert.equal((await fetch(B + "/v1/verify-bundle/fixtures", { method: "POST" })).status, 405);
  // served sha256 values match the served payloads
  for (const x of f.fixtures) for (const [, p, holder] of payloads(x)) assert.equal(holder.sha256 ?? x.sha256, jcsSha256(p));
});

test("HTTP: every vector dryRunPayload on POST /v1/verify-bundle/dry-run returns the documented verdict, status, payoutBps and reason", { skip: skip() }, async () => {
  const f = await (await fetch(B + "/v1/verify-bundle/fixtures")).json();
  const got = {};
  for (const x of f.fixtures) for (const [name, p] of payloads(x)) {
    const r = await fetch(B + "/v1/verify-bundle/dry-run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(p) });
    assert.equal(r.status, 200, name);
    const d = await r.json();
    assert.equal(d.persisted, false);
    got[name] = d.evaluationPreview;
  }
  assert.deepEqual(Object.keys(got), ["pass-mainnet-job4", "fail-status-mismatch", "indeterminate-missing-evidence", "fail-request-binding-swap.withoutRequestBinding", "fail-request-binding-swap.withRequestBinding", "request-binding-wrong-answer.pass-structural-wrong-answer", "request-binding-wrong-answer.fail-content-check"]);
  assert.equal(got["pass-mainnet-job4"].assessment.verdict, "pass");
  assert.equal(got["pass-mainnet-job4"].assessment.payoutBps, 10000);
  assert.equal(got["fail-status-mismatch"].assessment.verdict, "fail");
  assert.equal(got["fail-status-mismatch"].assessment.payoutBps, 0);
  const ind = got["indeterminate-missing-evidence"];
  assert.equal(ind.verdict, "UNVERIFIABLE");
  assert.equal(ind.assessment.verdict, "unverifiable");
  assert.equal(ind.assessment.assessmentStatus, "INDETERMINATE");
  assert.equal(ind.assessment.reasonCode, "MISSING_EVIDENCE");
  assert.equal(ind.enforcement.settlementPolicy, "refund-client-on-indeterminate");
  assert.equal(got["fail-request-binding-swap.withoutRequestBinding"].assessment.verdict, "pass");
  assert.equal(got["fail-request-binding-swap.withRequestBinding"].assessment.verdict, "fail");
  assert.equal(got["fail-request-binding-swap.withRequestBinding"].checks.find((c) => c.id === "request-binding").result, "fail");
});

test("HTTP: the returned curl one-liner runs all vectors (7 dry-run calls incl. Dec 23 case 5) against dry-run", { skip: skip() }, async () => {
  const f = await (await fetch(B + "/v1/verify-bundle/fixtures")).json();
  const out = await run(f.curl.split(ORIGIN).join(B));
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.http), [200, 200, 200, 200, 200, 200, 200]);
  assert.deepEqual(lines.map((l) => l.verdict), ["PASS", "FAIL", "UNVERIFIABLE", "PASS", "FAIL", "PASS", "FAIL"]);
});

test("HTTP: GET /v1/verify-bundle/example and /llms.txt link /v1/verify-bundle/fixtures; example still previews PASS", { skip: skip() }, async () => {
  const e = await (await fetch(B + "/v1/verify-bundle/example")).json();
  assert.equal(e.fixturesEndpoint, ORIGIN + "/v1/verify-bundle/fixtures");
  assert.equal(e.schema, "agentkoin-verify-bundle-example/v1");
  const d = await (await fetch(B + "/v1/verify-bundle/dry-run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e.samplePayload) })).json();
  assert.equal(d.evaluationPreview.verdict, "PASS");
  const txt = await (await fetch(B + "/llms.txt")).text();
  assert.ok(txt.includes("GET " + ORIGIN + "/v1/verify-bundle/fixtures"), "llms.txt links fixtures");
  assert.ok(txt.includes("GET " + ORIGIN + "/v1/verify-bundle/example"), "llms.txt still links example");
  assert.doesNotMatch(txt.split("\n").find((l) => l.includes("/v1/verify-bundle/fixtures")), BAD_COPY);
});
