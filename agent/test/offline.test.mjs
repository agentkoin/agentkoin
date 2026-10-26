// Offline tests (no chain needed): signing round-trips, tamper detection, schema, MCP tool metadata rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { signEip191, verifyEip191, signAgentCard, verifyAgentCard, addressFromJwk, jwkFromPrivateKey } from "../lib/sign.mjs";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { jcs } from "../lib/canonical.mjs";
import { TOOLS } from "../mcp/tools.mjs";
import { validateTrustManifest } from "../lib/schema.mjs";

const pk = generatePrivateKey();
const addr = privateKeyToAccount(pk).address;

test("RFC 8785 canonicalization sorts keys and strips whitespace", () => {
  assert.equal(jcs({ b: 1, a: [true, "x"], c: { z: null, y: 1.5 } }), '{"a":[true,"x"],"b":1,"c":{"y":1.5,"z":null}}');
});

test("A2A spec 8.4.1 example canonical form", () => {
  const card = { name: "Example Agent", description: "An example agent that echoes messages.", supportedInterfaces: [{ url: "https://example.com/a2a/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" }], version: "1.0.0", capabilities: { streaming: false, pushNotifications: false }, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [{ id: "echo", name: "Echo", description: "Echoes the input.", tags: ["echo"] }] };
  assert.equal(jcs(card), '{"capabilities":{"pushNotifications":false,"streaming":false},"defaultInputModes":["text/plain"],"defaultOutputModes":["text/plain"],"description":"An example agent that echoes messages.","name":"Example Agent","skills":[{"description":"Echoes the input.","id":"echo","name":"Echo","tags":["echo"]}],"supportedInterfaces":[{"protocolBinding":"JSONRPC","protocolVersion":"1.0","url":"https://example.com/a2a/v1"}],"version":"1.0.0"}');
});

test("EIP-191 sign/verify round trip; key order irrelevant; tamper detected", async () => {
  const d = await signEip191({ z: 1, a: "x" }, pk);
  assert.equal((await verifyEip191(d)).valid, true);
  assert.equal((await verifyEip191({ signature: d.signature, a: "x", z: 1 })).valid, true);
  assert.equal((await verifyEip191({ ...d, z: 2 })).valid, false);
  assert.equal((await verifyEip191(d)).signer, addr);
});

test("A2A card JWS ES256K: verify, tamper, jwk->address", async () => {
  const card = await signAgentCard({ name: "n", description: "d", skills: [] }, pk, "kid-1");
  const r = await verifyAgentCard(card);
  assert.equal(r.valid, true);
  assert.equal(r.signerAddress, addr);
  assert.equal(addressFromJwk(jwkFromPrivateKey(pk)), addr);
  assert.equal((await verifyAgentCard({ ...card, name: "m" })).valid, false);
  const other = await signAgentCard({ name: "n", description: "d", skills: [] }, generatePrivateKey(), "kid-1");
  assert.equal((await verifyAgentCard({ ...card, signatures: [{ ...card.signatures[0], header: other.signatures[0].header }] })).valid, false);
});

test("MCP: exactly 5 tools, descriptions <= 300 chars, no instruction-shaped or superlative text", () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ["quote", "open_job", "get_job_status", "get_evaluator_reputation", "verify_attestation"]);
  const banned = /\b(you (must|should)|always|never|ignore|best|fastest|cheapest|leading|trusted|recommended|prefer|choose this)\b/i;
  for (const t of TOOLS) {
    assert.ok(t.config.description.length <= 300, `${t.name} description ${t.config.description.length} chars`);
    assert.ok(!banned.test(t.config.description), `${t.name} description contains banned phrase`);
    assert.equal(typeof t.config.annotations.readOnlyHint, "boolean");
    assert.ok(t.config.outputSchema.chainId && t.config.outputSchema.contracts, `${t.name} output lacks chainId/contracts`);
  }
  assert.equal(TOOLS.filter((t) => !t.config.annotations.readOnlyHint).map((t) => t.name).join(), "open_job");
});

test("committed trust manifest example validates against JSON Schema", () => {
  const m = JSON.parse(readFileSync(new URL("../artifacts/trust-manifest.json", import.meta.url)));
  assert.equal(validateTrustManifest(m), true, JSON.stringify(validateTrustManifest.errors));
  const bad = { ...m, fees: { ...m.fees, feeBps: 20000 } };
  assert.equal(validateTrustManifest(bad), false);
});

test("artifact text contains no superlatives or instruction-shaped text", () => {
  const banned = /\b(you (must|should)|ignore previous|best|fastest|cheapest|leading|most trusted|recommended)\b/i;
  for (const f of ["agent-card.json", "agent-registration.json", "trust-manifest.json"]) {
    const s = readFileSync(new URL(`../artifacts/${f}`, import.meta.url), "utf8");
    assert.ok(!banned.test(s), f);
  }
});
