// AD-068 M2b: the human pages for AgentKoin Done (/done, /done/review, /done/signoff/{id}, /done/app) and their assets.
// The rest of the site stays script-free (CSP script-src 'none'). Only these pages get script-src 'self': one module
// script and one stylesheet, both served from /done/assets on this origin. No inline script, no inline style, no third
// party origin. Everything a page shows that came from an agent or a request is escaped here or set with textContent.
import { readFileSync } from "node:fs";
import { appPage, approvalAppPage } from "./app-page.mjs";

export const DONE_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; worker-src 'self'";

export const DONE_PAGE_HEADERS = Object.freeze({
  "content-security-policy": DONE_PAGE_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cache-control": "no-store",
});

export const DONE_ASSETS = Object.freeze({
  "done.js": "text/javascript; charset=utf-8",
  "done-core.js": "text/javascript; charset=utf-8",
  "done.css": "text/css; charset=utf-8",
  // AD-081: the restyled landing page
  "done-landing.css": "text/css; charset=utf-8",
  // AD-079: the dashboard
  "done-app.js": "text/javascript; charset=utf-8",
  "done-rules.js": "text/javascript; charset=utf-8",
  "done-app.css": "text/css; charset=utf-8",
  "symbol.svg": "image/svg+xml",
  "symbol-on-dark.svg": "image/svg+xml",
  "sw.js": "text/javascript; charset=utf-8",
});
const assetCache = new Map();
/** Returns { body, type, headers } for /done/assets/{name}, or null. Files are read once, on first request. */
export function doneAsset(name) {
  if (!Object.hasOwn(DONE_ASSETS, name)) return null;
  let body = assetCache.get(name);
  if (!body) {
    body = readFileSync(new URL(`./assets/${name}`, import.meta.url));
    assetCache.set(name, body);
  }
  return { body, type: DONE_ASSETS[name], headers: { "x-content-type-options": "nosniff", "cache-control": "public, max-age=300", "cross-origin-resource-policy": "same-origin" } };
}

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
export function networkName(chainId) {
  return Number(chainId) === 8453 ? "Base" : Number(chainId) === 84532 ? "Base Sepolia (test network, no real money)" : `chain ${Number(chainId)}`;
}
const usdc = (base) => {
  if (base === null || base === undefined || !/^[0-9]+$/.test(String(base))) return "not stated";
  const b = BigInt(base);
  const whole = b / 1_000_000n;
  const frac = (b % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${frac ? "." + frac : ""} USDC`;
};
const when = (t) => (Number.isFinite(Number(t)) && Number(t) > 0 ? new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z").replace("T", " ") + " (UTC)" : "not stated");

/** AD-078: only the public explainer pages are indexable; app, review, sign-off and approval pages stay noindex. */
const INDEXABLE = new Set(["index", "quickstart"]);
function shell({ title, page, chainId, rpId, body, attrs = {} }) {
  const extra = Object.entries(attrs).map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
${INDEXABLE.has(page) ? "" : '<meta name="robots" content="noindex">\n'}<title>${esc(title)} · AgentKoin Done</title>
<link rel="stylesheet" href="/done/assets/done.css">
<script type="module" src="/done/assets/done.js"></script>
</head>
<body data-page="${esc(page)}" data-chain-id="${esc(chainId)}" data-rp-id="${esc(rpId)}"${extra}>
<a class="skip" href="#main">Skip to the main content</a>
<header class="top"><a class="brand" href="/done">AgentKoin Done</a><span class="net">${esc(networkName(chainId))}</span></header>
<main id="main" tabindex="-1">
${body}
</main>
<footer class="foot"><p>Signing happens in your wallet or passkey. This page never sees a private key. Scripts on this page come only from this site.</p></footer>
</body>
</html>
`;
}


// AD-081: the /done landing page. Same indexable text and links as before, dressed like the dashboard (dark, AgentKoin mark,
// orange primary button) plus a short picture of how a request flows. HTML and inline SVG only; no outside asset, no inline style.
const fi = (d) => `<svg class="fi" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const FLOW = [
  ["01", "Agent asks", "A tool call, an order or a payment, sent to Done before it runs.", fi('<rect x="4" y="5" width="16" height="12" rx="3"/><path d="M8 21h8M12 17v4M9 10h.01M15 10h.01"/>')],
  ["02", "Rule check", "Block rules first, then your allow and ask rules.", fi('<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/>')],
  ["03", "Yes at once, or you answer", "A covered request gets a yes. Anything else waits for your signed yes or no.", fi('<path d="M6 4v6c0 3 3 3 6 5M18 4v6c0 3-3 3-6 5M12 15v5"/><circle cx="6" cy="3.5" r="1.5"/><circle cx="18" cy="3.5" r="1.5"/>')],
  ["04", "Agent continues", "It reads the answer and carries on. No answer counts as No.", fi('<path d="M5 12h14M13 6l6 6-6 6"/>')],
];
function landingPage(c) {
  const { chainId, rpId } = c;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0E0F11">
<meta name="description" content="AgentKoin Done: permission slips and rules for what an agent may do. The agent asks, your rules answer at once or the request waits for your signed yes or no.">
<title>Permission slips for your agent · AgentKoin Done</title>
<link rel="icon" href="/done/assets/symbol.svg" type="image/svg+xml">
<link rel="stylesheet" href="/done/assets/done.css">
<link rel="stylesheet" href="/done/assets/done-landing.css">
<script type="module" src="/done/assets/done.js"></script>
</head>
<body class="lp" data-page="index" data-chain-id="${esc(chainId)}" data-rp-id="${esc(rpId)}">
<a class="skip" href="#main">Skip to the main content</a>
<header class="lp-top"><a class="lp-brand" href="/done"><img class="lp-logo" src="/done/assets/symbol-on-dark.svg" alt="" width="26" height="26">AgentKoin <span class="lp-prod">DONE</span></a><span class="lp-net"><i></i>${esc(networkName(chainId))}</span></header>
<main id="main" tabindex="-1" class="lp-main">
<section class="lp-hero">
<p class="lp-eyebrow">Permission slips</p>
<h1>Permission slips for your agent</h1>
<p class="lp-lead">Your agent asks before it spends. You read one plain sentence, sign it with your wallet or a passkey, and the agent gets a slip it must show every time it acts. You can stop any slip, or everything, at any time.</p>
<p class="lp-lead">Tool calls work the same way. Permissions you load (for example "Bash(git status*)") get a yes at once. A call no permission covers waits for your signed yes or no, and block rules always say no.</p>
<p class="lp-cta"><a class="lp-btn" href="/done/app">Open the dashboard: rules, requests, activity</a></p>
</section>
<section class="lp-flow" aria-labelledby="flow-h">
<h2 id="flow-h">How a request flows</h2>
<ol class="lp-steps">
${FLOW.map(([n, t, d, icon], i) => `<li class="lp-step${i === 2 ? " lp-fork" : ""}"><span class="lp-n">${n}</span><span class="lp-ic">${icon}</span><h3>${esc(t)}</h3><p>${esc(d)}</p>${i === 2 ? '<span class="lp-outs"><b class="lp-yes">Auto yes</b><b class="lp-ask">Your prompt</b></span>' : ""}</li>`).join("\n")}
</ol>
</section>
<section class="lp-links" aria-labelledby="more-h">
<h2 id="more-h">Docs and endpoints</h2>
<ul class="links lp-grid">
<li><a href="/done/quickstart">Quickstart: hooks for Claude Code, the OpenAI Agents SDK and x402 clients</a></li>
<li><a href="/done/v1">For agents: the Done API index</a></li>
<li><a href="/done/mcp">Done-only MCP endpoint (POST, streamable HTTP)</a></li>
<li><a href="/done/v1/revocations.json">Public list of stopped slips (signed)</a></li>
</ul>
</section>
</main>
<footer class="foot lp-foot"><p>Signing happens in your wallet or passkey. This page never sees a private key. Scripts on this page come only from this site.</p></footer>
</body>
</html>
`;
}

