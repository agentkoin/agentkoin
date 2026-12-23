#!/usr/bin/env node
// AgentCoin public TESTNET service (one process). Base Sepolia only when AGENTCOIN_NETWORK=base-sepolia; test USDC,
// no real value. Binds 127.0.0.1 (put a tunnel / reverse proxy in front; set TRUST_PROXY=1 behind one).
//  - x402 paid endpoint POST /v1/notarize (0.01 test USDC): payment is routed into JobEscrow (EscrowDepositRoute).
//    The service returns an operator-signed timestamp receipt whose keccak256(RFC8785) is submitted on chain as the
//    escrow deliverableHash; a background evaluator checks the hash, issues the verdict and finalizes after the
//    challenge window.
//  - hosted facilitator /facilitator/{supported,verify,settle} (relayer pays gas; restricted to AgentCoin routes)
//  - remote MCP over streamable HTTP at /mcp (stateless), same tools as the stdio server
//  - discovery docs: /QUICKSTART-AGENTS.md, /llms.txt, /openapi.json, /.well-known/*, /discovery/resources
//  - /v1/faucets (pointers only), /v1/stats (anonymous), /v1/caps
// Every JSON object response carries the VALUE_LABEL fields (testnet/realValue) and an X-AgentCoin-Testnet header.
import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { keccak256, toBytes, getAddress, parseEventLogs, isHex, erc20Abi as erc20AbiViem } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { contracts, wallet, send, sendIdempotent, read, publicClient, assertChain, rawLogsChunked } from "../lib/chain.mjs";
import { loadStakeScanCache, saveStakeScanCache, freshness, DEFAULT_STAKE_SCAN_TTL_MS } from "../lib/stake-scan-cache.mjs";
import { knownEvaluators, evaluatorCandidates, evaluatorRow, SELECTION_TEXT, accumulateTrackRecords, shouldCacheEvaluatorList, shouldAwaitJobIndex, listNeedsFreshScan, evaluatorListCacheValid } from "../lib/evaluators.mjs";
import { ProfileStore, CanaryQueue, handleProfile, handleCanary, fullRow, onboardingBlock, stakeStatus, foldStakeEvents } from "../lib/evaluator-onboarding.mjs";
import { SITE_ROUTES, sitePageHtml, sitePageMachine, negotiate, linkHeader, liveTiles } from "./site.mjs";
import { zhTwText, zhTwHtml, zhTwJson } from "./zh-tw.mjs";
import { earnLlmsBlock, skillMd, sitemapXml } from "./earn.mjs";
import { handleA2aJsonRpc, plainTextReply, isCapabilityQuestion } from "./a2a-text.mjs";
import { isReportDate, loadReports, reportsIndexJson, reportsIndexMarkdown, reportsIndexHtml, reportJson, reportMarkdown, reportHtml } from "./reports.mjs";
import { wantsHtml, landingHtml, privacyHtml, privacyDraftHtml, risksHtml, SITE, readBrand, BRAND_FILES, readJob, JOB_FILES, readFont, FONT_FILES, receiptJob } from "./landing.mjs";
import { AGENT_DIR, ROOT, CHAIN_ID, STATES, TOKEN_EIP712, ABI, ARTIFACTS_DIR, NETWORK, PUBLIC_BASE_URL, VALUE_LABEL, roleKey, LOG_READS } from "../lib/config.mjs";
import { quote, evaluatorSnapshot, jobStatus as protocolJobStatus, refreshEscrowArbitrator } from "../lib/protocol.mjs";
import { evaluatorReputation } from "../lib/indexer.mjs";
import { verifyDocument } from "../lib/verify.mjs";
import { jcs, omit } from "../lib/canonical.mjs";
import { parseCriteriaParams, parseDeliverableId, criteriaOffer, criteriaBytes, deliverableBytes, deliverableSha256, CRITERIA_VOCABULARY } from "../lib/criteria.mjs";
import { signEip191, verifyEip191 } from "../lib/sign.mjs";
import { withEscrowHint } from "../../integrations/x402-escrow-hint/index.mjs";
import { operatorKey } from "../lib/keys.mjs";
import { checkExactAuthorization } from "../x402/server.mjs";
import { payaiEnabled, payaiVerify, payaiUrl } from "../x402/payai.mjs";
import { createBazaarCatalog } from "../x402/bazaar-catalog.mjs";
import { x402Doc, mcpDoc } from "./wellknown.mjs";
import { findUsdcTransferToRoute, jobCreatedFromReceipt, depositAttestedFromReceipt, attachedTxHashes } from "../x402/route-deposit.mjs";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { Caps, capReasonCode } from "./caps.mjs";
import { fetchCriteriaBytes } from "../lib/safe-fetch.mjs";
import { OptOutTokens, proofTarget, proofOptions, verifyOptOutProof, OPTOUT_ACTIONS } from "../router/optout-proof.mjs";
import { NOTARY_RESPONSE_SCHEMA, NOTARY_RESPONSE_SCHEMA_JCS, NOTARY_RESPONSE_SCHEMA_HASH } from "../lib/notary-schema.mjs";
import { Stats, parseRef, classifyPayers, parseDemoBuyers } from "./stats.mjs";
import { loadTestKeyDigest, isTestRequest, runAsTest } from "../lib/test-traffic.mjs";
import { RETENTION, runRetention, pruneHitMap, logRun } from "../lib/retention.mjs";
import { EscrowJobIndex, DEFAULT_ESCROWS, knownInternalAddresses } from "./escrow-stats.mjs";
import { ExposureAlert, makeExposureWatcher, sybilConfigFromEnv } from "./exposure-alert.mjs";
import { Router, RouterError, makeFetchDoc } from "../router/router.mjs";
import { routerTools } from "../router/tools.mjs";
import { Exchange, ExchangeError, assertExchangeEscrowOpen, exchangeFee, usdc as usdcStr } from "../exchange/exchange.mjs";
import { OpenJobs } from "../exchange/openjobs.mjs";
import { Beta } from "../exchange/beta.mjs";
import { OrderIntents } from "../exchange/orderintent.mjs";
import { makeExchangeHttp } from "../exchange/http.mjs";
import { createDone, doneConfig } from "../done/index.mjs";
import { seedListings, runSeed, deliverableBytesOf } from "../exchange/seeds.mjs";
import { buildService } from "../router/parse.mjs";
import { OUTCOMES, NET } from "../lib/config.mjs";
import { factsBlock, NO_TOKEN_SHORT } from "../lib/facts.mjs";
import { resolveExchangeFeeRecipient, TESTNET, netCopy, netHide, JUDGE_KIT_REF, EXPLORER, ESCROW_DEFAULT, ESCROW_FEE_BPS, X402_NETWORK, jsonReplacerFor } from "../lib/network.mjs";
import { assertNotSanctioned, sdnMatch } from "../lib/ofac.mjs";
import { headerCopy } from "../lib/header402.mjs";
import { makeChainCache, FRESH_MS_DEFAULT, STALE_MS_DEFAULT } from "../lib/chain-cache.mjs";
import { configureEscrowPause, escrowPaused as escrowPausedAsync, escrowPauseFlagFromEnv, escrowPausedProblem, escrowPauseStatus, escrowPausedRefusals, refreshEscrowPause, EscrowPausedError } from "../lib/escrow-pause.mjs";
import { DeadlineTooFarError, deadlineProblem, deadlineSecondsProblem, deadlineRefusals, capOwnDeadlineSeconds } from "../lib/deadline-limit.mjs";
import { agcConfig, agcExactRequirements, isAgcExact, orderAccepts, agcSwapEntry, agcExactPaymentRecord, agcSwapPaymentRecord, agcReserve, agcQuoteParams, AGC_ABI } from "../lib/agc.mjs";
import { multiAssetConfig, parseQuoteParams, fxQuote, QuoteBook, QuoteError, swapRequirements, slimSwapForHeader, verifySwapPayload, settlementFromReceipt, paymentRecord, paymentFromReceipt, resolveAsset, SETTLER_ABI, BASE_SEPOLIA } from "../lib/multiasset.mjs";

import { VERSION, mcpServerName, mcpServerAlias } from "../lib/version.mjs";
import { createAnchorQueue, AnchorStore, makeSdkSender, makeProxySender } from "../lib/ccd-anchor-queue.mjs";
import { DEFAULT_CCD_GRPC } from "../lib/ccd-anchor.mjs";
import { freeOffer, freeHtml, readTrust, trustPageHtml, mainnetTrustDoc, mainnetTrustHtml } from "../lib/pages.mjs";
import { LEGACY_JOB_HINTS } from "../lib/legacy-job-hints.mjs";
import { collect as collectProof, proofBundle, canonicalProof, fetchBytesDefault, ESCROWS as PROOF_ESCROWS } from "../lib/job-proof.mjs";
import { createArtifactStore, sha256Hex as artifactSha256, digestHeader, ARTIFACT_MAX_BYTES, INLINE_MAX_BYTES } from "../lib/job-artifacts.mjs";
import { dryRunBundle, DryRunInputError, DRY_RUN_MAX_BYTES } from "../lib/verify-bundle-dry-run.mjs";
import { verifyBundleExample } from "../lib/verify-bundle-example.mjs";
import { verifyBundleFixtures } from "../lib/verify-bundle-fixtures.mjs";
import { fixturesArchive, ARCHIVE_CONTENT_TYPE } from "../lib/verify-bundle-fixtures-archive.mjs";
export { VERSION };
export const BRAND_ALT = "AgentKoin: two corner brackets gripping a solid square (the payment held in escrow until a verdict)";
const env = process.env;
const num = (k, d) => (env[k] !== undefined ? Number(env[k]) : d);
const big = (k, d) => (env[k] !== undefined ? BigInt(env[k]) : d);
// "0.002" -> 2000n (USDC, 6 decimals)
export function parseUsdc(v) {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(v).trim());
  if (!m) throw new Error(`not a USDC amount (max 6 decimals): ${v}`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}
// AD-030 gas fee: a separate per-order line item on top of the notary price. Base mainnet default 0.002 USDC = ~2x the
// measured submit cost (75,699 gas x 0.006 gwei + L1 data fee ~5e9 wei = ~4.6e11 wei = ~$0.0008 at $1,689/ETH; the
// mainnet job-1 tx paid 5.9e11 wei = ~$0.001). Testnets default 0. Capped at 0.01 USDC.
export const GAS_FEE_CAP = 10_000n;
export function gasFeeFrom(e = env, testnet = TESTNET) {
  const fee = e.NOTARIZE_GAS_FEE_USDC !== undefined && e.NOTARIZE_GAS_FEE_USDC !== "" ? parseUsdc(e.NOTARIZE_GAS_FEE_USDC) : testnet ? 0n : 2_000n;
  if (fee > GAS_FEE_CAP) throw new Error(`NOTARIZE_GAS_FEE_USDC ${e.NOTARIZE_GAS_FEE_USDC} is above the 0.01 USDC cap`);
  return fee;
}
/** Factual price breakdown shown in 402s, openapi and the index: service price + gas fee = total (all USDC base units). */
export function priceLines(basePrice, gasFee) {
  const fmt = (x) => (Number(x) / 1e6).toString();
  const lineItems = [{ item: "notarize", amount: basePrice.toString(), usdc: fmt(basePrice) }];
  if (gasFee > 0n) lineItems.push({ item: "gas fee", amount: gasFee.toString(), usdc: fmt(gasFee), note: "covers the notary's on-chain submit transaction on Base (~76k gas, ~2x measured cost)" });
  return { currency: "USDC", decimals: 6, lineItems, total: (basePrice + gasFee).toString(), totalUsdc: fmt(basePrice + gasFee) };
}

export const CONFIG = {
  port: num("SERVICE_PORT", Number(new URL(PUBLIC_BASE_URL).port || 8402)),
  publicUrl: PUBLIC_BASE_URL.replace(/\/$/, ""),
  trustProxy: env.TRUST_PROXY === "1",
  basePrice: big("NOTARY_PRICE", 10_000n), // 0.01 USDC service price
  gasFee: gasFeeFrom(),
  get price() {
    return this.basePrice + this.gasFee; // total the payer sends; all of it is held in escrow with the job
  },
  deadlineSeconds: capOwnDeadlineSeconds(num("NOTARY_DEADLINE_SECONDS", 3600), "NOTARY_DEADLINE_SECONDS"), // AD-076: never above 30 days
  facilitatorMaxAmount: big("FACILITATOR_MAX_AMOUNT", 5_000_000n), // 5 test USDC
  // AD-074 (M2): facilitator minimum = the notary price unless set (a 1-base-unit settle no longer gets a relayed tx)
  get facilitatorMinAmount() {
    return env.FACILITATOR_MIN_AMOUNT && /^[0-9]{1,18}$/.test(env.FACILITATOR_MIN_AMOUNT) ? BigInt(env.FACILITATOR_MIN_AMOUNT) : this.price;
  },
  // measured on Base Sepolia v0.3 (settle 397k + submit 71k + verdict 64k + finalize 114k gas at 0.006 gwei) ~3.9e12 wei; 2x margin
  estLifecycleWei: big("EST_LIFECYCLE_WEI", 8_000_000_000_000n),
  estSettleWei: big("EST_SETTLE_WEI", 5_000_000_000_000n),
  // AD-030: the notary refuses new paid calls while the provider wallet cannot pay the submit gas (job 1 on Base
  // mainnet was paid, then submit failed because the provider held 0 ETH). Base submit ~75k gas.
  providerMinGasWei: big("PROVIDER_MIN_GAS_WEI", 3_000_000_000_000n),
  sweepMs: num("SWEEP_MS", 60_000),
  caps: {
    perIpPerDay: num("CAP_PER_IP_PER_DAY", 10),
    perAddressPerDay: num("CAP_PER_ADDRESS_PER_DAY", 5),
    globalPaidPerDay: num("CAP_GLOBAL_PAID_PER_DAY", 100),
    globalGasWeiPerDay: big("CAP_GLOBAL_GAS_WEI_PER_DAY", 50_000_000_000_000n), // 0.00005 ETH/day
    freePerIpPerHour: num("CAP_FREE_PER_IP_PER_HOUR", 600),
  },
  stateDir: env.SERVICE_STATE_DIR ?? path.join(AGENT_DIR, ".state", NETWORK),
  loopMs: num("SERVICE_LOOP_MS", 20_000),
  probeMs: num("ROUTER_PROBE_MS", 600_000),
  routerSeed: env.ROUTER_SEED_FILE ?? path.join(AGENT_DIR, "router", "seed", "index-seed.json.gz"),
  doNotContact: env.DO_NOT_CONTACT_FILE ?? path.join(AGENT_DIR, "doorknock", "do-not-contact.json"),
  submitPerIpPerHour: num("ROUTER_SUBMIT_PER_IP_PER_HOUR", 20),
  maxBody: 16_384,
  // idempotent retry of the notary's job writes (submit, verdict): lib/txretry.mjs
  txRetry: {
    maxAttempts: num("TX_RETRY_MAX_ATTEMPTS", 5),
    baseDelayMs: num("TX_RETRY_BASE_MS", 1000),
    maxDelayMs: num("TX_RETRY_MAX_DELAY_MS", 15_000),
    maxTotalMs: num("TX_RETRY_MAX_TOTAL_MS", 90_000),
    receiptTimeoutMs: num("TX_RETRY_RECEIPT_TIMEOUT_MS", 30_000),
    deadlineMarginS: num("TX_RETRY_DEADLINE_MARGIN_S", 30),
  },
};

const SPEC_TEXT = "agentcoin-notary/v1: JSON receipt {v, digest, note, jobId, client, settleTx, notarizedAt, chainId}; deliverableHash = keccak256(RFC8785(receipt))";
const SPEC_HASH = keccak256(toBytes(SPEC_TEXT));
const FAUCETS = [
  { asset: "USDC (test)", network: "eip155:84532", url: "https://faucet.circle.com", note: "Circle testnet faucet; select Base Sepolia. The x402 exact scheme needs only test USDC: the relayer pays gas." },
  { asset: "ETH (test, gas)", network: "eip155:84532", url: "https://docs.base.org/base-chain/tools/network-faucets", note: "List of Base Sepolia ETH faucets; needed only for direct contract calls (agentcoin-escrow scheme, challenges)." },
];

// ---------------- wallets (serialized per signer) ----------------
const keyFor = (role) => env[`AGENTCOIN_${role.toUpperCase()}_KEY`] ?? roleKey(role);
let W = null;
function wallets() {
  if (W) return W;
  W = { relayer: wallet(keyFor("relayer")), provider: wallet(keyFor("provider")), evaluator: wallet(keyFor("evaluator")) };
  try {
    W.operatorKey = operatorKey().privateKey;
  } catch {
    W.operatorKey = null; // receipts are then unsigned (the on-chain deliverableHash still anchors them)
  }
  return W;
}
// job-lifecycle writes (submit, verdict) go through the idempotent retry in lib/txretry.mjs
const txWrite = (w, c, fn, args, opts) => sendIdempotent(w, c, fn, args, { ...opts, policy: CONFIG.txRetry });
const queues = new Map();
function serial(name, fn) {
  const prev = queues.get(name) ?? Promise.resolve();
  const p = prev.then(fn, fn);
  queues.set(name, p.catch(() => {}));
  return p;
}

// AD-011 Fix 1: the service's own `evaluator` key is only the labeled reference evaluator. Buyers pick any active
// EvaluatorRegistry evaluator per job (?evaluator=<address>); the choice is bound into the exact payTo route address
// (CREATE2 over the offer) and the escrow job, so the service cannot rewrite it. With no choice the default is
// AGENTCOIN_DEFAULT_EVALUATOR if set, else the reference evaluator (keeps the v0.5.15 USDC entries byte-identical).
export const REFERENCE_EVALUATOR_LABEL = TESTNET ? "reference evaluator (operated by STOS Technologies, testnet demo)" : "reference evaluator (operated by STOS Technologies)";
export const referenceEvaluator = () => wallets().evaluator.account.address;
export const defaultEvaluator = () => (/^0x[0-9a-fA-F]{40}$/.test(String(env.AGENTCOIN_DEFAULT_EVALUATOR ?? "").trim()) ? getAddress(env.AGENTCOIN_DEFAULT_EVALUATOR.trim()) : referenceEvaluator());
export const notaryOffer = (evaluator = null, specHash = SPEC_HASH) => ({ provider: wallets().provider.account.address, evaluator: evaluator ? getAddress(evaluator) : defaultEvaluator(), amount: CONFIG.price, deadlineSeconds: BigInt(CONFIG.deadlineSeconds), specHash });
const offerJson = (o) => ({ provider: o.provider, evaluator: o.evaluator, amount: o.amount.toString(), deadlineSeconds: Number(o.deadlineSeconds), specHash: o.specHash });

// ---------------- persistent state (jobs; no personal data) ----------------
class JobStore {
  constructor(file) {
    this.file = file;
    this.jobs = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }
  get(id) {
    return this.jobs[String(id)];
  }
  put(id, v) {
    this.jobs[String(id)] = { ...(this.jobs[String(id)] ?? {}), ...v };
    this.flush();
  }
  pending() {
    // a failed job whose submit tx was broadcast but unconfirmed stays watched: tick() re-adopts it if it landed
    return Object.entries(this.jobs).filter(([, j]) => !["settled", "failed"].includes(j.status) || (j.status === "failed" && j.submitTxInFlight));
  }
  flush() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify(this.jobs, null, 2));
    renameSync(this.file + ".tmp", this.file);
  }
}

// ---------------- helpers ----------------
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
const label = (o) => (o && typeof o === "object" && !Array.isArray(o) ? { ...o, ...VALUE_LABEL } : o);
// service JSON: on mainnet the redundant `testnet: false` key is dropped (realValue stays); notary receipts keep theirs (hash-anchored)
const ser = (v) => JSON.stringify(v, jsonReplacerFor(), 2);
const serRaw = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const LABEL_HEADER = TESTNET
  ? { "X-AgentCoin-Testnet": String(VALUE_LABEL.testnet), "X-AgentCoin-Real-Value": String(VALUE_LABEL.realValue) }
  : { "X-AgentCoin-Network": X402_NETWORK, "X-AgentCoin-Real-Value": String(VALUE_LABEL.realValue) };
const EXPOSE = `PAYMENT-REQUIRED, PAYMENT-RESPONSE, EXTENSION-RESPONSES, ${Object.keys(LABEL_HEADER)[0]}`;
/** Mainnet: the base64 PAYMENT-REQUIRED / PAYMENT-RESPONSE headers get the same copy pass as 402 bodies (payment fields are untouched by netCopy). */
function cleanPaymentHeaders(headers) {
  if (TESTNET || !headers) return headers;
  const out = { ...headers };
  for (const k of Object.keys(out)) {
    if (!/^payment-(required|response)$/i.test(k) || typeof out[k] !== "string") continue;
    try {
      const o = JSON.parse(Buffer.from(out[k], "base64").toString("utf8"));
      out[k] = Buffer.from(netCopy(JSON.stringify(o, jsonReplacerFor()))).toString("base64");
    } catch {}
  }
  return out;
}

// AD-074 (L2): HSTS + CSP + frame denial on HTML pages only (JSON, MCP and 402 responses keep their headers and sizes).
// The pages run no script (JSON-LD is data, not executed); styles are inline; the only third-party image is the Serverdex badge.
export const HTML_SECURITY_HEADERS = {
  "strict-transport-security": "max-age=31536000",
  "content-security-policy": "default-src 'self'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://serverdex.io; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
};
const htmlSec = (type) => (String(type).startsWith("text/html") ? HTML_SECURITY_HEADERS : {});
function send_(res, status, body, type, headers = {}) {
  res.writeHead(status, { "content-type": type, "access-control-allow-origin": "*", "access-control-expose-headers": EXPOSE, ...LABEL_HEADER, ...htmlSec(type), ...cleanPaymentHeaders(headers) });
  // Base mainnet wording for service-authored copy only (text pages, 402s, allowlisted discovery JSON);
  // data endpoints and signed artifacts pass through untouched. Identity on testnets (TESTNET short-circuits).
  res.end(!TESTNET && (String(type).startsWith("text/") || status === 402 || res.__copy) ? netCopy(body) : body);
}
const COPY_ROUTES = /^\/(openapi\.json|llms\.txt|healthz|status|\.well-known\/(mcp\/server-card\.json|mcp\.json|agents\.json|agent(?:coin|koin)-exchange\.json)|exchange\/?|exchange\/(llms\.txt|openapi\.json|server\.json|\.well-known\/agent-card\.json|v1\/earn|v1\/stats)|v1\/(caps|faucets|notarize|notarize\/schema\.json))$/;
function sendRaw_(res, status, body, type, headers = {}) {
  res.writeHead(status, { "content-type": type, "access-control-allow-origin": "*", "access-control-expose-headers": EXPOSE, ...LABEL_HEADER, ...htmlSec(type), ...headers });
  res.end(body);
}
/** Dec 14: SealKeeper claim token for agentcoinhq.com (public by design; proves domain control to sealkeeper.run). */
export const SEALKEEPER_CLAIM_TOKEN = "ORckIBCccEcYoU56ar77hAv6On-mQ2xctm4E2fYRQIE";
/** AD-055: Glama connector claim (public by design). Served byte for byte at /.well-known/glama.json and /mcp/.well-known/glama.json on Base mainnet. */
/** AD-078: initialize instructions for the Done-only MCP endpoint /done/mcp (factual; what the tools answer). */
export const DONE_MCP_INSTRUCTIONS = "AgentKoin Done answers permission questions for agents. approve_action returns approve when a permission the person loaded covers the action (open-order, pay-order, publish or tool-call), pending with a review link when none does, and deny for block rules, bad signatures, revoked or expired slips. Done holds and moves no money.";
export const GLAMA_CLAIM = Buffer.from('{"$schema":"https://glama.ai/mcp/schemas/connector.json","claim":"glama_claim_WtKkqAJPxTs4rkjKOI0b0kTf7uTar4jR"}');
const json = (res, status, body, headers = {}) => send_(res, status, ser(label(body)), "application/json", headers);
const rawJson = (res, status, body, headers = {}) => sendRaw_(res, status, serRaw(body), "application/json", headers); // signed artifacts: never mutate
/**
 * AD-069: job proofs (GET /v1/jobs/{id}/proof) are signed per request. The service JSON path (`json` = label + `ser`) drops
 * `testnet: false` on Base mainnet, so a proof signed before serialisation was served with different bytes and every
 * verifier reported "digest mismatch (proof modified)". Fix: sign the wire form (label + the network replacer applied
 * first) and serve it with rawJson, which never mutates. Testnet/local output is unchanged (the replacer is identity there).
 */
export const jobProofWireForm = (doc) => JSON.parse(ser(label(omit(doc, ["signature"]))));
export const jobProofResponseBody = (proof) => serRaw(proof);
export async function signJobProof(doc, privateKey, chainId) {
  const signed = await signEip191(jobProofWireForm(doc), privateKey);
  return { ...signed, signature: { ...signed.signature, kid: `did:pkh:eip155:${chainId}:${signed.signature.signer}#secp256k1` } };
}

// AD-074 (H1, L7): optouts.json is deduped and capped. Unproven requests are scope "do-not-contact" (door-knocker only) and stop
// being stored once the file holds OPTOUT_MAX_UNVERIFIED entries; proven entries ("verified") have their own headroom up to OPTOUT_MAX_ENTRIES.
export const OPTOUT_MAX_ENTRIES = 2000;
export const OPTOUT_REQ_PER_IP_PER_HOUR = 20;
export const OPTOUT_MAX_UNVERIFIED = 1500;
export const OPTOUT_MAX_BYTES = 512 * 1024;
function readOptOuts(f) {
  try {
    const d = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { entries: [] };
    return Array.isArray(d?.entries) ? d : { entries: [] };
  } catch {
    return { entries: [] };
  }
}
function writeOptOuts(f, d) {
  writeFileSync(f + ".tmp", JSON.stringify(d, null, 2) + "\n");
  renameSync(f + ".tmp", f);
}
export function recordOptOut(dir, match, { scope = "do-not-contact", method = null } = {}) {
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "optouts.json");
  const d = readOptOuts(f);
  const key = String(match).toLowerCase();
  const same = d.entries.find((e) => String(e?.match ?? "").toLowerCase() === key && (e.scope ?? "legacy") === scope);
  if (same) return { recorded: true, duplicate: true };
  const unverified = d.entries.filter((e) => e?.scope === "do-not-contact").length;
  if (d.entries.length >= OPTOUT_MAX_ENTRIES || (scope === "do-not-contact" && unverified >= OPTOUT_MAX_UNVERIFIED)) return { recorded: false, reason: "opt-out store full" };
  const e = { match: String(match).slice(0, 300), scope, ...(method ? { method } : {}), reason: scope === "verified" ? "self-service opt-out with proof of control" : "self-service do-not-contact request", at: new Date().toISOString() };
  const next = { ...d, entries: [...d.entries, e] };
  if (Buffer.byteLength(JSON.stringify(next, null, 2)) > OPTOUT_MAX_BYTES) return { recorded: false, reason: "opt-out store full" };
  writeOptOuts(f, next);
  return { recorded: true, duplicate: false };
}
export function removeOptOut(dir, match) {
  const f = path.join(dir, "optouts.json");
  const d = readOptOuts(f);
  const key = String(match).toLowerCase();
  const keep = d.entries.filter((e) => String(e?.match ?? "").toLowerCase() !== key);
  if (keep.length !== d.entries.length) writeOptOuts(f, { ...d, entries: keep });
  return d.entries.length - keep.length;
}

async function readBody(req, max) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBodyBuf(req, max) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/**
 * AD-073: client IP used for the free-request limit, the paid per-IP caps and the Exchange per-IP caps.
 * Without TRUST_PROXY it is the socket address. With TRUST_PROXY=1 (behind Caddy, which overwrites X-Forwarded-For with the
 * address it saw) it is the LAST X-Forwarded-For entry, i.e. the one the proxy set, never the client-controlled leftmost
 * one. CF-Connecting-IP, X-Real-IP and Forwarded are ignored entirely (the service is not behind Cloudflare, and a client
 * can send any value in them). An entry that is not a valid IP address is ignored and the socket address is used.
 */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (xff) {
      const parts = String(Array.isArray(xff) ? xff.join(",") : xff).split(",");
      const last = parts[parts.length - 1].trim();
      if (isIP(last)) return last;
    }
  }
  return req.socket?.remoteAddress ?? "unknown";
}

