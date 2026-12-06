// AD-078: OpenAPI 3.1 description of the AgentKoin Done agent API (/done/v1/*), served at /done/openapi.json.
// Separate from the site /openapi.json (a pinned artifact), so adding Done does not change that file.
const obj = { type: "object" };
const ok = (d) => ({ 200: { description: d, content: { "application/json": { schema: obj } } } });
const body = (d) => ({ required: true, content: { "application/json": { schema: { ...obj, description: d } } } });

export function doneOpenapi({ publicUrl, chainId, issuer }) {
  return {
    openapi: "3.1.0",
    info: {
      title: "AgentKoin Done API",
      version: "1.1.0",
      description: `Permission layer for AI agents on chain ${chainId}. Loaded permissions answer at once; requests no permission covers wait for the person. Every agent request carries an agentkoin-done-presentation/v1 signed by the agent key (EIP-191 over keccak256 of the RFC 8785 JSON of {v, mandateId, action, nonce, issuedAt}). Decisions sent to callbacks are signed by the issuer ${issuer ?? "(not configured)"}.`,
      license: { name: "MIT" },
    },
    servers: [{ url: String(publicUrl ?? "").replace(/\/$/, "") || "/" }],
    paths: {
      "/done/v1": { get: { summary: "Done index: endpoints, chain, issuer, passkey RP ID", responses: ok("index") } },
      "/done/v1/approve": { post: { summary: "Ask whether an action is approved. action.type: open-order, pay-order, publish or tool-call. Answers approve, pending (with approvalId, reviewUrl, pollUrl) or deny.", requestBody: body("{presentation, principal? (required without slip), slip?, reason?, callbackUrl? (https)}"), responses: ok("decision") } },
      "/done/v1/approvals/{id}": { get: { summary: "Poll one approval: pending, approved, denied, revoked or expired", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", pattern: "^ap_[0-9a-f]{32}$" } }], responses: ok("approval") } },
      "/done/v1/approvals/{id}/decision": { post: { summary: "The person's signed answer (agentkoin-done-approval-decision/v1, EIP-712 DoneApprovalDecision). Not an agent call.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: body("signed decision"), responses: ok("approval") } },
      "/done/v1/prepare": { post: { summary: "Build the exact object a person signs (kind: mandate, signoff, revocation, permissions, approval)", requestBody: body("{kind, principal, ...}"), responses: ok("typed data to sign") } },
      "/done/v1/permissions": { post: { summary: "Load a signed agentkoin-done-permissions/v1 rule set (replaces the previous set)", requestBody: body("signed permission set"), responses: { 201: { description: "loaded" } } }, get: { summary: "The signed-in person's loaded rules (Bearer session)", responses: ok("permissions") } },
      "/done/v1/drafts": { post: { summary: "Draft a permission slip from a task (nothing stored)", requestBody: body("{task, agent:{address}, hints?, context?, checklist?}"), responses: ok("draft with reviewUrl") } },
      "/done/v1/check": { post: { summary: "Check one action against a signed slip and the loaded rules (records nothing)", requestBody: body("{slip, action?, presentation?}"), responses: ok("allowed | needs-human | denied") } },
      "/done/v1/signoffs": { post: { summary: "Ask the person to sign off finished work", requestBody: body("{slip, proof, presentation, orderId?, summary?, amount?, callbackUrl?}"), responses: { 201: { description: "pending card" } } } },
      "/done/v1/signoffs/{id}": { get: { summary: "Sign-off state", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: ok("card") } },
      "/done/v1/revocations.json": { get: { summary: "Signed list of stopped slips (issuer EIP-191, maxAge 60 s)", responses: ok("revocation list") } },
    },
    "x-agentkoin-done": {
      toolCallRules: "rule {id, effect: allow|block, agent: address|*, actions: [\"tool-call\"], tools: [\"Bash(git status*)\", \"mcp__github__*\"], hosts?: [\"claude-code\"], expiresAt (allow)}. Allow patterns with arguments never cover a subject containing ; & | ` < > $( or a newline.",
      mcp: "/done/mcp",
      quickstart: "/done/quickstart.md",
    },
  };
}
