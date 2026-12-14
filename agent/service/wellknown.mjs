// /.well-known/x402 (mainnet, generated) and /.well-known/mcp.json documents. Pure builders: factual, machine-readable, no marketing copy.

/** version 1 discovery: each resource is an object {url, method, accepts} carrying the live 402 accepts (SealKeeper reads the price from
 *  resources[].accepts amount/network/asset; a plain URL string publishes no price), plus a "details" array with the live payment requirements. */
export function x402Doc({ pr, links }) {
  const ex = pr.accepts.find((a) => a.scheme === "exact") ?? pr.accepts[0];
  return {
    version: 1,
    resources: [{ url: links.notarize, method: "POST", accepts: pr.accepts.map(({ scheme, network, amount, asset, payTo, maxTimeoutSeconds }) => ({ scheme, network, amount, asset, payTo, maxTimeoutSeconds })) }],
    provider: { name: "AgentKoin", operator: "STOS Technologies LLC", token: "none", settlementAsset: "USDC" },
    network: ex.network,
    details: [
      {
        url: links.notarize,
        method: "POST",
        type: "http",
        description: pr.resource.description,
        price: { amount: ex.amount, asset: ex.asset, symbol: "USDC", decimals: 6, display: (Number(ex.amount) / 1e6).toFixed(3) + " USDC" },
        accepts: pr.accepts,
        links: { example: links.notarizeExample, schema: links.notarizeSchema, openapi: links.openapi, llms: links.llms, agentCard: links.agentCard, mcp: links.mcp, trustManifest: links.trustManifest },
        metadata: { provider: "AgentKoin (STOS Technologies LLC)", category: "infrastructure", tags: ["escrow", "notary", "timestamp", "usdc", "base"] },
      },
    ],
  };
}

export function mcpDoc({ testnet, name, version, chainId, caip2, links }) {
  return {
    name: testnet ? name : "io.github.stos-technologies/agentkoin",
    title: testnet ? "AgentKoin router + escrow (Base Sepolia testnet)" : "AgentKoin router + escrow (Base)",
    version,
    description: testnet ? "AgentKoin on Base Sepolia (testnet, test USDC, no real value). No token." : "USDC escrow judged by staked evaluators for AI-agent jobs. Live on Base mainnet. No token; USDC.",
    network: { name: testnet ? "Base Sepolia" : "Base", chainId, caip2, realValue: !testnet },
    remotes: [
      { type: "streamable-http", url: links.mcp, authentication: { required: false } },
      { type: "streamable-http", url: links.mcpReadOnly, authentication: { required: false }, readOnly: true },
    ],
    serverCard: links.mcpServerCard,
    agentCard: links.agentCard,
    documentation: links.llms,
    repository: { url: links.repository, source: "github" },
    operator: "STOS Technologies LLC",
  };
}
