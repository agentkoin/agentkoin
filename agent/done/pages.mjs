// AD-068 M2b: the human pages for AgentKoin Done (/done, /done/review, /done/signoff/{id}, /done/app) and their assets.
// The rest of the site stays script-free (CSP script-src 'none'). Only these pages get script-src 'self': one module
// script and one stylesheet, both served from /done/assets on this origin. No inline script, no inline style, no third
// party origin. Everything a page shows that came from an agent or a request is escaped here or set with textContent.
import { readFileSync } from "node:fs";

export const DONE_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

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

const noscript = `<noscript><p class="warn">Signing needs JavaScript from this site. Nothing loads from any other site.</p></noscript>`;
const status = `<div id="status" class="status" role="status" aria-live="polite"></div>
<div id="error" class="error" role="alert" tabindex="-1" hidden></div>`;
const signerChoice = (name, legend) => `<fieldset class="choice">
<legend>${esc(legend)}</legend>
<label class="opt"><input type="radio" name="${name}" value="wallet" checked> My wallet</label>
<label class="opt"><input type="radio" name="${name}" value="passkey"> A passkey on this device</label>
</fieldset>`;

const PAGES = {
  index: (c) =>
    shell({
      ...c, title: "Permission slips for your agent", page: "index",
      body: `<h1>Permission slips for your agent</h1>
<p>Your agent asks before it spends. You read one plain sentence, sign it with your wallet or a passkey, and the agent gets a slip it must show every time it acts. You can stop any slip, or everything, at any time.</p>
<p>Tool calls work the same way. Permissions you load (for example "Bash(git status*)") get a yes at once. A call no permission covers waits for your signed yes or no, and block rules always say no.</p>
<ul class="links">
<li><a class="button" href="/done/app">See my slips and sign-offs</a></li>
<li><a href="/done/quickstart">Quickstart: hooks for Claude Code, the OpenAI Agents SDK and x402 clients</a></li>
<li><a href="/done/v1">For agents: the Done API index</a></li>
<li><a href="/done/mcp">Done-only MCP endpoint (POST, streamable HTTP)</a></li>
<li><a href="/done/v1/revocations.json">Public list of stopped slips (signed)</a></li>
</ul>`,
    }),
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
  app: (c) =>
    shell({
      ...c, title: "My slips and sign-offs", page: "app",
      body: `<h1>My slips and sign-offs</h1>
${noscript}
${status}
<section id="signin" aria-labelledby="signin-h">
<h2 id="signin-h">Sign in</h2>
<p>Sign in with the wallet or passkey you used to sign your slips. Signing in moves no money and lasts 30 minutes.</p>
<div class="actions">
<button type="button" id="signin-wallet" class="primary">Sign in with my wallet</button>
<button type="button" id="signin-passkey" class="secondary">Sign in with a passkey</button>
</div>
</section>
<section id="dash" hidden aria-labelledby="dash-h">
<h2 id="dash-h" class="sr-only">Overview</h2>
<p>Signed in as <code id="who"></code>. <button type="button" id="signout" class="link">Sign out</button></p>
<section aria-labelledby="needs-h"><h3 id="needs-h">Needs you</h3><ul id="needs" class="items"></ul><p id="needs-empty" hidden>Nothing is waiting for you.</p></section>
<section aria-labelledby="slips-h"><h3 id="slips-h">Slips you kept a copy of</h3><ul id="slips" class="items"></ul><p id="slips-empty" hidden>No kept slips. Tick "Keep a copy" when you sign one.</p></section>
<section aria-labelledby="ask-h"><h3 id="ask-h">Your agents are asking</h3><ul id="asks" class="items"></ul><p id="asks-empty" hidden>No open questions from your agents.</p></section>
<section aria-labelledby="rules-h">
<h3 id="rules-h">Loaded permissions</h3>
<p>When a loaded permission covers a request, your agent gets a yes at once and keeps working. Anything not covered comes to you first. Block rules always say no.</p>
<ul id="rules" class="items"></ul><p id="rules-empty" hidden>No permissions loaded yet.</p>
<form id="rules-form" novalidate>
<label for="rules-json">Permissions to load (replaces the current set; one signature)</label>
<textarea id="rules-json" name="rules" rows="10" spellcheck="false" aria-describedby="rules-help"></textarea>
<p id="rules-help" class="agent-note">A JSON list. Each rule: id, effect ("allow" or "block"), agent (address or "*"), and optional maxPerOrder and maxTotal (USDC base units, 1000000 = 1 USDC), sellers (addresses), categories, actions, notBefore, expiresAt (unix seconds; required for allow), hoursUtc ([from, to]).</p>
<div class="actions"><button type="button" id="rules-example" class="secondary">Fill in an example</button><button type="submit" class="primary">Sign and load these permissions</button></div>
</form>
</section>
<section aria-labelledby="auto-h"><h3 id="auto-h">Said yes for you</h3><ul id="auto" class="items"></ul><p id="auto-empty" hidden>Nothing approved automatically yet.</p></section>
<section aria-labelledby="recent-h"><h3 id="recent-h">Recent decisions</h3><ul id="recent" class="items"></ul><p id="recent-empty" hidden>No decisions yet.</p></section>
<section class="danger" aria-labelledby="stop-h">
<h3 id="stop-h">Stop everything</h3>
<p>Stops every slip you signed before now, including ones not listed here. Agents see it on their next check, and the public list updates within a minute.</p>
<button type="button" id="stop-all" class="danger-button">Stop everything</button>
<button type="button" id="stop-all-confirm" class="danger-button" hidden>Yes, sign to stop everything</button>
</section>
</section>`,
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

/** AD-078: server-rendered approval card for one pending (or decided) tool call. a is the DoneService _approvalView output. */
function approvalPage(c, a) {
  const pending = a.state === "pending";
  const act = a.action ?? {};
  const tool = act.type === "tool-call";
  return shell({
    ...c, title: "Approve a request from your agent", page: "approval",
    attrs: { "approval-id": a.approvalId, signer: a.principal ?? "" },
    body: `<h1>Approve a request from your agent</h1>
${noscript}
<section aria-labelledby="ask-h">
<h2 id="ask-h">What your agent wants to do</h2>
<dl class="facts">
<dt>Status</dt><dd id="approval-state">${esc(a.state)}</dd>
${tool ? `<dt>Tool</dt><dd><code>${esc(act.tool)}</code></dd>
<dt>Agent app</dt><dd>${esc(act.host ?? "not stated")}</dd>
<dt>Details</dt><dd><pre class="subject">${esc(act.subject ?? "(not sent; only a hash of the input)")}</pre></dd>
${act.argsHash ? `<dt>Input hash</dt><dd><code>${esc(act.argsHash)}</code></dd>` : ""}` : `<dt>Action</dt><dd>${esc(act.type)}</dd><dt>Amount</dt><dd>${esc(usdc(act.amount))}</dd>`}
<dt>Agent</dt><dd><code>${esc(a.agent)}</code></dd>
<dt>Asked at</dt><dd>${esc(when(a.requestedAt))}</dd>
<dt>Answer by</dt><dd>${esc(when(a.expiresAt))}. No answer counts as no.</dd>
<dt>Why it needs you</dt><dd>${esc((a.reasons ?? []).join(", ") || "no loaded permission covers it")}</dd>
</dl>
${act.summary ? `<p class="agent-note">Your agent says:</p><blockquote>${esc(act.summary)}</blockquote>` : ""}
${!pending && a.signedDecision ? `<p>Decided: <strong>${esc(a.decision)}</strong>.</p>` : ""}
</section>
${status}
${pending && tool ? `<section id="decide" aria-labelledby="decide-h">
<h2 id="decide-h">Your answer</h2>
<form id="approval-form" novalidate>
<fieldset class="choice">
<legend>Answer</legend>
<label class="opt"><input type="radio" name="decision" value="approve" checked> Yes, once</label>
<label class="opt"><input type="radio" name="decision" value="deny"> No</label>
</fieldset>
<label for="note">Note for your agent (optional, up to 500 characters)</label>
<textarea id="note" name="note" maxlength="500" rows="2"></textarea>
${signerChoice("signer", "Sign with")}
<div class="actions"><button type="submit" class="primary">Sign my answer</button></div>
</form>
<p class="agent-note">To say yes to calls like this every time, add a rule under Loaded permissions on <a href="/done/app">your Done page</a>.</p>
</section>` : pending ? `<p><a href="${esc(a.reviewUrl ?? "/done/app")}">Review the one-off slip for this request</a></p>` : ""}`,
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
  if (name === "approval") return approvalPage(c, card);
  if (name === "quickstart") return quickstartPage(c);
  const f = PAGES[name];
  return f ? f(c) : null;
}
