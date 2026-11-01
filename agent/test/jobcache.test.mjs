import { test } from "node:test";
import assert from "node:assert/strict";
import { jobCache, jobEvidence } from "../lib/protocol.mjs";

const c = { escrow: { address: "0x00000000000000000000000000000000000000E5", abi: [] }, d: { deployBlock: 100 } };
const spy = () => { const calls = []; const f = async (a, from, to) => { calls.push([from, to]); return []; }; f.calls = calls; return f; };

test("job cache: hint start, incremental scan, never rescans a terminal job", async () => {
  jobCache(":memory:");
  const g = spy();
  await jobEvidence(c, 14n, "Submitted", 5000n, 4000n, g);
  assert.deepEqual(g.calls, [[4000n, 5000n]]);
  await jobEvidence(c, 14n, "Submitted", 5100n, 4000n, g);
  assert.deepEqual(g.calls[1], [5001n, 5100n]);
  await jobEvidence(c, 14n, "Completed", 5200n, undefined, g);
  assert.equal(g.calls.length, 3);
  await jobEvidence(c, 14n, "Completed", 9000n, undefined, g);
  await jobEvidence(c, 14n, "Settled", 9999n, undefined, g);
  assert.equal(g.calls.length, 3, "terminal job is not rescanned");
});

test("job cache: no hint falls back to deploy block; hint below deploy is clamped", async () => {
  jobCache(":memory:");
  const g = spy();
  await jobEvidence(c, 1n, "Funded", 300n, undefined, g);
  await jobEvidence(c, 2n, "Funded", 300n, 5n, g);
  assert.deepEqual(g.calls, [[100n, 300n], [100n, 300n]]);
});
