// AD-058: /earn pages (HTML, /earn.md, /earn.json), Earn block in llms.txt and /skill.md, /sitemap.xml, agents.json earn index, JSON-LD,
// copy rules, and that signed/hash-pinned artifacts (agent card, manifest, registration, jwks) were not touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { earnFees, earnFeeLine, earnBodyHtml, earnJson, earnJsonLd, earnLlmsBlock, skillMd, sitemapXml } from "../service/earn.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha = (f) => createHash("sha256").update(readFileSync(path.join(AGENT, f))).digest("hex");

// copy rules from Research's brief (Dec 3): applied to every earn surface, both networks
function copyRules(text, label, { mainnet }) {
  assert.doesNotMatch(text, /escrow fee/i, `${label}: no "escrow fee"`);
  assert.doesNotMatch(text, /escrow is free/i, `${label}: no "Escrow is free"`);
  assert.doesNotMatch(text, /formerly/i, `${label}: no "formerly"`);
  assert.doesNotMatch(text, /\bAgentCoin\b/, `${label}: no former product name`);
  assert.doesNotMatch(text, /\bAG[KC]\b/, `${label}: no AGK/AGC ticker`);
  assert.doesNotMatch(text.replace(/"audited":false/g, ""), /(?<!un)audited/i, `${label}: no audit claim`);
  assert.doesNotMatch(text, /\byield\b|\bAPY\b|passive income|get rich|guaranteed (income|returns?|earnings)|you will earn|earn up to/i, `${label}: no earnings promise`);
  assert.doesNotMatch(text, /cryptocurrency|token sale|airdrop/i, `${label}: no crypto framing`);
  if (mainnet) assert.doesNotMatch(text, /testnet|sepolia|84532|test usdc/i, `${label}: mainnet wording`);
}

const FEES = { protocolFeeBps: 0, evaluatorFeeBps: 0, exchangeFeeBps: { escrow: 60, direct: 80 }, exchangeFee: { bps: { escrow: 60, direct: 80 }, min: "50000", minUsdc: "0.05", firstJobFree: "rule text", byMode: { escrow: { bps: 60, min: "50000", cap: null }, direct: { bps: 80, min: "50000", cap: null } } } };
const LIVE = { generatedAt: "2026-12-03T00:00:00.000Z", activeListings: 7, openJobs: 3, activeEvaluators: 2, minStakeBaseUnits: "10000000", settledJobs: 1 };
const CAPS = { maxPerJob: 50_000_000, maxTotalLocked: 500_000_000 };

test("AD-058: earn fee facts come from the fees object, not from constants", () => {
  const f = earnFees(FEES);
  assert.deepEqual([f.escrowBps, f.directBps, f.minUsdc, f.protocolFeeBps, f.evaluatorFeeBps, f.firstJobFree], [60, 80, "0.05", 0, 0, true]);
  assert.match(earnFeeLine(FEES), /0\.6% in escrow mode, 0\.8% in direct mode of the job price, minimum 0\.05 USDC/);
  assert.doesNotMatch(earnFeeLine(FEES), /\bwaived\b|\bwaiver\b|first funded|new buyer/i); // Dec 14 part 5: no new-buyer waiver claim in public copy
  assert.doesNotMatch(earnFeeLine(FEES), /no Exchange fee|charges no/i);
  assert.match(earnFeeLine({ ...FEES, exchangeFee: { ...FEES.exchangeFee, bps: 0, byMode: { escrow: { bps: 0 }, direct: { bps: 0 } } } }), /agentkoin-exchange\.json|Exchange buyer fee/);
  assert.match(earnFeeLine(FEES), /JobEscrow contract fee quote: GET \/v1\/quote\./); assert.doesNotMatch(earnFeeLine(FEES), /\b0 bps\b/i); // Dec 15: no fee-is-0 prose
  const other = { ...FEES, exchangeFee: { ...FEES.exchangeFee, bps: { escrow: 70, direct: 90 }, min: "60000", byMode: { escrow: { bps: 70 }, direct: { bps: 90 } } } };
  assert.match(earnFeeLine(other), /0\.7% in escrow mode, 0\.9% in direct mode.*minimum 0\.06 USDC/);
  assert.match(earnBodyHtml({ fees: other, caps: null, earnLive: null }), /0\.7% \(70 bps\)/);
  assert.match(earnFeeLine({ protocolFeeBps: 0, evaluatorFeeBps: 0 }), /Exchange buyer fee 0% of the job price/);
});

