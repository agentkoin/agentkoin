// PAYMENT-REQUIRED header copy of a 402 challenge (pure; shared by the service and tests).
// Kept small for proxies with 8 KB header limits. Same x402Version/error/resource/exampleUrl/responseSchemaUrl and the
// same USDC accepts entries as the body; parts listed in `bodyOnly` are present only in the JSON body.
export const HEADER_BUDGET_BYTES = 6144;
export const HEADER_MARGIN_BYTES = 256;
export const HEADER_LIMIT_BYTES = HEADER_BUDGET_BYTES - HEADER_MARGIN_BYTES; // 5,888 B, all response headers of a 402
const BODY_ONLY_SCHEMES = ["agentcoin-swap"]; // quote-bound entries: full terms (quote, settlement) only in the body

export function headerCopy(pr) {
  const ext = { ...(pr.extensions ?? {}) };
  delete ext["agentcoin-escrow"];
  if (ext.bazaar?.info?.output) ext.bazaar = { ...ext.bazaar, info: { ...ext.bazaar.info, output: { type: ext.bazaar.info.output.type ?? "json" } } };
  const accepts = pr.accepts.filter((a) => !BODY_ONLY_SCHEMES.includes(a.scheme));
  const omitted = BODY_ONLY_SCHEMES.filter((s) => pr.accepts.some((a) => a.scheme === s)).map((s) => `accepts.${s}`);
  return { ...pr, accepts, extensions: ext, bodyOnly: ["extensions.bazaar.info.output.example", "extensions.agentcoin-escrow", ...omitted] };
}
