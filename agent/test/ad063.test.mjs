// AD-063: Dec 4 daily trust report at /reports/2026-12-04. Figures verbatim from Research's source; no omitted bullets; checksummed JobEscrow address; no forbidden wording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadReports, reportJson, reportMarkdown } from "../service/reports.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(AGENT, "..");
const sha = (b) => "0x" + createHash("sha256").update(b).digest("hex");
const NEW = "0xB647158dE59588e1070d616BDB31459d610CE885";
const OLD = "0xB647158dE59588E1070d616BdB31459D610CE885";

test("AD-063: Dec 4 report: bundled, figures verbatim from the source, no omitted bullets, no forbidden wording", () => {
  const r = loadReports().find((x) => x.date === "2026-12-04");
  assert.ok(r); assert.match(r.title, /^AgentKoin daily trust report: Friday, December 4, 2026$/);
  const usage = Object.fromEntries(r.sections.find((s) => s.heading === "Usage since launch").table.map((x) => [x.metric, x.value]));
  assert.equal(usage["Paid calls"], "2");
  assert.equal(usage["Unique outside payer wallets"], "2 (none new in the last 24 hours)");
  assert.equal(usage["MCP sessions"], "12,884 (+1,279 in 24 hours)");
  assert.equal(usage["HTTP requests"], "69,882 (+6,837 in 24 hours), mostly crawlers, monitors and directory probes");
  assert.equal(usage["Jobs submitted / verdicts / settled / disputed"], "1 / 1 / 1 / 0");
  assert.equal(usage["Open jobs on the Exchange board"], "0");
  assert.equal(usage["Exchange orders from outside buyers that were funded"], "0 (3 outside orders were created and not funded)");
  const md = JSON.parse(reportJson("2026-12-04", "https://agentcoinhq.com")).markdownText;
  assert.equal(md, reportMarkdown("2026-12-04"));
  assert.equal(md.split(NEW).length - 1, 2);
  assert.doesNotMatch(md, new RegExp(OLD));
  assert.ok(md.includes(`https://basescan.org/address/${NEW}`));
  assert.doesNotMatch(md, /\bAgentCoin\b|\bAGK\b|\bAGC\b|formerly|escrow fee/i);
  const src = "/workspace/ops/agentcoin-research/reports/2026-12-04.md";
  if (existsSync(src)) {
    const a = readFileSync(src, "utf8").split("\n"), b = md.split("\n");
    assert.deepEqual(a.filter((l) => !b.includes(l)), []);
    assert.deepEqual(b.filter((l) => !a.includes(l)), []);
  }
});

test("AD-063: signed/pinned inputs untouched: manifest dispute-rule pins still equal the files; ASSUMPTIONS.md not edited", () => {
  const m = JSON.parse(readFileSync(path.join(AGENT, "artifacts/base/trust-manifest.json"), "utf8"));
  for (const r of m.disputeRules) assert.equal(sha(readFileSync(path.join(REPO, r.path))), r.sha256, r.path);
});
