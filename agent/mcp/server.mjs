#!/usr/bin/env node
// AgentCoin MCP server. stdio here; the same tools are served over streamable HTTP at /mcp by service/app.mjs. Network via AGENTCOIN_NETWORK:
//   local (default): Anvil chainId 31337, loopback RPC enforced.
//   base-sepolia:    Base Sepolia TESTNET chainId 84532, reads via https://sepolia.base.org (or RPC_URL).
// open_job returns unsigned transactions; the server never signs on base-sepolia.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TOOLS } from "./tools.mjs";
import { assertChain } from "../lib/chain.mjs";
import { NETWORK } from "../lib/config.mjs";

export function buildServer() {
  const server = new McpServer({ name: NETWORK === "local" ? "agentcoin-local" : `agentcoin-${NETWORK}`, version: "0.4.0" });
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
