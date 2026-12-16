// Dec 16 dead links: the root JSON index (and the 404 body that repeats its links) lists no URL that 404s for a GET
// with a JSON accept header on that network, except the POST-only endpoints; /free is listed on testnet only (Base mainnet
// returns 404 NO_FREE_OFFER); no link points at /mcp.json (the MCP manifest lives at /.well-known/mcp.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// anvil's public dev keys (same as dec14wk.test.mjs)
const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };
// documented POST-only endpoints (openapi "post" only): a GET answers 404, which is not a dead link
const POST_ONLY = new Set(["optOut", "evaluatorProfile", "evaluatorCanary", "route", "orders"]);
// Dec 16 (Research): GET /facilitator answers 200 with the three endpoints, so no root link is an allowed 404 beyond POST_ONLY
const KNOWN_OPEN = new Set();

const CHILD = [
  'const { createApp } = await import("./service/app.mjs");',
  'const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");',
  'const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agk-dl16-"));',
  // testnet serves /trust from state-dir files (published by the trust-page job, as on the live host); mainnet builds it from its job store
  'fs.mkdirSync(path.join(stateDir, "trust")); fs.writeFileSync(path.join(stateDir, "trust", "jobs.json"), JSON.stringify({ v: "agentkoin-trust-page/v1", jobs: [] }));',
  'const app = createApp({ stateDir, publicUrl: process.env.PUBLIC_URL, loopMs: 1e9, caps: { freePerIpPerHour: 100000 } });',
  'await new Promise((r) => app.server.listen(0, "127.0.0.1", r));',
  'const b = "http://127.0.0.1:" + app.server.address().port; const out = { links: {} };',
  'const J = { accept: "application/json" };',
  'out.root = await (await fetch(b + "/", { headers: J })).json();',
  'out.nf = await (await fetch(b + "/no-such-path-dec16", { headers: J })).json();',
  'for (const p of ["/free", "/mcp.json", "/.well-known/mcp.json", "/facilitator"]) { const r = await fetch(b + p, { headers: J }); out[p] = { s: r.status, t: await r.text() }; }',
  'for (const [k, u] of Object.entries(out.root.links || {})) { if (!u.startsWith(process.env.PUBLIC_URL)) continue; const r = await fetch(b + u.slice(process.env.PUBLIC_URL.length), { headers: J }); out.links[k] = r.status; await r.arrayBuffer().catch(() => {}); }',
  'await app.stop?.(); app.server.close(); fs.writeFileSync(process.env.OUT, JSON.stringify(out)); process.exit(0);',
].join("\n");
function run(env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const outFile = path.join(mkdtempSync(path.join(os.tmpdir(), "agk-dl16o-")), "out.json");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env: { ...clean, ...env, OUT: outFile }, encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  try { return JSON.parse(readFileSync(outFile, "utf8")); } catch { throw new Error("child failed: " + (r.stderr || r.stdout).slice(-2500)); }
}
function mainnet() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-dl16m-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  return run({ ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir, RPC_URL: "http://127.0.0.1:9", PUBLIC_URL: "https://agentcoinhq.com" });
}
function assertFacilitator(o, host, chainId) {
  const f = o["/facilitator"];
  assert.equal(f.s, 200, "GET /facilitator");
  const d = JSON.parse(f.t);
  assert.equal(d.network, "eip155:" + chainId);
  assert.deepEqual(d.endpoints, { supported: { method: "GET", url: host + "/facilitator/supported" }, verify: { method: "POST", url: host + "/facilitator/verify" }, settle: { method: "POST", url: host + "/facilitator/settle" } });
  assert.equal(o.root.links.facilitator, host + "/facilitator", "links.facilitator unchanged");
  assert.equal(o.links.facilitator, 200);
  assert.doesNotMatch(f.t, /\bfree\b|waive|(?<![\d.])0%|fee 0/i);
}
const noMcpJson = (links) => Object.entries(links).filter(([, u]) => /(^|[^n])\/mcp\.json$/.test(new URL(u).pathname) && !new URL(u).pathname.startsWith("/.well-known/"));

test("Dec 16 mainnet: root index and 404 body list no /free link and no /mcp.json link; every listed GET link resolves (POST-only endpoints aside)", () => {
  const o = mainnet();
  assert.equal(o.root.network, "base");
  assert.equal(o["/free"].s, 404); assert.match(o["/free"].t, /NO_FREE_OFFER/);
  assert.equal("free" in o.root.links, false, "no link to a path that 404s on mainnet");
  assert.equal(Object.values(o.root.links).some((u) => /\/free(\.json|\/)?$/.test(u)), false);
  assert.deepEqual(o.nf.links, o.root.links, "404 body repeats the same links");
  assert.deepEqual(noMcpJson(o.root.links), []);
  assert.equal(o["/.well-known/mcp.json"].s, 200);
  assert.equal(o.root.links.mcp, "https://agentcoinhq.com/mcp");
  assertFacilitator(o, "https://agentcoinhq.com", 8453);
  const dead = Object.entries(o.links).filter(([k, s]) => s === 404 && !POST_ONLY.has(k) && !KNOWN_OPEN.has(k));
  assert.deepEqual(dead, [], "no dead GET link in the mainnet root index: " + JSON.stringify(dead));
  // the rest of the index is unchanged
  for (const k of ["quote", "openapi", "agentCard", "trustManifest", "trust", "exchange", "exchangeIndex", "terms", "privacy"]) assert.ok(o.root.links[k], k);
});

test("Dec 16 testnet: /free still listed and served (200 JSON); no /mcp.json link; no dead GET link", () => {
  const o = run({ ...ANVIL, AGENTCOIN_NETWORK: "base-sepolia", PUBLIC_URL: "https://testnet.agentcoinhq.com", RPC_URL: "http://127.0.0.1:9" });
  assert.equal(o.root.links.free, "https://testnet.agentcoinhq.com/free");
  assert.equal(o["/free"].s, 200); assert.equal(JSON.parse(o["/free"].t).v, "agentkoin-free-offer/v1");
  assert.equal(o.links.free, 200);
  assertFacilitator(o, "https://testnet.agentcoinhq.com", 84532);
  assert.deepEqual(noMcpJson(o.root.links), []);
  const dead = Object.entries(o.links).filter(([k, s]) => s === 404 && !POST_ONLY.has(k) && !KNOWN_OPEN.has(k));
  assert.deepEqual(dead, [], "no dead GET link in the testnet root index: " + JSON.stringify(dead));
});
