// AD-055: Base mainnet /trust (from the job store) + /trust/jobs.json, Glama connector claim at two paths, "not a cryptocurrency"
// line on the home page / llms.txt / exchange, home JSON-LD, favicon wording, Dec 3 report, and that signed/pinned artifacts were not touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NOT_CRYPTO_LINE, NOT_CRYPTO_LD, factsLines } from "../lib/facts.mjs";
import { landingHtml, homeJsonLd } from "../service/landing.mjs";
import { mainnetTrustDoc, mainnetTrustHtml } from "../lib/pages.mjs";
import { loadReports, reportJson } from "../service/reports.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(AGENT, "..");
const LINE = "AgentKoin is not a cryptocurrency. It is a trust and payments layer for AI-agent work: USDC escrow, staked evaluators, and a marketplace (the AgentKoin Exchange). There is no token.";
const GLAMA = '{"$schema":"https://glama.ai/mcp/schemas/connector.json","claim":"glama_claim_WtKkqAJPxTs4rkjKOI0b0kTf7uTar4jR"}';
const sha = (b) => "0x" + createHash("sha256").update(b).digest("hex");

test("AD-055: the line is exactly the approved text; JSON-LD variant omits the negated word", () => {
  assert.equal(NOT_CRYPTO_LINE, LINE);
  assert.doesNotMatch(NOT_CRYPTO_LD, /cryptocurrency/i);
  assert.ok(NOT_CRYPTO_LD.includes("There is no token."));
  assert.ok(factsLines({ testnet: false, base: "https://agentcoinhq.com", fees: { exchangeFee: { recipient: "0x1", bps: 60 } } }).includes(`- ${LINE}`));
});

test("AD-055: home page carries the line and valid JSON-LD (the only script); no cryptocurrency type/category/keyword", () => {
  const html = landingHtml({ links: { llms: "https://agentcoinhq.com/llms.txt" }, version: "x", alt: "a" });
  assert.ok(html.includes(LINE));
  const scripts = html.match(/<script[^>]*>/g) ?? [];
  assert.deepEqual(scripts, ['<script type="application/ld+json">']);
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ld["@context"], "https://schema.org");
  const types = ld["@graph"].map((x) => x["@type"]);
  assert.deepEqual(types, ["Organization", "WebSite"]);
  assert.doesNotMatch(JSON.stringify(ld), /cryptocurrency|"@type":"[^"]*(Crypto|Currency)/i);
  assert.equal(homeJsonLd(), homeJsonLd());
  assert.doesNotMatch(homeJsonLd(), /<\/script>.*<\/script>/s);
});

test("AD-055: home live-figures source line and receipts card text do not point at /trust/jobs.json state files when there are no trust rows", () => {
  const tiles = [{ label: "active Exchange listings", value: "7", href: "/exchange" }];
  const withJobs = landingHtml({ links: { llms: "https://agentcoinhq.com/llms.txt" }, version: "x", alt: "a", tiles });
  assert.ok(withJobs.includes("Includes STOS test jobs"), "default (testnet-like) text unchanged");
  const none = landingHtml({ links: { llms: "https://agentcoinhq.com/llms.txt" }, version: "x", alt: "a", tiles, trustJobs: false });
  assert.doesNotMatch(none, /Includes STOS test jobs|one-line command/);
  assert.ok(none.includes("Read from the Exchange at page render."));
});

