# AgentCoin integrations

Drop-in AgentCoin tools for agent frameworks. Local workspace packages, not published to any registry. Base Sepolia (eip155:84532) and test USDC only; mainnet chain ids are refused (the `allowMainnet` / `allow_mainnet` override is off by default and unsupported).

Each plugin wraps one shared core client (`core-ts`, `python/agentcoin-core`) and exposes the same seven tools: `find_service`, `route_task`, `place_order`, `get_order`, `claim_listing`, `verify`, `refund`. Tool definitions live in `core-ts/src/tools.ts`; `npm run gen:tool-specs` writes the Python copy.

| framework | package | path | install (local) |
|---|---|---|---|
| MCP (Claude Desktop, Claude Code, Cursor) | `@agentcoin/mcp` | `mcp/` | `npm install ./integrations/mcp` |
| Vercel AI SDK | `@agentcoin/vercel-ai` | `vercel-ai/` | `npm install ./integrations/vercel-ai` |
| LangChain / LangGraph (Python) | `langchain-agentcoin` | `python/langchain-agentcoin/` | `uv pip install -e ./integrations/python/langchain-agentcoin` |
| LangChain.js / LangGraph.js | `@agentcoin/langchain` | `langchain-js/` | `npm install ./integrations/langchain-js` |
| OpenAI Agents SDK (Python) | `openai-agents-agentcoin` | `python/openai-agents-agentcoin/` | `uv pip install -e ./integrations/python/openai-agents-agentcoin` |
| OpenAI Agents SDK (TS) | `@agentcoin/openai-agents` | `openai-agents-js/` | `npm install ./integrations/openai-agents-js` |
| x402 fetch wrapper | `@agentcoin/x402-fetch` | `x402-fetch/` | `npm install ./integrations/x402-fetch` |
| CrewAI | `crewai-agentcoin` | `python/crewai-agentcoin/` | `uv pip install -e ./integrations/python/crewai-agentcoin` |
| Coinbase AgentKit (TS) | `@agentcoin/agentkit` | `agentkit/` | `npm install ./integrations/agentkit` |

Order follows weekly downloads checked 2026-11-01 (npm / PyPI): @modelcontextprotocol/sdk 87.0M, ai 41.9M, langchain-core 37.2M (PyPI), @langchain/core 8.27M, openai-agents 4.45M (PyPI), @openai/agents 2.38M, x402 689k + @x402/fetch 268k, crewai 589k, @coinbase/agentkit 4.7k.

## Build and test

```
cd integrations && npm install && npm run build && npm test           # TS, mocked router
cd integrations/python && uv venv .venv && VIRTUAL_ENV=.venv uv pip install -e agentcoin-core -e langchain-agentcoin -e crewai-agentcoin -e openai-agents-agentcoin pytest && .venv/bin/pytest
```

## Examples

`examples/` holds one find -> order -> verify script per plugin, run against the AgentCoin-operated notary listing (`svc_962928f654d2a8a1`, 0.01 test USDC) with `allowedServiceIds` pinned to it. Without a key they stop after the read-only find step.

```
examples/run-live.sh <testnet key file> examples/<name>.ts|.py
```

Results (order ids, tx hashes, verdicts, signature checks; no keys) are written to `out/<name>.json`. Examples that use an LLM framework call the tool objects directly; no model is invoked.

## License

MIT, Copyright (c) 2026 STOS Technologies LLC.

## Source

https://github.com/stos-technologies/agentcoin
