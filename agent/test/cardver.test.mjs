// Agent card version equals the running service/MCP release (lib/version.mjs); signatures still verify with the same operator keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../lib/version.mjs";
import { verifyAgentCard } from "../lib/sign.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const J = (...p) => JSON.parse(readFileSync(path.join(AGENT, ...p), "utf8"));
const SIGNER = { base: "0x54010ea16fc75EDc5Fa171690F03708bE7057334", "base-sepolia": "0xf1b27b5Bd659D9Bfb4835777E64B8F8e5C3eCf68" };

test("card version: buildAgentCard takes the version from lib/version.mjs (no hard-coded card version)", () => {
  const src = readFileSync(path.join(AGENT, "lib", "artifacts.mjs"), "utf8");
  assert.match(src, /import \{ VERSION \} from "\.\/version\.mjs";/);
  assert.match(src, /\n    version: VERSION,/);
  assert.doesNotMatch(src, /"0\.5\.1"/);
});

for (const net of ["base", "base-sepolia"]) {
  test("card version: shipped " + net + " agent card says " + VERSION + " and its signature verifies against " + SIGNER[net], async () => {
    const c = J("artifacts", net, "agent-card.json");
    assert.equal(c.version, VERSION);
    const v = await verifyAgentCard(c, { jwks: J("artifacts", net, "jwks.json") });
    assert.equal(v.valid, true, JSON.stringify(v));
    assert.equal(v.signerAddress, SIGNER[net]);
  });
}

test("card version: mainnet card keeps text/plain and examples on all six skills", () => {
  const c = J("artifacts", "base", "agent-card.json");
  assert.ok(c.defaultInputModes.includes("text/plain"));
  assert.deepEqual(c.skills.map((s) => s.id), ["find_service", "route_task", "place_order", "get_order", "claim_listing", "verify"]);
  for (const s of c.skills) assert.ok(s.inputModes.includes("text/plain") && s.examples.length >= 1, s.id);
});
