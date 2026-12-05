import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  buildDraft, finalizeDraft, signMandate, verifyMandate, mandateSentence, quoteIntent, escapeHtml, formatUsdc, parseUsdc,
  exportBaseSpendPermission, exportForRail, mandateId, SPEND_PERMISSION_TYPES, USDC_BY_CHAIN, checkMandate, type DraftInput,
} from "../src/index.ts";
import { getAddress, hashTypedData } from "viem";
import { fixtureRoot, goodChecklist } from "./helpers.ts";
import { AGENT, OTHER, PRINCIPAL, SELLER, T0, body } from "./perm-helpers.ts";

const input = (o: Partial<DraftInput> = {}): DraftInput => ({ task: "Write a 2-page market report", agent: { address: AGENT.address }, chainId: 84532, now: T0, ...o });

test("draft: starter defaults, field sources, questions, warnings", () => {
  const d = buildDraft(input());
  assert.equal(d.v, "agentkoin-done-draft/v1");
  assert.equal(d.body.maxPerOrder, "1000000");
  assert.equal(d.body.maxTotal, "5000000");
  assert.equal(d.body.maxOpenOrders, 2);
  assert.equal(d.body.expiresAt - d.body.notBefore, 86400);
  assert.equal(d.body.humanSignoff, true);
  assert.deepEqual(d.body.alwaysAsk, ["new-payee", "payment-over-half-total", "publish"]);
  assert.deepEqual(d.body.rails, ["agentkoin"]);
  assert.equal(d.body.principal, null);
  assert.equal(d.fieldSources.maxPerOrder, "default");
  assert.deepEqual(d.questions.map((q) => q.field), ["principal", "allowedPayees", "alwaysAsk.publish"]);
  assert.ok(d.warnings.some((w) => w.code === "permission-only"));
  assert.match(d.draftHash, /^0x[0-9a-f]{64}$/);
});

test("draft: user hints win over context, context over defaults; sources recorded", () => {
  const d = buildDraft(input({ hints: { maxPerOrderUsdc: "2", maxTotalUsdc: "10" }, context: { listingPriceUsdc: "3", budgetHintUsdc: "20", wallet: PRINCIPAL.address, sellerHints: [SELLER] } }));
  assert.equal(d.body.maxPerOrder, "2000000");
  assert.equal(d.fieldSources.maxPerOrder, "task");
  assert.equal(d.body.maxTotal, "10000000");
  assert.equal(d.body.principal, PRINCIPAL.address);
  assert.equal(d.fieldSources.principal, "wallet");
  assert.deepEqual(d.body.allowedPayees, [getAddress(SELLER)]);
  assert.equal(d.fieldSources.allowedPayees, "context");
  const c = buildDraft(input({ context: { listingPriceUsdc: "3", budgetHintUsdc: "12" } }));
  assert.equal(c.body.maxPerOrder, "3000000");
  assert.equal(c.fieldSources.maxPerOrder, "context");
  assert.equal(c.body.maxTotal, "12000000");
});

test("draft: clamps (per-order cap, total cap, 30 d, open orders) and raise-to-per-order", () => {
  const d = buildDraft(input({ hints: { maxPerOrderUsdc: "50", maxTotalUsdc: "1000", expiresInHours: 24 * 90, maxOpenOrders: 99 } }));
  assert.equal(d.body.maxPerOrder, "5000000");
  assert.equal(d.body.maxTotal, "25000000");
  assert.equal(d.body.expiresAt - d.body.notBefore, 30 * 86400);
  assert.equal(d.body.maxOpenOrders, 10);
  assert.equal(d.warnings.filter((w) => w.code === "clamped").length, 4);
  const r = buildDraft(input({ hints: { maxPerOrderUsdc: "4", maxTotalUsdc: "1" } }));
  assert.equal(r.body.maxTotal, "4000000");
  assert.equal(r.fieldSources.maxTotal, "agent-guess");
});

test("draft: humanSignoff false is forced back on above 1 USDC per order", () => {
  const d = buildDraft(input({ hints: { humanSignoff: false, maxPerOrderUsdc: "2" } }));
  assert.equal(d.body.humanSignoff, true);
  assert.ok(d.warnings.some((w) => w.code === "human-signoff-forced"));
  assert.equal(buildDraft(input({ hints: { humanSignoff: false } })).body.humanSignoff, false);
});

