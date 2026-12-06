"""Claude Code command hook mapping (same as the npm package): approve -> allow, deny -> deny, pending -> ask."""
from __future__ import annotations

from typing import Optional

from .client import DoneClient


def _reason(a: dict) -> str:
    rid = a.get("ruleId")
    if a.get("decision") == "approve":
        by = f" by rule {rid}" if rid else (" by the slip" if a.get("coveredBy") == "slip" else " by the person")
        return f"AgentKoin Done: approved{by}" + (f" ({a['approvalId']})" if a.get("approvalId") else "")
    if a.get("decision") == "deny":
        rs = a.get("reasons") or []
        return "AgentKoin Done: denied" + (f" by rule {rid}" if rid else "") + (f" ({', '.join(rs[:3])})" if rs else "") + (f"; note: {str(a['note'])[:200]}" if a.get("note") else "")
    return f"AgentKoin Done: no loaded permission covers this; the person can answer at {a.get('reviewUrl') or 'the Done app'}" + (f" ({a['approvalId']})" if a.get("approvalId") else "")


def claude_code_hook(event: dict, client: DoneClient, wait_seconds: float = 0, send_subject: bool = True, on_error: str = "ask") -> Optional[dict]:
    name = "PermissionRequest" if event.get("hook_event_name") == "PermissionRequest" else "PreToolUse"
    try:
        a = client.approve_tool_call(str(event.get("tool_name") or ""), event.get("tool_input") or {}, host=client.host or "claude-code", send_subject=send_subject)
        if a.get("decision") == "pending" and a.get("approvalId") and wait_seconds > 0:
            a = client.wait(a["approvalId"], timeout=wait_seconds)
    except Exception as e:  # Done unreachable: never allow
        why = f"AgentKoin Done unavailable ({str(getattr(e, 'code', None) or e)[:120]})"
        if name == "PermissionRequest":
            return {"hookSpecificOutput": {"hookEventName": name, "decision": {"behavior": "deny", "message": why}}} if on_error == "deny" else None
        return {"hookSpecificOutput": {"hookEventName": name, "permissionDecision": "deny" if on_error == "deny" else "ask", "permissionDecisionReason": why}}
    d = a.get("decision")
    if name == "PermissionRequest":
        if d == "approve":
            return {"hookSpecificOutput": {"hookEventName": name, "decision": {"behavior": "allow"}}}
        if d == "deny":
            return {"hookSpecificOutput": {"hookEventName": name, "decision": {"behavior": "deny", "message": _reason(a)}}}
        return None
    return {"hookSpecificOutput": {"hookEventName": name, "permissionDecision": {"approve": "allow", "deny": "deny"}.get(d, "ask"), "permissionDecisionReason": _reason(a)}}
