// AD-079: the Done dashboard markup (/done/app) and the approval page (/done/approval/{id}), from the dashboard design.
// No inline style or script (CSP style-src 'self', script-src 'self'). Everything from an agent or a request is escaped
// here; the dashboard fills the rest with textContent in done-app.js.
import { TEMPLATES, TOOL_CATALOG, BUDGETS, reasonText, short } from "./assets/done-rules.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ic = (id, cls = "ico") => `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
const netShort = (chainId) => (Number(chainId) === 8453 ? "Base" : Number(chainId) === 84532 ? "Base Sepolia" : `chain ${Number(chainId)}`);

export const SPRITE = `<svg class="sprite" width="0" height="0" aria-hidden="true" focusable="false">
<symbol id="i-home" viewBox="0 0 24 24"><path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z"/></symbol>
<symbol id="i-rules" viewBox="0 0 24 24"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></symbol>
<symbol id="i-activity" viewBox="0 0 24 24"><path d="M3 12h4l2.5-7 5 14 2.5-7h4"/></symbol>
<symbol id="i-gear" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.6 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></symbol>
<symbol id="i-card" viewBox="0 0 24 24"><rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M3 10h18M7 15h3"/></symbol>
<symbol id="i-term" viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7 10 3 2.5L7 15M12.5 15H17"/></symbol>
<symbol id="i-mega" viewBox="0 0 24 24"><path d="M4 10v4a1 1 0 0 0 1 1h2l6 4V5L7 9H5a1 1 0 0 0-1 1zM17 9a4 4 0 0 1 0 6"/></symbol>
<symbol id="i-receipt" viewBox="0 0 24 24"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/></symbol>
<symbol id="i-bolt" viewBox="0 0 24 24"><path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/></symbol>
<symbol id="i-stop" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2"/></symbol>
<symbol id="i-bell" viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0"/></symbol>
<symbol id="i-mail" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m4 7 8 6 8-6"/></symbol>
<symbol id="i-phone" viewBox="0 0 24 24"><rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/></symbol>
<symbol id="i-laptop" viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M3 19h18"/></symbol>
<symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></symbol>
<symbol id="i-x" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></symbol>
<symbol id="i-ban" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/></symbol>
<symbol id="i-ask" viewBox="0 0 24 24"><path d="M5 18.5V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8z"/><path d="M10 8.5a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.2M12 13.5v.1"/></symbol>
<symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></symbol>
<symbol id="i-bag" viewBox="0 0 24 24"><path d="M5 8h14l-1 12H6zM9 8V6.5a3 3 0 0 1 6 0V8"/></symbol>
<symbol id="i-code" viewBox="0 0 24 24"><path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4M13.5 5l-3 14"/></symbol>
<symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></symbol>
<symbol id="i-spark" viewBox="0 0 24 24"><path d="M12 4v4M12 16v4M4 12h4M16 12h4M6.5 6.5l2.5 2.5M15 15l2.5 2.5M17.5 6.5 15 9M9 15l-2.5 2.5"/></symbol>
<symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 3.5 5 6v5.5c0 4.2 3 7.6 7 9 4-1.4 7-4.8 7-9V6z"/><path d="m9 12 2 2 4-4"/></symbol>
<symbol id="i-key" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M16 7l2 2M14 9l2 2"/></symbol>
<symbol id="i-face" viewBox="0 0 24 24"><path d="M4 8V6.5A2.5 2.5 0 0 1 6.5 4H8M16 4h1.5A2.5 2.5 0 0 1 20 6.5V8M20 16v1.5a2.5 2.5 0 0 1-2.5 2.5H16M8 20H6.5A2.5 2.5 0 0 1 4 17.5V16M9 9v1.5M15 9v1.5M12 9v3.5h-1M9.5 15.5a3.5 3.5 0 0 0 5 0"/></symbol>
<symbol id="i-wallet" viewBox="0 0 24 24"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3"/><rect x="4" y="8" width="16" height="11" rx="2.5"/><circle cx="16" cy="13.5" r="1"/></symbol>
<symbol id="i-undo" viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></symbol>
<symbol id="i-chev" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></symbol>
<symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></symbol>
<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/></symbol>
<symbol id="i-lock" viewBox="0 0 24 24"><rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></symbol>
<symbol id="i-new" viewBox="0 0 24 24"><path d="M12 3.5l2.2 5.3 5.8.5-4.4 3.8 1.3 5.6L12 15.8l-4.9 2.9 1.3-5.6L4 9.3l5.8-.5z"/></symbol>
<symbol id="i-file" viewBox="0 0 24 24"><path d="M7 3.5h7l4.5 4.5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z"/><path d="M14 3.5V8h4.5"/></symbol>
<symbol id="i-rocket" viewBox="0 0 24 24"><path d="M5 15c-1 1-1.5 3.5-1.5 5.5 2 0 4.5-.5 5.5-1.5M9 15l-3-3 3.5-5.5C12 3 16 3 20.5 3.5 21 8 21 12 17.5 14.5L12 18z"/><circle cx="15" cy="9" r="1.5"/></symbol>
</svg>`;

