// AD-054: /reports (daily trust reports): faithful copy of the bundled report files, JSON feed, forbidden copy absent,
// mainnet-only routes, and the notary listing now reads AgentKoin (name + operatedBy; service id unchanged).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadReports, parseReport, reportsIndexJson, reportJson, reportMarkdown, reportHtml, reportsIndexHtml, reportsIndexMarkdown, isReportDate } from "../service/reports.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(AGENT, "service", "reports");
const BASE = "https://agentcoinhq.com";
const FORBIDDEN = /\bAgentCoin\b|\bAGK\b|\bAGC\b|formerly|escrow fee|\b(?:\d{1,3}\.){3}\d{1,3}\b|sslip/i;

test("AD-054: reports bundled, newest first, files match their dates", () => {
  const rs = loadReports();
  assert.deepEqual(rs.map((r) => r.date), ["2026-12-15", "2026-12-14", "2026-12-13", "2026-12-12", "2026-12-11", "2026-12-06", "2026-12-05", "2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01", "2026-11-30"]); // AD-063 added 2026-12-04, AD-070 2026-12-05, AD-082 2026-12-06, Dec 12 staging 2026-12-11 + 2026-12-12
  assert.deepEqual(readdirSync(DIR).sort(), ["2026-11-30.md", "2026-12-01.md", "2026-12-02.md", "2026-12-03.md", "2026-12-04.md", "2026-12-05.md", "2026-12-06.md", "2026-12-11.md", "2026-12-12.md", "2026-12-13.md", "2026-12-14.md", "2026-12-15.md"]);
  for (const r of rs) assert.match(r.title, /^AgentKoin daily trust report: \w+day, /);
});

test("AD-054: parse keeps the numbers verbatim (Dec 2 usage table, zeros included)", () => {
  const r = loadReports().find((x) => x.date === "2026-12-02");
  const usage = r.sections.find((s) => s.heading === "Usage since launch");
  const t = Object.fromEntries(usage.table.map((x) => [x.metric, x.value]));
  assert.equal(t["Paid calls"], "2");
  assert.equal(t["Internal (STOS) payer wallets"], "0");
  assert.equal(t["MCP sessions"], "10,263 (+1,316 in 24 hours)");
  assert.equal(t["HTTP requests"], "55,651 (+6,682 in 24 hours), mostly crawlers, monitors and directory probes");
  assert.equal(t["Jobs submitted / verdicts / settled / disputed"], "1 / 1 / 1 / 0");
  assert.match(r.measured, /^Measured about 9:14 AM ET from https:\/\/agentcoinhq\.com\/v1\/stats/);
  assert.deepEqual(r.links, ["https://agentcoinhq.com/v1/stats", "https://basescan.org/address/0xB647158dE59588e1070d616BDB31459d610CE885", "https://agentcoinhq.com/risks"]);
  assert.ok(r.sections.map((s) => s.heading).includes("Known gaps (stated plainly)"));
});

test("AD-054: JSON feed: index lists every report with absolute URLs; per-day JSON carries sections and the source text", () => {
  const idx = JSON.parse(reportsIndexJson(BASE));
  assert.equal(idx.v, "agentkoin-reports/v1");
  assert.equal(idx.chainId, 8453);
  assert.equal(idx.count, 12); // AD-082, Dec 12-15 staging
  assert.equal(idx.latest, "2026-12-15");
  assert.equal(idx.reports[0].url, `${BASE}/reports/2026-12-15`);
  assert.equal(idx.reports[0].json, `${BASE}/reports/2026-12-15.json`);
  const d = JSON.parse(reportJson("2026-11-30", BASE));
  assert.equal(d.v, "agentkoin-report/v1");
  assert.equal(d.markdownText, readFileSync(path.join(DIR, "2026-11-30.md"), "utf8"));
  assert.ok(d.sections.length >= 6);
});

