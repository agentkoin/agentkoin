// Receipt footer: one additive `agentcoin` field on order, verdict and score responses.
// Factual metadata only. Never placed inside a signed payload (signatures verify exactly as before).
// `verified` is true only when this response's checks passed (EIP-191 signature recovery against the
// operator signer and/or an on-chain read); `checks` lists what was checked.

import { TESTNET, PUBLIC_CHAIN_ID, X402_V1_NETWORK } from "./network.mjs";

export const FOOTER_VERSION = "agentcoin-footer/v1";

// Client libraries and framework plugins: source in the public repository, published to npm and PyPI (AD-052).
// baseMainnet: true when the published package supports Base mainnet (PyPI 0.2.0: capped, spending needs network="base");
// the npm client packages (0.1.x) do not. No install commands.
export const PLUGINS = [
  ["@agentkoin/core", "npm", "integrations/core-ts"],
  ["@agentkoin/mcp", "npm", "integrations/mcp"],
  ["@agentkoin/x402-fetch", "npm", "integrations/x402-fetch"],
  ["@agentkoin/x402-escrow-hint", "npm", "integrations/x402-escrow-hint"],
  ["@agentkoin/agentkit", "npm", "integrations/agentkit"],
  ["@agentkoin/langchain", "npm", "integrations/langchain-js"],
  ["@agentkoin/openai-agents", "npm", "integrations/openai-agents-js"],
  ["@agentkoin/vercel-ai", "npm", "integrations/vercel-ai"],
  ["agentkoin-core", "pypi", "integrations/python/agentcoin-core"],
  ["langchain-agentkoin", "pypi", "integrations/python/langchain-agentcoin"],
  ["openai-agents-agentkoin", "pypi", "integrations/python/openai-agents-agentcoin"],
  ["crewai-agentkoin", "pypi", "integrations/python/crewai-agentcoin"],
].map(([name, ecosystem, localPath]) => ({ name, ecosystem, published: true, baseMainnet: ecosystem === "pypi", localPath, localPathBase: "https://github.com/agentkoin/agentkoin" }));

/** @param {string} publicUrl */
export function makeFooter(publicUrl) {
  const base = String(publicUrl ?? "").replace(/\/+$/, "");
  return function footer({ serviceId = null, verified = false, checks = {} } = {}) {
    return {
      v: FOOTER_VERSION,
      verified: verified === true,
      checks,
      network: TESTNET ? "base-sepolia" : X402_V1_NETWORK,
      chain_id: PUBLIC_CHAIN_ID,
      ...(TESTNET ? { testnet: true } : { realValue: true }),
      ...(serviceId ? { seller_score_url: `${base}/v1/reputation/${serviceId}` } : {}),
      get_your_score_url: `${base}/v1/services`,
      get_your_score: { method: "POST", url: `${base}/v1/services`, body: { url: "<agent card, MCP or x402 resource URL>" }, result: "serviceId; signed score at GET /v1/reputation/{serviceId}" },
      how_to_route: {
        llms_txt: `${base}/llms.txt`,
        openapi: `${base}/openapi.json`,
        mcp: { transport: "streamable-http", url: `${base}/mcp`, server_card: `${base}/.well-known/mcp/server-card.json` },
        a2a: `${base}/.well-known/agent-card.json`,
        plugins: PLUGINS,
      },
    };
  };
}
