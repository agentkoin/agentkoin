// AD-070: Dec 5 daily trust report at /reports/2026-12-05. Figures verbatim from Research's source; only the fees bullet uses the approved wording (no "escrow is free"); checksummed JobEscrow address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { loadReports, reportJson, reportMarkdown, reportHtml } from "../service/reports.mjs";

const NEW = "0xB647158dE59588e1070d616BDB31459d610CE885";
const OLD = "0xB647158dE59588E1070d616BdB31459D610CE885";
const OLD_FEES = "- Fees: escrow is free (protocol fee 0, evaluator fee 0). The Exchange fee is 0.6% on escrow orders and 0.8% on direct orders, with a 0.05 USDC minimum, and a new buyer's first order is free. Notarize costs 0.012 USDC per call.";
const NEW_FEES = "- Fees: Escrow contract fees are 0 (protocol and evaluator). Exchange fees apply: 0.6% escrow mode, 0.8% direct, 0.05 USDC minimum; a new buyer wallet's first funded order is free. Notarize costs 0.012 USDC per call.";

test("AD-070: Dec 5 report: figures verbatim, fees bullet reworded, no forbidden wording", () => {
  const r = loadReports().find((x) => x.date === "2026-12-05");
  assert.ok(r); assert.match(r.title, /^AgentKoin daily trust report: Saturday, December 5, 2026$/);
  assert.ok(loadReports().some((x) => x.date === "2026-12-05")); // AD-082: Dec 6 is now newest
  const usage = Object.fromEntries(r.sections.find((s) => s.heading === "Usage since launch").table.map((x) => [x.metric, x.value]));
  assert.equal(usage["Unique outside payer wallets"], "2 (none new in the last 24 hours)");
  assert.equal(usage["Internal (STOS) payer wallets"], "0");
  assert.equal(usage["Paid calls"], "2");
  assert.equal(usage["Escrow jobs on-chain"], "2 (both funded through Notarize)");
  assert.equal(usage["Jobs submitted / verdicts / settled / disputed"], "1 / 1 / 1 / 0");
  assert.equal(usage["Exchange orders from outside buyers that were funded"], "0 (3 outside orders were created and not funded)");
  assert.equal(usage["Outside evaluators active on mainnet"], "0");
  assert.equal(usage["Paid calls today (so far)"], "0");
  assert.equal(usage["Requests turned away by rate or spending caps"], "26 in the last 24 hours (0 the day before); breakdown by cap type is being added");
  assert.equal(usage["MCP sessions"], "14,109 (+1,225 in 24 hours)");
  assert.equal(usage["HTTP requests"], "78,836 (+8,954 in 24 hours), mostly crawlers, monitors and directory probes");
  const md = reportMarkdown("2026-12-05");
  assert.equal(JSON.parse(reportJson("2026-12-05", "https://agentcoinhq.com")).markdownText, md);
  assert.ok(md.includes("Views so far: 3; orders finished through it: 0."));
  assert.ok(md.includes("npm @agentkoin/judge-kit 0.1.7-mainnet"));
  assert.equal(md.split(NEW).length - 1, 2);
  assert.doesNotMatch(md, new RegExp(OLD));
  assert.ok(md.includes(NEW_FEES)); assert.ok(!md.includes(OLD_FEES));
  const html = reportHtml("2026-12-05", { base: "https://agentcoinhq.com", version: "x" });
  for (const t of [md, html]) {
    assert.doesNotMatch(t.replaceAll("stos-technologies/agentcoin", "stos-technologies/<repo>"), /\bAgentCoin\b|\bAGK\b|\bAGC\b|formerly|escrow fee|escrow is free/i);
  }
  const src = "/workspace/ops/agentcoin-research/reports/2026-12-05.md";
  if (existsSync(src)) {
    const a = readFileSync(src, "utf8").split("\n"), b = md.split("\n");
    assert.equal(a.length, b.length);
    assert.deepEqual(a.filter((l) => !b.includes(l)), [OLD_FEES]);
    assert.deepEqual(b.filter((l) => !a.includes(l)), [NEW_FEES]);
  }
});
