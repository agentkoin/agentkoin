// AD-052: package status copy (PyPI 0.2.0 supports Base mainnet, npm 0.1.x stays testnet), footer plugin names,
// and the /risks escrow contract fee wording rendered through the real renderer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { factsLines, PYPI_LINE } from "../lib/facts.mjs";
import { PLUGINS } from "../lib/footer.mjs";
import { zhTwText } from "../service/zh-tw.mjs";
import { risksHtml } from "../service/landing.mjs";

const fees = { protocolFeeBps: 0, evaluatorFeeBps: 0, exchangeFee: { recipient: "0x00000000000000000000000000000000000000f1", minUsdc: "0.05", firstJobFree: true, byMode: { escrow: { bps: 60 }, direct: { bps: 80 } } } };
const pkg = (o) => factsLines(o).find((l) => l.startsWith("- Packages:"));

test("AD-052: mainnet Packages line: PyPI 0.2.0 on Base mainnet with caps and opt-in; npm 0.2.0-mainnet clients on Base mainnet; judge-kit@mainnet", () => {
  const l = pkg({ testnet: false, base: "https://agentcoinhq.com", fees, judgeKitRef: "@agentkoin/judge-kit@mainnet" });
  for (const s of ["agentkoin-core", "langchain-agentkoin", "crewai-agentkoin", "openai-agents-agentkoin", "0.2.0", "Base mainnet", "50 USDC per job", "500 USDC total", 'network="base"', "AGENTCOIN_NETWORK=base", "npm @agentkoin/*", "0.2.0-mainnet (npm latest) support Base mainnet", "@agentkoin/judge-kit@mainnet"]) assert.ok(l.includes(s), s);
  assert.doesNotMatch(l, /testnet|sepolia|84532|test usdc|\bAgentCoin\b|not yet published|escrow fee/i);
  assert.ok(l.includes(PYPI_LINE));
});

test("AD-052: testnet Packages line names base-sepolia and the 0.1.x AGENTCOIN_URL note", () => {
  const l = pkg({ testnet: true, base: "https://testnet.agentcoinhq.com", fees, judgeKitRef: "@agentkoin/judge-kit@testnet" });
  for (const s of ["0.2.0", 'network="base-sepolia"', "AGENTCOIN_URL=https://testnet.agentcoinhq.com", "@agentkoin/judge-kit@testnet"]) assert.ok(l.includes(s), s);
  assert.doesNotMatch(l, /except @agentkoin\/judge-kit@testnet/);
});

test("AD-052: footer plugins use the published AgentKoin names", () => {
  assert.equal(PLUGINS.length, 12);
  assert.ok(PLUGINS.every((p) => p.published === true && !/agentcoin/i.test(p.name)));
  assert.deepEqual(PLUGINS.filter((p) => p.baseMainnet).map((p) => p.name).sort(), ["agentkoin-core", "crewai-agentkoin", "langchain-agentkoin", "openai-agents-agentkoin"]);
});

test("AD-052: zh-TW package note says PyPI 0.2.0 is published and supports mainnet", () => {
  const t = zhTwText({ testnet: false, base: "https://agentcoinhq.com", fees, caps: { maxPerJob: 50_000_000, maxTotalLocked: 500_000_000 } });
  assert.ok(t.includes("0.2.0 已發布並支援 Base 主網") && t.includes('network="base"'));
  assert.doesNotMatch(t, /尚未發布；發布後本頁會更新|testnet|sepolia/i);
});

const RISK = process.env.AD052_RISK_DRAFT ?? "/workspace/ad052/legal/risk-disclosure-draft.md";
test("AD-052: /risks renders 'escrow contract fees (protocol and evaluator, both 0)' 3 times and no bare 'escrow fees'", { skip: !existsSync(RISK) && "risk draft not present" }, () => {
  const h = risksHtml({ md: readFileSync(RISK, "utf8"), version: "x", fees: fees.exchangeFee });
  assert.equal((h.match(/escrow contract fees \(protocol and evaluator, both 0\)/g) ?? []).length, 3);
  assert.doesNotMatch(h, /escrow fees/);
});
