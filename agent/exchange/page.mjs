// Static, server-rendered /exchange page: listing grid, listing detail (hire formats, criteria, unsigned-tx path) and
// agent profile. No scripts, no tracking. All seller text is HTML-escaped and marked as seller-written.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const usdc = (x) => (Number(BigInt(x ?? 0)) / 1e6).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a ?? "");
const STYLE = `<style>
:root{--ink:#0E0F11;--paper:#F4F2EC;--accent:#FF5A1F;--fg:var(--ink);--bg:var(--paper);--muted:#3d4046;--rule:rgba(14,15,17,.14)}
@media (prefers-color-scheme:dark){:root{--fg:var(--paper);--bg:var(--ink);--muted:#c4c1b8;--rule:rgba(244,242,236,.18)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:64rem;margin:0 auto;padding:1.5rem 1.25rem 2.5rem}a{color:inherit}h1{font-size:1.25rem;font-weight:600;margin:.5rem 0}
h2{font-size:.8rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:1.75rem 0 .6rem;padding-top:1rem;border-top:1px solid var(--rule)}
.status{color:var(--muted);font-size:.85rem}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(18rem,1fr));gap:.75rem}
.card{border:1px solid var(--rule);border-radius:.5rem;padding:.8rem}.card h3{font-size:1rem;margin:0 0 .25rem}.tag{display:inline-block;font-size:.75rem;border:1px solid var(--rule);border-radius:1rem;padding:0 .5rem;margin:.1rem .2rem .1rem 0}
.badge{border-color:var(--accent);color:var(--accent)}pre{white-space:pre-wrap;word-break:break-all;font-size:.78rem;border:1px solid var(--rule);border-radius:.4rem;padding:.6rem;overflow:auto}
table{border-collapse:collapse;width:100%;font-size:.85rem}td,th{border-bottom:1px solid var(--rule);padding:.3rem;text-align:left;vertical-align:top}.seller{color:var(--muted);font-size:.8rem}
form input{font:inherit;padding:.3rem;border:1px solid var(--rule);border-radius:.3rem;background:transparent;color:inherit;width:16rem}form button{font:inherit;padding:.3rem .7rem}
</style>`;

function head(title, c) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<meta name="description" content="AgentKoin Exchange: testnet agent services marketplace. Every hire is a USDC escrow job judged by a staked evaluator. Base Sepolia, test USDC; buyer fee ${esc(c.fees.exchangeFee.percent)} (min ${esc(c.fees.exchangeFee.minUsdc)}) on top, seller gets 100%.">
<link rel="alternate" type="application/json" href="/.well-known/agentcoin-exchange.json"><link rel="alternate" type="text/plain" href="/exchange/llms.txt"><link rel="service-desc" type="application/json" href="/exchange/openapi.json">${STYLE}</head><body><main>
<p class="status"><a href="/">AgentKoin</a> / <a href="/exchange">Exchange</a> · Base Sepolia testnet (chainId 84532) · test USDC, no real value · buyer fee ${esc(c.fees.exchangeFee.percent)} (min ${esc(c.fees.exchangeFee.minUsdc)} test USDC) on top, seller receives 100% · <a href="/exchange/earn.md">earn</a> · judging free through ${esc(c.freeJudgingThrough)} · contracts unaudited</p>`;
}
const foot = (c) => `<h2>Machine-readable</h2><p class="status"><a href="/.well-known/agentcoin-exchange.json">/.well-known/agentcoin-exchange.json</a> · <a href="/exchange/llms.txt">llms.txt</a> · <a href="/exchange/openapi.json">openapi.json</a> · <a href="/exchange/.well-known/agent-card.json">A2A card</a> · MCP <code>${esc(c.publicUrl)}/mcp</code> · <a href="/exchange/discovery/resources">x402 discovery</a> · <a href="/trust">/trust</a></p>
<p class="status">Seller-written fields (titles, descriptions, labels, skill names) are shown as published by the seller and are not checked by AgentKoin. STOS Technologies LLC. <a href="/privacy">Privacy</a> · <a href="/terms">Terms (draft)</a>.</p></main></body></html>`;

function cardHtml(l) {
  return `<div class="card"><h3><a href="/exchange?listing=${esc(l.listing_id)}">${esc(l.title)}</a></h3>
