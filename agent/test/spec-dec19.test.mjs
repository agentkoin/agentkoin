// Dec 19 spec: RFC 9530 Content-Digest parity (X-AgentKoin-Sha256, HEAD, bundle contentDigest), zero-auth POST /v1/verify-bundle/dry-run,
// testnet /v1/evaluators container descriptions say AgentKoin. HTTP tests need the local deployment on RPC_URL (default 127.0.0.1:8545 is never used here;
// set RPC_URL to an ephemeral anvil).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dryRunBundle, fieldBytes, DryRunInputError, DRY_RUN_MAX_BYTES } from "../lib/verify-bundle-dry-run.mjs";
import { jcs } from "../lib/canonical.mjs";

const AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha = (b) => createHash("sha256").update(b).digest();
const hexOf = (b) => "0x" + sha(b).toString("hex");
const cdOf = (b) => "sha-256=:" + sha(b).toString("base64") + ":";
const CD_RE = /^sha-256=:[A-Za-z0-9+/]{43}=:$/;
const opts = { base: "https://testnet.agentcoinhq.com", testnet: true };

test("dry-run lib: string fields hash their UTF-8 bytes; objects hash RFC 8785 bytes; digests are RFC 9530", () => {
  const r = dryRunBundle({ criteria: "abc", deliverable: { b: 2, a: 1 } }, opts);
  assert.equal(r.criteriaHash, hexOf(Buffer.from("abc")));
  assert.equal(r.criteriaContentDigest, cdOf(Buffer.from("abc")));
  assert.equal(r.deliverableHash, hexOf(Buffer.from(jcs({ b: 2, a: 1 }))));
  assert.equal(r.deliverableHash, hexOf(Buffer.from('{"a":1,"b":2}')));
  assert.match(r.deliverableContentDigest, CD_RE);
  assert.equal(Buffer.from(r.deliverableContentDigest.slice(9, -1), "base64").toString("hex"), r.deliverableHash.slice(2));
  assert.equal(r.criteriaBytesOf, "utf8(string)");
  assert.equal(r.deliverableBytesOf, "utf8(RFC8785(object))");
  assert.equal(r.persisted, false);
  assert.equal(r.payment, "none");
});

test("dry-run lib: nextStep carries notarize + Exchange escrow payloads and the standard fee line", () => {
  const r = dryRunBundle({ criteria: {}, deliverable: "x" }, opts);
  assert.equal(r.nextStep.notarize.method, "POST");
  assert.equal(r.nextStep.notarize.url, "https://testnet.agentcoinhq.com/v1/notarize");
  assert.equal(r.nextStep.notarize.body.sha256, r.deliverableHash);
  assert.equal(r.nextStep.exchangeEscrowOrder.url, "https://testnet.agentcoinhq.com/exchange/v1/orders");
  assert.equal(r.nextStep.exchangeEscrowOrder.body.mode, "escrow");
  assert.equal(r.nextStep.fees.url, "https://testnet.agentcoinhq.com/.well-known/agentkoin-exchange.json");
  assert.equal(r.nextStep.fees.buyerFee, "Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC");
  const t = JSON.stringify(r);
  assert.doesNotMatch(t, /AgentCoin/);
  assert.doesNotMatch(t, /\bfree\b|fees are 0|fee 0(?!\.\d)|0 bps|\b0%|charges no|no Exchange fee|waive/i);
});