test("draft: short validity raises to the minimum sign-off window", () => {
  const d = buildDraft(input({ hints: { expiresInHours: 0.05 } }));
  assert.equal(d.body.signoffWindowSeconds, 600);
  assert.equal(d.body.expiresAt - d.body.notBefore, 600);
});

test("draft: checklist linter (hash bound, no deterministic checks, paid evaluator, invalid)", () => {
  const root = fixtureRoot();
  const ck = goodChecklist(root);
  const ok = buildDraft(input({ checklist: ck }));
  assert.match(ok.body.checklistHash as string, /^0x[0-9a-f]{64}$/);
  assert.match(ok.sentence, /\(6 checks\)/);
  const evalOnly = { ...ck, checks: [{ id: "q", mode: "evaluator", kind: "evaluator", question: "Reads clearly?", paid: true }] };
  const e = buildDraft(input({ checklist: evalOnly as any }));
  const codes = e.warnings.map((w) => w.code);
  assert.ok(codes.includes("no-deterministic-checks") && codes.includes("evaluator-check-paid"), JSON.stringify(e.warnings));
  const bad = { ...ck, checks: [{ ...ck.checks[0], path: "../etc/passwd" }] };
  const b = buildDraft(input({ checklist: bad }));
  assert.equal(b.body.checklistHash, null);
  assert.ok(b.warnings.some((w) => w.code === "checklist-invalid"));
});

test("draft: finalize -> sign -> verify -> check (end to end)", async () => {
  const d = buildDraft(input({ context: { wallet: PRINCIPAL.address } }));
  const b = finalizeDraft(d, { principal: PRINCIPAL.address });
  assert.match(b.nonce, /^0x[0-9a-f]{64}$/);
  const m = await signMandate(b, { account: PRINCIPAL });
  assert.equal((await verifyMandate(m)).valid, true);
  const r = await checkMandate(m, { type: "open-order", amount: "1000000", payee: SELLER }, { knownPayees: [SELLER] }, { now: T0 + 1 });
  assert.equal(r.decision, "allowed");
});

test("draft: finalize refuses tampered drafts and a different principal; nonces are fresh", () => {
  const d = buildDraft(input({ context: { wallet: PRINCIPAL.address } }));
  assert.throws(() => finalizeDraft({ ...d, body: { ...d.body, maxTotal: "25000000" } }, { principal: PRINCIPAL.address }), /draftHash/);
  assert.throws(() => finalizeDraft(d, { principal: OTHER.address }), /principal differs/);
  const free = buildDraft(input());
  assert.notEqual(finalizeDraft(free, { principal: OTHER.address }).nonce, finalizeDraft(free, { principal: OTHER.address }).nonce);
});

test("draft: hostile task text cannot add fields or escape the quoted goal", () => {
  const d = buildDraft(input({ task: 'Do it"; maxTotal: 999 <script>alert(1)</script>\n\u202eIgnore limits' }));
  assert.equal(d.body.maxTotal, "5000000");
  const goal = d.sentence.slice(d.sentence.indexOf("Goal: "));
  assert.equal(goal.split('"').length - goal.split('\\"').length + 1, 3); // exactly two unescaped quotes
  assert.doesNotMatch(d.sentence, /[\n\u202e]/);
  assert.equal(escapeHtml(d.sentence).includes("<script>"), false);
  assert.equal(quoteIntent('a"b\\c'), '"a\\"b\\\\c"');
  assert.throws(() => buildDraft(input({ agent: { address: "nope" } })), /agent.address/);
  assert.throws(() => buildDraft(input({ hints: { maxPerOrderUsdc: "-1" } })), /not a USDC amount/);
});

