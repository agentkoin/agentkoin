// AD-056c: home-page status line (testnet-appropriate source + exact netCopy rewrite) and JobEscrow checksum casing on the four daily reports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { netCopy } from "../lib/network.mjs";
import { landingHtml } from "../service/landing.mjs";
import { loadReports, reportMarkdown, reportHtml, reportJson } from "../service/reports.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TESTNET_LINE = "Public beta on Base Sepolia testnet. Unaudited. No token.";
const MAINNET_LINE = "Live on Base mainnet. Capped, unaudited beta. No token.";
const OLD = "0xB647158dE59588E1070d616BdB31459D610CE885";
const NEW = "0xB647158dE59588e1070d616BDB31459d610CE885";
const OLD_FEES = "- Fees: escrow is free (protocol fee 0, evaluator fee 0). The Exchange fee is 0.6% on escrow orders and 0.8% on direct orders, with a 0.05 USDC minimum, and a new buyer's first order is free. Notarize costs 0.012 USDC per call.";
const NEW_FEES = "- Fees: Escrow contract fees are 0 (protocol and evaluator). Exchange fees apply: 0.6% escrow mode, 0.8% direct, 0.05 USDC minimum; a new buyer wallet's first funded order is free. Notarize costs 0.012 USDC per call.";
const OLD_FEES_1206 = "- Fees: Escrow contract fees are 0 (protocol and evaluator). Exchange fees apply: 0.6% on escrow orders and 0.8% on direct orders, with a 0.05 USDC minimum, and a new buyer's first order is free. Notarize costs 0.012 USDC per call.";
const DONE_SRC_1206 = "- AgentKoin Done (agentcoinhq.com/done): permission slips for agents, now on Base mainnet. Your agent asks before it spends or runs a tool. You approve with one signature, and you can stop one slip or all of them at any time. Dashboard redesigned; landing page restyled."; // AD-082r
const DONE_NEW_1206 = "- AgentKoin Done (agentcoinhq.com/done): an agent requests approval before it pays or runs a tool. Requests that match the owner's saved rules are approved automatically; others wait for the owner's yes while the agent continues other work. Approvals can be revoked at any time.";
const OMITTED = {
  "2026-11-30": [OLD_FEES, "- The former name and ticker are gone from the live site. A crawl of 75 pages found 0 hits."],
  "2026-12-01": [OLD_FEES],
  "2026-12-02": [OLD_FEES, "- This report page is not yet published on agentcoinhq.com/reports."],
  "2026-12-03": [OLD_FEES, "- Some site links to /trust return 404; a fix is queued."],
  "2026-12-04": [OLD_FEES],
  "2026-12-05": [OLD_FEES],
  "2026-12-06": ["- JobEscrow: 0xB647158dE59588E1070d616BdB31459D610CE885. Owner is the STOS Safe (2 of 3 owners).", OLD_FEES_1206, DONE_SRC_1206, "Check it yourself: https://agentcoinhq.com/v1/stats · https://basescan.org/address/0xB647158dE59588E1070d616BdB31459D610CE885 · https://agentcoinhq.com/risks"], // AD-082: source fees variant + unchecksummed address
};
const ADDED = { // AD-069: the approved fees rewording on all five reports
  "2026-11-30": [NEW_FEES],
  "2026-12-01": [NEW_FEES],
  "2026-12-02": [NEW_FEES],
  "2026-12-03": [NEW_FEES],
  "2026-12-04": [NEW_FEES],
  "2026-12-05": [NEW_FEES], // AD-070
  "2026-12-06": ["- JobEscrow: 0xB647158dE59588e1070d616BDB31459d610CE885. Owner is the STOS Safe (2 of 3 owners).", NEW_FEES, DONE_NEW_1206, "Check it yourself: https://agentcoinhq.com/v1/stats · https://basescan.org/address/0xB647158dE59588e1070d616BDB31459d610CE885 · https://agentcoinhq.com/risks"], // AD-082
};

test("AD-056c: testnet home status line is testnet-appropriate; netCopy rewrites it exactly on mainnet", () => {
  const html = landingHtml({ links: { llms: "https://agentcoinhq.com/llms.txt" }, version: "x", alt: "a" });
  assert.ok(html.includes(`<p class="status">${TESTNET_LINE}</p>`));
  assert.doesNotMatch(html, /mainnet coming|Live on Base mainnet/);
  assert.equal(netCopy(TESTNET_LINE, true), TESTNET_LINE);
  assert.equal(netCopy(TESTNET_LINE, false), MAINNET_LINE);
  assert.doesNotMatch(netCopy(html, false), /mainnet coming|Public beta on Base,/);
  assert.ok(netCopy(html, false).includes(`<p class="status">${MAINNET_LINE}</p>`));
  assert.doesNotMatch(MAINNET_LINE, /50 USDC|500 USDC/);
});

test("AD-056c: five reports use the checksummed JobEscrow address; only the prior omitted bullets and the approved fees rewording on Dec 3–4 differ from Research's source", () => {
  const dates = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"];
  assert.deepEqual(loadReports().map((r) => r.date), [...dates, "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14"].reverse()); // Dec 11–12 (no Check-it-yourself line) are covered in dec12-stage.test.mjs
  for (const d of dates) {
    const md = reportMarkdown(d);
    assert.equal(md.split(NEW).length - 1, 2, d);
    assert.doesNotMatch(md, new RegExp(OLD));
    assert.ok(md.includes(`https://basescan.org/address/${NEW}`));
    const srcPath = `/workspace/ops/agentcoin-research/reports/${d}.md`;
    if (existsSync(srcPath)) {
      const a = readFileSync(srcPath, "utf8").split("\n");
      const b = md.split("\n");
      assert.deepEqual(a.filter((l) => !b.includes(l)), OMITTED[d], d);
      assert.deepEqual(b.filter((l) => !a.includes(l)), ADDED[d], d);
    }
    const h = reportHtml(d, { base: "https://agentcoinhq.com", version: "x" });
    assert.ok(h.includes(NEW));
    assert.doesNotMatch(h, new RegExp(OLD));
    const j = JSON.parse(reportJson(d, "https://agentcoinhq.com"));
    assert.ok(j.links.includes(`https://basescan.org/address/${NEW}`));
  }
});
