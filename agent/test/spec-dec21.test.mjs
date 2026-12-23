// Dec 21 spec (testnet): zero-auth GET /v1/verify-bundle/example (PASS verify-bundle-criteria/v1 sample + curl one-liner),
// linked from /llms.txt and the HTTP 402 body of unpaid POST /v1/verify-bundle.
// HTTP tests need a local deployment on RPC_URL (ephemeral anvil; never the shared anvil on 8545).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyBundleExample, SAMPLE_PAYLOAD } from "../lib/verify-bundle-example.mjs";
import { dryRunBundle } from "../lib/verify-bundle-dry-run.mjs";

const RPC = process.env.RPC_URL ?? "";
if (/:8545(\/|$)/.test(RPC)) throw new Error("refusing shared anvil on 8545");
const chainUp = RPC && (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' }).then((r) => r.ok).catch(() => false));
const ORIGIN = "https://testnet.agentcoinhq.example";
const BUNDLE = { request: { url: "https://api.example/v1/report", method: "GET" }, response: { status: 200, bodySha256: "0x" + "00".repeat(32) } };
const BAD_COPY = /fees are 0|fee 0|0 bps|\b0%|\bfree\b|no Exchange fee|charges no|waive/i;
const HERE = path.dirname(fileURLToPath(import.meta.url));
let app, B;
before(async () => {
  if (!chainUp) return;
  const { createApp } = await import("../service/app.mjs");
  app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "dec21-")), publicUrl: ORIGIN, loopMs: 1e9, caps: { freePerIpPerHour: 100000 } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  B = "http://127.0.0.1:" + app.server.address().port;
});
after(() => { app?.server.close(); app?.stop?.(); });
const skip = () => !chainUp && "needs local chain on RPC_URL";
const hasLiveVb = existsSync(path.join(HERE, "../lib/verify-bundle-service.mjs"));

test("unit: example body fields, schema names, supported check types, curl one-liner; samplePayload previews PASS", () => {
  const e = verifyBundleExample(ORIGIN + "/");
  assert.deepEqual(Object.keys(e), ["schema", "dryRunEndpoint", "paidEndpoint", "supportedCheckTypes", "samplePayload", "fixturesEndpoint", "curl"]);
  assert.equal(e.schema, "agentkoin-verify-bundle-example/v1");
  assert.equal(e.dryRunEndpoint, ORIGIN + "/v1/verify-bundle/dry-run");
  assert.equal(e.paidEndpoint, ORIGIN + "/v1/verify-bundle");
  assert.deepEqual(e.supportedCheckTypes, ["required", "equals", "contains", "sha256"]);
  assert.equal(e.samplePayload.criteria.schema, "verify-bundle-criteria/v1");
  assert.deepEqual([...new Set(e.samplePayload.criteria.checks.map((c) => c.type))].sort(), ["contains", "equals", "required", "sha256"]);
  assert.ok(!e.curl.includes("\n"), "curl is one line");
  assert.match(e.curl, /samplePayload/);
  assert.ok(e.curl.includes(ORIGIN + "/v1/verify-bundle/dry-run"));
  const d = dryRunBundle(e.samplePayload, { base: ORIGIN, testnet: true });
  assert.equal(d.evaluationPreview.available, true);
  assert.equal(d.evaluationPreview.verdict, "PASS");
  assert.ok(d.evaluationPreview.checks.every((c) => c.result === "pass"));
  assert.doesNotMatch(JSON.stringify(e), BAD_COPY);
  // returned payload is a copy: mutating it does not change the fixture
  e.samplePayload.criteria.checks.length = 0;
  assert.equal(SAMPLE_PAYLOAD.criteria.checks.length, 4);
});

test("HTTP: GET /v1/verify-bundle/example 200 JSON, zero-auth; POST .samplePayload to /v1/verify-bundle/dry-run -> 200 PASS; curl one-liner works", { skip: skip() }, async () => {
  const t0 = performance.now();
  const r = await fetch(B + "/v1/verify-bundle/example");
  const ms = performance.now() - t0;
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /application\/json/);
  const e = await r.json();
  assert.equal(e.schema, "agentkoin-verify-bundle-example/v1");
  assert.equal(e.dryRunEndpoint, ORIGIN + "/v1/verify-bundle/dry-run");
  assert.equal(e.paidEndpoint, ORIGIN + "/v1/verify-bundle");
  assert.ok(ms < 1000, "responds promptly (" + ms.toFixed(1) + " ms)");
  const d = await fetch(B + "/v1/verify-bundle/dry-run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e.samplePayload) });
  assert.equal(d.status, 200);
  const dj = await d.json();
  assert.equal(dj.evaluationPreview.verdict, "PASS");
  assert.equal(dj.persisted, false);
  const h = await fetch(B + "/v1/verify-bundle/example", { method: "HEAD" });
  assert.equal(h.status, 200);
  const p = await fetch(B + "/v1/verify-bundle/example", { method: "POST" });
  assert.equal(p.status, 405);
  // run the returned curl one-liner against the local server (public origin URLs rewritten to the local listener)
  const cmd = e.curl.split(ORIGIN).join(B);
  // async: the in-process test server must keep serving while the pipeline runs
  const out = await new Promise((ok, bad) => execFile("bash", ["-c", cmd], { encoding: "utf8", timeout: 20000 }, (e, so) => (e ? bad(e) : ok(so))));
  assert.equal(JSON.parse(out).evaluationPreview.verdict, "PASS", "curl one-liner -> dry-run PASS");
});

test("HTTP: /llms.txt links GET /v1/verify-bundle/example", { skip: skip() }, async () => {
  const r = await fetch(B + "/llms.txt");
  assert.equal(r.status, 200);
  const txt = await r.text();
  assert.ok(txt.includes("GET " + ORIGIN + "/v1/verify-bundle/example"), "llms.txt links the example");
  const line = txt.split("\n").find((l) => l.includes("/v1/verify-bundle/example"));
  assert.doesNotMatch(line, BAD_COPY);
});

test("HTTP 402 on unpaid POST /v1/verify-bundle links the example; existing fields, dryRunEndpoint and PAYMENT-REQUIRED unchanged", { skip: skip() || (!hasLiveVb && "verify-bundle service exists only in the live build context") }, async () => {
  const r = await fetch(B + "/v1/verify-bundle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(BUNDLE) });
  assert.equal(r.status, 402);
  const hdr = r.headers.get("payment-required");
  const pr = JSON.parse(Buffer.from(hdr, "base64").toString("utf8"));
  assert.deepEqual(Object.keys(pr), ["x402Version", "error", "resource", "accepts", "dryRun"]);
  assert.equal(pr.exampleEndpoint, undefined, "PAYMENT-REQUIRED header unchanged");
  const body = await r.json();
  const { testnet, realValue, localDevnet, dryRunEndpoint, exampleEndpoint, ...rest } = body;
  assert.deepEqual(rest, pr);
  assert.deepEqual(dryRunEndpoint, { method: "POST", url: ORIGIN + "/v1/verify-bundle/dry-run", auth: "none", note: "Validate bundle schema and preview canonical criteriaHash/deliverableHash before paying." });
  assert.equal(exampleEndpoint.method, "GET");
  assert.equal(exampleEndpoint.url, ORIGIN + "/v1/verify-bundle/example");
  assert.equal(exampleEndpoint.auth, "none");
  assert.doesNotMatch(JSON.stringify(exampleEndpoint), BAD_COPY);
});
