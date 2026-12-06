// AD-069b: RPC outage behaviour of /openapi.json and the 402s: last-known-good chain values for a bounded TTL, then a
// 503 with Retry-After and a machine-readable body. Offline: the outage is scripted (chainSnapshot) or a dead loopback RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HttpRequestError, TimeoutError, ContractFunctionRevertedError } from "viem";
import { makeChainCache, isRpcOutage, ChainUnavailableError, clampStaleMs, FRESH_MS_DEFAULT, STALE_MS_DEFAULT, STALE_MS_MIN, STALE_MS_MAX, RETRY_AFTER_SECONDS } from "../lib/chain-cache.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outage = () => new HttpRequestError({ url: "http://127.0.0.1:9", body: {}, details: "connect ECONNREFUSED 127.0.0.1:9" });

test("defaults: fresh 5 s, stale 120 s inside the 60-300 s window; clamp enforces the window", () => {
  assert.equal(FRESH_MS_DEFAULT, 5000);
  assert.equal(STALE_MS_DEFAULT, 120_000);
  assert.ok(STALE_MS_DEFAULT >= STALE_MS_MIN && STALE_MS_DEFAULT <= STALE_MS_MAX);
  assert.equal(clampStaleMs(1), 60_000);
  assert.equal(clampStaleMs(10 ** 9), 300_000);
  assert.equal(clampStaleMs("abc"), 120_000);
  assert.equal(RETRY_AFTER_SECONDS, 15);
});

test("isRpcOutage: transport / provider failures yes, contract answers and plain bugs no", () => {
  assert.equal(isRpcOutage(outage()), true);
  assert.equal(isRpcOutage(new TimeoutError({ body: {}, url: "http://x" })), true);
  assert.equal(isRpcOutage(Object.assign(new Error("wrapped"), { cause: outage() })), true);
  assert.equal(isRpcOutage(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) })), true);
  assert.equal(isRpcOutage(Object.assign(new Error("rate"), { name: "RpcRequestError", code: -32005 })), true);
  assert.equal(isRpcOutage(Object.assign(new Error("boom"), { code: "ETIMEDOUT" })), true);
  assert.equal(isRpcOutage(new Error("execution reverted: NotActive")), false);
  assert.equal(isRpcOutage(new Error("cannot read properties of undefined")), false);
  assert.equal(isRpcOutage(Object.assign(new Error("bad args"), { name: "InvalidAddressError" })), false);
  assert.equal(isRpcOutage(Object.assign(new Error("revert"), { name: "RpcRequestError", code: 3 })), false);
});

test("cache: fresh window reuses the value; live read after it; single flight", async () => {
  let t = 1_000_000, calls = 0;
  const c = makeChainCache({ freshMs: 5000, staleMs: 120_000, backoffMs: 0, now: () => t });
  const f = async () => { calls++; await Promise.resolve(); return { n: calls }; };
  const [a, b] = await Promise.all([c.get("k", f), c.get("k", f)]);
  assert.deepEqual([a.n, b.n, calls], [1, 1, 1], "two concurrent callers share one read");
  t += 4000; assert.equal((await c.get("k", f)).n, 1, "fresh: no RPC");
  t += 2000; assert.equal((await c.get("k", f)).n, 2, "older than fresh: live read");
  assert.equal(calls, 2);
});

test("outage: last-known-good served up to the stale TTL, then 503 error with Retry-After data", async () => {
  let t = 0, down = false, calls = 0;
  const events = [];
  const c = makeChainCache({ freshMs: 0, staleMs: 120_000, backoffMs: 0, now: () => t, onEvent: (e) => events.push(e.evt) });
  const f = async () => { calls++; if (down) throw outage(); return { payTo: "0xabc" }; };
  assert.deepEqual(await c.get("k", f), { payTo: "0xabc" });
  down = true;
  t = 119_000; assert.deepEqual(await c.get("k", f), { payTo: "0xabc" }, "119 s old: served");
  t = 120_000; assert.deepEqual(await c.get("k", f), { payTo: "0xabc" }, "exactly 120 s: still served");
  t = 120_001;
  await assert.rejects(() => c.get("k", f), (e) => e instanceof ChainUnavailableError && e.status === 503 && e.retryAfterSeconds === 15 && e.body.code === "CHAIN_RPC_UNAVAILABLE" && e.body.retryable === true && e.body.cached === false && e.message === "chain_rpc_unavailable");
  await assert.rejects(() => makeChainCache({ now: () => 0 }).get("never", async () => { throw outage(); }), (e) => e.status === 503, "nothing cached: 503 at once");
  down = false; t = 130_000; assert.deepEqual(await c.get("k", f), { payTo: "0xabc" }, "RPC back: live again");
  assert.deepEqual(events, ["chain-stale-served", "chain-stale-served", "chain-unavailable"]);
  assert.deepEqual({ ...c.counts }, { fresh: 0, live: 2, staleServed: 2, unavailable: 1 });
});

