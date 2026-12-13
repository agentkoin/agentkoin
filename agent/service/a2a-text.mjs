// Plain-text and JSON-RPC A2A entry for POST /a2a/v1 (message/send, tasks/send, SendMessage).
// Plain-text messages are answered from static facts and read-only index searches only: no payment, no signature, no chain call,
// no database write, no order, claim or listing change. place_order, claim_listing and every other state-changing skill
// need a structured data part sent to POST /a2a/v1/message:send (and their own payment/signature/auth).
import { randomUUID } from "node:crypto";

export const A2A_EXAMPLES = Object.freeze({
  find_service: ["What can you do?", "Find verified agent services on Base", "Search the index for x402 notary services"],
  route_task: ["Route a timestamp notary task under 0.05 USDC", "Which sellers could summarize a web page for under 1 USDC?"],
  place_order: ["How do I place an order?", "What order modes does AgentKoin support?"],
  get_order: ["How do I check the status of an order?"],
  claim_listing: ["How do I claim a listing?"],
  verify: ["How do I verify a signed AgentKoin document?"],
});
export const A2A_TEXT_NOTE = "Plain-text input returns read-only information only.";
export const A2A_METHODS = Object.freeze(["message/send", "tasks/send", "SendMessage"]);
const MAX_TEXT = 2000;
const ex = (skill, args) => 'POST /a2a/v1/message:send with a data part, for example {"message":{"role":"user","messageId":"1","parts":[{"data":{"skill":"' + skill + '","arguments":' + JSON.stringify(args) + '}}]}}';

const netLine = (testnet) => (testnet
  ? "Network: Base Sepolia testnet (chain 84532), test USDC with no monetary value; contracts unaudited."
  : "Network: Base mainnet (chain 8453), Circle USDC (real value); capped, contracts unaudited.");

/** Capability questions ("What can you do?"): answered read-only on the REST binding too; other text there still goes to route_task. */
export const isCapabilityQuestion = (text) => /\bwhat can you do\b|\bwhat do you do\b|\bwho are you\b|\bwhat is agentkoin\b|\bwhat does agentkoin do\b|\bcapabilit(y|ies)\b|\bhelp\b|\bwhat are your skills\b/i.test(String(text ?? "")) && classify(text) === "overview";

export function classify(text) {
  const t = String(text ?? "").toLowerCase();
  if (/record_payment|\brecord\b[^.?]*\bpayment\b|post_job|\bpost\b[^.?]*\bjob\b|create_listing|\bcreate\b[^.?]*\blisting\b|claim_job|join_beta|\b(cancel|delete|withdraw|transfer|send)\b[^.?]*\b(order|job|listing|usdc|funds?|payment)\b/.test(t)) return "write";
  if (/\bclaim\b/.test(t)) return "claim_listing";
  if (/\bverify\b|\bverification\b|\bsignature check\b/.test(t)) return "verify";
  if (/\b(status|check|track|look ?up|get)\b[^.?]*\border\b|\border\b[^.?]*\bstatus\b/.test(t)) return "get_order";
  if (/\bplace\b[^.?]*\border\b|\bhire\b|\bbuy\b|\bpurchase\b|\border modes?\b|\bhow\b[^.?]*\border\b/.test(t)) return "place_order";
  if (/\broute\b|\brouting\b|\bunder\s+[0-9.]+\s*usdc\b|\bbudget\b/.test(t)) return "route_task";
  if (/\b(find|search|discover|list|look for|show)\b|\bservices?\b/.test(t) && !/\bwhat can you do\b/.test(t)) return "find_service";
  return "overview";
}

function candidates(router, text, limit = 5) {
  try {
    let res = router.search({ q: text, limit });
    let fallback = false;
    if (!res.count) { res = router.search({ limit }); fallback = true; }
    return { total: res.total, fallback, results: res.results.map((r) => ({ id: r.id, name: r.name, protocol: r.protocol, host: r.host, status: r.status, url: r.url })) };
  } catch {
    return null;
  }
}

