// AD-047d: per-mode top-level fees, payout timing before signing, OrderIntentV2 (binds mode/seller/price/fee/total/criteria hash),
// explicit fee_status, and render-time removal of internal drafting notes from the legal drafts.
import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, keccak256, toBytes } from "viem";
import { Exchange } from "../exchange/exchange.mjs";
import { OrderIntents, ORDER_INTENT_V2_TYPES } from "../exchange/orderintent.mjs";
import { feeLine } from "../exchange/discovery.mjs";
import { stripInternalNotes, risksHtml, privacyDraftHtml } from "../service/landing.mjs";
import { ABI } from "../lib/config.mjs";
import { jcs } from "../lib/canonical.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ESCROW = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D";
const FACTORY = "0x32174eFD01e600E621Cf3f0D19Ff694483B19b95";
const acct = () => privateKeyToAccount(generatePrivateKey());
const seller = acct(), buyer = acct(), buyer2 = acct(), REF = acct(), FEE = acct(), internal = acct();

function mk({ escrowDefault = "optin", escrowFeeBps = 60, timing = { version: 1, challengeWindow: 172800, evalWindow: 86400, instantThreshold: 1_000_000n, readAt: "2026-11-28T00:00:00.000Z" }, firstJobFree = true } = {}) {
  const db = new Database(":memory:");
  let t = Date.parse("2026-11-28T12:00:00Z");
  const ex = new Exchange({
    db, publicUrl: "https://ex.test", now: () => t, signerKey: generatePrivateKey(), internalAddresses: () => [internal.address, REF.address], referenceEvaluator: REF.address,
    feeRecipient: FEE.address, escrowDefault, escrowFeeBps, firstJobFree, limits: { maxJobAmount: 100_000_000n },
    payoutTiming: () => timing,
    chain: { usdc: USDC, escrow: ESCROW, escrowAbi: ABI.escrow, routeFactory: FACTORY, readJob: async () => null, routeFor: async (o) => getAddress("0x" + keccak256(toBytes(jcs({ ...o, amount: String(o.amount), deadlineSeconds: String(o.deadlineSeconds) }))).slice(26)), verifyFeeTransfer: async () => true },
    evaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true }],
    probe: async () => ({ status: 200, latencyMs: 1 }),
    fetchBytes: async () => Buffer.from("{}"),
  });
  new OrderIntents(ex, {});
  return { ex, now: () => t };
}
async function makeListing(ex, now, price = "20000000") {
  const l = { title: "Summarize", endpoint: "https://seller.example/api", protocols: ["http"], labels: ["summarize"], skills: [{ skill_id: "summarize", name: "Summarize", price, sla_seconds: 3600, deliverable_schema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } } }] };
  const e = await ex.createListing({ listing: l, seller: seller.address }).catch((x) => x);
  const exp = String(Math.floor(now() / 1000) + 600);
  const td = ex.typedData(seller.address, e.extra.normalisedListing, exp);
  const signature = await seller.signTypedData({ ...td, message: { ...td.message, expiresAt: BigInt(exp) } });
  return (await ex.createListing({ listing: l, seller: seller.address, expiresAt: exp, signature })).listing;
}
const signV2 = (who, td) => who.signTypedData({ ...td, message: { ...td.message, price: BigInt(td.message.price), fee: BigInt(td.message.fee), total: BigInt(td.message.total), expiresAt: BigInt(td.message.expiresAt), nonce: BigInt(td.message.nonce) } });

test("AD-047d item 3: optin fees() has no single top-level rate; escrow-only keeps numbers; feeLine has no [object Object]", () => {
  const { ex } = mk();
  const f = ex.fees();
  assert.deepEqual(f.exchangeFeeBps, { escrow: 60, direct: 80 });
  assert.deepEqual(f.exchangeFee.bps, { escrow: 60, direct: 80 });
  assert.equal(f.exchangeFee.percent, "0.6% escrow / 0.8% direct");
  assert.deepEqual(f.exchangeFee.minAppliesBelow, { escrow: String((50000n * 10000n) / 60n), direct: "6250000" });
  const line = feeLine({ fees: f, freeJudgingThrough: "x" });
  assert.doesNotMatch(line, /object Object|undefined/);
  assert.match(line, /60 bps \(0\.6%\) on escrow orders, 80 bps \(0\.8%\) on direct orders/);
  const { ex: ex2 } = mk({ escrowDefault: "always", escrowFeeBps: undefined });
  assert.equal(ex2.fees().exchangeFeeBps, 80);
  assert.equal(ex2.fees().exchangeFee.percent, "0.8%");
});