test("outage: after a failure the RPC is not retried inside the backoff window; non-RPC errors are never masked", async () => {
  let t = 0, down = false, calls = 0;
  const c = makeChainCache({ freshMs: 0, staleMs: 120_000, backoffMs: 10_000, now: () => t });
  const f = async () => { calls++; if (down) throw outage(); return 1; };
  await c.get("k", f);
  down = true; t = 1000;
  await c.get("k", f); assert.equal(calls, 2, "failed once");
  t = 5000; await c.get("k", f); assert.equal(calls, 2, "inside backoff: served from cache without touching the RPC");
  t = 12_000; await c.get("k", f); assert.equal(calls, 3, "backoff over: tried again");
  const g = async () => { throw new Error("execution reverted: NotActive"); };
  await c.get("k2", async () => 5);
  await assert.rejects(() => c.get("k2", g), /execution reverted/, "a revert is a bug, never answered with stale data");
  const rev = new ContractFunctionRevertedError({ abi: [], functionName: "x", message: "reverted" });
  assert.equal(isRpcOutage(rev), false);
});

const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };

const CHILD = `
// A real JSON-RPC server on loopback answers the three chain reads (routeFor, currentConfig, evaluator registry); "down" makes it
// answer HTTP 503 (what a failing provider does), "bug" makes it answer an execution revert, "closed" stops it (connection refused).
const http = await import("node:http");
const { decodeFunctionData, encodeFunctionResult } = await import("viem");
let mode = "up";
const def = (t, name = "") => t === "tuple" ? null : /^uint/.test(t) ? (name === "stake" ? 10000000n : 0n) : t === "bool" ? true : t === "address" ? "0x000000000000000000000000000000000000dEaD" : /^bytes/.test(t) ? "0x" + "00".repeat(Number(t.slice(5)) || 0) : t === "string" ? "" : null;
const val = (o) => o.type === "tuple" ? o.components.map(val) : def(o.type, o.name);
let ALL;
const seen = {};
const rpc = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    if (mode === "down") { res.writeHead(503, { "content-type": "text/plain" }); return res.end("upstream unavailable"); }
    const q = JSON.parse(b); const one = (m) => {
      const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "eth_chainId") return ok("0x2105");
      if (m.method !== "eth_call") return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } };
      if (mode === "bug") return { jsonrpc: "2.0", id: m.id, error: { code: 3, message: "execution reverted", data: "0x" } };
      let d; try { d = decodeFunctionData({ abi: ALL, data: m.params[0].data }); } catch { return { jsonrpc: "2.0", id: m.id, error: { code: 3, message: "execution reverted", data: "0x" } }; }
      seen[d.functionName] = (seen[d.functionName] ?? 0) + 1;
      const f = ALL.find((x) => x.name === d.functionName);
      const v = d.functionName === "paused" ? false : f.outputs.length === 1 ? val(f.outputs[0]) : f.outputs.map(val); // AD-080: the escrow is not paused here
      return ok(encodeFunctionResult({ abi: ALL, functionName: d.functionName, result: v }));
    };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
  });
});
await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
process.env.RPC_URL = "http://127.0.0.1:" + rpc.address().port; // before anything imports lib/config.mjs
const { ABI } = await import("./lib/config.mjs");
ALL = [ABI.routeFactory, ABI.escrow, ABI.registry].flat().filter((x) => x.type === "function");
const { createApp } = await import("./service/app.mjs");
const { HttpRequestError } = await import("viem");
const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path"); const crypto = await import("node:crypto");
const REF = (await import("viem/accounts")).privateKeyToAccount(process.env.AGENTCOIN_EVALUATOR_KEY).address;
const realFetch = globalThis.fetch;
globalThis.fetch = (u, ...a) => { const s = String(u?.url ?? u); if (!/^https?:\\/\\/127\\.0\\.0\\.1[:/]/.test(s)) return Promise.reject(new Error("blocked outbound " + s)); return realFetch(u, ...a); };
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agk-outage-"));
let clock = 1_000_000;
const opts = { stateDir, publicUrl: "https://agentcoinhq.com", caps: { freePerIpPerHour: 100000 },
  chainFreshMs: 0, chainStaleMs: 120000, chainNow: () => clock,
  activeEvaluators: async () => [{ address: REF, active: true, stake: "10000000", availableExposure: "50000000", default: true, operator: "STOS Technologies LLC" }],
  exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
  exchangeProbe: async () => ({ status: 200, latencyMs: 1 }), exchangeErc8004: async () => null, log: () => {} };
const app = createApp(opts);
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const b = "http://127.0.0.1:" + app.server.address().port;
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const hit = async (method, p) => { const r = await realFetch(b + p, { method, headers: { accept: "application/json", "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined }); const t = await r.text(); const pr = r.headers.get("payment-required"); return { s: r.status, ra: r.headers.get("retry-after"), sha: sha(t), body: t.length < 2000 ? t : undefined, pr: pr ? sha(pr) : null }; };
const step = async (name) => ({ name, openapi: await hit("GET", "/openapi.json"), notarize: await hit("POST", "/v1/notarize") });
const out = [];
out.push(await step("up"));
mode = "down"; clock += 30_000; out.push(await step("down-30s"));
clock += 89_000; out.push(await step("down-119s"));
clock += 2_000; out.push(await step("down-121s"));
mode = "bug"; clock += 20_000; out.push(await step("bug"));
mode = "up"; clock += 20_000; out.push(await step("up-again"));
const stats = JSON.parse(await (await realFetch(b + "/v1/stats")).text());
// RPC process gone (connection refused), last good value older than the stale window: real viem error -> 503
await new Promise((r) => { rpc.close(r); rpc.closeAllConnections(); }); clock += 200_000;
const dead = await Promise.all([hit("GET", "/openapi.json"), hit("POST", "/v1/notarize")]);
app.server.close();
fs.writeFileSync(process.env.OUT_FILE, JSON.stringify({ out, counters: stats.counters, dead, seen }));
process.exit(0);
`;

