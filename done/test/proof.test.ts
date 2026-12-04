import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  runChecklist, signProof, verifyProof, proofId, createPublishEnvelope, verifyPublishEnvelope,
  jcs, sha256Jcs, CHECKER, DEFAULT_VISIBILITY, PROOF_VERSION,
} from "../src/index.ts";
import { fixtureRoot, goodChecklist } from "./helpers.ts";

const T = "2026-12-04T16:00:00.000Z";
const clone = <X>(x: X): X => JSON.parse(JSON.stringify(x));

async function setup() {
  const root = fixtureRoot();
  const checklist = goodChecklist(root);
  const run = runChecklist(checklist, { root });
  const privateKey = generatePrivateKey();
  const signed = await signProof(run, { privateKey }, { checklist, checkedAt: T });
  return { root, checklist, run, privateKey, address: privateKeyToAccount(privateKey).address, ...signed };
}

test("proof: sign then verify; default visibility is private; body fields", async () => {
  const { proof, proofId: id, visibility, address, checklist, run } = await setup();
  assert.equal(visibility, "private");
  assert.equal(DEFAULT_VISIBILITY, "private");
  assert.equal(proof.v, PROOF_VERSION);
  assert.equal(proof.signer, address);
  assert.equal(proof.signature.signer, address);
  assert.equal(proof.signature.scheme, "eip191");
  assert.equal(proof.checklistHash, run.checklistHash);
  assert.equal(proof.checklistId, "report-2026-12-04");
  assert.deepEqual(proof.subject, { task: "weekly-report" });
  assert.equal(proof.checkedAt, T);
  assert.deepEqual(proof.checker, CHECKER);
  assert.equal(proof.outcome, "done");
  assert.ok(!("visibility" in proof), "visibility is not part of the proof");
  const v = await verifyProof(proof, { expectedSigner: address, checklist });
  assert.deepEqual(v.reasons, []);
  assert.equal(v.valid, true);
  assert.equal(v.proofId, id);
  assert.match(id, /^0x[0-9a-f]{64}$/);
});

test("proof: also accepts a viem local account", async () => {
  const { run, checklist } = await setup();
  const account = privateKeyToAccount(generatePrivateKey());
  const { proof } = await signProof(run, { account }, { checklist, checkedAt: T });
  assert.equal((await verifyProof(proof)).valid, true);
  assert.equal(proof.signer, account.address);
});

test("proof: refuses a run from a different checklist", async () => {
  const { run, checklist, privateKey } = await setup();
  const other = clone(checklist); other.title = "changed";
  await assert.rejects(signProof(run, { privateKey }, { checklist: other }), /checklistHash differs/);
});

test("proof: tamper detection on results, outcome, artifacts, checkedAt, signer, signature", async () => {
  const { proof } = await setup();
  const cases: Array<[string, (p: any) => void, RegExp]> = [
    ["result status", (p) => { p.results[0].status = "fail"; }, /digest mismatch/],
    ["outcome", (p) => { p.outcome = "not-done"; }, /digest mismatch/],
    ["artifact hash", (p) => { p.artifacts[0].sha256 = "0x" + "0".repeat(64); }, /digest mismatch/],
    ["checkedAt", (p) => { p.checkedAt = "2026-12-05T00:00:00.000Z"; }, /digest mismatch/],
    ["added field", (p) => { p.extra = true; }, /digest mismatch/],
    ["signedDigest dropped", (p) => { delete p.signature.signedDigest; p.results[0].status = "skip"; }, /signature does not match signer/],
    ["signature bytes", (p) => { const s = p.signature.value; p.signature.value = s.slice(0, 10) + (s[10] === "a" ? "b" : "a") + s.slice(11); }, /signature does not match signer|invalid/],
    ["no signature", (p) => { delete p.signature; }, /no eip191 signature/],
  ];
  for (const [name, mutate, re] of cases) {
    const p = clone(proof);
    mutate(p);
    const v = await verifyProof(p);
    assert.equal(v.valid, false, name);
    assert.match(v.reasons.join("; "), re, name);
  }
});

test("proof: re-signing tampered content with another key is caught by expectedSigner and signer binding", async () => {
  const { proof, address, run, checklist } = await setup();
  const attackerKey = generatePrivateKey();
  const { proof: forged } = await signProof({ ...run, outcome: "done" }, { privateKey: attackerKey }, { checklist, checkedAt: T });
  assert.equal((await verifyProof(forged)).valid, true, "valid on its own: anyone can sign");
  const v = await verifyProof(forged, { expectedSigner: address });
  assert.equal(v.valid, false);
  assert.match(v.reasons.join(), /expected signer/);
  // signature.signer swapped to the body signer without a matching signature
  const p = clone(proof); p.signature.signer = privateKeyToAccount(attackerKey).address;
  const v2 = await verifyProof(p);
  assert.equal(v2.valid, false);
  assert.match(v2.reasons.join(), /signature does not match signer|signer field differs/);
});

test("proof: a self-consistent but dishonest signer is flagged (summary/outcome recomputed)", async () => {
  const { run, checklist, privateKey } = await setup();
  const bad = clone(run); bad.results[0].status = "fail"; // outcome still "done", summary still 6 pass
  const { proof } = await signProof(bad, { privateKey }, { checklist, checkedAt: T });
  const v = await verifyProof(proof);
  assert.equal(v.valid, false);
  assert.match(v.reasons.join(), /summary does not match results/);
  assert.match(v.reasons.join(), /outcome does not match results/);
});