test("AD-054: no forbidden wording, droplet IPs, or X drafts in any output (HTML, Markdown, JSON)", () => {
  const outs = [reportsIndexJson(BASE), reportsIndexMarkdown(BASE), reportsIndexHtml({ base: BASE, version: "x" })];
  for (const r of loadReports()) outs.push(reportJson(r.date, BASE), reportMarkdown(r.date), reportHtml(r.date, { base: BASE, version: "x" }));
  for (const t of outs) assert.doesNotMatch(t.replaceAll("stos-technologies/agentcoin", "stos-technologies/<repo>"), FORBIDDEN); // AD-070: the lowercase GitHub repo slug is an identifier (also served in /llms.txt), not the former name
  for (const f of readdirSync(DIR)) assert.doesNotMatch(f, /-x\.md$/);
  assert.doesNotMatch(readFileSync(path.join(DIR, "2026-11-30.md"), "utf8"), /former name and ticker/);
});

test("AD-054: HTML escapes content, shows the footer badge, is static (no scripts)", () => {
  const h = reportHtml("2026-12-01", { base: BASE, version: "x" });
  assert.match(h, /<h1>AgentKoin daily trust report: Tuesday, December 1, 2026<\/h1>/);
  assert.ok(h.includes("serverdex.io/server/io-github-stos-technologies-agentkoin?utm_source=badge"));
  assert.doesNotMatch(h, /<script/i);
  assert.ok(h.includes('<a href="https://agentcoinhq.com/risks">https://agentcoinhq.com/risks</a>'));
  assert.deepEqual(parseReport("# T\n\nm\n\n## A\n- <b>x</b>\n").sections[0].bullets, ["<b>x</b>"]);
  assert.ok(reportHtml("2026-12-01", { base: BASE, version: "x" }).includes("<td>MCP sessions</td><td>8,947 (+1,287 in 24 hours)</td>"));
  assert.equal(isReportDate("2026-12-02"), true);
  assert.equal(isReportDate("2026-12-04"), true);
  assert.equal(isReportDate("2026-12-05"), true); // AD-070
  assert.equal(isReportDate("2026-12-06"), true); // AD-082
  assert.equal(isReportDate("2026-12-11"), true); assert.equal(isReportDate("2026-12-12"), true); assert.equal(isReportDate("2026-12-13"), true); assert.equal(isReportDate("2026-12-14"), true); assert.equal(isReportDate("2026-12-15"), true); // Dec 12-14 staging
  assert.equal(isReportDate("2026-12-07"), false);
  assert.equal(isReportDate("../../etc/passwd"), false);
});

const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };
const CHILD = `
const { createApp } = await import("./service/app.mjs");
const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agk-ad054-"));
const REF = (await import("viem/accounts")).privateKeyToAccount(process.env.AGENTCOIN_EVALUATOR_KEY).address;
const app = createApp({ stateDir, publicUrl: "https://agentcoinhq.com", caps: { freePerIpPerHour: 100000 },
  activeEvaluators: async () => [{ address: REF, active: true, stake: "10000000", availableExposure: "50000000", default: true, operator: "STOS Technologies LLC" }],
  exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
  exchangeProbe: async () => ({ status: 200, latencyMs: 1 }), exchangeErc8004: async () => null });
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const b = "http://127.0.0.1:" + app.server.address().port;
const out = {};
for (const [k, p, accept] of [["idx", "/reports", "text/html"], ["idxjson", "/reports/index.json"], ["idxslash", "/reports/", "text/html"], ["idxmd", "/reports.md"], ["day", "/reports/2026-11-30", "text/html"], ["dayjson", "/reports/2026-12-02.json"], ["daymd", "/reports/2026-12-01.md"], ["dayneg", "/reports/2026-12-01", "application/json"], ["missing", "/reports/2026-01-01"], ["bad", "/reports/x"], ["listings", "/exchange/v1/listings?limit=100"]]) {
  const r = await fetch(b + p, { headers: { accept: accept ?? "application/json" } });
  out[k] = { s: r.status, ct: r.headers.get("content-type"), t: await r.text() };
}
app.server.close();
fs.writeFileSync(process.env.OUT, JSON.stringify(out));
process.exit(0);
`;
function run(env) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-ad054-"));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const OUT = path.join(dir, "o.json");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env: { ...clean, ...ANVIL, ...env, OUT, RPC_URL: "http://127.0.0.1:9" }, encoding: "utf8", timeout: 120_000 });
  try { return JSON.parse(readFileSync(OUT, "utf8")); } catch { throw new Error(`child failed: ${(r.stderr || r.stdout).slice(-2000)}`); }
}
function mainnetEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-ad054-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  return { AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir };
}

