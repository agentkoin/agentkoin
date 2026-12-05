// AD-068 M2a: the five AgentKoin Done MCP tools. Added to the served tool list only when the Done flag is on; the public
// tools manifest is regenerated in M2b after Carter's yes. Descriptions are factual and <= 300 chars; every response has a
// typed nextStep field. Revoke and decide are not agent tools: only the slip's signer can sign them.
import { z } from "zod";
import { completeAnnotations } from "../router/tools.mjs";
import { DoneError } from "./service.mjs";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const usdcDec = z.string().regex(/^[0-9]{1,9}(\.[0-9]{1,6})?$/).describe("USDC amount as a decimal string, e.g. \"2.5\"");
const obj = z.record(z.string(), z.unknown());
const out = z.looseObject({});

export const DONE_TOOL_NAMES = ["draft_permission", "get_permission_status", "check_mandate", "request_signoff", "get_signoff"];

/** ctx: { service: () => Promise<DoneService>, admitWrite?: (ip) => bool, callerIp?: () => string|null } */
export function doneTools(ctx) {
  const svc = () => ctx.service();
  return completeAnnotations([
    {
      name: "draft_permission",
      offline: true,
      config: {
        title: "Draft a permission slip for the user to approve",
        description: "Builds an agentkoin-done-draft/v1 from the task, user hints and context: limits, ask-first rules, expiry, finished-means checklist. Returns the plain sentence, warnings, at most 3 questions and a review link. Nothing is stored. Read-only.",
        inputSchema: {
          task: z.string().min(2).max(2000),
          agent: z.object({ address, erc8004Id: z.string().regex(/^[0-9]{1,30}$/).optional() }),
          checklist: obj.optional().describe("agentkoin-done-checklist/v1"),
          hints: z.object({ maxPerOrderUsdc: usdcDec.optional(), maxTotalUsdc: usdcDec.optional(), maxOpenOrders: z.number().int().min(1).max(10).optional(), expiresInHours: z.number().min(1).max(720).optional(), humanSignoff: z.boolean().optional(), allowPublish: z.boolean().optional(), allowedPayees: z.array(address).max(20).optional(), allowedSkills: z.array(z.string().max(120)).max(20).optional() }).optional().describe("explicit user words only"),
          context: z.object({ wallet: address.optional().describe("user's wallet, if known"), budgetHintUsdc: usdcDec.optional(), listingPriceUsdc: usdcDec.optional(), sellerHints: z.array(z.string().max(120)).max(10).optional() }).optional(),
        },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => (await svc()).draft(a),
    },
    {
      name: "get_permission_status",
      offline: true,
      config: {
        title: "Get a permission slip's status",
        description: "With draftNonce: returns waiting, declined, or signed with the slip (delivered once, then deleted from the mailbox; keep it). With slip: active, expired, revoked or not-yet-valid, plus remaining limits. Read-only.",
        inputSchema: { draftNonce: hex32.optional(), draftHash: hex32.optional(), slip: obj.optional().describe("signed agentkoin-done-mandate/v1") },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => (await svc()).status(a),
    },
    {
      name: "check_mandate",
      offline: true,
      config: {
        title: "Check an action against a permission slip",
        description: "Checks one action (open-order, pay-order, submit-for-signoff, publish, release) against a signed slip: signature, time, revocation, limits, payees, ask-first rules. Returns allowed, needs-human or denied with reason codes and remaining limits. Records nothing. Read-only.",
        inputSchema: { slip: obj.describe("signed agentkoin-done-mandate/v1"), action: obj.optional().describe("{type, amount?, payee?, skill?, orderId?, checklistHash?, rail?}"), presentation: obj.optional().describe("agentkoin-done-presentation/v1 signed by the agent") },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => (await svc()).check(a),
    },
    {
      name: "request_signoff",
      offline: true,
      config: {
        title: "Ask the user to sign off finished work",
        description: "Creates a pending sign-off card from a slip, a done-proof/v1 with outcome done for the slip's checklist, and an agent presentation (action submit-for-signoff). Idempotent per slip, proof and orderId. Returns signoffId, link, expiry. The user decides; the agent cannot.",
        inputSchema: { slip: obj, proof: obj.describe("agentkoin-done-proof/v1"), presentation: obj.describe("agentkoin-done-presentation/v1, action submit-for-signoff"), orderId: z.string().max(80).optional(), summary: z.string().max(500).optional().describe("shown to the user labeled as the agent's words"), amount: z.string().regex(/^[0-9]{1,18}$/).optional().describe("USDC base units") },
        outputSchema: out.shape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      handler: async (a) => {
        if (typeof ctx.callerIp === "function" && ctx.admitWrite) {
          const ip = ctx.callerIp();
          if (!ip) throw new DoneError(429, "RATE_LIMIT", "caller address unknown; write refused");
          if (!ctx.admitWrite(ip)) throw new DoneError(429, "RATE_LIMIT", "Done writes are capped per IP per hour", { retryAfterSeconds: 3600 });
        }
        return (await svc()).requestSignoff(a);
      },
    },
    {
      name: "get_signoff",
      offline: true,
      config: {
        title: "Get a sign-off decision",
        description: "Returns a sign-off card's state: pending, approved, rejected, partial or expired; when decided, the user's signed agentkoin-done-signoff/v1 and payoutBps. No response by expiresAt counts as reject. Read-only.",
        inputSchema: { signoffId: z.string().regex(/^so_[0-9a-f]{32}$/) },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => (await svc()).getSignoff(a.signoffId),
    },
  ]);
}
