// AD-078: framework hooks for AgentKoin Done.
//   Claude Code: PreToolUse / PermissionRequest command hook (stdin JSON in, stdout JSON out).
//   OpenAI Agents SDK: needsApproval for tool(), and a helper that resolves run interruptions from Done decisions.
//   x402 client: onBeforePaymentCreation hook that aborts unless Done approves the payment.
// Mapping: approve -> allow, deny -> deny, pending -> ask (the platform's own prompt; the Done review link is in the
// reason) or, with waitSeconds, the person's signed answer on the Done approval page.
import { DoneClient, type ApprovalAnswer } from "./client.ts";

export interface ClaudeHookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  session_id?: string;
  cwd?: string;
  [k: string]: unknown;
}
export interface HookOptions {
  /** Seconds to wait for the person on a pending answer before falling back to "ask". 0 = do not wait. */
  waitSeconds?: number;
  /** Do not send the command / path / URL, only its hash (argument patterns then never match). */
  sendSubject?: boolean;
  /** On a Done error: "ask" (default) shows the platform prompt; "deny" refuses. Never "allow". */
  onError?: "ask" | "deny";
  intervalMs?: number;
}

function reasonFor(a: ApprovalAnswer): string {
  if (a.decision === "approve") return `AgentKoin Done: approved${a.ruleId ? ` by rule ${a.ruleId}` : a.coveredBy === "slip" ? " by the slip" : " by the person"}${a.approvalId ? ` (${a.approvalId})` : ""}`;
  if (a.decision === "deny") return `AgentKoin Done: denied${a.ruleId ? ` by rule ${a.ruleId}` : ""}${a.reasons?.length ? ` (${a.reasons.slice(0, 3).join(", ")})` : ""}${a.note ? `; note: ${String(a.note).slice(0, 200)}` : ""}`;
  return `AgentKoin Done: no loaded permission covers this; the person can answer at ${a.reviewUrl ?? "the Done app"}${a.approvalId ? ` (${a.approvalId})` : ""}`;
}

/** Asks Done about one tool call; waits for the person up to waitSeconds when the answer is pending. */
export async function decideToolCall(client: DoneClient, t: { tool: string; input?: unknown; host?: string; summary?: string }, o: HookOptions = {}): Promise<ApprovalAnswer> {
  let a = await client.approveToolCall({ ...t, sendSubject: o.sendSubject });
  if (a.decision === "pending" && a.approvalId && (o.waitSeconds ?? 0) > 0) a = await client.wait(a.approvalId, { timeoutMs: (o.waitSeconds ?? 0) * 1000, intervalMs: o.intervalMs });
  return a;
}

/** Claude Code command hook: returns the JSON object to print on stdout (exit 0), or null to print nothing. */
export async function claudeCodeHook(input: ClaudeHookInput, client: DoneClient, o: HookOptions = {}): Promise<Record<string, unknown> | null> {
  const event = input.hook_event_name === "PermissionRequest" ? "PermissionRequest" : "PreToolUse";
  const tool = String(input.tool_name ?? "");
  let a: ApprovalAnswer;
  try {
    a = await decideToolCall(client, { tool, input: input.tool_input ?? {}, host: client.host ?? "claude-code" }, o);
  } catch (e: any) {
    const why = `AgentKoin Done unavailable (${String(e?.code ?? e?.message ?? e).slice(0, 120)})`;
    if (event === "PermissionRequest") return o.onError === "deny" ? { hookSpecificOutput: { hookEventName: event, decision: { behavior: "deny", message: why } } } : null;
    return { hookSpecificOutput: { hookEventName: event, permissionDecision: o.onError === "deny" ? "deny" : "ask", permissionDecisionReason: why } };
  }
  if (event === "PermissionRequest") {
    if (a.decision === "approve") return { hookSpecificOutput: { hookEventName: event, decision: { behavior: "allow" } } };
    if (a.decision === "deny") return { hookSpecificOutput: { hookEventName: event, decision: { behavior: "deny", message: reasonFor(a) } } };
    return null; // pending: Claude Code shows its normal permission dialog
  }
  const permissionDecision = a.decision === "approve" ? "allow" : a.decision === "deny" ? "deny" : "ask";
  return { hookSpecificOutput: { hookEventName: event, permissionDecision, permissionDecisionReason: reasonFor(a) } };
}

/** OpenAI Agents SDK: use as tool({ needsApproval: doneNeedsApproval(client, "pay_invoice") }). true = the run pauses. */
export function doneNeedsApproval(client: DoneClient, toolName: string, o: { host?: string } = {}) {
  return async (_ctx: unknown, input: unknown, callId?: string): Promise<boolean> => {
    try {
      const a = await client.approveToolCall({ tool: toolName, input, host: o.host ?? client.host ?? "openai-agents" });
      if (a.decision === "approve") return false;
      if (a.decision === "pending" && callId && a.approvalId) pendingByCall.set(callId, a.approvalId);
      return true;
    } catch {
      return true; // Done unreachable: pause for a person, never run unasked
    }
  };
}
const pendingByCall = new Map<string, string>();

/**
 * OpenAI Agents SDK: for each interruption from a run, waits for the person's Done answer and calls
 * state.approve(item) or state.reject(item). Items with no Done approval (or still pending at the timeout) are left
 * as they are. Returns the counts; then pass result.state back to run() to continue.
 */
export async function waitForInterruptions(client: DoneClient, result: { interruptions?: any[]; state: { approve: (i: any) => void; reject: (i: any) => void } }, o: { timeoutMs?: number; intervalMs?: number } = {}): Promise<{ approved: number; rejected: number; open: number }> {
  let approved = 0, rejected = 0, open = 0;
  for (const item of result.interruptions ?? []) {
    const callId = item?.rawItem?.callId ?? item?.rawItem?.id;
    const id = callId ? pendingByCall.get(callId) : undefined;
    if (!id) {
      open++;
      continue;
    }
    const a = await client.wait(id, o);
    if (a.decision === "approve") (result.state.approve(item), approved++, pendingByCall.delete(callId));
    else if (a.decision === "deny") (result.state.reject(item), rejected++, pendingByCall.delete(callId));
    else open++;
  }
  return { approved, rejected, open };
}

/** x402 client: client.onBeforePaymentCreation(doneBeforePayment(done)). Aborts unless Done approves the payment. */
export function doneBeforePayment(client: DoneClient, o: { principal?: string; reason?: string } = {}) {
  return async (ctx: { selectedRequirements: { amount: string; payTo: string; network?: string; asset?: string }; paymentRequired?: { resource?: { url?: string } } }): Promise<void | { abort: true; reason: string }> => {
    const req = ctx?.selectedRequirements;
    try {
      const a = await client.approve({ action: { type: "pay-order", amount: String(req.amount), payee: req.payTo, rail: "agentkoin" }, principal: o.principal, reason: o.reason ?? (ctx.paymentRequired?.resource?.url ? `x402 payment for ${ctx.paymentRequired.resource.url}`.slice(0, 500) : undefined) });
      if (a.decision === "approve") return;
      return { abort: true, reason: a.decision === "pending" ? `AgentKoin Done: waiting for the person (${a.reviewUrl ?? a.approvalId})` : reasonFor(a) };
    } catch (e: any) {
      return { abort: true, reason: `AgentKoin Done unavailable (${String(e?.message ?? e).slice(0, 120)})` };
    }
  };
}
