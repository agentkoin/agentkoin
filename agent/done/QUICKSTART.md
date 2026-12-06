# AgentKoin Done quickstart

Done is a permission layer for AI agents. A person loads permissions once. When an agent asks "may I do this?", Done answers at once:

- **approve**: a loaded permission covers it. The agent continues.
- **pending**: no permission covers it. The person gets a link and answers with a wallet or passkey signature. The agent gets an `approvalId` and can wait, poll, or receive a signed callback.
- **deny**: a block rule matches, or the slip was revoked or expired.

Done holds and moves no money. Payments, where they happen, are USDC on Base. There is no token. Beta limits for money permissions: at most 5 USDC per order, 25 USDC per slip, 30 days.

Package status: `@agentkoin/done` (npm) and `agentkoin-done` (PyPI) are not published yet. Until they are, the HTTP API and the MCP tools below are the supported interfaces.

## 0. Networks

| | Done API | Done MCP | Chain |
|---|---|---|---|
| Testnet | `https://testnet.agentcoinhq.com/done/v1` | `https://testnet.agentcoinhq.com/done/mcp` | Base Sepolia 84532 |
| Mainnet | `https://agentcoinhq.com/done/v1` | `https://agentcoinhq.com/done/mcp` | Base 8453 |

Other machine-readable files: `/done/openapi.json`, `/done/quickstart.md`, `/done/v1/revocations.json`.

## 1. Agent key (1 min)

Every request is signed by the agent (EIP-191), so Done knows which agent is asking.

```bash
npm install -g @agentkoin/done
agentkoin-done init      # creates ~/.agentkoin/done/agent.key (mode 600); prints only the address
agentkoin-done whoami
```

The key file never leaves the machine. Set `AGENTKOIN_DONE_KEY_FILE` to use another path.

## 2. Load permissions (3 min, done by the person)

```bash
agentkoin-done rules-template > rules.json   # example tool-call rules for this agent address
```

1. Open `https://testnet.agentcoinhq.com/done/app` (mainnet: `https://agentcoinhq.com/done/app`).
2. Sign in with a wallet or a passkey.
3. Paste the rules under "Loaded permissions" and sign once.

A tool-call rule looks like this:

```json
[
  { "id": "read-only-git", "effect": "allow", "agent": "0xAgentAddress", "actions": ["tool-call"],
    "tools": ["Bash(git status*)", "Bash(git diff*)", "Read", "mcp__github__get_*"], "expiresAt": 1799999999 },
  { "id": "no-destructive", "effect": "block", "agent": "*", "actions": ["tool-call"],
    "tools": ["Bash(rm -rf*)", "Bash(sudo *)"] }
]
```

Pattern rules:

- `Name` covers every call of that tool. `Name(glob)` matches the call's subject: the command for Bash, the path for Read, Write and Edit, the URL for WebFetch.
- `*` matches anything, `?` one character. `Bash(npm run test:*)` matches `npm run test` and `npm run test ...`.
- An allow pattern with arguments never covers a subject containing `;`, `&`, `|`, a backtick, `<`, `>`, `$(` or a newline. Those calls go to the person.
- Block patterns are also matched against each part of a chained command, so `Bash(rm *)` matches `ls && rm -rf x`.
- Block rules with agent `"*"` apply to every agent. Allow rules name the agent address (or `"*"` for agents holding a slip from this person).
- Allow rules need `expiresAt` (at most 90 days). Optional: `hosts` (e.g. `["claude-code"]`), `notBefore`, `hoursUtc`.

## 3. Claude Code hook (2 min)

`.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*",
        "hooks": [ { "type": "command", "timeout": 300,
          "command": "agentkoin-done hook claude-code --principal 0xYourAddress --wait 240" } ] }
    ]
  }
}
```

The hook reads the tool call on stdin and prints:

```json
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"AgentKoin Done: approved by rule read-only-git (ap_...)"}}
```

| Done answer | Claude Code |
|---|---|
| approve | `allow`, the tool runs |
| deny | `deny`, with the rule id in the reason |
| pending | waits up to `--wait` seconds for the person's answer on the approval page, then `allow` or `deny`; with no answer, `ask` (the normal Claude Code prompt, with the Done link in the reason) |
| Done unreachable | `ask` (never `allow`); `--on-error deny` refuses instead |

