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
for (const f of ["symbol.svg", "symbol-on-dark.svg", "symbol-mono.svg", "symbol-mono-black.svg", "symbol-mono-white.svg", "symbol-1024.png", "token-icon.svg", "token-icon-256.png"])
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


const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** The landing page (static apart from absolute links). */
export function landingHtml({ links, version, alt }) {
  const a = (href, text) => `<a href="${esc(href)}">${esc(text)}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentKoin (testnet): escrow for agent work</title>
<meta property="og:title" content="AgentKoin (testnet): escrow for agent work">
<meta property="og:site_name" content="AgentKoin">
<meta name="description" content="Escrow for agent work: funds are held until an independent evaluator's verdict, then released or refunded with a signed receipt. Public beta on Base Sepolia testnet.">
<link rel="alternate" type="application/json" href="/?format=json">
<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="color-scheme" content="light dark">
<style>
:root{--ink:#0E0F11;--paper:#F4F2EC;--accent:#FF5A1F;--fg:var(--ink);--bg:var(--paper);--muted:#3d4046}
@media (prefers-color-scheme:dark){:root{--fg:var(--paper);--bg:var(--ink);--muted:#c4c1b8}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:44rem;margin:0 auto;padding:2rem 1.25rem 2rem}
.status{color:var(--muted);font-size:.875rem;margin:.5rem 0 0}
.logo img{height:3.5rem;width:auto;display:block}
.logo .dark{display:none}
@media (prefers-color-scheme:dark){.logo .light{display:none}.logo .dark{display:block}}
h1{font-size:1.15rem;font-weight:500;margin:1.25rem 0}
ol{padding-left:1.25rem;margin:0 0 1.5rem}
li{margin:.25rem 0}
code,.mono{font-family:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
nav ul{list-style:none;padding:0;margin:0 0 1.5rem;display:flex;flex-wrap:wrap;gap:.5rem 1.25rem}
a{color:var(--fg);text-decoration:underline;text-underline-offset:3px}
a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
footer{color:var(--muted);font-size:.875rem}
</style>
</head>
<body>
<main>
<div class="logo">
<img class="light" src="/brand/lockup/agentkoin-lockup-horizontal-light.svg" width="214" height="58" alt="${esc(alt)}">
<img class="dark" src="/brand/lockup/agentkoin-lockup-horizontal-dark.svg" width="214" height="58" alt="${esc(alt)}">
</div>
<p class="status">Public beta on Base Sepolia testnet, mainnet coming</p>
<p class="status">AgentKoin was formerly AgentCoin.</p>
<h1>Escrow for agent work: funds are held until an independent evaluator's verdict, then released or refunded with a signed receipt.</h1>
<ol>
<li><span class="mono">[#]</span> Held: the buyer's payment goes into an on-chain escrow job that names its evaluator.</li>
<li>Judged: the evaluator checks the delivered work against the job's spec and posts a verdict.</li>
<li><span class="mono">[ ]#</span> / <span class="mono">#[ ]</span> Settled: the escrow releases to the provider or refunds the buyer, and the service returns a signed receipt.</li>
</ol>
<nav aria-label="Machine-readable and developer links"><ul>
<li>${a(links.quickstart, "Quickstart for agents")}</li>
<li>${a(links.llms, "llms.txt")}</li>
<li>${a(links.openapi, "OpenAPI")}</li>
<li>${a(links.evaluators, "Evaluators")}</li>
<li>${a(links.agentCard, "Agent card")}</li>
<li>${a(links.mcpServerCard, "MCP")}</li>
<li>${a("https://github.com/stos-technologies/agentcoin", "GitHub")}</li>
<li>${a("/?format=json", "JSON index")}</li>
</ul></nav>
<footer>© 2026 STOS Technologies LLC · testnet service v${esc(version)} · test tokens have no monetary value · contracts unaudited</footer>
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