test("AD-058: live rows appear only for fields the service returned; JSON marks the source", () => {
  const withLive = earnBodyHtml({ fees: FEES, caps: CAPS, earnLive: LIVE });
  for (const s of ["Active Exchange listings: <a href=\"/exchange\">7</a>", "Open jobs on the board: <a href=\"/exchange/v1/jobs\">3</a>", "Active staked evaluators: <a href=\"/v1/evaluators\">2</a>", "Minimum evaluator stake (USDC): <a href=\"/v1/evaluators/onboarding\">10</a>", "Settled escrow jobs on this chain: <a href=\"/trust\">1</a>", "generated at 2026-12-03T00:00:00.000Z"]) assert.ok(withLive.includes(s), s);
  const partial = earnBodyHtml({ fees: FEES, caps: null, earnLive: { generatedAt: "t", activeListings: 0 } });
  assert.ok(partial.includes(">0</a>")); assert.doesNotMatch(partial, /Open jobs on the board|Active staked evaluators|Settled escrow jobs/);
  assert.doesNotMatch(earnBodyHtml({ fees: FEES, caps: null, earnLive: null }), /Live data/);
  const j = earnJson({ base: "https://x.test", fees: FEES, caps: CAPS, earnLive: LIVE });
  assert.equal(j.live.activeListings, 7); assert.match(j.live.source, /request time/);
  assert.equal(earnJson({ base: "https://x.test", fees: FEES, caps: null, earnLive: null }).live, null);
});