test("AD-047d item 6: escrow quote/hire head carries payout timing from the on-chain config option; direct says immediate", async () => {
  const { ex, now } = mk({ timing: { version: 3, challengeWindow: 7200, evalWindow: 600, instantThreshold: 0n, readAt: "t" } });
  const l = await makeListing(ex, now);
  const o = await ex.hire({ listing_id: l.listing_id, buyer: buyer.address, mode: "escrow" });
  assert.equal(o.payout_timing.challenge_window_seconds, 7200, "value comes from the option, not a constant");
  assert.match(o.payout_timing.when, /2h challenge window \(7200 s\)/);
  assert.match(o.payout_timing.source, /config v3/);
  assert.equal(o.payout_timing.instant_release, "off");
  const d = await ex.hire({ listing_id: l.listing_id, buyer: buyer2.address, mode: "direct" });
  assert.match(d.payout_timing.when, /^immediately/);
  const cards = ex.cardQuotes(ex._row(l.listing_id), ex._row(l.listing_id).doc.skills[0]);
  assert.equal(cards.escrow.payout_timing.challenge_window_seconds, 7200);
  const { ex: ex3, now: n3 } = mk({ timing: null });
  const l3 = await makeListing(ex3, n3);
  const o3 = await ex3.hire({ listing_id: l3.listing_id, buyer: buyer.address, mode: "escrow" });
  assert.equal(o3.payout_timing.challenge_window_seconds, null, "unknown until read; never a hardcoded default");
});

