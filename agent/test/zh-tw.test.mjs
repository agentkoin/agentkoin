// AD-051: zh-TW onboarding text: facts from live config, no forbidden copy, mainnet text free of test-network wording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { zhTwText, zhTwHtml, zhTwJson, ZH_TW_CREDIT } from "../service/zh-tw.mjs";

const fees = { protocolFeeBps: 0, evaluatorFeeBps: 0, exchangeFee: { recipient: "0x00000000000000000000000000000000000000f1", minUsdc: "0.05", firstJobFree: "first funded order", byMode: { escrow: { bps: 60 }, direct: { bps: 80 } } } };
const main = { testnet: false, base: "https://agentcoinhq.com", fees, caps: { maxPerJob: 50_000_000, maxTotalLocked: 500_000_000 }, escrow: "0xB647158dE59588e1070d616BDB31459d610CE885", agentId: 1227468 };
const tn = { testnet: true, base: "https://testnet.agentcoinhq.com", fees, escrow: "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D" };

test("AD-051: mainnet zh-TW text states caps, fees, address, no token, risks link and credit", () => {
  const t = zhTwText(main);
  for (const s of ["8453", "2026 年 11 月 23 日", "每筆工作最多 50 USDC", "總鎖定金額最多 500 USDC", "託管訂單 0.6%", "直接付款訂單 0.8%", "最低 0.05 USDC", "賣方收到標價全額", "託管合約費用報價：GET https://agentcoinhq.com/v1/quote", "合計不得超過 5%", "0xB647158dE59588e1070d616BDB31459d610CE885", "沒有代幣", "https://agentcoinhq.com/mcp", "https://agentcoinhq.com/risks", "合約未經外部審計", "0.2.0 已發布並支援 Base 主網", "@lucasheide1025", ZH_TW_CREDIT]) assert.ok(t.includes(s), s);
  assert.doesNotMatch(t, /testnet|sepolia|84532|test usdc/i);
  assert.doesNotMatch(t, /費 0%/); // Dec 15: no fee-is-0 prose
});

test("AD-051: forbidden copy is absent on both networks", () => {
  for (const o of [main, tn]) for (const t of [zhTwText(o), zhTwHtml(o, { version: "x" }), zhTwJson(o)]) {
    assert.doesNotMatch(t.replace(/github\.com\/stos-technologies\/agentcoin/g, ""), /\bAgentCoin\b/);
    assert.doesNotMatch(t, /\bAGK\b|formerly|escrow fee|託管費/i);
  }
});

test("AD-051: fee numbers follow the live config (not hard-coded)", () => {
  const t = zhTwText({ ...main, fees: { ...fees, exchangeFee: { ...fees.exchangeFee, minUsdc: "0.07", byMode: { escrow: { bps: 50 }, direct: { bps: 90 } } } } });
  assert.ok(t.includes("託管訂單 0.5%") && t.includes("直接付款訂單 0.9%") && t.includes("最低 0.07 USDC"));
});

test("AD-051: testnet text says test USDC has no value and how to point 0.1.x packages at the test network", () => {
  const t = zhTwText(tn);
  assert.ok(t.includes("84532") && t.includes("沒有實際價值") && t.includes("AGENTCOIN_URL=https://testnet.agentcoinhq.com"));
});

test("AD-051: HTML is zh-Hant-TW with hreflang alternates", () => {
  const h = zhTwHtml(main, { version: "x" });
  assert.match(h, /<html lang="zh-Hant-TW">/);
  assert.match(h, /hreflang="en"/);
  assert.match(h, /繁體中文/);
});