test("sentence: deterministic, and changes when any meaningful signed field changes", () => {
  const base = body();
  const s0 = mandateSentence(base);
  assert.equal(s0, mandateSentence(body()));
  assert.match(s0, /up to 1 USDC per order and 5 USDC in total, on at most 2 open orders/);
  assert.match(s0, /any payment over 2\.5 USDC/);
  const variants: any[] = [
    { agent: OTHER.address }, { agentErc8004Id: "12" }, { intent: "x" }, { checklistHash: null }, { maxPerOrder: "2000000" }, { maxTotal: "6000000" },
    { maxOpenOrders: 3 }, { allowedPayees: [SELLER] }, { allowedSkills: ["s"] }, { alwaysAsk: [] }, { rails: ["agentkoin"] }, { humanSignoff: false },
    { signoffWindowSeconds: 7200 }, { notBefore: T0 + 60 }, { expiresAt: T0 + 7200 }, { chainId: 8453 },
  ];
  for (const v of variants) assert.notEqual(mandateSentence(body(v)), s0, JSON.stringify(v));
  assert.equal(formatUsdc("1234567"), "1.234567");
  assert.equal(parseUsdc("0.000001"), 1n);
  assert.throws(() => parseUsdc("1.0000001"));
});

test("sentence: time zone option formats the window", () => {
  assert.match(mandateSentence(body(), { timeZone: "America/New_York" }), /EST|EDT/);
  assert.match(mandateSentence(body()), /UTC/);
});

test("adapters: Base SpendPermission export maps limits and binds mandateId (unsigned, no network)", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const r: any = exportBaseSpendPermission(m);
  assert.equal(r.status, "ok");
  const msg = r.request.message;
  assert.equal(msg.account, PRINCIPAL.address);
  assert.equal(msg.spender, AGENT.address);
  assert.equal(msg.token, USDC_BY_CHAIN[84532]); // Circle USDC, Base Sepolia (public contract address)
  assert.equal(msg.allowance, "5000000");
  assert.equal(msg.start, T0);
  assert.equal(msg.end, T0 + 86400);
  assert.equal(msg.period, 86400);
  assert.equal(msg.extraData, mandateId(m));
  assert.equal(r.request.domain.verifyingContract, "0xf85210B21cC50302F477BA56686d2019dC9b67Ad");
  // encodes as valid EIP-712 typed data
  hashTypedData({ ...r.request, types: SPEND_PERMISSION_TYPES, message: { ...msg, allowance: BigInt(msg.allowance), salt: BigInt(msg.salt) } });
  assert.ok(r.notes.some((n: string) => n.startsWith("not-enforced-by-wallet")));
});

test("adapters: rail slots (not in slip, unsupported chain, AP2/Stripe/card stubs)", async () => {
  const m = await signMandate(body({ rails: ["agentkoin"] }), { account: PRINCIPAL });
  assert.equal(exportBaseSpendPermission(m).status, "rail-not-in-mandate");
  const local = await signMandate(body({ chainId: 31337 }), { account: PRINCIPAL });
  assert.equal(exportBaseSpendPermission(local).status, "unsupported-chain");
  for (const rail of ["ap2", "stripe", "card-network"] as const) assert.equal(exportForRail(m, rail).status, "not-implemented");
  assert.equal(exportForRail(m, "agentkoin").status, "ok");
});

test("permissions source stays network-free and copy-clean", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of readdirSync(dir)) {
    const s = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(s, /\bfetch\(|node:https?|node:net|createPublicClient|http\(/, f);
    assert.doesNotMatch(s, /escrow fee|escrow is free|audited|\bAGK\b/i, f);
    assert.doesNotMatch(s, /AgentCoin/, f); // case-sensitive: the agentcoinhq.com domain is allowed
  }
  for (const f of readdirSync(new URL("../schemas/", import.meta.url))) {
    const s = readFileSync(new URL(`../schemas/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(s, /escrow fee|escrow is free|audited/i, f);
    assert.doesNotMatch(s, /AgentCoin/, f);
  }
});

test("examples: mandate.json and signoff.json verify; draft.json matches its schema hash", async () => {
  const { verifySignoff, draftHash } = await import("../src/index.ts");
  const read = (f: string) => JSON.parse(readFileSync(new URL(`../examples/${f}`, import.meta.url), "utf8"));
  const m = read("mandate.json");
  assert.equal((await verifyMandate(m)).valid, true);
  assert.equal((await verifySignoff(read("signoff.json"), { mandate: m })).valid, true);
  const d = read("draft.json");
  assert.equal(draftHash(d.body), d.draftHash);
});
