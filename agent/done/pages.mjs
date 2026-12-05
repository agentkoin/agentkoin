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

function shell({ title, page, chainId, rpId, body, attrs = {} }) {
  const extra = Object.entries(attrs).map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>${esc(title)} · AgentKoin Done</title>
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
<ul class="links">
<li><a class="button" href="/done/app">See my slips and sign-offs</a></li>
<li><a href="/done/v1">For agents: the Done API index</a></li>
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

/** Renders a page. name: index | review | app | signoff. c: { chainId, rpId }. */
export function donePage(name, c, card) {
  if (name === "signoff") return signoffPage(c, card);
  const f = PAGES[name];
  return f ? f(c) : null;
}