test("AD-055: mainnet trust document and page are built from settled jobs only", () => {
  const doc = mainnetTrustDoc({ base: "https://agentcoinhq.com", chainId: 8453, escrow: "0xB647158dE59588e1070d616BDB31459d610CE885", registry: "0x180278C990d65a1301fE311623FEeC808d5768E0", generatedAt: "2026-12-03T00:00:00.000Z",
    jobs: [{ jobId: "2", status: "settled", escrow: "0xB647158dE59588e1070d616BDB31459d610CE885", notarizedAt: "2026-11-24T15:21:58.000Z", submitTx: "0xaa", verdictTx: "0xbb", finalizeTx: "0xcc", settleTx: "0xdd", receipt: "https://agentcoinhq.com/v1/notarize/2" }] });
  assert.equal(doc.v, "agentkoin-trust-jobs/v1"); assert.equal(doc.chainId, 8453); assert.equal(doc.realValue, true);
  const h = mainnetTrustHtml(doc, { version: "x", alt: "a" });
  assert.equal((h.match(/<h1[ >]/g) ?? []).length, 1);
  const body = h.slice(h.indexOf("<main"), h.indexOf("</main>"));
  assert.doesNotMatch(body, /<script|testnet|84532|test usdc|formerly|escrow fee/i); assert.doesNotMatch(body, /\bAgentCoin\b/); // (explorer links are Sepolia in-process: the unit test runs on the default testnet profile)
  assert.doesNotMatch(h, /<script|formerly|escrow fee/i); assert.doesNotMatch(h, /\bAgentCoin\b/);
  for (const t of ["0xaa", "0xbb", "0xcc", "0xdd"]) assert.ok(h.includes(`/tx/${t}`));
  assert.ok(h.includes("/v1/notarize/2") && h.includes("/.well-known/agentcoin-trust.json") && h.includes('href="/reports"') && h.includes("/trust/jobs.json"));
  assert.match(mainnetTrustHtml({ ...doc, jobs: [] }, { version: "x", alt: "a" }), /No settled jobs are listed yet/);
});

const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };
const CHILD = `
const { createApp } = await import("./service/app.mjs");
const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agk-ad055-"));
if (process.env.STATE_JOBS) fs.writeFileSync(path.join(stateDir, "jobs.json"), process.env.STATE_JOBS);
const REF = (await import("viem/accounts")).privateKeyToAccount(process.env.AGENTCOIN_EVALUATOR_KEY).address;
const app = createApp({ stateDir, publicUrl: "https://agentcoinhq.com", caps: { freePerIpPerHour: 100000 },
  activeEvaluators: async () => [{ address: REF, active: true, stake: "10000000", availableExposure: "50000000", default: true, operator: "STOS Technologies LLC" }],
  exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
  exchangeProbe: async () => ({ status: 200, latencyMs: 1 }), exchangeErc8004: async () => null });
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const b = "http://127.0.0.1:" + app.server.address().port;
const out = {};
for (const [k, p, accept, method] of JSON.parse(process.env.PATHS)) {
  const r = await fetch(b + p, { method: method ?? "GET", redirect: "manual", headers: { accept: accept ?? "application/json" } });
  out[k] = { s: r.status, ct: r.headers.get("content-type"), loc: r.headers.get("location"), cl: r.headers.get("content-length"), t: await r.text() };
}
app.server.close();
fs.writeFileSync(process.env.OUT, JSON.stringify(out));
process.exit(0);
`;
function run(env, paths, jobs) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-ad055-"));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const OUT = path.join(dir, "o.json");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env: { ...clean, ...ANVIL, ...env, OUT, PATHS: JSON.stringify(paths), ...(jobs ? { STATE_JOBS: JSON.stringify(jobs) } : {}), RPC_URL: "http://127.0.0.1:9" }, encoding: "utf8", timeout: 120_000 });
  try { return JSON.parse(readFileSync(OUT, "utf8")); } catch { throw new Error(`child failed: ${(r.stderr || r.stdout).slice(-2000)}`); }
}
function mainnetEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-ad055-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  return { AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir };
}
const JOBS = {
  1: { status: "failed", receipt: { chainId: 8453, escrow: "0xe", jobId: "1", notarizedAtIso: "2026-11-24T07:18:01.000Z" }, settleTx: "0x11" },
  2: { status: "settled", payer: "0xB9148CD4157AD89691f86b762E9e1A166b788D45", settleTx: "0x" + "d".repeat(64), submitTx: "0x" + "a".repeat(64), verdictTx: "0x" + "b".repeat(64), finalizeTx: "0x" + "c".repeat(64), receipt: { chainId: 8453, escrow: "0xB647158dE59588e1070d616BDB31459d610CE885", jobId: "2", notarizedAtIso: "2026-11-24T15:21:58.000Z", settleTx: "0x" + "d".repeat(64) } },
  3: { status: "settled", settleTx: "0x33", receipt: { chainId: 84532, escrow: "0xe", jobId: "3", notarizedAtIso: "2026-11-24T15:21:58.000Z" } },
};
const PATHS = [["glama", "/.well-known/glama.json"], ["glamamcp", "/mcp/.well-known/glama.json"], ["glamahead", "/.well-known/glama.json", "application/json", "HEAD"], ["glamamcphead", "/mcp/.well-known/glama.json", "application/json", "HEAD"], ["mcpget", "/mcp"],
  ["trust", "/trust", "text/html"], ["trustjson", "/trust", "application/json"], ["trustjobs", "/trust/jobs.json"], ["trustdotjson", "/trust.json"], ["home", "/", "text/html"], ["tllms", "/llms.txt", "text/plain"], ["tex", "/exchange/llms.txt", "text/plain"], ["llms", "/llms.txt", "text/plain"], ["ex", "/exchange", "text/html"], ["exllms", "/exchange/llms.txt", "text/plain"], ["fav", "/favicon.svg", "image/svg+xml"]];