test("AD-054: mainnet app serves /reports (HTML, JSON, Markdown), 404s unknown days; notary listing reads AgentKoin", () => {
  const o = run(mainnetEnv());
  for (const k of ["idx", "idxslash", "day"]) { assert.equal(o[k].s, 200, k); assert.match(o[k].ct, /text\/html/); }
  assert.ok(o.idx.t.includes("/reports/2026-12-02") && o.idx.t.includes("/reports/index.json"));
  assert.equal(o.idxjson.s, 200); assert.match(o.idxjson.ct, /application\/json/);
  assert.equal(JSON.parse(o.idxjson.t).count, 12); // AD-082, Dec 12-15 staging
  assert.equal(JSON.parse(o.dayjson.t).date, "2026-12-02");
  assert.equal(o.daymd.s, 200); assert.match(o.daymd.ct, /text\/markdown/);
  assert.equal(o.daymd.t, readFileSync(path.join(DIR, "2026-12-01.md"), "utf8"));
  assert.equal(o.idxmd.s, 200);
  assert.equal(JSON.parse(o.dayneg.t).date, "2026-12-01");
  assert.equal(o.missing.s, 404);
  assert.notEqual(o.bad.s, 200);
  // historical text is served as written (the mainnet copy pass is not applied to it)
  assert.ok(o.day.t.includes("Base Sepolia testnet"));
  assert.doesNotMatch(o.listings.t, /\bAgentCoin\b/);
});

test("AD-054: testnet app does not serve /reports (mainnet numbers only)", () => {
  const o = run({ AGENTCOIN_NETWORK: "base-sepolia" });
  assert.notEqual(o.idx.s, 200);
  assert.notEqual(o.dayjson.s, 200);
});

test("AD-054: notary listing rename: seed name and operatedBy read AgentKoin; service id derives from protocol + host only", async () => {
  const { Router } = await import("../router/router.mjs");
  const { buildService } = await import("../router/parse.mjs");
  const src = readFileSync(path.join(AGENT, "service", "app.mjs"), "utf8");
  assert.ok(src.includes("name: `AgentKoin notary (${TESTNET ?"));
  assert.ok(!src.includes("name: `AgentCoin notary"));
  const mk = (name) => buildService({ protocol: "x402", host: "agentcoinhq.com", name, skills: [], source: { kind: "agentcoin-operated" } });
  const before = mk("AgentCoin notary (Base mainnet)"), after = mk("AgentKoin notary (Base mainnet)");
  assert.equal(after.id, before.id);
  assert.equal(after.id, "svc_962928f654d2a8a1");
  const r = new Router({ dbFile: path.join(mkdtempSync(path.join(os.tmpdir(), "agk-ad054-")), "r.sqlite"), publicUrl: "https://agentcoinhq.com", optOutFiles: [] });
  r.registerSeed(before);
  r.registerSeed(after); // a restart re-registers the seed in place: the stored row is updated, not duplicated
  const row = r.get(after.id);
  assert.equal(row.name, "AgentKoin notary (Base mainnet)");
  assert.equal(row.operatedBy, "AgentKoin");
});
