# agentkoin-done

Python client for AgentKoin Done, a permission layer for AI agents. A person loads permissions once; Done answers each request with `approve` (a loaded permission covers it), `pending` (the person answers with a wallet or passkey signature) or `deny` (a block rule, or a revoked or expired slip). Done holds and moves no money.

The agent key is a local file (default `~/.agentkoin/done/agent.key`, mode 600, shared with the npm package `@agentkoin/done`). It is never printed or sent.

```bash
pip install agentkoin-done
python -m agentkoin_done init
python -m agentkoin_done tool-call --principal 0xYou --tool Bash --input '{"command": "git status"}'
python -m agentkoin_done hook claude-code --principal 0xYou --wait 240   # Claude Code PreToolUse hook
```

```python
from agentkoin_done import DoneClient, verify_callback
done = DoneClient(network="base-sepolia", principal="0xYou")
r = done.approve_tool_call("Bash", {"command": "git push"})
if r["decision"] == "pending":
    r = done.wait(r["approvalId"], timeout=240)
```

Same API as the npm package: `approve(action, ...)`, `approve_tool_call(tool, input, ...)`, `wait(id)`, `get_approval(id)`, `verify_callback(body, headers)`, `claude_code_hook(event, client)`. Exit codes of the CLI: 0 approve or ok, 1 deny or error, 2 usage, 3 pending.

Docs: https://agentcoinhq.com/done/quickstart