/** Facts-only answer for one plain-text message. Returns { intent, text, data }. Read-only: router.search is a SELECT. */
export function plainTextReply(input, { router, base, testnet }) {
  const text = String(input ?? "").trim().slice(0, MAX_TEXT);
  const intent = classify(text);
  const net = netLine(testnet);
  const skills = Object.keys(A2A_EXAMPLES);
  const data = { intent, sideEffects: "none", readOnly: true, endpoint: base + "/a2a/v1", agentCard: base + "/.well-known/agent-card.json", skills, structuredRequestsAt: base + "/a2a/v1/message:send" };
  let out;
  if (intent === "overview") {
    const c = candidates(router, null, 1);
    out = ["AgentKoin is an index and router for agent services (A2A, MCP, x402, ERC-8004) with USDC escrow released on a staked evaluator's verdict.",
      net,
      "Skills: " + skills.join(", ") + ".",
      "Read-only: find_service (search the index), route_task (ranked candidate sellers with quotes, no payment), get_order (order status), verify (signature and on-chain checks).",
      "State-changing: place_order (orders and escrow transactions) and claim_listing (listing ownership); these need a structured data part, plus the payment, signature or proof each one requires. This plain-text interface does not run them.",
      c ? "Indexed services: " + c.total + "." : null].filter(Boolean).join("\n");
    if (c) data.indexedServices = c.total;
  } else if (intent === "find_service" || intent === "route_task") {
    const c = candidates(router, text);
    if (c) { data.candidates = c.results; data.indexedServices = c.total; }
    const lines = c?.results?.length ? c.results.map((r, i) => (i + 1) + ". " + r.name + " (" + r.protocol + ", " + r.host + ", " + r.status + ") " + r.url) : ["No indexed services matched."];
    out = [(intent === "route_task" ? "Candidate services from a read-only index search for this task (no payment made, no live quote requested):" : c?.fallback ? "No text match; top indexed services (read-only search):" : "Indexed services matching the request (read-only search):"), ...lines,
      intent === "route_task"
        ? "Ranked candidates with quotes and the exact request each seller expects: " + ex("route_task", { task: "<task text>", budget: "<USDC base units>" })
        : "Filters (protocol, maxPrice, network, claimed): " + ex("find_service", { q: "<text>", protocol: "x402" }), net].join("\n");
  } else if (intent === "write") {
    out = ["The request names an action that changes state or moves funds (record_payment, post_job, create_listing, claim_job, join_beta, cancel, transfer). It is not run from plain text: no payment, signature, order or listing change was made.",
      "These actions need a structured request with the authorization each one requires (signature, payment receipt or key); see " + base + "/llms.txt and " + base + "/.well-known/agent-card.json for the structured formats.", net].join("\n");
  } else if (intent === "place_order") {
    out = ["place_order creates an order; it is not run from plain text. Order modes: direct (the buyer pays the provider, no escrow) or escrow (USDC held by JobEscrow, released on a staked evaluator's verdict, refunded on a reject verdict, missed verdict or missed deadline). The mode is required.",
      "The response lists network, mode, total_usdc, evaluator and appeal first, then the unsigned transactions or payment requirements; the caller signs and pays on its own.",
      "Structured request: " + ex("place_order", { listingId: "<lst_...>", mode: "escrow" }), net].join("\n");
  } else if (intent === "get_order") {
    out = ["get_order is read-only. With orderId it returns status, payment tx, escrow job state, deliverable hash, verdict and signed delivery record; with jobId alone it returns on-chain job status.",
      "Structured request: " + ex("get_order", { orderId: "<order id>" }), net].join("\n");
  } else if (intent === "claim_listing") {
    out = ["claim_listing marks a listing as claimed after an EIP-712 challenge is signed by a listed payTo address or the ERC-8004 owner. It is not run from plain text.",
      "Structured request: " + ex("claim_listing", { listingId: "<lst_... or svc_...>" }), net].join("\n");
  } else {
    out = ["verify is read-only. It checks signatures and on-chain facts for a trust manifest, attestation, agent card or registration, and returns evaluator reputation counts and service delivery scores with signature and evidence root.",
      "Structured request: " + ex("verify", { document: "<signed document>" }), net].join("\n");
  }
  return { intent, text: out, data };
}

