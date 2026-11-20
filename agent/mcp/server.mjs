#!/usr/bin/env node
// AgentCoin MCP server. stdio here; the same tools are served over streamable HTTP at /mcp by service/app.mjs. Network via AGENTCOIN_NETWORK:
//   local (default): Anvil chainId 31337, loopback RPC enforced.
//   base-sepolia:    Base Sepolia TESTNET chainId 84532, reads via https://sepolia.base.org (or RPC_URL).
// open_job returns unsigned transactions; the server never signs on base-sepolia.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TOOLS as LEGACY_TOOLS } from "./tools.mjs";
import { assertChain } from "../lib/chain.mjs";
import { NETWORK } from "../lib/config.mjs";
import { VERSION, mcpServerName } from "../lib/version.mjs";

// tools: the six router tools (find_service, route_task, place_order, get_order, claim_listing, verify) built by
// service/app.mjs createApp().tools; LEGACY_TOOLS (v0.4 escrow-only set) only when no router is available.
export function buildServer({ tools = LEGACY_TOOLS, version = VERSION } = {}) {
  const server = new McpServer({ name: mcpServerName(NETWORK), version });
  for (const t of tools) {
    server.registerTool(t.name, t.config, async (args) => {
      try {
        if (!t.offline) await assertChain();
        const out = JSON.parse(JSON.stringify(await t.handler(args), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
        return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: e.shortMessage ?? e.message }) }] };
      }
    });
  }
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { createApp } = await import("../service/app.mjs");
  const app = createApp();
  app.router.importSeed();
  await app.registerNotarySeed().catch(() => null);
  await buildServer({ tools: app.tools }).connect(new StdioServerTransport());
}
