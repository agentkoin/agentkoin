// The six MCP tools (also the six A2A skills): find_service, route_task, place_order, get_order, claim_listing, verify.
// Descriptions are factual and <= 300 chars. Units: USDC base units (6 decimals) as decimal strings.
import { z } from "zod";

const usdc = z.string().regex(/^[0-9]{1,18}$/).describe("USDC base units (6 decimals), decimal string");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const out = z.looseObject({});

/** ctx: { router, quote, openJob, jobStatus, verifyDocument, evaluatorReputation } */
export function routerTools(ctx) {
  const { router } = ctx;
  return [
    {
      name: "find_service",
      offline: true,
      config: {
        title: "Find services in the index",
        description: "Searches the AgentCoin cross-protocol index (A2A, MCP, x402, ERC-8004) by text, protocol, max price, min delivery score, claimed status, network. With id: one listing with skills, prices, call formats, score. Read-only.",
        inputSchema: { id: z.string().max(40).optional(), q: z.string().max(300).optional(), protocol: z.enum(["x402", "a2a", "mcp", "openapi", "erc8004"]).optional(), maxPrice: usdc.optional(), minScore: z.number().min(0).max(1).optional(), claimed: z.boolean().optional(), network: z.string().max(80).optional(), cursor: z.string().max(200).optional(), limit: z.number().int().min(1).max(50).optional(), skillsOffset: z.number().int().min(0).optional() },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => (a.id ? router.get(a.id, { skillsOffset: a.skillsOffset }) : router.search(a)),
    },
    {
      name: "route_task",
      offline: true,
      config: {
        title: "Route a task to ranked sellers",
        description: "Takes a task and budget; returns ranked candidate sellers with a quote (indexed or live), the exact request each seller expects, delivery score and available order modes. No payment. Read-only.",
        inputSchema: { task: z.string().min(2).max(2000), budget: usdc.optional(), constraints: z.object({ protocol: z.enum(["x402", "a2a", "mcp", "openapi", "erc8004"]).optional(), network: z.string().max(80).optional(), claimed: z.boolean().optional(), minScore: z.number().min(0).max(1).optional(), includeUnpriced: z.boolean().optional(), limit: z.number().int().min(1).max(20).optional() }).optional() },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => router.route(a),
    },
    {
      name: "place_order",
      config: {
        title: "Place an order (direct or escrow)",
        description: "direct: records an order and returns the seller's own x402 payment requirements (buyer pays seller; no custody). escrow: returns the fee quote and unsigned approve + JobEscrow.createAndFundFor txs. Without serviceId: quote + unsigned open_job txs.",
        inputSchema: {
          serviceId: z.string().max(40).optional(), skillId: z.string().max(300).optional(), mode: z.enum(["direct", "escrow"]).optional(), buyer: address.optional(), deadlineSeconds: z.number().int().min(600).max(2592000).optional(),
          provider: address.optional().describe("raw escrow job (no serviceId)"), evaluator: address.optional(), amount: usdc.optional(), specHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(), spec: z.string().max(10000).optional(),
        },
        outputSchema: out.shape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      handler: async (a) => {
        if (a.serviceId) return router.placeOrder({ serviceId: a.serviceId, skillId: a.skillId, mode: a.mode ?? "direct", buyer: a.buyer, deadlineSeconds: a.deadlineSeconds });
        if (!a.provider || !a.evaluator || !a.amount || !a.buyer) throw new Error("serviceId, or provider + evaluator + amount + buyer for a raw escrow job");
        const [q, txs] = await Promise.all([ctx.quote({ amount: a.amount, evaluator: a.evaluator }), ctx.openJob({ client: a.buyer, provider: a.provider, evaluator: a.evaluator, amount: a.amount, deadlineSeconds: a.deadlineSeconds ?? 3600, specHash: a.specHash, spec: a.spec })]);
        return { mode: "raw-escrow-job", quote: q, ...txs, agentcoin: router.footer({ verified: false, checks: { paymentRecorded: false } }) };
      },
    },
    {
      name: "get_order",
      config: {
        title: "Get or update an order",
        description: "Returns an order's status, payment tx, escrow job state, deliverable hash, verdict and signed delivery record. With receipt: records the payment tx and delivery hash first. With jobId only: on-chain escrow job status.",
        inputSchema: { orderId: z.string().max(40).optional(), jobId: z.string().regex(/^[0-9]+$/).optional(), receipt: z.object({ paymentTx: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(), jobId: z.string().regex(/^[0-9]+$/).optional(), deliverable: z.union([z.string().max(100000), z.record(z.string(), z.unknown())]).optional(), deliverableSha256: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(), latencyMs: z.number().int().min(0).optional() }).optional() },
        outputSchema: out.shape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      handler: async (a) => {
        if (a.orderId && a.receipt) return router.receipt(a.orderId, a.receipt);
        if (a.orderId) return router.getOrder(a.orderId);
        if (a.jobId) return ctx.jobStatus(a.jobId);
        throw new Error("orderId or jobId required");
      },
    },
    {
      name: "claim_listing",
      config: {
        title: "Claim a listing",
        description: "Without signature: returns the EIP-712 typed data and a well-known token for a listing. With claimant + expiresAt + signature (payTo or ERC-8004 owner), or method well-known: verifies and marks the listing claimed.",
        inputSchema: { serviceId: z.string().max(40), claimant: address.optional(), expiresAt: z.string().regex(/^[0-9]{1,12}$/).optional(), signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional(), method: z.enum(["eip712", "well-known"]).optional() },
        outputSchema: out.shape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      handler: async (a) => (a.signature || a.method === "well-known" ? router.claimVerify(a.serviceId, a) : router.claimChallenge(a.serviceId, a)),
    },
    {
      name: "verify",
      config: {
        title: "Verify a document, evaluator or service",
        description: "document: signature and on-chain checks of a trust manifest, attestation, agent card or registration. evaluator: raw reputation counts with tx evidence. serviceId: delivery score, signature and evidence-root check. Read-only.",
        inputSchema: { document: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(), expectedSigner: address.optional(), evaluator: address.optional(), serviceId: z.string().max(40).optional() },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => {
        const res = {};
        if (a.document !== undefined) {
          const doc = typeof a.document === "string" ? JSON.parse(a.document) : a.document;
          const r = await ctx.verifyDocument(doc, { expectedSigner: a.expectedSigner });
          res.document = { ...r, checks: (r.checks ?? []).map((x) => ({ ...x, detail: String(x.detail) })) };
        }
        if (a.evaluator) res.evaluator = await ctx.evaluatorReputation(a.evaluator);
        if (a.serviceId) res.service = { ...(await router.verifyScore(a.serviceId)), reputation: router.reputation(a.serviceId) };
        if (!Object.keys(res).length) throw new Error("document, evaluator or serviceId required");
        // footer: verified only if every requested signature/score check passed (evaluator counts are raw data, not a check)
        const parts = [];
        if (res.document) parts.push(res.document.valid === true);
        if (res.service) parts.push(router._scoreFooter(a.serviceId, res.service).verified);
        const checks = { ...(res.document ? { documentValid: res.document.valid === true } : {}), ...(res.service ? router._scoreFooter(a.serviceId, res.service).checks : {}) };
        res.agentcoin = router.footer({ serviceId: a.serviceId ?? null, verified: parts.length > 0 && parts.every(Boolean), checks });
        return res;
      },
    },
  ];
}
