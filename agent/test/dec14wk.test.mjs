// Dec 14: /.well-known/x402.json, /.well-known/x402, /.well-known/mcp.json, llms.txt links, x402 Bazaar catalog status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createBazaarCatalog } from "../x402/bazaar-catalog.mjs";
import { payaiEnabled } from "../x402/payai.mjs";
import { x402Doc } from "../service/wellknown.mjs";
import { netCopy } from "../lib/network.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const CHILD = [
  'const { createApp } = await import("./service/app.mjs");',
  'const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");',
  'const REF = (await import("viem/accounts")).privateKeyToAccount(process.env.AGENTCOIN_EVALUATOR_KEY).address;',
  'const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agk-dec14-"));',
  'const app = createApp({ stateDir, publicUrl: process.env.PUBLIC_URL, caps: { freePerIpPerHour: 100000 },',
  '  activeEvaluators: async () => [{ address: REF, active: true, stake: "10000000", availableExposure: "50000000", default: true, operator: "STOS Technologies LLC" }],',
  '  exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },',
  '  exchangeProbe: async () => ({ status: 200, latencyMs: 1 }), exchangeErc8004: async () => null });',
  'await new Promise((r) => app.server.listen(0, "127.0.0.1", r));',
  'const b = "http://127.0.0.1:" + app.server.address().port; const out = {};',
  'for (const p of ["/.well-known/x402", "/.well-known/x402.json", "/.well-known/mcp.json", "/llms.txt", "/v1/stats", "/.well-known/sealkeeper-claim.txt"]) {',
  '  const r = await fetch(b + p); const h = {}; r.headers.forEach((v, k) => { h[k] = v; }); out[p] = { s: r.status, h, t: await r.text() };',
  '}',
  'for (const d of ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"]) { const r = await fetch(b + "/reports/" + d); out["rep" + d] = { s: r.status, t: await r.text() }; }',
  'for (const p of ["/reports", "/exchange/llms.txt"]) { const r = await fetch(b + p); out[p] = { s: r.status, t: await r.text() }; }',
  'for (const p of ["/", "/terms", "/how-it-works", "/exchange", "/exchange/earn", "/earn"]) { const r = await fetch(b + p, { headers: { accept: "text/html" } }); out["html" + p] = { s: r.status, t: await r.text() }; }',
  '{ const l = await (await fetch(b + "/exchange/v1/listings")).json(); const id = l.results?.[0]?.listing_id; const r = await fetch(b + "/exchange?listing=" + id, { headers: { accept: "text/html" } }); out.htmlListing = { s: r.status, id, t: await r.text() }; }',
  '{ const r = await fetch(b + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) }); out.init = { s: r.status, t: await r.text() }; }',
  '{ const r = await fetch(b + "/v1/notarize", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); out.n402 = { s: r.status, t: await r.text(), pr: Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8") }; }',
  '{ const r = await fetch(b + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }); out.tools = { s: r.status, t: await r.text() }; }',
  'const hd = await fetch(b + "/.well-known/x402.json", { method: "HEAD" }); out.head = { s: hd.status, len: hd.headers.get("content-length") };',
  'app.server.close(); fs.writeFileSync(process.env.OUT, JSON.stringify(out)); process.exit(0);',
].join("\n");

function run(env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const outFile = path.join(mkdtempSync(path.join(os.tmpdir(), "agk-d14-")), "out.json");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env: { ...clean, ...env, OUT: outFile }, encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  try { return JSON.parse(readFileSync(outFile, "utf8")); } catch { throw new Error("child failed: " + (r.stderr || r.stdout).slice(-2500)); }
}