test("proof: verify with the wrong checklist fails", async () => {
  const { proof, checklist } = await setup();
  const other = clone(checklist); other.checks.pop();
  const v = await verifyProof(proof, { checklist: other });
  assert.equal(v.valid, false);
  assert.match(v.reasons.join(), /checklistHash/);
});

test("canonicalization: key order, whitespace and undefined fields do not change hashes, digest or proofId", async () => {
  const { proof, proofId: id } = await setup();
  const reversed = (o: any): any => Array.isArray(o) ? o.map(reversed) : o && typeof o === "object" ? Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [k, reversed(v)])) : o;
  const r = reversed(proof);
  assert.notEqual(JSON.stringify(r), JSON.stringify(proof));
  assert.equal(jcs(r), jcs(proof));
  assert.equal(proofId(r), id);
  assert.equal((await verifyProof(r)).valid, true);
  const pretty = JSON.parse(JSON.stringify(proof, null, 2));
  assert.equal(proofId(pretty), id);
  assert.equal(jcs({ b: 1, a: [3, { d: undefined, c: "x" }] }), '{"a":[3,{"c":"x"}],"b":1}');
  assert.equal(jcs({ n: 1.0, m: 1e21, s: "é\u2028" }), '{"m":1e+21,"n":1,"s":"é\u2028"}');
});

test("canonicalization: same inputs and key give the same proof bytes and proofId (deterministic signature)", async () => {
  const { run, checklist, privateKey, proof, proofId: id } = await setup();
  const again = await signProof(clone(run), { privateKey }, { checklist: clone(checklist), checkedAt: T });
  assert.equal(jcs(again.proof), jcs(proof));
  assert.equal(again.proofId, id);
  assert.equal(id, sha256Jcs(Object.fromEntries(Object.entries(proof).filter(([k]) => k !== "signature"))));
});

test("publish: envelope requires unlisted/public and the proof signer; verifies offline", async () => {
  const { proof, proofId: id, privateKey, address } = await setup();
  await assert.rejects(createPublishEnvelope(proof, { privateKey }, { visibility: "private" as any }), /unlisted" or "public/);
  await assert.rejects(createPublishEnvelope(proof, { privateKey: generatePrivateKey() }, { visibility: "public" }), /only the proof signer/);
  const bad = clone(proof); bad.outcome = "not-done";
  await assert.rejects(createPublishEnvelope(bad, { privateKey }, { visibility: "public" }), /does not verify/);
  const env = await createPublishEnvelope(proof, { privateKey }, { visibility: "public", publishedAt: T });
  assert.equal(env.v, "agentkoin-done-publish/v1");
  assert.equal(env.proofId, id, "proofId unchanged by publishing");
  assert.equal(env.signature.signer, address);
  const v = await verifyPublishEnvelope(env);
  assert.deepEqual(v.reasons, []);
  assert.equal(v.valid, true);
  assert.equal(v.visibility, "public");
  assert.equal(v.outcome, "done");
});

test("publish: tampered envelope, swapped proof, or a third party's consent signature fail", async () => {
  const { proof, privateKey, run, checklist } = await setup();
  const env = await createPublishEnvelope(proof, { privateKey }, { visibility: "unlisted", publishedAt: T });
  const e1 = clone(env); e1.visibility = "public";
  assert.match((await verifyPublishEnvelope(e1)).reasons.join(), /envelope: digest mismatch/);
  const other = await signProof(run, { privateKey }, { checklist, checkedAt: "2026-12-04T17:00:00.000Z" });
  const e2 = clone(env); e2.proof = other.proof;
  const r2 = await verifyPublishEnvelope(e2);
  assert.equal(r2.valid, false);
  assert.match(r2.reasons.join(), /proofId does not match/);
  const e3 = clone(env); e3.proof.results[0].status = "fail";
  assert.match((await verifyPublishEnvelope(e3)).reasons.join(), /proof: digest mismatch/);
  // a third party wraps someone else's proof with its own consent signature
  const thirdKey = generatePrivateKey();
  const third = privateKeyToAccount(thirdKey);
  const { signature: _s, ...body } = env;
  const { keccakJcs } = await import("../src/canonical.ts");
  const digest = keccakJcs(body);
  const value = await third.signMessage({ message: { raw: digest } });
  const e4 = { ...body, signature: { ...env.signature, signer: third.address, signedDigest: digest, value } };
  const r4 = await verifyPublishEnvelope(e4 as any);
  assert.equal(r4.valid, false);
  assert.match(r4.reasons.join(), /envelope signer is not the proof signer/);
});

test("package: checker version matches package.json; src has no network or upload calls", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(CHECKER.version, pkg.version);
  assert.equal(CHECKER.name, pkg.name);
  for (const f of ["canonical.ts", "checker.ts", "proof.ts", "schema.ts", "types.ts", "index.ts"]) {
    const s = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(s, /\bfetch\(|node:https?|node:net|node:dgram|XMLHttpRequest|WebSocket|createPublicClient|http\(/, f);
  }
});
