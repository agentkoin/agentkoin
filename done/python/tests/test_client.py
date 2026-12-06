import json, os, stat, tempfile
from pathlib import Path

from eth_account import Account
from eth_account.messages import encode_defunct

from agentkoin_done import canonicalize, keccak_jcs, init_agent_key, load_agent_account, DoneClient, verify_callback, tool_subject, claude_code_hook

HERE = Path(__file__).parent


def test_jcs_and_keccak_match_the_typescript_package():
    for v in json.loads((HERE / "vectors.json").read_text()):
        assert canonicalize(v["obj"]) == v["jcs"]
        assert keccak_jcs(v["obj"]) == v["keccak"]


def test_key_file_mode_600_never_overwritten():
    d = tempfile.mkdtemp()
    k = Path(d) / "x" / "agent.key"
    a = init_agent_key(k)
    assert a["created"] and stat.S_IMODE(k.stat().st_mode) == 0o600
    assert init_agent_key(k)["created"] is False
    assert load_agent_account(k).address == a["address"]
    os.chmod(k, 0o644)
    try:
        load_agent_account(k)
        assert False, "group-readable key must be refused"
    except Exception as e:
        assert "readable by other users" in str(e)


def test_presentation_signature_recovers_to_the_agent():
    acct = Account.create()
    c = DoneClient(base_url="http://127.0.0.1:1", account=acct, principal=Account.create().address)
    p = c.sign_presentation(c.tool_call_action("Bash", {"command": "git status"}, host="claude-code"))
    body = {k: p[k] for k in ("v", "mandateId", "action", "nonce", "issuedAt")}
    assert p["agentSig"]["signedDigest"] == keccak_jcs(body)
    rec = Account.recover_message(encode_defunct(primitive=bytes.fromhex(p["agentSig"]["signedDigest"][2:])), signature=p["agentSig"]["value"])
    assert rec == acct.address
    assert p["action"]["subject"] == "git status" and p["action"]["argsHash"].startswith("0x")
    assert "subject" not in c.tool_call_action("Bash", {"command": "x"}, send_subject=False)


def test_verify_callback():
    issuer = Account.create()
    body = json.dumps({"v": "agentkoin-done-callback/v1", "event": "approval.decided", "id": "ap_" + "1" * 32, "sentAt": 1_800_000_000})
    sig = issuer.sign_message(encode_defunct(text=body)).signature.hex()
    sig = sig if sig.startswith("0x") else "0x" + sig
    h = {"X-AgentKoin-Done-Signer": issuer.address, "X-AgentKoin-Done-Signature": sig}
    assert verify_callback(body, h, issuer=issuer.address, now=1_800_000_010)["valid"]
    assert verify_callback(body.replace("decided", "x"), h, issuer=issuer.address, now=1_800_000_010)["reason"] == "signature-invalid"
    assert verify_callback(body, h, now=1_800_000_010)["reason"] == "wrong-signer"
    assert verify_callback(body, h, issuer=issuer.address, now=1_800_010_000)["reason"] == "stale"


def test_hook_unreachable_asks_never_allows():
    c = DoneClient(base_url="http://127.0.0.1:1", account=Account.create(), principal=Account.create().address, timeout=2)
    out = claude_code_hook({"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "ls"}}, c)
    assert out["hookSpecificOutput"]["permissionDecision"] == "ask"
    assert claude_code_hook({"hook_event_name": "PermissionRequest", "tool_name": "Bash", "tool_input": {}}, c) is None
    assert tool_subject("Edit", {"file_path": "/a"}) == "/a"
