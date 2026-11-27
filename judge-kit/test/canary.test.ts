// AD-046: canary jobs (agentkoin-canary/v1) and v0.5 / unscheduled escrows.
// Offline tests use the on-chain values of Base Sepolia jobs 42 (Completed) and 43 (Expired) on the v0.5 escrow
// 0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D as fixtures (read with getJob on 2026-11-27).
// Network tests (read-only public RPC, plus a local anvil fork for a judge dry-run) run only with JUDGE_KIT_NETWORK_TESTS=1.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http } from "viem";
import { canarySpec, canarySpecHash, canaryDeliverableHash, matchCanary, evaluateChecks, KNOWN_CANARY_REQUESTS } from "../src/verify/job-proof.mjs";

const V05 = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D";
const J42 = { jobId: 42, requestId: "cr_001d699e0845d356", evaluator: "0x98dc0C2760DAdeAD4C2A9B508B6bedA77B5602c5", amount: 100000n,
  specHash: "0xf88028dbb5d8f7e90f17473c2acd9f08cf0aebc0ca9f88b137de5b7e7bb8637c", deliverableHash: "0x6b60ffadf70ef9592da1d397d96d001f332e02611f9e5129931722883538024f" };
const J43 = { jobId: 43, requestId: "cr_ad045b87b0d6ad3b", evaluator: "0xB87b0d6AD3B17A8a1795d6640317c7997140d140", amount: 100000n,
  specHash: "0xe62361b00cc0d91615f7392659f57bcf7c0a203ddf08a45ce1f6c0196f73ad9d", deliverableHash: "0x4d200a3daa9bcd0df5586579b13ce1297ecfdf15ee5b7cc10b33d5fa8f610973" };
const NET_TESTS = process.env.JUDGE_KIT_NETWORK_TESTS === "1";
const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("canary spec recompute matches the on-chain specHash and deliverableHash of Sepolia jobs 42 and 43", () => {
  for (const f of [J42, J43]) {
    assert.equal(canarySpecHash({ requestId: f.requestId, evaluator: f.evaluator, amount: f.amount }), f.specHash, `job ${f.jobId} specHash`);
    assert.equal(canaryDeliverableHash(f.requestId), f.deliverableHash, `job ${f.jobId} deliverableHash`);
  }
  // amount is a decimal string and the evaluator is checksummed in the spec, whatever form the caller passes
  assert.equal(canarySpecHash({ requestId: J42.requestId, evaluator: J42.evaluator.toLowerCase(), amount: "100000" }), J42.specHash);
  assert.deepEqual(Object.keys(canarySpec({ requestId: "x", evaluator: J42.evaluator, amount: 1n })).sort(), ["amount", "deliverable", "evaluator", "outcome", "requestId", "v"]);
  assert.ok(KNOWN_CANARY_REQUESTS.includes(J42.requestId) && KNOWN_CANARY_REQUESTS.includes(J43.requestId));
});

