// Dec 18 routine fixes: our own Bazaar test buyer 0xc228...9Fb5 (mainnet job 3) is internal in /v1/stats escrowDirect and payer splits
// (any letter case); the mainnet llms.txt Packages line names the npm @agentkoin 0.2.0-mainnet clients instead of "test network only".
import { test } from "node:test";
import assert from "node:assert/strict";
import { EscrowJobIndex, knownInternalAddresses, INTERNAL_WALLETS } from "../service/escrow-stats.mjs";
import { classifyPayers } from "../service/stats.mjs";
import { factsLines } from "../lib/facts.mjs";

const BAZAAR_BUYER = "0xc228C5a3e2b066788f7b369013923214f4E39Fb5";
const REF_EVAL = "0xfb0159725FB6169f676ebFd2FA0Ac2C3A184509a";
const OUTSIDE_A = "0x1111111111111111111111111111111111111111";
const OUTSIDE_B = "0x2222222222222222222222222222222222222222";
const lc = (a) => a.toLowerCase();
const ESCROWS = [{ label: "mainnet", address: "0xB647158dE59588e1070d616BDB31459d610CE885", primary: true }];

test("Dec 18: Bazaar test buyer 0xc228 is in INTERNAL_WALLETS and matched case-insensitively", () => {
  assert.ok(INTERNAL_WALLETS.some((w) => lc(w.address) === lc(BAZAAR_BUYER)));
  for (const a of [BAZAAR_BUYER, lc(BAZAAR_BUYER), BAZAAR_BUYER.toUpperCase().replace("0X", "0x")]) assert.equal(knownInternalAddresses({}).has(lc(a)), true, a);
});

test("Dec 18: escrowDirect no longer counts 0xc228 as an outside client; jobs themselves unchanged", async () => {
  const reader = { jobCount: async () => 3, getJob: async (_e, id) => [
    { client: OUTSIDE_A, evaluator: REF_EVAL, state: "Settled", slashBase: 2_000_000n },
    { client: OUTSIDE_B, evaluator: REF_EVAL, state: "Settled", slashBase: 2_000_000n },
    { client: BAZAAR_BUYER, evaluator: REF_EVAL, state: "Expired", slashBase: 2_000_000n },
  ][id - 1] };
  const idx = new EscrowJobIndex({ escrows: ESCROWS, reader });
  await idx.refresh();
  const s = idx.snapshot({ internal: knownInternalAddresses({}), notarizeJobIds: ["1", "2"], notarizePayers: [OUTSIDE_A, OUTSIDE_B] });
  assert.equal(s.jobsFundedTotal, 3);
  assert.equal(s.escrowDirectJobsWithOutsideClient, 0);
  assert.equal(s.uniqueOutsideClientAddresses, 0);
  assert.deepEqual(s.outsideClients, []);
  assert.equal(s.uniqueInternalClientAddresses, 1);
  assert.equal(s.uniqueOutsideClientAddressesCombined, 2);
  assert.equal(s.uniqueOutsideCustomerAddressesCombined, 2);
});

test("Dec 18: payer split counts 0xc228 as internal", () => {
  const r = classifyPayers([OUTSIDE_A, OUTSIDE_B, BAZAAR_BUYER], [...knownInternalAddresses({})]);
  assert.equal(r.uniqueOutsidePayerAddresses, 2);
  assert.equal(r.uniqueInternalPayerAddresses, 1);
});

test("Dec 18: mainnet Packages line states npm 0.2.0-mainnet clients; testnet line unchanged", () => {
  const fees = { escrowBps: 60, directBps: 80, minFee: 50000 };
  const m = factsLines({ testnet: false, base: "https://agentcoinhq.com", fees, judgeKitRef: "@agentkoin/judge-kit@mainnet" }).find((l) => l.startsWith("- Packages:"));
  for (const s of ["@agentkoin/core", "@agentkoin/mcp", "@agentkoin/langchain", "@agentkoin/vercel-ai", "0.2.0-mainnet", "@agentkoin/judge-kit@mainnet"]) assert.ok(m.includes(s), s);
  assert.doesNotMatch(m, /\(0\.1\.x\) target the test network only|verify-bundle|\bfree\b|(?<![\d.])0%/i);
  const t = factsLines({ testnet: true, base: "https://testnet.agentcoinhq.com", fees, judgeKitRef: "@agentkoin/judge-kit@testnet" }).find((l) => l.startsWith("- Packages:"));
  assert.ok(t.includes("(0.1.x) target this test network"));
});

test("Dec 18: mainnet zh-TW llms package line states npm 0.2.0-mainnet clients support Base mainnet; testnet zh-TW line unchanged", async () => {
  const { zhTwText } = await import("../service/zh-tw.mjs");
  const fees = { escrowBps: 60, directBps: 80, minFee: 50000 };
  const m = zhTwText({ testnet: false, base: "https://agentcoinhq.com", fees, caps: { maxPerJob: 50_000_000, maxTotalLocked: 500_000_000 } });
  for (const s of ["@agentkoin/core", "@agentkoin/mcp", "@agentkoin/langchain", "@agentkoin/vercel-ai", "0.2.0-mainnet（npm latest）支援 Base 主網"]) assert.ok(m.includes(s), s);
  assert.doesNotMatch(m, /目前不支援主網/);
  const t = zhTwText({ testnet: true, base: "https://testnet.agentcoinhq.com", fees });
  assert.ok(t.includes("目前只支援本測試網路"));
});
