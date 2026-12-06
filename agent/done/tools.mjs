// AD-068 M2a/M2b: the AgentKoin Done MCP tools (five from M2a, approve_action from M2b). Added to the served tool list only when the Done flag is on; the public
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

export const DONE_TOOL_NAMES = ["draft_permission", "get_permission_status", "check_mandate", "request_signoff", "get_signoff", "approve_action"];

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
        description: "Checks one action against a signed slip and the user's loaded rules. allowed: covered, no human step. needs-human: not covered, ask via approve_action. denied: block rule, bad signature, wrong chain or agent, revoked or expired. Records nothing. Read-only.",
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
        inputSchema: { slip: obj, proof: obj.describe("agentkoin-done-proof/v1"), presentation: obj.describe("agentkoin-done-presentation/v1, action submit-for-signoff"), orderId: z.string().max(80).optional(), summary: z.string().max(500).optional().describe("shown to the user labeled as the agent's words"), amount: z.string().regex(/^[0-9]{1,18}$/).optional().describe("USDC base units"), callbackUrl: z.string().url().max(2000).optional().describe("https URL for the decision (signed body)") },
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
        description: "Returns a sign-off card (so_) or approval (ap_) state. Sign-off: pending, approved, rejected, partial or expired, with the user's signed decision. Approval: pending, approved (with slip if a person signed), denied, revoked or expired. Read-only.",
        inputSchema: { signoffId: z.string().regex(/^(so|ap)_[0-9a-f]{32}$/) },
        outputSchema: out.shape,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handler: async (a) => (await svc()).getSignoff(a.signoffId),
    },
    {
      name: "approve_action",
      offline: true,
      config: {
        title: "Ask whether an action is approved (answers at once)",
        description: "Answers an approval prompt now (pay, open order, publish or tool call). approve: the slip or a loaded rule covers it (logged with rule id). pending: a person must say yes; returns review link, approvalId and poll hints. deny: block rule, bad signature, revoked or expired.",
        inputSchema: {
          presentation: obj.describe("agentkoin-done-presentation/v1 signed by the agent; its action is the request (open-order, pay-order, publish, or tool-call {tool, host?, subject?, argsHash?, summary?}). mandateId = the slip id, or 0x00..00 with no slip"),
          slip: obj.optional().describe("signed agentkoin-done-mandate/v1, if the agent has one"),
          principal: address.optional().describe("the user's address; required without a slip"),
          reason: z.string().max(500).optional().describe("shown to the person, labeled as the agent's words"),
          callbackUrl: z.string().url().max(2000).optional().describe("https URL that receives the decision (signed body); at most 3 attempts"),
        },
        outputSchema: out.shape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      handler: async (a) => {
        if (typeof ctx.callerIp === "function" && ctx.admitWrite) {
          const ip = ctx.callerIp();
          if (!ip) throw new DoneError(429, "RATE_LIMIT", "caller address unknown; write refused");
          if (!ctx.admitWrite(ip)) throw new DoneError(429, "RATE_LIMIT", "Done writes are capped per IP per hour", { retryAfterSeconds: 3600 });
        }
        return (await svc()).approve(a);
      },
    },
  ]);
}