test("matchCanary finds the request id by recomputation only; a wrong evaluator, amount or id does not match", () => {
  const m = matchCanary({ specHash: J42.specHash, evaluator: J42.evaluator, amount: J42.amount }, ["cr_nope", J42.requestId]);
  assert.equal(m?.requestId, J42.requestId); assert.equal(m?.specHash, J42.specHash); assert.equal(m?.deliverableHash, J42.deliverableHash);
  assert.match(m!.canonical, /^\{"amount":"100000","deliverable":/);
  assert.equal(matchCanary({ specHash: J42.specHash, evaluator: J43.evaluator, amount: J42.amount }, [J42.requestId]), null);
  assert.equal(matchCanary({ specHash: J42.specHash, evaluator: J42.evaluator, amount: 100001n }, [J42.requestId]), null);
  assert.equal(matchCanary({ specHash: J42.specHash, evaluator: J42.evaluator, amount: J42.amount }, ["cr_nope"]), null);
});

const evFor = (f: typeof J42, deliverableHash = f.deliverableHash) => {
  const canary = matchCanary({ specHash: f.specHash, evaluator: f.evaluator, amount: f.amount }, [f.requestId]);
  return { escrowHasCode: true, exists: true, job: { specHash: f.specHash, deliverableHash, submittedAt: 1, evaluator: f.evaluator, amount: String(f.amount) },
    criteria: { specHash: f.specHash, candidates: [], canary }, deliverable: { deliverableHash, candidates: [], canary: canary && canary.deliverableHash === deliverableHash.toLowerCase() ? canary : null } };
};
test("evaluateChecks: canary jobs pass spec-hash and deliverable-hash (jobs 42, 43); a tampered deliverable fails", () => {
  for (const f of [J42, J43]) {
    const c = evaluateChecks(evFor(f));
    assert.equal(c.find((x) => x.id === "spec-hash")?.status, "pass", `job ${f.jobId}`);
    assert.equal(c.find((x) => x.id === "deliverable-hash")?.status, "pass", `job ${f.jobId}`);
    assert.match(c.find((x) => x.id === "spec-hash")!.claim, /canary/);
  }
  const bad = evaluateChecks(evFor(J42, "0x" + "ab".repeat(32)));
  assert.equal(bad.find((x) => x.id === "spec-hash")?.status, "pass");
  assert.equal(bad.find((x) => x.id === "deliverable-hash")?.status, "fail");
});

const cli = path.join(ROOT, "src", "cli.ts");
test("verify 42 and 43 on the v0.5 Sepolia escrow: spec-hash and deliverable-hash pass (public RPC, read-only)", { skip: !NET_TESTS && "set JUDGE_KIT_NETWORK_TESTS=1" }, () => {
  for (const id of ["42", "43"]) {
    const r = spawnSync(process.execPath, [cli, "verify", id, "--network", "base-sepolia", "--escrow", V05, "--rpc", "https://sepolia.base.org", "--no-server", "--no-concordium", "--no-sourcify", "--json"], { encoding: "utf8", timeout: 240000 });
    const o = JSON.parse(r.stdout);
    const st = (k: string) => o.results.find((x: any) => x.id === k)?.status;
    assert.equal(st("spec-hash"), "pass", `job ${id}: ${JSON.stringify(o.results.find((x: any) => x.id === "spec-hash"))}`);
    assert.equal(st("deliverable-hash"), "pass", `job ${id}`);
  }
});

test("judge on a v0.5 escrow (Sepolia fork before job 42's verdict): canary job -> verdict(Complete, 10000), simulated ok", { skip: !NET_TESTS && "set JUDGE_KIT_NETWORK_TESTS=1" }, async () => {
  const PORT = 8613, RPC = `http://127.0.0.1:${PORT}`;
  const anvil: ChildProcess = spawn(path.join(homedir(), ".foundry/bin/anvil"), ["--port", String(PORT), "--fork-url", "https://sepolia.base.org", "--fork-block-number", "63470672", "--silent"], { stdio: "ignore" });
  try {
    const pc = createPublicClient({ transport: http(RPC) });
    for (let i = 0; i < 100; i++) { try { await pc.getChainId(); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    // fork time is the fork block's; job 42 was submitted 499 s earlier, inside its 3600 s window
    const r = spawnSync(process.execPath, [path.join(ROOT, "src", "judge.ts"), "--rpc", RPC, "--escrow", V05, "--evaluator", J42.evaluator, "--job", "42", "--canary", J42.requestId],
      { encoding: "utf8", timeout: 120000, env: { ...process.env, JUDGE_NETWORK: "base-sepolia" } });
    const o = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.event === "job");
    assert.equal(o?.action, "dry-run", r.stdout + r.stderr); assert.equal(o.simulated, "ok");
    assert.equal(o.fn, "verdict"); assert.equal(o.outcome, "Complete"); assert.equal(o.payoutBps, 10000);
    assert.equal(o.canary.requestId, J42.requestId); assert.equal(o.canary.deliverableMatches, true);
  } finally { anvil.kill(); }
});
