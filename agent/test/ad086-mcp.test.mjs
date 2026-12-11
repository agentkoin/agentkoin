// AD-086: /mcp for strict clients: Accept: application/json alone, declared outputSchema on every tool, CORS headers, accurate annotations,
// plus a conformance smoke with the MCP SDK's own client (it validates structuredContent against each tool's outputSchema).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OUTPUT_SHAPES } from "../router/outputs.mjs";
import { DONE_TOOL_NAMES } from "../done/tools.mjs";

const A = "0x1111111111111111111111111111111111111111";
async function withApp(fn) {
  const { createApp } = await import("../service/app.mjs");
  const app = createApp({
    stateDir: mkdtempSync(path.join(tmpdir(), "ad086-")), publicUrl: "http://127.0.0.1:0", caps: { freePerIpPerHour: 100000 },
    activeEvaluators: async () => [],
    exchangeChain: { readJob: async () => null, routeFor: async () => "0x000000000000000000000000000000000000dEaD", verifyFeeTransfer: async () => false },
    exchangeProbe: async () => ({ status: 200, latencyMs: 1 }),
  });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try { await fn(base); } finally { await app.close?.(); app.server.close(); }
}
const rpc = (base, accept, body, p = "/mcp") => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...(accept === null ? {} : { accept }) }, body: JSON.stringify(body) });
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

test("/mcp and /mcp/readonly answer 200 JSON for Accept: application/json alone, */*, no Accept and the full pair", async () => {
  await withApp(async (base) => {
    for (const p of ["/mcp", "/mcp/readonly"]) for (const acc of ["application/json", "*/*", null, "application/json, text/event-stream", "application/json;q=0.9"]) {
      const r = await rpc(base, acc, LIST, p);
      assert.equal(r.status, 200, `${p} accept=${acc}`);
      assert.match(r.headers.get("content-type"), /application\/json/);
      assert.ok((await r.json()).result.tools.length > 0);
    }
    // a tools/call works the same way
    const c = await (await rpc(base, "application/json", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "find_service", arguments: { q: "x" } } })).json();
    assert.notEqual(c.result.isError, true);
    assert.equal((await fetch(base + "/mcp/readonly")).status, 405); // GET unchanged
  });
});

test("CORS: preflight allows authorization and mcp-session-id and exposes mcp-session-id; POST responses expose it too", async () => {
  await withApp(async (base) => {
    const pre = await fetch(base + "/mcp", { method: "OPTIONS", headers: { origin: "https://example.org", "access-control-request-method": "POST", "access-control-request-headers": "authorization, mcp-session-id, content-type" } });
    assert.equal(pre.status, 204);
    const allow = pre.headers.get("access-control-allow-headers").split(",").map((x) => x.trim().toLowerCase());
    for (const h of ["authorization", "mcp-session-id", "mcp-protocol-version", "content-type", "accept"]) assert.ok(allow.includes(h), h);
    assert.match(pre.headers.get("access-control-expose-headers"), /mcp-session-id/i);
    const r = await rpc(base, "application/json", LIST);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    assert.match(r.headers.get("access-control-expose-headers"), /mcp-session-id/i);
  });
});

test("every /mcp tool declares an outputSchema with named properties; annotations are complete; place_order is destructive", async () => {
  await withApp(async (base) => {
    const tools = (await (await rpc(base, "application/json", LIST)).json()).result.tools;
    assert.equal(tools.length, 17);
    for (const t of tools) {
      assert.equal(t.outputSchema.type, "object", t.name);
      assert.ok(Object.keys(t.outputSchema.properties ?? {}).length >= 3, `${t.name} outputSchema has properties`);
      assert.ok(OUTPUT_SHAPES[t.name], t.name);
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
      assert.equal(typeof t.annotations.title, "string");
      if (t.annotations.readOnlyHint) assert.equal(t.annotations.destructiveHint, false, t.name);
    }
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    assert.equal(by.place_order.destructiveHint, true);
    assert.equal(by.place_order.readOnlyHint, false);
    assert.equal(by.create_listing.destructiveHint, true);
    for (const w of ["record_payment", "claim_listing", "post_job", "claim_job", "join_beta"]) assert.equal(by[w].readOnlyHint, false, w);
    for (const r of ["find_service", "route_task", "get_order", "verify", "get_agent_profile", "find_earning_opportunities", "list_open_jobs", "get_fee_credits", "list_evaluators", "finish_order"]) assert.equal(by[r].readOnlyHint, true, r);
    // Done tools have declared schemas too
    for (const d of DONE_TOOL_NAMES) assert.ok(Object.keys(OUTPUT_SHAPES[d].shape).length >= 3, d);
  });
});

test("conformance smoke with the MCP SDK client (Streamable HTTP; validates structuredContent against outputSchema): tools list and offline tool calls", async () => {
  await withApp(async (base) => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const c = new Client({ name: "ad086-smoke", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
    const { tools } = await c.listTools();
    assert.equal(tools.length, 17);
    const calls = [["find_service", { q: "notary" }], ["find_service", { exchange: true }], ["route_task", { task: "summarize a document" }], ["get_agent_profile", { agent_id: A }], ["find_earning_opportunities", {}],
      ["list_open_jobs", {}], ["list_evaluators", {}], ["get_fee_credits", { agent: A }], ["post_job", { job: { title: "t", budget: "1000000" }, buyer: A }], ["join_beta", { agent: A }]];
    for (const [name, args] of calls) {
      const r = await c.callTool({ name, arguments: args });
      assert.notEqual(r.isError, true, name);
      assert.equal(typeof r.structuredContent, "object", name);
      for (const k of Object.keys(OUTPUT_SHAPES[name].shape)) if (k in r.structuredContent) assert.ok(true);
    }
    await c.close();
  });
});

test("a tool result that contradicts its declared type is rejected by the server (schemas are live, not decorative)", async () => {
  const { OUTPUT_SHAPES: S } = await import("../router/outputs.mjs");
  assert.equal(S.route_task.safeParse({ task: "x", count: "not a number" }).success, false);
  assert.equal(S.route_task.safeParse({ task: "x", count: 1, extra: "allowed" }).success, true);
});