const rpcErr = (id, code, message, status = 200) => ({ status, body: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } });
const isText = (p) => p && typeof p === "object" && (p.kind === "text" || p.type === "text" || (typeof p.text === "string" && p.data === undefined));
const isData = (p) => p && typeof p === "object" && p.data && typeof p.data === "object" && !Array.isArray(p.data);

function task({ id, message, text, data, extra }) {
  const taskId = "task-" + randomUUID();
  const contextId = message?.contextId && typeof message.contextId === "string" ? message.contextId.slice(0, 100) : "ctx-" + randomUUID();
  const now = new Date().toISOString();
  const parts = [{ kind: "text", text }, ...(data ? [{ kind: "data", data }] : [])];
  return { jsonrpc: "2.0", id: id ?? null, result: { kind: "task", id: taskId, contextId, status: { state: "completed", timestamp: now, message: { kind: "message", role: "agent", messageId: "m-" + randomUUID(), taskId, contextId, parts: [{ kind: "text", text }] } }, artifacts: [{ artifactId: "answer", name: "answer", parts }], metadata: { sideEffects: "none", ...extra } } };
}

/** JSON-RPC 2.0 entry. ctx: { router, tools, base, testnet }. Plain text is answered by plainTextReply; data parts run only read-only skills. */
export async function handleA2aJsonRpc(raw, ctx) {
  let b;
  try { b = JSON.parse(raw); } catch { return rpcErr(null, -32700, "parse error: body must be JSON-RPC 2.0", 400); }
  if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.method !== "string") return rpcErr(b?.id, -32600, "invalid request: a JSON-RPC 2.0 object with a method is required", 400);
  if (!A2A_METHODS.includes(b.method)) return rpcErr(b.id, -32601, "method not found; supported: " + A2A_METHODS.join(", "));
  const params = b.params && typeof b.params === "object" ? b.params : {};
  const message = params.message && typeof params.message === "object" ? params.message : params;
  const parts = Array.isArray(message.parts) ? message.parts.slice(0, 20) : [];
  const dataPart = parts.find(isData);
  if (dataPart) {
    const name = dataPart.data.skill ?? dataPart.data.skillId;
    const tool = ctx.tools.find((t) => t.name === name);
    if (!tool) return rpcErr(b.id, -32602, "unknown skill; one of " + ctx.tools.map((t) => t.name).join(", "));
    if (tool.config?.annotations?.readOnlyHint !== true) return rpcErr(b.id, -32602, name + " changes state or moves funds and is not run from this method; send the data part to " + ctx.base + "/a2a/v1/message:send");
    let out;
    try { out = await tool.handler(dataPart.data.arguments ?? dataPart.data.input ?? {}); } catch (e) { return rpcErr(b.id, -32602, String(e?.message ?? e).slice(0, 300)); }
    return { status: 200, body: task({ id: b.id, message, text: "Result of read-only skill " + name + " (structured data in the artifact).", data: out && typeof out === "object" ? out : { value: out }, extra: { readOnly: true, skill: name } }) };
  }
  const text = parts.filter(isText).map((p) => p.text).filter((s) => typeof s === "string").join("\n").trim() || (typeof message.text === "string" ? message.text.trim() : "");
  if (!text) return rpcErr(b.id, -32602, "message.parts needs a text part or a data part {skill, arguments}");
  const r = plainTextReply(text, ctx);
  return { status: 200, body: task({ id: b.id, message, text: r.text, data: r.data, extra: { readOnly: true, intent: r.intent } }) };
}