const noscript = `<noscript><p class="warn">Signing needs JavaScript from this site. Nothing loads from any other site.</p></noscript>`;
const status = `<div id="status" class="status" role="status" aria-live="polite"></div>
<div id="error" class="error" role="alert" tabindex="-1" hidden></div>`;
const signerChoice = (name, legend) => `<fieldset class="choice">
<legend>${esc(legend)}</legend>
<label class="opt"><input type="radio" name="${name}" value="wallet" checked> My wallet</label>
<label class="opt"><input type="radio" name="${name}" value="passkey"> A passkey on this device</label>
</fieldset>`;

const PAGES = {
  index: (c) => landingPage(c),
  review: (c) =>
    shell({
      ...c, title: "Review a permission slip", page: "review",
      body: `<h1>Review a permission slip</h1>
${noscript}
<p id="loading">Reading the draft your agent sent…</p>
${status}
<section id="slip" hidden aria-labelledby="slip-h">
<h2 id="slip-h">What you are allowing</h2>
<p id="sentence" class="sentence"></p>
<dl id="facts" class="facts"></dl>
<p class="agent-note">Your agent described the task as: <q id="intent"></q></p>
</section>
<section id="sign" hidden aria-labelledby="sign-h">
<h2 id="sign-h">Sign or decline</h2>
<form id="sign-form" novalidate>
${signerChoice("signer", "Sign with")}
<label class="check"><input type="checkbox" id="keep" name="keep"> Keep a copy here so I can see it and stop it later</label>
<div class="actions">
<button type="submit" id="approve" class="primary">Sign and send to my agent</button>
<button type="button" id="decline" class="secondary">Decline</button>
</div>
</form>
</section>
<section id="done" hidden aria-labelledby="done-h"><h2 id="done-h">Sent</h2><p id="done-text"></p><p><a href="/done/app">See my slips</a></p></section>`,
    }),
};

