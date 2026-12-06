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
      "/done/v1/approvals/{id}/decision": { post: { summary: "The person's signed answer (agentkoin-done-approval-decision/v1, EIP-712 DoneApprovalDecision; or /v2 with permissionSetId plus the permissionSet from prepare, EIP-712 DoneApprovalDecisionWithRules: approve and always allow in one signature). Not an agent call.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: body("signed decision"), responses: ok("approval") } },
      "/done/v1/prepare": { post: { summary: "Build the exact object a person signs (kind: mandate, signoff, revocation, permissions, approval)", requestBody: body("{kind, principal, ...}"), responses: ok("typed data to sign") } },
      "/done/v1/permissions": { post: { summary: "Load a signed agentkoin-done-permissions/v1 or v2 rule set (replaces the previous set). v2 adds effect ask, mode full (one agent, ceiling at most 25 USDC, at most 7 days), period day|week|month, and tz/days/hours windows", requestBody: body("signed permission set"), responses: { 201: { description: "loaded" } } }, get: { summary: "The signed-in person's loaded rules (Bearer session)", responses: ok("permissions") } },
      "/done/v1/drafts": { post: { summary: "Draft a permission slip from a task (nothing stored)", requestBody: body("{task, agent:{address}, hints?, context?, checklist?}"), responses: ok("draft with reviewUrl") } },
      "/done/v1/check": { post: { summary: "Check one action against a signed slip and the loaded rules (records nothing)", requestBody: body("{slip, action?, presentation?}"), responses: ok("allowed | needs-human | denied") } },
      "/done/v1/signoffs": { post: { summary: "Ask the person to sign off finished work", requestBody: body("{slip, proof, presentation, orderId?, summary?, amount?, callbackUrl?}"), responses: { 201: { description: "pending card" } } } },
      "/done/v1/signoffs/{id}": { get: { summary: "Sign-off state", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: ok("card") } },
      "/done/v1/sellers": { get: { summary: "Exchange sellers a person can pick in the rule editor (public, cached 60 s)", responses: ok("agentkoin-done-sellers/v1") } },
      "/done/v1/agents": { get: { summary: "Agents that have asked this person (needs a Done session: Authorization Bearer dst_...)", responses: ok("agents") } },
      "/done/v1/agents/{address}": { post: { summary: "Name an agent (label 1..40 chars) (needs a Done session)", parameters: [{ name: "address", in: "path", required: true, schema: { type: "string" } }], requestBody: body("{label}"), responses: ok("address, label") } },
      "/done/v1/tools": { get: { summary: "Tool patterns this person's agents have used, most seen first; ?agent=address narrows it (needs a Done session)", responses: ok("tools") } },
      "/done/v1/activity": { get: { summary: "Answered and waiting requests, newest first, 30 per page; ?before=unix seconds pages back (needs a Done session)", responses: ok("items, next") } },
      "/done/v1/notify": {
        get: { summary: "Alert settings: push, email, remind, onTimeout (deny or wait), quiet hours, channels available (needs a Done session)", responses: ok("agentkoin-done-notify/v1") },
        post: { summary: "Change alert settings {push?, email?, remind?, onTimeout?, quietFrom?, quietTo?, tz?}. No answer counts as No unless onTimeout is wait (needs a Done session)", requestBody: body("settings"), responses: ok("agentkoin-done-notify/v1") },
      },
      "/done/v1/notify/email": { post: { summary: "Set the alert email address {email} and send a confirmation link; null removes it. 503 EMAIL_NOT_CONFIGURED when the service has no email key (needs a Done session)", requestBody: body("{email}"), responses: ok("email, verified") } },
      "/done/v1/notify/email/verify": { get: { summary: "Open the confirmation link from the email (?t=token, one use, 24 h); redirects to the dashboard", responses: { 303: { description: "redirect to /done/app" } } } },
      "/done/v1/push/key": { get: { summary: "The VAPID public key for web push (503 PUSH_NOT_CONFIGURED when unset)", responses: ok("publicKey") } },
      "/done/v1/push/subscribe": { post: { summary: "Save a browser push subscription {endpoint, keys:{p256dh, auth}}; only browser push services are accepted (needs a Done session)", requestBody: body("subscription"), responses: { 201: { description: "subscribed", content: { "application/json": { schema: obj } } } } } },
      "/done/v1/push/unsubscribe": { post: { summary: "Remove a push subscription {endpoint} (needs a Done session)", requestBody: body("{endpoint}"), responses: ok("unsubscribed") } },
      "/done/v1/revocations.json": { get: { summary: "Signed list of stopped slips (issuer EIP-191, maxAge 60 s)", responses: ok("revocation list") } },
    },
    "x-agentkoin-done": {
      toolCallRules: "rule {id, effect: allow|block, agent: address|*, actions: [\"tool-call\"], tools: [\"Bash(git status*)\", \"mcp__github__*\"], hosts?: [\"claude-code\"], expiresAt (allow)}. Allow patterns with arguments never cover a subject containing ; & | ` < > $( or a newline.",
      mcp: "/done/mcp",
      quickstart: "/done/quickstart.md",
    },
  };
}