test("service: /openapi.json and the 402 ride out an RPC outage (same bytes), then 503 + Retry-After, then recover", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-ob-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const outFile = path.join(dir, "out.json");
  const env = { ...clean, ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir, OUT_FILE: outFile };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  let o;
  try { o = JSON.parse(readFileSync(outFile, "utf8")); } catch { throw new Error(`child failed: ${(r.stderr || r.stdout).slice(-3000)}`); }
  const [up, d30, d119, d121, bug, again] = o.out;
  assert.equal(up.openapi.s, 200); assert.equal(up.notarize.s, 402);
  for (const d of [d30, d119]) {
    assert.equal(d.openapi.s, 200, "openapi served from the last good chain values");
    assert.equal(d.openapi.sha, up.openapi.sha, "openapi body byte-identical to the live one");
    assert.equal(d.notarize.s, 402);
    assert.equal(d.notarize.sha, up.notarize.sha, "402 body byte-identical");
    assert.equal(d.notarize.pr, up.notarize.pr, "PAYMENT-REQUIRED header byte-identical");
  }
  for (const k of ["openapi", "notarize"]) {
    const x = d121[k];
    assert.equal(x.s, 503, k + " after the stale window");
    assert.equal(x.ra, "15");
    const b = JSON.parse(x.body);
    assert.deepEqual(b, { error: "chain_rpc_unavailable", code: "CHAIN_RPC_UNAVAILABLE", retryAfterSeconds: 15, retryable: true, cached: false, detail: b.detail, realValue: true }); // realValue: the service-wide label on every JSON body
    assert.match(b.detail, /nothing was signed or charged/);
    assert.equal(bug[k].s, 500, k + ": a non-RPC error is not turned into stale data or a 503");
    assert.equal(again[k].s, k === "openapi" ? 200 : 402, k + " recovers when the RPC is back");
    assert.equal(again[k].sha, up[k].sha);
    assert.equal(o.dead[k === "openapi" ? 0 : 1].s, 503, k + " with a really dead loopback RPC (connection refused, real viem error) is a 503, not a 500");
    assert.equal(o.dead[k === "openapi" ? 0 : 1].ra, "15");
  }
  assert.ok(o.seen.routeFor >= 1 && o.seen.currentConfig >= 1 && o.seen.evaluatorInfo >= 1, "the stub RPC served the real chain reads: " + JSON.stringify(o.seen));
  assert.ok(o.counters.chainRpcStaleServed >= 4, "stale answers are counted: " + o.counters.chainRpcStaleServed);
  assert.ok(o.counters.chainRpcUnavailable >= 2);
});