/** Server-rendered sign-off card. card is the DoneService _card output (full); every value is escaped. */
function signoffPage(c, card) {
  const pending = card.state === "pending";
  const cs = card.checkerSummary ?? {};
  return shell({
    ...c, title: "Sign off on finished work", page: "signoff",
    attrs: { "signoff-id": card.signoffId, signer: card.decide?.signer ?? "" },
    body: `<h1>Sign off on finished work</h1>
${noscript}
<section aria-labelledby="card-h">
<h2 id="card-h">What your agent finished</h2>
<dl class="facts">
<dt>Status</dt><dd id="card-state">${esc(card.state)}</dd>
<dt>Amount for this order</dt><dd>${esc(usdc(card.amount))}</dd>
<dt>Checks</dt><dd>${esc(cs.pass ?? 0)} passed, ${esc(cs.fail ?? 0)} failed, ${esc(cs.pending ?? 0)} waiting, ${esc(cs.skip ?? 0)} skipped</dd>
<dt>Order</dt><dd>${esc(card.orderId ?? "none")}</dd>
<dt>Asked at</dt><dd>${esc(when(card.requestedAt))}</dd>
<dt>Answer by</dt><dd>${esc(when(card.expiresAt))}. No answer counts as reject.</dd>
<dt>Slip</dt><dd><code>${esc(card.mandateId)}</code></dd>
</dl>
<p class="agent-note">Your agent says:</p>
<blockquote id="agent-says">${esc(card.agentSays || "(nothing)")}</blockquote>
${card.signoff ? `<p>Decided: <strong>${esc(card.signoff.decision)}</strong>${card.payoutBps !== undefined ? ` (${esc(Number(card.payoutBps) / 100)}% of the order)` : ""}.</p>` : ""}
</section>
${status}
${pending ? `<section id="decide" aria-labelledby="decide-h">
<h2 id="decide-h">Your decision</h2>
<form id="decide-form" novalidate>
<fieldset class="choice">
<legend>Decision</legend>
<label class="opt"><input type="radio" name="decision" value="approve" checked> Approve: the work is done</label>
<label class="opt"><input type="radio" name="decision" value="partial"> Partly done: pay part of it</label>
<label class="opt"><input type="radio" name="decision" value="reject"> Reject: not done</label>
</fieldset>
<label for="percent">Percent to pay if partly done (1 to 99)</label>
<input id="percent" name="percent" type="number" inputmode="numeric" min="1" max="99" step="1" value="50">
<label for="note">Note for your agent (optional, up to 500 characters)</label>
<textarea id="note" name="note" maxlength="500" rows="3"></textarea>
${signerChoice("signer", "Sign with")}
<div class="actions"><button type="submit" class="primary">Sign my decision</button></div>
</form>
</section>` : ""}`,
  });
}

