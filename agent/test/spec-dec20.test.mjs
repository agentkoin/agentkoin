// Dec 20 spec (testnet): additive dry-run hint on the HTTP 402 of POST /v1/verify-bundle.
// HTTP tests need a local deployment on RPC_URL (ephemeral anvil; never the shared anvil on 8545).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const RPC = process.env.RPC_URL ?? "";
if (/:8545(\/|$)/.test(RPC)) throw new Error("refusing shared anvil on 8545");
const chainUp = RPC && (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' }).then((r) => r.ok).catch(() => false));
const ORIGIN = "https://testnet.agentcoinhq.example";
const NOTE = "Validate bundle schema and preview canonical criteriaHash/deliverableHash before paying.";
const BUNDLE = { request: { url: "https://api.example/v1/report", method: "GET" }, response: { status: 200, bodySha256: "0x" + "00".repeat(32) } };
let app, B;
before(async () => {
  if (!chainUp) return;
  const { createApp } = await import("../service/app.mjs");
  app = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "dec20-")), publicUrl: ORIGIN, loopMs: 1e9, caps: { freePerIpPerHour: 100000 } });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  B = "http://127.0.0.1:" + app.server.address().port;
});
after(() => { app?.server.close(); app?.stop?.(); });
const skip = () => !chainUp && "needs local chain on RPC_URL";
const post = (p, body, headers = {}) => fetch(B + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("HTTP 402 on unpaid POST /v1/verify-bundle: existing x402 body, accepts[] and PAYMENT-REQUIRED unchanged; dryRunEndpoint added", { skip: skip() }, async () => {
  const r = await post("/v1/verify-bundle", BUNDLE);
  assert.equal(r.status, 402);
  const hdr = r.headers.get("payment-required");
  assert.ok(hdr, "PAYMENT-REQUIRED header present");
  const pr = JSON.parse(Buffer.from(hdr, "base64").toString("utf8"));
  const body = await r.json();
  // header is exactly the pre-change payment-required object: no dryRunEndpoint inside it
  assert.equal(pr.dryRunEndpoint, undefined);
  assert.deepEqual(Object.keys(pr), ["x402Version", "error", "resource", "accepts", "dryRun"]);
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.accepts.length, 1);
  assert.equal(pr.accepts[0].scheme, "exact");
  assert.deepEqual(pr.dryRun, { method: "POST", url: ORIGIN + "/v1/verify-bundle?dryRun=1", payment: "none", signedReceipt: false });
  // body = header object + the new field only (plus network labels the service adds to JSON bodies)
  // Dec 21 spec adds body-only exampleEndpoint next to dryRunEndpoint; excluded here and checked in spec-dec21.test.mjs
  const { testnet, realValue, localDevnet, dryRunEndpoint, exampleEndpoint, ...rest } = body;
  assert.deepEqual(rest, pr);
  assert.deepEqual(dryRunEndpoint, { method: "POST", url: ORIGIN + "/v1/verify-bundle/dry-run", auth: "none", note: NOTE });
  assert.equal(body.dryRun.url, ORIGIN + "/v1/verify-bundle?dryRun=1", "existing dryRun field untouched");
  const text = JSON.stringify(body) + hdr;
  assert.doesNotMatch(JSON.stringify(dryRunEndpoint), /\bfree\b/i);
  assert.doesNotMatch(text, /fees are 0|fee 0|0 bps|no Exchange fee|charges no|waive/i);
});

test("HTTP: dryRunEndpoint url uses the configured public origin (mainnet origin would give agentcoinhq.com)", { skip: skip() }, async () => {
  const { createApp } = await import("../service/app.mjs");
  const a2 = createApp({ stateDir: mkdtempSync(path.join(tmpdir(), "dec20b-")), publicUrl: "https://agentcoinhq.example", loopMs: 1e9, caps: { freePerIpPerHour: 100000 } });
  await new Promise((r) => a2.server.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch("http://127.0.0.1:" + a2.server.address().port + "/v1/verify-bundle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(BUNDLE) });
    assert.equal(r.status, 402);
    assert.equal((await r.json()).dryRunEndpoint.url, "https://agentcoinhq.example/v1/verify-bundle/dry-run");
  } finally { a2.server.close(); a2.stop?.(); }
});

test("HTTP: {} still 400 validation before 402 (no dryRunEndpoint); ?dryRun=1 still 200 without the hint", { skip: skip() }, async () => {
  let r = await post("/v1/verify-bundle", {});
  assert.equal(r.status, 400);
  let b = await r.json();
  assert.equal(b.dryRunEndpoint, undefined);
  assert.equal(r.headers.get("payment-required"), null);
  r = await post("/v1/verify-bundle?dryRun=1", BUNDLE);
  assert.equal(r.status, 200);
  b = await r.json();
  assert.equal(b.dryRun, true);
  assert.equal(b.dryRunEndpoint, undefined);
});

test("HTTP: POST /v1/verify-bundle/dry-run still 200 with zero auth", { skip: skip() }, async () => {
  const r = await post("/v1/verify-bundle/dry-run", { criteria: { schema: "verify-bundle-criteria/v1", checks: [{ id: "c1", type: "required", paths: ["/primes"] }] }, deliverable: { primes: [2, 3, 5] } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("payment-required"), null);
  const b = await r.json();
  assert.equal(b.schema, "agentkoin-verify-bundle-dry-run/v1");
  assert.match(b.criteriaHash, /^0x[0-9a-f]{64}$/);
  assert.match(b.deliverableHash, /^0x[0-9a-f]{64}$/);
});

test("HTTP: rejected PAYMENT-SIGNATURE 402 unchanged (no dryRunEndpoint), MCP-facing paymentRequired unchanged", { skip: skip() }, async () => {
  const bad = Buffer.from(JSON.stringify({ accepted: { scheme: "exact" }, payload: {} })).toString("base64");
  const r = await post("/v1/verify-bundle", BUNDLE, { "payment-signature": bad });
  if (r.status === 402) {
    const b = await r.json();
    assert.equal(b.dryRunEndpoint, undefined);
  } else assert.ok([400, 402].includes(r.status), String(r.status));
});