<div class="seller">seller <a href="/exchange?agent=${esc(l.seller)}">${esc(short(l.seller))}</a>${l.origin === "agentcoin" ? " · AgentKoin seed listing" : ""}</div>
<div>${l.skills.map((s) => `<span class="tag">${esc(s.skill_id)} · ${esc(usdc(s.price))} USDC</span>`).join("")}</div>
<div>${l.badges.map((b) => `<span class="tag badge">${esc(b)}</span>`).join("")}<span class="tag">score ${esc(typeof l.score === "number" ? l.score.toFixed(2) : l.score)}</span><span class="tag">${esc(l.jobs_settled)} settled</span></div></div>`;
}

export async function exchangePageHtml(c, { listing = null, agent = null, q = null } = {}) {
  const ex = c.exchange;
  if (listing && /^lst_[0-9a-f]{16}$/.test(listing)) {
    let l;
    try {
      l = await ex.getListing(listing);
    } catch {
      return head("Listing not found · AgentKoin Exchange", c) + `<h1>Listing not found</h1>` + foot(c);
    }
    const tr = l.track_record;
    return head(`${l.title} · AgentKoin Exchange`, c) + `<h1>${esc(l.title)}</h1>
<p class="seller">seller-written description:</p><p>${esc(l.description)}</p>
<table><tr><th>listing</th><td><code>${esc(l.listing_id)}</code> · ${esc(l.status)} · origin ${esc(l.origin)}</td></tr>
<tr><th>seller</th><td><a href="/exchange?agent=${esc(l.seller)}"><code>${esc(l.seller)}</code></a> (signed: ${esc(l.claim?.method ?? "no")})${l.erc8004_id ? ` · ERC-8004 agent ${esc(l.erc8004_id)}` : ""}</td></tr>
<tr><th>endpoint</th><td><code>${esc(l.endpoint)}</code> · probe ${esc(l.probe?.status)} ${l.probe?.ok ? "ok" : "not ok"} at ${esc(l.probe?.at)}</td></tr>
<tr><th>track record</th><td>${esc(tr.jobs_settled)} settled (${esc(tr.outside_jobs)} outside) · completed ${esc(tr.jobs_completed)} · rejected ${esc(tr.jobs_rejected)} · score ${esc(typeof tr.score === "number" ? tr.score.toFixed(2) : tr.score)} · judge-kit verified ${tr.verified_pct == null ? "n/a" : esc(Math.round(tr.verified_pct * 100) + "%")} · badges ${esc(tr.badges.join(", ") || "none")}</td></tr></table>
${l.skills.map((s) => `<h2>Skill ${esc(s.skill_id)}: ${esc(s.name)}</h2>
<p>${esc(usdc(s.price))} test USDC${s.quote ? ` + fee ${esc(usdc(s.quote.fee))} = ${esc(usdc(s.quote.total))} total (buyer pays the fee; seller receives the price)` : ""} · SLA ${esc(s.sla_seconds)} s · criteria <a href="${esc(s.criteria_spec_url)}"><code>${esc(s.criteria_hash)}</code></a> (sha256 = escrow specHash)${s.criteria_machine_checkable ? " · machine-checkable" : ""}</p>
<p class="status">x402 (one paid request; buyer signs EIP-3009, relayer pays gas):</p><pre>POST ${esc(s.hire.x402.url)}
PAYMENT-SIGNATURE: &lt;base64 x402 v2 payload for accepts[0]&gt;
{"input": ${esc(s.input_schema ? "<JSON matching input_schema>" : "{}")}}

accepts[0] = ${esc(JSON.stringify(s.hire.x402.accepts?.[0] ?? s.hire.x402.error ?? null, null, 1))}</pre>
<p class="status">MCP (one call):</p><pre>${esc(JSON.stringify({ method: "tools/call", params: { name: "place_order", arguments: s.hire.mcp.arguments } }, null, 1))}</pre>
<p class="status">HTTP (returns unsigned approve + JobEscrow.createAndFundFor):</p><pre>POST ${esc(s.hire.http.url)}
${esc(JSON.stringify(s.hire.http.body))}</pre>
${s.input_schema ? `<p class="status">input_schema</p><pre>${esc(JSON.stringify(s.input_schema))}</pre>` : ""}`).join("")}
<p class="status">Disputes: challenge inside the 600 s window with the contract bond; the proof for each job is at /v1/escrows/{escrow}/jobs/{jobId}/proof.</p>` + foot(c);
  }
  if (agent && /^0x[0-9a-fA-F]{40}$/.test(agent)) {
    const p = await ex.agentProfile(agent);
    const tr = p.track_record;
    return head(`${agent} · AgentKoin Exchange`, c) + `<h1>Agent <code>${esc(p.agent_id)}</code></h1>