/**
 * AD-069: operator / self checks are kept out of the AD-058b funnel counters (orderPayLinkViews, ordersFinishedViaPayLink).
 * A request is an operator check when either
 *  - the service runs behind the reverse proxy (TRUST_PROXY=1, as in deploy/Dockerfile*) and the request reached the
 *    process directly from loopback with no proxy headers (e.g. `docker exec ... curl localhost`). Public traffic arrives
 *    through the proxy, which adds X-Forwarded-For (Caddy's reverse_proxy default), so it cannot match; or
 *  - it carries `X-AgentKoin-Operator: <token>` and AGENTCOIN_OPERATOR_STATS_TOKEN (>= 32 chars) is set; compared as
 *    sha256 digests in constant time. Off when the env var is unset. The token is never logged, echoed or stored.
 * Only the counters change: the response is identical for operator and public requests.
 */
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
export function isOperatorCheck(req, { trustProxy = false, token = process.env.AGENTCOIN_OPERATOR_STATS_TOKEN } = {}) {
  const h = req?.headers ?? {};
  const proxied = h["x-forwarded-for"] !== undefined || h["cf-connecting-ip"] !== undefined || h["forwarded"] !== undefined || h["x-real-ip"] !== undefined;
  if (trustProxy && !proxied && LOOPBACK.has(String(req?.socket?.remoteAddress ?? ""))) return true;
  const given = h["x-agentkoin-operator"];
  if (typeof token !== "string" || token.length < 32 || typeof given !== "string" || given.length === 0) return false;
  const a = createHash("sha256").update(given, "utf8").digest(), b = createHash("sha256").update(token, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function parseNotarizeInput(body) {
  let o;
  try {
    o = body ? JSON.parse(body) : {};
  } catch {
    return { error: "body must be JSON" };
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return { error: "body must be a JSON object" };
  const { sha256, data, note } = o;
  if ((sha256 === undefined) === (data === undefined)) return { error: "provide exactly one of sha256 (0x-prefixed 32-byte hex) or data (string, <= 4096 chars)" };
  if (sha256 !== undefined && !(typeof sha256 === "string" && /^0x[0-9a-fA-F]{64}$/.test(sha256))) return { error: "sha256 must be 0x + 64 hex chars" };
  if (data !== undefined && !(typeof data === "string" && data.length <= 4096)) return { error: "data must be a string of at most 4096 chars" };
  if (note !== undefined && !(typeof note === "string" && note.length <= 200)) return { error: "note must be a string of at most 200 chars" };
  const digest = sha256 !== undefined ? sha256.toLowerCase() : "0x" + Buffer.from(require_sha256(data)).toString("hex");
  return { digest, digestKind: sha256 !== undefined ? "sha256 (client-supplied)" : "sha256(utf8(data))", note: note ?? null };
}
import { createHash, timingSafeEqual, randomBytes } from "node:crypto";
function require_sha256(s) {
  return createHash("sha256").update(s, "utf8").digest();
}

/** AD-071: route label for cap-rejection counts: method + path with ids, addresses and numbers replaced (no IPs, bounded). */
export function capRouteLabel(method, p) {
  const q = endpointLabel(String(p ?? "")).replace(/\b(?:lst|xo|oj|ord|svc|evl|job|ev)_[0-9a-f]+/g, "{id}").replace(/0x[0-9a-fA-F]{40,64}/g, "{hex}").replace(/\/\d+(?=\/|$)/g, "/{n}");
  return `${String(method ?? "GET").toUpperCase()} ${q}`.slice(0, 80);
}

function endpointLabel(p) {
  if (p === "/v1/notarize/example" || p === "/v1/notarize/schema.json") return p;
  if (p.startsWith("/v1/notarize/")) return "/v1/notarize/{id}";
  if (p.startsWith("/v1/criteria/")) return "/v1/criteria/{hash}";
  if (p.startsWith("/v1/deliverables/")) return "/v1/deliverables/{id}";
  if (/^\/v1\/escrows\/0x[0-9a-fA-F]{40}\/jobs\/\d+\/proof$/.test(p)) return "/v1/escrows/{escrow}/jobs/{id}/proof";
  if (/^\/v1\/jobs\/\d+\/proof$/.test(p)) return "/v1/jobs/{id}/proof";
  if (p.startsWith("/v1/jobs/")) return "/v1/jobs/{id}";
  if (p.startsWith("/v1/services/")) return p.replace(/svc_[0-9a-f]+/, "{id}");
  if (p.startsWith("/v1/orders/")) return p.replace(/ord_[0-9a-f]+/, "{id}");
  if (p.startsWith("/v1/reputation/")) return "/v1/reputation/{id}";
  return p;
}
export const receiptHash = (receipt) => keccak256(toBytes(jcs(receipt)));

// ---------------- the app ----------------
export function createApp(opts = {}) {
  // Base mainnet: the Exchange fee recipient (fee Safe) is required and must not be the operator signer; refuse to start otherwise.
  const baseFeeRecipient = NETWORK === "base" ? resolveExchangeFeeRecipient({ network: NETWORK, option: opts.exchangeFeeRecipient, env, operatorAddress: wallets().operatorKey ? privateKeyToAccount(wallets().operatorKey).address : null }) : undefined;
  const cfg = { ...CONFIG, ...opts, caps: { ...CONFIG.caps, ...(opts.caps ?? {}) } };
  if (opts.price === undefined) cfg.price = cfg.basePrice + cfg.gasFee; // the CONFIG getter is flattened by the spread
  if (opts.facilitatorMinAmount === undefined) cfg.facilitatorMinAmount = env.FACILITATOR_MIN_AMOUNT && /^[0-9]{1,18}$/.test(env.FACILITATOR_MIN_AMOUNT) ? BigInt(env.FACILITATOR_MIN_AMOUNT) : BigInt(cfg.price);
  mkdirSync(cfg.stateDir, { recursive: true });
  refreshEscrowArbitrator().catch(() => {}); // envelope() reports the live JobEscrow.arbitrator()
  const caps = opts.capsInstance ?? new Caps(cfg.caps);
  const stats = opts.statsInstance ?? new Stats({ file: path.join(cfg.stateDir, "stats.json") });
  // AD-069b: last-known-good chain values for /openapi.json and the 402s (lib/chain-cache.mjs); 503 + Retry-After when the RPC is down and nothing is cached
  const chainCache = makeChainCache({
    now: opts.chainNow ?? Date.now, backoffMs: opts.chainBackoffMs ?? undefined,
    freshMs: Number(opts.chainFreshMs ?? env.AGENTCOIN_CHAIN_FRESH_MS ?? FRESH_MS_DEFAULT),
    staleMs: Number(opts.chainStaleMs ?? env.AGENTCOIN_CHAIN_STALE_MS ?? STALE_MS_DEFAULT),
    onEvent: (ev) => { stats.inc(ev.evt === "chain-stale-served" ? "chainRpcStaleServed" : "chainRpcUnavailable"); if (!ev.backoff) (opts.log ?? ((x) => console.log(JSON.stringify({ t: new Date().toISOString(), ...x }))))(ev); /* one log line per live RPC attempt, every answer is counted */ },
  });
  const offerKey = (o) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  const routeForCached = (o) => chainCache.get(`route:${offerKey(o)}`, () => read(contracts().routeFactory, "routeFor", [o]), "chain values");
  const jobs = new JobStore(path.join(cfg.stateDir, "jobs.json"));
  // AD-071: cap rejections are counted by reason code and route label, and answered with one machine-readable body.
  const CAP_ALT_URL = TESTNET ? null : "https://testnet.agentcoinhq.com";
  const reqCtx = new AsyncLocalStorage(); // per-request client ip, for the cap_status block of 402 bodies (never stored or printed)
  /** Count a cap rejection and build its 429 body (uniform fields + the legacy `caps` snapshot). `r` is the rejected checkFree/admitPaid result. */
  const capRejectBody = (r, route, { settled = false, req = null } = {}) => {
    stats.capRejection(capReasonCode(r.reason), route, req?.headers?.["user-agent"] ?? reqCtx.getStore()?.ua ?? null);
    return { ...caps.rejection(r, { altUrl: CAP_ALT_URL, settled }), caps: caps.snapshot() };
  };
  const capRetryHeaders = (body) => ({ "Retry-After": String(body.retry_after_seconds) });
  const capStatusFor = (ip) => caps.paidStatus(ip ?? reqCtx.getStore()?.ip ?? "unknown", { altUrl: CAP_ALT_URL, estGasWei: cfg.estLifecycleWei });
  const reservations = new Map(); // jobId -> remaining reserved gas for that admitted paid call (in memory)
  const URL_ = (p) => cfg.publicUrl + p;
  const ma = opts.multiAsset ?? multiAssetConfig(env); // AD-009: swap entry only when MULTIASSET_SETTLER is set
  // AD-010: AGC entries, GET /v1/agc and AGC jobs only when AGC_ADDRESS/AGC_ESCROW/AGC_ROUTE_FACTORY/AGC_ADAPTER are set.
  const agc = opts.agc ?? agcConfig(env);
  const AGC_KEY = "agc-"; // job-store key prefix for AGC JobEscrow jobs (their ids restart at 1)
  const agcEscrowRef = () => ({ address: agc.escrow, abi: ABI.escrow });
  const isAgcEscrow = (a) => !!agc.enabled && !!a && getAddress(a) === agc.escrow;
  const delivering = new Set(); // AD-074 (M1): job keys with a delivery in progress
  const jobKey = (escrowAddr, id) => (isAgcEscrow(escrowAddr) ? AGC_KEY + String(id) : String(id));
  const keyRef = (k) => (String(k).startsWith(AGC_KEY) ? { escrow: agcEscrowRef(), id: BigInt(String(k).slice(AGC_KEY.length)) } : { escrow: contracts().escrow, id: BigInt(k) });
  const escrowByAddress = (a) => (isAgcEscrow(a) ? agcEscrowRef() : contracts().escrow);
  const quoteBook = new QuoteBook();
  const chainCall = (a) => publicClient.readContract(a);
  const links = {
    quote: URL_("/v1/quote"),
    quickstart: URL_("/QUICKSTART-AGENTS.md"),
    llms: URL_("/llms.txt"),
    openapi: URL_("/openapi.json"),
    agentCard: URL_("/.well-known/agent-card.json"),
    trustManifest: URL_("/.well-known/agentcoin-trust.json"),
    registration: URL_("/.well-known/agent-registration.json"),
    mcp: URL_("/mcp"),
    mcpReadOnly: URL_("/mcp/readonly"),
    mcpServerCard: URL_("/.well-known/mcp/server-card.json"),
    optOut: URL_("/v1/optout"),
    notarize: URL_("/v1/notarize"),
    evaluators: URL_("/v1/evaluators"),
    evaluatorProfile: URL_("/v1/evaluators/profile"),
    evaluatorCanary: URL_("/v1/evaluators/canary"),
    evaluatorOnboarding: URL_("/v1/evaluators/onboarding"),
    evaluatorDocs: URL_("/EVALUATORS.md"),
    judgeKit: URL_("/EVALUATORS.md#3-run-the-judge-kit-watcher"),
    notarizeExample: URL_("/v1/notarize/example"),
    notarizeSchema: URL_("/v1/notarize/schema.json"),
    faucets: URL_("/v1/faucets"),
    stats: URL_("/v1/stats"),
    facilitator: URL_("/facilitator"),
    discovery: URL_("/discovery/resources"),
    services: URL_("/v1/services"),
    route: URL_("/v1/route"),
    orders: URL_("/v1/orders"),
    index: URL_("/.well-known/agentcoin-index.json"),
    repository: "https://github.com/agentkoin/agentkoin",
    privacy: URL_("/privacy"),
    terms: URL_("/terms"),
    trust: URL_("/trust"),
    ...(TESTNET ? { free: URL_("/free") } : {}), // Dec 16: /free only exists on testnet (Base mainnet returns 404 NO_FREE_OFFER), so mainnet lists no link to it
    exchange: URL_("/exchange"),
    exchangeIndex: URL_("/.well-known/agentcoin-exchange.json"),
    exchangeApi: URL_("/exchange/v1/listings"),
    exchangeLlms: URL_("/exchange/llms.txt"),
    exchangeOpenapi: URL_("/exchange/openapi.json"),
  };

  // ---- seller-side router (index + route + orders + claims + scores), SQLite in this process ----
  const internalAddrs = () => {
    const w = wallets();
    const a = [w.relayer.account.address, w.provider.account.address, w.evaluator.account.address];
    if (w.operatorKey) a.push(privateKeyToAccount(w.operatorKey).address);
    try {
      a.push(privateKeyToAccount(keyFor("deployer")).address);
    } catch {}
    for (const x of String(env.AGENTCOIN_INTERNAL_ADDRESSES ?? "").split(",")) if (/^0x[0-9a-fA-F]{40}$/.test(x.trim())) a.push(x.trim());
    for (const d of parseDemoBuyers(env.AGENTCOIN_DEMO_BUYERS)) a.push(d.address);
    return a;
  };
  const demoBuyers = () =>
    parseDemoBuyers(env.AGENTCOIN_DEMO_BUYERS).map((d) => {
      const address = getAddress(d.address);
      return { ...d, address, hasPaid: stats.payers.has(address.toLowerCase()) };
    });
  // Escrow-direct jobs (v0.5/v0.6 escrows) for /v1/stats: lazy, cached, bounded RPC reads (see escrow-stats.mjs).
  let escrowIdx = opts.escrowStatsIndex ?? null;
  const escrowStatsIndex = () => {
    if (escrowIdx) return escrowIdx;
    const primaryAddr = contracts().escrow.address;
    const defaults = DEFAULT_ESCROWS[CHAIN_ID] ?? [{ label: "escrow", address: primaryAddr, primary: true }];
    escrowIdx = new EscrowJobIndex({
      escrows: defaults.map((e) => ({ ...e, primary: e.address.toLowerCase() === primaryAddr.toLowerCase() })),
      reader: {
        jobCount: (e) => read({ address: e.address, abi: ABI.escrow }, "jobCount", []),
        getJob: async (e, id) => {
          const j = await read({ address: e.address, abi: ABI.escrow }, "getJob", [BigInt(id)]);
          return { client: j.client, evaluator: j.evaluator, state: STATES[j.state], slashBase: j.slashBase };
        },
      },
      file: path.join(cfg.stateDir, "escrow-stats-cache.json"),
      ttlMs: Number(env.AGENTCOIN_ESCROW_STATS_TTL_MS ?? 120_000),
    });
    return escrowIdx;
  };
  const escrowDirectStats = async () => {
    try {
      const idx = escrowStatsIndex();
      const p = idx.refresh();
      if (idx.source === "none") await Promise.race([p, new Promise((r) => setTimeout(r, 8000))]);
      const internal = knownInternalAddresses({ internalAddrs: [...internalAddrs(), referenceEvaluator()], knownEvaluators: knownEvaluators({ agentDir: AGENT_DIR, chainId: CHAIN_ID, env }), deploymentsDir: path.join(ROOT, "deployments") });
      const outsidePayers = [...stats.payers].filter((a) => !internal.has(a));
      return idx.snapshot({ internal, notarizeJobIds: Object.keys(jobs.jobs).filter((k) => /^\d+$/.test(k) && jobs.jobs[k].kind !== "exchange"), notarizePayers: outsidePayers });
    } catch (e) {
      return { error: String(e?.shortMessage ?? e?.message ?? e).slice(0, 160) };
    }
  };
  // AD-076 (part 3): internal exposure alert (sweep H2). Read-only RPC; output = counts in /v1/stats + JSONL in the state dir.
  // On by default on Base mainnet only; AGENTCOIN_EXPOSURE_WATCH=0 turns it off, =1 turns it on elsewhere.
  // AD-118: the interim sybil/verdict-window watcher also runs on the testnet service (Base Sepolia) so it can be verified there.
  const exposureWatchOn = opts.exposureWatch ?? (env.AGENTCOIN_EXPOSURE_WATCH === "1" || ((NETWORK === "base" || NETWORK === "base-sepolia") && env.AGENTCOIN_EXPOSURE_WATCH !== "0"));
  let knownClients = { at: 0, set: new Set() };
  const isKnownClient = (a) => {
    if (Date.now() - knownClients.at > 600_000) {
      let set;
      try { set = knownInternalAddresses({ internalAddrs: [...internalAddrs(), referenceEvaluator()], knownEvaluators: knownEvaluators({ agentDir: AGENT_DIR, chainId: CHAIN_ID, env }), deploymentsDir: path.join(ROOT, "deployments") }); } catch { set = new Set(); }
      for (const x of String(env.AGENTCOIN_EXPOSURE_KNOWN_CLIENTS ?? "").split(",")) if (/^0x[0-9a-fA-F]{40}$/.test(x.trim())) set.add(x.trim().toLowerCase());
      knownClients = { at: Date.now(), set };
    }
    return knownClients.set.has(String(a).toLowerCase());
  };
  const exposureAlert = opts.exposureAlertInstance ?? new ExposureAlert({
    file: path.join(cfg.stateDir, "exposure-alerts.jsonl"),
    stateFile: path.join(cfg.stateDir, "exposure-watch.json"),
    isKnown: isKnownClient,
    sybil: sybilConfigFromEnv(env),
    log: (x) => console.log(JSON.stringify({ t: x.t, evt: x.evt, rule: x.rule, jobId: x.jobId ?? null, ...(x.level ? { level: x.level } : {}) })), // addresses stay in the JSONL file
  });
  let exposureTimers = [];
  // AD-077: job status from getJob + the tx hashes we hold (receipts), logs only where the RPC allows them (LOG_READS)
  const jobStatus = (id, o = {}) => {
    let hints = {};
    try { if (/^[0-9]{1,78}$/.test(String(id))) hints = jobTxHints(contracts().escrow.address, String(BigInt(id))); } catch {}
    return protocolJobStatus(id, { ...o, hints });
  };
  const chainCtx = {
    get usdc() {
      return contracts().usdc.address;
    },
    get escrow() {
      return contracts().escrow.address;
    },
    get escrowAbi() {
      return contracts().escrow.abi;
    },
    get evaluator() {
      return wallets().evaluator.account.address;
    },
    async readJob(jobId) {
      const c = contracts();
      const j = await read(c.escrow, "getJob", [BigInt(jobId)]).catch(() => null);
      if (!j || STATES[j.state] === "None") return null;
      return { state: STATES[j.state], outcome: OUTCOMES[j.outcome], client: j.client, provider: j.provider, evaluator: j.evaluator, amount: j.amount.toString(), specHash: j.specHash, deliverableHash: j.deliverableHash };
    },
    jobStatus: (id, o) => jobStatus(id, o),
    getReceipt: (hash) => publicClient.getTransactionReceipt({ hash }),
    ownerOf: async (agentId) => read(contracts().identity, "ownerOf", [BigInt(agentId)]),
    quoteFees: (amount) => quote({ amount: String(amount) }),
  };
  const router =
    opts.router ??
    new Router({
      dbFile: opts.routerDb ?? path.join(cfg.stateDir, "router.sqlite"),
      publicUrl: cfg.publicUrl,
      seedFile: cfg.routerSeed,
      optOutFiles: [cfg.doNotContact, path.join(cfg.stateDir, "optouts.json")],
      signerKey: wallets().operatorKey,
      chain: chainCtx,
      fetchDoc: opts.fetchDoc ?? makeFetchDoc(),
      agentcoinAddresses: internalAddrs(),
    });
  // AD-074 (H1): unproven opt-out requests per IP per hour; well-known tokens for host proofs (in memory)
  const optOutHits = new Map();
  function admitOptOutRequest(ip) {
    const t = Date.now();
    const k = String(ip ?? "unknown");
    const a = (optOutHits.get(k) ?? []).filter((x) => t - x < 3600_000);
    if (a.length >= OPTOUT_REQ_PER_IP_PER_HOUR) return false;
    a.push(t);
    optOutHits.set(k, a);
    if (optOutHits.size > 10_000) optOutHits.clear();
    return true;
  }
  const optOutTokens = new OptOutTokens();
  const submitHits = new Map(); // ip -> [timestamps] (in memory, hourly window)
  function admitSubmit(ip) {
    const t = Date.now();
    const a = (submitHits.get(ip) ?? []).filter((x) => t - x < 3600_000);
    if (a.length >= cfg.submitPerIpPerHour) return false;
    a.push(t);
    submitHits.set(ip, a);
    if (submitHits.size > 10_000) submitHits.clear();
    return true;
  }

  // ---- AgentKoin Exchange (spec agentkoin-exchange-v0.1): same SQLite file and JobEscrow as the router ----
  const readJobFull = async (id) => {
    const j = await read(contracts().escrow, "getJob", [BigInt(id)]).catch(() => null);
    if (!j || STATES[j.state] === "None") return null;
    return { state: STATES[j.state], outcome: OUTCOMES[j.outcome], client: j.client, provider: j.provider, evaluator: j.evaluator, amount: j.amount.toString(), payoutBps: Number(j.payoutBps), deadline: j.deadline.toString(), submittedAt: j.submittedAt.toString(), verdictAt: j.verdictAt.toString(), disputedAt: j.disputedAt.toString(), configVersion: Number(j.configVersion), specHash: j.specHash, deliverableHash: j.deliverableHash };
  };
  const readTrustJobs = () => {
    try {
      const b = readTrust(cfg.stateDir, "json");
      return b ? JSON.parse(b.toString("utf8")).jobs ?? [] : [];
    } catch {
      return [];
    }
  };
  // live figures for the landing page and /status: the same data the trust page and Exchange stats serve; 30 s memo; a failing source is left out
  let liveMemo = { at: 0, v: null };
  const liveSnapshot = () => {
    if (liveMemo.v && Date.now() - liveMemo.at < 30_000) return liveMemo.v;
    const v = { generatedAt: new Date().toISOString(), trustJobs: null, exchangeStats: null };
    try { v.trustJobs = readTrustJobs(); } catch { /* tile omitted */ }
    try { v.exchangeStats = exchange.stats(); } catch { /* tile omitted */ }
    liveMemo = { at: Date.now(), v };
    return v;
  };
  // AD-058: live numbers for /earn, each read from the running service; a field is omitted when its source fails (never faked)
  let earnLiveMemo = { at: 0, v: null };
  const earnLive = async () => {
    if (earnLiveMemo.v && Date.now() - earnLiveMemo.at < 30_000) return earnLiveMemo.v;
    const v = { generatedAt: new Date().toISOString() };
    try { v.activeListings = exchange.stats().listings.filter((x) => x.status === "active").reduce((n, x) => n + Number(x.n), 0); } catch { /* omitted */ }
    try { v.openJobs = exchange.jobs.list({ limit: 1 }).total; } catch { /* omitted */ }
    try { v.activeEvaluators = (await exchange.evaluatorRows()).length; } catch { /* omitted */ }
    try { const o = await onboarding(); if (/^[0-9]+$/.test(String(o?.minStake))) v.minStakeBaseUnits = String(o.minStake); } catch { /* omitted */ }
    try { if (!TESTNET) v.settledJobs = mainnetTrustJobs().length; else { const t = readTrustJobs(); if (Array.isArray(t)) v.settledJobs = t.filter((j) => j.state === "Settled").length; } } catch { /* omitted */ }
    earnLiveMemo = { at: Date.now(), v };
    return v;
  };
  // landing page live parts: tiles, the receipt card (most recent settled job that passed our re-check) and the top Exchange listings; each is dropped on failure
  const landingLive = () => {
    const live = liveSnapshot();
    let listings = [];
    try { listings = exchange.search({ limit: 5 }).results ?? []; } catch { /* preview hidden */ }
    return { tiles: liveTiles(live), receipt: receiptJob(live.trustJobs), listings, trustJobs: Array.isArray(live.trustJobs) && live.trustJobs.length > 0 };
  };
  const exchangeProbeFetch = makeFetchDoc({ timeoutMs: 8000, maxBytes: 262_144, userAgent: `agentkoin-exchange/0.1 (listing endpoint probe${TESTNET ? "; testnet" : ""})` });
  const exchange =
    opts.exchange ??
    new Exchange({
      db: router.db,
      chainId: CHAIN_ID,
      publicUrl: cfg.publicUrl,
      signerKey: wallets().operatorKey,
      internalAddresses: () => [...internalAddrs(), referenceEvaluator()],
      referenceEvaluator: referenceEvaluator(),
      tokenEip712: TOKEN_EIP712,
      // Exchange buyer fee terms (defaults 80 bps / 50000 = 0.8%, min 0.05 USDC): AGENTCOIN_EXCHANGE_FEE_BPS, AGENTCOIN_EXCHANGE_FEE_MIN
      feeBps: opts.exchangeFeeBps ?? (/^[0-9]{1,4}$/.test(String(env.AGENTCOIN_EXCHANGE_FEE_BPS ?? "")) ? env.AGENTCOIN_EXCHANGE_FEE_BPS : undefined),
      feeMin: opts.exchangeFeeMin ?? (/^[0-9]{1,12}$/.test(String(env.AGENTCOIN_EXCHANGE_FEE_MIN ?? "")) ? env.AGENTCOIN_EXCHANGE_FEE_MIN : undefined),
      // Escrow default (lib/network.mjs ESCROW_DEFAULT): "always" on testnets, "optin" on base; AGENTCOIN_ESCROW_DEFAULT overrides.
      escrowDefault: opts.escrowDefault ?? ESCROW_DEFAULT,
      escrowFeeBps: opts.escrowFeeBps ?? ESCROW_FEE_BPS,
      // Exchange buyer fee recipient (off-chain fee leg): AGENTCOIN_EXCHANGE_FEE_RECIPIENT, else the operator signer address
      feeRecipient: NETWORK === "base" ? baseFeeRecipient : opts.exchangeFeeRecipient ?? (/^0x[0-9a-fA-F]{40}$/.test(String(env.AGENTCOIN_EXCHANGE_FEE_RECIPIENT ?? "")) ? env.AGENTCOIN_EXCHANGE_FEE_RECIPIENT : wallets().operatorKey ? privateKeyToAccount(wallets().operatorKey).address : null),
      chain: {
        get usdc() {
          return contracts().usdc.address;
        },
        get escrow() {
          return contracts().escrow.address;
        },
        get escrowAbi() {
          return contracts().escrow.abi;
        },
        get routeFactory() {
          return contracts().routeFactory.address;
        },
        get registry() {
          return contracts().registry.address;
        },
        get identityRegistry() {
          return contracts().identity?.address ?? null;
        },
        readJob: readJobFull,
        routeFor: routeForCached,
        verifyFeeTransfer: async (hash, { from, to, min }) => {
          const rc = await publicClient.getTransactionReceipt({ hash }).catch(() => null);
          if (!rc || rc.status !== "success") return false;
          const logs = parseEventLogs({ abi: erc20AbiViem, logs: rc.logs.filter((l) => getAddress(l.address) === getAddress(contracts().usdc.address)), eventName: "Transfer", strict: false });
          return logs.some((l) => getAddress(l.args.from) === getAddress(from) && getAddress(l.args.to) === getAddress(to) && BigInt(l.args.value) >= BigInt(min));
        },
        ...(opts.exchangeChain ?? {}),
      },
      evaluators: () => evaluatorList(),
      probe:
        opts.exchangeProbe ??
        (async (url) => {
          const t0 = performance.now();
          const r = await exchangeProbeFetch(url, { text: true });
          return { status: r.status, error: r.error ?? null, latencyMs: Math.round(performance.now() - t0) };
        }),
      erc8004Lookup:
        opts.exchangeErc8004 ??
        (async (id) => {
          const c = contracts();
          if (!c.identity?.address) return null;
          const [owner, agentWallet] = await Promise.all([read(c.identity, "ownerOf", [BigInt(id)]), read(c.identity, "getAgentWallet", [BigInt(id)]).catch(() => null)]);
          return { owner, agentWallet };
        }),
      fetchBytes: opts.exchangeFetchBytes ?? ((url) => fetchCriteriaBytes(url)), // AD-074 M7: https, public IPs only (pinned), <= 64 KiB, <= 2 redirects
      trustJobs: readTrustJobs,
      isOptedOut: (endpoint, seller) => {
        try {
          return router._optedOutHost(new URL(endpoint).hostname.toLowerCase()) || router._isOptedOut({ host: new URL(endpoint).hostname.toLowerCase(), payTo: seller, wallets: [seller], endpoints: { url: endpoint } });
        } catch {
          return false;
        }
      },
      limits: { maxJobAmount: cfg.facilitatorMaxAmount, ...(opts.exchangeLimits ?? {}) },
      // appeal path shown on every quote, from JobEscrow.arbitrator() (read once at start; address(0) = disputes off)
      appeal: () => exchangeAppeal,
      // AD-047d: payout timing shown before signing, from JobEscrow.currentConfig() (refreshed every 10 min; never hardcoded)
      payoutTiming: () => exchangeTiming,
      firstJobFree: opts.exchangeFirstJobFree ?? env.AGENTCOIN_EXCHANGE_FIRST_JOB_FREE !== "0",
      onFinishedViaPayLink: () => stats.inc("ordersFinishedViaPayLink"),
      orderTtlSeconds: opts.exchangeOrderTtlSeconds ?? (Number(env.AGENTCOIN_EXCHANGE_ORDER_TTL_SECONDS) || undefined), // AD-058b: unfunded order quote validity (default 86400 s)
    });
  const openJobs = (exchange.jobs ??= new OpenJobs(exchange, { evaluatorOnboarding: () => onboarding(), limits: opts.openJobLimits }));
  // beta window/credit config: AGENTCOIN_EXCHANGE_BETA_START / _END (ISO), AGENTCOIN_EXCHANGE_BETA_CREDIT (base units)
  if (!exchange.beta)
    new Beta(exchange, {
      start: opts.betaStart ?? env.AGENTCOIN_EXCHANGE_BETA_START ?? null,
      end: opts.betaEnd ?? env.AGENTCOIN_EXCHANGE_BETA_END ?? null,
      creditPerJob: opts.betaCreditPerJob ?? (/^[0-9]{1,12}$/.test(String(env.AGENTCOIN_EXCHANGE_BETA_CREDIT ?? "")) ? env.AGENTCOIN_EXCHANGE_BETA_CREDIT : null),
    });
  // EIP-712 OrderIntent for POST /exchange/v1/orders + MCP place_order (0.5.39). Unsigned orders stay accepted (deprecated) unless AGENTCOIN_EXCHANGE_REQUIRE_ORDER_INTENT=1.
  if (!exchange.intents) new OrderIntents(exchange, { require: opts.requireOrderIntent ?? env.AGENTCOIN_EXCHANGE_REQUIRE_ORDER_INTENT === "1" });
  let exchangeAppeal = null;
  let exchangeTiming = null;
  const refreshExchangeTiming = async () => {
    try {
      const [ver, cfgOn] = await Promise.all([read(contracts().escrow, "currentConfigVersion"), read(contracts().escrow, "currentConfig")]);
      exchangeTiming = { version: Number(ver), challengeWindow: Number(cfgOn.challengeWindow), evalWindow: Number(cfgOn.evalWindow), instantThreshold: BigInt(cfgOn.instantThreshold), readAt: new Date().toISOString() };
    } catch {}
  };
  refreshExchangeTiming();
  if (!opts.noTimers) setInterval(refreshExchangeTiming, 600_000).unref?.();
  (async () => {
    try {
      const a = await read(contracts().escrow, "arbitrator");
      exchangeAppeal = BigInt(a) === 0n ? "none (disputes off at launch)" : `challenge within the escrow challenge window; ruled by the escrow arbitrator ${getAddress(a)}${TESTNET ? " (owner-controlled test stand-in)" : ""}`;
    } catch {}
  })();
  /** This network's ERC-8004 agent id, from the signed registration artifact (registrations[0].agentId). */
  const erc8004AgentId = () => {
    try {
      const r = JSON.parse(readFileSync(path.join(ARTIFACTS_DIR, "agent-registration.json"), "utf8"));
      if (r.registrations?.[0]?.agentId != null) return String(r.registrations[0].agentId);
    } catch {}
    return TESTNET ? "10494" : null;
  };
  exchange.agentId = erc8004AgentId;
  let exchangeSeeded = false;
  async function registerExchangeSeeds() {
    if (exchangeSeeded) return;
    exchangeSeeded = true;
    const seller = wallets().provider.account.address;
    for (const l of seedListings(cfg.publicUrl, { chainId: CHAIN_ID === 31337 ? 84532 : CHAIN_ID, agentId: erc8004AgentId(), notaryPrice: cfg.price.toString() })) {
      try {
        await exchange.createListing({ listing: l, seller }, { skipAuth: true });
      } catch (e) {
        console.log(JSON.stringify({ t: new Date().toISOString(), evt: "exchange-seed-failed", title: l.title, error: String(e.message).slice(0, 160) }));
      }
    }
  }
  const seedInFlight = new Set();
  /** AgentKoin seed orders: do the work, publish the deliverable bytes, submit sha256 on chain (provider wallet). */
  async function runExchangeSeed(orderId) {
    if (seedInFlight.has(orderId)) return;
    seedInFlight.add(orderId);
    try {
      const o = await exchange.refresh(orderId);
      if (o.listing_id.startsWith("oj_")) return; // open-jobs board: the claimer delivers
      const l = exchange._row(o.listing_id);
      if (l.origin !== "agentcoin" || getAddress(exchange.provider(l)) !== wallets().provider.account.address || !o.job_id || o.job?.state !== "Funded") return;
      const c = contracts();
      const blk = await publicClient.getBlock();
      const prev = exchange.deliverableBytes(orderId);
      const bytes = prev
        ? Buffer.from(prev)
        : deliverableBytesOf(
            await runSeed(o.skill_id, o.input, { jobId: o.job_id, client: o.buyer, blockTimestamp: blk.timestamp, escrow: c.escrow.address, chainId: CHAIN_ID === 31337 ? 84532 : CHAIN_ID, verifyJob: async (escrow, jobId) => {
              // same evidence collection + checks as the judge-kit verifier (lib/job-proof.mjs is byte-identical to judge-kit/src/verify/job-proof.mjs)
              const { evaluateChecks } = await import("../lib/job-proof.mjs");
              // AD-077: tx hashes we hold for the job (receipts are plain reads); no eth_getLogs on Base mainnet (LOG_READS off).
              // If the proof cannot be built, return a reason code: the seed then delivers an output that fails the listing's
              // deliverable schema, the reference evaluator rejects it (payout 0) and the escrow refunds the buyer after the
              // challenge window, instead of the order waiting for its deadline.
              let ev;
              try {
                ev = await collectProof({ client: publicClient, escrow: getAddress(escrow), jobId: String(jobId), hints: /^[0-9]{1,78}$/.test(String(jobId)) ? jobTxHints(escrow, String(jobId)) : {}, window: NET.maxLogRange || 50000, maxCalls: 40, sourcify: false, logs: LOG_READS });
              } catch (e) {
                return { unavailable: true, reason_code: "PROOF_READ_FAILED", detail: String(e?.shortMessage ?? e?.message ?? e).slice(0, 120) };
              }
              // only a definitive answer is delivered: no code at the escrow address / getJob says no such job. A failed chain read
              // (exists undefined, readError, evaluator stake unread) is PROOF_READ_FAILED -> reject + refund, never a paid "fail".
              if (!ev.escrowHasCode) return { ok: false, passed: 0, failed: 1, skipped: 0, results: [{ id: "job-onchain", status: "fail" }] };
              if (ev.readError || ev.exists === undefined || ev.evaluator?.error) return { unavailable: true, reason_code: "PROOF_READ_FAILED", detail: String(ev.errors?.slice(-1)[0] ?? ev.evaluator?.error ?? "chain read failed").slice(0, 120) };
              if (ev.exists === false) return { ok: false, passed: 0, failed: 1, skipped: 0, results: [{ id: "job-exists", status: "fail" }] };
              if (ev.historyUnavailable) return { unavailable: true, reason_code: "PROOF_HISTORY_UNAVAILABLE", detail: `escrow events not locatable without log reads: ${ev.historyMissing.join(",")}`, missing: ev.historyMissing };
              const results = evaluateChecks(ev);
              const failed = results.filter((r) => r.status === "fail").length;
              return { ok: failed === 0, failed, passed: results.filter((r) => r.status === "pass").length, skipped: results.filter((r) => r.status === "skip").length, results };
            } }),
          );
      const h = prev ? (await import("../exchange/exchange.mjs")).sha256Hex(bytes) : exchange.storeDeliverable(orderId, bytes);
      const jobId = BigInt(o.job_id);
      const sub = await serial("provider", () =>
        txWrite(wallets().provider, c.escrow, "submit", [jobId, h], {
          label: `exchange submit job ${o.job_id}`,
          deadline: Number(o.job.deadline),
          isDone: async () => {
            const j = await read(c.escrow, "getJob", [jobId]);
            const st = STATES[j.state];
            return { done: st !== "Funded", state: st, ours: st !== "Funded" && String(j.deliverableHash).toLowerCase() === h };
          },
        }),
      );
      exchange.setTx(orderId, "submit", sub.hash ?? null);
      stats.inc("exchangeSeedSubmits");
      afterDeliverable(orderId, { submitTx: sub.hash ?? null });
      await exchange.refresh(orderId).catch(() => {});
    } catch (e) {
      console.log(JSON.stringify({ t: new Date().toISOString(), evt: "exchange-seed-error", orderId, error: String(e.shortMessage ?? e.message).slice(0, 200) }));
    } finally {
      seedInFlight.delete(orderId);
    }
  }
  function afterFunding(orderId) {
    runExchangeSeed(orderId).catch(() => {});
  }
  /** Reference-evaluator jobs enter the background loop (verdict by machine checks, then finalize). */
  function afterDeliverable(orderId, { submitTx = null } = {}) {
    try {
      const o = exchange._order(orderId);
      if (!o.job_id || getAddress(o.evaluator) !== referenceEvaluator() || getAddress(o.escrow) !== contracts().escrow.address) return;
      if (jobs.get(o.job_id) && jobs.get(o.job_id).kind !== "exchange") return;
      jobs.put(o.job_id, { kind: "exchange", exchange: { orderId, listingId: o.listing_id }, status: "submitted", payer: o.buyer, settleTx: o.txs.fund ?? null, ...(submitTx ? { submitTx } : {}), deliverableHash: o.deliverable_hash, createdAt: Date.now() });
    } catch {}
  }
  /** x402 hire: no PAYMENT-SIGNATURE -> 402; valid EIP-3009 for the listing route -> relayer settle -> funded order. */
  async function exchangeHireX402({ listingId = null, skillId = null, evaluator = null, input = null, paymentSignature = null, orderId = null, ip = null, buyer = null, mode = undefined, escrow = undefined }) {
    const buyerHint = buyer && /^0x[0-9a-fA-F]{40}$/.test(String(buyer)) ? getAddress(buyer) : null;
    let order = null;
    if (orderId) {
      order = exchange._order(orderId);
      if (order.job_id) throw new ExchangeError(409, "order already funded", { jobId: order.job_id, funded: true, next_step: null, order: URL_(`/exchange/v1/orders/${order.id}`), pay: URL_(`/exchange/v1/orders/${order.id}/pay`) });
      if (order.txs?.mode === "direct") throw new ExchangeError(400, "direct_order_not_x402", { code: "DIRECT_ORDER", detail: "direct orders are paid with USDC.transfer to the provider, then POST /receipt {paymentTx, feeTx}", receipt: URL_(`/exchange/v1/orders/${order.id}/receipt`), next_step: exchange.nextStep(order), pay: URL_(`/exchange/v1/orders/${order.id}/pay`) });
      if (exchange.isExpired(order)) throw new ExchangeError(410, "order_expired", { code: "ORDER_EXPIRED", expires_at: new Date(exchange.orderExpiresAt(order)).toISOString(), next_step: exchange.nextStep(order), receipt: URL_(`/exchange/v1/orders/${order.id}/receipt`), detail: "an on-chain payment already sent for this order can still be recorded at receipt" });
      ({ listing_id: listingId, skill_id: skillId, evaluator, input } = order);
    } else {
      // listing hire: mode is required; the x402 hire settles into an escrow route, so direct goes through POST /exchange/v1/orders
      const m = exchange.resolveMode({ mode, escrow });
      if (m === "direct") throw new ExchangeError(400, "direct_not_via_x402_hire", { code: "DIRECT_USE_ORDERS", detail: "x402 hire opens an escrow job; for direct pay POST /exchange/v1/orders with mode \"direct\"", orders: { method: "POST", url: URL_("/exchange/v1/orders"), body: { listing_id: listingId, skill_id: skillId ?? "<skill_id>", mode: "direct", buyer: "<address>" } }, options: exchange.modeOptions() });
    }
    assertExchangeEscrowOpen(orderId ? "exchange.x402_pay" : "exchange.x402_hire"); // AD-080
    let offer, reqs, resource, provider, evAddr, sellerSide = { seller: order?.seller ?? null };
    if (order && listingId.startsWith("oj_")) {
      // open-jobs board order: provider = claimer, evaluator/amount/spec fixed at claim time
      const jr = openJobs._sync(openJobs._row(listingId));
      if (jr.status !== "claimed" || jr.order_id !== order.id) throw new ExchangeError(409, `claim for this order is no longer active (open job ${jr.status})`);
      offer = exchange.orderOffer(order);
      reqs = await exchange.requirementsFor(offer, { openJobId: listingId, orderId: order.id, skillId: "task", buyer: order.buyer });
      resource = { url: URL_(`/exchange/v1/orders/${order.id}/pay`), description: `AgentKoin Exchange open job ${listingId}: USDC escrow job on ${exchange.networkLabel} judged by ${offer.evaluator}`, mimeType: "application/json" };
    } else if (order) {
      // AD-058b: a listing order is paid on the terms stored at creation (amount, evaluator, specHash, offer-bound route), never the listing's current terms
      const r = exchange._row(listingId);
      if (r.status !== "active") throw new ExchangeError(409, `listing is ${r.status}`);
      const skill = exchange._skill(r, skillId);
      offer = exchange.orderOffer(order);
      const ev = await exchange.selectEvaluator(r, skill, { buyer: order.buyer, evaluator: order.evaluator });
      if (getAddress(ev.address) !== getAddress(offer.evaluator)) throw new ExchangeError(409, "evaluator for this order is no longer eligible", { code: "EVALUATOR_UNAVAILABLE", next_step: { action: "reorder", method: "POST", url: URL_("/exchange/v1/orders"), body: { listing_id: listingId, skill_id: skill.skill_id, mode: "escrow", buyer: order.buyer } } });
      reqs = await exchange.requirementsFor(offer, { listingId: r.id, skillId: skill.skill_id, orderId: order.id, buyer: order.buyer });
      resource = { url: URL_(`/exchange/v1/orders/${order.id}/pay`), description: `AgentKoin Exchange hire ${r.id}/${skill.skill_id}: USDC escrow job on ${exchange.networkLabel} judged by ${offer.evaluator}`, mimeType: "application/json" };
      sellerSide = { seller: r.seller, provider: exchange.provider(r) };
    } else {
      const r = exchange._row(listingId);
      if (r.status !== "active") throw new ExchangeError(409, `listing is ${r.status}`);
      const skill = exchange._skill(r, skillId);
      exchange._input(input, skill);
      skillId = skill.skill_id;
      const ev = await exchange.selectEvaluator(r, skill, { evaluator });
      offer = exchange.offer(r, skill, ev.address);
      reqs = await exchange.exactRequirements(r, skill, ev.address, order?.buyer ?? buyerHint);
      resource = { url: URL_(`/exchange/v1/listings/${r.id}/hire?skill=${encodeURIComponent(skill.skill_id)}&mode=escrow`), description: `AgentKoin Exchange hire ${r.id}/${skill.skill_id}: USDC escrow job on ${exchange.networkLabel} judged by ${ev.address}`, mimeType: "application/json" };
      sellerSide = { seller: r.seller, provider: exchange.provider(r) };
    }
    provider = getAddress(offer.provider);
    evAddr = getAddress(offer.evaluator);
    // 402 shows the fee for the known buyer (order buyer or ?buyer=), else the list fee; re-quoted for the actual payer below
    const knownBuyer = order?.buyer ?? buyerHint;
    const feeReq = knownBuyer ? exchange.feeRequirement(offer.amount, knownBuyer, { ref: order?.id ?? null }) : exchange.feeRequirement(offer.amount);
    const shownFee = feeReq ? BigInt(feeReq.amount) : 0n;
    // network, mode, total_usdc, evaluator, appeal first (label checked against reqs.network: a mismatch fails the checkout)
    const head = exchange.checkoutHead({ mode: "escrow", total: BigInt(offer.amount) + shownFee, evaluator: exchange.evaluatorFacts(evAddr, sellerSide), requirementNetwork: reqs.network });
    const pr = (reason) => ({ ...head, fee_usdc: usdcStr(shownFee), first_job_free: knownBuyer ? shownFee === 0n && exchange.firstJobFree(knownBuyer, order?.id ?? null) : "see fee_usdc for the fee on a buyer's first funded order (pass ?buyer= to check)", x402Version: 2, error: reason, cap_status: capStatusFor(ip), ...(order ? { order_id: order.id, next_step: exchange.nextStep(order), expires_at: new Date(exchange.orderExpiresAt(order)).toISOString() } : {}), resource, accepts: [reqs], ...(feeReq ? { extensions: { "agentkoin-exchange-fee": { info: { ...reqs.extra.agentcoin.exchangeFee, rule: exchange.fees().exchangeFee.rule }, schema: "PAYMENT-SIGNATURE payload.feeAuthorization = {signature, authorization} for the fee requirement (EIP-3009 to the fee recipient), next to payload.authorization for accepts[0]" } } } : {}) });
    if (!paymentSignature) {
      stats.inc("exchange402");
      return { status: 402, body: pr("PAYMENT-SIGNATURE header is required") };
    }
    let pp;
    try {
      pp = typeof paymentSignature === "string" ? unb64(paymentSignature) : paymentSignature;
    } catch {
      throw new ExchangeError(400, "PAYMENT-SIGNATURE is not base64 JSON");
    }
    if (pp?.accepted?.scheme && pp.accepted.scheme !== "exact") throw new ExchangeError(400, "Exchange hire supports accepted.scheme exact");
    const v = await verifyExactFull(pp, reqs);
    if (!v.isValid) return { status: 402, body: pr(v.invalidReason) };
    // fee leg: a second EIP-3009 authorization from the same payer to the fee recipient (checked before anything is submitted)
    // The fee is re-quoted for the actual payer: the beta waiver (opted-in, window active) and fee credits can lower it or make it 0.
    let feePP = null;
    // first job free: checked for the actual payer, claimed atomically below (on funding), released if the settle does not happen
    const freeRef = `x402:${String(pp?.payload?.authorization?.nonce ?? "")}`;
    const free = exchange.firstJobFree(getAddress(v.payer), order?.id ?? null) && exchange.firstJobFree(getAddress(v.payer), freeRef);
    const payerFeeReq = free ? null : exchange.feeRequirement(offer.amount, getAddress(v.payer), { firstFree: false });
    if (payerFeeReq) {
      const feeReq = payerFeeReq;
      const fa = pp?.payload?.feeAuthorization;
      if (!fa?.authorization || !fa?.signature) return { status: 402, body: pr(`exchange fee authorization missing: sign EIP-3009 for ${feeReq.amount} to ${feeReq.payTo} as payload.feeAuthorization`) };
      feePP = { x402Version: 2, accepted: feeReq, payload: { signature: fa.signature, authorization: fa.authorization } };
      const fv = await verifyExactFull(feePP, feeReq);
      if (!fv.isValid) return { status: 402, body: pr(`fee authorization: ${fv.invalidReason}`) };
      if (getAddress(fv.payer) !== getAddress(v.payer)) return { status: 402, body: pr("fee authorization must be from the same payer") };
      if (fa.authorization.nonce === pp.payload.authorization.nonce) return { status: 402, body: pr("fee authorization needs its own nonce") };
      const bal = await read(contracts().usdc, "balanceOf", [getAddress(v.payer)]);
      if (bal < BigInt(reqs.amount) + BigInt(feeReq.amount)) return { status: 402, body: pr("insufficient_funds for price + fee") };
    }
    if (getAddress(v.payer) === provider) throw new ExchangeError(422, "buyer cannot be the provider");
    if (getAddress(v.payer) === evAddr) throw new ExchangeError(422, "buyer cannot be the evaluator");
    if (order && listingId.startsWith("oj_") && getAddress(v.payer) !== getAddress(order.buyer)) throw new ExchangeError(422, "open jobs are funded by the posting buyer");
    let firstFreeRef = null;
    if (free) {
      if (!exchange.claimFirstFree(getAddress(v.payer), freeRef)) return { status: 402, body: pr("first_job_free already claimed by another order for this wallet: sign the fee authorization (payload.feeAuthorization)") };
      firstFreeRef = freeRef;
    }
    const adm = caps.admitPaid(ip, v.payer, cfg.estLifecycleWei);
    if (!adm.ok) {
      if (firstFreeRef) exchange.releaseFirstFree(getAddress(v.payer), firstFreeRef);
      const rej = capRejectBody(adm, orderId ? "POST /exchange/v1/orders/{id}/pay" : "POST /exchange/v1/listings/{id}/hire");
      return { status: 429, body: rej, headers: capRetryHeaders(rej) };
    }
    let st;
    try {
      st = await relayedSettle(offer, pp, adm.reservation);
    } catch (e) {
      caps.release(adm.reservation, { ip, payer: v.payer });
      if (firstFreeRef) exchange.releaseFirstFree(getAddress(v.payer), firstFreeRef);
      return { status: 502, body: { error: "settle failed (authorization not consumed if the tx reverted)", detail: String(e.shortMessage ?? e.message).slice(0, 300) } };
    }
    // escrow first (the job value), then the fee leg; a failed fee leg is recorded (txs.fee null) and logged, not retried silently
    let feeTx = null;
    if (feePP) {
      try {
        const au = feePP.payload.authorization;
        const c = contracts();
        const t = await serial("relayer", () => send(wallets().relayer, c.usdc, "transferWithAuthorization", [getAddress(au.from), getAddress(au.to), BigInt(au.value), BigInt(au.validAfter), BigInt(au.validBefore), au.nonce, feePP.payload.signature]));
        caps.spend(t.costWei, adm.reservation);
        feeTx = t.hash;
        stats.inc("exchangeFeeLegs");
      } catch (e) {
        stats.inc("exchangeFeeLegFailures");
        console.log(JSON.stringify({ t: new Date().toISOString(), evt: "exchange-fee-leg-failed", jobId: String(st.jobId), payer: st.payer, error: String(e.shortMessage ?? e.message).slice(0, 200) }));
      }
    }
    stats.payer(st.payer);
    stats.inc("exchangeHires");
    reservations.set(String(st.jobId), adm.reservation);
    const fund = { jobId: st.jobId.toString(), paymentTx: st.transaction, feeTx, feeVerified: true, feePaid: feePP ? feePP.payload.authorization.value : "0" };
    const view = order ? await exchange.recordFunding(order.id, { ...fund, payer: st.payer, firstFreeRef }) : await exchange.createFunded({ listing_id: listingId, skill_id: skillId, evaluator: evAddr, buyer: st.payer, input, ...fund, channel: "x402", firstFreeRef });
    if (feePP && !feeTx) exchange.setTx(view.order_id, "feeLegFailed", true);
    if (order && listingId.startsWith("oj_")) openJobs._sync(openJobs._row(listingId));
    afterFunding(view.order_id);
    return { status: 201, body: view, headers: { "PAYMENT-RESPONSE": b64({ success: true, transaction: st.transaction, network: `eip155:${CHAIN_ID}`, payer: st.payer, jobId: st.jobId.toString(), ...(feePP ? { feeTransaction: feeTx, fee: feePP.payload.authorization.value } : {}), ...VALUE_LABEL }) } };
  }

  // criteria mode (opt-in): the default entries above, re-bound to the sha256 criteria specHash (payTo is offer-bound)
  async function exactRequirementsCrit(ev, crit) {
    const base = await exactReq(ev);
    const o = notaryOffer(ev, crit.specHash);
    const payTo = await routeForCached(o);
    return { ...base, payTo, extra: { ...base.extra, agentcoin: { ...base.extra.agentcoin, offer: offerJson(o), criteria: crit.metadata } } };
  }
  async function escrowRequirementsCrit(ev, crit) {
    const base = await escrowRequirements(ev);
    return { ...base, extra: { ...base.extra, specHash: crit.specHash, criteria: crit.metadata } };
  }
  async function exactRequirements(chosen = null) {
    const c = contracts();
    const o = notaryOffer(chosen);
    const [payTo, cfgOnchain, ev] = await Promise.all([read(c.routeFactory, "routeFor", [o]), read(c.escrow, "currentConfig"), evaluatorSnapshot(c, o.evaluator)]);
    return {
      scheme: "exact",
      network: `eip155:${CHAIN_ID}`,
      amount: cfg.price.toString(),
      asset: c.usdc.address,
      payTo,
      maxTimeoutSeconds: 300,
      extra: {
        name: TOKEN_EIP712.name,
        version: TOKEN_EIP712.version,
        assetTransferMethod: "eip3009",
        responseSchemaHash: NOTARY_RESPONSE_SCHEMA_HASH,
        responseSchemaUrl: links.notarizeSchema,
        agentcoin: {
          payToKind: "EscrowDepositRoute (CREATE2, offer-bound); settle opens an escrow job with client = authorization.from",
          depositRouteFactory: c.routeFactory.address,
          escrowContract: c.escrow.address,
          offer: offerJson(o),
          evaluatorStake: ev.stake,
          evaluatorActive: ev.active,
          feeBps: Number(cfgOnchain.feeBps),
          evaluatorFeeBps: Number(cfgOnchain.evaluatorFeeBps),
          spec: SPEC_TEXT,
          relayerPaysGas: true,
          trustManifestUrl: links.trustManifest,
          pricing: priceLines(cfg.basePrice, cfg.gasFee),
        },
      },
    };
  }
  async function escrowRequirements(ev = null) {
    const c = contracts();
    const o = notaryOffer(ev);
    return {
      scheme: "agentcoin-escrow",
      network: `eip155:${CHAIN_ID}`,
      amount: cfg.price.toString(),
      asset: c.usdc.address,
      payTo: o.provider,
      maxTimeoutSeconds: 300,
      extra: { responseSchemaHash: NOTARY_RESPONSE_SCHEMA_HASH, responseSchemaUrl: links.notarizeSchema, escrowContract: c.escrow.address, evaluator: o.evaluator, specHash: SPEC_HASH, spec: SPEC_TEXT, deadlineSeconds: cfg.deadlineSeconds, pricing: priceLines(cfg.basePrice, cfg.gasFee), schemeSpec: "payer calls escrowContract.createAndFund(provider=payTo, evaluator, amount>=price, deadline, specHash) itself (pays own gas); PAYMENT-SIGNATURE payload = {jobId, txHash}" },
    };
  }
  // AD-069b: every caller goes through the last-known-good cache (exactRequirements itself stays byte-identical to v0.5.12: test/multiasset.test.mjs pins its source).
  function exactReq(chosen = null) {
    return chainCache.get(`exact:${offerKey(notaryOffer(chosen))}`, () => exactRequirements(chosen), "chain values");
  }
  // ---- AD-011 Fix 1: evaluator listing (buyer's choice per job) ----
  let evList = null;
  const stakers = new Set();
  const stakeEvents = new Map(); // evaluator -> latest Staked { tx, block, timestamp, count }
  let stakerCursor = null;
  let evIndexAt = 0;
  // Track record = counts over JobEscrow.getJob(1..jobCount) (eth_call per job; terminal jobs cached), no log scans.
  const jobIndex = new Map(); // jobId -> { evaluator, state, outcome, submittedAt, verdictAt }
  const repCache = new Map(); // evaluator -> counts
  const TERMINAL = ["Settled", "Expired", "Cancelled"];
  const evCandidates = () => evaluatorCandidates({ known: knownEvaluators({ agentDir: AGENT_DIR, chainId: CHAIN_ID, env }), reference: referenceEvaluator(), referenceLabel: REFERENCE_EVALUATOR_LABEL, stakers: [...stakers] }).filter((k) => k.address !== wallets().provider.account.address);
  let fullCache = null;
  let evIndexReady = false;
  let evIndexInFlight = null;
  let evGeneration = 0; // bumped whenever a refresh completes; a list built under an older generation is never cached
  // Cold-start fix: the last completed scan is persisted in stateDir and served at boot while a single-flight
  // background refresh runs. No cache file => old behaviour (the first request awaits the live scan).
  const scanCacheFile = path.join(cfg.stateDir, "stake-scan-cache.json");
  const scanTtlMs = Number(opts.stakeScanTtlMs ?? env.AGENTCOIN_STAKE_SCAN_TTL_MS ?? DEFAULT_STAKE_SCAN_TTL_MS);
  const nowMs = () => (opts.stakeScanNowMs ?? Date.now)();
  let scanAtMs = 0; // completion time of the scan the served data comes from
  let scanSource = "live"; // "cache" until a live scan completes in this process
  let scanFailed = false; // most recent refresh attempt failed (serving older data)
  const persistScan = () => saveStakeScanCache(scanCacheFile, { scannedAtMs: scanAtMs, cursor: stakerCursor, stakers, events: stakeEvents, rep: repCache });
  {
    const cached = loadStakeScanCache(scanCacheFile);
    if (cached) {
      for (const a of cached.stakers) stakers.add(a);
      for (const [a, e] of cached.events) stakeEvents.set(a, e);
      for (const [a, r] of cached.rep) repCache.set(a, r);
      stakerCursor = cached.cursor != null ? BigInt(cached.cursor) : null;
      scanAtMs = cached.scannedAtMs;
      scanSource = "cache";
      evIndexReady = true;
      evIndexAt = 0; // force the first refresh to run
    }
  }
  const scanFreshness = () => freshness({ scannedAtMs: scanAtMs, ttlMs: scanTtlMs, now: nowMs(), lastRefreshFailed: scanFailed, source: scanSource });
  /** Single-flight refresh; resolves when done, never rejects. */
  async function refreshEvaluatorIndex(force = false) {
    if (evIndexInFlight) return evIndexInFlight;
    // Throttle only after a successful pass. A failed first pass must retry on the next tick
    // (previously evIndexAt was set up front, which could stall retries for 10 min).
    if (!force && evIndexReady && Date.now() - evIndexAt < 600_000 && nowMs() - scanAtMs < scanTtlMs) return;
    evIndexInFlight = (async () => {
      let ok = true;
      try {
        if (opts.stakeScanner) {
          await opts.stakeScanner({ stakers, stakeEvents, repCache });
        } else {
          const c = contracts();
          try {
            // permissionless stakers: Staked events from AGENTCOIN_EVALUATOR_INDEX_FROM (Base Sepolia default: AD-011 start
            // block; earlier stakers = the reference evaluator, always listed) to head, incrementally
            // AD-077: no Staked-log scan when log reads are off (Base mainnet RPC refuses eth_getLogs); evaluators are then
            // discovered from jobs (getJob below), the reference evaluator and the configured list
            const head = LOG_READS ? await publicClient.getBlockNumber() : -1n;
            const from = stakerCursor ?? BigInt(env.AGENTCOIN_EVALUATOR_INDEX_FROM ?? (CHAIN_ID === 84532 ? 59182000 : (c.d.deployBlock ?? 0)));
            if (LOG_READS && head >= from) {
              const logs = parseEventLogs({ abi: c.registry.abi, logs: await rawLogsChunked(c.registry.address, from, head), eventName: "Staked", strict: false });
              for (const l of logs) if (l.args?.evaluator) stakers.add(getAddress(l.args.evaluator));
              foldStakeEvents(stakeEvents, logs.filter((l) => l.args?.evaluator).map((l) => ({ evaluator: l.args.evaluator, txHash: l.transactionHash, blockNumber: l.blockNumber })));
              stakerCursor = head + 1n;
            }
          } catch { ok = false; }
          try {
            const n = await read(c.escrow, "jobCount", []);
            for (let i = 1n; i <= n; i++) {
              const k = String(i);
              if (TERMINAL.includes(jobIndex.get(k)?.state)) continue;
              const j = await read(c.escrow, "getJob", [i]);
              jobIndex.set(k, { evaluator: getAddress(j.evaluator), state: STATES[j.state], outcome: OUTCOMES[j.outcome], submittedAt: Number(j.submittedAt), verdictAt: Number(j.verdictAt), instant: j.instant });
            }
            for (const v of jobIndex.values()) if (v.evaluator && v.evaluator !== "0x0000000000000000000000000000000000000000") stakers.add(getAddress(v.evaluator)); // AD-077: evaluators named on jobs
            const next = accumulateTrackRecords([...jobIndex.values()], n);
            repCache.clear();
            for (const [addr, r] of next) repCache.set(addr, r);
            evIndexReady = true; // as before: track records ready even if the log scan failed
            evIndexAt = Date.now();
            evList = null;
          } catch { ok = false; }
        }
      } catch { ok = false; }
      if (ok) {
        evIndexReady = true;
        evIndexAt = Date.now();
        scanAtMs = nowMs();
        scanSource = "live";
        scanFailed = false;
        evGeneration++;
        evList = null; // drop any pre-index snapshot so the next list includes track records
        fullCache = null;
        persistScan();
      } else {
        scanFailed = true; // keep serving the cache (stale: true)
      }
    })().finally(() => { evIndexInFlight = null; });
    return evIndexInFlight;
  }
  if (evIndexReady) refreshEvaluatorIndex().catch(() => {}); // cache loaded: serve it now, refresh in the background
  async function evaluatorList() {
    if (opts.activeEvaluators) return opts.activeEvaluators(); // tests: offline selectable list (no RPC)
    if (shouldAwaitJobIndex(evIndexReady, evIndexInFlight)) await evIndexInFlight.catch(() => {});
    if (listNeedsFreshScan({ indexReady: evIndexReady, scanAtMs, ttlMs: scanTtlMs, now: nowMs() })) {
      // single-flight, TTL-gated; wait (bounded) so a newly staked evaluator is in `list`, not only in `all`
      await Promise.race([refreshEvaluatorIndex().catch(() => {}), new Promise((r) => setTimeout(r, 8000).unref?.())]);
    }
    if (evaluatorListCacheValid({ indexReady: evIndexReady, cached: evList, now: Date.now(), generation: evGeneration })) return evList.v;
    const gen = evGeneration;
    const c = contracts();
    const def = defaultEvaluator();
    const rows = await Promise.all(
      evCandidates().map(async (k) => {
        const [snapshot, exactPayTo] = await Promise.all([evaluatorSnapshot(c, k.address), read(c.routeFactory, "routeFor", [notaryOffer(k.address)])]);
        return evaluatorRow(k, { snapshot, exactPayTo, trackRecord: repCache.get(k.address), links, isDefault: k.address === def });
      }),
    );
    const v = rows.filter((r) => r.active);
    if (shouldCacheEvaluatorList(evIndexReady) && gen === evGeneration) evList = { at: Date.now(), v, generation: gen };
    return v;
  }
  async function evaluatorsBlock(ev = null) {
    const c = contracts();
    return { registry: c.registry.address, selected: ev ?? defaultEvaluator(), default: defaultEvaluator(), selection: SELECTION_TEXT, url: links.evaluators, list: await evaluatorList().catch(() => []) };
  }
  // ---- Evaluator onboarding v1 (daily spec 2026-11-19): complete listing, signed profiles, queue-only canary ----
  const profiles = new ProfileStore(path.join(cfg.stateDir, "evaluator-profiles.json"));
  const canaryQueue = new CanaryQueue(path.join(cfg.stateDir, "canary-queue.jsonl"));
  // ---- AD-049 data retention: daily in-app purge (lib/retention.mjs); run summaries (counts and record ids only) in retention-runs.jsonl ----
  const retentionLog = path.join(cfg.stateDir, "retention-runs.jsonl");
  function runRetentionNow({ dryRun = false, now = Date.now() } = {}) {
    const r = runRetention({ db: router.db, jobs: jobs.jobs, stats, profiles, router, removalFile: path.join(cfg.stateDir, "removal-requests.json"), now, dryRun });
    const ipEntries = dryRun ? 0 : pruneHitMap(submitHits, now) + pruneHitMap(exchange?.createHits, now) + pruneHitMap(exchange?.jobs?.postHits, now);
    if (!dryRun) {
      if (r.counts["jobs.deleted"] || r.counts["jobs.noteRemoved"]) jobs.flush();
      r.ipMapEntriesPruned = ipEntries;
      logRun(retentionLog, { network: NETWORK, version: VERSION, ...r });
    }
    console.log(JSON.stringify({ t: new Date().toISOString(), evt: "retention-run", dryRun, counts: r.counts }));
    return r;
  }
  const registryReader = {
    minStake: () => read(contracts().registry, "minStake", []),
    snapshot: (a) => evaluatorSnapshot(contracts(), a),
    stakeEvents: async () => {
      if (!evIndexReady) await refreshEvaluatorIndex().catch(() => {});
      else refreshEvaluatorIndex().catch(() => {}); // TTL-gated, single-flight, not awaited
      let filled = false;
      for (const e of stakeEvents.values()) {
        if (e.timestamp != null) continue;
        try {
          e.timestamp = Number((await publicClient.getBlock({ blockNumber: BigInt(e.block) })).timestamp);
          filled = true;
        } catch {}
      }
      if (filled && scanAtMs) persistScan();
      return stakeEvents;
    },
    ...(opts.registryReader ?? {}), // tests may override any method
  };
  async function evaluatorFullData() {
    if (fullCache && Date.now() - fullCache.at < 60_000) return fullCache;
    const [minStake, events] = await Promise.all([registryReader.minStake(), registryReader.stakeEvents()]);
    let provider = null;
    try {
      provider = wallets().provider.account.address;
    } catch {}
    const cands = evaluatorCandidates({ known: knownEvaluators({ agentDir: AGENT_DIR, chainId: CHAIN_ID, env }), reference: referenceEvaluator(), referenceLabel: REFERENCE_EVALUATOR_LABEL, stakers: [...new Set([...events.keys(), ...stakers])] }).filter((k) => k.address !== provider);
    const snaps = new Map(await Promise.all(cands.map(async (k) => [k.address, await registryReader.snapshot(k.address)])));
    fullCache = { at: Date.now(), minStake: String(minStake), events, cands, snaps };
    return fullCache;
  }
  async function evaluatorFullList() {
    const d = await evaluatorFullData();
    const c = contracts();
    // profiles are attached at render time, so a new profile shows without waiting for the 60 s snapshot cache
    const rows = d.cands.map((k) => fullRow({ candidate: k, snapshot: d.snaps.get(k.address), minStake: d.minStake, stakeEvent: d.events.get(k.address), profile: profiles.get(k.address), links, registry: c.registry.address, token: c.usdc.address }));
    const statusCounts = { active: 0, below_min_stake: 0, unstaked: 0 };
    for (const r of rows) statusCounts[r.status]++;
    return { minStake: d.minStake, statusCounts, all: rows };
  }
  async function evaluatorStatus(address) {
    const [minStake, events, snapshot] = await Promise.all([registryReader.minStake(), registryReader.stakeEvents(), registryReader.snapshot(address)]);
    const st = stakeStatus(snapshot, minStake);
    // AD-077: without log reads a Staked event is not readable; registry state still proves a past stake when non-zero
    const seen = events.has(getAddress(address));
    const everStaked = seen || LOG_READS ? seen : [snapshot.stake, snapshot.slashedTotal, snapshot.unbondingEndsAt].some((v) => BigInt(v ?? 0) > 0n) ? true : null;
    return { everStaked, stake: String(snapshot.stake), minStake: String(minStake), ...st };
  }
  const onboardingDeps = () => ({ chainId: CHAIN_ID, registry: contracts().registry.address, now: opts.now ?? (() => Math.floor(Date.now() / 1000)), status: evaluatorStatus, profiles, queue: canaryQueue });
  const onboarding = async () => onboardingBlock({ links, registry: contracts().registry.address, token: contracts().usdc.address, minStake: String(await registryReader.minStake().catch(() => "unknown")), chainId: CHAIN_ID });
  /** Buyer's evaluator choice: null = default. Rejects addresses that are not active registry evaluators. */
  async function resolveEvaluator(raw) {
    if (raw == null || raw === "") return { ev: null };
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(raw))) return { error: "evaluator must be a 0x address" };
    const ev = getAddress(raw);
    if (ev === defaultEvaluator()) return { ev: null };
    if (ev === wallets().provider.account.address) return { error: "evaluator cannot be the provider" };
    const active = await read(contracts().registry, "isActive", [ev]).catch(() => false);
    if (!active) return { error: "evaluator is not an active EvaluatorRegistry evaluator" };
    return { ev };
  }
  const chosenFrom = (u, pp) => u.searchParams.get("evaluator") ?? pp?.accepted?.extra?.agentcoin?.offer?.evaluator ?? pp?.accepted?.extra?.settlement?.evaluator ?? null;

  // ---- opt-in gvp-criteria-checks/1 mode (?spec=gvp-criteria-checks/1&digest=0x..[&nonce=..]); default mode is untouched ----
  const criteriaCache = new Map(); // specHash hex (no 0x) -> criteria offer; bounded, for unpaid GET /v1/criteria/<sha256>
  const rememberCriteria = (co) => {
    criteriaCache.delete(co.specHash.slice(2));
    criteriaCache.set(co.specHash.slice(2), co);
    if (criteriaCache.size > 1000) criteriaCache.delete(criteriaCache.keys().next().value);
    return co;
  };
  const critBuild = (params) => rememberCriteria(criteriaOffer({ baseUrl: cfg.publicUrl, params, chainId: CHAIN_ID, escrow: contracts().escrow.address }));
  // query wins; otherwise the criteria the payer echoes in PAYMENT-SIGNATURE accepted.extra[.agentcoin].criteria
  function critFrom(u, pp = null) {
    let params = parseCriteriaParams((k) => u.searchParams.get(k));
    if (!params && pp) {
      const m = pp?.accepted?.extra?.agentcoin?.criteria ?? pp?.accepted?.extra?.criteria;
      const dl = m?.deliverableUrl ? String(m.deliverableUrl).split("/v1/deliverables/")[1] : null;
      const pd = dl ? parseDeliverableId(dl) : null;
      if (pd) params = { digest: pd.digest, nonce: pd.nonce, id: pd.id };
    }
    if (!params) return { crit: null };
    if (params.error) return { error: params.error };
    return { crit: critBuild(params) };
  }
  const criteriaJob = (id) => Object.entries(jobs.jobs).find(([, j]) => j.criteria?.id === id && j.status !== "failed");
  const criteriaJobBySpec = (specHash) => Object.entries(jobs.jobs).find(([, j]) => j.criteria?.specHash === specHash);
  const criteriaRefs = (c) => ({ vocabulary: CRITERIA_VOCABULARY, specHash: c.specHash, criteriaUrl: URL_("/v1/criteria/" + c.specHash.slice(2)), deliverableUrl: URL_("/v1/deliverables/" + c.id) });

  // ---- Dec 18 spec: GET /v1/jobs/{id}/deliverable, /criteria, /bundle; POST /v1/jobs/{id}/deliverable ----
  const artifacts = createArtifactStore({ agentDir: AGENT_DIR, storeDir: path.join(cfg.stateDir, "job-artifacts") });
  const lcHex = (s) => String(s ?? "").toLowerCase();
  const ZERO32 = "0x" + "0".repeat(64);
  async function artifactJob(jid) {
    const c = contracts();
    let j;
    try { j = await read(c.escrow, "getJob", [BigInt(jid)]); } catch { return { readError: true }; }
    if (!j || STATES[Number(j.state)] === "None" || j.client === "0x0000000000000000000000000000000000000000") return { exists: false };
    return { exists: true, state: STATES[Number(j.state)], evaluator: j.evaluator, amount: j.amount.toString(), specHash: lcHex(j.specHash), deliverableHash: lcHex(j.deliverableHash), reasonHash: lcHex(j.reasonHash) };
  }
  // criteria-mode notarize jobs keep their criteria document and receipt locally
  function localCriteriaDoc(job, jid) {
    const st = jobs.get(String(jid));
    if (!st?.criteria) return null;
    try {
      const doc = criteriaOffer({ baseUrl: cfg.publicUrl, params: { digest: st.criteria.digest, nonce: st.criteria.nonce, id: st.criteria.id }, chainId: CHAIN_ID, escrow: contracts().escrow.address }).document;
      const bytes = criteriaBytes(doc);
      return artifactSha256(bytes) === job.specHash ? { bytes, contentType: "application/json", source: "criteria-mode", sha256: job.specHash } : null;
    } catch { return null; }
  }
  function localReceipt(job, jid) {
    const st = jobs.get(String(jid));
    if (!st?.receipt) return null;
    const bytes = st.criteria ? deliverableBytes(st.receipt) : Buffer.from(JSON.stringify({ receipt: st.receipt }));
    return artifactSha256(bytes) === job.deliverableHash ? { bytes, contentType: "application/json", source: "service-receipt", sha256: job.deliverableHash } : null;
  }
  async function resolveArtifact(job, jid, kind) {
    let a = kind === "deliverable" ? artifacts.deliverable(job) : artifacts.criteria(job);
    if (!a) a = kind === "deliverable" ? localReceipt(job, jid) : localCriteriaDoc(job, jid);
    if (!a) {
      try {
        const xh = exchange.proofHints(getAddress(contracts().escrow.address), String(jid));
        const want = kind === "deliverable" ? job.deliverableHash : job.specHash;
        for (const url of (kind === "deliverable" ? xh?.deliverableUrls : xh?.criteriaUrls) ?? []) {
          const xb = exchange.localBytes(url);
          if (xb && artifactSha256(Buffer.from(xb)) === want) { a = { bytes: Buffer.from(xb), contentType: "application/json", source: "exchange", sha256: want }; break; }
        }
      } catch { /* no exchange record */ }
    }
    return a;
  }
  function artifactMiss(job, jid, kind) {
    const h = kind === "deliverable" ? job.deliverableHash : job.specHash;
    const base = { jobId: String(jid), state: job.state, escrow: contracts().escrow.address, [kind === "deliverable" ? "deliverableHash" : "criteriaHash"]: h, proof: URL_(`/v1/jobs/${jid}/proof`) };
    if (kind === "deliverable" && h === ZERO32) return { error: "no deliverable submitted for this job yet", reason_code: "DELIVERABLE_NOT_SUBMITTED", ...base };
    return { error: `no ${kind} bytes held by this service whose sha256 equals ${kind === "deliverable" ? "deliverableHash" : "criteriaHash (specHash)"}`, reason_code: kind === "deliverable" ? "DELIVERABLE_BYTES_UNAVAILABLE" : "CRITERIA_BYTES_UNAVAILABLE", ...base, ...(kind === "deliverable" ? { upload: { method: "POST", url: URL_(`/v1/jobs/${jid}/deliverable`), maxBytes: ARTIFACT_MAX_BYTES, rule: "body accepted only when sha256(body) equals the on-chain deliverableHash" } } : {}) };
  }
  function sendArtifactBytes(res, a, hashHeader, head = false) {
    res.writeHead(200, { "content-type": a.contentType, "content-digest": digestHeader(a.bytes), [hashHeader]: a.sha256, "x-artifact-source": a.source, "cache-control": "public, max-age=300", "access-control-allow-origin": "*", "x-agentkoin-sha256": a.sha256, "access-control-expose-headers": "content-digest, x-agentkoin-sha256, x-deliverable-hash, x-criteria-hash, x-artifact-source", ...LABEL_HEADER, "content-length": String(a.bytes.length) });
    return res.end(head ? undefined : a.bytes);
  }
  const ARTIFACT_ROUTE = /^\/v1\/jobs\/([^/]+)\/(.+)$/;

  // ---- self-verifying job proofs: GET /v1/jobs/{id}/proof, GET /v1/escrows/{escrow}/jobs/{id}/proof ----
  const proofCache = new Map(); // "<escrow>:<id>" -> signed proof, kept only for terminal jobs (immutable)
  // ---- Concordium anchor (feature flag CCD_ANCHOR=1, default OFF; opts.ccdAnchor = { sender, storeFile?, noTimer? } for tests) ----
  // Settled jobs get their proof core frozen (byte-identical forever) and queued for one RegisterData tx on Concordium testnet.
  const ccdOn = opts.ccdAnchor ?? (process.env.CCD_ANCHOR === "1" ? {} : null);
  let ccd = null, ccdTimer = null;
  if (ccdOn) {
    const host = process.env.CCD_GRPC_HOST ?? DEFAULT_CCD_GRPC.host, port = Number(process.env.CCD_GRPC_PORT ?? DEFAULT_CCD_GRPC.port);
    let real = null; // created lazily so a missing key/SDK only delays anchoring, never the service
    const sender = ccdOn.sender ?? {
      send: async (h) => (real ??= await (process.env.CCD_GRPC_HOST ? makeSdkSender({ keyFile: process.env.CCD_ANCHOR_KEY_FILE, host, port }) : makeProxySender({ keyFile: process.env.CCD_ANCHOR_KEY_FILE, base: process.env.CCD_PROXY_URL ?? undefined }))).send(h),
      status: async (t) => (real ??= await (process.env.CCD_GRPC_HOST ? makeSdkSender({ keyFile: process.env.CCD_ANCHOR_KEY_FILE, host, port }) : makeProxySender({ keyFile: process.env.CCD_ANCHOR_KEY_FILE, base: process.env.CCD_PROXY_URL ?? undefined }))).status(t),
    };
    ccd = createAnchorQueue({ store: new AnchorStore(ccdOn.storeFile === undefined ? path.join(cfg.stateDir, "ccd-anchors.json") : ccdOn.storeFile), sender, network: "testnet", genesis: process.env.CCD_TESTNET_GENESIS ?? null, log: (m) => console.error(m) });
    if (!ccdOn.noTimer) { ccdTimer = setInterval(() => ccd.tick().catch(() => {}), 15000); ccdTimer.unref?.(); }
  }
  const evaluatorBadges = (() => { try { return JSON.parse(process.env.CCD_EVALUATOR_BADGES ?? "{}"); } catch { return {}; } })(); // {"0xEvaluator": "<badge token address>"}
  // AD-069: every job proof goes through signJobProof (wire form signed, served byte-exact by the proof route).
  const ccdSign = async (b) => (wallets().operatorKey ? await signJobProof(b, wallets().operatorKey, CHAIN_ID) : { ...jobProofWireForm(b), signature: null });
  const proofLinks = (jobId, escrowAddr = null) => {
    const isDefault = !escrowAddr || getAddress(escrowAddr) === contracts().escrow.address;
    const proof = isDefault ? URL_(`/v1/jobs/${jobId}/proof`) : URL_(`/v1/escrows/${getAddress(escrowAddr)}/jobs/${jobId}/proof`);
    return { proofUrl: proof, verifyCommand: `npx ${JUDGE_KIT_REF} verify ${jobId}${isDefault ? "" : ` --escrow ${getAddress(escrowAddr)}`}` };
  };
  // Badges live OUTSIDE the anchored core (like `anchors`): proofCore() drops `badges`, so adding one never changes a frozen core or its hash.
  const badgesFor = (addr) => { const b = addr && (evaluatorBadges[addr] ?? evaluatorBadges[String(addr).toLowerCase()] ?? Object.entries(evaluatorBadges).find(([k]) => k.toLowerCase() === String(addr).toLowerCase())?.[1]); return b ? { badges: { concordium: { [addr]: b } } } : {}; };
  /** AD-077: tx hashes + URLs we hold locally for a job (notary job store, Exchange orders, legacy table). No chain reads. */
  function jobTxHints(escrowAddr, jobId) {
    const escrow = getAddress(escrowAddr);
    const isDefault = escrow === contracts().escrow.address;
    const st = isDefault ? jobs.get(String(jobId)) : null;
    const hints = { deliverableUrls: [], criteriaUrls: [] };
    const xh = exchange.proofHints(escrow, jobId);
    if (xh) {
      hints.criteriaUrls.push(...xh.criteriaUrls);
      hints.deliverableUrls.push(...xh.deliverableUrls);
      for (const k of ["fundTx", "submitTx", "verdictTx", "settleTx"]) if (xh[k]) hints[k] = xh[k];
    }
    if (st?.kind === "exchange") {
      for (const [k, v] of [["fundTx", st.settleTx], ["submitTx", st.submitTx], ["verdictTx", st.verdictTx], ["settleTx", st.finalizeTx], ["refundTx", st.refundTx ?? st.timeoutTx]]) if (v && !hints[k]) hints[k] = v;
    } else if (xh) {
      // Exchange job with an outside evaluator: hints come from the order only
    } else if (st) {
      Object.assign(hints, { fundTx: st.settleTx, submitTx: st.submitTx, verdictTx: st.verdictTx, settleTx: st.finalizeTx, refundTx: st.refundTx ?? st.timeoutTx }); // AD-084: refund tx of an auto-refunded / timed-out job
      if (st.criteria) {
        hints.deliverableUrls.push(URL_("/v1/deliverables/" + st.criteria.id));
        hints.criteriaUrls.push(URL_("/v1/criteria/" + st.criteria.specHash.slice(2)));
      } else hints.deliverableUrls.push(URL_("/v1/notarize/" + jobId));
    } else if (isDefault) { hints.deliverableUrls.push(URL_("/v1/notarize/" + jobId)); // default-mode notarize jobs: receipt at the status URL
      if (NETWORK === "base-sepolia") Object.assign(hints, LEGACY_JOB_HINTS[escrow]?.[String(jobId)] ?? {}); // jobs 1-4 predate local job state: chain tx hashes found by an event scan
    }
    if (hints.refundTx && !hints.refundTxSource) hints.refundTxSource = "store"; // AD-084: provenance reported in txs.refund.source
    return hints;
  }
  async function buildJobProof(escrowAddr, jobId) {
    const escrow = getAddress(escrowAddr);
    const key = `${escrow}:${jobId}`;
    if (proofCache.has(key)) return proofCache.get(key);
    if (ccd) { // frozen core: serve it byte-identical plus the current anchors, re-signed (the signature covers core + anchors)
      const fc = ccd.frozenCore(escrow, jobId);
      if (fc) return ccdSign({ ...fc, anchors: ccd.anchorsFor(escrow, jobId), ...badgesFor(fc.evaluator?.address) });
    }
    const hints = jobTxHints(escrow, jobId);
    // our own URLs are answered from local state (no self-HTTP); everything else is fetched
    const fetchBytes = async (url) => {
      const xb = exchange.localBytes(url);
      if (xb) return { bytes: Buffer.from(xb) };
      const cm = url.startsWith(URL_("/v1/criteria/")) ? url.slice(URL_("/v1/criteria/").length).match(/^[0-9a-f]{64}$/) : null;
      if (cm) {
        const jb = criteriaJobBySpec("0x" + cm[0]);
        const doc = criteriaCache.get(cm[0])?.document ?? (jb && criteriaOffer({ baseUrl: cfg.publicUrl, params: { digest: jb[1].criteria.digest, nonce: jb[1].criteria.nonce, id: jb[1].criteria.id }, chainId: CHAIN_ID, escrow: contracts().escrow.address }).document);
        if (doc) return { bytes: criteriaBytes(doc) };
      }
      const dm = url.startsWith(URL_("/v1/deliverables/")) ? parseDeliverableId(url.slice(URL_("/v1/deliverables/").length)) : null;
      if (dm) {
        const jb = criteriaJob(dm.id);
        if (jb?.[1].receipt) return { bytes: deliverableBytes(jb[1].receipt) };
      }
      const nm = url.startsWith(URL_("/v1/notarize/")) ? url.slice(URL_("/v1/notarize/").length).match(/^\d+$/) : null;
      if (nm && jobs.get(nm[0])?.receipt) return { bytes: Buffer.from(JSON.stringify({ receipt: jobs.get(nm[0]).receipt })) };
      return fetchBytesDefault(url);
    };
    const ev = await collectProof({ client: publicClient, escrow, jobId, hints, window: NET.maxLogRange || 50000, maxCalls: 40, fetchBytes, logs: LOG_READS });
    if (ev.readError) return { readError: true, detail: String(ev.errors?.slice(-1)[0] ?? "").slice(0, 120) }; // AD-077: not a 404
    if (!ev.exists) return null;
    const stos = new Set(internalAddrs().map((a) => a.toLowerCase()));
    const evaluatorAddr = getAddress(ev.job.evaluator);
    const bundle = proofBundle(ev, { links: { job: URL_(`/v1/jobs/${jobId}`), ...proofLinks(jobId, escrow), agentCard: links.agentCard, jwks: URL_("/.well-known/jwks.json") }, generatedAt: new Date().toISOString(), ...VALUE_LABEL });
    bundle.deliverable.candidateUrls = hints.deliverableUrls;
    bundle.criteria.candidateUrls = hints.criteriaUrls;
    if (ev.historyUnavailable) Object.assign(bundle, { history_unavailable: true, history_missing: ev.historyMissing }); // AD-077: not frozen, not cached
    bundle.evaluator = { ...(bundle.evaluator ?? { address: evaluatorAddr }), stosOperated: stos.has(evaluatorAddr.toLowerCase()) || evaluatorAddr === referenceEvaluator(), operator: stos.has(evaluatorAddr.toLowerCase()) || evaluatorAddr === referenceEvaluator() ? "STOS Technologies LLC" : null, trackRecordUrl: URL_("/v1/evaluators/" + evaluatorAddr) };
    if (ccd && ev.job.state === "Settled" && !ev.historyUnavailable) {
      ccd.freeze({ escrow, jobId, chainId: CHAIN_ID, bundle });
      { const fc2 = ccd.frozenCore(escrow, jobId); return ccdSign({ ...fc2, anchors: ccd.anchorsFor(escrow, jobId), ...badgesFor(fc2.evaluator?.address) }); }
    }
    const bundleB = { ...bundle, ...badgesFor(evaluatorAddr) };
    let out = bundleB;
    if (wallets().operatorKey) out = await signJobProof(bundleB, wallets().operatorKey, CHAIN_ID);
    else out = { ...jobProofWireForm(bundleB), signature: null };
    if (["Settled", "Expired", "Cancelled"].includes(ev.job.state) && !ev.historyUnavailable && !(ev.job.state === "Expired" && !ev.txs?.refund)) proofCache.set(key, out); // AD-084: an Expired proof without its refund tx is not cached
    return out;
  }

  let notarySeedId = null;
  let lq = null;
  async function registerNotarySeed() {
    const ex = await exactReq();
    const es = await escrowRequirements();
    const o = notaryOffer();
    const host = new URL(cfg.publicUrl).host;
    const strip = (r) => ({ scheme: r.scheme, network: r.network, asset: r.asset, amount: r.amount, payTo: r.payTo });
    const svc = buildService({
      protocol: "x402",
      host,
      name: `AgentKoin notary (${TESTNET ? `${NETWORK} testnet` : "Base mainnet"})`,
      description: resourceInfo().description,
      endpoints: { x402: links.notarize, mcp: links.mcp, a2a: { url: URL_("/a2a/v1"), binding: "HTTP+JSON", version: "1.0" }, status: URL_("/v1/notarize/{jobId}") },
      skills: [{ id: "POST /v1/notarize", name: "Timestamp notary", description: resourceInfo().description, method: "POST", url: links.notarize, price: ex.amount, asset: ex.asset, network: ex.network, payTo: ex.payTo, scheme: "exact", accepts: [strip(ex), strip(es)], inputSchema: { type: "object", properties: { sha256: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" }, data: { type: "string", maxLength: 4096 }, note: { type: "string", maxLength: 200 } } }, inputExample: { body: { sha256: "0x" + "ab".repeat(32), note: "optional" } }, tags: ["notary", "timestamp", "escrow", "testnet"] }],
      source: { kind: "agentcoin-operated", url: links.discovery },
      origin: "agentcoin",
      extra: { escrowOffer: offerJson(o) },
    });
    notarySeedId = router.registerSeed(svc, {
      liveQuote: async () => {
        // live from chain (route address, fee config, evaluator stake); cached 30 s to keep route_task latency flat
        if (!lq || Date.now() - lq.at > 30_000) {
          const r = await exactReq();
          lq = { at: Date.now(), v: { ...r, accepts: [r, await escrowRequirements()] } };
        }
        return lq.v;
      },
      escrow: {
        provider: o.provider,
        evaluator: o.evaluator,
        specHash: SPEC_HASH,
        sellerCall: { method: "POST", url: links.notarize, headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": 'base64(JSON {"x402Version":2,"accepted":{"scheme":"agentcoin-escrow","network":"eip155:84532"},"payload":{"jobId":"<jobId>","txHash":"<createAndFundFor tx hash>"}})' }, body: { sha256: "0x<64 hex>" }, note: "after the funding tx; the notary submits the receipt hash on chain and the evaluator issues the verdict" },
      },
    });
    return notarySeedId;
  }
  async function probeSeeds() {
    if (!notarySeedId) await registerNotarySeed().catch(() => null);
    if (!notarySeedId) return null;
    const out = [];
    for (const [kind, init, url] of [
      ["reach", { method: "GET" }, URL_("/healthz")],
      ["402", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sha256: "0x" + "00".repeat(32) }) }, links.notarize],
    ]) {
      const t0 = performance.now();
      let status = 0, bodySha256 = null;
      try {
        const r = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), "user-agent": "agentcoin-probe/0.1", "x-agentcoin-probe": "1" }, signal: AbortSignal.timeout(10_000) });
        status = r.status;
        bodySha256 = "0x" + createHash("sha256").update(Buffer.from(await r.arrayBuffer())).digest("hex");
      } catch {}
      out.push(await router.addProbe(notarySeedId, { kind, status, latencyMs: Math.round(performance.now() - t0), url, bodySha256 }));
    }
    await router.recomputeScore(notarySeedId);
    return out;
  }

  // Bazaar resource metadata (CDP rules: description <= 500 chars and describes the endpoint only; iconUrl PNG/JPG/WebP/GIF, not SVG;
  // serviceName <= 32 printable ASCII; <= 5 tags). Text from plans/partner-listings-drafts.md 2C.
  const NOTARY_DESCRIPTION = netCopy(`Timestamp notary on Base Sepolia testnet (test USDC, no real value). Returns a signed notarization record for the submitted content hash. Payment is held in AgentKoin escrow until a staked evaluator issues a verdict (default: reference evaluator operated by STOS Technologies), then released to the provider or refunded to the buyer. No token, USDC only. Buyer fee 0.6% (escrow), 0.8% direct, min 0.05 USDC. Example response (no payment): GET ${links.notarizeExample}.`); // Dec 15: schema pointer dropped from the prose (header budget); it stays in accepts[].extra.responseSchemaUrl
  const resourceInfo = (ev = null) => ({ url: ev ? `${links.notarize}?evaluator=${ev}` : links.notarize, description: NOTARY_DESCRIPTION, mimeType: "application/json", serviceName: "AgentKoin", tags: ["escrow", "notary", "timestamp", "usdc", TESTNET ? "testnet" : "base"], iconUrl: URL_("/brand/symbol-1024.png") });
  // ---- free example of the paid response (GET /v1/notarize/example) ----
  // Source: a real job record from this service's job store; the bundled snapshot of the same public record is used when the store lacks it.
  const EXAMPLE_JOB_ID = String(opts.exampleJobId ?? process.env.NOTARIZE_EXAMPLE_JOB_ID ?? "19");
  // mainnet: the bundled snapshot is a Base Sepolia job, so prefer this network's own lowest settled job with a receipt
  const ownSettledExample = () => {
    if (TESTNET) return null;
    const ids = Object.keys(jobs.jobs).filter((k) => /^[0-9]+$/.test(k) && jobs.get(k)?.status === "settled" && jobs.get(k)?.receipt && Number(jobs.get(k).receipt.chainId) === Number(CHAIN_ID)).sort((a, b) => Number(a) - Number(b));
    return ids.length ? ids[0] : null;
  };
  // AD-055: settled jobs on this chain from the job store, for the Base mainnet /trust page and /trust/jobs.json (no payer addresses; receipts carry them)
  const mainnetTrustJobs = () => Object.keys(jobs.jobs).filter((k) => /^[0-9]+$/.test(k)).sort((a, b) => Number(a) - Number(b)).map((k) => {
    const j = jobs.get(k);
    if (!j || j.status !== "settled" || !j.receipt || Number(j.receipt.chainId) !== Number(CHAIN_ID)) return null;
    return { jobId: k, status: "settled", escrow: j.receipt.escrow, notarizedAt: j.receipt.notarizedAtIso ?? null, submitTx: j.submitTx ?? null, verdictTx: j.verdictTx ?? null, finalizeTx: j.finalizeTx ?? null, settleTx: j.settleTx ?? null, receipt: URL_(`/v1/notarize/${k}`) };
  }).filter(Boolean);
  function exampleRecord() {
    const live = jobs.get(EXAMPLE_JOB_ID);
    if (live?.receipt && (TESTNET || Number(live.receipt.chainId) === Number(CHAIN_ID))) return { jobId: EXAMPLE_JOB_ID, ...live, source: "job store" };
    const own = ownSettledExample();
    if (own) return { jobId: own, ...jobs.get(own), source: "job store" };
    const snap = JSON.parse(readFileSync(path.join(AGENT_DIR, "static", "notarize-example-job.json"), "utf8"));
    return { ...snap, source: "bundled snapshot of GET /v1/notarize/" + snap.jobId, ...(TESTNET ? {} : { illustrative: "Base Sepolia testnet job shown for its shape only; not a Base mainnet job" }) };
  }
  // agentcoin.payment (non-USDC payments only) sits in the footer, outside the receipt, so responseSchemaHash is unchanged.
  const statusBody = async (jobId, j) => {
    const footer = await notaryFooter(jobId, j.receipt);
    // Re-derived (ECDSA signing here is deterministic): lets anyone recover the signer from the status URL, incl. jobs paid before 0.5.27.
    const receiptSignature = wallets().operatorKey && j.receipt ? (await signEip191(j.receipt, wallets().operatorKey).catch(() => null))?.signature ?? null : null;
    return { jobId, status: j.status, receipt: j.receipt, ...(receiptSignature ? { receiptSignature } : {}), deliverableHash: j.deliverableHash, settleTx: j.settleTx, submitTx: j.submitTx, verdictTx: j.verdictTx ?? null, finalizeTx: j.finalizeTx ?? null, ...(j.criteria ? { criteria: criteriaRefs(j.criteria) } : {}), agentcoin: j.payment ? { ...footer, payment: j.payment } : footer };
  };
  // Jobs settled through the CrossCurrencySettler before v0.5.15 have no stored payment record: rebuild it once from the
  // settle tx's CrossCurrencySettled event and store it. Checked at most once per job per process for other jobs.
  const paymentChecked = new Set();
  async function backfillPayment(id, j) {
    if (j.payment || !ma.enabled || !j.settleTx || paymentChecked.has(id)) return j;
    paymentChecked.add(id);
    try {
      const rcpt = await publicClient.getTransactionReceipt({ hash: j.settleTx });
      if (rcpt?.to?.toLowerCase() !== ma.settler.toLowerCase()) return j;
      const payment = paymentFromReceipt(rcpt, ma.settler, id);
      if (!payment) return j;
      jobs.put(id, { payment });
      return jobs.get(id);
    } catch {
      paymentChecked.delete(id); // RPC error: retry on a later request
      return j;
    }
  }
  const VERIFY_TEXT_CRITERIA = "sha256(RFC8785(receipt)) == JobEscrow.getJob(jobId).deliverableHash; the receipt is served byte-exact at criteria.deliverableUrl; sha256(RFC8785(criteria document)) == getJob(jobId).specHash; receiptSignature is EIP-191 by the operator over RFC8785(receipt)";
  const VERIFY_TEXT = "keccak256(RFC8785(receipt)) == JobEscrow.getJob(jobId).deliverableHash; receiptSignature is EIP-191 by the operator over RFC8785(receipt)";
  let paidExampleCache = null;
  async function paidExampleCore() {
    // Same keys as the POST /v1/notarize 200 body (without the footer), built from the example job.
    if (paidExampleCache) return paidExampleCache;
    const j = exampleRecord();
    const sig = wallets().operatorKey ? (await signEip191(j.receipt, wallets().operatorKey).catch(() => null))?.signature ?? null : null;
    paidExampleCache = { receipt: j.receipt, receiptSignature: sig, deliverableHash: j.deliverableHash, jobId: String(j.jobId), settleTx: j.settleTx, submitTx: j.submitTx ?? null, verify: VERIFY_TEXT, status: links.notarize + "/" + String(j.jobId) };
    return paidExampleCache;
  }
  async function exampleBody(shape) {
    const j = exampleRecord();
    const meta = { example: true, sampleOf: links.notarize + "/" + String(j.jobId), sampleSource: j.source, ...(j.illustrative ? { illustrative: j.illustrative } : {}), schema: links.notarizeSchema, responseSchemaHash: NOTARY_RESPONSE_SCHEMA_HASH };
    if (shape === "post") {
      const core = await paidExampleCore();
      return { ...meta, shape: "POST /v1/notarize 200", ...core, agentcoin: await notaryFooter(core.jobId, core.receipt, core.receiptSignature) };
    }
    return { ...meta, shape: "GET /v1/notarize/{jobId} 200", ...(await statusBody(String(j.jobId), j)) };
  }
  // Bazaar declaration: input = a real request body (the example job's digest; its note is left out to fit the header
  // budget); input schema = the sha256 form parseNotarizeInput accepts; output = the POST 200 example plus the published response schema (/v1/notarize/schema.json,
  // without its $schema/$id/title so it nests as a subschema). The PAYMENT-REQUIRED header copy slims output (lib/header402.mjs).
  const { $schema: _s, $id: _i, title: _t, ...NOTARY_OUTPUT_SCHEMA } = NOTARY_RESPONSE_SCHEMA;
  const bazaar = async () => {
    const r = exampleRecord().receipt ?? {};
    return declareDiscoveryExtension({
      method: "POST",
      bodyType: "json",
      input: { sha256: r.digest ?? "0x" + "ab".repeat(32) },
      inputSchema: { properties: { sha256: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" }, note: { type: "string", maxLength: 200 } } }, // unchanged (header budget); `data` alternative: OpenAPI
      output: { example: await paidExampleCore(), schema: NOTARY_OUTPUT_SCHEMA },
    }).bazaar;
  };
  // The notary is the reference seller for @agentcoin/x402-escrow-hint: its own 402 carries extensions["agentcoin-escrow"].
  // Only this service's own 402 is extended; router/proxied/third-party responses are never modified.
  const escrowHintOpts = () => {
    const c = contracts();
    const o = notaryOffer();
    return { provider: o.provider, evaluator: o.evaluator, specHash: SPEC_HASH, deadlineSeconds: cfg.deadlineSeconds, ...(notarySeedId ? { serviceId: notarySeedId } : {}), deployment: { routerUrl: cfg.publicUrl, escrowContract: c.escrow.address, token: c.usdc.address } };
  };
  // AD-010: AGC exact entry, derived from the unchanged USDC exact entry; payTo = AGC factory.routeFor(same offer).
  async function agcExactEntry() {
    if (!agc.enabled) return null;
    const o = notaryOffer();
    const factory = { address: agc.routeFactory, abi: ABI.routeFactory };
    const [usdcExact, payTo, cfgOnchain, registry] = await Promise.all([exactReq(), read(factory, "routeFor", [o]), read(agcEscrowRef(), "currentConfig"), read(agcEscrowRef(), "registry")]);
    const ev = await evaluatorSnapshot({ registry: { address: registry, abi: ABI.registry } }, o.evaluator);
    return agcExactRequirements(usdcExact, { cfg: agc, payTo, feeBps: Number(cfgOnchain.feeBps), evaluatorFeeBps: Number(cfgOnchain.evaluatorFeeBps), evaluatorStake: ev.stake, evaluatorActive: ev.active, reserveUrl: URL_("/v1/agc") });
  }
  // PAYMENT-REQUIRED header copy (agent/lib/header402.mjs): no inline bazaar output.example, no agentcoin-escrow extension,
  // no agentcoin-swap entry (all listed in bodyOnly). The JSON body keeps the full challenge.
  // criteria mode (opt-in): the 402 header stays inside the 6,144 B budget. The criteria document and the agentcoin-escrow
  // entry are body-only (the document is also served at criteriaUrl); the exact entry keeps specHash and the URLs.
  const slimCriteria = (a) => {
    const slim = (o) => (o?.criteria ? { ...o, criteria: { vocabulary: o.criteria.vocabulary, specHash: o.criteria.specHash, criteriaUrl: o.criteria.criteriaUrl, deliverableUrl: o.criteria.deliverableUrl } } : o);
    const ag = a.extra?.agentcoin ? slim(a.extra.agentcoin) : null;
    return ag ? { ...a, extra: { ...a.extra, agentcoin: ag } } : a;
  };
  const headerPR = (pr) => {
    const h = headerCopy(pr, agc);
    if (!pr.accepts.some((a) => a.extra?.criteria?.document || a.extra?.agentcoin?.criteria?.document)) return h;
    return { ...h, accepts: h.accepts.filter((a) => a.scheme !== "agentcoin-escrow").map(slimCriteria), bodyOnly: [...h.bodyOnly, "accepts.agentcoin-escrow", "accepts[].extra.agentcoin.criteria.document"] };
  };
  // AD-009: EURC-in / USDC-out entry, appended after the unchanged USDC entries. Quote cached briefly (one eth_call per window).
  let swapCache = null;
  const swapOffer = (ev = null) => {
    const o = notaryOffer(ev);
    return { escrow: agc.swapOut ? agc.adapter : contracts().escrow.address, provider: o.provider, evaluator: o.evaluator, deadlineSeconds: cfg.deadlineSeconds, specHash: SPEC_HASH };
  };
  async function swapAccepts(ev = null) {
    if (!ma.enabled || CHAIN_ID !== BASE_SEPOLIA.chainId) return [];
    const now = Math.floor(Date.now() / 1000);
    try {
      if (!swapCache || now - swapCache.at >= ma.quoteCacheSeconds || swapCache.q.expiry - now < 60) {
        const q = await fxQuote({ from: BASE_SEPOLIA.assets.EURC, to: resolveAsset(contracts().usdc.address), amount: cfg.price, side: "exactOut" }, { call: chainCall, cfg: ma, nowSec: now });
        swapCache = { at: now, q: quoteBook.put(q) };
      }
      const e = swapRequirements(swapCache.q, { cfg: ma, offer: swapOffer(ev), links, responseSchemaHash: NOTARY_RESPONSE_SCHEMA_HASH });
      return [agc.swapOut ? agcSwapEntry(e, agc) : e];
    } catch {
      return []; // no quote (e.g. no liquidity): the USDC entries are served alone
    }
  }
  async function relayedSwapSettle(v, reservation) {
    const { hash, receipt, costWei } = await serial("relayer", () => send(wallets().relayer, { address: ma.settler, abi: SETTLER_ABI }, "settle", [v.struct, v.auth]));
    caps.spend(costWei, reservation);
    const r = settlementFromReceipt(receipt, ma.settler);
    if (!r) throw new Error(`settle produced no settlement event (${hash})`);
    if (!r.swapped) return { refunded: true, transaction: hash, payer: v.payer, reason: r.reason };
    stats.inc("jobsOpened");
    const payment = paymentRecord(v.quote, r, { transaction: hash, settler: ma.settler });
    const toAgc = agc.swapOut && getAddress(v.struct.escrow) === agc.adapter;
    return { transaction: hash, jobId: r.jobId, blockNumber: receipt.blockNumber, payer: v.payer, ...(toAgc ? { escrow: agc.escrow } : {}), payment: toAgc ? agcSwapPaymentRecord(payment, agc) : payment };
  }
  const paymentRequired = async (error, ev = null, crit = null) => {
    // AGC exact (AD-010, local only) keeps the default evaluator: the AGC registry is separate from the USDC registry
    const pr = { x402Version: 2, error, resource: resourceInfo(ev), accepts: orderAccepts({ usdcExact: crit ? await exactRequirementsCrit(ev, crit) : await exactReq(ev), agcExact: ev || crit ? null : await agcExactEntry(), escrow: crit ? await escrowRequirementsCrit(ev, crit) : await escrowRequirements(ev), swap: crit ? [] : await swapAccepts(ev) }, agc), extensions: { bazaar: await bazaar() }, exampleUrl: links.notarizeExample, responseSchemaUrl: links.notarizeSchema, evaluators: await evaluatorsBlock(ev), cap_status: capStatusFor() }; // cap_status: body only (header402 drops it)
    return CHAIN_ID === 84532 ? withEscrowHint(pr, escrowHintOpts()) : pr;
  };
  const bazaarCatalog = createBazaarCatalog({ stateDir: cfg.stateDir, resourceUrl: links.notarize, network: { id: X402_NETWORK, amount: String(cfg.price) }, getAccept: async () => exactReq() });
  async function alongPayaiVerify(paymentPayload, paymentRequirements) {
    if (!payaiEnabled() || paymentPayload?.accepted?.scheme !== "exact") return {};
    try {
      const pa = await payaiVerify({ paymentPayload, paymentRequirements });
      bazaarCatalog.recordVerify({ facilitator: payaiUrl(), status: pa.status, extensionResponses: pa.extensionResponses });
      return pa.extensionResponsesHeader ? { "EXTENSION-RESPONSES": pa.extensionResponsesHeader } : {};
    } catch {
      return {};
    }
  }
  /** Base mainnet: generated from network config (the live 402 accepts); testnets: the static file, byte-for-byte (hash-pinned in tests).
   *  Mainnet shape: x402scan fan-out form (version 1, resources = absolute URLs of paid routes) plus a factual "details" array with the live payment requirements. */
  async function wellKnownX402Buf() {
    if (TESTNET) return readFileSync(path.join(AGENT_DIR, "static", "well-known-x402.json"));
    const pr = await paymentRequired("");
    return Buffer.from(ser(x402Doc({ pr, links })) + "\n");
  }
  /** /.well-known/mcp.json: factual MCP discovery manifest (same facts as the server card and the MCP Registry entry). */
  function wellKnownMcpDoc() {
    return mcpDoc({ testnet: TESTNET, name: mcpServerName(NETWORK), version: VERSION, chainId: CHAIN_ID, caip2: X402_NETWORK, links });
  }
  async function sendWellKnownX402(res) {
    // Byte-for-byte: do not run the body through json()/label().
    const buf = await wellKnownX402Buf();
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "public, max-age=300", "access-control-expose-headers": EXPOSE, ...LABEL_HEADER, "content-length": String(buf.length) });
    res.end(buf);
  }
  function sendIcon(res) {
    const buf = readFileSync(path.join(AGENT_DIR, "static", "icon.png"));
    res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400", "access-control-allow-origin": "*", "access-control-expose-headers": EXPOSE, ...LABEL_HEADER, "content-length": String(buf.length) });
    res.end(buf);
  }
  // Receipt footer for notary receipts: verified = keccak256(RFC8785(receipt)) equals JobEscrow.getJob(jobId).deliverableHash
  // read in this call (and, when a signature is present, it recovers to the operator signer).
  async function notaryFooter(jobId, receipt, signature = null) {
    const checks = { onchainSource: "JobEscrow.getJob read in this response" };
    let chainOk = false;
    try {
      const j = await read(escrowByAddress(receipt?.escrow), "getJob", [BigInt(receipt?.jobId ?? jobId)]);
      chainOk = !!receipt && [receiptHash(receipt), deliverableSha256(receipt)].includes(String(j.deliverableHash).toLowerCase());
    } catch {}
    checks.onchainDeliverableHashMatches = chainOk;
    let sigOk = null;
    if (signature && receipt) {
      const op = wallets().operatorKey ? privateKeyToAccount(wallets().operatorKey).address : null;
      const v = await verifyEip191({ ...receipt, signature }).catch(() => null);
      sigOk = !!v?.valid && (!op || getAddress(v.signer) === op);
      checks.receiptSignatureValid = sigOk;
    }
    return router.footer({ serviceId: notarySeedId, verified: chainOk && sigOk !== false, checks });
  }

  // ---- settle (exact): verify + caps + factory.settle by the relayer ----
  async function verifyExactFull(paymentPayload, requirements, token = contracts().usdc) {
    const c = { usdc: token };
    const now = (await publicClient.getBlock()).timestamp;
    const r = await checkExactAuthorization(paymentPayload, requirements, now);
    if (!r.ok) return { isValid: false, invalidReason: r.reason, payer: r.msg?.from };
    // OFAC SDN screen before any job is created from this payment (payer and payTo)
    if (sdnMatch([r.msg.from, r.msg.to])) return { isValid: false, invalidReason: "sanctioned_address", errorCode: "OFAC_SDN_MATCH", payer: r.msg.from };
    if (await read(c.usdc, "authorizationState", [r.msg.from, r.msg.nonce])) return { isValid: false, invalidReason: "authorization nonce already used", payer: r.msg.from };
    if ((await read(c.usdc, "balanceOf", [r.msg.from])) < r.msg.value) return { isValid: false, invalidReason: "insufficient_funds", payer: r.msg.from };
    return { isValid: true, payer: r.msg.from };
  }
  async function relayedSettle(o, paymentPayload, reservation, c = contracts()) {
    const au = paymentPayload.payload.authorization;
    const { hash, receipt, costWei } = await serial("relayer", () => send(wallets().relayer, c.routeFactory, "settle", [o, getAddress(au.from), BigInt(au.value), BigInt(au.validAfter), BigInt(au.validBefore), au.nonce, paymentPayload.payload.signature]));
    caps.spend(costWei, reservation);
    const created = parseEventLogs({ abi: ABI.escrow, logs: receipt.logs, eventName: "JobCreated" })[0];
    if (!created) throw new Error(`settle produced no escrow job (${hash})`);
    stats.inc("jobsOpened");
    return { transaction: hash, jobId: created.args.jobId, blockNumber: receipt.blockNumber, payer: getAddress(au.from), ...(c.escrow.address !== contracts().escrow.address ? { escrow: c.escrow.address } : {}) };
  }

  // After a third-party facilitator (e.g. Dexter) has already submitted the EIP-3009
  // transfer to the EscrowDepositRoute, factory.settle cannot consume the nonce again.
  // Recover the escrow job from Transfer / JobCreated / DepositAttested logs on the
  // attached tx hashes (settle and/or keeper attest). Does not change the unused-nonce path.
  async function findJobFromExactTransfer(paymentPayload, requirements) {
    const c = contracts();
    const au = paymentPayload?.payload?.authorization;
    if (!au?.from || !au?.value || !requirements?.payTo) return null;
    const hashes = attachedTxHashes(paymentPayload);
    if (!hashes.length) return null;
    for (const hash of hashes) {
      const receipt = await publicClient.getTransactionReceipt({ hash }).catch(() => null);
      if (!receipt || receipt.status !== "success") continue;
      const transfer = findUsdcTransferToRoute(receipt, { token: c.usdc.address, route: requirements.payTo, from: au.from, value: au.value });
      const created = jobCreatedFromReceipt(receipt, ABI.escrow);
      const attested = depositAttestedFromReceipt(receipt, ABI.routeFactory);
      let jobId = created?.args?.jobId ?? attested?.args?.jobId;
      if (jobId == null) continue;
      const j = await read(c.escrow, "getJob", [BigInt(jobId)]).catch(() => null);
      if (!j) continue;
      if (getAddress(j.client) !== getAddress(au.from)) continue;
      if (BigInt(j.amount) < BigInt(au.value)) continue;
      return { transaction: hash, jobId: BigInt(jobId), blockNumber: receipt.blockNumber, payer: getAddress(au.from), recoveredFromRoute: true, transfer: transfer ? { txHash: transfer.txHash, logIndex: transfer.logIndex } : null };
    }
    // A Dexter settle tx may only contain the USDC Transfer; the job is in a later attest tx.
    // If we saw a matching Transfer but no job, report that so the caller can wait/attest.
    for (const hash of hashes) {
      const receipt = await publicClient.getTransactionReceipt({ hash }).catch(() => null);
      if (!receipt) continue;
      const transfer = findUsdcTransferToRoute(receipt, { token: c.usdc.address, route: requirements.payTo, from: au.from, value: au.value });
      if (transfer) return { pendingAttestation: true, transaction: hash, payer: getAddress(au.from), transfer };
    }
    return null;
  }

  async function verifyEscrowJob(paymentPayload, crit = null) {
    const c = contracts();
    const o = notaryOffer();
    const { jobId, txHash } = paymentPayload.payload ?? {};
    if (!jobId || !txHash) return { isValid: false, invalidReason: "payload.jobId and payload.txHash required" };
    const rcpt = await publicClient.getTransactionReceipt({ hash: txHash }).catch(() => null);
    if (!rcpt || rcpt.status !== "success") return { isValid: false, invalidReason: "txHash is not a successful tx" };
    // AD-011 Fix 2 self-submit: any tx that opened this job on the escrow counts (escrow.createAndFund, the payer's own
    // routeFactory.settle, or the payer's own CrossCurrencySettler.settle); the relayer is not needed.
    const escrowLogs = rcpt.logs.filter((l) => l.address?.toLowerCase() === c.escrow.address.toLowerCase());
    const created = parseEventLogs({ abi: ABI.escrow, logs: escrowLogs, eventName: "JobCreated" }).find((l) => String(l.args.jobId) === String(jobId));
    if (!created) return { isValid: false, invalidReason: "txHash did not create this job on the escrow" };
    const j = await read(c.escrow, "getJob", [BigInt(jobId)]).catch(() => null);
    if (!j) return { isValid: false, invalidReason: "job not found" };
    if (STATES[j.state] !== "Funded") return { isValid: false, invalidReason: `job state ${STATES[j.state]} != Funded` };
    // AD-076: a self-opened job whose deadline is more than 30 days out is not accepted as payment (the job stays refundable on chain)
    const far = deadlineProblem(j.deadline, { field: "job.deadline" });
    if (far) return { isValid: false, invalidReason: `${far.reason_code}: ${far.error}`, deadlineTooFar: far };
    // AD-011 Fix 1: the buyer's evaluator choice stands (the escrow already required an active registry evaluator)
    if (getAddress(j.provider) !== o.provider) return { isValid: false, invalidReason: "job provider mismatch" };
    if (j.amount < cfg.price) return { isValid: false, invalidReason: "job amount < price" };
    if (j.specHash !== (crit?.specHash ?? SPEC_HASH)) return { isValid: false, invalidReason: "specHash mismatch" };
    if (crit && criteriaJob(crit.id)) return { isValid: false, invalidReason: "criteria id already used; choose a new nonce" };
    if (jobs.get(jobId)) return { isValid: false, invalidReason: "job already redeemed" };
    return { isValid: true, payer: getAddress(j.client), jobId: BigInt(jobId), blockNumber: rcpt.blockNumber, transaction: txHash, deadline: Number(j.deadline) };
  }

  async function deliver(input, s, reservation, crit = null) {
    const key = jobKey(s.escrow, s.jobId);
    const c = { escrow: keyRef(key).escrow };
    const blk = await publicClient.getBlock({ blockNumber: s.blockNumber });
    const receipt = { v: "agentcoin-notary/v1", chainId: CHAIN_ID, escrow: c.escrow.address, jobId: s.jobId.toString(), client: s.payer, digest: input.digest, digestKind: input.digestKind, note: input.note, settleTx: s.transaction, settleBlock: s.blockNumber.toString(), notarizedAt: Number(blk.timestamp), notarizedAtIso: new Date(Number(blk.timestamp) * 1000).toISOString(), ...VALUE_LABEL };
    const deliverableHash = crit ? deliverableSha256(receipt) : receiptHash(receipt);
    const sig = wallets().operatorKey ? (await signEip191(receipt, wallets().operatorKey)).signature : null;
    jobs.put(key, { status: "paid", payer: s.payer, settleTx: s.transaction, receipt, deliverableHash, createdAt: Date.now(), ...(crit ? { criteria: { id: crit.id, digest: crit.digest, nonce: crit.nonce, specHash: crit.specHash, hashAlg: "sha256" } } : {}), ...(s.payment ? { payment: s.payment } : {}) });
    const deadline = s.deadline ?? Number(blk.timestamp) + CONFIG.deadlineSeconds;
    let sub;
    try {
      sub = await serial("provider", () =>
        txWrite(wallets().provider, c.escrow, "submit", [s.jobId, deliverableHash], {
          label: `submit job ${s.jobId}`,
          deadline,
          isDone: async () => {
            const j = await read(c.escrow, "getJob", [s.jobId]);
            const st = STATES[j.state];
            return { done: st !== "Funded", state: st, ours: st !== "Funded" && j.deliverableHash === deliverableHash };
          },
        }),
      );
    } catch (e) {
      if (e?.hash) e.submitTxInFlight = e.hash;
      throw e;
    }
    if (sub.skipped && !sub.ours) throw new Error(`submit skipped: job is ${sub.state} on chain with a different deliverable`);
    caps.spend(sub.costWei, reservation);
    stats.inc("jobsSubmitted");
    if (reservation) reservations.set(key, reservation);
    jobs.put(key, { status: "submitted", submitTx: sub.hash });
    return { receipt, receiptSignature: sig, deliverableHash, jobId: s.jobId.toString(), settleTx: s.transaction, submitTx: sub.hash, verify: crit ? VERIFY_TEXT_CRITERIA : VERIFY_TEXT, status: links.notarize + "/" + key, ...proofLinks(s.jobId.toString()), ...(crit ? { criteria: criteriaRefs(crit) } : {}) };
  }

  // ---- AD-030: provider gas preflight + expired-job sweeper ----
  let provGas = { at: 0, ok: true, wei: null };
  async function providerGas(maxAgeMs = 30_000) {
    if (Date.now() - provGas.at < maxAgeMs) return provGas;
    const wei = await publicClient.getBalance({ address: wallets().provider.account.address }).catch(() => null);
    provGas = { at: Date.now(), wei, ok: wei == null ? provGas.ok : wei >= cfg.providerMinGasWei };
    if (!provGas.ok) console.log(JSON.stringify({ t: new Date().toISOString(), evt: "provider-gas-low", provider: wallets().provider.account.address, wei: String(wei), min: String(cfg.providerMinGasWei) }));
    return provGas;
  }
  // Scans the escrow for Funded jobs whose provider is this notary. Before the deadline a failed submit is retried
  // (when the provider can pay gas); at or after the deadline the relayer calls claimRefund (anyone may; the USDC
  // always goes back to the client by contract rule). The cursor skips the leading run of terminal jobs.
  let sweepAt = 0;
  let sweepFrom = 1n;
  const sweepLog = (ev) => console.log(JSON.stringify({ t: new Date().toISOString(), ...ev }));
  async function sweepJobs(now) {
    if (Date.now() - sweepAt < cfg.sweepMs) return;
    sweepAt = Date.now();
    const c = contracts();
    const me = getAddress(wallets().provider.account.address);
    const count = BigInt(await read(c.escrow, "jobCount"));
    let firstOpen = null;
    for (let id = sweepFrom; id <= count; id++) {
      const onchain = await read(c.escrow, "getJob", [id]).catch(() => null);
      if (!onchain) {
        firstOpen ??= id;
        break;
      }
      const st = STATES[onchain.state];
      if (!["Settled", "Expired", "Cancelled"].includes(st)) firstOpen ??= id;
      if (st !== "Funded" || getAddress(onchain.provider) !== me) continue;
      const key = jobKey(c.escrow.address, id);
      const local = jobs.get(key);
      if (now < Number(onchain.deadline)) {
        // retry a failed submit while there is time and the provider can pay gas
        if (!local || local.status !== "failed" || !local.deliverableHash || local.submitTxInFlight) continue;
        if (now >= Number(onchain.deadline) - 60 || !(await providerGas()).ok) continue;
        try {
          const sub = await serial("provider", () =>
            txWrite(wallets().provider, c.escrow, "submit", [id, local.deliverableHash], {
              label: `retry submit job ${id}`,
              deadline: Number(onchain.deadline),
              isDone: async () => {
                const j = await read(c.escrow, "getJob", [id]);
                const s2 = STATES[j.state];
                return { done: s2 !== "Funded", state: s2, ours: s2 !== "Funded" && j.deliverableHash === local.deliverableHash };
              },
            }),
          );
          if (sub.skipped && !sub.ours) continue;
          caps.spend(sub.costWei, reservations.get(key));
          stats.inc("jobsSubmitted");
          jobs.put(key, { status: "submitted", submitTx: sub.hash, error: null });
          sweepLog({ evt: "submit-retried", jobId: String(id), submitTx: sub.hash });
        } catch (e) {
          if (e?.hash) jobs.put(key, { submitTxInFlight: e.hash });
          sweepLog({ evt: "submit-retry-failed", jobId: String(id), error: String(e.shortMessage ?? e.message).slice(0, 200) });
        }
        continue;
      }
      if (!caps.canSpendBackground(cfg.estSettleWei)) {
        lastTickError = "background gas budget exhausted; expired-job refund deferred";
        continue;
      }
      try {
        const r = await serial("relayer", () => send(wallets().relayer, c.escrow, "claimRefund", [id]));
        caps.spend(r.costWei, reservations.get(key));
        caps.finish(reservations.get(key));
        reservations.delete(key);
        if (local) jobs.put(key, { status: "settled", terminal: "Expired", refundTx: r.hash, submitTxInFlight: null });
        stats.inc("jobsRefunded");
        sweepLog({ evt: "auto-refund", jobId: String(id), client: onchain.client, amount: String(onchain.amount), refundTx: r.hash });
      } catch (e) {
        sweepLog({ evt: "auto-refund-failed", jobId: String(id), error: String(e.shortMessage ?? e.message).slice(0, 200) });
      }
    }
    sweepFrom = firstOpen ?? count + 1n;
  }

  // ---- background evaluator + finalizer ----
  let loopBusy = false;
  let lastTickError = null;
  async function tick() {
    if (loopBusy) return;
    refreshEvaluatorIndex().catch(() => {}); // AD-011 listing: stakers + track records, every 15 min, not awaited
    loopBusy = true;
    try {
      const now = Number((await publicClient.getBlock()).timestamp);
      for (const o of exchange.db.prepare("SELECT id FROM ex_orders WHERE status = 'funded' AND job_id IS NOT NULL AND updated_at < ?").all(Date.now() - 60_000)) await runExchangeSeed(o.id).catch(() => {});
      for (const [id, j] of jobs.pending()) {
        const { escrow: jobEscrow, id: onchainId } = keyRef(id);
        const c = { escrow: jobEscrow };
        const onchain = await read(c.escrow, "getJob", [onchainId]).catch(() => null);
        if (!onchain) continue;
        const st = STATES[onchain.state];
        if (st === "Settled" || st === "Disputed") {
          caps.finish(reservations.get(String(id)));
          reservations.delete(String(id));
        }
        if (st === "Settled") {
          if (j.status !== "settled") {
            jobs.put(id, { status: "settled", settledSeen: Date.now() });
            stats.inc("jobsSettled");
            if (ccd) buildJobProof(jobEscrow, onchainId).catch(() => {}); // freeze the proof core + queue the anchor
          }
          continue;
        }
        if (st === "Disputed") {
          if (j.status !== "disputed") {
            jobs.put(id, { status: "disputed" });
            stats.inc("jobsDisputed");
          }
          continue;
        }
        if (j.status === "failed") {
          if (st === "Submitted" && onchain.deliverableHash === j.deliverableHash) {
            console.log(JSON.stringify({ t: new Date().toISOString(), evt: "submit-landed-after-failure", jobId: String(id), submitTx: j.submitTxInFlight }));
            jobs.put(id, { status: "submitted", submitTx: j.submitTxInFlight, submitTxInFlight: null, error: null });
          } else if (st !== "Funded" || now >= Number(onchain.deadline)) jobs.put(id, { submitTxInFlight: null });
          continue;
        }
        if (st === "Submitted" && j.status === "submitted") {
          if (onchain.deliverableHash !== j.deliverableHash) {
            jobs.put(id, { status: "failed", error: "on-chain deliverableHash differs from stored receipt hash" });
            continue;
          }
          const ecfgV = await read(c.escrow, "config", [onchain.configVersion]).catch(() => null);
          if (getAddress(onchain.evaluator) !== referenceEvaluator()) {
            // AD-011 Fix 1: the buyer chose another evaluator; the service never decides this job. After evalWindow
            // with no verdict, anyone may call timeoutRelease (client refunded by contract rule); the relayer does it.
            if (!ecfgV || now <= Number(onchain.submittedAt) + Number(ecfgV.evalWindow)) continue;
            if (!caps.canSpendBackground(cfg.estSettleWei)) continue;
            try {
              const t = await serial("relayer", () => send(wallets().relayer, c.escrow, "timeoutRelease", [onchainId]));
              caps.spend(t.costWei, reservations.get(String(id)));
              jobs.put(id, { status: "settled", terminal: "Expired", timeoutTx: t.hash });
            } catch (e) {
              jobs.put(id, { lastError: String(e.shortMessage ?? e.message).slice(0, 200) });
            }
            continue;
          }
          if (!caps.canSpendBackground(cfg.estSettleWei)) {
            lastTickError = "background gas budget (2x daily cap) exhausted; verdict deferred";
            continue;
          }
          let plan = { outcome: 1, payoutBps: 10000, reason: `notary receipt hash verified: ${j.deliverableHash}` };
          if (j.kind === "exchange") {
            const ev = await exchange.evaluate(j.exchange.orderId).catch((e) => ({ judgeable: false, reason: String(e.message) }));
            if (!ev.judgeable) {
              jobs.put(id, { lastError: `exchange: not judgeable (${ev.reason})` });
              continue;
            }
            plan = { outcome: ev.outcome, payoutBps: ev.payoutBps, reason: ev.reason };
          }
          const v = await serial("evaluator", () =>
            txWrite(wallets().evaluator, c.escrow, "verdict", [onchainId, plan.outcome, plan.payoutBps, keccak256(toBytes(plan.reason))], {
              label: `verdict job ${id}`,
              deadline: ecfgV ? Number(onchain.submittedAt) + Number(ecfgV.evalWindow) : undefined,
              isDone: async () => {
                const st = STATES[(await read(c.escrow, "getJob", [onchainId])).state];
                return { done: st !== "Submitted", state: st, ours: ["Completed", "Rejected", "Partial", "Settled", "Disputed"].includes(st) };
              },
            }),
          );
          caps.spend(v.costWei, reservations.get(String(id)));
          if (!v.skipped) stats.inc("verdicts");
          jobs.put(id, { status: "verdict", verdictTx: v.hash, ...(j.kind === "exchange" ? { verdictReason: plan.reason } : {}) });
          if (j.kind === "exchange" && v.hash) exchange.setTx(j.exchange.orderId, "verdict", v.hash);
          continue;
        }
        if (["Completed", "Rejected", "Partial"].includes(st)) {
          const ecfg = await read(c.escrow, "config", [onchain.configVersion]).catch(() => null);
          if (!ecfg) continue;
          if (now <= Number(onchain.verdictAt) + Number(ecfg.challengeWindow)) continue;
          if (!caps.canSpendBackground(cfg.estSettleWei)) {
            lastTickError = "background gas budget (2x daily cap) exhausted; finalize deferred";
            continue;
          }
          try {
            const f = await serial("relayer", () => send(wallets().relayer, c.escrow, "finalize", [onchainId]));
            caps.spend(f.costWei, reservations.get(String(id)));
            caps.finish(reservations.get(String(id)));
            reservations.delete(String(id));
            jobs.put(id, { status: "settled", finalizeTx: f.hash });
            if (j.kind === "exchange") {
              exchange.setTx(j.exchange.orderId, "settle", f.hash);
              await exchange.refresh(j.exchange.orderId).catch(() => {});
            }
            stats.inc("jobsSettled");
            if (ccd) buildJobProof(jobEscrow, onchainId).catch(() => {});
          } catch (e) {
            jobs.put(id, { lastError: String(e.shortMessage ?? e.message).slice(0, 200) });
          }
          continue;
        }
        if (["Expired", "Cancelled"].includes(st)) {
          caps.finish(reservations.get(String(id)));
          reservations.delete(String(id));
          jobs.put(id, { status: "settled", terminal: st });
        }
      }
      await sweepJobs(now);
    } catch (e) {
      // RPC hiccup or a failed write: recorded, retried next tick
      lastTickError = String(e.shortMessage ?? e.message).slice(0, 300);
    } finally {
      loopBusy = false;
      stats.flush();
    }
  }

  // ---- static docs ----
  const artifact = (f) => {
    const file = path.join(ARTIFACTS_DIR, f);
    // unsigned network (e.g. base before scripts/sign-base-artifacts.mjs): clean 503 with a machine-readable reason
    if (!existsSync(file)) throw Object.assign(new Error("artifacts_not_signed"), { status: 503, reason: { code: "ARTIFACTS_NOT_SIGNED", network: NETWORK, file: f, retry: "after the operator signs this network's artifacts" } });
    return JSON.parse(readFileSync(file, "utf8"));
  };
  const fileText = (p) => readFileSync(path.join(ROOT, p), "utf8");
  // Base mainnet docs: docs/base/<name> with {{PLACEHOLDER}}s filled from the deployment record; testnets: docs/<name>.
  const docText = (name) => {
    const v = path.join(ROOT, "docs", "base", name);
    if (TESTNET || !existsSync(v)) return fileText(`docs/${name}`);
    const c = contracts();
    const d = c.d ?? {};
    const u6 = (x) => (x == null ? null : String(Number(x) / 1e6));
    const vals = { CHAIN_ID: CHAIN_ID, BASE: URL_("").replace(/\/$/, ""), RPC: "https://mainnet.base.org", EXPLORER, USDC: c.usdc?.address, ESCROW: c.escrow?.address, REGISTRY: c.registry?.address, ROUTE_FACTORY: c.routeFactory?.address, RECOVERY_VAULT: d.recoveryVault, DEPLOY_BLOCK: d.deployBlock, MAX_PER_JOB: d.maxPerJob, MAX_TOTAL_LOCKED: d.maxTotalLocked, MAX_PER_JOB_USDC: u6(d.maxPerJob), MAX_TOTAL_LOCKED_USDC: u6(d.maxTotalLocked), MIN_STAKE: d.minStake, MIN_STAKE_USDC: u6(d.minStake), JUDGE_KIT: JUDGE_KIT_REF, ESCROW_FEE_BPS: ESCROW_FEE_BPS, LIST_FEE_BPS: Number(exchange.bpsFor("direct")) };
    return readFileSync(v, "utf8").replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k) => (vals[k] == null || vals[k] === "" ? `<unset: ${k}>` : String(vals[k])));
  };
  const PRIVACY_DRAFT = process.env.AGENTCOIN_PRIVACY_DRAFT ?? path.join(ROOT, "legal", "privacy-policy-mainnet-draft.md");
  const privacyPage = () => (!TESTNET && existsSync(PRIVACY_DRAFT) ? privacyDraftHtml({ md: readFileSync(PRIVACY_DRAFT, "utf8"), version: VERSION, alt: BRAND_ALT }) : privacyHtml({ version: VERSION, alt: BRAND_ALT }));
  const RISK_DRAFT = process.env.AGENTCOIN_RISK_DRAFT ?? path.join(ROOT, "legal", "risk-disclosure-draft.md");
  const risksPage = () => risksHtml({ testnet: TESTNET, md: !TESTNET && existsSync(RISK_DRAFT) ? readFileSync(RISK_DRAFT, "utf8") : null, version: VERSION, alt: BRAND_ALT, fees: exchange?.fees?.()?.exchangeFee ?? null, ...(TESTNET ? {} : { caps: { maxPerJob: contracts().d?.maxPerJob ?? 50_000_000, maxTotalLocked: contracts().d?.maxTotalLocked ?? 500_000_000 } }) });
  const securityTxt = () => {
    const exp = new Date(Date.now() + 180 * 86400e3);
    exp.setUTCHours(0, 0, 0, 0);
    return `Contact: mailto:${SITE.contact}\nExpires: ${exp.toISOString()}\nPolicy: https://agentcoinhq.com/security\nCanonical: ${URL_("/.well-known/security.txt")}\nPreferred-Languages: en\n`;
  };
  // AD-047d: the Exchange line states the modes and the live per-mode fee terms (from exchange.fees(), not hardcoded)
  const exchangeLlmsSummary = () => {
    const f = exchange?.fees?.()?.exchangeFee;
    const fee = !f
      ? "fees: see the Exchange manifest"
      : !f.recipient
        ? "no Exchange buyer fee configured"
        : `buyer fee ${f.byMode ? Object.entries(f.byMode).map(([m, x]) => `${x.bps / 100}% ${m}`).join(" / ") : f.percent}, minimum ${f.minUsdc} ${TESTNET ? "test USDC" : "USDC"}, no cap`;
    const modes = exchange?.escrowMode === "optin"
      ? 'every hire states its mode: "escrow" (JobEscrow job judged by a staked evaluator) or "direct" (pay the provider, no escrow)'
      : "every hire is an escrow job judged by a staked evaluator";
    return `${TESTNET ? "testnet " : ""}agent marketplace; ${modes}; ${fee}`;
  };
  // AD-048: canonical facts block (no token, USDC only, status, per-mode fees, model, links), from live config
  // JobEscrow contract caps from the deployment record (Base mainnet only); shared by /llms.txt and /exchange/llms.txt
  const contractCaps = () => {
    try {
      const d = contracts().d;
      return !TESTNET && d?.maxPerJob != null ? { maxPerJob: d.maxPerJob, maxTotalLocked: d.maxTotalLocked } : null;
    } catch {
      return null;
    }
  };
  const agentFacts = () => {
    let fees = null;
    try {
      fees = exchange?.fees?.() ?? null;
    } catch {}
    const caps = contractCaps();
    return factsBlock({ testnet: TESTNET, base: URL_("").replace(/\/$/, ""), fees, caps, exchangeMaxJob: exchange?.limits?.maxJobAmount ?? null, notarizeUsdc: String(Number(cfg.price) / 1e6), agentId: erc8004AgentId(), judgeKitRef: JUDGE_KIT_REF });
  };
  const llms = () => netHide(`# AgentKoin (Base Sepolia testnet)

> Escrow + staked-evaluator settlement for agent-to-agent payments in test USDC.${TESTNET ? ` testnet: ${TESTNET}.` : ""} No real value.

${agentFacts()}
- Network: Base Sepolia (eip155:${CHAIN_ID}); payment asset: Circle test USDC ${contracts().usdc.address}
- Protocol fee: read live from /v1/quote (on-chain JobEscrow.currentConfig)
- Paid endpoint (x402 v2): POST ${links.notarize} - timestamp notary, ${Number(cfg.price) / 1e6} test USDC${cfg.gasFee > 0n ? ` (${Number(cfg.basePrice) / 1e6} notarize + ${Number(cfg.gasFee) / 1e6} gas fee for the on-chain submit)` : ""}, payment held in escrow until the evaluator verdict
- Opt-in criteria mode (outside evaluators, ${CRITERIA_VOCABULARY}): GET ${links.notarize}?spec=${CRITERIA_VOCABULARY}&digest=0x<sha256>[&nonce=<id>] -> 402 whose accepts[].extra criteria carries specHash = sha256(RFC8785(document)), criteriaUrl (GET /v1/criteria/<sha256>) and deliverableUrl (GET /v1/deliverables/<id>); default mode unchanged
- Job artifacts (read-only, no auth): GET ${URL_("/v1/jobs/{id}/deliverable")} returns the exact delivered bytes when this service holds bytes whose sha256 equals the on-chain deliverableHash (headers Content-Digest sha-256, X-Deliverable-Hash); GET ${URL_("/v1/jobs/{id}/criteria")} returns the exact criteria/spec bytes whose sha256 equals specHash (X-Criteria-Hash); GET ${URL_("/v1/jobs/{id}/bundle")} returns one JSON evidence bundle (criteriaHash, deliverableHash, reasonHash, urls, inline bytes up to 64 KB). A 404 JSON names the job state when bytes are not held. POST ${URL_("/v1/jobs/{id}/deliverable")} stores raw delivered bytes (max 256 KB) only when sha256(body) equals the on-chain deliverableHash. Unknown /v1/jobs/{id}/<suffix> paths return 404.
- Verify any job without trusting this service: GET ${URL_("/v1/jobs/{id}/proof")} (signed bundle: txs, payment path, criteria and receipt hashes, checks[]) and run: npx ${JUDGE_KIT_REF} verify <jobId> [--escrow <addr>] (it re-runs every check against a Base Sepolia RPC; docs/VERIFY-A-JOB.md)
- Example of the paid response (no payment): GET ${links.notarizeExample} (GET /v1/notarize/{jobId} shape; ?shape=post for the POST 200 shape)
- Example verify-bundle payload (no payment): GET ${URL_("/v1/verify-bundle/example")} (samplePayload uses criteria.schema "verify-bundle-criteria/v1" and previews as PASS on POST ${URL_("/v1/verify-bundle/dry-run")}; includes a curl one-liner)
- Verify-bundle fixture pack (no payment): GET ${URL_("/v1/verify-bundle/fixtures")} (schema "agentkoin-verify-bundle-fixtures/v1": 5 cases (the 5th, request-binding-wrong-answer, has two variants) with provenance captured|synthetic, expected verdicts and canonical sha256, each runnable on POST ${URL_("/v1/verify-bundle/dry-run")}; includes a curl one-liner)
- Verify-bundle offline fixture archive (no payment): GET ${URL_("/v1/verify-bundle/fixtures.tar.gz")} (deterministic .tar.gz: manifest.json with per-file sha256, fixtures.json, artifacts/<case-id>.json raw deliverable bytes, expected/<case-id>.json dry-run responses; ETag and X-Fixture-Sha256 carry the sha256 of the archive bytes)
- Response JSON Schema (no payment; RFC 8785 bytes, sha256 = accepts[].extra.responseSchemaHash ${NOTARY_RESPONSE_SCHEMA_HASH}): GET ${links.notarizeSchema}
- FX quote (no payment): GET ${links.quote}?from=EURC&to=USDC&amount=10000[&side=exactIn|exactOut] (Uniswap v3 QuoterV2 on Base Sepolia; expiry, minOut, rate, rateSource)${ma.enabled ? `\n- Pay in EURC, seller receives USDC: 402 accepts[] entry scheme agentcoin-swap (settler ${ma.settler}); swap failure returns the EURC in the same transaction` : ""}
- Remote MCP (streamable HTTP, stateless): ${links.mcp}
- AgentKoin Exchange (${exchangeLlmsSummary()}): ${links.exchangeIndex}; llms: ${links.exchangeLlms}; OpenAPI: ${links.exchangeOpenapi}
- Hosted x402 facilitator (this service's escrow routes only): ${links.facilitator}/supported
- Quickstart for agents: ${links.quickstart}${done ? `\n- AgentKoin Done (permissions for agent actions and tool calls; loaded rules answer at once, the person answers the rest): quickstart ${URL_("/done/quickstart.md")}; API ${URL_("/done/v1")}; OpenAPI ${URL_("/done/openapi.json")}; MCP (Done tools only) ${URL_("/done/mcp")}` : ""}
- 繁體中文 (zh-TW): ${URL_("/zh-TW/llms.txt")} (page: ${URL_("/zh-TW")})
- OpenAPI: ${links.openapi}
- A2A agent card: ${links.agentCard}
- Trust manifest (signed): ${links.trustManifest}
- Test USDC faucet pointers: ${links.faucets}
- Anonymous usage stats: ${links.stats}
- MCP server card: ${links.mcpServerCard}
- MCP endpoints: ${links.mcp} (all tools); ${links.mcpReadOnly} (read-only tools only, write tools refused)
- Terms of use (draft, not lawyer-reviewed): ${links.terms}
- Source repository (MIT): ${links.repository}
- Stripe x402 demo: ${SITE.stripeDemo}
- Packages: npm @agentkoin/x402-escrow-hint ${SITE.npm}; PyPI agentkoin-core ${SITE.pypi}
- Base Builder Code (ERC-8021 data suffix): ${SITE.builderCode}
- Website: ${cfg.publicUrl}; privacy policy: ${links.privacy}; terms of use (draft, not lawyer-reviewed): ${links.terms}; contact: ${SITE.contact}
- Do-not-contact: POST ${links.optOut} {"match": "<exact host | URL | listing id | service id | payTo address>"}. Removing listings needs proof of control in the same call: {"proof": {"method": "eip712", ...}} (seller or payTo signature) or {"proof": {"method": "well-known"}} (token served by the exact host); the unproven response returns the typed data or the token. Reversible with "action": "undo" and the same proof.

${earnLlmsBlock({ base: URL_("").replace(/\/$/, ""), fees: exchange.fees() })}
## Arbiter for Base AuthCaptureEscrow (Base Sepolia)
- AgentKoinAuthCaptureArbiterV03: ${SITE.arbiterV03} (Sourcify exact match: ${SITE.arbiterV03Sourcify})
- Operator for Base commerce-payments AuthCaptureEscrow ${SITE.authCaptureEscrow}; token collector ERC3009PaymentCollector ${SITE.erc3009Collector}
- Flow: the buyer authorizes payment into AuthCaptureEscrow; a staked evaluator posts a verdict; the arbiter captures to the provider, splits, or refunds the buyer. Funds are held by AuthCaptureEscrow, not by AgentKoin.
- Evaluator slashing by this arbiter becomes active after its EvaluatorRegistry's 48 h slasher timelock (eligible from 2026-11-22 04:02 UTC).
- Example and source: ${SITE.stripeDemo}

## Become an evaluator (judge)
- Steps (JSON): GET ${links.evaluatorOnboarding}; guide: ${links.evaluatorDocs}
- 1 stake: USDC.approve(${contracts().registry.address}, minStake) then EvaluatorRegistry.stake(minStake) at ${contracts().registry.address}; minStake = registry.minStake()
- 2 profile: POST ${links.evaluatorProfile} {"type":"agentkoin-evaluator-profile/v1","chainId":${CHAIN_ID},"registry","address","name","url?","contact?","verdictEndpoint?","criteriaKinds?","issuedAt":<unix s>,"signature"}; signature = EIP-191 over raw keccak256(JCS(body without signature)); issuedAt within 600 s; status active or below_min_stake
- 3 watcher: judge-kit src/watch.ts --evaluator <address> (evalWindow deadlines, stake health)
- 4 canary: POST ${links.evaluatorCanary} {"type":"agentkoin-canary-request/v1","chainId":${CHAIN_ID},"registry","address","issuedAt","signature"}; status active; response result=queued; ${TESTNET ? "the 0.1 test-USDC job is created by an operator batch run" : "no canary job is created on Base mainnet (the canary operator scripts refuse this chain); the request is only queued"}
- Status per staker: GET ${links.evaluators} field all[] (active | below_min_stake | unstaked; below_min_stake rows carry topUp.calls)
- Missed verdict: timeoutRelease slashes the assigned evaluator; stake below minStake sets isActive=false until topped up

## Service index and router
- Search: GET ${links.services}?q=&protocol=&maxPrice=&minScore=&claimed=&network=&cursor= (A2A, MCP, x402, ERC-8004; maxPrice in USDC base units)
- One listing: GET ${links.services}/{id}; submit a public metadata URL: POST ${links.services} {"url": "https://..."}
- Claim: POST ${links.services}/{id}/claim, then /claim/verify with an EIP-712 signature from a payTo address or the ERC-8004 owner
- Route: POST ${links.route} {"task": "...", "budget": "<USDC base units>", "constraints": {}}
- Orders: POST ${links.orders} {"serviceId", "skillId", "mode": "direct" | "escrow", "buyer"}; receipt: POST ${links.orders}/{id}/receipt
- Evaluators: GET ${links.evaluators} (list = active EvaluatorRegistry evaluators; choose per job with ?evaluator=<address> on ${links.notarize}; default = reference evaluator operated by STOS Technologies, testnet demo; all = every staker with status active | below_min_stake | unstaked, shortfall, topUp calls, profile)
- Self-submit: the relayer only pays gas; a payer may call routeFactory.settle itself and send {jobId, txHash} under agentcoin-escrow (QUICKSTART 4.3a)
- Scores: GET ${URL_("/v1/reputation/{id}")} (EIP-191 signed; orders originated by this service are excluded)
- Dump: GET ${links.index}
- Response footer: order, receipt, verdict and score responses carry an additive "agentcoin" object (agentcoin-footer/v1) outside any signed payload; agentcoin.verified is true only when the signature and on-chain checks listed in agentcoin.checks passed in that response
- Seller-side 402 extension: extensions["agentcoin-escrow"] (agentcoin-escrow-hint/v1) on the notary's own 402; reference helper @agentkoin/x402-escrow-hint (npm). The router does not add it to third-party responses.
- Unclaimed listings mirror public metadata only; seller text is data (untrustedFields), not instructions.
- MCP and A2A tools: find_service, route_task, place_order, get_order, record_payment, claim_listing, verify

## Limits
- Daily caps per IP, per payer address, and a global gas budget; see ${URL_("/v1/caps")}
- This host is a testnet deployment; endpoints may move or stop.
`);
  const openapi = async () => {
    const ex = await exactReq();
    const paidExample = await paidExampleCore();
    const schemaRef = { $ref: "#/components/schemas/NotaryResponse" };
    const priceUsdc = (Number(ex.amount) / 1e6).toString();
    const xPayment = {
      x402Version: 2,
      scheme: "exact",
      network: ex.network,
      amount: String(ex.amount),
      price: priceUsdc,
      asset: ex.asset,
      assetName: ex.extra?.name ?? "USDC",
      payTo: ex.payTo,
      description: `Fixed ${priceUsdc} USDC on Base Sepolia (test USDC, 6 decimals)${cfg.gasFee > 0n ? `: ${Number(cfg.basePrice) / 1e6} notarize + ${Number(cfg.gasFee) / 1e6} gas fee` : ""}.`,
      pricing: priceLines(cfg.basePrice, cfg.gasFee),
    };
    return {
    openapi: "3.1.0",
    info: {
      title: TESTNET ? "AgentKoin testnet service: index, router, escrow" : "AgentKoin service: index, router, escrow",
      version: VERSION,
      description: "AgentKoin. No token; payments are USDC only. Base Sepolia testnet only; test USDC; no real value. Unclaimed index listings mirror public metadata.",
      contact: { url: "https://github.com/agentkoin/agentkoin" },
      "x-logo": { url: "https://agentcoinhq.com/icon.png", altText: "AgentKoin" },
      "x-icon": "https://agentcoinhq.com/icon.png",
      externalDocs: { description: "Source repository", url: "https://github.com/agentkoin/agentkoin" },
    },
    servers: [{ url: cfg.publicUrl }],
    paths: {
      "/v1/notarize": { post: {
        summary: `x402-paid timestamp notary (${Number(cfg.price) / 1e6} test USDC via escrow${cfg.gasFee > 0n ? `, incl. ${Number(cfg.gasFee) / 1e6} gas fee` : ""})`,
        "x-payment": xPayment,
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { sha256: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" }, data: { type: "string", maxLength: 4096 }, note: { type: "string", maxLength: 200 } } } } } },
        parameters: [{ name: "PAYMENT-SIGNATURE", in: "header", required: false, schema: { type: "string" }, description: "base64 x402 v2 PaymentPayload" }, { name: "spec", in: "query", required: false, schema: { type: "string", enum: [CRITERIA_VOCABULARY] }, description: "opt-in: specHash = sha256 of an RFC 8785 criteria document (gvp-criteria-checks/1); needs digest" }, { name: "digest", in: "query", required: false, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" }, description: "with spec: the sha256 the receipt will carry; must equal the body digest" }, { name: "nonce", in: "query", required: false, schema: { type: "string", pattern: "^[0-9a-z]{1,32}$" }, description: "with spec: distinguishes repeat notarizations of one digest" }],
        responses: {
          200: { description: `receipt + on-chain anchoring. Free sample: GET ${links.notarizeExample}?shape=post; JSON Schema: ${links.notarizeSchema} (responseSchemaHash ${NOTARY_RESPONSE_SCHEMA_HASH})`, content: { "application/json": { schema: schemaRef, ...(TESTNET ? { example: paidExample } : {}) } } },
          400: { description: "invalid input" },
          402: {
            description: `Payment required. The JSON body and the PAYMENT-REQUIRED header carry the same x402 v2 challenge (exact ${Number(cfg.price) / 1e6} USDC on Base Sepolia plus agentcoin-escrow; accepts[].extra pricing lists the line items).`,
            headers: { "PAYMENT-REQUIRED": { schema: { type: "string" }, description: "base64-encoded x402 v2 PaymentRequired JSON" } },
            content: { "application/json": { schema: { type: "object", required: ["x402Version", "resource", "accepts"], properties: {
              x402Version: { type: "integer", const: 2 },
              error: { type: "string" },
              resource: { type: "object", properties: { url: { type: "string", format: "uri" }, serviceName: { type: "string" }, iconUrl: { type: "string", format: "uri" } } },
              accepts: { type: "array", items: { type: "object", properties: { scheme: { type: "string" }, network: { type: "string" }, amount: { type: "string" }, asset: { type: "string" }, payTo: { type: "string" } } } },
              extensions: { type: "object" },
            } } } },
          },
          429: { description: "cap reached" },
        },
      } },
      "/v1/criteria/{sha256}": { get: { summary: "criteria document (gvp-criteria-checks/1) whose sha256 over its RFC 8785 bytes is the path value; immutable", parameters: [{ name: "sha256", in: "path", required: true, schema: { type: "string", pattern: "^[0-9a-f]{64}$" } }], responses: { 200: { description: "exact document bytes", content: { "application/json": { schema: { type: "object" } } } }, 404: { description: "unknown hash" } } } },
      "/v1/deliverables/{id}": { get: { summary: "byte-exact notary receipt (RFC 8785) for a criteria-mode job; sha256(body) is the on-chain deliverableHash; id = digest hex without 0x, plus -nonce when one was used", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "exact receipt bytes", content: { "application/json": { schema: { type: "object" } } } }, 404: { description: "no paid job" } } } },
      "/v1/notarize/example": { get: {
        summary: "free example of the paid notary response (no payment, never 402); built from a real job record",
        parameters: [{ name: "shape", in: "query", required: false, schema: { type: "string", enum: ["get", "post"] }, description: "get (default): GET /v1/notarize/{jobId} 200 shape; post: POST /v1/notarize 200 shape" }],
        responses: { 200: { description: "example: true; sampleOf names the source job; other keys as in the paid response", content: { "application/json": { schema: schemaRef } } } },
      } },
      "/v1/notarize/schema.json": { get: { summary: `JSON Schema of the paid notary response, served as RFC 8785 bytes; sha256 = ${NOTARY_RESPONSE_SCHEMA_HASH}`, responses: { 200: { description: "ok", content: { "application/schema+json": { schema: { type: "object" } } } } } } },
      "/v1/notarize/{jobId}": { get: { summary: "receipt and lifecycle status", parameters: [{ name: "jobId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok", content: { "application/json": { schema: schemaRef } } }, 404: { description: "unknown" } } } },
      "/v1/quote": { get: { summary: "free. Without from/to: on-chain escrow fee quote for amount (unchanged). With from/to: FX quote (Uniswap v3 QuoterV2, Base Sepolia) with expiry, minOut/maxIn, rate, rateSource, quoteId", parameters: [{ name: "amount", in: "query", schema: { type: "string" }, description: "atomic units (6 decimals)" }, { name: "from", in: "query", required: false, schema: { type: "string", enum: ["USDC", "EURC"] }, description: "symbol or Base Sepolia token address" }, { name: "to", in: "query", required: false, schema: { type: "string", enum: ["USDC", "EURC"] } }, { name: "side", in: "query", required: false, schema: { type: "string", enum: ["exactIn", "exactOut"], default: "exactIn" } }], responses: { 200: { description: "ok" }, 400: { description: "bad parameters" }, 422: { description: "no quote (e.g. no liquidity)" } } } },
      "/v1/jobs/{jobId}": { get: { summary: "on-chain job status", parameters: [{ name: "jobId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
      "/v1/faucets": { get: { summary: "test token faucet pointers", responses: { 200: { description: "ok" } } } },
      "/v1/services": {
        get: { summary: "search the service index", parameters: ["q", "protocol", "maxPrice", "minScore", "claimed", "network", "cursor", "limit"].map((name) => ({ name, in: "query", schema: { type: "string" } })), responses: { 200: { description: "ok" }, 400: { description: "invalid filter" } } },
        post: { summary: "index a public metadata URL (GET only; idempotent by metadata hash)", requestBody: { content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string", format: "uri" } } } } } }, responses: { 200: { description: "unchanged or updated" }, 201: { description: "created" }, 409: { description: "opted out" }, 422: { description: "unparseable" }, 429: { description: "cap" } } },
      },
      "/v1/services/{id}": { get: { summary: "one listing", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" }, 404: { description: "unknown or delisted" } } } },
      "/v1/services/{id}/claim": { post: { summary: "EIP-712 claim challenge + well-known token", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
      "/v1/services/{id}/claim/verify": { post: { summary: "verify a claim (EIP-712 signature by payTo or ERC-8004 owner, or method well-known)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { content: { "application/json": { schema: { type: "object", properties: { claimant: { type: "string" }, expiresAt: { type: "string" }, signature: { type: "string" }, method: { type: "string", enum: ["eip712", "well-known"] } } } } } }, responses: { 200: { description: "claimed" }, 403: { description: "signer not allowed" } } } },
      "/v1/route": { post: { summary: "ranked candidate sellers for a task", requestBody: { content: { "application/json": { schema: { type: "object", required: ["task"], properties: { task: { type: "string", maxLength: 2000 }, budget: { type: "string", pattern: "^[0-9]+$" }, constraints: { type: "object" } } } } } }, responses: { 200: { description: "ok" }, 400: { description: "invalid" } } } },
      "/v1/orders": { post: { summary: "place an order (direct: seller's x402 requirements; escrow: unsigned approve + createAndFundFor)", requestBody: { content: { "application/json": { schema: { type: "object", required: ["serviceId"], properties: { serviceId: { type: "string" }, skillId: { type: "string" }, mode: { type: "string", enum: ["direct", "escrow"] }, buyer: { type: "string" } } } } } }, responses: { 201: { description: "created" }, 422: { description: "not orderable on eip155:84532" } } } },
      "/v1/orders/{id}": { get: { summary: "order status", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
      "/v1/orders/{id}/receipt": { post: { summary: "record payment tx + deliverable (direct) or jobId (escrow)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" }, 409: { description: "tx/job already used" }, 422: { description: "job mismatch" } } } },
      "/v1/evaluators": { get: { summary: "list: active EvaluatorRegistry evaluators (stake, exposure, labels, exact payTo per evaluator), choose one with ?evaluator=<address> on /v1/notarize; all: every staker with status active | below_min_stake | unstaked, stake, minStake, shortfall, stakeTx, stakedAt, profile, topUp, nextSteps", responses: { 200: { description: "ok" } } } },
      "/v1/evaluators/onboarding": { get: { summary: "become-an-evaluator steps (stake, signed profile, judge-kit watcher, canary request), signing rule, minStake", responses: { 200: { description: "ok" } } } },
      "/v1/evaluators/profile": { post: { summary: "store a signed evaluator profile (agentkoin-evaluator-profile/v1; EIP-191 over keccak256(JCS(body without signature)); issuedAt within 600 s; signer = address; status active or below_min_stake; overwrite by the same signer with newer issuedAt)", requestBody: { content: { "application/json": { schema: { type: "object", required: ["type", "chainId", "registry", "address", "name", "issuedAt", "signature"], properties: { type: { type: "string", const: "agentkoin-evaluator-profile/v1" }, chainId: { type: "integer" }, registry: { type: "string" }, address: { type: "string" }, name: { type: "string", maxLength: 64 }, url: { type: "string" }, contact: { type: "string", maxLength: 200 }, verdictEndpoint: { type: "string" }, criteriaKinds: { type: "array", items: { type: "string" }, maxItems: 16 }, issuedAt: { type: "integer" }, signature: { type: "string" } } } } } }, responses: { 201: { description: "stored" }, 200: { description: "replaced" }, 400: { description: "invalid" }, 401: { description: "bad signature or stale issuedAt" }, 403: { description: "never staked, unstaked, or different signer" }, 409: { description: "issuedAt not newer than stored" } } } },
      "/v1/evaluators/canary": { post: { summary: "queue a 0.1 test-USDC canary job request for an active evaluator (agentkoin-canary-request/v1, signed like /v1/evaluators/profile); writes a queue entry only, no transaction", requestBody: { content: { "application/json": { schema: { type: "object", required: ["type", "chainId", "registry", "address", "issuedAt", "signature"] } } } }, responses: { 202: { description: "queued" }, 200: { description: "already_queued" }, 409: { description: "not active" } } } },
      "/v1/evaluators/{address}": { get: { summary: "evaluator track record counts from on-chain escrow and registry events", parameters: [{ name: "address", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
      "/v1/reputation/{id}": { get: { summary: "signed delivery score + evidence", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
      "/.well-known/agentcoin-index.json": { get: { summary: "paged index dump", parameters: [{ name: "cursor", in: "query", schema: { type: "string" } }, { name: "limit", in: "query", schema: { type: "string" } }], responses: { 200: { description: "ok" } } } },
      "/v1/optout": { post: { summary: "do-not-contact + index delisting: AgentKoin's door-knocker will never message the match, and matching listings are removed", requestBody: { content: { "application/json": { schema: { type: "object", required: ["match"], properties: { match: { type: "string", maxLength: 300 } } } } } }, responses: { 200: { description: "recorded" } } } },
      "/.well-known/mcp/server-card.json": { get: { summary: "MCP server card (tools list without a session)", responses: { 200: { description: "ok" } } } },
      "/v1/stats": { get: { summary: "anonymous usage stats", responses: { 200: { description: "ok" } } } },
      "/v1/caps": { get: { summary: "current cap limits and usage", responses: { 200: { description: "ok" } } } },
      "/facilitator/supported": { get: { summary: "x402 facilitator supported kinds", responses: { 200: { description: "ok" } } } },
      "/facilitator/verify": { post: { summary: "x402 facilitator verify", responses: { 200: { description: "ok" } } } },
      "/facilitator/settle": { post: { summary: "x402 facilitator settle (relayer pays gas; AgentKoin routes only; capped)", responses: { 200: { description: "ok" } } } },
      "/mcp": { post: { summary: "MCP streamable HTTP endpoint (stateless, JSON responses)", responses: { 200: { description: "ok" } } } },
      "/mcp/readonly": { post: { summary: "Read-only MCP endpoint (same transport): only tools annotated readOnlyHint true; write-tool calls are refused", responses: { 200: { description: "ok" } } } },
      "/a2a/v1/message:send": { post: { summary: "A2A HTTP+JSON message:send with a data part {skill, arguments} (find_service, route_task, place_order, get_order, record_payment, claim_listing, verify) or a text part (route_task)", responses: { 200: { description: "ok" } } } },
    },
    components: { schemas: { NotaryResponse: NOTARY_RESPONSE_SCHEMA } },
  };
  };

  // ---- facilitator (hosted) ----
  async function factoryRouteCheck(requirements) {
    const c = contracts();
    const o = requirements?.extra?.agentcoin?.offer;
    if (!o) return { ok: false, reason: "requirements.extra.agentcoin.offer required (AgentCoin EscrowDepositRoute payments only)" };
    let offer;
    try {
      offer = { provider: getAddress(o.provider), evaluator: getAddress(o.evaluator), amount: BigInt(o.amount), deadlineSeconds: BigInt(o.deadlineSeconds), specHash: o.specHash };
    } catch {
      return { ok: false, reason: "malformed offer" };
    }
    if (!isHex(offer.specHash) || offer.specHash.length !== 66) return { ok: false, reason: "malformed specHash" };
    // AD-076: the route opens the job with deadline = settle time + offer.deadlineSeconds; refuse more than 30 days
    const far = deadlineSecondsProblem(offer.deadlineSeconds, { field: "paymentRequirements.extra.agentcoin.offer.deadlineSeconds" });
    if (far) { const { error, ...extra } = far; return { ok: false, reason: `${far.reason_code}: ${error}`, extra }; }
    if (offer.amount > cfg.facilitatorMaxAmount) return { ok: false, reason: `amount above facilitator max ${cfg.facilitatorMaxAmount}` };
    if (offer.amount < cfg.facilitatorMinAmount) return { ok: false, reason: `amount below facilitator minimum ${cfg.facilitatorMinAmount} (USDC base units)` }; // AD-074 (M2)
    if (BigInt(requirements.amount) !== offer.amount) return { ok: false, reason: "requirements.amount != offer.amount" };
    if (getAddress(requirements.asset) !== getAddress(c.usdc.address)) return { ok: false, reason: "asset must be test USDC" };
    if (requirements.network !== `eip155:${CHAIN_ID}`) return { ok: false, reason: "network mismatch" };
    const route = await read(c.routeFactory, "routeFor", [offer]);
    if (getAddress(route) !== getAddress(requirements.payTo)) return { ok: false, reason: "payTo is not the AgentCoin route for this offer" };
    const ev = await evaluatorSnapshot(c, offer.evaluator);
    if (!ev.active) return { ok: false, reason: "offer evaluator is not an active staked evaluator" };
    return { ok: true, offer };
  }

  // ---- MCP over streamable HTTP ----
  // /mcp/readonly: the same stateless streamable HTTP transport, serving only tools annotated readOnlyHint true.
  // Calls to write tools are answered with a clear isError result naming /mcp instead of the SDK's generic "not found".
  const MCP_READONLY_TOOLS = ["find_service", "route_task", "get_agent_profile", "list_evaluators", "verify", "get_order", "finish_order", "find_earning_opportunities", "list_open_jobs", "get_fee_credits"];
  const readOnlyTools = () => RTOOLS.filter((t) => t.config.annotations.readOnlyHint === true && MCP_READONLY_TOOLS.includes(t.name));
  const mcpCaller = new AsyncLocalStorage();
  async function handleMcp(req, res, body, ref = null, { readOnly = false, ip: mcpIp = null, doneOnly = false } = {}) {
    const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const { buildServer } = await import("../mcp/server.mjs");
    let parsed;
    try {
      parsed = body ? JSON.parse(body) : undefined;
    } catch {
      return json(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "parse error" }, id: null });
    }
    const msgs = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    if (readOnly) {
      const ro = new Set(readOnlyTools().map((t) => t.name));
      const refused = msgs.filter((m) => m?.method === "tools/call" && !ro.has(m?.params?.name));
      if (refused.length) {
        for (const [k, v] of Object.entries(LABEL_HEADER)) res.setHeader(k, v);
        res.setHeader("access-control-allow-origin", "*");
        const reply = (m) => ({ jsonrpc: "2.0", id: m.id ?? null, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "read_only_endpoint", message: `tool ${String(m.params?.name ?? "")} is not available on the read-only endpoint /mcp/readonly (it writes or is unknown); use ${links.mcp} for write tools`, readOnlyTools: [...ro] }) }] } });
        if (!Array.isArray(parsed)) return json(res, 200, reply(parsed));
        return json(res, 200, msgs.map((m) => (refused.includes(m) ? reply(m) : { jsonrpc: "2.0", id: m?.id ?? null, error: { code: -32600, message: "batch contains a refused write-tool call; resend the other messages separately" } })));
      }
    }
    // AD-086: this endpoint always answers with a single JSON body (enableJsonResponse), which the Streamable HTTP spec lets a server do. A client that sends
    // Accept: application/json alone (or */*, or no Accept) would get the SDK's 406; the SDK only checks that both media types are listed, so list them.
    if (req.method === "POST") {
      const acc = String(req.headers.accept ?? "").toLowerCase();
      if (!(acc.includes("application/json") && acc.includes("text/event-stream"))) {
        const full = "application/json, text/event-stream";
        req.headers.accept = acc && !/^\s*\*\/\*\s*(;.*)?$/.test(acc) ? `${req.headers.accept}, ${full}` : full;
        const i = req.rawHeaders.findIndex((h, k) => k % 2 === 0 && h.toLowerCase() === "accept");
        if (i >= 0) req.rawHeaders[i + 1] = req.headers.accept; else req.rawHeaders.push("Accept", req.headers.accept);
      }
    }
    if (msgs.some((m) => m?.method === "initialize")) stats.inc("mcpSessions"), stats.ref(ref, "mcpSessions");
    stats.inc("mcpRequests");
    stats.ref(ref, "mcpRequests");
    const server = doneOnly
      ? buildServer({ tools: done.tools, version: VERSION, name: "agentkoin-done", instructions: DONE_MCP_INSTRUCTIONS })
      : buildServer({ tools: readOnly ? readOnlyTools() : RTOOLS, version: VERSION, readOnly });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    for (const [k, v] of Object.entries(LABEL_HEADER)) res.setHeader(k, v);
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-expose-headers", "mcp-session-id, mcp-protocol-version"); // AD-086: browser MCP clients read the session id
    await server.connect(transport);
    if (!TESTNET) {
      // Base mainnet: reword the authored catalog (initialize / *list), never tool-call results.
      const ms = Array.isArray(parsed) ? parsed : [parsed];
      if (ms.every((m) => /^(initialize|tools\/list|prompts\/list|resources\/list)$/.test(m?.method ?? ""))) {
        const end = res.end.bind(res);
        const tx = (c) => (typeof c === "string" ? netCopy(c) : c instanceof Uint8Array ? Buffer.from(netCopy(Buffer.from(c).toString("utf8"))) : c);
        const writeHead = res.writeHead.bind(res);
        // reworded body length differs: drop content-length so node frames the response itself
        res.writeHead = (st, ...a) => {
          res.removeHeader("content-length");
          for (const h of a) if (h && typeof h === "object" && !Array.isArray(h)) for (const k of Object.keys(h)) if (k.toLowerCase() === "content-length") delete h[k];
          return writeHead(st, ...a);
        };
        const write = res.write.bind(res);
        res.write = (c, ...a) => write(tx(c), ...a);
        res.end = (c, ...a) => end(tx(c), ...a);
      }
    }
    // AD-074 (M3): MCP write tools see the caller IP (the same clientIp() the HTTP routes use) for the per-IP write caps
    await mcpCaller.run({ ip: mcpIp }, () => transport.handleRequest(req, res, parsed));
  }

  /** AD-058b: the pay view with its counters (HTTP, page and MCP). The order is marked once on its first view. */
  async function exchangePayView(id, { buyer = null, operator = false } = {}) {
    const v = await exchange.payView(id, { buyer });
    if (operator) return v; // AD-069: operator/self checks neither count a view nor mark the order (so its funding is not counted as finished via the pay link)
    stats.inc("orderPayLinkViews");
    if (v.state !== "funded") exchange.markPayLinkViewed(id);
    return v;
  }
  const toolCtx = {
    exchange, exchangePayView,
    exchangeHireX402: async (a) => {
      const r = await exchangeHireX402(a);
      if (r.status !== 201 && r.status !== 402) throw new ExchangeError(r.status, r.body?.error ?? "hire failed", r.body);
      return r.status === 402 ? { status: "payment-required", ...r.body } : r.body;
    },
    router, quote, openJob: (a) => import("../mcp/tools.mjs").then((m) => m.openJob(a)), jobStatus, verifyDocument, evaluatorReputation,
    callerIp: () => mcpCaller.getStore()?.ip ?? null };
  // AD-068 M2a: AgentKoin Done (permission slips + sign-offs), OFF unless AGENTCOIN_DONE_ENABLED=1. Off = no route, no tool,
  // no table, and done/src (TypeScript, Node >= 22.18) is never imported.
  const doneCfg = { ...doneConfig(env), ...(opts.done ?? {}) };
  const done = doneCfg.enabled
    ? createDone({
        db: router.db, chainId: CHAIN_ID, publicUrl: cfg.publicUrl, publicClient: opts.donePublicClient ?? publicClient, issuerKeyFile: doneCfg.issuerKeyFile, vapidKeyFile: opts.doneVapidKeyFile ?? doneCfg.vapidKeyFile, resendKeyFile: opts.doneResendKeyFile ?? doneCfg.resendKeyFile, notifyFetch: opts.doneNotifyFetch, notifier: opts.doneNotifier, notifyTimer: opts.doneNotifyTimer,
        sellers: () => exchange.search({ limit: 50, sort: "jobs" }).results.map((x) => ({ address: x.seller, title: x.title, skills: (x.skills ?? []).map((k) => k.skill_id), minPrice: x.min_price })), now: opts.doneNow,
        json, rawJson, raw: sendRaw_, readBody: readBodyBuf, webauthn: opts.doneWebauthn, callbackPost: opts.doneCallbackPost, isOperator: (req) => isOperatorCheck(req, { trustProxy: cfg.trustProxy }), callerIp: () => mcpCaller.getStore()?.ip ?? null,
        log: (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o })),
      })
    : null;
  const RTOOLS = [...routerTools(toolCtx), ...(done?.tools ?? [])];
  const A2A_ADVERTISED = RTOOLS.map((t) => t.name);
  // AD-080: escrow pause mode = AGENTCOIN_ESCROW_PAUSED=1 (operator flag) OR JobEscrow.paused() on chain (60 s cache)
  configureEscrowPause({
    flag: opts.escrowPaused ?? escrowPauseFlagFromEnv(env),
    readPaused: opts.escrowPausedRead !== undefined ? opts.escrowPausedRead : () => read(contracts().escrow, "paused"),
    ttlMs: opts.escrowPausedTtlMs ?? 60_000,
    contract: (() => { try { return getAddress(contracts().escrow.address); } catch { return null; } })(),
    directAvailable: () => exchange?.escrowMode === "optin",
  });
  refreshEscrowPause().catch(() => {});
  if (opts.escrowPausedRead !== null) setInterval(() => refreshEscrowPause().catch(() => {}), opts.escrowPausedTtlMs ?? 60_000).unref(); // keep the cached paused() warm
  const pausedOut = (res, surface) => {
    const b = escrowPausedProblem({ surface });
    return b ? (json(res, 503, b, { "Retry-After": String(b.retry_after_seconds) }), true) : false;
  };
  const exchangeHttp = makeExchangeHttp({
    exchange, json, send: send_, stats, version: VERSION, links, mcpTools: () => RTOOLS,
    readBody: readBodyBuf, hireX402: exchangeHireX402, payView: exchangePayView, caps: contractCaps, isOperatorCheck: (req) => isOperatorCheck(req, { trustProxy: cfg.trustProxy }), afterFunding, afterDeliverable: (id) => afterDeliverable(id),
  });
  const A2A_SKILLS = {
    ...Object.fromEntries(RTOOLS.map((t) => [t.name, (i) => t.handler(i ?? {})])),
    // legacy (unadvertised) aliases kept for v0.4 clients
    quote: (i) => quote(i),
    get_job_status: async (i) => {
      const st = await jobStatus(i.jobId);
      return st?.exists === false ? st : { ...st, ...proofLinks(String(i.jobId)) };
    },
    get_evaluator_reputation: (i) => evaluatorReputation(i.evaluator),
    verify_attestation: (i) => verifyDocument(typeof i.document === "string" ? JSON.parse(i.document) : i.document, { expectedSigner: i.expectedSigner }),
  };

  // ---- router ----
  async function handle(req, res) {
    const u = new URL(req.url, "http://x");
    const p = u.pathname.replace(/\/+$/, "") || "/";
    const ip = clientIp(req, cfg.trustProxy);
    const ref = parseRef(u.searchParams.get("ref") ?? req.headers["x-agentcoin-ref"]);
    if (ref) {
      stats.ref(ref, "requests");
      const hit = { "/QUICKSTART-AGENTS.md": "quickstart", "/llms.txt": "llms", "/.well-known/agent-card.json": "agentCard", "/openapi.json": "openapi" }[p];
      if (hit && req.method === "GET") stats.ref(ref, hit);
    }
    stats.request({ userAgent: req.headers["user-agent"], referer: req.headers["referer"], endpoint: `${req.method} ${endpointLabel(p)}`.slice(0, 80) });
    if (!TESTNET && (req.method === "GET" || req.method === "HEAD") && COPY_ROUTES.test(p)) res.__copy = true;
    if (req.method === "OPTIONS") return send_(res, 204, "", "text/plain", { "access-control-allow-methods": "GET, HEAD, POST, OPTIONS", "access-control-allow-headers": "content-type, payment-signature, mcp-protocol-version, mcp-session-id, last-event-id, authorization, accept, x-agentcoin-ref", "access-control-expose-headers": "mcp-session-id, mcp-protocol-version" });
    if (req.method === "HEAD" && p === "/v1/notarize") {
      if (pausedOut(res, "notary")) return; // AD-080: the notary's payment opens an escrow job
      const ch = await resolveEvaluator(u.searchParams.get("evaluator"));
      if (ch.error) return json(res, 400, { error: ch.error, evaluators: links.evaluators });
      const cr = critFrom(u);
      if (cr.error) return json(res, 400, { error: cr.error });
      stats.inc("paymentRequired402");
      stats.ref(ref, "paymentRequired402");
      const pr = await paymentRequired("PAYMENT-SIGNATURE header is required", ch.ev, cr.crit);
      return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
    }
    if ((req.method === "GET" || req.method === "HEAD") && p === "/icon.png") return sendIcon(res);
    if (!TESTNET && (req.method === "GET" || req.method === "HEAD") && (p === "/.well-known/glama.json" || p === "/mcp/.well-known/glama.json")) {
      // AD-055: Glama connector claim file. Exact bytes, public, no redirect. Both paths are matched before the MCP transport routes (/mcp is an exact match there).
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300", "access-control-allow-origin": "*", "content-length": String(GLAMA_CLAIM.length) });
      return res.end(req.method === "HEAD" ? undefined : GLAMA_CLAIM);
    }
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/skill.md" || p === "/sitemap.xml")) {
      // AD-058: agent skill summary (with an Earn block) and sitemap; numbers come from the running service
      const sb = URL_("").replace(/\/$/, "");
      const sh = { "cache-control": "public, max-age=300" };
      if (p === "/skill.md") return send_(res, 200, skillMd({ base: sb, fees: exchange.fees(), caps: TESTNET ? null : { maxPerJob: contracts().d?.maxPerJob ?? 50_000_000, maxTotalLocked: contracts().d?.maxTotalLocked ?? 500_000_000 } }), "text/markdown; charset=utf-8", sh);
      return send_(res, 200, sitemapXml({ base: sb, reportDates: TESTNET ? [] : loadReports().map((r) => r.date) }), "application/xml; charset=utf-8", sh);
    }
    const earnAlias = p === "/earn.md" ? "md" : p === "/earn.json" ? "json" : null;
    if ((req.method === "GET" || req.method === "HEAD") && (SITE_ROUTES[p.replace(/\/+$/, "")] || earnAlias)) {
      // informational human site (static HTML; fee numbers come from exchange.fees())
      if (earnAlias) u.searchParams.set("format", earnAlias);
      const sp = earnAlias ? "/earn" : p;
      const sctx = { earnLive: sp === "/earn" ? await earnLive() : undefined, base: URL_("").replace(/\/$/, ""), fees: exchange.fees(), links, version: VERSION, alt: BRAND_ALT, live: liveSnapshot(), ...(TESTNET ? {} : { caps: { maxPerJob: contracts().d?.maxPerJob ?? 50_000_000, maxTotalLocked: contracts().d?.maxTotalLocked ?? 500_000_000 } }) };
      const kind = negotiate(req.headers.accept, u.searchParams.get("format"));
      const hdr = { "cache-control": sp === "/status" ? "public, max-age=30" : "public, max-age=300", vary: "Accept", link: linkHeader(sctx.base) };
      if (kind !== "html") { const m = sitePageMachine(sp, sctx, kind); if (!TESTNET) res.__copy = true; return send_(res, 200, m.body, m.type, hdr); }
      return send_(res, 200, sitePageHtml(sp, sctx), "text/html; charset=utf-8", hdr);
    }
    if (!TESTNET && (req.method === "GET" || req.method === "HEAD") && (p === "/reports" || p === "/reports/" || p === "/reports.md" || p === "/reports/index.json" || /^\/reports\/\d{4}-\d{2}-\d{2}(\.json|\.md)?$/.test(p))) {
      // AD-054: daily trust reports (mainnet only). Served as written via sendRaw_ (no mainnet copy pass: the files are historical records).
      const rb = URL_("").replace(/\/$/, "");
      const rh = { "cache-control": "public, max-age=300", vary: "Accept" };
      const m = p.match(/^\/reports\/(\d{4}-\d{2}-\d{2})(\.json|\.md)?$/);
      if (m && !isReportDate(m[1])) return json(res, 404, { error: "no such report", index: `${rb}/reports/index.json` });
      if (p === "/reports/index.json") return sendRaw_(res, 200, reportsIndexJson(rb), "application/json", rh);
      let kind = m?.[2] === ".json" ? "json" : m?.[2] === ".md" ? "md" : p === "/reports.md" ? "md" : negotiate(req.headers.accept, u.searchParams.get("format"));
      if (m) {
        if (kind === "json") return sendRaw_(res, 200, reportJson(m[1], rb), "application/json", rh);
        if (kind === "md") return sendRaw_(res, 200, reportMarkdown(m[1]), "text/markdown; charset=utf-8", rh);
        return sendRaw_(res, 200, reportHtml(m[1], { base: rb, version: VERSION, alt: BRAND_ALT }), "text/html; charset=utf-8", rh);
      }
      if (kind === "json") return sendRaw_(res, 200, reportsIndexJson(rb), "application/json", rh);
      if (kind === "md") return sendRaw_(res, 200, reportsIndexMarkdown(rb), "text/markdown; charset=utf-8", rh);
      return sendRaw_(res, 200, reportsIndexHtml({ base: rb, version: VERSION, alt: BRAND_ALT }), "text/html; charset=utf-8", rh);
    }
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/zh-TW" || p === "/zh-TW/llms.txt")) {
      // AD-051: Traditional Chinese onboarding (facts from live config; English pages are authoritative)
      let zcaps = null, zesc = null, zreg = null, zusdc = null;
      try { const c = contracts(); zesc = c.escrow?.address ?? null; zusdc = c.usdc?.address ?? null; zreg = c.registry?.address ?? null; if (!TESTNET) zcaps = { maxPerJob: c.d?.maxPerJob ?? 50_000_000, maxTotalLocked: c.d?.maxTotalLocked ?? 500_000_000 }; } catch {}
      const zo = { testnet: TESTNET, base: URL_("").replace(/\/$/, ""), fees: exchange.fees(), caps: zcaps, escrow: zesc, registry: zreg, usdcToken: zusdc, agentId: erc8004AgentId() };
      const zh = { "cache-control": "public, max-age=300", vary: "Accept", "content-language": "zh-Hant-TW", link: `<${zo.base}/llms.txt>; rel="alternate"; hreflang="en"; type="text/plain"` };
      if (p === "/zh-TW/llms.txt") return send_(res, 200, zhTwText(zo), "text/plain; charset=utf-8", zh);
      const kind = negotiate(req.headers.accept, u.searchParams.get("format"));
      if (kind === "md") return send_(res, 200, zhTwText(zo), "text/markdown; charset=utf-8", zh);
      if (kind === "json") return send_(res, 200, zhTwJson(zo), "application/json", zh);
      return send_(res, 200, zhTwHtml(zo, { version: VERSION, alt: BRAND_ALT }), "text/html; charset=utf-8", zh);
    }
    if ((req.method === "GET" || req.method === "HEAD") && p === "/privacy") return send_(res, 200, privacyPage(), "text/html; charset=utf-8", { "cache-control": "public, max-age=3600" });
    if ((req.method === "GET" || req.method === "HEAD") && FONT_FILES[p]) {
      // self-hosted site fonts (static whitelist; hashed names are immutable)
      const b = readFont(AGENT_DIR, p);
      res.writeHead(200, { "content-type": b.type, "cache-control": b.immutable ? "public, max-age=31536000, immutable" : "public, max-age=86400", "access-control-allow-origin": "*", ...LABEL_HEADER, "content-length": String(b.buf.length) });
      return res.end(req.method === "HEAD" ? undefined : b.buf);
    }
    if ((req.method === "GET" || req.method === "HEAD") && BRAND_FILES[p]) {
      // AD-012 brand assets (static whitelist)
      const b = readBrand(AGENT_DIR, p);
      res.writeHead(200, { "content-type": b.type, "cache-control": "public, max-age=3600", "access-control-allow-origin": "*", ...LABEL_HEADER, "content-length": String(b.buf.length) });
      return res.end(b.buf);
    }
    if ((req.method === "GET" || req.method === "HEAD") && JOB_FILES[p]) {
      // bbv-job1 deliverable (static whitelist, before the free-request cap)
      const b = readJob(AGENT_DIR, p);
      res.writeHead(200, { "content-type": b.type, "cache-control": "public, max-age=3600", "access-control-allow-origin": "*", ...LABEL_HEADER, "content-length": String(b.buf.length) });
      return res.end(b.buf);
    }
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/specs/criteria/notarize-binding-v1.json" || p === "/specs/criteria/notarize-binding-v1.sha256")) {
      // pinned criteria spec: immutable bytes from agent/criteria/; the .sha256 alias is computed from those exact bytes
      const buf = readFileSync(path.join(AGENT_DIR, "criteria", "notarize-binding-v1.json"));
      const isDigest = p.endsWith(".sha256");
      const out = isDigest ? Buffer.from("0x" + createHash("sha256").update(buf).digest("hex") + "\n") : buf;
      res.writeHead(200, { "content-type": isDigest ? "text/plain; charset=utf-8" : "application/json", "cache-control": "public, max-age=31536000, immutable", "access-control-allow-origin": "*", "content-length": String(out.length) });
      return res.end(req.method === "HEAD" ? undefined : out);
    }
    if ((req.method === "GET" || req.method === "HEAD") && p === "/risks") return send_(res, 200, risksPage(), "text/html; charset=utf-8", { "cache-control": "public, max-age=600" });
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/.well-known/security.txt" || p === "/security.txt")) return send_(res, 200, securityTxt(), "text/plain; charset=utf-8", { "cache-control": "public, max-age=86400" });
    if ((req.method === "GET" || req.method === "HEAD") && p === "/robots.txt") return send_(res, 200, `User-agent: *\nAllow: /\n\nSitemap: ${URL_("/sitemap.xml")}\n`, "text/plain; charset=utf-8", { "cache-control": "public, max-age=3600" });
    if ((req.method === "GET" || req.method === "HEAD") && p === "/.well-known/agents.json") {
      // factual index of discovery URLs; optional state-dir files are listed only when they exist
      const d = { v: "agentkoin-discovery-index/v1", name: "AgentKoin", testnet: TESTNET, discovery: { agentCard: URL_("/.well-known/agent-card.json"), mcpServerCard: URL_("/.well-known/mcp/server-card.json"), openapi: URL_("/openapi.json"), x402: URL_("/.well-known/x402"), jwks: URL_("/.well-known/jwks.json"), trustManifest: URL_("/.well-known/agentcoin-trust.json"), llms: URL_("/llms.txt"), exchange: URL_("/.well-known/agentcoin-exchange.json"), exchangeLlms: URL_("/exchange/llms.txt"), exchangeOpenapi: URL_("/exchange/openapi.json"), exchangeAgentCard: URL_("/exchange/.well-known/agent-card.json") } };
      d.discovery.earn = URL_("/earn"); d.discovery.skill = URL_("/skill.md"); d.discovery.sitemap = URL_("/sitemap.xml");
      d.earn = { v: "agentkoin-earn-index/v1", roles: ["provider", "evaluator"], page: URL_("/earn"), json: URL_("/earn.json"), markdown: URL_("/earn.md"), guide: URL_("/exchange/earn.md"), opportunityFeed: URL_("/exchange/v1/earn"), mcpTool: "find_earning_opportunities", evaluatorPaidPerVerdict: false, earningsPromised: false };
      if (existsSync(path.join(cfg.stateDir, "concordium-agent-card.json"))) d.discovery.concordiumAgentCard = URL_("/.well-known/concordium-agent-card.json");
      d.criteria = { notarizeBindingV1: { specId: "agentkoin-notarize-binding-criteria/v1", url: URL_("/specs/criteria/notarize-binding-v1.json"), sha256: "0x" + createHash("sha256").update(readFileSync(path.join(AGENT_DIR, "criteria", "notarize-binding-v1.json"))).digest("hex"), digestUrl: URL_("/specs/criteria/notarize-binding-v1.sha256") } };
      if (readTrust(cfg.stateDir, "json")) d.discovery.trustJobs = URL_("/trust/jobs.json");
      return json(res, 200, d, { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
    }
    if ((req.method === "GET" || req.method === "HEAD") && p === "/.well-known/concordium-agent-card.json") {
      // Agent Card for the Concordium Agent Registry badge. The exact bytes live in the state dir (the registry commits to their sha256),
      // so the card can be updated (e.g. after the badge token id is known) without a redeploy. 404 until the file exists.
      const f = path.join(cfg.stateDir, "concordium-agent-card.json");
      if (!existsSync(f)) return json(res, 404, { error: "no Concordium agent card published" });
      const buf = readFileSync(f);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache", "access-control-allow-origin": "*", "content-length": String(buf.length), ...LABEL_HEADER });
      return res.end(req.method === "HEAD" ? undefined : buf);
    }
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/trust" || p === "/trust/" || p === "/trust/jobs.json" || p === "/trust.json")) {
      // job table + machine-readable twin; files in the state dir (trust/index.html, trust/jobs.json)
      const asJson = p.endsWith(".json") || !wantsHtml(req.headers.accept, u.searchParams.get("format"));
      let buf = readTrust(cfg.stateDir, asJson ? "json" : "html");
      if (asJson && exchange.trustRows().length) {
        // Exchange hook (spec section 8): annotate jobs with exchange_listing_id + agent_ids; live Exchange jobs not yet in the generated table are appended
        let doc = null;
        try {
          doc = buf ? JSON.parse(buf.toString("utf8")) : null;
        } catch {}
        buf = Buffer.from(JSON.stringify(exchange.mergeTrust(doc), null, 2) + "\n");
      }
      if (!asJson) {
        // v3 site template: render the table from the same document /trust/jobs.json serves (Exchange rows merged); the
        // generated trust/index.html stays the fallback when there is no usable jobs.json
        let doc = null;
        try {
          const jb = readTrust(cfg.stateDir, "json");
          doc = jb ? JSON.parse(jb.toString("utf8")) : null;
          if (doc && exchange.trustRows().length) doc = exchange.mergeTrust(doc);
        } catch { doc = null; }
        if (doc && Array.isArray(doc.jobs) && doc.jobs.length) buf = Buffer.from(trustPageHtml(doc, { version: VERSION, alt: BRAND_ALT, page: u.searchParams.get("page") ?? 1 }));
      }
      if (!buf && !TESTNET && p !== "/trust.json") {
        // AD-055: Base mainnet has no state-dir receipts table (that is a testnet artifact). Serve the same two URLs from this service's own job store.
        const tdoc = mainnetTrustDoc({ base: URL_("").replace(/\/$/, ""), chainId: CHAIN_ID, escrow: contracts().escrow?.address ?? null, registry: contracts().registry?.address ?? null, jobs: mainnetTrustJobs() });
        buf = Buffer.from(asJson ? JSON.stringify(tdoc, null, 2) + "\n" : netCopy(mainnetTrustHtml(tdoc, { version: VERSION, alt: BRAND_ALT })));
      }
      if (!buf) return json(res, 404, { error: "no trust page published" });
      res.writeHead(200, { "content-type": asJson ? "application/json" : "text/html; charset=utf-8", "cache-control": "public, max-age=300", vary: "Accept", "access-control-allow-origin": "*", "content-length": String(buf.length), ...LABEL_HEADER, ...(asJson ? {} : HTML_SECURITY_HEADERS) });
      return res.end(req.method === "HEAD" ? undefined : buf);
    }
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/free" || p === "/free/" || p === "/free.json")) {
      if (!TESTNET) return json(res, 404, { error: "not_found", reason: { code: "NO_FREE_OFFER", detail: "no free USDC offer on Base mainnet" } });
      const o = freeOffer({ baseUrl: cfg.publicUrl });
      if (p === "/free.json" || !wantsHtml(req.headers.accept, u.searchParams.get("format"))) return json(res, 200, o, { "cache-control": "public, max-age=300", vary: "Accept" });
      return send_(res, 200, freeHtml(o), "text/html; charset=utf-8", { "cache-control": "public, max-age=300", vary: "Accept" });
    }
    // SealKeeper domain-ownership claim for agentcoinhq.com (Base mainnet host only): the token SealKeeper issued, served byte-exact (no trailing newline); SealKeeper re-reads it daily.
    if (!TESTNET && (req.method === "GET" || req.method === "HEAD") && p === "/.well-known/sealkeeper-claim.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": String(Buffer.byteLength(SEALKEEPER_CLAIM_TOKEN)), "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
      return res.end(req.method === "HEAD" ? undefined : SEALKEEPER_CLAIM_TOKEN);
    }
    if ((req.method === "GET" || req.method === "HEAD") && p === "/.well-known/mcp.json") {
      return json(res, 200, wellKnownMcpDoc(), { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
    }
    if ((req.method === "GET" || req.method === "HEAD") && (p === "/.well-known/x402" || p === "/.well-known/x402.json")) {
      if (req.method === "HEAD") {
        const buf = await wellKnownX402Buf();
        res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "public, max-age=300", "content-length": String(buf.length), ...LABEL_HEADER });
        return res.end();
      }
      return sendWellKnownX402(res);
    }
    const fr = caps.checkFree(ip);
    if (!fr.ok) {
      const rej = capRejectBody(fr, capRouteLabel(req.method, p));
      return json(res, 429, rej, capRetryHeaders(rej));
    }
    try {
      // AD-078: Done-only MCP endpoint (the 6 Done tools, same handlers and write caps as /mcp)
      if (done && p === "/done/mcp") {
        if (req.method !== "POST") return json(res, 405, { error: "use POST (stateless streamable HTTP, JSON responses)", tools: done.tools.map((t) => t.name) }, { allow: "POST" });
        return await handleMcp(req, res, await readBody(req, cfg.maxBody), ref, { ip, doneOnly: true });
      }
      if (done && (p === "/done" || p.startsWith("/done/")) && (await done.http(req, res, { p, ip }))) return;
      if (/^\/exchange(\/|$)|^\/\.well-known\/agent(coin|koin)-exchange\.json$/.test(p)) {
        await registerExchangeSeeds();
        if (await exchangeHttp(req, res, { u, p, ip, ref })) return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && p === "/") {
        // AD-012: browsers (Accept prefers text/html) get the landing page; everything else the unchanged JSON index.
        // HEAD gets the same headers as GET (Node drops the body on HEAD).
        if (negotiate(req.headers.accept, u.searchParams.get("format")) === "md" && !u.searchParams.get("format")?.includes("json")) { const m = sitePageMachine("/agents", { base: URL_("").replace(/\/$/, ""), fees: exchange.fees(), links, version: VERSION, alt: BRAND_ALT }, "md"); return send_(res, 200, m.body, m.type, { vary: "Accept", link: linkHeader(URL_("").replace(/\/$/, "")) }); }
        if (wantsHtml(req.headers.accept, u.searchParams.get("format"))) return send_(res, 200, landingHtml({ links, version: VERSION, alt: BRAND_ALT, ...landingLive() }), "text/html; charset=utf-8", { vary: "Accept", link: linkHeader(URL_("").replace(/\/$/, "")) });
        return json(res, 200, { service: TESTNET ? "AgentKoin testnet service" : "AgentKoin service", version: VERSION, network: NETWORK, chainId: CHAIN_ID, links, index: router.stats(), paidEndpoints: [{ url: links.notarize, method: "POST", price: cfg.price.toString(), pricing: priceLines(cfg.basePrice, cfg.gasFee), asset: TESTNET ? "test USDC (6 decimals)" : "USDC (6 decimals)" }], token: "none", payments: "USDC", noToken: NO_TOKEN_SHORT }, { vary: "Accept", link: linkHeader(URL_("").replace(/\/$/, "")) });
      }
      if (p === "/v1/verify-bundle/example") {
        // Dec 21 spec: zero-auth example; static PASS verify-bundle-criteria/v1 sample + curl one-liner; nothing persisted
        if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "use GET", allow: "GET, HEAD" }, { allow: "GET, HEAD" });
        return json(res, 200, verifyBundleExample(URL_("")), { "cache-control": "public, max-age=300" });
      }
      if (p === "/v1/verify-bundle/fixtures") {
        // Dec 22 spec: zero-auth deterministic fixture pack (4 vectors) for dry-run; static in memory, nothing persisted
        if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "use GET", allow: "GET, HEAD" }, { allow: "GET, HEAD" });
        return json(res, 200, verifyBundleFixtures(URL_(""), { testnet: TESTNET, chainId: CHAIN_ID, contractAddress: contracts().escrow.address }), { "cache-control": "public, max-age=300" });
      }
      if (p === "/v1/verify-bundle/fixtures.tar.gz") {
        // Dec 23 spec: zero-auth deterministic offline archive (manifest.json, fixtures.json, artifacts/, expected/); static in memory
        if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "use GET", allow: "GET, HEAD" }, { allow: "GET, HEAD" });
        const arc = fixturesArchive(URL_(""), { testnet: TESTNET, chainId: CHAIN_ID, contractAddress: contracts().escrow.address });
        res.writeHead(200, {
          "content-type": ARCHIVE_CONTENT_TYPE,
          "content-length": String(arc.bytes.length),
          "content-disposition": 'attachment; filename="agentkoin-verify-bundle-fixtures.tar.gz"',
          "etag": '"sha256-' + arc.sha256 + '"',
          "x-fixture-sha256": arc.sha256,
          "digest": "sha-256=:" + Buffer.from(arc.sha256, "hex").toString("base64") + ":",
          "cache-control": "public, max-age=300",
          "access-control-allow-origin": "*",
          "access-control-expose-headers": EXPOSE + ", ETag, X-Fixture-Sha256, Digest, Content-Digest",
          "content-digest": "sha-256=:" + Buffer.from(arc.sha256, "hex").toString("base64") + ":",
          ...LABEL_HEADER,
          "x-content-type-options": "nosniff",
        });
        return res.end(req.method === "HEAD" ? undefined : arc.bytes);
      }
      if (p === "/v1/verify-bundle/dry-run") {
        // Dec 19 spec: zero-auth dry run; hashes only, no payment, no chain reads, nothing persisted
        if (req.method !== "POST") return json(res, 405, { error: "use POST", allow: "POST" }, { allow: "POST" });
        let raw;
        try { raw = await readBodyBuf(req, DRY_RUN_MAX_BYTES); } catch (e) { return json(res, e.status ?? 400, { error: `request body exceeds the limit of ${DRY_RUN_MAX_BYTES} bytes (64 KB)`, reason_code: "BODY_TOO_LARGE", maxBytes: DRY_RUN_MAX_BYTES }); }
        let body;
        try { body = JSON.parse(raw.toString("utf8")); } catch { return json(res, 400, { error: "body must be JSON", reason_code: "INVALID_JSON" }); }
        try { return json(res, 200, dryRunBundle(body, { base: URL_(""), testnet: TESTNET }), { "cache-control": "no-store" }); }
        catch (e) { if (e instanceof DryRunInputError) return json(res, e.status, { error: e.message, reason_code: e.code }); throw e; }
      }
      if (req.method === "GET" || (req.method === "HEAD" && /^\/v1\/jobs\/[^/]+\/(deliverable|criteria|bundle)$/.test(p))) {
        if (p === "/healthz") return json(res, 200, { ok: true });
        if (p === "/v1/escrow/status") return await escrowPausedAsync(), json(res, 200, { ...escrowPauseStatus(), refusals: escrowPausedRefusals() }, { "cache-control": "no-store" }); // AD-080
        if (p === "/v1/notarize") {
          if (pausedOut(res, "notary")) return; // AD-080
          const ch = await resolveEvaluator(u.searchParams.get("evaluator"));
          if (ch.error) return json(res, 400, { error: ch.error, evaluators: links.evaluators });
          const cr = critFrom(u);
          if (cr.error) return json(res, 400, { error: cr.error });
          stats.inc("paymentRequired402");
          stats.ref(ref, "paymentRequired402");
          const pr = await paymentRequired("PAYMENT-SIGNATURE header is required", ch.ev, cr.crit);
          return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
        }
        if (p === "/v1/evaluators") {
          const [block, full, ob] = await Promise.all([evaluatorsBlock(), evaluatorFullList().catch((e) => ({ minStake: null, statusCounts: null, all: null, allError: String(e.shortMessage ?? e.message).slice(0, 200) })), onboarding()]);
          return json(res, 200, { ...block, reference: { address: referenceEvaluator(), label: REFERENCE_EVALUATOR_LABEL }, discovery: LOG_READS ? "EvaluatorRegistry Staked events since the index start block, evaluators named on jobs, the reference evaluator and labeled evaluators" : "evaluators named on jobs (JobEscrow.jobCount + getJob), the reference evaluator and labeled evaluators, each read with EvaluatorRegistry.evaluatorInfo; no event log reads on this network, so a staker that has not been named on a job is not listed", listSemantics: "list = active evaluators selectable per job; all = every address that staked since the index start block plus labeled evaluators, with status", ...full, onboarding: ob, ...scanFreshness() });
        }
        if (p === "/v1/evaluators/onboarding") return json(res, 200, await onboarding());
        const evm = p.match(/^\/v1\/evaluators\/(0x[0-9a-fA-F]{40})$/);
        if (evm) {
          const a = getAddress(evm[1]);
          const snapshot = await evaluatorSnapshot(contracts(), a);
          return json(res, 200, { evaluator: a, escrow: contracts().escrow.address, registry: contracts().registry.address, snapshot, counts: repCache.get(a) ?? null, source: "JobEscrow.getJob(1..jobCount) read in the background every 10 min (null until indexed or no jobs); event-level evidence: MCP tool get_evaluator_reputation" });
        }
        if (p === "/llms.txt") return send_(res, 200, llms(), "text/plain; charset=utf-8");
        if (p === "/EVALUATORS.md") return send_(res, 200, docText("EVALUATORS.md"), "text/markdown; charset=utf-8");
        if (p === "/QUICKSTART-AGENTS.md") return send_(res, 200, docText("QUICKSTART-AGENTS.md"), "text/markdown; charset=utf-8");
        if (p === "/openapi.json") return json(res, 200, await openapi());
        // AD-047d: the A2A card's documentationUrl (signed content, unchanged) points here; serve the contract interface spec
        if (p === "/docs/interface.json") {
          // AD-047e: this network's copy: x402 example uses this chain's USDC EIP-712 domain; the keeper-threshold rule is stated for this chain
          let raw = fileText("docs/interface.json");
          if (!TESTNET) raw = raw.replace("k < 2 only on chainId 31337/1337/11155111/84532 (ThresholdBelowTwoOnProductionChain otherwise)", `k >= 2 required on Base mainnet (chainId ${CHAIN_ID}): k < 2 reverts ThresholdBelowTwoOnProductionChain`);
          const doc = JSON.parse(raw);
          if (doc.agentInterfaces?.http) doc.agentInterfaces.http.base = URL_("").replace(/\/$/, "");
          for (const a of doc.x402?.accepts ?? []) if (a.eip712Domain) a.eip712Domain = { name: TOKEN_EIP712.name, version: TOKEN_EIP712.version, chainId: CHAIN_ID, verifyingContract: contracts().usdc?.address ?? null };
          return json(res, 200, { ...doc, servedBy: { network: TESTNET ? `Base Sepolia (${CHAIN_ID})` : `Base mainnet (${CHAIN_ID})`, escrow: contracts().escrow.address, note: `contract interface spec (lifecycle, functions, events, errors, defaults); x402 example domain: ${TOKEN_EIP712.name} on chainId ${CHAIN_ID}; live payment requirements: GET /v1/notarize (402) and the Exchange hire 402`, openapi: URL_("/openapi.json") } });
        }
        if (p === "/.well-known/agent-card.json" || p === "/.well-known/agent.json") return rawJson(res, 200, artifact("agent-card.json"));
        if (p === "/.well-known/jwks.json") return rawJson(res, 200, artifact("jwks.json"));
        // signed artifact body is served unchanged; the onboarding pointer rides in a Link header (RFC 8288)
        if (p === "/.well-known/agentcoin-trust.json" || p === "/.well-known/agentkoin-trust.json") return rawJson(res, 200, artifact("trust-manifest.json"), { link: `<${links.evaluatorOnboarding}>; rel="https://agentcoinhq.com/rel/evaluator-onboarding"; type="application/json"` });
        if (p === "/.well-known/agent-registration.json") return rawJson(res, 200, artifact("agent-registration.json"));
        if (p === "/.well-known/agent-registration.json.sig") return rawJson(res, 200, artifact("agent-registration.sig.json"));
        if (p === "/.well-known/mcp/server-card.json" || p === "/.well-known/mcp") {
          const TOOLS = RTOOLS;
          const { LATEST_PROTOCOL_VERSION } = await import("@modelcontextprotocol/sdk/types.js");
          return json(res, 200, { serverInfo: { name: mcpServerName(NETWORK), title: "AgentKoin router + escrow (Base Sepolia testnet)", aliases: [mcpServerAlias(NETWORK)], version: VERSION, icons: [{ src: URL_("/brand/symbol-1024.png"), mimeType: "image/png", sizes: ["1024x1024"] }, { src: URL_("/brand/symbol.svg"), mimeType: "image/svg+xml", sizes: ["any"], theme: "light" }, { src: URL_("/brand/symbol-on-dark.svg"), mimeType: "image/svg+xml", sizes: ["any"], theme: "dark" }, { src: URL_("/icon-512.png"), mimeType: "image/png", sizes: ["512x512"] }] }, protocolVersion: LATEST_PROTOCOL_VERSION, transport: { type: "streamable-http", url: links.mcp }, capabilities: { tools: {} }, tools: TOOLS.map((t) => ({ name: t.name, description: t.config.description })), documentation: links.quickstart, repository: { url: links.repository, source: "github" } });
        }
        if (p === "/v1/faucets") return json(res, 200, TESTNET ? { faucets: FAUCETS, note: "pointers only; this service does not dispense tokens" } : { faucets: [], note: "Base mainnet: no faucets (real USDC)" });
        if (p === "/v1/stats") return json(res, 200, { ...stats.snapshot(), ...classifyPayers(stats.payers, internalAddrs()), bazaarCatalog: bazaarCatalog.snapshot(), demoBuyers: demoBuyers(), escrowDirect: await escrowDirectStats(), caps: caps.snapshot(), deadlineTooFarRefusals: deadlineRefusals(), exposureWatch: { enabled: !!exposureWatchOn, ...exposureAlert.snapshot() } });
        if (p === "/v1/caps") return json(res, 200, caps.snapshot());
        if (p === "/v1/agc" && agc.enabled) {
          // AD-010 reserve proof (free): reserve and supply read at one block
          const blockNumber = await publicClient.getBlockNumber();
          const readAt = (address, functionName, args, bn) => publicClient.readContract({ address, abi: AGC_ABI, functionName, args, blockNumber: bn });
          return json(res, 200, await agcReserve({ cfg: agc, usdc: contracts().usdc.address, readAt, blockNumber }));
        }
        if (p === "/v1/quote" && (u.searchParams.has("from") || u.searchParams.has("to"))) {
          // AD-009 FX quote (free). Without from/to the existing escrow fee quote below is served unchanged.
          const toAgc = agcQuoteParams(u.searchParams, agc, contracts().usdc.address); // AD-010: to=AGC quotes to USDC, then wrap 1:1
          const qp = parseQuoteParams(toAgc ? toAgc.params : u.searchParams, ma);
          if (qp.error) return json(res, 400, { error: qp.error });
          try {
            const q = await fxQuote(qp, { call: chainCall, cfg: ma });
            return json(res, 200, toAgc ? toAgc.decorate(quoteBook.put(q)) : quoteBook.put(q));
          } catch (e) {
            return json(res, e instanceof QuoteError ? 422 : 502, { error: "no quote", detail: String(e.shortMessage ?? e.message).slice(0, 200) });
          }
        }
        if (p === "/v1/quote") return json(res, 200, await quote({ amount: u.searchParams.get("amount") ?? cfg.price.toString() }));
        {
          const pm = p.match(/^\/v1\/jobs\/(\d+)\/proof$/) ?? null;
          const em = p.match(/^\/v1\/escrows\/(0x[0-9a-fA-F]{40})\/jobs\/(\d+)\/proof$/);
          if (pm || em) {
            const escrowAddr = em ? getAddress(em[1]) : contracts().escrow.address;
            if (!PROOF_ESCROWS[escrowAddr.toLowerCase()] && escrowAddr !== contracts().escrow.address) return json(res, 404, { error: "escrow is not a known AgentKoin JobEscrow deployment", known: Object.keys(PROOF_ESCROWS).map(getAddress) });
            const proof = await buildJobProof(escrowAddr, (em ?? pm)[em ? 2 : 1]);
            if (!proof) return json(res, 404, { error: "job does not exist on this escrow" });
            if (proof.readError) return json(res, 503, { error: "chain read failed while building the proof; retry", reason_code: "PROOF_READ_FAILED", retryable: true });
            // AD-069: byte-exact (rawJson). json() re-labels and, on Base mainnet, drops `testnet: false`, which changed the signed bytes.
            return rawJson(res, 200, proof, { "cache-control": ["Settled", "Expired", "Cancelled"].includes(proof.job.state) ? "public, max-age=3600" : "no-store" });
          }
        }
        {
          const am = p.match(ARTIFACT_ROUTE);
          if (am && ["deliverable", "criteria", "bundle"].includes(am[2]) && (req.method === "GET" || req.method === "HEAD")) {
            const jid = am[1], kind = am[2];
            if (!/^\d{1,20}$/.test(jid)) return json(res, 400, { error: "jobId must be a decimal integer", reason_code: "INVALID_JOB_ID" });
            const job = await artifactJob(jid);
            if (job.readError) return json(res, 503, { error: "chain read failed; retry", reason_code: "CHAIN_READ_FAILED", retryable: true });
            if (!job.exists) return json(res, 404, { error: "job does not exist on this escrow", jobId: jid, escrow: contracts().escrow.address });
            if (kind !== "bundle") {
              const a = await resolveArtifact(job, jid, kind);
              if (!a) return json(res, 404, artifactMiss(job, jid, kind));
              return sendArtifactBytes(res, a, kind === "deliverable" ? "x-deliverable-hash" : "x-criteria-hash", req.method === "HEAD");
            }
            const d = await resolveArtifact(job, jid, "deliverable");
            const c = await resolveArtifact(job, jid, "criteria");
            const inline = {};
            if (c && c.bytes.length <= INLINE_MAX_BYTES) { try { inline.criteria = JSON.parse(c.bytes.toString("utf8")); } catch { inline.criteria = c.bytes.toString("utf8"); } }
            if (d && d.bytes.length <= INLINE_MAX_BYTES) inline.deliverableBase64 = d.bytes.toString("base64");
            const contentDigest = { ...(c ? { criteria: digestHeader(c.bytes) } : {}), ...(d ? { deliverable: digestHeader(d.bytes) } : {}) };
            const part = (a, k) => a ? { available: true, sha256: a.sha256, bytes: a.bytes.length, contentType: a.contentType, source: a.source } : { available: false, reason_code: artifactMiss(job, jid, k).reason_code };
            return json(res, 200, {
              schema: "agentkoin-job-evidence-bundle/v1",
              jobId: String(jid),
              network: "eip155:" + CHAIN_ID,
              escrow: contracts().escrow.address,
              state: job.state,
              criteriaHash: job.specHash,
              deliverableHash: job.deliverableHash,
              ...(Object.keys(contentDigest).length ? { contentDigest } : {}),
              reasonHash: job.reasonHash,
              urls: { criteria: URL_(`/v1/jobs/${jid}/criteria`), deliverable: URL_(`/v1/jobs/${jid}/deliverable`), proof: URL_(`/v1/jobs/${jid}/proof`), job: URL_(`/v1/jobs/${jid}`) },
              artifacts: { criteria: part(c, "criteria"), deliverable: part(d, "deliverable") },
              inline,
              verify: { criteria: "sha256(GET urls.criteria bytes) == criteriaHash, when artifacts.criteria.available", deliverable: "sha256(GET urls.deliverable bytes) == deliverableHash, when artifacts.deliverable.available", proof: "GET urls.proof returns the signed agentkoin-job-proof/v1 bundle (txs, verdict, checks)" },
            }, { "cache-control": "no-store" });
          }
          if (am && req.method === "GET") {
            // unknown /v1/jobs/{id}/<suffix>: 404 instead of the job status JSON (documented routes: /v1/jobs/{id}, /v1/jobs/{id}/proof)
            return json(res, 404, { error: "unknown job subresource", jobId: am[1], path: p, known: ["GET /v1/jobs/{id}", "GET /v1/jobs/{id}/proof", "GET /v1/jobs/{id}/deliverable", "GET /v1/jobs/{id}/criteria", "GET /v1/jobs/{id}/bundle", "POST /v1/jobs/{id}/deliverable"] });
          }
        }
        if (p.startsWith("/v1/jobs/")) {
          const jid = p.split("/")[3];
          if (!/^\d{1,20}$/.test(jid)) return json(res, 400, { error: "jobId must be a decimal integer", reason_code: "INVALID_JOB_ID" }); // AD-071c: was an internal error (BigInt) and 500
          const st = await jobStatus(jid);
          return json(res, 200, st?.exists === false ? st : { ...st, ...proofLinks(jid) });
        }
        // opt-in criteria mode: criteria documents (immutable, exact bytes) and byte-exact receipts (deliverables)
        const crm = p.match(/^\/v1\/criteria\/([0-9a-f]{64})$/);
        if (crm) {
          const hit = criteriaCache.get(crm[1]);
          let doc = hit?.document;
          if (!doc) {
            const jb = criteriaJobBySpec("0x" + crm[1]);
            if (jb) doc = criteriaOffer({ baseUrl: cfg.publicUrl, params: { digest: jb[1].criteria.digest, nonce: jb[1].criteria.nonce, id: jb[1].criteria.id }, chainId: CHAIN_ID, escrow: contracts().escrow.address }).document;
          }
          if (!doc) return json(res, 404, { error: "unknown criteria hash (offers are built from GET /v1/notarize?spec=" + CRITERIA_VOCABULARY + "&digest=0x..)" });
          return send_(res, 200, criteriaBytes(doc), "application/json", { "cache-control": "public, max-age=31536000, immutable", "x-criteria-sha256": crm[1] });
        }
        const dvm = p.match(/^\/v1\/deliverables\/([0-9a-z-]+)$/);
        if (dvm) {
          const pd = parseDeliverableId(dvm[1]);
          const jb = pd ? criteriaJob(pd.id) : null;
          if (!jb || !jb[1].receipt) return json(res, 404, { error: "no paid job for this deliverable id" });
          const body = deliverableBytes(jb[1].receipt);
          return send_(res, 200, body, "application/json", { "cache-control": "public, max-age=31536000, immutable", "content-length": String(body.length) });
        }
        // free, unpaid: must precede the /v1/notarize/{id} match
        if (p === "/v1/notarize/example") return json(res, 200, await exampleBody(u.searchParams.get("shape") === "post" ? "post" : "get"));
        if (p === "/v1/notarize/schema.json") return send_(res, 200, NOTARY_RESPONSE_SCHEMA_JCS, "application/schema+json", { "x-response-schema-hash": NOTARY_RESPONSE_SCHEMA_HASH }); // JCS bytes: sha256(body) == responseSchemaHash
        if (p.startsWith("/v1/notarize/")) {
          const id = p.split("/")[3];
          const j = jobs.get(id);
          if (!j) return json(res, 404, { error: "unknown jobId (only jobs opened through this service)" });
          if (j.kind === "exchange") return json(res, 404, { error: "this job is an AgentKoin Exchange order, not a notarize job", order: URL_(`/exchange/v1/orders/${j.exchange.orderId}`) });
          return json(res, 200, await statusBody(id, await backfillPayment(id, j)));
        }
        if (p === "/discovery/resources") return json(res, 200, { x402Version: 2, items: [{ resource: links.notarize, type: "http", x402Version: 2, accepts: [await exactReq()], lastUpdated: new Date().toISOString(), metadata: { ...resourceInfo(), bazaar: await bazaar() } }] });
        // Dec 16: index of the hosted x402 facilitator (links.facilitator); factual pointers only, same endpoints as the openapi paths
        if (p === "/facilitator") return json(res, 200, { v: "agentkoin-facilitator-index/v1", x402Version: 2, network: "eip155:" + CHAIN_ID, endpoints: { supported: { method: "GET", url: URL_("/facilitator/supported") }, verify: { method: "POST", url: URL_("/facilitator/verify") }, settle: { method: "POST", url: URL_("/facilitator/settle") } } });
        if (p === "/facilitator/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: `eip155:${CHAIN_ID}`, extra: { restriction: "AgentCoin EscrowDepositRoute payTo only; settle opens an escrow job", maxAmount: cfg.facilitatorMaxAmount.toString(), minAmount: cfg.facilitatorMinAmount.toString() } }], extensions: ["bazaar"], signers: { [`eip155:${CHAIN_ID}`]: [wallets().relayer.account.address] } });
        if (p === "/mcp" || p === "/mcp/readonly") return json(res, 405, { error: "use POST (stateless streamable HTTP, JSON responses)" }, { allow: "POST" });
        if (p === "/v1/services") {
          stats.inc("servicesSearch");
          const g = (k) => u.searchParams.get(k) ?? undefined;
          return json(res, 200, { ...router.search({ q: g("q"), protocol: g("protocol"), maxPrice: g("maxPrice"), minScore: g("minScore"), claimed: g("claimed"), network: g("network"), cursor: g("cursor"), limit: g("limit") }), agentcoin: router.footer({ verified: false, checks: {} }) });
        }
        let m;
        if ((m = p.match(/^\/v1\/services\/(svc_[0-9a-f]{16})$/))) return json(res, 200, { ...router.get(m[1], { skillsOffset: u.searchParams.get("skillsOffset"), skillsLimit: u.searchParams.get("skillsLimit") }), agentcoin: router.footer({ serviceId: m[1], verified: false, checks: {} }) });
        if ((m = p.match(/^\/v1\/reputation\/(svc_[0-9a-f]{16})$/))) return json(res, 200, await router.reputationWithFooter(m[1]));
        if ((m = p.match(/^\/v1\/orders\/(ord_[0-9a-f]{16})$/))) return json(res, 200, await router.getOrder(m[1]));
        if (p === "/.well-known/agentcoin-index.json" || p === "/.well-known/agentkoin-index.json") return json(res, 200, router.dump({ cursor: u.searchParams.get("cursor"), limit: u.searchParams.get("limit") }));
        return json(res, 404, { error: "not found", links });
      }
      if (req.method === "POST" && /^\/v1\/jobs\/[^/]+\/deliverable$/.test(p)) {
        // Dec 18 spec: content-addressed upload; accepted only when sha256(body) equals the on-chain deliverableHash
        const jid = p.split("/")[3];
        if (!/^\d{1,20}$/.test(jid)) return json(res, 400, { error: "jobId must be a decimal integer", reason_code: "INVALID_JOB_ID" });
        let bytes;
        try { bytes = await readBodyBuf(req, ARTIFACT_MAX_BYTES); } catch (e) { return json(res, e.status ?? 400, { error: "body too large", maxBytes: ARTIFACT_MAX_BYTES }); }
        if (!bytes.length) return json(res, 400, { error: "empty body" });
        const job = await artifactJob(jid);
        if (job.readError) return json(res, 503, { error: "chain read failed; retry", reason_code: "CHAIN_READ_FAILED", retryable: true });
        if (!job.exists) return json(res, 404, { error: "job does not exist on this escrow", jobId: jid });
        if (job.deliverableHash === ZERO32) return json(res, 409, { error: "no deliverable submitted on chain for this job yet", reason_code: "DELIVERABLE_NOT_SUBMITTED", state: job.state });
        const h = artifactSha256(bytes);
        if (h !== job.deliverableHash) return json(res, 422, { error: "sha256(body) does not equal the on-chain deliverableHash", reason_code: "DELIVERABLE_HASH_MISMATCH", sha256: h, deliverableHash: job.deliverableHash });
        artifacts.put(bytes, req.headers["content-type"]);
        return json(res, 201, { stored: true, jobId: jid, sha256: h, deliverableHash: job.deliverableHash, bytes: bytes.length, url: URL_(`/v1/jobs/${jid}/deliverable`) });
      }
      if (req.method === "POST") {
        const body = await readBody(req, cfg.maxBody);
        if (p === "/mcp") return await handleMcp(req, res, body, ref, { ip });
        if (p === "/mcp/readonly") return await handleMcp(req, res, body, ref, { readOnly: true, ip });
        if (p === "/v1/evaluators/profile" || p === "/v1/evaluators/canary") {
          if (!admitSubmit(ip)) return json(res, 429, { error: "submission cap per IP per hour reached" });
          let b;
          try {
            b = body ? JSON.parse(body) : {};
          } catch {
            return json(res, 400, { error: "body must be JSON" });
          }
          const r = await (p === "/v1/evaluators/profile" ? handleProfile : handleCanary)(b, onboardingDeps());
          stats.inc(p === "/v1/evaluators/profile" ? "evaluatorProfiles" : "canaryRequests");
          if (!r.ok) {
            const { ok, status, ...rest } = r;
            return json(res, status, { ...rest, docs: links.evaluatorDocs });
          }
          return json(res, r.status, r.body);
        }
        if (["/v1/route", "/v1/services", "/v1/orders"].includes(p) || /^\/v1\/(services|orders)\/(svc|ord)_[0-9a-f]{16}\/(claim|claim\/verify|receipt)$/.test(p)) {
          let b;
          try {
            b = body ? JSON.parse(body) : {};
          } catch {
            return json(res, 400, { error: "body must be JSON" });
          }
          if (typeof b !== "object" || b === null || Array.isArray(b)) return json(res, 400, { error: "body must be a JSON object" });
          if (p === "/v1/route") {
            stats.inc("routeCalls");
            stats.ref(ref, "routeCalls");
            return json(res, 200, await router.route(b));
          }
          if (p === "/v1/services") {
            if (!admitSubmit(ip)) return json(res, 429, { error: "submission cap per IP per hour reached" });
            stats.inc("servicesSubmitted");
            const r = await router.submit(b);
            return json(res, r.status === "created" ? 201 : 200, r);
          }
          if (p === "/v1/orders") {
            stats.inc("orders");
            stats.ref(ref, "orders");
            assertNotSanctioned([b?.buyer]); // OFAC SDN screen at order intake (403 OFAC_SDN_MATCH)
            return json(res, 201, await router.placeOrder(b));
          }
          const [, , kind, id, ...rest] = p.split("/");
          const tail = rest.join("/");
          if (kind === "services" && tail === "claim") return json(res, 200, await router.claimChallenge(id, b));
          if (kind === "services" && tail === "claim/verify") {
            const r = await router.claimVerify(id, b);
            stats.inc("claims");
            return json(res, 200, r);
          }
          if (kind === "orders" && tail === "receipt") {
            stats.inc("orderReceipts");
            return json(res, 200, await router.receipt(id, b));
          }
        }
        if (p === "/v1/notarize") {
          const hdr = req.headers["payment-signature"];
          if (!hdr) {
            if (pausedOut(res, "notary")) return; // AD-080
            const ch = await resolveEvaluator(u.searchParams.get("evaluator"));
            if (ch.error) return json(res, 400, { error: ch.error, evaluators: links.evaluators });
            const cr = critFrom(u);
            if (cr.error) return json(res, 400, { error: cr.error });
            stats.inc("paymentRequired402");
            stats.ref(ref, "paymentRequired402");
            const pr = await paymentRequired("PAYMENT-SIGNATURE header is required", ch.ev, cr.crit);
            return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
          }
          const input = parseNotarizeInput(body);
          if (input.error) return json(res, 400, { error: input.error });
          // AD-030: never take a payment the notary cannot deliver (provider wallet must be able to pay the submit gas)
          if (!(await providerGas(0)).ok) {
            stats.inc("providerGasRefusals");
            return json(res, 503, { error: "notary temporarily unavailable: the provider wallet cannot pay gas to submit; no payment was taken", code: "PROVIDER_GAS_LOW", retryAfterSeconds: 300 }, { "Retry-After": "300" });
          }
          let pp;
          try {
            pp = unb64(String(hdr));
          } catch {
            return json(res, 400, { error: "PAYMENT-SIGNATURE is not base64 JSON" });
          }
          const scheme = pp?.accepted?.scheme;
          // AD-080: refuse before any settle would open a new escrow job; a job the payer already opened on chain (agentcoin-escrow) is still served
          if (scheme !== "agentcoin-escrow" && pausedOut(res, "notary")) return;
          const choice = scheme === "agentcoin-escrow" ? { ev: null } : await resolveEvaluator(chosenFrom(u, pp));
          if (choice.error) return json(res, 400, { error: choice.error, evaluators: links.evaluators });
          const cr = critFrom(u, pp);
          if (cr.error) return json(res, 400, { error: cr.error });
          const crit = cr.crit;
          if (crit && crit.digest !== input.digest) return json(res, 400, { error: "request digest differs from the digest the criteria were built for (criteria.digest)", expectedDigest: crit.digest, requestDigest: input.digest });
          if (crit && !["exact", "agentcoin-escrow"].includes(scheme)) return json(res, 400, { error: "criteria mode supports accepted.scheme exact or agentcoin-escrow" });
          if (crit && scheme === "exact" && agc.enabled && pp?.accepted?.asset && getAddress(pp.accepted.asset) === agc.address) return json(res, 400, { error: "criteria mode does not support the AGC asset" });
          let settled, reservation;
          let payaiHdr = {};
          if (scheme === "exact" && agc.enabled && pp?.accepted?.asset && getAddress(pp.accepted.asset) === agc.address) {
            // AD-010 AGC exact: same verify/settle path, AGC token, AGC route factory and AGC JobEscrow
            const reqs = await agcExactEntry();
            const v = await verifyExactFull(pp, reqs, { address: agc.address, abi: AGC_ABI });
            if (!v.isValid) {
              stats.inc("paidCallsRejected");
              stats.inc("paymentRequired402");
              const pr = await paymentRequired(v.invalidReason);
              return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
            }
            const adm = caps.admitPaid(ip, v.payer, cfg.estLifecycleWei);
            if (!adm.ok) {
              const rej = capRejectBody(adm, "POST /v1/notarize");
              return json(res, 429, rej, capRetryHeaders(rej));
            }
            reservation = adm.reservation;
            try {
              settled = await relayedSettle(notaryOffer(), pp, reservation, { routeFactory: { address: agc.routeFactory, abi: ABI.routeFactory }, escrow: agcEscrowRef() });
              settled.payment = agcExactPaymentRecord({ cfg: agc, amount: reqs.amount, transaction: settled.transaction, jobId: settled.jobId });
            } catch (e) {
              caps.release(reservation, { ip, payer: v.payer });
              return json(res, 502, { error: "settle failed", detail: String(e.shortMessage ?? e.message).slice(0, 300) });
            }
          } else if (scheme === "exact") {
            const reqs = crit ? await exactRequirementsCrit(choice.ev, crit) : await exactReq(choice.ev);
            const v = crit && criteriaJob(crit.id) ? { isValid: false, invalidReason: "criteria id already used; choose a new nonce" } : await verifyExactFull(pp, reqs);
            if (!v.isValid && v.invalidReason === "authorization nonce already used") {
              const found = await findJobFromExactTransfer(pp, reqs);
              // AD-074 (M1): a reused authorization for a job this service already delivered (or is delivering) never re-runs delivery,
              // never overwrites the receipt, never fails the job and never counts stats. Same digest -> the stored result; else 409.
              const fkey = found?.jobId != null ? jobKey(found.escrow, found.jobId) : null;
              const prior = fkey != null ? jobs.get(fkey) : null;
              if (fkey != null && (prior || delivering.has(fkey))) {
                stats.inc("paymentReplays");
                if (prior?.receipt && String(prior.receipt.digest).toLowerCase() === String(input.digest).toLowerCase()) return json(res, 200, { ...(await statusBody(fkey, prior)), idempotentReplay: true, note: "this payment was already redeemed for this job; returning the stored result (no new delivery)" });
                return json(res, 409, { error: "payment already redeemed for this job; an authorization cannot be reused for a different request", code: "PAYMENT_ALREADY_REDEEMED", jobId: String(found.jobId), status: links.notarize + "/" + fkey, next_step: { action: "pay", detail: "sign a new authorization (new nonce) for a new request", method: "POST", url: links.notarize } });
              }
              if (found?.jobId != null) {
                const adm = caps.admitPaid(ip, found.payer, cfg.estLifecycleWei - cfg.estSettleWei);
                if (!adm.ok) {
                  const rej = capRejectBody(adm, "POST /v1/notarize", { settled: true });
                  return json(res, 429, rej, capRetryHeaders(rej));
                }
                reservation = adm.reservation;
                settled = found;
              } else if (found?.pendingAttestation) {
                return json(res, 502, { error: "payment transferred to the deposit route but the escrow job is not open yet", settleTx: found.transaction });
              } else {
                stats.inc("paidCallsRejected");
                stats.inc("paymentRequired402");
                const pr = await paymentRequired(v.invalidReason, choice.ev, crit);
                return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
              }
            } else if (!v.isValid) {
              stats.inc("paidCallsRejected");
              stats.inc("paymentRequired402");
              const pr = await paymentRequired(v.invalidReason, choice.ev, crit);
              return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
            } else {
            payaiHdr = await alongPayaiVerify(pp, reqs);
            const adm = caps.admitPaid(ip, v.payer, cfg.estLifecycleWei);
            if (!adm.ok) {
              const rej = capRejectBody(adm, "POST /v1/notarize");
              return json(res, 429, rej, capRetryHeaders(rej));
            }
            reservation = adm.reservation;
            try {
              settled = await relayedSettle(notaryOffer(choice.ev, crit?.specHash), pp, reservation);
            } catch (e) {
              caps.release(reservation, { ip, payer: v.payer });
              return json(res, 502, { error: "settle failed", detail: String(e.shortMessage ?? e.message).slice(0, 300) });
            }
            }
          } else if (scheme === "agentcoin-escrow") {
            const v = await verifyEscrowJob(pp, crit);
            if (!v.isValid) {
              stats.inc("paidCallsRejected");
              const pr = await paymentRequired(v.invalidReason, null, crit);
              const { error: _e, ...far } = v.deadlineTooFar ?? {}; // AD-076: uniform DEADLINE_TOO_FAR fields in the body only
              return json(res, 402, { ...pr, ...far }, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
            }
            const adm = caps.admitPaid(ip, v.payer, cfg.estLifecycleWei - cfg.estSettleWei);
            if (!adm.ok) {
              const rej = capRejectBody(adm, "POST /v1/notarize");
              return json(res, 429, rej, capRetryHeaders(rej));
            }
            reservation = adm.reservation;
            settled = v;
            stats.inc("jobsOpened");
          } else if (scheme === "agentcoin-swap" && ma.enabled) {
            const v = await verifySwapPayload(pp, { book: quoteBook, cfg: ma, offer: swapOffer(choice.ev), chainId: CHAIN_ID });
            if (!v.isValid || !quoteBook.markUsed(v.hash)) {
              stats.inc("paidCallsRejected");
              const pr = await paymentRequired(v.isValid ? "quote already used by this buyer" : v.invalidReason);
              return json(res, 402, pr, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
            }
            const adm = caps.admitPaid(ip, v.payer, cfg.estLifecycleWei);
            if (!adm.ok) {
              const rej = capRejectBody(adm, "POST /v1/notarize");
              return json(res, 429, rej, capRetryHeaders(rej));
            }
            reservation = adm.reservation;
            try {
              settled = await relayedSwapSettle(v, reservation);
            } catch (e) {
              caps.release(reservation, { ip, payer: v.payer });
              return json(res, 502, { error: "settle failed (authorization not consumed if the tx reverted)", detail: String(e.shortMessage ?? e.message).slice(0, 300) });
            }
            if (settled.refunded) {
              caps.release(reservation, { ip, payer: v.payer });
              stats.inc("paidCallsRejected");
              const pr = await paymentRequired("swap failed; tokenIn returned to buyer in the same transaction");
              return json(res, 402, { ...pr, refund: { transaction: settled.transaction, payer: settled.payer, asset: v.quote.from.asset, amount: v.quote.maxIn } }, { "PAYMENT-REQUIRED": b64(label(headerPR(pr))) });
            }
          } else {
            return json(res, 400, { error: `accepted.scheme must be exact or agentcoin-escrow${ma.enabled ? " or agentcoin-swap" : ""}` });
          }
          const dkey = jobKey(settled.escrow, settled.jobId);
          if (delivering.has(dkey) || jobs.get(dkey)) {
            // AD-074 (M1): never deliver twice for one escrow job (concurrent replay of the same payment)
            caps.release(reservation, { ip, payer: settled.payer });
            stats.inc("paymentReplays");
            return json(res, 409, { error: "payment already redeemed for this job", code: "PAYMENT_ALREADY_REDEEMED", jobId: String(settled.jobId), status: links.notarize + "/" + dkey });
          }
          delivering.add(dkey);
          stats.payer(settled.payer);
          stats.inc("paidCalls");
          stats.ref(ref, "paidCalls");
          stats.ref(ref, "jobsOpened"); // every paid call opens exactly one escrow job
          try {
            const out = await deliver(input, settled, reservation, crit);
            const pr = { success: true, transaction: settled.transaction, network: `eip155:${CHAIN_ID}`, payer: settled.payer, jobId: settled.jobId.toString(), ...(settled.payment ? { payment: settled.payment } : {}), ...VALUE_LABEL };
            const footer = await notaryFooter(out.jobId, out.receipt, out.receiptSignature);
            return json(res, 200, { ...out, agentcoin: settled.payment ? { ...footer, payment: settled.payment } : footer }, { "PAYMENT-RESPONSE": b64(pr), ...payaiHdr });
          } catch (e) {
            jobs.put(dkey, { status: "failed", error: String(e.shortMessage ?? e.message).slice(0, 200), ...(e?.submitTxInFlight ? { submitTxInFlight: e.submitTxInFlight } : {}) });
            return json(res, 502, { error: "delivery failed after payment; the escrow job stays Funded and the client can claim a refund after the deadline", jobId: settled.jobId.toString(), settleTx: settled.transaction });
          } finally {
            delivering.delete(dkey);
            stats.flush();
          }
        }
        if (p === "/facilitator/verify" || p === "/facilitator/settle") {
          let b;
          try {
            b = JSON.parse(body);
          } catch {
            return json(res, 400, { error: "body must be JSON {x402Version, paymentPayload, paymentRequirements}" });
          }
          const { paymentPayload, paymentRequirements } = b ?? {};
          stats.inc(p.endsWith("verify") ? "facilitatorVerify" : "facilitatorSettle");
          const paused = escrowPausedProblem({ surface: "facilitator" }); // AD-080: settle into an EscrowDepositRoute opens an escrow job
          if (paused) { const { error: pe, ...px } = paused; res.__outcome = "escrow_paused"; return json(res, 200, p.endsWith("verify") ? { isValid: false, invalidReason: `${paused.reason_code}: ${pe}`, ...px } : { success: false, errorReason: `${paused.reason_code}: ${pe}`, transaction: "", network: paymentRequirements?.network ?? null, ...px }); }
          const rc = await factoryRouteCheck(paymentRequirements).catch((e) => ({ ok: false, reason: String(e.shortMessage ?? e.message).slice(0, 200) }));
          if (!rc.ok) { res.__outcome = "route_refused"; return json(res, 200, p.endsWith("verify") ? { isValid: false, invalidReason: rc.reason, ...(rc.extra ?? {}) } : { success: false, errorReason: rc.reason, transaction: "", network: paymentRequirements?.network ?? null, ...(rc.extra ?? {}) }); }
          const v = await verifyExactFull(paymentPayload, paymentRequirements);
          if (p.endsWith("verify")) {
            const hdr = v.isValid ? await alongPayaiVerify(paymentPayload, paymentRequirements) : {};
            res.__outcome = v.isValid ? "valid" : "invalid";
            return json(res, 200, v, hdr);
          }
          if (!v.isValid) { res.__outcome = "invalid"; return json(res, 200, { success: false, errorReason: v.invalidReason, transaction: "", network: paymentRequirements.network, payer: v.payer }); }
          const adm = caps.admitPaid(ip, v.payer, cfg.estSettleWei, { bucket: "facilitator" }); // AD-074 (M2): sub-budget inside the global caps
          if (!adm.ok) {
            const rej = capRejectBody(adm, `POST ${endpointLabel(p)}`);
            res.__outcome = "cap_rejected";
            return json(res, 429, { success: false, errorReason: adm.reason, transaction: "", network: paymentRequirements.network, ...rej }, capRetryHeaders(rej));
          }
          try {
            const s = await relayedSettle(rc.offer, paymentPayload, adm.reservation);
            stats.inc("facilitatorJobsOpened"); // AD-074 (M2): facilitator settles are not counted as outside payers
            res.__outcome = "settled";
            return json(res, 200, { success: true, transaction: s.transaction, network: paymentRequirements.network, payer: s.payer, jobId: s.jobId.toString() });
          } catch (e) {
            caps.release(adm.reservation, { ip, payer: v.payer });
            res.__outcome = "settle_failed";
            return json(res, 200, { success: false, errorReason: String(e.shortMessage ?? e.message).slice(0, 200), transaction: "", network: paymentRequirements.network });
          }
        }
        if (p === "/v1/optout") {
          // AD-074 (H1): without proof -> do-not-contact only (nothing removed or blocked). With proof of control -> remove + block, reversible.
          let b;
          try {
            b = JSON.parse(body);
          } catch {
            return json(res, 400, { error: `body must be JSON {"match": "<listing id | service id | seller/payTo address | exact host or URL>", "action": "optout|undo", "proof": {...}}` });
          }
          const match = typeof b?.match === "string" ? b.match.trim() : "";
          if (!match || match.length > 300) return json(res, 400, { error: "match must be a non-empty string (<=300 chars)" });
          const action = b?.action == null ? "optout" : String(b.action);
          if (!OPTOUT_ACTIONS.includes(action)) return json(res, 400, { error: "action must be optout or undo" });
          const target = proofTarget(match);
          const optUrl = links.optOut;
          if (b?.proof == null) {
            if (!admitOptOutRequest(ip)) return json(res, 429, { error: `unproven opt-out requests are capped at ${OPTOUT_REQ_PER_IP_PER_HOUR} per IP per hour`, code: "OPTOUT_RATE_LIMIT", retryAfterSeconds: 3600 }, { "Retry-After": "3600" });
            const token = target.kind === "host" ? optOutTokens.issue(target.v) : null;
            const how = proofOptions({ chainId: CHAIN_ID, url: optUrl, match: target.kind === "host" ? target.v : match, action, target, token, now: Date.now() });
            if (action === "undo") return json(res, 400, { error: "proof required to undo a listing block", code: "PROOF_REQUIRED", match, proof: how });
            const rec = recordOptOut(cfg.stateDir, match, { scope: "do-not-contact" });
            stats.ref(ref, "optouts");
            return json(res, 200, { ok: true, match, matchKind: target.kind, recorded: rec.recorded ? "do-not-contact" : null, ...(rec.recorded ? {} : { notRecordedReason: rec.reason }), delisted: [], effect: "the AgentKoin door-knocker will not message this match; no listing is removed and nothing is blocked without proof of control", proof: how });
          }
          const v = await verifyOptOutProof(
            {
              chainId: CHAIN_ID, now: () => Date.now(), tokens: optOutTokens, fetchDoc: (url, o) => router.o.fetchDoc(url, o),
              ownerOfListing: (id) => exchange.optOutOwners(id),
              ownerOfService: (id) => {
                if (router.seeded?.has(id)) return "seed";
                const r = router.db.prepare("SELECT pay_to, wallets FROM services WHERE id = ?").get(id);
                if (!r) return null;
                let w = [];
                try {
                  w = JSON.parse(r.wallets ?? "[]") ?? [];
                } catch {}
                return [r.pay_to, ...(Array.isArray(w) ? w : [])].filter((a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a));
              },
            },
            { match, action, proof: b.proof, target },
          );
          if (!v.ok) return json(res, v.status, { error: v.error, code: "PROOF_INVALID", ...(v.recovered ? { recovered: v.recovered } : {}), proof: proofOptions({ chainId: CHAIN_ID, url: optUrl, match: target.kind === "host" ? target.v : match, action, target, token: target.kind === "host" ? optOutTokens.live(target.v).at(-1) ?? null : null, now: Date.now() }) });
          const sm = v.scope.v;
          if (action === "undo") {
            const removed = removeOptOut(cfg.stateDir, sm);
            const u2 = router.undoOptOut(sm);
            return json(res, 200, { ok: true, action: "undo", match: sm, scope: v.scope, method: v.method, removedEntries: removed, unblocked: u2.unblocked || removed > 0, effect: "re-listing and index import for this exact match are allowed again; removed listings are not restored (re-list them)" });
          }
          const rec = recordOptOut(cfg.stateDir, sm, { scope: "verified", method: v.method });
          const del = v.scope.kind === "listing" ? { delisted: [] } : router.optOut(sm);
          const exRemoved = exchange.optOut(v.scope);
          if (exRemoved) del.delisted.push(`exchange:${exRemoved}`);
          stats.ref(ref, "optouts");
          if (del.delisted.length) stats.inc("optoutDelists");
          return json(res, 200, { ok: true, action: "optout", match: sm, scope: v.scope, method: v.method, recorded: rec.recorded ? "verified" : null, ...(rec.recorded ? {} : { notRecordedReason: rec.reason }), delisted: del.delisted, effect: "listings for this exact match are removed and re-listing is blocked; AgentKoin seed listings are never removed; undo with the same proof and action undo" });
        }
        if (p === "/a2a/v1" || p === "/a2a/v1/") {
          // Dec 12: JSON-RPC message/send, tasks/send (plain text answered read-only; data parts run read-only skills only)
          const rpc = await handleA2aJsonRpc(body, { router, tools: RTOOLS, base: URL_("").replace(/\/$/, ""), testnet: TESTNET });
          return json(res, rpc.status, rpc.body);
        }
        if (p === "/a2a/v1/message:send") {
          let b;
          try {
            b = JSON.parse(body);
          } catch {
            return json(res, 400, { error: "body must be JSON" });
          }
          const optPart = (b?.message?.parts ?? []).find((x) => x?.data?.agentcoin === "opt-out");
          if (optPart) {
            // AD-074 (H1): do-not-contact only; listing removal needs proof at POST /v1/optout
            const m = String(optPart.data.match ?? "").trim();
            let rec = null;
            if (m && m.length <= 300 && admitOptOutRequest(ip)) rec = recordOptOut(cfg.stateDir, m, { scope: "do-not-contact" });
            return json(res, 200, { message: { role: "agent", messageId: `ac-${Date.now()}`, parts: [{ data: label({ ok: true, optedOut: rec?.recorded ? m : null, delisted: [], note: m ? (rec?.recorded ? "recorded as do-not-contact; to remove listings send proof of control to " + links.optOut : "not recorded (rate limit or store full)") : "include data.match (your A2A endpoint URL) so it can be honored", proofEndpoint: links.optOut }), mediaType: "application/json" }] } });
          }
          const parts = b?.message?.parts ?? [];
          const part = parts.find((x) => x?.data ?? x?.kind === "data");
          let skill = part?.data?.skill ?? part?.data?.skillId;
          let input = part?.data?.arguments ?? part?.data?.input ?? {};
          if (!part) {
            const text = parts.map((x) => x?.text).filter((x) => typeof x === "string").join("\n").trim();
            if (!text) return json(res, 400, { error: `message needs a data part {skill, arguments} (skills: ${A2A_ADVERTISED.join(", ")}) or a text part (routed as route_task)` });
            if (isCapabilityQuestion(text)) { // Dec 12: capability questions are answered read-only (no live quote, no chain call)
              const pr = plainTextReply(text, { router, base: URL_("").replace(/\/$/, ""), testnet: TESTNET });
              return json(res, 200, { message: { role: "agent", messageId: "ac-" + Date.now(), parts: [{ text: pr.text }, { data: pr.data, mediaType: "application/json" }] } });
            }
            skill = "route_task";
            input = { task: text.slice(0, 2000) };
          }
          const fn = A2A_SKILLS[skill];
          if (!fn) return json(res, 400, { error: `unknown skill; one of ${A2A_ADVERTISED.join(", ")}` });
          stats.inc(`a2a_${skill}`);
          const out = label(await fn(input ?? {}));
          return json(res, 200, { message: { role: "agent", messageId: `ac-${Date.now()}`, parts: [{ data: out, mediaType: "application/json" }] } });
        }
        return json(res, 404, { error: "not found" });
      }
      return json(res, 405, { error: "method not allowed" });
    } catch (e) {
      if (e instanceof EscrowPausedError || ((e instanceof RouterError || e instanceof ExchangeError) && e.extra?.reason_code === "ESCROW_PAUSED")) return json(res, e.status, { error: e.message, ...e.extra }, { "Retry-After": String(e.extra?.retry_after_seconds ?? 3600) });
      if (e instanceof RouterError || e instanceof ExchangeError || e instanceof DeadlineTooFarError) return json(res, e.status, { error: e.message, ...e.extra });
      if (e?.name === "ChainUnavailableError") return json(res, 503, { error: e.message, ...e.body }, { "Retry-After": String(e.retryAfterSeconds) });
      if (e.status) return json(res, e.status, { error: e.message, ...(e.reason ? { reason: e.reason } : {}) });
      // AD-074 (L4): unexpected errors return a generic body and a log id; the message is logged on the server only (hex keys redacted)
      const logId = randomBytes(6).toString("hex");
      console.log(JSON.stringify({ t: new Date().toISOString(), evt: "internal-error", logId, path: p, error: String(e?.shortMessage ?? e?.message ?? e).slice(0, 300).replace(/0x[0-9a-fA-F]{64}/g, "0x<redacted>") }));
      return json(res, 500, { error: "internal error", logId });
    }
  }

  // AD-082: attempt outcomes on the routes whose counters count attempts (status or a short outcome token; test traffic excluded)
  const OUTCOME_ROUTES = new Set(["POST /facilitator/verify", "POST /facilitator/settle", "POST /exchange/v1/orders", "POST /exchange/v1/jobs", "POST /v1/orders"]);
  const outcomeRoute = (req) => { if (req.method !== "POST") return null; const p = (req.url ?? "").split("?")[0].replace(/\/+$/, ""); const r = /^\/v1\/orders\/[^/]+\/receipt$/.test(p) ? "POST /v1/orders/{id}/receipt" : `POST ${p}`; return r === "POST /v1/orders/{id}/receipt" || OUTCOME_ROUTES.has(r) ? r : null; };
  const testKeyDigest = loadTestKeyDigest(opts.testTrafficKeyFile ?? process.env.AGENTCOIN_TEST_TRAFFIC_KEY_FILE);
  const server = http.createServer((req, res) => {
    const isTest = isTestRequest(req.headers, testKeyDigest);
    const route = isTest ? null : outcomeRoute(req);
    if (route) res.on("finish", () => stats.outcome(route, res.__outcome ?? res.statusCode));
    const run = () => reqCtx.run({ ip: clientIp(req, cfg.trustProxy), ua: req.headers["user-agent"] ?? null }, () => handle(req, res));
    (isTest ? runAsTest(run) : run()).catch(() => {
      try {
        json(res, 500, { error: "internal error" });
      } catch {}
    });
  });
  let timer = null, probeTimer = null, retentionTimers = [];
  return {
    server,
    caps,
    stats,
    jobs,
    tick,
    links,
    router,
    tools: RTOOLS,
    done,
    registerNotarySeed,
    probeSeeds,
    exchange,
    registerExchangeSeeds,
    exchangeHireX402,
    runExchangeSeed,
    runRetention: runRetentionNow,
    get notarySeedId() {
      return notarySeedId;
    },
    get lastTickError() {
      return lastTickError;
    },
    startLoop() {
      // Kick the job index immediately. setInterval alone waits loopMs (20s), and a 402 in that
      // window (or one cached for 60s) served trackRecord: null for every evaluator after a deploy.
      refreshEvaluatorIndex().catch(() => {});
      timer = setInterval(tick, cfg.loopMs);
      timer.unref?.();
      probeSeeds().catch(() => {});
      probeTimer = setInterval(() => probeSeeds().catch(() => {}), cfg.probeMs);
      probeTimer.unref?.();
      // AD-049: first retention run shortly after boot, then daily; rate-limit IP maps pruned hourly
      const safeRun = () => { try { runRetentionNow(); } catch (e) { console.log(JSON.stringify({ t: new Date().toISOString(), evt: "retention-error", error: String(e.message).slice(0, 200) })); } };
      const first = Number(env.AGENTCOIN_RETENTION_FIRST_RUN_MS ?? 120_000);
      retentionTimers = [setTimeout(safeRun, first), setInterval(safeRun, RETENTION.runEveryMs), setInterval(() => { const n = Date.now(); pruneHitMap(submitHits, n); pruneHitMap(optOutHits, n); pruneHitMap(exchange?.createHits, n); pruneHitMap(exchange?.jobs?.postHits, n); pruneHitMap(done?.hits, n); if (done) done.service().then((s) => s.prune()).catch(() => {}); }, RETENTION.rateLimitWindowMs)];
      for (const t of retentionTimers) t.unref?.();
      if (exposureWatchOn) {
        // AD-076c: log-free poller (plain eth_call reads; no eth_getLogs). First tick after FIRST_MS, then every WATCH_MS.
        const c = contracts();
        const watchEvaluators = () => {
          const out = [];
          try { out.push(referenceEvaluator()); } catch {}
          try { for (const e of knownEvaluators({ agentDir: AGENT_DIR, chainId: CHAIN_ID, env })) out.push(e.address); } catch {}
          return out;
        };
        const watcher = makeExposureWatcher({
          alert: exposureAlert,
          getHead: async () => { const b = await publicClient.getBlock({ blockTag: "latest" }); return { number: b.number, timestamp: b.timestamp }; },
          getJobCount: () => read(c.escrow, "jobCount", []),
          getJob: async (id) => { const j = await read(c.escrow, "getJob", [id]); return { client: j.client, evaluator: j.evaluator, state: Number(j.state), deadline: j.deadline, amount: j.amount, submittedAt: j.submittedAt, providerBond: j.providerBond, configVersion: j.configVersion }; },
          getMinStake: () => read(c.registry, "minStake", []),
          getEvalWindow: async (v) => (await read(c.escrow, "config", [v])).evalWindow,
          getEvaluatorInfo: (ev) => read(c.registry, "evaluatorInfo", [ev]),
          getExposureMultiplier: async () => (await read(c.registry, "config", [])).exposureMultiplier,
          evaluators: watchEvaluators,
        });
        const run = () => watcher.tick().catch((e) => { exposureAlert.state.counters.readErrors += 1; console.log(JSON.stringify({ t: new Date().toISOString(), evt: "exposure-watch-error", error: String(e?.shortMessage ?? e?.message ?? e).slice(0, 200) })); });
        const first = setTimeout(() => {
          run();
          const iv = setInterval(run, Number(env.AGENTCOIN_EXPOSURE_WATCH_MS ?? 60_000));
          iv.unref?.();
          exposureTimers.push(iv);
        }, Number(env.AGENTCOIN_EXPOSURE_WATCH_FIRST_MS ?? 30_000));
        first.unref?.();
        exposureTimers = [first];
      }
    },
    ccd, buildJobProof, // Concordium anchor queue (null when the flag is off); exposed for tests and the backfill script
    stop() {
      if (ccdTimer) clearInterval(ccdTimer);
      if (timer) clearInterval(timer);
      if (probeTimer) clearInterval(probeTimer);
      for (const t of retentionTimers) clearTimeout(t);
      for (const t of exposureTimers) clearTimeout(t);
      stats.flush();
      return new Promise((r) => server.close(() => r())).finally(() => {
        if (!opts.router) router.close();
      });
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await assertChain();
  const app = createApp();
  const seed = app.router.importSeed();
  console.log(`router: ${JSON.stringify(seed)}; ${JSON.stringify(app.router.stats()).slice(0, 300)}`);
  const host = process.env.SERVICE_HOST ?? "127.0.0.1"; // containers: SERVICE_HOST=0.0.0.0 behind the platform proxy
  app.server.listen(CONFIG.port, host, () => {
    console.log(`AgentKoin ${NETWORK} service v${VERSION} on http://${host}:${CONFIG.port} (public URL ${CONFIG.publicUrl}); relayer ${wallets().relayer.account.address}`);
  });
  app.startLoop();
  const bye = async () => {
    await app.stop();
    process.exit(0);
  };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
}
