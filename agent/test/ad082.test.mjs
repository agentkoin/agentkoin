// AD-082: Dec 6 daily trust report at /reports/2026-12-06. Figures verbatim from Research's source; the fees bullet uses the approved line used on the Dec 3-5 pages; JobEscrow address in checksum casing (Dec 3 precedent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { loadReports, reportJson, reportMarkdown, reportHtml, reportsIndexJson } from "../service/reports.mjs";

const NEW = "0xB647158dE59588e1070d616BDB31459d610CE885";
const OLD = "0xB647158dE59588E1070d616BdB31459D610CE885";
const SRC_FEES = "- Fees: Escrow contract fees are 0 (protocol and evaluator). Exchange fees apply: 0.6% on escrow orders and 0.8% on direct orders, with a 0.05 USDC minimum, and a new buyer's first order is free. Notarize costs 0.012 USDC per call.";
const DONE_NEW = "- AgentKoin Done (agentcoinhq.com/done): an agent requests approval before it pays or runs a tool. Requests that match the owner's saved rules are approved automatically; others wait for the owner's yes while the agent continues other work. Approvals can be revoked at any time."; // AD-082r
const NEW_FEES = "- Fees: Escrow contract fees are 0 (protocol and evaluator). Exchange fees apply: 0.6% escrow mode, 0.8% direct, 0.05 USDC minimum; a new buyer wallet's first funded order is free. Notarize costs 0.012 USDC per call.";

test("AD-082: Dec 6 report: newest, figures verbatim, approved fees line, checksummed address, no forbidden wording", () => {
  const r = loadReports().find((x) => x.date === "2026-12-06"); // later reports exist (Dec 11-13)
  assert.equal(r.date, "2026-12-06");
  assert.match(r.title, /^AgentKoin daily trust report: Sunday, December 6, 2026$/);
  const usage = Object.fromEntries(r.sections.find((s) => s.heading === "Usage since launch").table.map((x) => [x.metric, x.value]));
  assert.equal(usage["Unique outside payer wallets"], "2 (none new in the last 24 hours)");
  assert.equal(usage["Internal (STOS) payer wallets"], "0");
  assert.equal(usage["Paid calls"], "2");
  assert.equal(usage["Escrow jobs on-chain"], "2 (both funded through Notarize)");
  assert.equal(usage["Jobs submitted / verdicts / settled / disputed"], "1 / 1 / 1 / 0");
  assert.equal(usage["Exchange orders from outside buyers that were funded"], "0 (3 outside orders were created and not funded)");
  assert.equal(usage["Outside evaluators active on mainnet"], "0");
  assert.equal(usage["Paid calls today (so far)"], "0");
  assert.equal(usage["Requests turned away by rate or spending caps"], "264 in the last 24 hours (26 the day before; 290 total). Cause not yet broken down");
  assert.equal(usage["MCP sessions"], "15,328 (+1,219 in 24 hours)");
  assert.equal(usage["HTTP requests"], "105,295 (+26,459 in 24 hours), mostly crawlers, monitors and directory probes");
  const md = reportMarkdown("2026-12-06");
  assert.equal(JSON.parse(reportJson("2026-12-06", "https://agentcoinhq.com")).markdownText, md);
  assert.equal(md.split(NEW).length - 1, 2);
  assert.doesNotMatch(md, new RegExp(OLD));
  assert.ok(md.includes(NEW_FEES)); assert.ok(!md.includes(SRC_FEES));
  assert.ok(md.includes(DONE_NEW)); assert.doesNotMatch(md, /Your agent asks|one signature/); // AD-082r
  const idx = JSON.parse(reportsIndexJson("https://agentcoinhq.com"));
  assert.ok(idx.reports.some((x) => x.date === "2026-12-06")); assert.equal(idx.count, 10); // newest is now 2026-12-13
  const html = reportHtml("2026-12-06", { base: "https://agentcoinhq.com", version: "x" });
  for (const t of [md, html]) {
    assert.doesNotMatch(t.replaceAll("stos-technologies/agentcoin", "stos-technologies/<repo>"), /\bAgentCoin\b|\bAGK\b|\bAGC\b|formerly|escrow fee|escrow is free/i);
    assert.doesNotMatch(t.replace(/unaudited|No contract audit has been done/g, ""), /\baudit(ed)?\b|guarantee|\bearnings?\b/i);
  }
  const src = "/workspace/ops/agentcoin-research/reports/2026-12-06.md";
  if (existsSync(src)) {
    const a = readFileSync(src, "utf8").split("\n"), b = md.split("\n");
    assert.equal(a.length, b.length);
    assert.equal(a.filter((l) => !b.includes(l)).length, 4); // AD-082r: + Done line
    assert.deepEqual(b.filter((l) => !a.includes(l)), [`- JobEscrow: ${NEW}. Owner is the STOS Safe (2 of 3 owners).`, NEW_FEES, DONE_NEW, `Check it yourself: https://agentcoinhq.com/v1/stats · https://basescan.org/address/${NEW} · https://agentcoinhq.com/risks`]);
  }
});