test("dry-run lib: evaluationPreview PASS / FAIL for verify-bundle-criteria/v1; absent otherwise", () => {
  const crit = { schema: "verify-bundle-criteria/v1", checks: [{ id: "c1", type: "required", paths: ["/primes"] }, { id: "c2", type: "equals", path: "/primes", equals: [2, 3, 5, 7, 11] }] };
  const pass = dryRunBundle({ criteria: crit, deliverable: { primes: [2, 3, 5, 7, 11] } }, opts).evaluationPreview;
  assert.equal(pass.available, true); assert.equal(pass.verdict, "PASS");
  const fail = dryRunBundle({ criteria: crit, deliverable: { primes: [2, 3, 5, 7, 13] } }, opts).evaluationPreview;
  assert.equal(fail.verdict, "FAIL"); assert.deepEqual(fail.checks.map((c) => c.result), ["pass", "fail"]);
  const sFail = dryRunBundle({ criteria: JSON.stringify(crit), deliverable: JSON.stringify({ primes: [2, 3, 5, 7, 13] }) }, opts).evaluationPreview;
  assert.equal(sFail.verdict, "FAIL");
  const d = { primes: [1] };
  const sh = dryRunBundle({ criteria: { schema: "verify-bundle-criteria/v1", checks: [{ type: "sha256", equals: hexOf(Buffer.from(jcs(d))) }, { type: "contains", text: "primes" }] }, deliverable: d }, opts).evaluationPreview;
  assert.equal(sh.verdict, "PASS");
  const unk = dryRunBundle({ criteria: { schema: "verify-bundle-criteria/v1", checks: [{ type: "nope" }] }, deliverable: d }, opts).evaluationPreview;
  assert.equal(unk.verdict, "FAIL");
  assert.equal(dryRunBundle({ criteria: { schema: "other" }, deliverable: d }, opts).evaluationPreview.available, false);
});

test("dry-run lib: validation errors", () => {
  for (const bad of [null, [], "x", {}, { criteria: "a" }, { deliverable: "a" }, { criteria: 1, deliverable: "a" }, { criteria: "a", deliverable: null }, { criteria: true, deliverable: "a" }])
    assert.throws(() => dryRunBundle(bad, opts), DryRunInputError, JSON.stringify(bad));
  assert.equal(DRY_RUN_MAX_BYTES, 65536);
  assert.equal(fieldBytes([1, 2], "x").bytesOf, "utf8(RFC8785(object))");
});

test("evaluators.json: container descriptions say AgentKoin testnet host", () => {
  const t = readFileSync(path.join(AGENT, "static/evaluators.json"), "utf8");
  assert.equal((t.match(/on the AgentKoin testnet host/g) ?? []).length, 2);
  assert.doesNotMatch(t, /on the AgentCoin testnet host/);
});

// ---- HTTP ----
const RPC = process.env.RPC_URL ?? "";
const chainUp = RPC && (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' }).then((r) => r.ok).catch(() => false));
let app, B;
before(async () => {
  if (!chainUp) return;
  const { createApp } = await import("../service/app.mjs");
  app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "dec19-")), publicUrl: "http://127.0.0.1:0", loopMs: 1e9, caps: { freePerIpPerHour: 100000 } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  B = "http://127.0.0.1:" + app.server.address().port;
});
after(() => { app?.server.close(); app?.stop?.(); });
const skip = () => !chainUp && "needs local chain on RPC_URL";

async function jobsWithBytes() {
  const out = [];
  for (let i = 1; i <= 5; i++) {
    const r = await fetch(`${B}/v1/jobs/${i}/bundle`);
    if (r.status !== 200) continue;
    const b = await r.json();
    out.push({ i, b });
  }
  return out;
}