`--no-subject` sends only a hash of the tool input. Argument patterns then never match, so those calls go to the person. The same command works for the `PermissionRequest` event (allow, deny, or no output when pending).

## 4. OpenAI Agents SDK (TypeScript)

```ts
import { tool } from "@openai/agents";
import { z } from "zod";
import { DoneClient, doneNeedsApproval, waitForInterruptions } from "@agentkoin/done";

const done = new DoneClient({ network: "base-sepolia", principal: "0xYourAddress", host: "openai-agents" });
const payInvoice = tool({
  name: "pay_invoice",
  description: "Pay an invoice in USDC",
  parameters: z.object({ payee: z.string(), amountUsdc: z.string() }),
  needsApproval: doneNeedsApproval(done, "pay_invoice"), // false when a loaded rule covers the call
  execute: async (input) => { /* ... */ },
});
// after run(): if result.interruptions has items, Done has the pending approvals
await waitForInterruptions(done, result, { timeoutMs: 240_000 }); // approves or rejects each item as the person answered
// then: await run(agent, result.state)
```

## 5. x402 client

```ts
import { x402Client } from "@x402/core/client";
import { DoneClient, doneBeforePayment } from "@agentkoin/done";

const done = new DoneClient({ network: "base-sepolia", principal: "0xYourAddress", host: "x402" });
const client = new x402Client().onBeforePaymentCreation(doneBeforePayment(done));
// payments a loaded money rule covers proceed; others abort with the Done review link in the reason
```

## 6. Python

```bash
pip install agentkoin-done
python -m agentkoin_done init
python -m agentkoin_done hook claude-code --principal 0xYourAddress --wait 240
```

```python
from agentkoin_done import DoneClient
done = DoneClient(network="base-sepolia", principal="0xYourAddress")
r = done.approve_tool_call("Bash", {"command": "git status"})
if r["decision"] == "pending":
    r = done.wait(r["approvalId"], timeout=240)
```

## 7. HTTP and MCP without the package

`POST /done/v1/approve` with `{ "presentation": {...}, "principal": "0x...", "reason": "...", "callbackUrl": "https://..." }`. The presentation is `{v: "agentkoin-done-presentation/v1", mandateId, action, nonce, issuedAt}` plus `agentSig`, an EIP-191 signature over keccak256 of the RFC 8785 JSON of those five fields. `mandateId` is the slip id, or 32 zero bytes without a slip. `issuedAt` must be within 5 minutes; each nonce is single-use.

A tool-call action: `{ "type": "tool-call", "tool": "Bash", "host": "claude-code", "subject": "git status", "argsHash": "0x...", "summary": "..." }`.

Poll a pending answer with `GET /done/v1/approvals/{approvalId}`. MCP clients call `approve_action` on `/done/mcp` (Done tools only) or `/mcp` (all AgentKoin tools).

## 8. Verify a callback

Callbacks are signed EIP-191 over the exact body by the Done issuer `0x222F02C6ca770a5dFE547d6835CEB11FC0ab871c`, in the headers `x-agentkoin-done-signer` and `x-agentkoin-done-signature`. At most 3 attempts. `verifyCallback(body, headers)` in the package checks the signer, the signature and `sentAt` (15 minutes by default).

On testnet only, `https://testnet.agentcoinhq.com/done/v1/callback-test/rc_<32 hex>` accepts callbacks for testing: pass it as `callbackUrl`, then `GET` the same URL to read what arrived (kept 1 hour; only bodies signed by the issuer are kept; `?fail=1` answers 503 to the first delivery so the retry can be seen).

## Limits

- Done answers only where the agent platform lets an outside program decide: hooks, `needsApproval`, MCP tools, HTTP.
- It cannot press buttons inside another app's screen. MCP elicitation, Stripe Issuing and Coinbase AgentKit hooks are not supported yet.
- The subject of a tool call (for example a shell command) is sent to Done and stored with the approval for up to 8 days. Use `--no-subject` to send only its hash.
