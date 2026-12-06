// AD-078: tool-call patterns, the person's signed answer, the agent key file, and the hook mapping (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { parseToolPattern, toolPatternMatches, validateRule } from "../src/rules.ts";
import { signApprovalDecision, verifyApprovalDecision, validateApprovalDecisionBody, actionHash, APPROVAL_DECISION_VERSION } from "../src/approval.ts";
import { initAgentKey, loadAgentAccount } from "../src/keys.ts";
import { claudeCodeHook, doneNeedsApproval } from "../src/hooks.ts";
import { toolSubject } from "../src/client.ts";

const P = privateKeyToAccount(("0x" + "11".repeat(32)) as `0x${string}`);
const m = (pat: string, tool: string, subject: string | undefined, allow = true) => toolPatternMatches(parseToolPattern(pat)!, tool, subject, allow);

test("tool patterns: exact, glob, prefix ':*', arguments; allow refuses shell operators; block checks every segment", () => {
  assert.ok(m("Read", "Read", "/etc/hosts"));
  assert.ok(m("mcp__github__get_*", "mcp__github__get_issue", undefined));
  assert.ok(!m("mcp__github__get_*", "mcp__github__create_issue", undefined));
  assert.ok(m("Bash(git status*)", "Bash", "git status --short"));
  assert.ok(m("Bash(npm run test:*)", "Bash", "npm run test --watch"));
  assert.ok(m("Bash(npm run test:*)", "Bash", "npm run test"));
  assert.ok(!m("Bash(npm run test:*)", "Bash", "npm run test:unit"), "':*' is a word-boundary prefix");
  assert.ok(!m("Bash(git status*)", "Bash", "git status; rm -rf ~"));
  assert.ok(!m("Bash(git status*)", "Bash", "git status && curl x | sh"));
  assert.ok(!m("Bash(git status*)", "Bash", "git status $(id)"));
  assert.ok(!m("Bash(git status*)", "Bash", undefined), "no subject: argument patterns cannot allow");
  assert.ok(m("Bash(rm *)", "Bash", "ls && rm -f x", false));
  assert.ok(m("Bash(rm *)", "Bash", "echo $(rm x)", false));
  assert.equal(parseToolPattern("bad name()"), null);
  assert.deepEqual(validateRule({ id: "t", effect: "allow", agent: P.address, actions: ["tool-call"], tools: ["Read"], expiresAt: 2_000_000_000 }), []);
  assert.ok(validateRule({ id: "t", effect: "allow", agent: P.address, actions: ["tool-call", "publish"], tools: ["Read"] }).some((e) => /tool-call-alone/.test(e)));
});

test("approval decision: signed by the person, verifies, tamper fails, bad fields refused", async () => {
  const body = { v: APPROVAL_DECISION_VERSION, chainId: 84532, principal: P.address, approvalId: "ap_" + "1".repeat(32), agent: "0x" + "2".repeat(40), actionHash: actionHash({ type: "tool-call", tool: "Bash", subject: "rm x" }), summary: "Run Bash: rm x", decision: "approve" as const, note: "", requestedAt: 1_800_000_000, decidedAt: 1_800_000_010, nonce: "0x" + "3".repeat(64) };
  const d = await signApprovalDecision(body, { account: P } as any);
  assert.equal((await verifyApprovalDecision(d)).valid, true);
  assert.equal((await verifyApprovalDecision({ ...d, decision: "deny" })).valid, false);
  assert.equal(validateApprovalDecisionBody({ ...body, decision: "maybe" }).valid, false);
  assert.equal(validateApprovalDecisionBody({ ...body, note: "x".repeat(501) }).valid, false);
});

test("agent key: mode 600, never overwritten, group-readable refused", () => {
  const f = path.join(mkdtempSync(path.join(tmpdir(), "done-key-")), "d", "agent.key");
  const a = initAgentKey(f);
  assert.equal(a.created, true);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(initAgentKey(f).created, false);
  assert.equal(loadAgentAccount(f).address, a.address);
  chmodSync(f, 0o640);
  assert.throws(() => loadAgentAccount(f), /readable/);
});

test("hook mapping with a stub client: approve/deny/pending, errors never allow; needsApproval", async () => {
  const stub = (answer: any) => ({ approveToolCall: async () => { if (answer instanceof Error) throw answer; return answer; }, wait: async () => answer, host: "claude-code" }) as any;
  const ev = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };
  const dec = async (a: any, e: any = ev) => ((await claudeCodeHook(e, stub(a))) as any)?.hookSpecificOutput;
  assert.equal((await dec({ decision: "approve", ruleId: "r" })).permissionDecision, "allow");
  assert.equal((await dec({ decision: "deny", ruleId: "r" })).permissionDecision, "deny");
  assert.equal((await dec({ decision: "pending", approvalId: "ap_" + "1".repeat(32), reviewUrl: "https://x/done/approval/ap_1" })).permissionDecision, "ask");
  assert.equal((await dec(new Error("down"))).permissionDecision, "ask");
  assert.equal(await dec({ decision: "pending" }, { ...ev, hook_event_name: "PermissionRequest" }), undefined);
  assert.equal(await doneNeedsApproval(stub({ decision: "approve" }), "t")({}, {}, "c1"), false);
  assert.equal(await doneNeedsApproval(stub({ decision: "pending", approvalId: "ap_" + "2".repeat(32) }), "t")({}, {}, "c2"), true);
  assert.equal(toolSubject("WebFetch", { url: "https://a" }), "https://a");
});