test("AD-047d item 7: OrderIntentV2 binds terms (409 TERMS_CHANGED on a different fee); v1 still verifies; fee_status explicit", async () => {
  const { ex: exF, now: nF } = mk();
  const lF = await makeListing(exF, nF);
  const first = await exF.intents.hire({ listing_id: lF.listing_id, skill_id: "summarize", buyer: buyer.address, input: { text: "hi" }, mode: "direct" });
  assert.equal(first.fee_status, "waived-first-job", "first order of a new buyer wallet");
  const { ex, now } = mk({ firstJobFree: false });
  const l = await makeListing(ex, now);
  const exp = Math.floor(now() / 1000) + 600;
  const input = { text: "hi" };
  // unsigned path suggests v2 when the mode is known
  const u = await ex.intents.hire({ listing_id: l.listing_id, skill_id: "summarize", buyer: buyer.address, input, mode: "direct" });
  assert.equal(u.deprecated.orderIntent.intent_version, 2);
  assert.equal(u.deprecated.orderIntent.eip712_v2.primaryType, "OrderIntentV2");
  assert.deepEqual(ORDER_INTENT_V2_TYPES.OrderIntentV2.map((x) => x.name).filter((n) => ["mode", "seller", "price", "fee", "total", "criteriaHash"].includes(n)), ["mode", "seller", "price", "fee", "total", "criteriaHash"]);
  assert.equal(u.fee_status, "due");
  // v2 signed for buyer2 (fee due) in escrow mode
  const terms = ex.intents.terms({ buyer: buyer2.address, listingId: l.listing_id, skillId: "summarize", mode: "escrow" });
  assert.equal(terms.fee, "120000"); // 0.6% of 20 USDC
  assert.equal(terms.total, "20120000");
  assert.equal(terms.seller, seller.address);
  assert.match(terms.criteriaHash, /^0x[0-9a-f]{64}$/);
  const base = { buyer: buyer2.address, listingId: l.listing_id, skillId: "summarize", input, evaluator: null };
  const td = ex.intents.typedDataV2({ ...base, terms, expiresAt: exp, nonce: 7 });
  const sig = await signV2(buyer2, td);
  const v = await ex.intents.hire({ listing_id: l.listing_id, skill_id: "summarize", buyer: buyer2.address, input, mode: "escrow", signature: sig, expiresAt: String(exp), nonce: "7", intent_version: 2 });
  assert.equal(v.agentVerification.intent_version, 2);
  assert.equal(v.agentVerification.terms_bound, true);
  assert.equal(v.agentVerification.signed_terms.fee, "120000");
  assert.equal(v.fee_status, "due");
  assert.equal(ex.orderView(ex._order(v.order_id)).fee_status, "due");
  // same v2 terms but signed as direct: server recomputes direct terms (0.8%), so the signature no longer matches -> 409
  const tdBad = ex.intents.typedDataV2({ ...base, terms: { ...terms, mode: "direct" }, expiresAt: exp, nonce: 8 });
  const bad = await ex.intents.hire({ listing_id: l.listing_id, skill_id: "summarize", buyer: buyer2.address, input, mode: "direct", signature: await signV2(buyer2, tdBad), expiresAt: String(exp), nonce: "8", intent_version: 2 }).catch((e) => e);
  assert.equal(bad.status, 409);
  assert.equal(bad.extra.code, "TERMS_CHANGED");
  assert.equal(bad.extra.current_terms.fee, "160000");
  // auto-detect (no intent_version): a v2 signature is accepted
  const td9 = ex.intents.typedDataV2({ ...base, terms: ex.intents.terms({ ...base, mode: "direct" }), expiresAt: exp, nonce: 9 });
  const v9 = await ex.intents.hire({ listing_id: l.listing_id, skill_id: "summarize", buyer: buyer2.address, input, mode: "direct", signature: await signV2(buyer2, td9), expiresAt: String(exp), nonce: "9" });
  assert.equal(v9.agentVerification.intent_version, 2);
  // v1 (old clients) still verifies, marked terms_bound:false
  const td1 = ex.intents.typedData({ ...base, expiresAt: exp, nonce: 10 });
  const s1 = await buyer2.signTypedData({ ...td1, message: { ...td1.message, expiresAt: BigInt(exp), nonce: 10n } });
  const v1 = await ex.intents.hire({ listing_id: l.listing_id, skill_id: "summarize", buyer: buyer2.address, input, mode: "direct", signature: s1, expiresAt: String(exp), nonce: "10" });
  assert.equal(v1.agentVerification.intent_version, 1);
  assert.equal(v1.agentVerification.terms_bound, false);
  // direct receipt without fee proof -> fee_status unproven; with proof -> collected
  const unp = await ex.recordDirectPayment(v1.order_id, { paymentTx: "0x" + "a".repeat(64) }).catch((e) => e);
  assert.equal(unp.status, 402);
  assert.equal(ex.orderView(ex._order(v1.order_id)).fee_status, "unproven");
  const paid = await ex.recordDirectPayment(v1.order_id, { paymentTx: "0x" + "a".repeat(64), feeTx: "0x" + "b".repeat(64) });
  assert.equal(paid.status, "paid");
  assert.equal(paid.fee_status, "collected");
});

test("AD-047d item 5: internal [CARTER/DEVELOPER/LAWYER/CONFIRM/SOFTENED] notes are removed at render; placeholders stay", () => {
  const md = "# T\n\n- Direct pay is final. `[CARTER: confirm wording.]`\n- Window: 48 hours (`[CARTER/DEVELOPER: confirm deployed value]`).\n- **Server logs:** `[CARTER: choose, e.g. 30 or 90 days]`. We keep logs.\n- we have `[not yet had / had an audit. CARTER: state which]`.\n- Effective `[DATE OF MAINNET LAUNCH]`. `[LAWYER: confirm]` `[CONFIRM at launch]` `[SOFTENED from the original claim, see report.]`\n";
  const out = stripInternalNotes(md);
  assert.doesNotMatch(out, /CARTER|DEVELOPER|LAWYER|CONFIRM|SOFTENED/);
  assert.match(out, /Direct pay is final\.\n/);
  assert.match(out, /48 hours\./);
  assert.match(out, /\*\*Server logs:\*\*\. We keep logs\./);
  assert.match(out, /\[not yet had \/ had an audit\.\]/);
  assert.match(out, /\[DATE OF MAINNET LAUNCH\]/);
  for (const h of [risksHtml({ md, version: "v" }), privacyDraftHtml({ md, version: "v" })]) assert.doesNotMatch(h, /CARTER|DEVELOPER|LAWYER|SOFTENED/);
});

