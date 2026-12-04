// AD-069 bug sweep regressions.
// 1. Job proof signature on Base mainnet: the served proof must verify (judge-kit `verify` reported
//    "digest mismatch (proof modified)" for mainnet job 2 because json() dropped `testnet: false` after signing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DUMMY = { AGENTCOIN_ESCROW: "0x0000000000000000000000000000000000000E01", AGENTCOIN_REGISTRY: "0x0000000000000000000000000000000000000E02", AGENTCOIN_ROUTE_FACTORY: "0x0000000000000000000000000000000000000E03" };

function child(code, env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: AGENT, env: { ...clean, ...env }, encoding: "utf8", timeout: 60_000 });
  const line = r.stdout.trim().split("\n").pop();
  try { return JSON.parse(line); } catch { throw new Error(`child failed: ${r.stderr || r.stdout}`); }
}

const PROOF_CODE = `
  const c = await import("./lib/config.mjs");
  // public Anvil dev keys (as in network-base.test.mjs); nothing is sent anywhere
  for (const [k, v] of Object.entries({ RELAYER: c.ANVIL_KEYS.relayer, PROVIDER: c.ANVIL_KEYS.provider, EVALUATOR: c.ANVIL_KEYS.evaluator, OPERATOR: c.ANVIL_KEYS.deployer, DEPLOYER: c.ANVIL_KEYS.deployer })) process.env["AGENTCOIN_" + k + "_KEY"] = v;
  const app = await import("./service/app.mjs");
  const { signEip191 } = await import("./lib/sign.mjs");
  const { jsonReplacerFor } = await import("./lib/network.mjs");
  const agentV = (await import("./lib/job-proof.mjs")).verifyProofSignature;
  const kitV = (await import("../judge-kit/src/verify/job-proof.mjs")).verifyProofSignature;
  const key = c.ANVIL_KEYS.deployer;
  // shape of proofBundle(ev, { links, generatedAt, ...VALUE_LABEL }) + badges, as built in buildJobProof
  const bundle = { schema: "agentkoin-job-proof/v1", escrow: "0xB647158dE59588e1070d616BDB31459d610CE885", chainId: c.CHAIN_ID, jobId: "2", job: { state: "Settled", amount: 12000n }, checks: [{ id: "job-onchain", expected: true }], links: { job: "https://x/v1/jobs/2" }, generatedAt: "2026-12-04T00:00:00.000Z", ...c.VALUE_LABEL };
  // old path: sign the raw bundle, serve through json() (label + network replacer)
  const oldSigned = await signEip191(JSON.parse(JSON.stringify(bundle, (k, x) => typeof x === "bigint" ? x.toString() : x)), key);
  const oldServed = JSON.parse(JSON.stringify({ ...oldSigned, ...c.VALUE_LABEL }, jsonReplacerFor(), 2));
  // new path: signJobProof + the byte-exact proof route body
  const p = await app.signJobProof(bundle, key, c.CHAIN_ID);
  const served = JSON.parse(app.jobProofResponseBody(p));
  const again = JSON.parse(app.jobProofResponseBody(await app.signJobProof(served, key, c.CHAIN_ID)));
  console.log(JSON.stringify({ network: c.NETWORK, old: await kitV(oldServed), kit: await kitV(served), agent: await agentV(served), hasTestnetKey: "testnet" in served, realValue: served.realValue, kid: served.signature.kid, idempotent: JSON.stringify(again) === JSON.stringify(served), amount: served.job.amount }));`;

