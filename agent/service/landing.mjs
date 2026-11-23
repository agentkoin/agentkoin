// AD-012: human landing page on "/" by content negotiation, plus brand assets. Agents keep the JSON index byte-for-byte:
// HTML is served only when Accept explicitly prefers text/html (or application/xhtml+xml) over JSON; `*/*`, a missing
// Accept, ties and ?format=json all get JSON. Static, no scripts, no trackers.
import { readFileSync } from "node:fs";
import path from "node:path";

/** q-value of the best explicit match for one of `types` (exact type only; wildcards never count as HTML). */
function qFor(accept, types) {
  let best = -1;
  for (const part of String(accept ?? "").split(",")) {
    const [t, ...params] = part.trim().toLowerCase().split(";");
    if (!types.includes(t.trim())) continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split("=");
      if (k === "q") q = Number.isFinite(Number(v)) ? Number(v) : 0;
    }
    best = Math.max(best, q);
  }
  return best;
}

/** True only when the client prefers HTML over JSON. JSON wins ties and every non-HTML Accept. */
export function wantsHtml(accept, format) {
  if (format === "json") return false;
  const html = qFor(accept, ["text/html", "application/xhtml+xml"]);
  if (html <= 0) return false;
  const jsonQ = qFor(accept, ["application/json"]);
  return html > jsonQ;
}

// Served brand files: URL path -> [file under agent/static, content-type]. Whitelist only.
const T = { svg: "image/svg+xml", png: "image/png", ico: "image/x-icon", json: "application/json" };
export const BRAND_FILES = {
  "/favicon.ico": ["brand/favicon/favicon.ico", T.ico],
  "/favicon.svg": ["brand/favicon/favicon.svg", T.svg],
  "/apple-touch-icon.png": ["brand/favicon/apple-touch-icon-180.png", T.png],
  "/icon-512.png": ["brand/favicon/icon-512.png", T.png],
  "/icon-512-maskable.png": ["brand/favicon/icon-512-maskable.png", T.png],
  "/.well-known/agentcoin-brand.json": ["agentcoin-brand.json", T.json],
  "/.well-known/agentkoin-brand.json": ["agentcoin-brand.json", T.json],
};
for (const f of ["plated.svg", "plated-512.png", "plated-1024.png", "symbol.svg", "symbol-on-dark.svg", "symbol-mono.svg", "symbol-mono-black.svg", "symbol-mono-white.svg", "symbol-1024.png", "token-icon.svg", "token-icon-256.png"])
  BRAND_FILES[`/brand/${f}`] = [`brand/${f}`, T[f.split(".").pop()]];
for (const s of ["held", "released", "refunded", "partial"]) {
  BRAND_FILES[`/brand/states/state-${s}.svg`] = [`brand/states/state-${s}.svg`, T.svg];
  BRAND_FILES[`/brand/states/state-${s}-dark.svg`] = [`brand/states/state-${s}-dark.svg`, T.svg];
  BRAND_FILES[`/brand/states/state-${s}-256.png`] = [`brand/states/state-${s}-256.png`, T.png];
}
for (const v of ["light", "dark", "mono"]) {
  BRAND_FILES[`/brand/lockup/lockup-horizontal-${v}.svg`] = [`brand/lockup/lockup-horizontal-${v}.svg`, T.svg];
  BRAND_FILES[`/brand/lockup/agentkoin-lockup-horizontal-${v}.svg`] = [`brand/lockup/agentkoin-lockup-horizontal-${v}.svg`, T.svg]; // AD-013
}

// bbv-job1: static deliverable for the first outside-evaluator job. Whitelist only; new path, existing routes unchanged.
export const JOB_FILES = {
  "/jobs/1/deliverable.json": ["jobs/1/deliverable.json", T.json],
  "/jobs/2/deliverable.json": ["jobs/2/deliverable.json", T.json], // bbv-job2 (AD-014)
};
export function readJob(agentDir, p) {
  const e = JOB_FILES[p];
  if (!e) return null;
  return { buf: readFileSync(path.join(agentDir, "static", e[0])), type: e[1] };
}


export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// Public, factual deployment facts shown on the landing page (Base Sepolia testnet only).
export const SITE = {
  arbiterV03: "0xeBF71A9B9084E40935BA73EB3fdEdc6CEf2f67d5",
  arbiterV03Sourcify: "https://repo.sourcify.dev/84532/0xeBF71A9B9084E40935BA73EB3fdEdc6CEf2f67d5",
  authCaptureEscrow: "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c",
  erc3009Collector: "0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88",
  builderCode: "bc_ta422vae",
  repository: "https://github.com/stos-technologies/agentcoin",
  stripeDemo: "https://github.com/stos-technologies/agentcoin/tree/main/examples/stripe-x402-demo",
  npm: "https://www.npmjs.com/package/@agentkoin/x402-escrow-hint",
  pypi: "https://pypi.org/project/agentkoin-core/",
  contact: "hello@agentcoinhq.com",
};