function head({ title, page, chainId, rpId, attrs = {} }) {
  const extra = Object.entries(attrs).map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#0E0F11">
<title>${esc(title)} · AgentKoin Done</title>
<link rel="icon" href="/done/assets/symbol.svg" type="image/svg+xml">
<link rel="stylesheet" href="/done/assets/done-app.css">
<script type="module" src="/done/assets/done-app.js"></script>
</head>
<body data-page="${esc(page)}" data-chain-id="${esc(chainId)}" data-rp-id="${esc(rpId)}"${extra}>
<a class="skip" href="#main">Skip to the main content</a>
${SPRITE}`;
}
const topbar = (c) => `<header class="topbar">
<a class="brand" href="/done/app#home"><img class="logo" data-logo src="/done/assets/symbol-on-dark.svg" alt="">AgentKoin <span class="prod">DONE</span></a>
<span class="hide-m"></span>
<div class="tb-right">
<span class="chip-net"><i class="live"></i>${esc(netShort(c.chainId))}</span>
<button type="button" class="iconbtn" data-theme-toggle aria-label="Switch between light and dark">${ic("i-sun", "ico s")}</button>
<button type="button" class="me" data-app id="me-btn" aria-label="Signed in. Open settings" hidden></button>
</div>
</header>`;
const status = `<div id="status" class="status" role="status" aria-live="polite"></div>
<div id="error" class="error" role="alert" tabindex="-1" hidden></div>`;
const noscript = `<noscript><p>This page needs JavaScript from this site to sign. Nothing loads from any other site.</p></noscript>`;
const seg = (k, items, cls = "seg") => `<div class="${cls}" data-k="${k}" role="group">${items.map(([v, label, icon, on]) => `<button type="button" aria-pressed="${on ? "true" : "false"}" data-v="${esc(v)}">${icon ? ic(icon, cls.includes("decide") ? "ico s" : "ico") : ""}${esc(label)}</button>`).join("")}</div>`;

export function appPage(c) {
  return `${head({ ...c, title: "Dashboard", page: "app" })}
<div class="shell">
<aside class="side" aria-label="Sidebar" data-app hidden>
<div class="side-in">
<a class="brand" href="#home"><img class="logo" data-logo src="/done/assets/symbol-on-dark.svg" alt="">AgentKoin <span class="prod">DONE</span></a>
<nav class="nav" aria-label="Sections">
<a href="#home" data-nav="home">${ic("i-home")}Overview<span class="count" data-badge hidden></span></a>
<a href="#rules" data-nav="rules">${ic("i-rules")}Rules</a>
<a href="#activity" data-nav="activity">${ic("i-activity")}Activity</a>
<a href="#settings" data-nav="settings">${ic("i-gear")}Settings</a>
</nav>
<h6>Agents</h6>
<div id="side-agents"></div>
<div class="foot-side"><p>USDC on Base. No token.</p><p id="side-who" class="mono-sm"></p></div>
</div>
</aside>
<main class="main" id="main" tabindex="-1">
${topbar(c)}
${noscript}
${status}

<section data-screen="signin" class="ob" hidden>
<div class="progress"><i class="on"></i><i></i><i></i></div>
<p class="eyebrow acc">Sign in</p>
<h1>Done</h1>
<p class="lead">Rules for what your agents may do. Requests your rules cover are answered at once; the rest wait for your answer here.</p>
<div class="card passkey-card">
<div class="pk">${ic("i-face")}</div>
<h2>Sign in with a passkey</h2>
<p>Face ID, Touch ID or your device's screen lock. Signing in moves no money and lasts 30 minutes.</p>
<button type="button" class="btn primary lg full" id="signin-passkey">Continue with passkey</button>
<button type="button" class="btn quiet full mt-6" id="signin-wallet">${ic("i-wallet", "ico s")}Use a wallet instead</button>
</div>
<div class="trust"><span>${ic("i-lock", "ico s")}Keys stay on your device</span><span>${ic("i-stop", "ico s")}Stop everything at any time</span></div>
</section>

<section data-screen="template" class="ob" hidden>
<div class="progress"><i class="on"></i><i class="on"></i><i></i></div>
<p class="eyebrow acc">Step 2 of 3</p>
<h1>What will your agent do?</h1>
<p class="lead">Start from a template. Every rule stays editable.</p>
<div class="tpls" role="group" aria-label="Templates">
${TEMPLATES.map((t, i) => `<button type="button" class="tpl" aria-pressed="${i === 0 ? "true" : "false"}" data-tpl="${t.id}"><span class="t-ic">${ic(t.icon)}</span><b>${esc(t.title)}</b><span>${esc(t.line)}</span></button>`).join("\n")}
</div>
<div class="field mt-22"><div class="lbl">Agent<small id="tpl-agent-count"></small></div>
<div class="select"><span class="lead-ic av sm a2" data-agent-av="tpl">?</span><select id="tpl-agent" data-k="tpl-agent" aria-label="Agent"></select></div>
<input class="other" data-other="tpl-agent" placeholder="0x… agent address" autocomplete="off" spellcheck="false" hidden aria-label="Agent address">
<p class="hint">Agents show up here after they first ask Done anything.</p>
</div>
<div class="field" id="tpl-sellers-field"><div class="lbl">Sellers<small>Exchange listings</small></div><div class="chips" id="tpl-sellers" data-k="tpl-sellers"></div>
<input class="other" data-other="tpl-sellers" placeholder="Seller 0x address" autocomplete="off" spellcheck="false" hidden aria-label="Seller address"></div>
<button type="button" class="btn primary lg full" id="tpl-next">Continue</button>
<button type="button" class="btn quiet full mt-6" id="tpl-skip">Skip for now</button>
</section>

<section data-screen="confirm" class="ob" hidden>
<div class="progress"><i class="on"></i><i class="on"></i><i class="on"></i></div>
<p class="eyebrow acc">Step 3 of 3</p>
<h1>Read it once. Sign once.</h1>
<div class="sentence" id="confirm-sentence"></div>
<div class="summary mt-14" id="confirm-summary"></div>
<button type="button" class="btn primary lg full mt-20" id="tpl-sign">${ic("i-face")}Sign these rules</button>
<button type="button" class="btn quiet full mt-6" id="tpl-back">Back</button>
<p class="note">Beta limits: up to 5 USDC per payment and 25 USDC per rule.</p>
</section>

<section data-screen="home" hidden>
<div class="fa-banner" data-fa-banner hidden>${ic("i-bolt")}<div class="grow">Full authorization is on<span data-fa-banner-t></span></div><button type="button" data-fa-off>Turn off</button></div>
<div class="page-h"><div><h1>Overview</h1><p>What your agents did and what is waiting for you.</p></div><a class="btn primary" href="#builder">${ic("i-plus", "ico s")}New rule</a></div>
<div class="cols">
<div class="stack">
<div class="card hero">
<div class="hero-top"><span class="mark-tile"><img src="/done/assets/symbol-on-dark.svg" alt=""></span><div><p class="eyebrow acc tight">Live</p><h1 data-hero></h1></div></div>
<div class="kpis">
<div class="kpi"><b data-kpi="auto">0</b><span>approved by rules today</span></div>
<div class="kpi"><b data-kpi="spent">$0.00</b><span data-kpi="spent-l">spent under rules</span><div class="bar mt-12"><i data-kpi="spent-bar"></i></div></div>
<div class="kpi"><b data-kpi="blocked">0</b><span>blocked today</span></div>
</div>
</div>
<div class="card" id="inbox">
<div class="card-h"><h2>Needs you <span class="pill acc" data-count hidden></span></h2><span class="pill ghost">Agent keeps working</span></div>
<div class="card-b" data-inbox></div>
<div class="empty" data-empty><span class="halo">${ic("i-check", "ico l")}</span><b>Nothing is waiting</b><p>When an agent needs a yes, it shows up here, and as a push or email if you turn alerts on.</p></div>
</div>
<div class="card fa" data-fa-card>
<div class="card-b">
<span class="fa-ic">${ic("i-bolt")}</span>
<div class="grow1"><h2>Full authorization</h2><p data-fa-desc>One agent may act without asking for a set time, up to a ceiling. Block rules and beta caps still apply.</p>
<div class="fa-meter" data-fa-meter hidden><div class="bar"><i data-fa-bar></i></div><div class="bar-l"><span data-fa-used></span><span data-fa-ceil></span></div></div></div>
<button type="button" class="sw" role="switch" aria-checked="false" aria-label="Full authorization" data-fa-toggle></button>
</div>
</div>
</div>
<div class="stack">
<div class="card">
<div class="card-h"><h2>Rules</h2><a class="link" href="#rules">All rules${ic("i-chev", "ico s")}</a></div>
<ul class="rl mt-8" data-rules-preview></ul>
</div>
<div class="card">
<div class="card-h"><h2>Recent</h2><a class="link" href="#activity">Activity${ic("i-chev", "ico s")}</a></div>
<ul class="feed mt-6" data-recent></ul>
</div>
<button type="button" class="btn danger lg full" data-stop>${ic("i-stop")}Stop everything</button>
</div>
</div>
<p class="note">Payments are USDC on Base. There is no token.</p>
</section>

<section data-screen="rules" hidden>
<div class="page-h"><div><h1>Rules</h1><p>What your agents may do without asking. Block wins, then full authorization, then Ask me, then Allow.</p></div><a class="btn primary" href="#builder">${ic("i-plus", "ico s")}New rule</a></div>
<h1 class="m-title">Rules</h1><p class="m-sub">Block wins over Ask me, which wins over Allow.</p>
<div class="filters" data-rule-filters role="group" aria-label="Filter rules"></div>
<div class="card" data-rules-list></div>
<a class="btn primary lg full mt-16" href="#builder" data-mobile-only>${ic("i-plus")}New rule</a>
</section>

<section data-screen="activity" hidden>
<div class="page-h"><div><h1>Activity</h1><p>Every yes, no and block, with who decided. Undo stops a yes from being used again.</p></div></div>
<h1 class="m-title">Activity</h1><p class="m-sub">Undo stops a yes from being used again.</p>
<div class="filters" data-act-filters role="group" aria-label="Filter activity">
<button type="button" aria-pressed="true" data-f="all">All</button><button type="button" aria-pressed="false" data-f="auto">Auto</button><button type="button" aria-pressed="false" data-f="you">You</button><button type="button" aria-pressed="false" data-f="blocked">Blocked</button><button type="button" aria-pressed="false" data-f="pay">Payments</button>
</div>
<div class="card"><ul class="feed" data-activity></ul></div>
<button type="button" class="btn quiet full mt-10" data-act-more hidden>Show older</button>
<p class="note">A payment that already settled follows its order's refund rules; undo stops any further use of that yes.</p>
</section>

<section data-screen="settings" hidden>
<div class="page-h"><div><h1>Settings</h1><p>How Done reaches you while an agent waits, and the devices that can sign.</p></div></div>
<h1 class="m-title">Settings</h1><p class="m-sub">How Done reaches you while an agent waits.</p>
<div class="cols">
<div class="stack">
<div class="card">
<div class="card-h"><h2>When an agent is waiting</h2></div>
<ul class="set mt-8">
<li><span class="r-ic">${ic("i-bell", "ico s")}</span><div class="r-t"><b>Push to this device</b><span data-push-sub>Opens the request when you tap it</span></div><button type="button" class="sw" role="switch" aria-checked="false" aria-label="Push alerts" data-set="push"></button></li>
<li><span class="r-ic">${ic("i-mail", "ico s")}</span><div class="r-t"><b>Email</b><span data-email-sub>From hello@agentcoinhq.com</span></div><button type="button" class="sw" role="switch" aria-checked="false" aria-label="Email alerts" data-set="email"></button></li>
<li><span class="r-ic">${ic("i-clock", "ico s")}</span><div class="r-t"><b>Remind me once</b><span>5 minutes before a request expires</span></div><button type="button" class="sw" role="switch" aria-checked="true" aria-label="Reminder" data-set="remind"></button></li>
</ul>
<div class="card-b bt" data-email-form hidden>
<div class="field m0"><div class="lbl">Email address<small>a confirmation link is sent first</small></div>
<input class="other" id="email-input" type="email" autocomplete="email" placeholder="you@example.com" aria-label="Email address">
<div class="inline-actions"><button type="button" class="btn sm" id="email-save">Send confirmation</button></div></div>
</div>
<div class="card-b bt">
<div class="field"><div class="lbl">If I don't answer in time</div><div class="select">${ic("i-shield", "ico s lead-ic")}<select data-set="onTimeout" aria-label="If I don't answer in time"><option value="deny">Treat it as No</option><option value="wait">Keep waiting up to 24 hours (tool calls)</option></select></div></div>
<div class="field m0"><div class="lbl">Quiet hours<small>no alerts then; requests still wait</small></div><div class="select">${ic("i-moon", "ico s lead-ic")}<select data-set="quiet" aria-label="Quiet hours"><option value="none">None</option><option value="22-7">10 PM – 7 AM</option><option value="23-8">11 PM – 8 AM</option><option value="other">Other…</option></select></div>
<input class="other" data-other="quiet" placeholder="e.g. 21-6" autocomplete="off" hidden aria-label="Quiet hours, from-to in 24 h"></div>
</div>
</div>
</div>
<div class="stack">
<div class="card">
<div class="card-h"><h2>Passkeys</h2><button type="button" class="btn sm" id="passkey-add">${ic("i-plus", "ico s")}Add</button></div>
<ul class="set mt-8" data-passkeys></ul>
</div>
<div class="card">
<div class="card-h"><h2>Signed in as</h2><button type="button" class="btn sm" id="signout">Sign out</button></div>
<div class="card-b"><p class="mono-sm m0" data-who></p></div>
</div>
<div class="card">
<div class="card-b"><h2 class="h2-sm">Stop everything</h2><p class="p-sm">Every agent loses every rule and slip at once, full authorization included. Requests still waiting are answered No.</p><button type="button" class="btn danger solid lg full" data-stop>${ic("i-stop")}Stop everything</button></div>
</div>
</div>
</div>
</section>
</main>
</div>

<div class="sheet" data-sheet="builder" hidden role="dialog" aria-modal="true" aria-labelledby="b-h">
<div class="panel">
<div class="panel-h"><div class="grab"></div><div class="row"><h2 id="b-h">New rule</h2><a class="btn quiet sm" href="#home" data-close>Cancel</a></div></div>
<div class="panel-b">
<div class="sentence mb-22" data-preview aria-live="polite"></div>
<p class="p-sm mt-8" data-any-note hidden>“Any of your agents” allows only agents that carry a slip you signed. To cover an agent without a slip, pick it by name or address.</p>
<div class="field"><div class="lbl">Agent</div><div class="select"><span class="lead-ic av sm a2" data-agent-av="b">?</span><select data-k="agent" aria-label="Agent"></select></div>
<input class="other" data-other="agent" placeholder="0x… agent address" autocomplete="off" spellcheck="false" hidden aria-label="Agent address"></div>
<div class="field"><div class="lbl">Action</div>${seg("action", [["pay", "Pay", "i-card", true], ["tool", "Tool call", "i-term"], ["publish", "Publish", "i-mega"], ["order", "Open order", "i-receipt"]], "seg tall")}</div>
<div class="field" data-for="pay order"><div class="lbl">Sellers<small>Exchange listings</small></div><div class="chips" data-k="sellers"></div>
<input class="other" data-other="sellers" placeholder="Seller 0x address" autocomplete="off" spellcheck="false" hidden aria-label="Seller address"></div>
<div class="field" data-for="tool" hidden><div class="lbl">Tools<small>most used first</small></div><div class="chips" data-k="tools">
${TOOL_CATALOG.map((t) => `<button type="button" class="chip plain" aria-pressed="false" data-pattern="${esc(t.pattern)}"><code>${esc(t.label)}</code></button>`).join("")}
<button type="button" class="chip add" aria-pressed="false" data-otherbtn="tools">Other…</button></div>
<input class="other" data-other="tools" placeholder="Bash(make *)  or  mcp__server__tool" autocomplete="off" spellcheck="false" hidden aria-label="Tool pattern"></div>
<div class="field" data-for="pay order" data-allow-only><div class="lbl">Up to, per payment<small>beta max $5</small></div>
<div class="amount"><b data-amt>$2.00</b><span>USDC</span></div>
<input type="range" min="0.1" max="5" step="0.1" value="2" data-k="per" aria-label="Per payment limit in USDC">
<div class="ticks"><span>$0.10</span><span>$5.00</span></div>
<div class="presets" data-presets="per"><button type="button" data-p="0.5">$0.50</button><button type="button" data-p="1">$1</button><button type="button" data-p="2" aria-pressed="true">$2</button><button type="button" data-p="5">$5</button></div></div>
<div class="field" data-for="pay order" data-allow-only><div class="lbl">Budget</div><div class="select">${ic("i-clock", "ico s lead-ic")}<select data-k="budget" aria-label="Budget">${BUDGETS.map((b, i) => `<option value="${b.id}"${i === 0 ? " selected" : ""}>${esc(b.label)}</option>`).join("")}<option value="other">Other…</option></select></div>
<input class="other" data-other="budget" placeholder="Amount in USDC, in total (up to 25)" inputmode="decimal" autocomplete="off" hidden aria-label="Budget in USDC"></div>
<div class="field"><div class="lbl">How long</div>${seg("when", [["1h", "1 h"], ["today", "Today"], ["7d", "7 days"], ["30d", "30 days", null, true]])}
<div class="chips mt-10" data-k="hours" data-single><button type="button" class="chip plain" aria-pressed="true" data-h="any">Any time</button><button type="button" class="chip plain" aria-pressed="false" data-h="weekdays">Weekdays 9–7</button><button type="button" class="chip plain" aria-pressed="false" data-h="nights-off">Not at night</button><button type="button" class="chip add" aria-pressed="false" data-otherbtn="hours">Other…</button></div>
<input class="other" data-other="hours" placeholder="e.g. 8-18 Mon-Sat (your time zone)" autocomplete="off" hidden aria-label="Hours"></div>
<div class="field m0"><div class="lbl">Then</div>${seg("decide", [["allow", "Allow", "i-check", true], ["ask", "Ask me", "i-ask"], ["block", "Block", "i-ban"]], "seg decide")}</div>
</div>
<div class="panel-f"><button type="button" class="btn primary lg full" data-save>${ic("i-face")}Save and sign</button></div>
</div>
</div>

<div class="sheet" data-sheet="fullauth" hidden role="dialog" aria-modal="true" aria-labelledby="fa-h">
<div class="panel">
<div class="panel-h"><div class="grab"></div><div class="row"><h2 id="fa-h">Full authorization</h2><a class="btn quiet sm" href="#home" data-close>Cancel</a></div></div>
<div class="panel-b">
<div class="callout">${ic("i-bolt")}<div><b>This agent will not ask you</b> until it reaches the ceiling or the time runs out. It can pay, run tools, publish and open orders. Ask me rules are skipped.</div></div>
<div class="field"><div class="lbl">For</div><div class="select"><span class="lead-ic av sm a1" data-agent-av="fa">?</span><select data-k="fa-agent" aria-label="Agent"></select></div>
<input class="other" data-other="fa-agent" placeholder="0x… agent address" autocomplete="off" spellcheck="false" hidden aria-label="Agent address"></div>
<div class="field"><div class="lbl">Spending ceiling<small>then it asks again</small></div>
<div class="amount"><b data-ceil>$20.00</b><span>USDC in total</span></div>
<input type="range" min="1" max="25" step="1" value="20" data-k="ceil" aria-label="Ceiling in USDC">
<div class="ticks"><span>$1</span><span>$25 beta max</span></div>
<div class="presets" data-presets="ceil"><button type="button" data-c="5">$5</button><button type="button" data-c="10">$10</button><button type="button" data-c="20" aria-pressed="true">$20</button><button type="button" data-c="25">$25</button></div></div>
<div class="field"><div class="lbl">Turns itself off after</div>${seg("exp", [["1h", "1 h"], ["8h", "8 h", null, true], ["24h", "24 h"], ["7d", "7 days"]])}</div>
<div class="field m0"><div class="lbl">Still enforced</div>
<div class="enforced">
<div class="e"><span class="r-ic block">${ic("i-ban", "ico s")}</span><div class="r-t"><b>Your block rules</b><span data-fa-blocks>None yet</span></div><span class="pill block">Always</span></div>
<div class="e"><span class="r-ic block">${ic("i-lock", "ico s")}</span><div class="r-t"><b>Beta caps</b><span>$5 per payment · $25 per rule</span></div><span class="pill block">Always</span></div>
<div class="e"><span class="r-ic block">${ic("i-stop", "ico s")}</span><div class="r-t"><b>Stop everything</b><span>Ends it at once</span></div><span class="pill block">Always</span></div>
</div></div>
</div>
<div class="panel-f"><button type="button" class="btn primary lg full" data-fa-on>${ic("i-face")}<span data-fa-cta>Sign and turn on for 8 hours</span></button><p class="hint">Turn it off from the orange bar at any time. Off needs no signature.</p></div>
</div>
</div>

<div class="sheet" data-sheet="stop" hidden role="dialog" aria-modal="true" aria-labelledby="st-h">
<div class="panel">
<div class="panel-h"><div class="grab"></div><div class="row"><h2 id="st-h">Stop everything?</h2><a class="btn quiet sm" href="#home" data-close>Cancel</a></div></div>
<div class="panel-b">
<div class="empty"><span class="halo bad">${ic("i-stop", "ico l")}</span><b>All agents lose all permissions</b><p>Rules, slips and full authorization stop now. Requests still waiting are answered No. You can set things up again afterwards.</p></div>
<div class="summary" data-stop-summary></div>
</div>
<div class="panel-f"><button type="button" class="btn danger solid lg full" data-stop-confirm>${ic("i-face")}Sign and stop everything</button></div>
</div>
</div>

<nav class="tabs" aria-label="Main" data-app hidden>
<a class="tab" href="#home" data-nav="home">${ic("i-home")}Home<span class="badge" data-badge hidden></span></a>
<a class="tab" href="#rules" data-nav="rules">${ic("i-rules")}Rules</a>
<a class="tab" href="#activity" data-nav="activity">${ic("i-activity")}Activity</a>
<a class="tab" href="#settings" data-nav="settings">${ic("i-gear")}Settings</a>
</nav>
<div class="toast" data-toast hidden role="status">${ic("i-check")}<span data-toast-t></span><button type="button" data-toast-undo hidden>Undo</button></div>
</body>
</html>
`;
}

const usdc = (b) => (b === null || b === undefined || !/^[0-9]+$/.test(String(b)) ? null : `$${(Number(BigInt(String(b))) / 1e6).toFixed(2)}`);
const timeUtc = (t) => (Number(t) > 0 ? new Date(Number(t) * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "not stated");

/** /done/approval/{id}: one request, in the dashboard's look. a = DoneService _approvalView output (every value escaped). */
export function approvalAppPage(c, a) {
  const act = a.action ?? {};
  const tool = act.type === "tool-call";
  const pending = a.state === "pending";
  const amt = usdc(act.amount);
  const title = tool ? `Run ${act.tool}` : act.type === "publish" ? "Publish" : act.type === "pay-order" ? "Pay" : "Open an order";
  const stateWord = { approved: "Approved", denied: "Denied", revoked: "Undone", expired: "Expired: counted as No", pending: "Waiting for you" }[a.state] ?? a.state;
  const sug = a.suggestedRule?.tools?.[0];
  return `${head({ ...c, title: "Answer your agent", page: "approval", attrs: { "approval-id": a.approvalId, signer: a.principal ?? "", agent: a.agent ?? "", "expires-at": a.expiresAt ?? "", state: a.state, kind: act.type ?? "" } })}
<div class="shell">
<main class="main" id="main" tabindex="-1">
${topbar(c)}
${noscript}
<section data-screen="approval" class="ob">
<div class="card ask-card">
<div class="card-b">
<div class="who"><span class="av a1">${esc(String(a.agent ?? "").slice(2, 4).toUpperCase() || "AG")}</span><div class="who-t"><b data-agent-name>Agent ${esc(short(a.agent))}</b><span>${esc(tool && act.host ? `${act.host} · ` : "")}<span class="mono">${esc(short(a.agent))}</span></span></div>${pending ? `<span class="timer"><i class="pulse"></i><span data-timer>--:--</span></span>` : `<span class="pill ${a.state === "approved" ? "allow" : "block"}" data-state>${esc(stateWord)}</span>`}</div>
<p class="eyebrow gap">Wants to</p>
${tool ? `<h3 class="mt-8">${esc(title)}</h3>${act.subject ? `<div class="cmd"><span class="ps">$</span><span class="subject">${esc(act.subject)}</span></div>` : `<p class="why">Only a hash of the input was sent.</p>`}` : amt ? `<div class="big-amt">${esc(amt)}<small>USDC</small></div>` : `<h3 class="mt-8">${esc(title)}</h3>`}
${!tool && act.payee ? `<div class="to"><span class="av s4">${esc(String(act.payee).slice(2, 4).toUpperCase())}</span><div class="who-t"><b>${esc(title)} to ${esc(short(act.payee))}</b><span>${esc(act.skill ? `Skill ${act.skill}` : "Seller")}</span></div></div>` : ""}
${act.summary ? `<p class="why m0">Your agent says <q>${esc(act.summary)}</q></p>` : ""}
<dl class="facts"><dt>Why you're asked</dt><dd>${esc(reasonText(a.reasons))}</dd><dt>Status</dt><dd data-approval-state>${esc(stateWord)}</dd><dt>Answer by</dt><dd><time data-local datetime="${new Date(a.expiresAt * 1000).toISOString()}">${esc(timeUtc(a.expiresAt))}</time></dd><dt>No answer</dt><dd>Counts as No</dd></dl>
${pending && tool && sug ? `<label class="remember"><button type="button" class="sw ok" role="switch" aria-checked="false" aria-label="Always allow" data-remember></button><span>Always allow <code>${esc(sug)}</code> for this agent (30 days, same signature)</span></label>` : ""}
${pending ? `<div class="field m0"><div class="lbl">Sign with</div><div class="seg" data-k="signer" role="group"><button type="button" aria-pressed="true" data-v="wallet">${ic("i-wallet")}Wallet</button><button type="button" aria-pressed="false" data-v="passkey">${ic("i-face")}Passkey</button></div></div>
<div class="pair mt-14"><button type="button" class="btn lg" data-decide="deny">${ic("i-x")}Deny</button>${tool ? `<button type="button" class="btn lg approve" data-decide="approve">${ic("i-check")}Approve</button>` : `<a class="btn lg approve" href="${esc(a.reviewUrl ?? "/done/app")}">${ic("i-check")}${esc(amt ? `Approve ${amt}` : "Review and approve")}</a>`}</div>` : ""}
</div>
</div>
${status}
<p class="note center">${pending ? (tool ? "Approving asks your wallet or passkey to sign this one answer. Done never sees your keys." : "Approving opens the one-off slip for exactly this request; you sign it there.") : ""}</p>
<p class="note center"><a href="/done/app#home">Open the dashboard</a></p>
</section>
</main>
</div>
<div class="toast" data-toast hidden role="status">${ic("i-check")}<span data-toast-t></span><button type="button" data-toast-undo hidden>Undo</button></div>
</body>
</html>
`;
}
