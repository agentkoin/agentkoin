// node --test for the SYNTHETIC verify-bundle FAIL fixture: the unmodified fixture passes every check, and
// tampered copies (changed deliverable, criteria, verdict, refund recipient, ordering) are detected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyFixture } from "./verify-fixture.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const status = (res, id) => res.find((r) => r.id === id)?.status;
function copy() { const d = mkdtempSync(path.join(tmpdir(), "vb-fixture-")); cpSync(HERE, d, { recursive: true }); return d; }
function editJson(d, rel, fn) { const p = path.join(d, rel); const j = JSON.parse(readFileSync(p, "utf8")); fn(j); writeFileSync(p, JSON.stringify(j, null, 2)); }

test("unmodified synthetic FAIL fixture: every check passes", () => {
  const res = verifyFixture(HERE);
  assert.ok(res.length >= 20, "expected at least 20 checks, got " + res.length);
  assert.deepEqual(res.filter((r) => r.status !== "pass"), []);
});

test("tampered deliverable bytes are detected", () => {
  const d = copy(); appendFileSync(path.join(d, "artifacts/deliverable.json"), " ");
  assert.equal(status(verifyFixture(d), "deliverable-sha256"), "fail");
});

test("tampered criteria bytes are detected", () => {
  const d = copy(); appendFileSync(path.join(d, "artifacts/criteria.json"), " ");
  const res = verifyFixture(d);
  assert.equal(status(res, "criteria-sha256"), "fail");
  assert.equal(status(res, "criteria-committed-in-createJob"), "fail");
});

test("a non-FAIL verdict in the receipt is detected", () => {
  const d = copy();
  editJson(d, "chain/receipt-verdict.json", (r) => { r.logs[0].data = "0x" + (1).toString(16).padStart(64, "0") + (10000).toString(16).padStart(64, "0") + r.logs[0].data.slice(2 + 128); });
  assert.equal(status(verifyFixture(d), "verdict-fail"), "fail");
});

test("a refund to someone other than the buyer is detected", () => {
  const d = copy();
  editJson(d, "chain/receipt-finalize.json", (r) => { for (const l of r.logs) l.topics = l.topics.map((t) => t.replace("70997970c51812dc3a010c7d01b50e0d17dc79c8", "3c44cdddb6a900fa2b585dd299e03d12fa4293bc")); });
  assert.equal(status(verifyFixture(d), "refund-recipient-is-buyer"), "fail");
});

test("criteria committed after payment is detected", () => {
  const d = copy();
  editJson(d, "chain/block-13.json", (b) => { b.number = "0x15"; });
  editJson(d, "chain/receipt-createJob.json", (r) => { r.blockNumber = "0x15"; });
  assert.equal(status(verifyFixture(d), "criteria-before-payment"), "fail");
});

test("buyer not made whole is detected", () => {
  const d = copy();
  editJson(d, "chain/run-summary.json", (r) => { r.balances.afterFinalize.buyer = "4999999"; });
  assert.equal(status(verifyFixture(d), "buyer-made-whole"), "fail");
});