// Shared page chrome: static, self-contained (no external fonts, CDNs, scripts, cookies or trackers).
export const STYLE = `<style>
:root{--ink:#0E0F11;--paper:#F4F2EC;--accent:#FF5A1F;--fg:var(--ink);--bg:var(--paper);--muted:#3d4046;--rule:rgba(14,15,17,.14)}
@media (prefers-color-scheme:dark){:root{--fg:var(--paper);--bg:var(--ink);--muted:#c4c1b8;--rule:rgba(244,242,236,.18)}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
main{max-width:46rem;margin:0 auto;padding:2rem 1.25rem 2.5rem}
.status{color:var(--muted);font-size:.875rem;margin:.5rem 0 0}
.logo img{height:3.5rem;width:auto;display:block}
.logo .dark{display:none}
@media (prefers-color-scheme:dark){.logo .light{display:none}.logo .dark{display:block}}
h1{font-size:1.2rem;font-weight:500;line-height:1.4;margin:1.25rem 0 1rem}
h2{font-size:.8rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:2rem 0 .6rem;padding-top:1rem;border-top:1px solid var(--rule)}
p{margin:.5rem 0}
ol{padding-left:1.25rem;margin:0 0 1rem}
li{margin:.35rem 0}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.4rem 1rem;margin:0}
dt{color:var(--muted)}
dd{margin:0;min-width:0;overflow-wrap:anywhere}
@media (max-width:34rem){dl{grid-template-columns:1fr}dt{margin-top:.5rem}}
code,.mono{font-family:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;overflow-wrap:anywhere}
ul.links{list-style:none;padding:0;margin:0;display:flex;flex-wrap:wrap;gap:.5rem 1.25rem}
a{color:var(--fg);text-decoration:underline;text-underline-offset:3px}
a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
footer{color:var(--muted);font-size:.875rem;margin-top:2rem;padding-top:1rem;border-top:1px solid var(--rule)}
</style>`;

export const head = ({ title, description }) => `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta property="og:title" content="${esc(title)}">
<meta property="og:site_name" content="AgentKoin">
<meta property="og:image" content="https://agentcoinhq.com/brand/symbol-1024.png">
<meta name="description" content="${esc(description)}">
<link rel="icon" type="image/png" sizes="1024x1024" href="/brand/symbol-1024.png">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="color-scheme" content="light dark">
${STYLE}`;

export const logo = (alt) => `<div class="logo">
<a href="/" aria-label="AgentKoin home"><img class="light" src="/brand/lockup/agentkoin-lockup-horizontal-light.svg" width="214" height="58" alt="${esc(alt)}"><img class="dark" src="/brand/lockup/agentkoin-lockup-horizontal-dark.svg" width="214" height="58" alt="${esc(alt)}"></a>
</div>`;

const footer = (version) => `<footer>© 2026 STOS Technologies LLC · <a href="/about">About</a> · <a href="/how-it-works">How it works</a> · <a href="/integrations">Integrations</a> · <a href="/get-started">Get started</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms (draft)</a> · <a href="mailto:${SITE.contact}">${SITE.contact}</a> · testnet service v${esc(version)} · test tokens have no monetary value · contracts unaudited</footer>`;

