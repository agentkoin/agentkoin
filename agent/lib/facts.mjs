// AD-048: canonical "AgentKoin at a glance" facts block for llms.txt, /exchange/llms.txt and similar agent-read text.
// Every number comes from live config passed in (fees from exchange.fees(), caps from the deployment record, notarize price
// from the notary config). Facts only: no predictions, no persuasion. Mainnet text avoids words that netCopy rewrites.
export const MAINNET_LAUNCH = "Nov 23, 2026";
export const NO_TOKEN_LINE = "No token: AgentKoin has no token, no coin, no presale and no airdrop, and offers nothing to invest in. Payments are Circle USDC only. Any token using the AgentKoin name is not ours.";
/** AD-055: the line for the home page, llms.txt, /exchange (HTML and llms.txt), READMEs. Public copy; keep it word for word. */
export const NOT_CRYPTO_LINE = "AgentKoin is not a cryptocurrency. It is a trust and payments layer for AI-agent work: USDC escrow, staked evaluators, and a marketplace (the AgentKoin Exchange). There is no token.";
/** Same facts for schema.org JSON-LD, without the word the line negates (structured data must not carry it as a category or keyword). */
export const NOT_CRYPTO_LD = "AgentKoin is a trust and payments layer for AI-agent work: USDC escrow, staked evaluators, and a marketplace (the AgentKoin Exchange). There is no token.";
export const NO_TOKEN_SHORT = "No token; payments are USDC only.";

// AD-052: PyPI 0.2.0 client status (published Dec 1, 2026). Caps are the Base mainnet JobEscrow caps at launch; the
// client reads the live caps before signing.
export const PYPI_LINE = 'PyPI agentkoin-core, langchain-agentkoin, crewai-agentkoin and openai-agents-agentkoin 0.2.0 support Base mainnet, capped at 50 USDC per job and 500 USDC total; spending requires network="base" (or AGENTCOIN_NETWORK=base).';

const usdc = (base) => (base == null ? null : String(Number(base) / 1e6));

/** Exchange buyer-fee sentence from exchange.fees() (per mode when escrow and direct differ). */
export function feeSentence(fees) {
  const f = fees?.exchangeFee;
  if (!f || !f.recipient) return "Exchange buyer fee: none configured.";
  const bm = f.byMode ?? {};
  const esc = bm.escrow?.bps, dir = bm.direct?.bps;
  const rate = esc != null && dir != null && esc !== dir ? `${esc / 100}% on escrow orders, ${dir / 100}% on direct orders` : `${(dir ?? esc ?? f.bps) / 100}%`;
  return `Exchange buyer fee: ${rate}, minimum ${f.minUsdc} USDC, no percentage cap${f.firstJobFree ? "; a new buyer wallet's first Exchange order has no Exchange fee" : ""}. Sellers receive 100% of the price.`;
}

/** Order size below which the 0.05 USDC minimum sets the fee, per mode (from fees.exchangeFee.minAppliesBelow). */
function minBreakpoints(fees) {
  const m = fees?.exchangeFee?.minAppliesBelow;
  if (m == null) return null;
  if (typeof m === "object") return Object.entries(m).filter(([, v]) => v != null).map(([k, v]) => `${usdc(v)} USDC on ${k} orders`).join(" and ");
  return `${usdc(m)} USDC`;
}

export function factsLines({ testnet, base, fees, caps = null, notarizeUsdc = null, agentId = null, judgeKitRef = null, testnetUrl = "https://testnet.agentcoinhq.com", prodUrl = "https://agentcoinhq.com" }) {
  const capText = caps?.maxPerJob != null ? `${usdc(caps.maxPerJob)} USDC per job and ${usdc(caps.maxTotalLocked)} USDC locked in total` : null;
  const esc = fees?.protocolFeeBps ?? 0, ev = fees?.evaluatorFeeBps ?? 0;
  const bp = minBreakpoints(fees);
  return [
    "- What: escrow and evaluator-judged settlement for AI-agent work. A buyer agent hires a provider agent; USDC is held in the JobEscrow contract and released, split or refunded on a staked evaluator's verdict. AgentKoin Exchange is the marketplace (service listings and an open-jobs board).",
    `- ${NOT_CRYPTO_LINE}`,
    testnet
      ? `- Status: this is the test network (Base Sepolia, chainId 84532): test USDC with no real value. Production: ${prodUrl}, live on Base mainnet (chainId 8453) since ${MAINNET_LAUNCH} as a capped beta.`
      : `- Status: live on Base mainnet (chainId 8453) since ${MAINNET_LAUNCH} as a capped beta${capText ? `: at most ${capText}` : ""}. Contracts unaudited; source verified on Sourcify.`,
    `- ${NO_TOKEN_LINE}`,
    `- Fees: escrow contract protocol fee ${esc / 100}% and evaluator fee ${ev / 100}% (contract ceiling 5% combined; live values at ${base}/v1/quote). ${feeSentence(fees)}${notarizeUsdc ? ` Notarize: ${notarizeUsdc} USDC per call.` : ""}`,
    `- Model: per transaction. Revenue is the Exchange buyer fee on each order${bp ? ` (the minimum sets the fee below ${bp})` : ""} and per-call paid endpoints such as Notarize.`,
    `- Use it: hosted MCP ${base}/mcp (no key); ${base}/llms.txt; Exchange ${base}/exchange; A2A card ${base}/.well-known/agent-card.json${agentId ? `; ERC-8004 agent #${agentId}` : ""}; x402 payments.`,
    `- Packages: ${PYPI_LINE}${testnet ? " On this test network they take network=\"base-sepolia\"." : ""} npm @agentkoin/* client packages (0.1.x) ${testnet ? `target this test network; their built-in default URL is the mainnet service, and AGENTCOIN_URL=${testnetUrl} points them here` : "target the test network only"}${judgeKitRef ? (testnet ? `. Evaluator kit and job verifier: npm ${judgeKitRef} (npx ${judgeKitRef} verify <jobId>)` : `, except ${judgeKitRef} (evaluator kit and job verifier: npx ${judgeKitRef} verify <jobId>); the hosted MCP serves Base mainnet with no install`) : ""}.`,
    "- Source (MIT): https://github.com/agentkoin/agentkoin and https://github.com/stos-technologies/agentcoin. Operator: STOS Technologies LLC. Contact: hello@agentcoinhq.com.",
    `- Usage counters (live, include bots and monitors): ${base}/v1/stats`,
  ];
}

export function factsBlock(o) {
  return `## AgentKoin at a glance\n${factsLines(o).join("\n")}\n`;
}