// base (mainnet) app: llms.txt Exchange line per mode, /docs/interface.json served, /risks + /privacy without internal notes, no [object Object]
function child(code, env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: AGENT, env: { ...clean, ...env }, encoding: "utf8", timeout: 60_000 });
  const line = r.stdout.trim().split("\n").pop();
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`child failed: ${r.stderr || r.stdout}`);
  }
}
const ANVIL = { AGENTCOIN_RELAYER_KEY: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", AGENTCOIN_PROVIDER_KEY: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", AGENTCOIN_EVALUATOR_KEY: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", AGENTCOIN_DEPLOYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", AGENTCOIN_OPERATOR_KEY: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" };
const PROBE = (paths) => `const { createApp } = await import("./service/app.mjs");
  const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");
  const app = createApp({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "agk-t-")), publicUrl: "https://agentcoinhq.com" });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r)); const b = "http://127.0.0.1:" + app.server.address().port; const o = {};
  for (const [m, p, body] of ${JSON.stringify(paths)}) { const r = await fetch(b + p, { method: m, headers: { "content-type": "application/json", accept: "text/html" }, body: body ? JSON.stringify(body) : undefined }); o[m + " " + p] = { s: r.status, t: (await r.text()).slice(0, 20000) }; }
  app.server.close(); console.log(JSON.stringify(o)); process.exit(0);`;

test("AD-047d items 1, 2, 5 (base app): llms per-mode fees, /docs/interface.json 200, notes stripped on /risks and /privacy", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-047d-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  const draft = path.join(dir, "privacy.md");
  writeFileSync(draft, "# Title\n\n## 1. Short\n\n- **We** keep logs. `[CARTER: choose 30 or 90 days]`\n- No KYC. `[CARTER/LAWYER: confirm]`\n");
  const risk = path.join(dir, "risk.md");
  writeFileSync(risk, "# Risk\n\n## Fees\n\n- Fees can **never exceed 5%**. `[DEVELOPER: confirm deployed value]`\n");
  const env = { ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_PRIVACY_DRAFT: draft, AGENTCOIN_RISK_DRAFT: risk, AGENTCOIN_ARTIFACTS_DIR: dir, RPC_URL: "http://127.0.0.1:9" };
  const o = child(PROBE([["GET", "/llms.txt"], ["GET", "/docs/interface.json"], ["GET", "/risks"], ["GET", "/privacy"], ["GET", "/QUICKSTART-AGENTS.md"], ["GET", "/exchange/v1/fees"], ["GET", "/exchange/llms.txt"]]), env);
  const llms = o["GET /llms.txt"];
  assert.equal(llms.s, 200);
  const line = llms.t.split("\n").find((l) => l.startsWith("- AgentKoin Exchange"));
  assert.ok(line, "Exchange line present");
  assert.doesNotMatch(line, /fees 0|every hire is an escrow job|testnet/);
  assert.match(line, /"escrow".*"direct"/);
  assert.match(line, /buyer fee 0\.6% escrow \/ 0\.8% direct, minimum 0\.05 USDC, no cap/); assert.doesNotMatch(line, /\bfree\b/i); // Dec 14 copy fix
  const di = o["GET /docs/interface.json"];
  assert.equal(di.s, 200);
  assert.match(di.t, /"v": ?"agentcoin-interface\/0\.1\.2"/); // body is truncated to 20 kB by the probe
  assert.doesNotMatch(di.t, /127\.0\.0\.1:4020/);
  for (const k of ["GET /risks", "GET /privacy"]) {
    assert.equal(o[k].s, 200, k);
    assert.doesNotMatch(o[k].t, /CARTER|DEVELOPER|LAWYER/, k);
  }
  assert.match(o["GET /privacy"].t, /<strong>We<\/strong> keep logs\./);
  for (const [k, v] of Object.entries(o)) assert.doesNotMatch(v.t, /\[object Object\]/, k);
});

