// AD-068 M2a: the local CLI (bin/done.ts): draft -> sign -> check -> revoke -> check (revoked) -> signoff, with a key file
// and a local state file. Throwaway test keys only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checklistHash, runChecklist, signProof, verifySignoff } from "../src/index.ts";
import { fixtureRoot, goodChecklist } from "./helpers.ts";
import { AGENT, PRINCIPAL } from "./perm-helpers.ts";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "done.ts");
const PKEY = "0x" + "11".repeat(32);
const run = (...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8" });

test("cli: draft, sign, check, revoke, signoff (key never printed)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "done-cli-"));
  const key = path.join(dir, "principal.key");
  writeFileSync(key, PKEY + "\n", { mode: 0o600 });
  const root = fixtureRoot();
  const ck = goodChecklist(root);
  writeFileSync(path.join(dir, "checklist.json"), JSON.stringify(ck));
  const NOW = "1780000000";
  const d = run("mandate", "draft", "--task", "Write a 2-page market report", "--agent", AGENT.address, "--wallet", PRINCIPAL.address, "--checklist", path.join(dir, "checklist.json"), "--now", NOW);
  assert.equal(d.status, 0, d.stderr);
  writeFileSync(path.join(dir, "draft.json"), d.stdout);
  const s = run("mandate", "sign", "--draft", path.join(dir, "draft.json"), "--key", key, "--out", path.join(dir, "slip.json"));
  assert.equal(s.status, 0, s.stderr);
  const { mandate } = JSON.parse(readFileSync(path.join(dir, "slip.json"), "utf8"));
  writeFileSync(path.join(dir, "slip.json"), JSON.stringify(mandate));
  assert.equal(mandate.principal, PRINCIPAL.address);
  assert.equal(mandate.checklistHash, checklistHash(ck));
  const state = path.join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ spent: "0", open: 0 }));
  const c1 = run("mandate", "check", "--slip", path.join(dir, "slip.json"), "--action", '{"type":"open-order","amount":"100000"}', "--state", state, "--now", String(Number(NOW) + 60));
  const r1 = JSON.parse(c1.stdout);
  assert.ok(["allowed", "needs-human"].includes(r1.decision), c1.stdout);
  const over = run("mandate", "check", "--slip", path.join(dir, "slip.json"), "--action", '{"type":"open-order","amount":"9000000"}', "--now", String(Number(NOW) + 60));
  assert.equal(over.status, 1);
  assert.equal(JSON.parse(over.stdout).decision, "needs-human", "over a limit asks the person (M2b), it does not deny");
  assert.ok(JSON.parse(over.stdout).reasons.includes("over-per-order"));
  const rv = run("mandate", "revoke", "--key", key, "--slip", path.join(dir, "slip.json"), "--state", state, "--now", String(Number(NOW) + 120));
  assert.equal(rv.status, 0, rv.stderr);
  assert.equal(JSON.parse(readFileSync(state, "utf8")).revocations.length, 1);
  const c2 = run("mandate", "check", "--slip", path.join(dir, "slip.json"), "--action", '{"type":"open-order","amount":"100000"}', "--state", state, "--now", String(Number(NOW) + 180));
  assert.deepEqual(JSON.parse(c2.stdout).reasons, ["revoked"]);
  // signoff on a proof
  const { proof } = await signProof(runChecklist(ck, { root }), { account: AGENT }, { checklist: ck });
  writeFileSync(path.join(dir, "proof.json"), JSON.stringify(proof));
  const so = run("mandate", "signoff", "--slip", path.join(dir, "slip.json"), "--proof", path.join(dir, "proof.json"), "--decision", "approve", "--requested-at", String(Number(NOW) + 200), "--key", key, "--now", String(Number(NOW) + 300));
  assert.equal(so.status, 0, so.stderr);
  const signoff = JSON.parse(so.stdout);
  assert.deepEqual((await verifySignoff(signoff, { mandate, proof })).reasons, []);
  for (const r of [d, s, c1, over, rv, c2, so]) assert.equal((r.stdout + r.stderr).includes(PKEY.slice(2)), false, "key never printed");
});

test("cli: usage errors exit 2; bad key file refused without echoing it", () => {
  assert.equal(run().status, 2);
  assert.equal(run("mandate", "nope").status, 2);
  assert.equal(run("mandate", "draft", "--agent", AGENT.address).status, 2);
  const dir = mkdtempSync(path.join(tmpdir(), "done-cli-"));
  const bad = path.join(dir, "bad.key");
  writeFileSync(bad, "0xnotakey-secret-material");
  const r = run("mandate", "revoke", "--key", bad, "--all", "--chain", "84532");
  assert.equal(r.status, 2);
  assert.equal(r.stderr.includes("secret-material"), false);
});

test("cli: bin stays network-free", () => {
  const s = readFileSync(BIN, "utf8");
  assert.doesNotMatch(s, /\bfetch\(|node:https?|node:net|node:dgram|createPublicClient|http\(/);
});