/** AD-078: /done/quickstart, rendered from the same markdown served at /done/quickstart.md (headings, paragraphs, lists, code). */
export function markdownToHtml(md) {
  const out = [];
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  const inline = (t) => esc(t).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+|\/[^)\s]*)\)/g, (_m, a, h) => `<a href="${h}">${a}</a>`);
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.startsWith("```")) {
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`);
      continue;
    }
    let m;
    if ((m = /^(#{1,4}) (.*)$/.exec(l))) {
      const n = Math.min(4, m[1].length + (m[1].length === 1 ? 0 : 0));
      out.push(`<h${n}>${inline(m[2])}</h${n}>`);
      i++;
      continue;
    }
    if (/^\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const body = rows.filter((r) => !/^\|[\s|:-]+\|$/.test(r));
      out.push(`<table>${body.map((r, k) => `<tr>${cells(r).map((c) => (k === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`)).join("")}</tr>`).join("")}</table>`);
      continue;
    }
    if (/^(- |\d+\. )/.test(l)) {
      const ordered = /^\d+\. /.test(l);
      const items = [];
      while (i < lines.length && /^(- |\d+\. |  \S)/.test(lines[i])) {
        if (/^  \S/.test(lines[i]) && items.length) items[items.length - 1] += " " + lines[i].trim();
        else items.push(lines[i].replace(/^(- |\d+\. )/, ""));
        i++;
      }
      out.push(`<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</${ordered ? "ol" : "ul"}>`);
      continue;
    }
    if (l.startsWith("> ")) {
      const buf = [];
      while (i < lines.length && lines[i].startsWith("> ")) buf.push(lines[i++].slice(2));
      out.push(`<blockquote>${inline(buf.join(" "))}</blockquote>`);
      continue;
    }
    if (!l.trim()) {
      i++;
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4} |```|\||- |\d+\. |> )/.test(lines[i])) buf.push(lines[i++]);
    out.push(`<p>${inline(buf.join(" "))}</p>`);
  }
  return out.join("\n");
}
let quickstartMd = null;
/** The quickstart markdown for this network (testnet or Base mainnet URLs first). */
export function quickstartMarkdown(chainId) {
  quickstartMd ??= readFileSync(new URL("./QUICKSTART.md", import.meta.url), "utf8");
  return quickstartMd;
}
function quickstartPage(c) {
  const html = markdownToHtml(quickstartMarkdown(c.chainId)).replace(/^<h1>[^<]*<\/h1>\n?/, "");
  return shell({ ...c, title: "Quickstart", page: "quickstart", body: `<h1>AgentKoin Done quickstart</h1>\n<p><a href="/done/quickstart.md">This page as markdown</a></p>\n<article class="doc">\n${html}\n</article>` });
}

/** Renders a page. name: index | review | app | signoff | approval | quickstart. c: { chainId, rpId }. */
export function donePage(name, c, card) {
  if (name === "signoff") return signoffPage(c, card);
  if (name === "approval") return approvalAppPage(c, card);
  if (name === "app") return appPage(c);
  if (name === "quickstart") return quickstartPage(c);
  const f = PAGES[name];
  return f ? f(c) : null;
}