// ---------------- AD-047e ----------------
import { publicDraft, liveFeeText, LAUNCH_DATE } from "../service/landing.mjs";
const FEES = { byMode: { escrow: { bps: 60 }, direct: { bps: 80 } }, bps: { escrow: 60, direct: 80 }, minUsdc: "0.05", firstJobFree: true };
const RISK_MD = `# Risk

> **DRAFT. Not reviewed by an attorney (Carter chose to skip lawyer review).** Bracketed \`[ ]\` items need Carter's decision before publishing. Fees were checked against the deployed contracts on Nov 23, 2026. Re-check any other contract fact before publishing.

**Effective date:** \`[DATE OF MAINNET LAUNCH]\`   **Operator:** STOS

## 17. Fees
- The **AgentKoin Exchange** charges the **buyer** a fee of **0.8% of the job price, with a minimum of 0.05 USDC**, paid on top. \`[CARTER: confirm the 0.8% / 0.05 USDC applies to mainnet.]\`
- **escrow fees can never exceed 5% in total: the contract enforces this ceiling**. The fee is the larger of the listed rate (0.6% escrow, 0.8% direct, rounded up) and 0.05 USDC.
- **Opt-in discount:** Exchange orders that opt in to escrow pay a 0.6% buyer fee (minimum 0.05 USDC) instead of 0.8%.

## 20. Changes
Using escrow after a change means you accept it; the version you accepted when opting in is \`[VERSION / DATE]\`.
`;
const PRIV_MD = `# Privacy

> **DRAFT. NOT REVIEWED BY AN ATTORNEY.** Do not publish until a lawyer has read it and Carter has filled the \`[BRACKETED]\` items. Drafted Nov 23, 2026, from the policy previously served at \`/privacy\` (source: \`agent/service/landing.mjs\`).

**Effective date:** \`[DATE OF MAINNET LAUNCH]\`

- **Cloud hosting / servers:** \`[CARTER: name the hosting provider]\`
- **Server logs:** \`[CARTER: choose, e.g. 30 or 90 days]\`. We keep logs only as long as needed.
- **Email:** as long as needed to handle your request, then per \`[RETENTION PERIOD]\`.
- See [the Security page](https://agentcoinhq.com/security).

Smart contracts can have bugs, and we have \`[not yet had / had an independent audit of the contracts. CARTER: state which]\`. See the Security page.

## Gaps only Carter can fill (summary)
1. **Hosting provider(s)**.
`;