test("AD-069: job proof served on Base mainnet verifies with judge-kit and the agent verifier (old path reproduced the digest mismatch)", () => {
  const out = child(PROOF_CODE, { AGENTCOIN_NETWORK: "base", ...DUMMY });
  assert.equal(out.network, "base");
  assert.deepEqual(out.old, { valid: false, reason: "digest mismatch (proof modified)" }, "old serve path must reproduce the live bug");
  assert.equal(out.kit.valid, true, JSON.stringify(out.kit));
  assert.equal(out.agent.valid, true, JSON.stringify(out.agent));
  assert.equal(out.hasTestnetKey, false, "mainnet JSON keeps dropping the redundant testnet:false key");
  assert.equal(out.realValue, true);
  assert.match(out.kid, /^did:pkh:eip155:8453:0x[0-9a-fA-F]{40}#secp256k1$/);
  assert.equal(out.idempotent, true, "re-signing a served proof yields the same bytes");
  assert.equal(out.amount, "12000");
});

for (const network of ["base-sepolia", "local"]) {
  test(`AD-069: job proof on ${network}: unchanged labels (testnet key kept) and the signature verifies`, () => {
    const out = child(PROOF_CODE, { AGENTCOIN_NETWORK: network, ...(network === "base-sepolia" ? DUMMY : {}) });
    assert.equal(out.kit.valid, true, JSON.stringify(out.kit));
    assert.equal(out.agent.valid, true);
    assert.equal(out.old.valid, true, "the replacer is identity off mainnet, so the old path was fine there");
    assert.equal(out.hasTestnetKey, true);
  });
}

test("AD-069: the proof route serves the signed proof byte-exact (rawJson), never through json()", () => {
  const src = readFileSync(path.join(AGENT, "service/app.mjs"), "utf8");
  const at = src.indexOf("const proof = await buildJobProof(escrowAddr");
  assert.ok(at > 0);
  const route = src.slice(at, src.indexOf("\n        }\n", at));
  assert.match(route, /return rawJson\(res, 200, proof,/);
  assert.doesNotMatch(route, /return json\(res, 200, proof/);
  const build = src.slice(src.indexOf("async function buildJobProof"), src.indexOf("let notarySeedId"));
  assert.doesNotMatch(build, /signEip191\(/, "job proofs are signed only through signJobProof");
});

// 5. Operator / self checks excluded from the AD-058b funnel counters.
test("AD-069: isOperatorCheck: direct loopback without proxy headers (behind the proxy) or a matching operator token; never public traffic", async () => {
  const { isOperatorCheck } = await import("../service/app.mjs");
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  const T = "t".repeat(40);
  // loopback rule only when deployed behind the proxy (TRUST_PROXY=1)
  assert.equal(isOperatorCheck(req("127.0.0.1"), { trustProxy: true, token: undefined }), true);
  assert.equal(isOperatorCheck(req("::ffff:127.0.0.1"), { trustProxy: true, token: undefined }), true);
  assert.equal(isOperatorCheck(req("::1"), { trustProxy: true, token: undefined }), true);
  assert.equal(isOperatorCheck(req("127.0.0.1"), { trustProxy: false, token: undefined }), false, "local dev/tests: loopback is ordinary traffic");
  // proxied public traffic is never an operator check, whatever the socket address
  for (const h of [{ "x-forwarded-for": "1.2.3.4" }, { "cf-connecting-ip": "1.2.3.4" }, { forwarded: "for=1.2.3.4" }, { "x-real-ip": "1.2.3.4" }]) assert.equal(isOperatorCheck(req("127.0.0.1", h), { trustProxy: true, token: undefined }), false, JSON.stringify(h));
  assert.equal(isOperatorCheck(req("172.17.0.1"), { trustProxy: true, token: undefined }), false);
  // token header: exact match only; off when the env token is unset or short
  assert.equal(isOperatorCheck(req("1.2.3.4", { "x-forwarded-for": "1.2.3.4", "x-agentkoin-operator": T }), { token: T }), true);
  assert.equal(isOperatorCheck(req("1.2.3.4", { "x-agentkoin-operator": T + "x" }), { token: T }), false);
  assert.equal(isOperatorCheck(req("1.2.3.4", { "x-agentkoin-operator": "" }), { token: T }), false);
  assert.equal(isOperatorCheck(req("1.2.3.4", { "x-agentkoin-operator": "short" }), { token: "short" }), false, "tokens under 32 chars are ignored");
  assert.equal(isOperatorCheck(req("1.2.3.4", { "x-agentkoin-operator": T }), { token: undefined }), false);
});

test("AD-069: pay view routes pass the operator flag; operator views are not counted and do not mark the order", async () => {
  const { makeExchangeHttp } = await import("../exchange/http.mjs");
  const calls = [];
  const exchange = { publicUrl: "http://x", contracts: () => ({}), fees: () => ({}), escrowMode: "escrow" };
  const d = { exchange, json: (res, s, b) => { res.s = s; res.b = b; }, send: (res, s, b) => { res.s = s; res.b = b; }, stats: { inc() {} }, mcpTools: () => [], links: {}, version: "t",
    payView: async (id, o) => { calls.push(o.operator); return { state: "awaiting-funding", order_id: id }; }, isOperatorCheck: (req) => req.headers["x-op"] === "1" };
  const h = makeExchangeHttp(d);
  const id = "xo_0123456789abcdef";
  for (const [path, op] of [[`/exchange/v1/orders/${id}/pay`, "1"], [`/exchange/v1/orders/${id}/pay`, "0"], [`/exchange/order/${id}?format=json`, "1"]]) {
    const u = new URL("http://x" + path);
    const res = {};
    assert.equal(await h({ method: "GET", headers: { "x-op": op, accept: "application/json" } }, res, { u, p: u.pathname, ip: "1.1.1.1" }), true);
    assert.equal(res.s, 200);
  }
  assert.deepEqual(calls, [true, false, true]);
  // exchangePayView in the service: counters and the first-view mark are skipped for operator checks
  const src = readFileSync(path.join(AGENT, "service/app.mjs"), "utf8");
  const fn = src.slice(src.indexOf("async function exchangePayView"), src.indexOf("const toolCtx"));
  assert.match(fn, /if \(operator\) return v;[^\n]*\n\s*stats\.inc\("orderPayLinkViews"\);\n\s*if \(v\.state !== "funded"\) exchange\.markPayLinkViewed\(id\);/);
  assert.doesNotMatch(src, /console\.(log|error)\([^)]*OPERATOR_STATS_TOKEN/, "the token is never logged");
});

// 6. Caps wording: the JobEscrow contract caps and the AgentKoin Exchange per-order cap are named separately, from config.
test("AD-069: llms facts keep the JobEscrow contract caps (50 / 500) and the Exchange per-order cap (5) distinct, values from the caller", async () => {
  const { factsLines, pypiLine, PYPI_LINE } = await import("../lib/facts.mjs");
  const fees = { protocolFeeBps: 0, evaluatorFeeBps: 0, exchangeFee: { recipient: "0x00000000000000000000000000000000000000f1", minUsdc: "0.05", firstJobFree: true, byMode: { escrow: { bps: 60 }, direct: { bps: 80 } } } };
  const L = factsLines({ testnet: false, base: "https://agentcoinhq.com", fees, caps: { maxPerJob: 50_000_000n, maxTotalLocked: 500_000_000n }, exchangeMaxJob: 5_000_000n });
  const status = L.find((l) => l.startsWith("- Status:")), pkg = L.find((l) => l.startsWith("- Packages:"));
  assert.match(status, /JobEscrow contract caps 50 USDC per job and 500 USDC locked in total; AgentKoin Exchange cap 5 USDC per order\./);
  assert.match(pkg, /They read the live JobEscrow contract caps before signing \(50 USDC per job, 500 USDC total\); AgentKoin Exchange orders have a separate cap of 5 USDC per order\./);
  assert.doesNotMatch(pkg, /capped at 50 USDC per job/, "the old line implied a single 50 USDC cap for everything");
  // values follow config
  const L2 = factsLines({ testnet: false, base: "https://agentcoinhq.com", fees, caps: { maxPerJob: 20_000_000n, maxTotalLocked: 100_000_000n }, exchangeMaxJob: 3_000_000n });
  assert.match(L2.join("\n"), /JobEscrow contract caps 20 USDC per job and 100 USDC locked in total; AgentKoin Exchange cap 3 USDC per order/);
  assert.match(L2.join("\n"), /\(20 USDC per job, 100 USDC total\); AgentKoin Exchange orders have a separate cap of 3 USDC per order/);
  // no caps passed (testnet, or caps unreadable): launch values, no Exchange clause
  assert.equal(pypiLine(), PYPI_LINE);
  assert.match(PYPI_LINE, /\(50 USDC per job, 500 USDC total\)\.$/);
  for (const l of [status, pkg]) assert.doesNotMatch(l, /escrow fee|escrow is free|\bAG[KC]\b|formerly|testnet|sepolia/i);
  for (const l of [status, pkg]) assert.doesNotMatch(l, /\bAgentCoin\b/);
  // wired from config in both llms surfaces
  const app = readFileSync(path.join(AGENT, "service/app.mjs"), "utf8"), disc = readFileSync(path.join(AGENT, "exchange/discovery.mjs"), "utf8");
  assert.match(app, /exchangeMaxJob: exchange\?\.limits\?\.maxJobAmount \?\? null/);
  assert.match(disc, /exchangeMaxJob: c\.exchange\.limits\?\.maxJobAmount \?\? null/);
  // /exchange/llms.txt gets the contract caps too (ctx.caps from the same deployment record)
  assert.match(app, /payView: exchangePayView, caps: contractCaps,/);
  assert.match(readFileSync(path.join(AGENT, "exchange/http.mjs"), "utf8"), /caps: d\.caps\?\.\(\) \?\? null/);
  // Exchange cap known but contract caps unreadable: the Exchange clause is still stated
  assert.match(pypiLine({ exchangeMaxJob: 5_000_000n }), /\(50 USDC per job, 500 USDC total\); AgentKoin Exchange orders have a separate cap of 5 USDC per order\.$/);
});

// 3/4. 402 header budget: the AD-030 pricing breakdown is body-only in the PAYMENT-REQUIRED header copy.
test("AD-069: headerCopy drops accepts[].extra(.agentcoin).pricing, lists it in bodyOnly, keeps every payment field", async () => {
  const { headerCopy } = await import("../lib/header402.mjs");
  const pricing = { lines: [{ item: "notary", amount: "10000" }, { item: "gas", amount: "2000" }], total: "12000" };
  const exact = { scheme: "exact", network: "eip155:8453", amount: "12000", asset: "0xA", payTo: "0xB", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2", agentcoin: { offer: { amount: "12000" }, pricing } } };
  const escrow = { scheme: "agentcoin-escrow", network: "eip155:8453", amount: "12000", asset: "0xA", payTo: "0xB", extra: { specHash: "0x1", pricing } };
  const pr = { x402Version: 2, error: "", resource: { url: "u" }, accepts: [exact, escrow], extensions: {} };
  const h = headerCopy(pr);
  for (const a of h.accepts) {
    assert.equal(a.extra.pricing, undefined);
    assert.equal(a.extra.agentcoin?.pricing, undefined);
    assert.equal(a.amount, "12000");
  }
  assert.deepEqual(h.accepts[0].extra.agentcoin.offer, { amount: "12000" });
  assert.equal(h.accepts[1].extra.specHash, "0x1");
  assert.ok(h.bodyOnly.includes("accepts[].extra.pricing"));
  assert.deepEqual(pr.accepts[0].extra.agentcoin.pricing, pricing, "the body (input) is not mutated");
  // no pricing in the input: bodyOnly unchanged (v0.5.14 header fixtures stay byte-identical)
  const plain = headerCopy({ ...pr, accepts: [{ ...exact, extra: { name: "USD Coin", version: "2" } }] });
  assert.ok(!plain.bodyOnly.includes("accepts[].extra.pricing"));
});