test("Dec 14: x402Doc (mainnet, built from a live-shaped 402) is x402scan fan-out + factual details, Base USDC 0.012, no testnet values", () => {
  const links = { notarize: "https://agentcoinhq.com/v1/notarize", notarizeExample: "https://agentcoinhq.com/v1/notarize/example", notarizeSchema: "https://agentcoinhq.com/v1/notarize/schema.json", openapi: "https://agentcoinhq.com/openapi.json", llms: "https://agentcoinhq.com/llms.txt", agentCard: "https://agentcoinhq.com/.well-known/agent-card.json", mcp: "https://agentcoinhq.com/mcp", trustManifest: "https://agentcoinhq.com/.well-known/agentcoin-trust.json" };
  const accept = { scheme: "exact", network: "eip155:8453", amount: "12000", asset: USDC_BASE, payTo: "0x601CB42eE12628730758E60B8D8c69DAc1463ede", maxTimeoutSeconds: 300 };
  const pr = { resource: { description: "Timestamp notary on Base (USDC, real value). No token, USDC only. Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC." }, accepts: [accept, { ...accept, scheme: "agentcoin-escrow" }] };
  const d = x402Doc({ pr, links });
  assert.equal(d.version, 1);
  assert.equal(d.resources.length, 1);
  assert.equal(d.resources[0].url, "https://agentcoinhq.com/v1/notarize");
  assert.equal(d.resources[0].method, "POST");
  const rex = d.resources[0].accepts.find((a) => a.scheme === "exact");
  assert.equal(rex.network, "eip155:8453");
  assert.equal(rex.asset.toLowerCase(), "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
  assert.equal(rex.amount, "12000");
  assert.deepEqual(d.resources[0].accepts.map((a) => a.payTo), pr.accepts.map((a) => a.payTo)); // payTo unchanged
  assert.equal(d.network, "eip155:8453"); assert.equal(d.provider.token, "none");
  const x = d.details[0];
  assert.equal(x.method, "POST");
  assert.deepEqual(x.price, { amount: "12000", asset: USDC_BASE, symbol: "USDC", decimals: 6, display: "0.012 USDC" });
  for (const ac of x.accepts) { assert.equal(ac.network, "eip155:8453"); assert.equal(ac.asset, USDC_BASE); assert.equal(ac.amount, "12000"); }
  for (const k of Object.values(x.links)) assert.ok(String(k).startsWith("https://agentcoinhq.com/"), k);
  assert.doesNotMatch(JSON.stringify(d), /testnet|sepolia|84532|test usdc/i);
});

test("Dec 14 source: mainnet 402 description carries the no-token line and the escrow fee line", () => {
  const src = readFileSync(path.join(AGENT, "service", "app.mjs"), "utf8");
  assert.ok(src.includes("No token, USDC only. Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC. Example response (no payment): GET "));
  assert.ok(!src.includes("Escrow contract fees are 0") && !src.includes("Free example response"));
});

test("Dec 14 mainnet: /.well-known/mcp.json is factual (name, version, remotes, no auth, mainnet URLs) and llms.txt links both manifests", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-d14m-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  const mainEnv = { ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir, RPC_URL: "http://127.0.0.1:9" };
  const o = run({ ...mainEnv, PUBLIC_URL: "https://agentcoinhq.com" });
  const m = o["/.well-known/mcp.json"];
  assert.equal(m.s, 200); assert.equal(m.h["access-control-allow-origin"], "*");
  const d = JSON.parse(m.t);
  assert.equal(d.name, "io.github.stos-technologies/agentkoin");
  assert.equal(d.version, JSON.parse(JSON.stringify(readFileSync(path.join(AGENT, "lib", "version.mjs"), "utf8").match(/VERSION = "([^"]+)"/)[1])));
  assert.equal(d.network.chainId, 8453); assert.equal(d.network.realValue, true);
  assert.deepEqual(d.remotes.map((r) => [r.type, r.url, r.authentication.required]), [["streamable-http", "https://agentcoinhq.com/mcp", false], ["streamable-http", "https://agentcoinhq.com/mcp/readonly", false]]);
  assert.equal(d.serverCard, "https://agentcoinhq.com/.well-known/mcp/server-card.json");
  assert.doesNotMatch(m.t, /testnet|sepolia|84532|test usdc/i);
  const llms = o["/llms.txt"].t;
  assert.match(llms, /https:\/\/agentcoinhq\.com\/\.well-known\/x402\.json/);
  assert.match(llms, /https:\/\/agentcoinhq\.com\/\.well-known\/mcp\.json/);
  const st = JSON.parse(o["/v1/stats"].t).bazaarCatalog;
  assert.ok(st && "listed" in st && "lastVerifyForwarded" in st && "lastExtensionResponse" in st);
});

test("Dec 14 testnet: x402.json = x402 = the hash-pinned static file; mcp.json says Base Sepolia, testnet host URLs", () => {
  const o = run({ ...ANVIL, AGENTCOIN_NETWORK: "base-sepolia", PUBLIC_URL: "https://testnet.agentcoinhq.com", RPC_URL: "http://127.0.0.1:9" });
  const live = readFileSync(path.join(AGENT, "static", "well-known-x402.json"));
  assert.equal(createHash("sha256").update(live).digest("hex"), "e592bf9530f539ea1f8909fbe60d246bf6c3394ebe00aee2ab54ae86c89aa3bb");
  assert.equal(o["/.well-known/x402.json"].t, live.toString("utf8"));
  assert.equal(o["/.well-known/x402"].t, live.toString("utf8"));
  const d = JSON.parse(o["/.well-known/mcp.json"].t);
  assert.equal(d.network.chainId, 84532); assert.equal(d.network.realValue, false);
  assert.ok(d.remotes.every((r) => r.url.startsWith("https://testnet.agentcoinhq.com/")));
  assert.notEqual(d.name, "io.github.stos-technologies/agentkoin");
});

test("Dec 14: bazaar catalog status: listed from CDP merchant lookup, verify forwarding recorded, refresh at most once per ttl", async () => {
  let calls = [];
  let t = 1_000_000;
  const body = (listed) => ({ resources: listed ? [{ resource: "https://agentcoinhq.com/v1/notarize", accepts: [{ network: "eip155:8453", amount: "12000" }] }] : [] });
  let listed = false;
  const fetchImpl = async (url) => { calls.push(String(url)); return { status: 200, json: async () => (String(url).includes("payai") ? { items: [] } : body(listed)) }; };
  const c = createBazaarCatalog({ stateDir: mkdtempSync(path.join(os.tmpdir(), "bz-")), resourceUrl: "https://agentcoinhq.com/v1/notarize", network: { id: "eip155:8453", amount: "12000" }, getAccept: async () => ({ payTo: "0x601CB42eE12628730758E60B8D8c69DAc1463ede" }), fetchImpl, nowMs: () => t, ttlMs: 1000 });
  assert.equal(c.snapshot().listed, null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(c.snapshot().listed, false);
  assert.ok(calls.some((u) => u.includes("/discovery/merchant?payTo=0x601CB42eE12628730758E60B8D8c69DAc1463ede")));
  const n = calls.length; c.snapshot(); assert.equal(calls.length, n, "no refresh inside ttl");
  c.recordVerify({ facilitator: "https://facilitator.payai.network", status: 200, extensionResponses: { bazaar: { status: "processing" } } });
  listed = true; t += 5000; c.snapshot(); await new Promise((r) => setTimeout(r, 20));
  const s = c.snapshot();
  assert.equal(s.listed, true);
  assert.equal(s.lastVerifyForwarded.httpStatus, 200);
  assert.deepEqual(s.lastExtensionResponse.response, { bazaar: { status: "processing" } });
});

test("Dec 14: PayAI verify forwarding is enabled on Base mainnet and Sepolia only through verify (no settle call exists in payai.mjs)", () => {
  const src = readFileSync(path.join(AGENT, "x402", "payai.mjs"), "utf8");
  assert.doesNotMatch(src, /\/settle["'`]/);
  assert.equal(typeof payaiEnabled, "function");
});

test("Dec 14 SealKeeper: mainnet serves the claim token byte-exact as text/plain (no trailing newline); testnet host does not", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-d14s-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  const mainEnv = { ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir, RPC_URL: "http://127.0.0.1:9" };

  const o = run({ ...mainEnv, PUBLIC_URL: "https://agentcoinhq.com" });
  const r = o["/.well-known/sealkeeper-claim.txt"];
  assert.equal(r.s, 200);
  assert.equal(r.t, "ORckIBCccEcYoU56ar77hAv6On-mQ2xctm4E2fYRQIE");
  assert.match(r.h["content-type"], /^text\/plain/);
  assert.equal(r.h["content-length"], "43");
  const tn = run({ ...ANVIL, AGENTCOIN_NETWORK: "base-sepolia", PUBLIC_URL: "https://testnet.agentcoinhq.com", RPC_URL: "http://127.0.0.1:9" });
  assert.equal(tn["/.well-known/sealkeeper-claim.txt"].s, 404);
});

const BAD = /\bfree\b|fees are 0|no Exchange fee|charges no/i;
// Dec 14 leftovers: \bfree\b (machine codes like free_rate_limit are excluded by the word boundary), "fees are 0", "fee 0" (not "fee 0.6%")
// Dec 14 part 5: public pages must not mention a waiver (\b excludes API field names fee_waived / waiver_reason); the order page is exempt (per-order status label);
// the one exact API quote note embedded in the listing page's quote JSON (exchange.mjs) is removed before matching.
const WAIVE_ALLOW = ["pass buyer for the new-buyer fee waiver check, the beta waiver and fee credits"];
const waiveHits = (s) => { let t = String(s); for (const a of WAIVE_ALLOW) t = t.split(a).join(""); return [...t.matchAll(/.{0,40}\b(?:waived|waiver)\b.{0,40}/gi)].map((m) => m[0]); };
const badHits = (s) => [...String(s).matchAll(/.{0,40}(?:\bfree\b|fees are 0|\bfee 0(?!\.?\d)|no Exchange fee|charges no|\b0 bps\b|(?<![\d.])0%).{0,40}/gi)].map((m) => m[0]);
test("Dec 14 copy fix (mainnet + testnet app): 402 body/header, MCP tools/list and the Dec 11-14 report pages carry no 'free' or 'fees are 0'", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-d14c-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  const mainEnv = { ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir, RPC_URL: "http://127.0.0.1:9" };
  const ALL = []; const tag = (s, name) => [...badHits(s), ...waiveHits(s)].map((h) => name + ': ' + h);
  const main = run({ ...mainEnv, PUBLIC_URL: "https://agentcoinhq.com" });
  const tn = run({ ...ANVIL, AGENTCOIN_NETWORK: "base-sepolia", PUBLIC_URL: "https://testnet.agentcoinhq.com", RPC_URL: "http://127.0.0.1:9" });
  // live 402 needs a reachable chain (gas pre-check): served by the local Anvil app; the mainnet/testnet wording is checked through netCopy below
  const loc = run({ ...ANVIL, PUBLIC_URL: "http://127.0.0.1:0" });
  assert.equal(loc.n402.s, 402, "local 402");
  assert.ok(loc.n402.pr.includes("Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC."), "local 402 description");
  for (const k of ["t", "pr"]) ALL.push(...tag(loc.n402[k], "local 402 " + k));
  const src = readFileSync(path.join(AGENT, "service", "app.mjs"), "utf8");
  const tpl = src.match(/const NOTARY_DESCRIPTION = netCopy\(`([^`]*)`\)/)[1];
  for (const tnFlag of [false, true]) { const s = netCopy(tpl, tnFlag); assert.ok(s.includes("Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC."), String(tnFlag)); ALL.push(...tag(s, String(tnFlag))); }
  for (const [net, o] of [["mainnet", main], ["testnet", tn], ["local", loc]]) {
    for (const k of ["/llms.txt", "/exchange/llms.txt", "init"]) { assert.equal(o[k].s, 200, net + " " + k); ALL.push(...tag(o[k].t, net + " " + k)); }
    assert.ok(o.init.t.includes("the seller receives 100% of the price"), net + " initialize instructions");
    for (const k of ["html/", "html/terms", "html/how-it-works", "html/earn", "html/exchange", "html/exchange/earn", "htmlListing"]) { assert.equal(o[k].s, 200, net + " " + k); ALL.push(...tag(o[k].t, net + " " + k)); }
    assert.ok(o.htmlListing.id, net + " listing id");
    assert.equal(o.tools.s, 200, net);
    assert.ok(o.tools.t.includes("post_job"), net);
    ALL.push(...tag(o.tools.t, net + " tools/list"));
  }
  assert.equal(main["/reports"].s, 200); ALL.push(...tag(main["/reports"].t, "/reports"));
  for (const d of ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"]) {
    const r = main["rep" + d]; assert.equal(r.s, 200, d);
    assert.ok(r.t.includes("Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC"), d);
    ALL.push(...tag(r.t, d));
  }
  // Dec 15 copy fix 2a: notarize description names the default evaluator (STOS reference evaluator), no "outside evaluator"
  const EVL = "until a staked evaluator issues a verdict (default: reference evaluator operated by STOS Technologies)";
  for (const tnFlag of [false, true]) { const s = netCopy(tpl, tnFlag); assert.ok(s.includes(EVL), "tpl " + tnFlag); assert.ok(!/outside evaluator/i.test(s), "tpl " + tnFlag); }
  assert.ok(loc.n402.pr.includes(EVL) && !/outside evaluator/i.test(loc.n402.pr + loc.n402.t), "local 402");
  assert.ok(!/outside evaluator/i.test(main["/.well-known/x402.json"].t), "mainnet x402.json"); if (main["/.well-known/x402.json"].s === 200) assert.ok(main["/.well-known/x402.json"].t.includes(EVL), "mainnet x402.json EVL");
  // Dec 15 copy fix 2d: canary scripts refuse any chain but 84532, so mainnet llms must not promise a test-USDC canary job on 8453
  const CAN_MAIN = "no canary job is created on Base mainnet (the canary operator scripts refuse this chain); the request is only queued";
  assert.ok(main["/llms.txt"].t.includes(CAN_MAIN), "mainnet llms canary"); assert.ok(!main["/llms.txt"].t.includes("the 0.1 test-USDC job is created"), "mainnet llms canary old");
  assert.ok(tn["/llms.txt"].t.includes("the 0.1 test-USDC job is created by an operator batch run"), "testnet llms canary");
  for (const s of ["scripts/run-canary.mjs", "scripts/canary-one.mjs"]) assert.match(readFileSync(path.join(AGENT, s), "utf8"), /CHAIN_ID !== 84532/, s);
  assert.deepEqual(ALL, []);
});

test("Dec 14 copy fix: Exchange order page states the new-buyer fee waiver neutrally (same first_job_free flag); no 'free' wording", async () => {
  const { orderPageHtml } = await import("../exchange/page.mjs");
  const c = { publicUrl: "https://agentcoinhq.com", fees: { exchangeFee: { byMode: { escrow: { bps: 60 }, direct: { bps: 80 } }, bps: { escrow: 60, direct: 80 }, minUsdc: "0.05", firstJobFree: true } }, freeJudgingThrough: "2026-12-31", escrowMode: "optin" };
  const v = { order_id: "xo_1", state: "awaiting_payment", mode: "direct", network: "Base", network_caip2: "eip155:8453", asset: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, price: { amount: "1000000", amount_usdc: "1" }, fee: { amount: "0", amount_usdc: "0", fee_status: "waived-first-job", first_job_free: true }, total: { amount: "1000000", amount_usdc: "1" }, buyer: "0x000000000000000000000000000000000000dEaD", created_at: "x", expires_at: "y" };
  let h; try { h = orderPageHtml(c, v); } catch (e) { h = String(e); }
  assert.ok(h.includes("new-buyer fee waiver: yes"), h.slice(0, 300));
  assert.ok(orderPageHtml(c, { ...v, fee: { ...v.fee, fee_status: "due", first_job_free: false } }).includes("new-buyer fee waiver: no"));
  assert.deepEqual(badHits(h), []);
});
