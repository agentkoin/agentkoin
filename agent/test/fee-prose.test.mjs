// Dec 16 fee-prose copy test: string VALUES served by the Exchange discovery file (agentcoin and agentkoin aliases), /exchange/v1/beta, /exchange/v1/earn, /exchange/v1/jobs, the Exchange 402 body
// (with and without ?buyer=) and the order quote must not carry "0%", "fee 0", "platform fee 0", "no Exchange fee", "free", "waived" or "waiver".
// Keys are never scanned. Code values (fee_status waived-first-job / waived-beta) are exact-match allowed; machine names such as
// first_job_free, waiver, waiver_reason, fee_waived are not matched by the word-boundary regexes (underscore is a word character).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

const BANNED = [
  ["0%", /(?<![\d.])0%/],
  ["fee 0", /\bfee 0(?!\.?\d)/i],
  ["platform fee 0", /platform fee 0(?!\.?\d)/i],
  ["no Exchange fee", /no Exchange fee/i],
  ["free", /\bfree\b/i],
  ["waived", /\bwaived\b/i],
  ["waiver", /\bwaiver\b/i],
];
// exact code values that are kept as they are
const CODE_VALUES = new Set(["waived-first-job", "waived-beta"]);
// the one exact API quote note kept since Dec 14 (waiver row 5; also allowed by dec14wk.test.mjs WAIVE_ALLOW)
const KEPT_NOTE = "list quote; pass buyer for the new-buyer fee waiver check, the beta waiver and fee credits";

export function proseHits(doc, where) {
  const hits = [];
  const walk = (v, p) => {
    if (typeof v === "string") {
      if (CODE_VALUES.has(v) || v === KEPT_NOTE) return;
      for (const [name, re] of BANNED) if (re.test(v)) hits.push(where + " " + p + " [" + name + "]: " + v.slice(0, 160));
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, p + "[" + i + "]"));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, p + "." + k); // keys are not scanned
  };
  walk(doc, "$");
  return hits;
}

test("proseHits flags banned prose values, ignores keys and kept codes", () => {
  assert.equal(proseHits({ first_job_free: "x", fee_waived: true, waiver_reason: "a", fee_status: "waived-first-job", w: "waived-beta" }, "t").length, 0);
  for (const s of ["pay 0% fee", "platform fee 0;", "pays fee 0", "has no Exchange fee", "is free", "fee waived", "the waiver"]) assert.equal(proseHits({ a: s }, "t").length > 0, true, s);
  assert.equal(proseHits({ a: "Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC; 100% of the price" }, "t").length, 0);
});

test("Dec 16 fee prose: discovery file (both aliases), /exchange/v1/earn, /exchange/v1/jobs, /exchange/v1/beta, Exchange 402 body (with and without ?buyer=) and order quotes carry no banned wording in prose values", async () => {
  const { createApp } = await import("../service/app.mjs");
  const REF = privateKeyToAccount(generatePrivateKey());
  const buyerNew = privateKeyToAccount(generatePrivateKey());
  const buyerBeta = privateKeyToAccount(generatePrivateKey());
  const d = mkdtempSync(path.join(tmpdir(), "acfp-"));
  const app = createApp({
    stateDir: d, publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 1000 },
    activeEvaluators: async () => [{ address: REF.address, active: true, stake: "2000000", availableExposure: "20000000", default: true }],
    exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
    exchangeProbe: async () => ({ status: 200, latencyMs: 1 }),
    exchangeFirstJobFree: true, betaEnd: "2099-01-01T00:00:00Z",
  });
  const refAddr = app.exchange.o.referenceEvaluator;
  app.exchange.o.evaluators = async () => [{ address: refAddr, active: true, stake: "2000000", availableExposure: "20000000", default: true }];
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const post = (p, b) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  const hits = [];
  try {
    // every scanned surface must answer 200, so a missing route cannot pass silently
    for (const p of ["/.well-known/agentcoin-exchange.json", "/.well-known/agentkoin-exchange.json", "/exchange/v1/earn", "/exchange/v1/jobs"]) {
      const r = await fetch(base + p); assert.equal(r.status, 200, p);
      hits.push(...proseHits(await r.json(), p));
    }
    const bt = await fetch(base + "/exchange/v1/beta"); assert.equal(bt.status, 200);
    hits.push(...proseHits(await bt.json(), "/exchange/v1/beta"));
    const ls = await (await fetch(base + "/exchange/v1/listings?q=notary")).json();
    const id = ls.results[0].listing_id;
    hits.push(...proseHits(ls, "listings"));
    // Exchange 402 body: without buyer (string first_job_free), with a new buyer wallet, with a beta-opted-in wallet
    const beta = app.exchange.beta; const issuedAt = Math.floor(Date.now() / 1000);
    const td = beta.typedData(buyerBeta.address, true, issuedAt);
    const sig = await buyerBeta.signTypedData(td);
    assert.equal((await post("/exchange/v1/beta", { agent: buyerBeta.address, optIn: true, issuedAt, signature: sig })).status, 200);
    const input = { digest: "0x" + "22".repeat(32) };
    const hire = "/exchange/v1/listings/" + id + "/hire?skill=notarize&mode=escrow";
    let n402 = 0;
    for (const [label, q] of [["no buyer", ""], ["new buyer", "&buyer=" + buyerNew.address], ["beta buyer", "&buyer=" + buyerBeta.address]]) {
      const r = await post(hire + q, { input });
      assert.equal(r.status, 402, label); n402++;
      const body = await r.json();
      assert.ok("first_job_free" in body, label);
      hits.push(...proseHits(body, "402 " + label));
      const hdr = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString());
      hits.push(...proseHits(hdr, "402 header " + label));
    }
    for (const [label, buyer] of [["new buyer", buyerNew.address], ["beta buyer", buyerBeta.address]]) {
      const r = await post("/exchange/v1/orders", { listing_id: id, skill_id: "notarize", mode: "escrow", buyer, input });
      assert.equal(r.status < 300, true, label);
      hits.push(...proseHits(await r.json(), "order quote " + label));
    }
    assert.equal(n402, 3);
  } finally { app.server.close(); }
  assert.deepEqual([...new Set(hits)], []);
});