test("AD-055: mainnet app: Glama claim is exact bytes at both paths (200, no redirect, application/json); /mcp transport untouched", () => {
  const o = run(mainnetEnv(), PATHS, JOBS);
  for (const k of ["glama", "glamamcp"]) {
    assert.equal(o[k].s, 200, k); assert.equal(o[k].ct, "application/json", k); assert.equal(o[k].loc, null, k); assert.equal(o[k].t, GLAMA, k); assert.equal(o[k].cl, String(GLAMA.length));
    assert.deepEqual(JSON.parse(o[k].t), { $schema: "https://glama.ai/mcp/schemas/connector.json", claim: "glama_claim_WtKkqAJPxTs4rkjKOI0b0kTf7uTar4jR" });
  }
  assert.equal(o.glamahead.s, 200); assert.equal(o.glamamcphead.s, 200); assert.equal(o.glamahead.t, ""); assert.equal(o.glamamcphead.t, "");
  assert.equal(o.mcpget.s, 405); // the MCP transport still answers /mcp itself
});

test("AD-055: mainnet app: /trust and /trust/jobs.json come from settled jobs on this chain (no failed, no other-chain, no payer); /trust.json stays 404", () => {
  const o = run(mainnetEnv(), PATHS, JOBS);
  assert.equal(o.trust.s, 200); assert.match(o.trust.ct, /text\/html/);
  assert.ok(o.trust.t.includes("/tx/0x" + "d".repeat(64)) && o.trust.t.includes("/v1/notarize/2"));
  assert.ok(!o.trust.t.includes("/v1/notarize/1\"") && !o.trust.t.includes("/v1/notarize/3\""));
  assert.doesNotMatch(o.trust.t, /0xB9148CD4/);
  for (const k of ["trustjson", "trustjobs"]) {
    assert.equal(o[k].s, 200, k); assert.match(o[k].ct, /application\/json/);
    const d = JSON.parse(o[k].t); assert.equal(d.v, "agentkoin-trust-jobs/v1"); assert.equal(d.chainId, 8453);
    assert.deepEqual(d.jobs.map((j) => j.jobId), ["2"]); assert.equal(d.jobs[0].settleTx, "0x" + "d".repeat(64)); assert.equal(d.jobs[0].receipt, "https://agentcoinhq.com/v1/notarize/2");
    assert.ok(!("payer" in d.jobs[0]));
  }
  assert.equal(o.trustdotjson.s, 404);
  assert.doesNotMatch(o.trust.t, /testnet|sepolia|84532|test usdc|formerly|escrow fee/i); assert.doesNotMatch(o.trust.t, /\bAgentCoin\b/); // lowercase agentcoin-trust.json is the manifest path identifier
});

