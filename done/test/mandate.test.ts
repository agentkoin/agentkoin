import { test } from "node:test";
import assert from "node:assert/strict";
import { hashTypedData, recoverTypedDataAddress } from "viem";
import {
  DONE_TYPES, doneDomain, mandateId, mandateMessage, signMandate, verifyMandate, validateMandateBody, PERMISSION_SCHEMAS,
  type Mandate,
} from "../src/index.ts";
import { AGENT, OTHER, PRINCIPAL, SELLER, body } from "./perm-helpers.ts";
import { softPasskey } from "./passkey-helpers.ts";

test("mandate: sign and verify (EOA, eip712)", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const r = await verifyMandate(m);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.valid, true);
  assert.equal(r.mandateId, m.signature.digest);
  assert.equal(m.signature.scheme, "eip712");
});

test("mandate: mandateId is the EIP-712 digest under domain AgentKoin Done v1 (vector)", async () => {
  const b = body();
  const expected = hashTypedData({ domain: { name: "AgentKoin Done", version: "1", chainId: 84532 }, types: DONE_TYPES, primaryType: "DoneMandate", message: mandateMessage(b) } as any);
  assert.equal(mandateId(b), expected);
  // pinned vector for the fixed test body; a change here means the typed struct or encoding changed
  assert.equal(mandateId(b), "0x6f65954e5bd0069df5702cd02b814d5011c1740128b1ed180530b8318517313e");
  const m = await signMandate(b, { account: PRINCIPAL });
  const rec = await recoverTypedDataAddress({ domain: doneDomain(84532), types: DONE_TYPES, primaryType: "DoneMandate", message: mandateMessage(b), signature: m.signature.value } as any);
  assert.equal(rec, PRINCIPAL.address);
});

test("mandate: deterministic signature and id (RFC 6979)", async () => {
  const a = await signMandate(body(), { account: PRINCIPAL });
  const b = await signMandate(body(), { account: PRINCIPAL });
  assert.equal(a.signature.value, b.signature.value);
  assert.equal(mandateId(a), mandateId(b));
});

test("mandate: signing with a key that is not the principal is refused", async () => {
  await assert.rejects(() => signMandate(body(), { account: OTHER }), /not the principal/);
});

const TAMPER: [string, (m: any) => void][] = [
  ["principal", (m) => (m.principal = OTHER.address)],
  ["agent", (m) => (m.agent = OTHER.address)],
  ["agentErc8004Id", (m) => (m.agentErc8004Id = "7")],
  ["intent", (m) => (m.intent += ".")],
  ["checklistHash", (m) => (m.checklistHash = "0x" + "ce".repeat(32))],
  ["checklistHash-null", (m) => (m.checklistHash = null)],
  ["maxPerOrder", (m) => (m.maxPerOrder = "1000001")],
  ["maxTotal", (m) => (m.maxTotal = "5000001")],
  ["maxOpenOrders", (m) => (m.maxOpenOrders = 3)],
  ["allowedPayees", (m) => (m.allowedPayees = [SELLER])],
  ["allowedSkills", (m) => (m.allowedSkills = ["x"])],
  ["alwaysAsk", (m) => (m.alwaysAsk = ["new-payee"])],
  ["rails", (m) => (m.rails = ["agentkoin"])],
  ["humanSignoff", (m) => (m.humanSignoff = false)],
  ["signoffWindowSeconds", (m) => (m.signoffWindowSeconds = 3600)],
  ["notBefore", (m) => (m.notBefore -= 1)],
  ["expiresAt", (m) => (m.expiresAt += 1)],
  ["nonce", (m) => (m.nonce = "0x" + "ac".repeat(32))],
  ["chainId", (m) => (m.chainId = 8453)],
];
for (const [name, mut] of TAMPER) {
  test(`mandate: tampering ${name} breaks verification`, async () => {
    const m: any = structuredClone(await signMandate(body(), { account: PRINCIPAL }));
    mut(m);
    const r = await verifyMandate(m);
    assert.equal(r.valid, false, name);
  });
}

test("mandate: cross-chain replay fails (same signature presented for 8453)", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const r = await verifyMandate({ ...m, chainId: 8453 });
  assert.equal(r.valid, false);
  assert.ok(r.reasons.includes("digest-mismatch"));
  const r2 = await verifyMandate(m, { chainId: 8453 });
  assert.deepEqual(r2.reasons, ["wrong-chain"]);
});

test("mandate: high-s (malleable) signature is rejected", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const v = m.signature.value;
  const s = BigInt("0x" + v.slice(66, 130));
  const vByte = parseInt(v.slice(130, 132), 16);
  const flipped = v.slice(0, 66) + (n - s).toString(16).padStart(64, "0") + (vByte === 27 ? "1c" : "1b");
  const r = await verifyMandate({ ...m, signature: { ...m.signature, value: flipped } });
  assert.equal(r.valid, false);
  assert.ok(r.reasons.includes("signature-high-s"));
});

test("mandate: signature by another key with signer field forged is rejected", async () => {
  const forged = await signMandate(body({ principal: OTHER.address }), { account: OTHER });
  const m = await signMandate(body(), { account: PRINCIPAL });
  const r = await verifyMandate({ ...m, signature: { ...m.signature, value: forged.signature.value } });
  assert.equal(r.valid, false);
  assert.ok(r.reasons.includes("signature-invalid"));
});

