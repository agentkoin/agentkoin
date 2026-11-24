// AD-030: per-order gas fee on the paid notarize price (Base mainnet), shown as its own line item.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUsdc, gasFeeFrom, priceLines, GAS_FEE_CAP } from "../service/app.mjs";

test("parseUsdc: decimal USDC -> 6-decimal base units", () => {
  assert.equal(parseUsdc("0.002"), 2000n);
  assert.equal(parseUsdc("0.01"), 10000n);
  assert.equal(parseUsdc("0"), 0n);
  assert.equal(parseUsdc("1.5"), 1_500_000n);
  assert.throws(() => parseUsdc("0.0000001"));
  assert.throws(() => parseUsdc("-1"));
  assert.throws(() => parseUsdc("abc"));
});

test("gasFeeFrom: mainnet default 0.002 USDC, testnet 0, env override, 0.01 cap", () => {
  assert.equal(gasFeeFrom({}, false), 2000n);
  assert.equal(gasFeeFrom({}, true), 0n);
  assert.equal(gasFeeFrom({ NOTARIZE_GAS_FEE_USDC: "0.003" }, false), 3000n);
  assert.equal(gasFeeFrom({ NOTARIZE_GAS_FEE_USDC: "0" }, false), 0n);
  assert.equal(gasFeeFrom({ NOTARIZE_GAS_FEE_USDC: "0.01" }, false), GAS_FEE_CAP);
  assert.throws(() => gasFeeFrom({ NOTARIZE_GAS_FEE_USDC: "0.011" }, false), /cap/);
});

test("priceLines: service + gas fee line items add up to the total the payer sends", () => {
  const p = priceLines(10000n, 2000n);
  assert.deepEqual(p.lineItems.map((l) => [l.item, l.amount]), [["notarize", "10000"], ["gas fee", "2000"]]);
  assert.equal(p.total, "12000");
  assert.equal(p.totalUsdc, "0.012");
  assert.equal(p.lineItems.reduce((a, l) => a + BigInt(l.amount), 0n).toString(), p.total);
  const t = priceLines(10000n, 0n); // no fee: no gas line
  assert.equal(t.lineItems.length, 1);
  assert.equal(t.total, "10000");
});
