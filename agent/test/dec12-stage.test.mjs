// Dec 12 staging: /reports network strip chosen from TESTNET (raw-served pages never show the wrong strip), Dec 11–12
// reports bundled, MCP post_job fee text (escrow rate), record_payment destructiveHint true.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { routerTools } from "../router/tools.mjs";
import { topbar, stripFor, STRIP } from "../service/landing.mjs";
import { loadReports, reportMarkdown } from "../service/reports.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAINNET_LONG = "Base · USDC has real value · Contracts unaudited", MAINNET_SHORT = "Base mainnet · USDC";
const TESTNET_LONG = "Public testnet · Base Sepolia · test USDC has no monetary value · Contracts unaudited", TESTNET_SHORT = "Testnet · test USDC only";
const CHILD = 'import { reportsIndexHtml, reportHtml } from "./service/reports.mjs"; const o = { base: "https://agentcoinhq.com", version: "x", alt: "a" }; process.stdout.write(JSON.stringify({ index: reportsIndexHtml(o), day: reportHtml("2026-12-12", o), day11: reportHtml("2026-12-11", o) }));';
function render(network) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env: { ...env, AGENTCOIN_NETWORK: network }, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("Dec 12: topbar strip follows the testnet flag", () => {
  assert.deepEqual(stripFor(false), { long: MAINNET_LONG, short: MAINNET_SHORT });
  assert.deepEqual(stripFor(true), { long: TESTNET_LONG, short: TESTNET_SHORT });
  assert.equal(STRIP.mainnet.long, MAINNET_LONG);
  const m = topbar("a", "", { testnet: false }), t = topbar("a", "", { testnet: true });
  assert.ok(m.includes(`<span class="s-long">${MAINNET_LONG}</span><span class="s-short">${MAINNET_SHORT}</span>`));
  assert.doesNotMatch(m, /testnet|sepolia|test USDC/i);
  assert.ok(t.includes(`<span class="s-long">${TESTNET_LONG}</span><span class="s-short">${TESTNET_SHORT}</span>`));
});

test("Dec 12: /reports and /reports/2026-12-12 HTML (served raw) show the mainnet strip on mainnet and the testnet strip on testnet; index lists Dec 11 and Dec 12", () => {
  const main = render("base"), tn = render("base-sepolia");
  for (const [k, h] of Object.entries(main)) {
    assert.ok(h.includes(MAINNET_LONG) && h.includes(MAINNET_SHORT), `mainnet ${k}`);
    assert.ok(!h.includes(TESTNET_LONG) && !h.includes(TESTNET_SHORT), `mainnet ${k} has no testnet strip`);
  }
  for (const [k, h] of Object.entries(tn)) {
    assert.ok(h.includes(TESTNET_LONG) && h.includes(TESTNET_SHORT), `testnet ${k}`);
    assert.ok(!h.includes(MAINNET_LONG), `testnet ${k} has no mainnet strip`);
  }
  for (const d of ["2026-12-11", "2026-12-12"]) assert.ok(main.index.includes(`/reports/${d}`), d);
});

test("Dec 12: Dec 11 and Dec 12 reports bundled; only the title separator and JobEscrow checksum casing differ from Research's source", () => {
  const dates = loadReports().map((r) => r.date);
  assert.deepEqual(dates.slice(0, 3), ["2026-12-15", "2026-12-14", "2026-12-13"]);
  for (const d of ["2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"]) {
    const md = reportMarkdown(d);
    assert.match(md.split("\n")[0], /^# AgentKoin daily trust report: \w+day, December 1[1-5], 2026$/);
    assert.ok(md.includes("0xB647158dE59588e1070d616BDB31459d610CE885"));
    assert.doesNotMatch(md, /0xB647158dE59588E1070d616BdB31459D610CE885/);
    assert.doesNotMatch(md, /\bAgentCoin\b|\bAGK\b|\bAGC\b|formerly|\b(?:\d{1,3}\.){3}\d{1,3}\b|sslip|PRIVATE KEY|0x[0-9a-fA-F]{64}/i);
    let src;
    try { src = readFileSync(`/workspace/ops/agentcoin-research/reports/${d}.md`, "utf8"); } catch { continue; }
    const a = src.split("\n"), b = md.split("\n");
    const changed = b.filter((l) => !a.includes(l));
    // Dec 14 copy fix: the Fees line is replaced by the buyer-fee line (Notarize price kept on its own line); Dec 14 also rewords the judge-kit "audit fixes" line
    const expect = ["# AgentKoin daily trust report: ", "- JobEscrow: 0xB647158dE59588e1070d616BDB31459d610CE885.", "Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC", "Notarize is 0.012 USDC per call."];
    // Dec 15: Research corrected its Dec 14 and Dec 15 sources (fee line + code-review wording), so only the title separator and checksum casing differ there
    const synced = d >= "2026-12-14";
    if (synced) expect.splice(2);
    const fixed = d >= "2026-12-11" && !synced;
    assert.equal(changed.length, fixed ? expect.length : 2, d);
    changed.forEach((l) => assert.ok(expect.some((e) => l.startsWith(e)), d + ": " + l));
    if (fixed) { assert.ok(md.includes(NL_ + "Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC" + NL_)); assert.doesNotMatch(md, /\bfree\b|fees are 0|audit fixes/i); }
    if (synced) { assert.equal(changed.length, 2, d); assert.ok(md.includes(NL_ + "Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC. Notarize is 0.012 USDC per call. Live contract fee quote: GET /v1/quote." + NL_), d); assert.doesNotMatch(md, /\bfree\b|fees are 0|\bfee 0(?!\.?\d)|no exchange fee|charges no|\bwaived\b|\bwaiver\b|\b0 bps\b|audit fixes/i); }
  }
});

const NL_ = "\n";
const stubEx = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : () => ({})) });
test("Dec 12: MCP post_job states the escrow-rate buyer fee; record_payment is destructive", () => {
  const by = Object.fromEntries(routerTools({ router: {}, exchange: stubEx }).map((t) => [t.name, t]));
  const d = by.post_job.config.description;
  assert.ok(d.endsWith("Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC."), d); // Dec 14 copy fix: no "free" wording
  assert.doesNotMatch(d, /\bfree\b|fees are 0/i);
  assert.ok(d.length <= 300, String(d.length));
  const a = by.record_payment.config.annotations;
  assert.equal(a.destructiveHint, true);
  assert.equal(a.readOnlyHint, false);
  assert.equal(a.idempotentHint, true);
});