test("mandate: erc1271 scheme needs an injected verifier, then follows its answer", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const sc: Mandate = { ...m, signature: { ...m.signature, scheme: "erc1271", value: "0x1234" } };
  assert.ok((await verifyMandate(sc)).reasons.includes("erc1271-verifier-required"));
  let seen: any = null;
  const yes = async (a: any) => ((seen = a), true);
  assert.equal((await verifyMandate(sc, { verifier: yes })).valid, true);
  assert.equal(seen.primaryType, "DoneMandate");
  assert.equal(seen.domain.name, "AgentKoin Done");
  assert.equal(seen.address, PRINCIPAL.address);
  assert.ok((await verifyMandate(sc, { verifier: async () => false })).reasons.includes("erc1271-rejected"));
  assert.ok((await verifyMandate(sc, { verifier: async () => { throw new Error("rpc down"); } })).reasons.includes("erc1271-rejected"));
});

test("mandate: wallet signature without passkey cannot carry a passkeyId; a fake webauthn envelope is refused", async () => {
  const m = await signMandate(body(), { account: PRINCIPAL });
  const r = await verifyMandate({ ...m, signature: { ...m.signature, scheme: "webauthn-es256" } });
  assert.equal(r.valid, false);
  assert.ok(r.reasons.includes("webauthn-public-key-missing"));
  const withId = await signMandate(body({ passkeyId: "0x" + "01".repeat(32) }), { account: PRINCIPAL });
  assert.ok((await verifyMandate(withId)).reasons.includes("passkeyId-mismatch"));
});

test("mandate: raw passkey principal (webauthn-es256, RP agentcoinhq.com) signs and verifies offline", async () => {
  const pk = softPasskey();
  const b = body({ principal: pk.address, passkeyId: pk.passkeyId });
  const id = mandateId(b);
  const m = { ...b, signature: pk.envelope(id) } as Mandate;
  assert.deepEqual((await verifyMandate(m)).reasons, []);
  // both AgentKoin origins are valid for RP ID agentcoinhq.com
  assert.equal((await verifyMandate({ ...b, signature: pk.envelope(id, { origin: "https://agentcoinhq.com" }) } as Mandate)).valid, true);
  const bad = async (sig: any) => (await verifyMandate({ ...b, signature: sig } as Mandate)).reasons;
  assert.ok((await bad(pk.envelope(id, { origin: "https://agentcoinhq.com.evil.example" }))).includes("webauthn-rejected"));
  assert.ok((await bad(pk.envelope(id, { rpId: "evil.example" }))).includes("webauthn-rejected"));
  assert.ok((await bad(pk.envelope(id, { flags: 0x01 }))).includes("webauthn-rejected"), "user verification required");
  assert.ok((await bad(pk.envelope(id, { type: "webauthn.create" }))).includes("webauthn-rejected"));
  assert.ok((await bad(pk.envelope("0x" + "11".repeat(32)))).length > 0, "challenge must be this slip's digest");
  const other = softPasskey();
  assert.ok((await bad({ ...pk.envelope(id), publicKey: other.publicKey })).includes("signer-not-principal"));
  // passkeyId must name the signing credential
  const wrongId = { ...b, passkeyId: other.passkeyId };
  const m2 = { ...wrongId, signature: pk.envelope(mandateId(wrongId)) } as Mandate;
  assert.ok((await verifyMandate(m2)).reasons.includes("passkeyId-mismatch"));
  const noId = { ...b, passkeyId: null };
  assert.ok((await verifyMandate({ ...noId, signature: pk.envelope(mandateId(noId)) } as Mandate)).reasons.includes("passkeyId-mismatch"));
});

test("mandate: body rules (caps, ordering, windows, duplicates, unknown fields)", () => {
  const e = (o: any) => validateMandateBody(body(o)).errors.join(" ");
  assert.match(e({ maxPerOrder: "5000001" }), /maxPerOrder:over-cap/);
  assert.match(e({ maxTotal: "25000001", maxPerOrder: "1000000" }), /maxTotal:over-cap/);
  assert.match(e({ maxTotal: "500000" }), /maxTotal:below-maxPerOrder/);
  assert.match(e({ maxPerOrder: "0", maxTotal: "0" }), /maxPerOrder:zero/);
  assert.match(e({ expiresAt: 1_780_000_000 }), /expiresAt:not-after-notBefore/);
  assert.match(e({ expiresAt: 1_780_000_000 + 31 * 86400 }), /validity-over-cap/);
  assert.match(e({ expiresAt: 1_780_000_000 + 3600 }), /longer-than-validity/);
  assert.match(e({ allowedPayees: [SELLER, SELLER.toUpperCase().replace("0X", "0x")] }), /allowedPayees:duplicate/);
  assert.match(e({ chainId: 1 }), /chainId:unsupported/);
  assert.match(e({ asset: "AGC" as any }), /asset/);
  assert.match(e({ onNoResponse: "approve" as any }), /onNoResponse/);
  assert.match(e({ alwaysAsk: ["sometimes" as any] }), /alwaysAsk/);
  assert.match(e({ rails: [] as any }), /rails/);
  assert.equal(validateMandateBody({ ...body(), extra: 1 }).valid, false);
  assert.equal(validateMandateBody(body()).valid, true);
});

test("mandate: schemas are JSON Schema 2020-12 with stable ids and titles", () => {
  for (const [n, s] of Object.entries(PERMISSION_SCHEMAS)) {
    assert.equal(s.$schema, "https://json-schema.org/draft/2020-12/schema", n);
    assert.match(s.title, /^agentkoin-done-[a-z]+\/v1$/);
    assert.match(s.$id, /done-[a-z]+-v1\.schema\.json$/);
  }
});

test("mandate: wallet sees every readable field as a typed field (no opaque hash)", () => {
  const names = DONE_TYPES.DoneMandate.map((f) => f.name);
  for (const k of ["principal", "agent", "intent", "maxPerOrder", "maxTotal", "allowedPayees", "alwaysAsk", "rails", "expiresAt", "checklistHash"]) assert.ok(names.includes(k as any), k);
  assert.equal(AGENT.address.length, 42);
});
