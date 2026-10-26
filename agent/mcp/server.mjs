#!/usr/bin/env node
// AgentCoin MCP server (stdio). LOCAL ONLY: talks to Anvil (chainId 31337) at RPC_URL (loopback enforced).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TOOLS } from "./tools.mjs";
import { assertChain } from "../lib/chain.mjs";

export function buildServer() {
  const server = new McpServer({ name: "agentcoin-local", version: "0.1.0" });
  for (const t of TOOLS) {
    server.registerTool(t.name, t.config, async (args) => {
      try {
        await assertChain();
        const out = await t.handler(args);
        return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: e.shortMessage ?? e.message }) }] };
      }
    });
  }
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await buildServer().connect(new StdioServerTransport());
}