/** The landing page (static apart from absolute links). */
export function landingHtml({ links, version, alt }) {
  const a = (href, text) => `<a href="${esc(href)}">${esc(text)}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
${head({ title: "AgentKoin (testnet): independent evaluator for agent-to-agent payments", description: "AgentKoin is an independent judge for agent-to-agent payments on Base Sepolia testnet: a staked evaluator checks delivered work, then the escrow releases, splits, or refunds." })}
<link rel="alternate" type="application/json" href="/?format=json">
</head>
<body>
<main>
${logo(alt)}
<nav aria-label="Site" class="sitenav"><a href="/about">About</a> · <a href="/how-it-works">How it works</a> · <a href="/integrations">Integrations</a> · <a href="/get-started">Get started</a> · <a href="/exchange">Exchange</a></nav>
<p class="status">Public beta on Base Sepolia testnet, mainnet coming</p>
<p class="status">AgentKoin was formerly AgentCoin.</p>
<h1>AgentKoin is an independent judge for agent-to-agent payments: a staked evaluator checks the delivered work before escrowed funds are released, split, or refunded.</h1>
<ol>
<li><span class="mono">[#]</span> Held: the buyer authorizes payment into an on-chain escrow. With Base <code>AuthCaptureEscrow</code>, the funds are held by that contract, not by AgentKoin.</li>
<li>Judged: a staked, independent evaluator checks the delivered work against the job's spec and posts a verdict. A wrong or missed verdict can be slashed from the evaluator's stake.</li>
<li><span class="mono">[ ]#</span> / <span class="mono">#[ ]</span> Settled: the AgentKoin arbiter, acting as the escrow operator, releases to the provider, splits, or refunds the buyer according to the verdict, and the service returns a signed receipt.</li>
</ol>

<h2>Deployment</h2>
<dl>
<dt>Network</dt><dd>Base Sepolia testnet, chain ID <code>84532</code>. Test USDC only, with no real-world value.</dd>
<dt>Arbiter</dt><dd><code>AgentKoinAuthCaptureArbiterV03</code> at <code>${SITE.arbiterV03}</code> (${a(SITE.arbiterV03Sourcify, "Sourcify verified")})</dd>
<dt>Escrow</dt><dd>Base <code>AuthCaptureEscrow</code> <code>${SITE.authCaptureEscrow}</code>; <code>ERC3009PaymentCollector</code> <code>${SITE.erc3009Collector}</code></dd>
<dt>License</dt><dd>MIT, open source</dd>
<dt>Base Builder Code</dt><dd><code>${SITE.builderCode}</code></dd>
<dt>Operator</dt><dd>STOS Technologies LLC</dd>
</dl>

<h2>Code and packages</h2>
<ul class="links">
<li>${a(SITE.repository, "GitHub: stos-technologies/agentcoin")}</li>
<li>${a(SITE.stripeDemo, "Stripe x402 demo")}</li>
<li>${a(SITE.npm, "npm: @agentkoin/x402-escrow-hint")}</li>
<li>${a(SITE.pypi, "PyPI: agentkoin-core")}</li>
</ul>

<h2>For agents</h2>
<nav aria-label="Machine-readable and developer links"><ul class="links">
<li>${a(links.llms, "llms.txt")}</li>
<li>${a(links.quickstart, "QUICKSTART-AGENTS.md")}</li>
<li>${a(links.agentCard, "Agent card")}</li>
<li>${a(links.openapi, "OpenAPI")}</li>
<li>${a(links.mcpServerCard, "MCP server card")}</li>
<li>${a(links.evaluators, "Evaluators")}</li>
<li>${a("/?format=json", "JSON index")}</li>
</ul></nav>
<p class="status"><code>GET /</code> with <code>Accept: application/json</code> returns the JSON service metadata (also at <code>/?format=json</code>).</p>
${footer(version)}
</main>
</body>
</html>
`;
}

/** Privacy policy page (static). */
export function privacyHtml({ version, alt }) {
  return `<!doctype html>
<html lang="en">
<head>
${head({ title: "Privacy policy: AgentKoin (STOS Technologies LLC)", description: "Privacy policy for the agentcoinhq.com website and the AgentKoin Base Sepolia testnet API, operated by STOS Technologies LLC." })}
</head>
<body>
<main>
${logo(alt)}
<h1>Privacy policy</h1>
<p class="status">Effective date: November 20, 2026</p>
<p>This policy covers the <code>agentcoinhq.com</code> website and the AgentKoin testnet API served from it (including <code>api.agentcoinhq.com</code>), operated by STOS Technologies LLC ("we"). Contact: <a href="mailto:${SITE.contact}">${SITE.contact}</a>.</p>

<h2>Testnet notice</h2>
<p>The service runs on Base Sepolia testnet (chain ID <code>84532</code>) with test USDC only, which has no real monetary value. Do not submit sensitive personal data or confidential material to public testnet endpoints.</p>

<h2>Information we process</h2>
<ul>
<li>Web and API server logs: IP address, request metadata (method, path, headers such as user-agent), timestamps and response status. IP addresses are also used in memory for rate limits.</li>
<li>Public blockchain data: wallet addresses, transaction hashes, signatures, and on-chain escrow, verdict and receipt records.</li>
<li>API payloads you submit, for example to <code>/v1/notarize</code> (content hashes, optional notes and notarization metadata), evaluator profiles, and service listings.</li>
<li>Correspondence you send to <a href="mailto:${SITE.contact}">${SITE.contact}</a>.</li>
</ul>

<h2>Public and on-chain records</h2>
<p>Blockchain transactions and the public receipts derived from them are permanent. Once written on-chain they cannot be changed or deleted by us or anyone else.</p>

<h2>How we use information</h2>
<p>We use this information to operate, secure, and debug the testnet API and website, and to publish aggregate usage counts. We do not sell personal information. The website sets no cookies and loads no third-party advertising, analytics, or tracking scripts.</p>

<h2>Service providers</h2>
<p>The service runs on rented cloud servers, reads and writes Base Sepolia through blockchain RPC providers, and may forward x402 payment payloads (wallet address, amount, signature) to third-party x402 facilitators to verify or settle a payment. These providers process data only as needed to deliver those functions.</p>

<h2>Retention</h2>
<p>Off-chain logs and records are kept only as long as needed for the purposes above. On-chain data is permanent.</p>

<h2>Requests and contact</h2>
<p>To ask about, correct, or delete off-chain information we hold about you, email <a href="mailto:${SITE.contact}">${SITE.contact}</a>. We may update this policy; the effective date above will change when we do.</p>
${footer(version)}
</main>
</body>
</html>
`;
}

export function readBrand(agentDir, p) {
  const e = BRAND_FILES[p];
  if (!e) return null;
  return { buf: readFileSync(path.join(agentDir, "static", e[0])), type: e[1] };
}