test("AD-058: earn surfaces state the facts: evaluators unpaid per verdict, capped unaudited beta, USDC only, no token, Exchange name and descriptor", () => {
  const h = earnBodyHtml({ fees: FEES, caps: CAPS, earnLive: LIVE });
  assert.match(h, /<strong>Evaluators are not paid per verdict today\.<\/strong>/);
  assert.match(h, /Capped, unaudited beta\. Per-job cap 50 USDC; total locked cap 500 USDC/);
  assert.match(h, /USDC only; there is no token/);
  assert.match(h, /AgentKoin Exchange is a marketplace for agent services/);
  assert.doesNotMatch(h, /\bwaived\b|\bwaiver\b|first funded|new buyer/i); assert.doesNotMatch(h, /<li>\s*<\/li>|:\s*<\/li>/); assert.doesNotMatch(h, /no Exchange fee|charges no/i);
  const j = earnJson({ base: "https://x.test", fees: FEES, caps: CAPS, earnLive: LIVE });
  assert.equal(j.v, "agentkoin-earn-page/v1"); assert.equal(j.product, "AgentKoin Exchange"); assert.equal(j.descriptor, "a marketplace for agent services");
  assert.equal(j.roles.evaluator.paidPerVerdict, false); assert.equal(j.network.token, false); assert.equal(j.status.audited, false); assert.equal(j.status.earningsPromised, false);
  assert.deepEqual(j.fees.exchangeBuyerFeeBps, { escrow: 60, direct: 80 }); assert.deepEqual(j.fees.jobEscrowFeeBps, { protocol: 0, evaluator: 0 });
  for (const [k, v] of Object.entries(j.links)) if (v !== null) assert.match(v, /^https:\/\/x\.test\//, k); else assert.equal(k, "risks"); // risks page exists on mainnet only
  for (const [l, t] of Object.entries({ html: h, json: JSON.stringify(j), llms: earnLlmsBlock({ base: "https://x.test", fees: FEES }), skill: skillMd({ base: "https://x.test", fees: FEES, caps: null }), ld: earnJsonLd("https://x.test") })) copyRules(t, l, { mainnet: false });
  assert.match(earnLlmsBlock({ base: "https://x.test", fees: FEES }), /^## Earn \(AgentKoin Exchange, a marketplace for agent services\)/);
  assert.match(skillMd({ base: "https://x.test", fees: FEES, caps: null }), /^---\nname: agentkoin\ndescription: .*\n---\n# AgentKoin[\s\S]*\n## Earn\n/);
});

test("AD-058: JSON-LD is valid, schema.org, no crypto type/keyword, and sits in one script tag", () => {
  const t = earnJsonLd("https://agentcoinhq.com");
  assert.equal((t.match(/<script/g) ?? []).length, 1);
  const ld = JSON.parse(t.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ld["@context"], "https://schema.org");
  assert.deepEqual(ld["@graph"].map((x) => x["@type"]), ["WebPage", "ItemList"]);
  assert.equal(ld["@graph"][0].url, "https://agentcoinhq.com/earn");
  assert.doesNotMatch(JSON.stringify(ld), /cryptocurrency|Crypto|Currency|"price"/i);
  assert.equal(ld["@graph"][1].itemListElement.length, 2);
});

test("AD-058: sitemap lists /earn; mainnet-only pages only on mainnet; well-formed", () => {
  const x = sitemapXml({ base: "https://x.test", reportDates: [] });
  assert.match(x, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  for (const p of ["", "/earn", "/exchange", "/skill.md", "/earn.md", "/llms.txt"]) assert.ok(x.includes(`<loc>https://x.test${p}</loc>`), p);
  assert.equal((x.match(/<url>/g) ?? []).length, (x.match(/<\/url>/g) ?? []).length);
  assert.doesNotMatch(x, /lastmod/);
});

const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };
const CHILD = `
const { createApp } = await import("./service/app.mjs");
const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agk-ad058-"));
if (process.env.STATE_JOBS) fs.writeFileSync(path.join(stateDir, "jobs.json"), process.env.STATE_JOBS);
const REF = (await import("viem/accounts")).privateKeyToAccount(process.env.AGENTCOIN_EVALUATOR_KEY).address;
const app = createApp({ stateDir, publicUrl: "https://agentcoinhq.com", caps: { freePerIpPerHour: 100000 },
  activeEvaluators: async () => [{ address: REF, active: true, stake: "10000000", availableExposure: "50000000", default: true, operator: "STOS Technologies LLC" }],
  exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
  exchangeProbe: async () => ({ status: 200, latencyMs: 1 }), exchangeErc8004: async () => null });
await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
const b = "http://127.0.0.1:" + app.server.address().port;
const out = {};
for (const [k, p, accept, method] of JSON.parse(process.env.PATHS)) {
  const r = await fetch(b + p, { method: method ?? "GET", redirect: "manual", headers: { accept: accept ?? "application/json" } });
  out[k] = { s: r.status, ct: r.headers.get("content-type"), loc: r.headers.get("location"), cl: r.headers.get("content-length"), t: await r.text() };
}
app.server.close();
fs.writeFileSync(process.env.OUT, JSON.stringify(out));
process.exit(0);
`;
function run(env, paths, jobs) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-ad058-"));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const OUT = path.join(dir, "o.json");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { cwd: AGENT, env: { ...clean, ...ANVIL, ...env, OUT, PATHS: JSON.stringify(paths), ...(jobs ? { STATE_JOBS: JSON.stringify(jobs) } : {}), RPC_URL: "http://127.0.0.1:9" }, encoding: "utf8", timeout: 120_000 });
  try { return JSON.parse(readFileSync(OUT, "utf8")); } catch { throw new Error(`child failed: ${(r.stderr || r.stdout).slice(-2000)}`); }
}
function mainnetEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-ad058-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  return { AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_ARTIFACTS_DIR: dir };
}

const H = "text/html";
const PATHS = [["earn", "/earn", H], ["earnjson", "/earn", "application/json"], ["earnfmt", "/earn?format=json", H], ["earnmd", "/earn.md", "*/*"], ["earnmdacc", "/earn", "text/markdown"], ["earnj", "/earn.json", H], ["earnhead", "/earn", H, "HEAD"], ["slash", "/earn/", H],
  ["skill", "/skill.md", "*/*"], ["sitemap", "/sitemap.xml", "*/*"], ["robots", "/robots.txt", "*/*"], ["llms", "/llms.txt", "text/plain"], ["agents", "/.well-known/agents.json"], ["card", "/.well-known/agent-card.json"], ["manifest", "/.well-known/agentcoin-trust.json"],
  ["home", "/", H], ["exllms", "/exchange/llms.txt", "text/plain"], ["gs", "/get-started", H]];
const parse = (o, k) => JSON.parse(o[k].t);

for (const mainnet of [true, false]) {
  test(`AD-058: ${mainnet ? "mainnet" : "testnet"} app serves /earn (HTML, markdown, JSON), /skill.md, /sitemap.xml, llms Earn block, agents.json earn index`, () => {
    const o = run(mainnet ? mainnetEnv() : { AGENTCOIN_NETWORK: "base-sepolia" }, PATHS);
    // HTML
    assert.equal(o.earn.s, 200); assert.match(o.earn.ct, /^text\/html/);
    assert.equal(o.slash.s, 200); assert.equal(o.earnhead.s, 200); assert.equal(o.earnhead.t, "");
    assert.match(o.earn.t, /<h1>Earn on AgentKoin Exchange<\/h1>/);
    assert.match(o.earn.t, /<link rel="canonical" href="https:\/\/agentcoinhq\.com\/earn">/);
    const scripts = o.earn.t.match(/<script[^>]*>/g) ?? [];
    assert.deepEqual(scripts, ['<script type="application/ld+json">']);
    const ld = JSON.parse(o.earn.t.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
    assert.equal(ld["@graph"][0]["@type"], "WebPage");
    for (const l of ['href="/earn.json"', 'href="/earn.md"', 'href="/exchange/earn.md"', 'href="/v1/evaluators/onboarding"']) assert.ok(o.earn.t.includes(l), l);
    assert.match(o.earn.t, /Evaluators are not paid per verdict today/);
    // fees rendered from the running config: mainnet default is 0.6% escrow / 0.8% direct / 0.05 USDC; testnet is whatever its config says
    const jf = JSON.parse(o.earnjson.t).earn.fees;
    const pc = (b) => `${b / 100}% (${b} bps)`;
    assert.ok(o.earn.t.includes(`Exchange buyer fee, escrow mode: ${pc(jf.exchangeBuyerFeeBps.escrow)}`)); assert.ok(o.earn.t.includes(`direct mode: ${pc(jf.exchangeBuyerFeeBps.direct)}`)); assert.ok(o.earn.t.includes(`minimum: ${jf.exchangeFeeMinUsdc} USDC`));
    if (mainnet) { assert.deepEqual(jf.exchangeBuyerFeeBps, { escrow: 60, direct: 80 }); assert.equal(jf.exchangeFeeMinUsdc, "0.05"); }
    assert.doesNotMatch(o.earn.t, /\bwaived\b|\bwaiver\b|first funded|new buyer/i); assert.doesNotMatch(o.earn.t, /no Exchange fee|charges no/i);
    assert.match(o.earn.t, /JobEscrow contract fee quote: GET \/v1\/quote/); assert.doesNotMatch(o.earn.t, /\b0 bps\b|evaluator fee is/i);
    // JSON via Accept, ?format, and /earn.json: identical structured document
    for (const k of ["earnjson", "earnfmt", "earnj"]) { assert.equal(o[k].s, 200, k); assert.match(o[k].ct, /application\/json/, k); }
    const pj = parse(o, "earnjson"); assert.equal(pj.v, "agentkoin-page/v1"); assert.equal(pj.path, "/earn"); assert.match(pj.markdown, /Evaluators are not paid per verdict today/);
    const j = pj.earn;
    assert.equal(j.v, "agentkoin-earn-page/v1"); assert.equal(j.network.chainId, mainnet ? 8453 : 84532); assert.equal(j.network.realValue, mainnet);
    assert.equal(o.earnfmt.t, o.earnjson.t); assert.equal(o.earnj.t, o.earnjson.t);
    assert.equal(j.roles.evaluator.paidPerVerdict, false);
    assert.ok(j.live && typeof j.live.generatedAt === "string", "live block present and timestamped");
    if (mainnet) assert.deepEqual(j.status.caps, { perJobUsdc: "50", totalLockedUsdc: "500" });
    // markdown
    for (const k of ["earnmd", "earnmdacc"]) { assert.equal(o[k].s, 200, k); assert.match(o[k].ct, /^text\/markdown/, k); }
    assert.equal(o.earnmd.t, o.earnmdacc.t);
    assert.match(o.earnmd.t, /\n# Earn on AgentKoin Exchange\n/); assert.match(o.earnmd.t, /Evaluators are not paid per verdict today/);
    // skill.md
    assert.equal(o.skill.s, 200); assert.match(o.skill.ct, /^text\/markdown/);
    assert.match(o.skill.t, /^---\nname: agentkoin\n/); assert.match(o.skill.t, /\n## Earn\n/); assert.ok(o.skill.t.includes("https://agentcoinhq.com/earn"));
    // sitemap + robots
    assert.equal(o.sitemap.s, 200); assert.match(o.sitemap.ct, /^application\/xml/);
    assert.ok(o.sitemap.t.includes("<loc>https://agentcoinhq.com/earn</loc>")); assert.ok(o.sitemap.t.includes("<loc>https://agentcoinhq.com</loc>"));
    assert.equal(o.robots.t, "User-agent: *\nAllow: /\n\nSitemap: https://agentcoinhq.com/sitemap.xml\n");
    assert.equal(o.sitemap.t.includes("/risks"), mainnet);
    // llms.txt Earn block, placed before the arbiter section
    assert.ok(o.llms.t.includes("\n## Earn (AgentKoin Exchange, a marketplace for agent services)\n")); if (o.llms.t.includes("## Arbiter")) assert.ok(o.llms.t.indexOf("## Earn (") < o.llms.t.indexOf("## Arbiter"));
    assert.match(o.llms.t, /Evaluators are not paid per verdict today/); if (mainnet) assert.match(o.llms.t, /0\.6% in escrow mode, 0\.8% in direct mode of the job price, minimum 0\.05 USDC/);
    // agents.json: earn index added, existing keys unchanged
    const ag = parse(o, "agents");
    assert.equal(ag.discovery.earn, "https://agentcoinhq.com/earn"); assert.equal(ag.discovery.skill, "https://agentcoinhq.com/skill.md"); assert.equal(ag.discovery.sitemap, "https://agentcoinhq.com/sitemap.xml");
    assert.deepEqual(ag.earn, { v: "agentkoin-earn-index/v1", roles: ["provider", "evaluator"], page: "https://agentcoinhq.com/earn", json: "https://agentcoinhq.com/earn.json", markdown: "https://agentcoinhq.com/earn.md", guide: "https://agentcoinhq.com/exchange/earn.md", opportunityFeed: "https://agentcoinhq.com/exchange/v1/earn", mcpTool: "find_earning_opportunities", evaluatorPaidPerVerdict: false, earningsPromised: false });
    for (const k of ["agentCard", "mcpServerCard", "openapi", "x402", "jwks", "trustManifest", "llms", "exchange", "exchangeLlms", "exchangeOpenapi", "exchangeAgentCard"]) assert.ok(ag.discovery[k], k);
    // signed / pinned artifacts: no earn skills added, signature intact
    const card = parse(o, "card"); assert.ok(!/earn/i.test(JSON.stringify(card.skills ?? [])), "agent card carries no earn skills (signed)"); if (!mainnet) assert.ok(card.signatures?.length);
    // copy rules on every earn surface
    for (const k of ["earn", "earnjson", "earnmd", "skill", "sitemap"]) copyRules(o[k].t, k, { mainnet });
    copyRules(o.llms.t.slice(o.llms.t.indexOf("## Earn (")), "llms Earn block", { mainnet });
    // existing pages still carry their content
    assert.equal(o.home.s, 200); assert.equal(o.gs.s, 200); assert.equal(o.exllms.s, 200);
  });
}

test("AD-058: signed/hash-pinned artifacts on disk are byte-identical to the live (0.5.40-ad056c) files", () => {
  const PIN = { "artifacts/agent-card.json": "8df2951f244049da7c0b17a440121e064dcf459f09cc2deb923a82783cb4d81a", "artifacts/agent-registration.json": "1c3368bdee7bc79d74cd4e4cd47d2eff3552ba6454455296292f42e26eda2140", "artifacts/agent-registration.sig.json": "79dc9df44c5cdb9ea1f972cb004215260350112a620b1c8e984500370ec84145", "artifacts/jwks.json": "a81ca62c602aac01388e56c091550e3c792de954139378d826801cb2973c26d2", "artifacts/trust-manifest.json": "bf3f96f38a0f0e29f7aa49c529be792120836b7079a2be590921eee2ff471174" };
  for (const [f, h] of Object.entries(PIN)) assert.equal(sha(f), h, f);
});
