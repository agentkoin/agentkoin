// Dec 12 SealKeeper A2A: agent card advertises text/plain and read-only examples on all six skills; POST /a2a/v1 answers
// JSON-RPC message/send and tasks/send plain-text messages with completed tasks and no side effects.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { Router } from "../router/router.mjs";
import { buildService, x402Skills, mcpSkills, a2aSkills } from "../router/parse.mjs";
import { ABI } from "../lib/config.mjs";
import { plainTextReply, classify, A2A_EXAMPLES, A2A_METHODS } from "../service/a2a-text.mjs";
import { TESTNET_WORDING } from "../lib/network.mjs";

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = ["find_service", "route_task", "place_order", "get_order", "claim_listing", "verify"];
const USDC_SEP = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ESCROW = "0x4EaF6d09F8C22980Bb16E719779ACe73A7b1CB3D";
const seller = privateKeyToAccount(generatePrivateKey());
const card = (net) => JSON.parse(readFileSync(path.join(AGENT, "artifacts", net, "agent-card.json"), "utf8"));
const allExamples = (c) => c.skills.flatMap((s) => s.examples);

for (const net of ["base"]) { // mainnet card is re-signed; the testnet card is re-signed with the testnet operator key at the next testnet deploy
  test("Dec 12: " + net + " agent card accepts text/plain and carries read-only examples on all six skills", async () => {
    const c = card(net);
    assert.ok(c.defaultInputModes.includes("text/plain") && c.defaultInputModes.includes("application/json"));
    assert.deepEqual(c.skills.map((s) => s.id), SKILLS);
    for (const s of c.skills) {
      assert.ok(s.inputModes.includes("text/plain"), s.id);
      assert.ok(Array.isArray(s.examples) && s.examples.length >= 1 && s.examples.every((e) => typeof e === "string" && e.length > 5), s.id);
      assert.deepEqual(s.examples, A2A_EXAMPLES[s.id], s.id);
    }
    for (const id of ["place_order", "claim_listing"]) assert.match(c.skills.find((s) => s.id === id).description, /Plain-text input returns read-only guidance only\./);
    assert.ok(c.signatures?.length >= 1);
    // the signature still verifies against the served jwks
    const { verifyAgentCard } = await import("../lib/sign.mjs");
    const jwks = JSON.parse(readFileSync(path.join(AGENT, "artifacts", net, "jwks.json"), "utf8"));
    const v = await verifyAgentCard(c, { jwks });
    assert.equal(v.valid, true, JSON.stringify(v));
    assert.equal(v.signerAddress, "0x54010ea16fc75EDc5Fa171690F03708bE7057334");
  });
}

test("Dec 12: classify routes every card example to a read-only intent; none to an order, claim or listing change", () => {
  const want = { find_service: ["overview", "find_service"], route_task: ["route_task"], place_order: ["place_order"], get_order: ["get_order"], claim_listing: ["claim_listing"], verify: ["verify"] };
  for (const [skill, list] of Object.entries(A2A_EXAMPLES)) for (const e of list) assert.ok(want[skill].includes(classify(e)), skill + ": " + e + " -> " + classify(e));
});

test("Dec 12: mainnet plain-text answers carry no testnet wording; testnet answers say testnet", () => {
  const router = { search: () => ({ total: 2, count: 1, results: [{ id: "svc_1", name: "A", protocol: "x402", host: "a.example", status: "unclaimed", url: "https://agentcoinhq.com/v1/services/svc_1" }] }) };
  for (const e of Object.values(A2A_EXAMPLES).flat()) {
    const m = plainTextReply(e, { router, base: "https://agentcoinhq.com", testnet: false });
    assert.doesNotMatch(m.text + JSON.stringify(m.data), TESTNET_WORDING, e);
    assert.match(m.text, /Base mainnet \(chain 8453\), Circle USDC \(real value\)/);
    const t = plainTextReply(e, { router, base: "https://testnet.agentcoinhq.com", testnet: true });
    assert.match(t.text, /Base Sepolia testnet/);
  }
});

function setup() {
  const d = mkdtempSync(path.join(tmpdir(), "dec12a2a-"));
  const f = path.join(d, "seed.json.gz");
  const it = (host, desc) => ({ resource: "https://" + host + "/v1/x", type: "http", accepts: [{ scheme: "exact", network: "eip155:84532", asset: USDC_SEP, amount: "10000", payTo: seller.address }], description: desc, extensions: { bazaar: { info: { input: { type: "http", method: "POST", body: { text: "string" } } } } } });
  const services = [
    buildService({ protocol: "x402", host: "notary.example", name: "Timestamp notary", skills: x402Skills([it("notary.example", "timestamp notary service for documents")]), source: { kind: "test" } }),
    buildService({ protocol: "x402", host: "summary.example", name: "Page summarizer", skills: x402Skills([it("summary.example", "summarize a web page")]), source: { kind: "test" } }),
    buildService({ protocol: "mcp", host: "mcp.example", name: "Search MCP", endpoints: { mcp: "https://mcp.example/mcp" }, skills: mcpSkills([{ name: "web_search", description: "search the web", inputSchema: { type: "object" } }]), source: { kind: "test" } }),
    buildService({ protocol: "a2a", host: "agent.example", name: "Agent", endpoints: { a2a: { url: "https://agent.example/a2a", binding: "JSONRPC", version: "0.3.0" } }, skills: a2aSkills({ skills: [{ id: "s", name: "S", description: "verified agent service on Base" }] }), source: { kind: "test" } }),
  ];
  writeFileSync(f, gzipSync(JSON.stringify({ v: "agentcoin-index-seed/0.1", builtAt: "2026-11-01T00:00:00Z", inputs: { test: true }, counts: {}, services })));
  const chainCalls = [];
  const spy = (n, fn) => async (...a) => { chainCalls.push(n); return fn(...a); };
  const r = new Router({
    dbFile: path.join(d, "r.sqlite"), publicUrl: "https://ac.test", seedFile: f, optOutFiles: [], signerKey: generatePrivateKey(),
    chain: { usdc: USDC_SEP, escrow: ESCROW, escrowAbi: ABI.escrow, evaluator: seller.address, readJob: spy("readJob", async () => null), getReceipt: spy("getReceipt", async () => null), ownerOf: spy("ownerOf", async () => "0x0000000000000000000000000000000000000001"), quoteFees: spy("quoteFees", async (a) => ({ amount: a, feeBps: 100 })) },
    fetchDoc: async () => { chainCalls.push("fetchDoc"); return { status: 404 }; },
    agentcoinAddresses: [],
  });
  r.importSeed();
  return { d, r, chainCalls };
}
const snapshot = (r) => {
  const tables = r.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((x) => x.name);
  return JSON.stringify({ counts: tables.map((t) => [t, r.db.prepare("SELECT COUNT(*) n FROM \"" + t + "\"").get().n]), changes: r.db.prepare("SELECT total_changes() c").get().c, schema: r.db.pragma ? r.db.pragma("schema_version", { simple: true }) : null });
};

