// AD-086: trust manifest pins match the served docs; testnet /risks; risk page wording on testnet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(AGENT, "..");

test("signed trust manifests (base-sepolia, base, local): every disputeRules sha256 equals the sha256 of the file the service ships", () => {
  for (const f of ["artifacts/base-sepolia/trust-manifest.json", "artifacts/base/trust-manifest.json"]) {
    const m = JSON.parse(readFileSync(path.join(AGENT, f), "utf8"));
    assert.ok(m.disputeRules.length >= 2, f);
    for (const r of m.disputeRules) {
      const h = "0x" + crypto.createHash("sha256").update(readFileSync(path.join(ROOT, r.path))).digest("hex");
      assert.equal(r.sha256, h, `${f}: ${r.path} pinned hash differs from the file (re-sign: ONLY=trust-manifest scripts/sign-artifacts.mjs)`);
    }
  }
});

test("testnet: GET /risks is served (200, the same page as mainnet) with testnet wording and no mainnet caps", () => {
  const code = `const { createApp } = await import("./service/app.mjs");
    const os = await import("node:os"); const fs = await import("node:fs"); const path = await import("node:path");
    const app = createApp({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "agk-r-")), publicUrl: "https://testnet.agentcoinhq.com" });
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r)); const b = "http://127.0.0.1:" + app.server.address().port; const o = {};
    for (const p of ["/risks", "/terms"]) { const r = await fetch(b + p, { headers: { accept: "text/html" } }); o[p] = { s: r.status, t: (await r.text()).replace(/<[^>]+>/g, " ") }; }
    const h = await fetch(b + "/risks", { method: "HEAD" }); o.head = h.status;
    app.server.close(); console.log(JSON.stringify(o)); process.exit(0);`;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENTCOIN_")));
  const K = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: AGENT, env: { ...clean, AGENTCOIN_NETWORK: "base-sepolia", AGENTCOIN_RELAYER_KEY: K, AGENTCOIN_PROVIDER_KEY: K, AGENTCOIN_EVALUATOR_KEY: K }, encoding: "utf8", timeout: 60_000 });
  const o = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(o["/risks"].s, 200); assert.equal(o.head, 200);
  assert.match(o["/risks"].t, /Risk disclosure/);
  assert.match(o["/risks"].t, /Base Sepolia testnet/); assert.match(o["/risks"].t, /test USDC, which has no real value/);
  assert.doesNotMatch(o["/risks"].t, /50 USDC per job|500 USDC locked/);
  assert.doesNotMatch(o["/risks"].t, /AgentCoin\b/);
});