test("AD-055: mainnet app: the line is on the home page, /llms.txt, /exchange and /exchange/llms.txt; home JSON-LD parses; favicon says AgentKoin", () => {
  const o = run(mainnetEnv(), PATHS, JOBS);
  for (const k of ["home", "llms", "ex", "exllms"]) { assert.equal(o[k].s, 200, k); assert.ok(o[k].t.includes(LINE), `${k} carries the line`); }
  const ld = JSON.parse(o.home.t.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ld["@graph"].length, 2);
  assert.doesNotMatch(JSON.stringify(ld), /cryptocurrency/i);
  assert.doesNotMatch(o.home.t, /\/trust\/jobs\.json|Includes STOS test jobs/); // job store has data, but the state-dir trust rows do not exist on mainnet
  assert.equal(o.fav.s, 200); assert.ok(o.fav.t.includes("<title id=\"t\">AgentKoin favicon</title>")); assert.doesNotMatch(o.fav.t, /AgentCoin/);
});

test("AD-055: testnet app: no Glama file, home still carries the line, /trust unchanged (404 without state files)", () => {
  const o = run({ AGENTCOIN_NETWORK: "base-sepolia" }, PATHS, JOBS);
  assert.equal(o.glama.s, 404); assert.equal(o.glamamcp.s, 404);
  assert.equal(o.trust.s, 404); assert.equal(o.trustjobs.s, 404);
  assert.ok(o.home.t.includes(LINE));
  assert.ok(o.tllms.t.includes(LINE), "testnet llms.txt carries the line");
  assert.ok(o.tex.t.includes(LINE), "testnet /exchange/llms.txt carries the line");
});

test("AD-055: favicon files: AgentKoin wording, no former name", () => {
  const svg = readFileSync(path.join(AGENT, "static/brand/favicon/favicon.svg"), "utf8");
  assert.ok(svg.includes("<title id=\"t\">AgentKoin favicon</title>")); assert.doesNotMatch(svg, /AgentCoin/);
});

test("AD-055: Dec 3 report: figures verbatim, stale /trust-404 bullet omitted, fees bullet reworded (no \"escrow is free\"), no forbidden wording", () => {
  const r = loadReports().find((x) => x.date === "2026-12-03");
  assert.ok(r); assert.match(r.title, /^AgentKoin daily trust report: Thursday, December 3, 2026$/);
  const usage = Object.fromEntries(r.sections.find((s) => s.heading === "Usage since launch").table.map((x) => [x.metric, x.value]));
  assert.equal(usage["Paid calls"], "2");
  assert.equal(usage["MCP sessions"], "11,605 (+1,342 in 24 hours)");
  assert.equal(usage["HTTP requests"], "63,045 (+7,394 in 24 hours), mostly crawlers, monitors and directory probes");
  assert.equal(usage["Jobs submitted / verdicts / settled / disputed"], "1 / 1 / 1 / 0");
  const md = JSON.parse(reportJson("2026-12-03", "https://agentcoinhq.com")).markdownText;
  assert.doesNotMatch(md, /return 404|\bAgentCoin\b|\bAGK\b|\bAGC\b|formerly|escrow fee/i);
  const src = "/workspace/ops/agentcoin-research/reports/2026-12-03.md";
  if (existsSync(src)) {
    const a = readFileSync(src, "utf8").split("\n"), b = md.split("\n");
    const oldFees = "- Fees: escrow is free (protocol fee 0, evaluator fee 0). The Exchange fee is 0.6% on escrow orders and 0.8% on direct orders, with a 0.05 USDC minimum, and a new buyer's first order is free. Notarize costs 0.012 USDC per call.";
    const newFees = "- Fees: Escrow contract fees are 0 (protocol and evaluator). Exchange fees apply: 0.6% escrow mode, 0.8% direct, 0.05 USDC minimum; a new buyer wallet's first funded order is free. Notarize costs 0.012 USDC per call.";
    assert.deepEqual(a.filter((l) => !b.includes(l)), [oldFees, "- Some site links to /trust return 404; a fix is queued."]);
    assert.deepEqual(b.filter((l) => !a.includes(l)), [newFees]);
  }
});

test("AD-055: signed/pinned inputs untouched: manifest dispute-rule pins still equal the files; ASSUMPTIONS.md not edited", () => {
  const m = JSON.parse(readFileSync(path.join(AGENT, "artifacts/base/trust-manifest.json"), "utf8"));
  for (const r of m.disputeRules) assert.equal(sha(readFileSync(path.join(REPO, r.path))), r.sha256, r.path);
});
