# @agentkoin/done

Agent SDK and CLI for AgentKoin Done, a permission layer for AI agents. A person loads permissions once; Done answers each agent request with `approve` (a loaded permission covers it), `pending` (the person answers with a wallet or passkey signature) or `deny` (a block rule, or a revoked or expired slip). Done holds and moves no money.

- Node.js 22.18 or later. ESM. License MIT.
- The agent key is a local file (default `~/.agentkoin/done/agent.key`, mode 600). It is never printed or sent; requests carry EIP-191 signatures made with it.
- Networks: `base-sepolia` (default, `https://testnet.agentcoinhq.com`) and `base` (`https://agentcoinhq.com`).

## CLI

```bash
agentkoin-done init                      # create the agent key; prints the address
agentkoin-done whoami
agentkoin-done rules-template            # example tool-call rules for this agent
agentkoin-done tool-call --principal 0xYou --tool Bash --input '{"command":"git status"}'
agentkoin-done wait ap_...               # poll until the person answers
agentkoin-done hook claude-code --principal 0xYou --wait 240   # Claude Code PreToolUse / PermissionRequest hook
agentkoin-done verify-callback --body body.json --signer 0x... --signature 0x...
```

Exit codes: 0 approve or ok, 1 deny or error, 2 usage, 3 pending.

## Library

```ts
import { DoneClient, claudeCodeHook, doneNeedsApproval, waitForInterruptions, doneBeforePayment, verifyCallback } from "@agentkoin/done";

const done = new DoneClient({ network: "base-sepolia", principal: "0xYou" });
const r = await done.approveToolCall({ tool: "Bash", input: { command: "git push" } });
// r.decision: "approve" | "pending" | "deny"; pending carries approvalId and reviewUrl
if (r.decision === "pending") await done.wait(r.approvalId!, { timeoutMs: 240_000 });
```

- `approve({ action, principal?, slip?, reason?, callbackUrl? })`: any Done action (`open-order`, `pay-order`, `publish`, `tool-call`).
- `approveToolCall({ tool, input, host?, summary?, sendSubject? })`: sends the tool name, the subject rules match against (Bash command, file path, URL), and keccak256 of the RFC 8785 JSON of the full input. `sendSubject: false` sends only the hash.
- `wait(approvalId, { timeoutMs, intervalMs })`, `getApproval(id)`, `check()`, `draft()`, `signPresentation()`.
- `verifyCallback(body, headers, { issuer?, maxAgeSeconds? })`: checks the issuer signature (`0x222F02C6ca770a5dFE547d6835CEB11FC0ab871c`) over the exact body bytes and `sentAt`.
- Hooks: `claudeCodeHook(input, client, { waitSeconds })`, `doneNeedsApproval(client, toolName)` and `waitForInterruptions(client, result)` for the OpenAI Agents SDK, `doneBeforePayment(client)` for the x402 client `onBeforePaymentCreation` hook.

The package also contains the Done object formats (permission slips, sign-offs, revocations, permission sets, approval decisions) with offline signing and verification.

Docs: https://agentcoinhq.com/done/quickstart · API: https://agentcoinhq.com/done/openapi.json