test("AD-047e (a, b): banners keep DRAFT but drop Carter/publishing sentences; launch date filled; other placeholders hidden with their clause", () => {
  const r = publicDraft(RISK_MD, { fees: FEES });
  const p = publicDraft(PRIV_MD);
  for (const t of [r, p]) {
    assert.doesNotMatch(t, /Carter|CARTER|publish|Drafted|source: `/);
    assert.doesNotMatch(t, /\[[A-Z][A-Z /]+\]|`\[/, "no placeholder left");
    assert.match(t, new RegExp(`\\*\\*Effective date:\\*\\* ${LAUNCH_DATE}`));
  }
  assert.match(r, /^> \*\*DRAFT\. Not reviewed by an attorney\.\*\* Fees were checked against the deployed contracts on Nov 23, 2026\.$/m);
  assert.match(p, /^> \*\*DRAFT\. NOT REVIEWED BY AN ATTORNEY\.\*\*$/m);
  assert.match(r, /means you accept it\.\n/);
  assert.match(p, /- \*\*Email:\*\* as long as needed to handle your request\.\n/);
  assert.match(p, /- \*\*Server logs:\*\* We keep logs only as long as needed\./);
  assert.doesNotMatch(p, /Cloud hosting/, "an item whose only value was a note is hidden");
  assert.match(p, /\[the Security page\]\(https:\/\/agentcoinhq\.com\/security\)/, "markdown links survive");
  assert.match(p, /Smart contracts can have bugs\. See the Security page\./);
  assert.doesNotMatch(p, /Gaps only/);
  assert.equal(LAUNCH_DATE, "November 23, 2026");
});

test("AD-047e (c): risks fee text per mode from the live fee config; 5% escrow cap wording kept", () => {
  const r = publicDraft(RISK_MD, { fees: FEES });
  assert.match(r, /\*\*0\.6% of the job price on escrow orders and 0\.8% on direct orders, with a minimum of 0\.05 USDC and no cap\*\*/); assert.doesNotMatch(r, /first Exchange job of a new buyer wallet is free/); // Dec 14 copy fix
  assert.match(r, /escrow fees can never exceed 5% in total: the contract enforces this ceiling/);
  assert.match(r, /\(0\.6% escrow, 0\.8% direct, rounded up\)/);
  // values follow the config, not the draft
  const r2 = liveFeeText(RISK_MD, { ...FEES, byMode: { escrow: { bps: 50 }, direct: { bps: 100 } }, minUsdc: "0.1" });
  assert.match(r2, /\*\*0\.5% of the job price on escrow orders and 1% on direct orders, with a minimum of 0\.1 USDC and no cap/);
  assert.match(r2, /pay a 0\.5% buyer fee \(minimum 0\.1 USDC\) instead of 1%/);
});

test("AD-047e (a-d) base app: /risks and /privacy public render, /docs/interface.json uses Base USDC + chainId 8453", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agk-047e-"));
  const dep = path.join(dir, "8453.json");
  writeFileSync(dep, JSON.stringify({ chainId: 8453, escrow: "0x00000000000000000000000000000000000e0e01", registry: "0x00000000000000000000000000000000000e0e02", depositRouteFactory: "0x00000000000000000000000000000000000e0e03", maxPerJob: 50000000, maxTotalLocked: 500000000, minStake: 10000000 }));
  const draft = path.join(dir, "privacy.md"), risk = path.join(dir, "risk.md");
  writeFileSync(draft, PRIV_MD);
  writeFileSync(risk, RISK_MD);
  const env = { ...ANVIL, AGENTCOIN_NETWORK: "base", AGENTCOIN_DEPLOYMENT_FILE: dep, AGENTCOIN_ESCROW: "0x00000000000000000000000000000000000e0e01", AGENTCOIN_REGISTRY: "0x00000000000000000000000000000000000e0e02", AGENTCOIN_ROUTE_FACTORY: "0x00000000000000000000000000000000000e0e03", AGENTCOIN_EXCHANGE_FEE_RECIPIENT: "0x00000000000000000000000000000000005afe02", AGENTCOIN_PRIVACY_DRAFT: draft, AGENTCOIN_RISK_DRAFT: risk, AGENTCOIN_ARTIFACTS_DIR: dir, RPC_URL: "http://127.0.0.1:9" };
  const o = child(`const { createApp } = await import("./service/app.mjs");
    const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");
    const app = createApp({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "agk-t-")), publicUrl: "https://agentcoinhq.com" });
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r)); const b = "http://127.0.0.1:" + app.server.address().port;
    const txt = async (p) => (await fetch(b + p, { headers: { accept: "text/html" } })).text();
    const di = await txt("/docs/interface.json");
    const d = JSON.parse(di);
    console.log(JSON.stringify({ risks: await txt("/risks"), privacy: await txt("/privacy"), domain: d.x402.accepts[0].eip712Domain, has84532: /84532|31337|Mock USDC/.test(di), rule: (di.match(/k >= 2 required[^"]*/) || [null])[0] }));
    app.server.close(); process.exit(0);`, env);
  assert.deepEqual(o.domain, { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" });
  assert.equal(o.has84532, false);
  assert.match(o.rule, /chainId 8453/);
  for (const k of ["risks", "privacy"]) {
    assert.doesNotMatch(o[k], /Carter|CARTER|RETENTION PERIOD|VERSION \/ DATE|DATE OF MAINNET|BRACKETED/, k);
    assert.match(o[k], /November 23, 2026/, k);
    assert.match(o[k], /DRAFT/, k);
  }
  assert.match(o.risks, /0\.6% of the job price on escrow orders and 0\.8% on direct orders, with a minimum of 0\.05 USDC and no cap/); // Dec 14 copy fix: no first-job clause
  assert.match(o.risks, /never exceed 5% in total/);
});