test("HTTP: /deliverable and /criteria 200 carry RFC 9530 Content-Digest + X-AgentKoin-Sha256 matching body and /bundle", { skip: skip() }, async () => {
  const jobs = await jobsWithBytes();
  let checked = 0;
  for (const { i, b } of jobs) {
    for (const k of ["deliverable", "criteria"]) {
      if (!b.artifacts[k].available) { assert.equal(b.contentDigest?.[k], undefined); continue; }
      const r = await fetch(`${B}/v1/jobs/${i}/${k}`);
      assert.equal(r.status, 200);
      const body = Buffer.from(await r.arrayBuffer());
      const cd = r.headers.get("content-digest");
      assert.match(cd, CD_RE);
      assert.equal(cd, cdOf(body));
      assert.equal("0x" + Buffer.from(cd.slice(9, -1), "base64").toString("hex"), hexOf(body));
      assert.equal(r.headers.get("x-agentkoin-sha256"), hexOf(body));
      assert.equal(hexOf(body), k === "deliverable" ? b.deliverableHash : b.criteriaHash);
      assert.equal(b.contentDigest[k], cd);
      assert.match(r.headers.get("access-control-expose-headers"), /x-agentkoin-sha256/);
      const h = await fetch(`${B}/v1/jobs/${i}/${k}`, { method: "HEAD" });
      assert.equal(h.status, 200);
      assert.equal(h.headers.get("content-digest"), cd);
      assert.equal(h.headers.get("x-agentkoin-sha256"), hexOf(body));
      assert.equal((await h.arrayBuffer()).byteLength, 0);
      checked++;
    }
  }
  assert.ok(checked >= 2, `checked ${checked} artifact responses`);
});

test("HTTP: artifact 404s carry no Content-Digest; unknown suffix still 404; HEAD on unrelated route unchanged", { skip: skip() }, async () => {
  const r = await fetch(`${B}/v1/jobs/999999/deliverable`);
  assert.equal(r.status, 404); assert.equal(r.headers.get("content-digest"), null);
  assert.equal((await fetch(`${B}/v1/jobs/abc/deliverable`)).status, 400);
  assert.equal((await fetch(`${B}/v1/jobs/1/deliverables`)).status, 404);
  assert.equal((await fetch(`${B}/v1/jobs/1`, { method: "HEAD" })).status, 405);
});

test("HTTP: POST /v1/verify-bundle/dry-run zero auth, deterministic, PASS/FAIL, validation, size limit", { skip: skip() }, async () => {
  const post = (body, raw = false) => fetch(`${B}/v1/verify-bundle/dry-run`, { method: "POST", headers: { "content-type": "application/json" }, body: raw ? body : JSON.stringify(body) });
  const crit = { schema: "verify-bundle-criteria/v1", checks: [{ id: "c2", type: "equals", path: "/primes", equals: [2, 3, 5, 7, 11] }] };
  let r = await post({ criteria: crit, deliverable: { primes: [2, 3, 5, 7, 11] } });
  assert.equal(r.status, 200); assert.equal(r.headers.get("payment-required"), null);
  const a = await r.json();
  assert.equal(a.evaluationPreview.verdict, "PASS");
  assert.equal(a.criteriaHash, hexOf(Buffer.from(jcs(crit))));
  r = await post({ criteria: crit, deliverable: { primes: [2, 3, 5, 7, 13] } });
  const f = await r.json(); assert.equal(r.status, 200); assert.equal(f.evaluationPreview.verdict, "FAIL");
  assert.equal(f.criteriaHash, a.criteriaHash); assert.notEqual(f.deliverableHash, a.deliverableHash);
  const again = await (await post({ criteria: crit, deliverable: { primes: [2, 3, 5, 7, 11] } })).json();
  assert.deepEqual(again, a);
  assert.equal((await post({ criteria: crit })).status, 400);
  assert.equal((await post("{not json", true)).status, 400);
  assert.equal((await post({ criteria: 5, deliverable: "a" })).status, 400);
  const big = await post({ criteria: "a", deliverable: "x".repeat(70 * 1024) });
  assert.equal(big.status, 413);
  const g = await fetch(`${B}/v1/verify-bundle/dry-run`);
  assert.equal(g.status, 405);
  // latency
  const t0 = performance.now(); await (await post({ criteria: crit, deliverable: { primes: [2] } })).json(); const ms = performance.now() - t0;
  console.log(`dry-run latency ${ms.toFixed(1)} ms`);
  assert.ok(ms < 50, `latency ${ms}`);
});

test("HTTP: /v1/evaluators container descriptions say AgentKoin", { skip: skip() }, async () => {
  const t = await (await fetch(`${B}/v1/evaluators`)).text();
  assert.doesNotMatch(t, /on the AgentCoin testnet host/);
});