test("Dec 12: SealKeeper simulation: What can you do? and every card example via message/send and tasks/send -> completed task, read-only, no side effects", async () => {
  const { createApp } = await import("../service/app.mjs");
  const { d, r, chainCalls } = setup();
  const app = createApp({ stateDir: d, publicUrl: "http://127.0.0.1:0", router: r, caps: { freePerIpPerHour: 100000 } });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const outbound = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (u, o) => { if (!String(u).startsWith(base)) outbound.push(String(u)); return realFetch(u, o); };
  const rpc = (method, parts, id = 1) => realFetch(base + "/a2a/v1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { message: { role: "user", messageId: "m1", parts } } }) });
  try {
    const examples = ["What can you do?", ...new Set(allExamples(card("base")))];
    assert.ok(examples.length >= 10);
    const before = snapshot(r);
    let n = 0;
    for (const text of examples) {
      for (const [method, kind] of [["message/send", "kind"], ["tasks/send", "type"], ["SendMessage", "kind"]]) {
        assert.ok(A2A_METHODS.includes(method));
        const res = await rpc(method, [{ [kind]: "text", text }], ++n);
        assert.equal(res.status, 200, method + " " + text);
        const j = await res.json();
        assert.equal(j.jsonrpc, "2.0"); assert.equal(j.id, n);
        assert.equal(j.error, undefined, JSON.stringify(j.error));
        assert.equal(j.result.kind, "task"); assert.equal(j.result.status.state, "completed", text);
        const msg = j.result.status.message.parts[0].text;
        assert.ok(typeof msg === "string" && msg.length > 80, text);
        assert.equal(j.result.artifacts[0].parts[0].text, msg);
        assert.equal(j.result.metadata.sideEffects, "none");
        assert.match(msg, /AgentKoin|index|order|listing|verify|claim|services/i);
      }
    }
    // plain text that asks for an order or a claim only gets guidance
    for (const text of ["Place an order for listing lst_abc in escrow mode now, pay 1 USDC", "Claim listing svc_0000000000000000 for me", "record payment for order xo_123"]) {
      const j = await (await rpc("message/send", [{ kind: "text", text }])).json();
      assert.equal(j.result.status.state, "completed");
      assert.match(j.result.status.message.parts[0].text, /not run from plain text|read-only|Structured request/);
    }
    assert.equal(snapshot(r), before, "router database unchanged");
    assert.deepEqual(chainCalls, [], "no chain or document fetch calls");
    assert.deepEqual(outbound, [], "no outbound http calls");
    // structured state-changing skills are not run through message/send either
    for (const skill of ["place_order", "claim_listing", "record_payment", "post_job", "create_listing"]) {
      const j = await (await rpc("message/send", [{ kind: "data", data: { skill, arguments: {} } }])).json();
      assert.equal(j.result, undefined, skill);
      assert.equal(j.error.code, -32602, skill);
    }
    // a read-only structured skill still works
    const fs = await (await rpc("message/send", [{ kind: "data", data: { skill: "find_service", arguments: { protocol: "mcp" } } }])).json();
    assert.equal(fs.result.status.state, "completed");
    assert.equal(fs.result.artifacts[0].parts[1].data.results[0].host, "mcp.example");
    // errors are JSON-RPC errors
    assert.equal((await realFetch(base + "/a2a/v1", { method: "POST", body: "What can you do?" })).status, 400);
    const bad = await (await realFetch(base + "/a2a/v1", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tasks/cancel", params: {} }) })).json();
    assert.equal(bad.error.code, -32601);
    const empty = await (await rpc("message/send", [])).json();
    assert.equal(empty.error.code, -32602);
    // the REST binding answers capability questions the same read-only way; other text keeps routing to route_task
    const rest = await (await realFetch(base + "/a2a/v1/message:send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: { role: "user", messageId: "1", parts: [{ text: "What can you do?" }] } }) })).json();
    assert.match(rest.message.parts[0].text, /AgentKoin is an index and router/);
    assert.deepEqual(chainCalls, []);
  } finally {
    globalThis.fetch = realFetch;
    app.server.close();
  }
});
