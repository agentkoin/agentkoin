"""python -m agentkoin_done <init|whoami|approve|tool-call|wait|hook claude-code|verify-callback>"""
from __future__ import annotations

import argparse
import json
import os
import sys

from .client import DoneClient, DoneError, init_agent_key, default_key_path, verify_callback
from .hooks import claude_code_hook


def _client(a, host=None):
    return DoneClient(network=a.network, base_url=a.url or os.environ.get("AGENTKOIN_DONE_URL"), principal=getattr(a, "principal", None) or os.environ.get("AGENTKOIN_DONE_PRINCIPAL"), key_file=a.key, host=host)


def _json_arg(v):
    v = v.strip()
    return json.loads(v if v.startswith(("{", "[")) else open(v).read())


def _exit_for(d):
    return 0 if d == "approve" else 3 if d == "pending" else 1


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="agentkoin-done-py", description="AgentKoin Done agent client. Exit 0 approve/ok, 1 deny/error, 2 usage, 3 pending.")
    p.add_argument("--network", default=os.environ.get("AGENTKOIN_DONE_NETWORK", "base-sepolia"), choices=["base-sepolia", "base"])
    p.add_argument("--url")
    p.add_argument("--key", default=None)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init")
    sub.add_parser("whoami")
    ap = sub.add_parser("approve"); ap.add_argument("--principal"); ap.add_argument("--action", required=True); ap.add_argument("--reason"); ap.add_argument("--callback-url")
    tc = sub.add_parser("tool-call"); tc.add_argument("--principal"); tc.add_argument("--tool", required=True); tc.add_argument("--input", default="{}"); tc.add_argument("--host"); tc.add_argument("--reason"); tc.add_argument("--no-subject", action="store_true")
    w = sub.add_parser("wait"); w.add_argument("approval_id"); w.add_argument("--timeout", type=float, default=300)
    h = sub.add_parser("hook"); h.add_argument("target", choices=["claude-code"]); h.add_argument("--principal"); h.add_argument("--wait", type=float, default=0); h.add_argument("--no-subject", action="store_true"); h.add_argument("--on-error", choices=["ask", "deny"], default="ask")
    vc = sub.add_parser("verify-callback"); vc.add_argument("--body", required=True); vc.add_argument("--signer", required=True); vc.add_argument("--signature", required=True)
    a = p.parse_args(argv)
    key = a.key or str(default_key_path())
    a.key = key
    out = lambda o: print(json.dumps(o))
    try:
        if a.cmd == "init":
            out({**init_agent_key(key), "note": "the key stays in this file; paste the address into your Done rules"}); return 0
        if a.cmd == "whoami":
            out({"address": _client(a).address, "keyFile": key}); return 0
        if a.cmd == "approve":
            r = _client(a).approve(_json_arg(a.action), reason=a.reason, callback_url=a.callback_url); out(r); return _exit_for(r.get("decision"))
        if a.cmd == "tool-call":
            r = _client(a, a.host).approve_tool_call(a.tool, _json_arg(a.input), reason=a.reason, send_subject=not a.no_subject); out(r); return _exit_for(r.get("decision"))
        if a.cmd == "wait":
            r = _client(a).wait(a.approval_id, timeout=a.timeout); out(r); return _exit_for(r.get("decision"))
        if a.cmd == "hook":
            raw = sys.stdin.read()
            try:
                ev = json.loads(raw)
            except Exception:
                print("usage: stdin is not the Claude Code hook JSON", file=sys.stderr); return 2
            r = claude_code_hook(ev, _client(a, "claude-code"), wait_seconds=a.wait, send_subject=not a.no_subject, on_error=a.on_error)
            if r is not None:
                out(r)
            return 0
        if a.cmd == "verify-callback":
            r = verify_callback(open(a.body, "rb").read(), {"x-agentkoin-done-signer": a.signer, "x-agentkoin-done-signature": a.signature})
            out({"valid": r["valid"], "reason": r.get("reason"), "event": (r.get("payload") or {}).get("event")}); return 0 if r["valid"] else 1
    except DoneError as e:
        print(f"error: {e}", file=sys.stderr); return 1
    return 2


if __name__ == "__main__":
    sys.exit(main())
