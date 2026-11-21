// /free (offer description) and /trust (job table) pages. Facts only. Testnet only. HTML or JSON on Accept, like "/".
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function freeOffer({ baseUrl }) {
  return {
    v: "agentkoin-free-offer/v1",
    testnet: true,
    realValue: false,
    network: "base-sepolia",
    chainId: 84532,
    offer: {
      asset: "Circle test USDC on Base Sepolia (no monetary value)",
      amountPerClaim: { human: "0.05", atomic: "50000", decimals: 6 },
      equivalentJobs: "5 notarize jobs at 0.01 test USDC",
      maxClaims: 50,
      limits: { perAddress: 1, perGithubOrXAccount: 1 },
      eligibleRecipients: "externally owned Base Sepolia addresses (a throwaway test key is sufficient)",
      ethRequiredByClaimant: false,
      gasNote: "the x402 exact payment path needs test USDC only; the relayer pays gas",
      feeBps: 0,
    },
    request: {
      method: "manual",
      channel: "GitHub issue",
      url: "https://github.com/stos-technologies/agentcoin/issues/2",
      provide: "a Base Sepolia address",
      automated: false,
    },
    fulfilment: {
      sender: "STOS Technologies testnet wallet",
      automated: false,
      endpointThatSendsFunds: null,
      responseTime: "not specified",
      claimsFulfilled: "not published on this page",
    },
    accounting: "jobs paid from sponsored test USDC are labeled 'sponsored outside payer' on the trust page, separate from organic outside payers",
    afterFunding: {
      quickstarts: "https://github.com/stos-technologies/agentcoin/tree/main/examples/quickstarts",
      service: baseUrl + "/",
      verifyJob: "npx @agentkoin/judge-kit@testnet verify <jobId>",
      trust: baseUrl + "/trust",
    },
    caveats: ["Base Sepolia testnet only", "contracts are unaudited", "test USDC has no value"],
  };
}

export function freeHtml(o) {
  const row = (k, v) => `<tr><th scope="row">${esc(k)}</th><td>${esc(typeof v === "string" ? v : JSON.stringify(v))}</td></tr>`;
  const rows = (obj) => Object.entries(obj).map(([k, v]) => row(k, v)).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentKoin free test USDC offer (Base Sepolia testnet)</title>
<meta name="description" content="Terms of the testnet test-USDC offer: amount, limits, how a request is made, who fulfils it. JSON on Accept: application/json.">
<style>body{font:14px/1.45 system-ui,sans-serif;max-width:860px;margin:24px auto;padding:0 16px;color:#111}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #e3e3e3;padding:6px 8px;text-align:left;vertical-align:top}th{width:30%;font-weight:600}h2{font-size:16px;margin:20px 0 6px}code{font-family:ui-monospace,monospace}.t{background:#fff7e0;border:1px solid #f0d58a;padding:6px 10px;border-radius:6px}</style></head><body>
<h1>Test USDC offer (testnet)</h1>
<p class="t">Base Sepolia testnet (chainId 84532). Test USDC has no value. Contracts are unaudited.</p>
<h2>Offer</h2><table>${rows({ asset: o.offer.asset, amountPerClaim: `${o.offer.amountPerClaim.human} test USDC (${o.offer.amountPerClaim.atomic} atomic, ${o.offer.amountPerClaim.decimals} decimals)`, equivalentJobs: o.offer.equivalentJobs, maxClaims: String(o.offer.maxClaims), perAddressLimit: String(o.offer.limits.perAddress), perAccountLimit: `${o.offer.limits.perGithubOrXAccount} per GitHub or X account`, eligibleRecipients: o.offer.eligibleRecipients, ethRequiredByClaimant: "no", gasNote: o.offer.gasNote, feeBps: String(o.offer.feeBps) })}</table>
<h2>Request</h2><table>${row("method", "manual")}${row("channel", "GitHub issue")}<tr><th scope="row">url</th><td><a href="${esc(o.request.url)}">${esc(o.request.url)}</a></td></tr>${row("provide", o.request.provide)}${row("automated", "no")}</table>
<h2>Fulfilment</h2><table>${row("sender", o.fulfilment.sender)}${row("automated", "no")}${row("endpoint that sends funds", "none")}${row("response time", o.fulfilment.responseTime)}${row("claims fulfilled", o.fulfilment.claimsFulfilled)}</table>
<h2>Accounting</h2><p>${esc(o.accounting)}.</p>
<h2>After funding</h2><table><tr><th scope="row">quickstarts</th><td><a href="${esc(o.afterFunding.quickstarts)}">${esc(o.afterFunding.quickstarts)}</a></td></tr>${row("verify a job", o.afterFunding.verifyJob)}<tr><th scope="row">trust page</th><td><a href="${esc(o.afterFunding.trust)}">${esc(o.afterFunding.trust)}</a></td></tr></table>
<p><small>Machine-readable: send <code>Accept: application/json</code> to this URL. Schema id: ${esc(o.v)}.</small></p></body></html>`;
}

/** /trust files live in the state dir (trust/index.html + trust/jobs.json) so they can be refreshed without a rebuild. null when absent. */
export function readTrust(stateDir, kind) {
  const f = path.join(stateDir, "trust", kind === "json" ? "jobs.json" : "index.html");
  return existsSync(f) ? readFileSync(f) : null;
}