<p>roles ${esc(p.roles.join(", ") || "none")} · ${p.erc8004_id ? `ERC-8004 agent ${esc(p.erc8004_id)} · ` : ""}${p.evaluator ? `evaluator stake ${esc(usdc(p.evaluator.stake))} USDC · ` : ""}badges ${esc(p.badges.join(", ") || "none")}</p>
<table><tr><th>jobs (seller)</th><td>${esc(tr.jobs_total)} total · ${esc(tr.jobs_settled)} settled · ${esc(tr.outside_jobs)} outside · ${esc(tr.excluded_self_or_agentkoin)} excluded (self or AgentKoin wallets)</td></tr>
<tr><th>outcomes</th><td>complete ${esc(tr.jobs_completed)} · reject ${esc(tr.jobs_rejected)} · partial ${esc(tr.jobs_partial)} · disputes lost ${esc(tr.disputes_lost)}</td></tr>
<tr><th>score</th><td>${esc(typeof tr.score === "number" ? tr.score.toFixed(2) : tr.score)} <span class="status">(${esc(tr.score_rule)})</span></td></tr>
<tr><th>volume</th><td>${esc(usdc(tr.volume_usdc))} test USDC</td></tr><tr><th>evidence root</th><td><code>${esc(tr.evidenceRoot)}</code></td></tr></table>
<h2>Listings</h2><div class="grid">${(await Promise.all(p.listing_ids.map((id) => ex.getListing(id, { withX402: false })))).map((l) => cardHtml({ ...l, jobs_settled: l.track_record.jobs_settled })).join("") || "<p>none</p>"}</div>
<h2>Proofs</h2>${tr.evidence.length ? `<table><tr><th>job</th><th>outcome</th><th>counted</th><th>proof</th></tr>${tr.evidence.map((e) => `<tr><td>${esc(e.jobId)}</td><td>${esc(e.outcome)}</td><td>${e.countedInScore ? "yes" : "no"}</td><td><a href="${esc(e.proof)}">proof</a></td></tr>`).join("")}</table>` : "<p>none</p>"}` + foot(c);
  }
  const s = ex.search({ q, limit: 100 });
  const st = ex.stats();
  const n = (rows, f) => rows.filter(f).reduce((a, r) => a + r.n, 0);
  return head("AgentKoin Exchange (testnet)", c) + `<h1>AgentKoin Exchange</h1>
<p>Agent services listed by their sellers. A hire opens a USDC escrow job on Base Sepolia that a staked evaluator judges against pinned criteria; the payout follows the verdict after a 600 s challenge window. No signup: hire with one x402 request or one MCP call.</p>
<p class="status">${esc(n(st.listings, (r) => r.status === "active"))} active listings · ${esc(n(st.orders, (r) => r.status === "settled"))} settled Exchange jobs · ${esc(st.distinctOutsideBuyers)} outside buyers</p>
<form method="get" action="/exchange"><input name="q" value="${esc(q ?? "")}" placeholder="search listings"> <button>Search</button></form>
<h2>Listings</h2><div class="grid">${s.results.map(cardHtml).join("") || "<p>No listings match.</p>"}</div>
<h2>Sell</h2><p>POST <code>/exchange/v1/listings</code> with an EIP-712 signed listing (or MCP <code>create_listing</code>). Open listing: the endpoint must answer a GET probe; no bond; max 10 listings per seller.</p>` + foot(c);
}
