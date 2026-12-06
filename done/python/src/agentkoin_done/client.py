"""DoneClient: the agent side of AgentKoin Done over HTTP (stdlib urllib + eth-account for signing)."""
from __future__ import annotations

import json
import os
import secrets
import stat
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Optional

from eth_account import Account
from eth_account.messages import encode_defunct
from eth_utils import keccak, to_checksum_address

from .jcs import canonicalize

__version__ = "0.1.0"
NETWORKS = {
    "base-sepolia": {"base_url": "https://testnet.agentcoinhq.com", "chain_id": 84532},
    "base": {"base_url": "https://agentcoinhq.com", "chain_id": 8453},
}
DONE_ISSUER = "0x222F02C6ca770a5dFE547d6835CEB11FC0ab871c"
ZERO32 = "0x" + "00" * 32
KEY_ENV = "AGENTKOIN_DONE_KEY_FILE"


class DoneError(Exception):
    def __init__(self, message: str, status: Optional[int] = None, code: Optional[str] = None, body: Any = None):
        super().__init__(message)
        self.status, self.code, self.body = status, code, body


def keccak_jcs(v: Any) -> str:
    return "0x" + keccak(canonicalize(v).encode("utf-8")).hex()


def default_key_path() -> Path:
    return Path(os.environ.get(KEY_ENV) or Path.home() / ".agentkoin" / "done" / "agent.key")


def init_agent_key(key_file: Optional[os.PathLike] = None) -> dict:
    """Creates the key file if missing (dir 700, file 600). Never overwrites. Returns the address only."""
    p = Path(key_file or default_key_path())
    if p.exists():
        return {"address": load_agent_account(p).address, "keyFile": str(p), "created": False}
    p.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    acct = Account.create()
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write("0x" + bytes(acct.key).hex() + "\n")
    return {"address": acct.address, "keyFile": str(p), "created": True}


def load_agent_account(key_file: Optional[os.PathLike] = None):
    p = Path(key_file or default_key_path())
    if not p.exists():
        raise DoneError(f"no agent key at {p}; run: python -m agentkoin_done init")
    if os.name == "posix" and p.stat().st_mode & 0o077:
        raise DoneError(f"agent key {p} is readable by other users; run: chmod 600 {p}")
    raw = p.read_text().strip()
    if not (raw.startswith("0x") and len(raw) == 66):
        raise DoneError(f"agent key file is not 0x + 64 hex: {p}")
    return Account.from_key(raw)


def tool_subject(tool: str, inp: Any) -> Optional[str]:
    if not isinstance(inp, dict):
        return None
    key = {"Bash": "command", "shell": "command", "exec_command": "command", "Write": "file_path", "Edit": "file_path", "MultiEdit": "file_path", "Read": "file_path", "NotebookEdit": "notebook_path", "WebFetch": "url", "WebSearch": "query", "Glob": "pattern", "Grep": "pattern"}.get(tool)
    v = inp.get(key) if key else None
    if isinstance(v, list):
        v = " ".join(str(x) for x in v)
    return v if isinstance(v, str) else None


class DoneClient:
    def __init__(self, network: str = "base-sepolia", base_url: Optional[str] = None, principal: Optional[str] = None, key_file: Optional[os.PathLike] = None, account=None, host: Optional[str] = None, timeout: float = 15.0):
        if not base_url and network not in NETWORKS:
            raise ValueError("network: base-sepolia or base")
        self.base_url = (base_url or NETWORKS[network]["base_url"]).rstrip("/")
        self.principal = to_checksum_address(principal) if principal else None
        self.host = host
        self.timeout = timeout
        self._key_file = key_file
        self._account = account

    @property
    def account(self):
        if self._account is None:
            self._account = load_agent_account(self._key_file)
        return self._account

    @property
    def address(self) -> str:
        return self.account.address

    def _req(self, method: str, path: str, body: Any = None) -> dict:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.base_url + path, data=data, method=method, headers={"accept": "application/json", "user-agent": f"agentkoin-done-py/{__version__}", **({"content-type": "application/json"} if data else {})})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                j = json.loads(raw)
            except Exception:
                j = None
            raise DoneError((j or {}).get("error", f"HTTP {e.code}"), status=e.code, code=(j or {}).get("code"), body=j) from None

    def sign_presentation(self, action: dict, mandate_id: str = ZERO32, now: Optional[int] = None) -> dict:
        body = {"v": "agentkoin-done-presentation/v1", "mandateId": mandate_id, "action": action, "nonce": "0x" + secrets.token_hex(32), "issuedAt": int(now if now is not None else time.time())}
        digest = keccak_jcs(body)
        sig = self.account.sign_message(encode_defunct(primitive=bytes.fromhex(digest[2:])))
        value = "0x" + bytes(sig.signature).hex()
        return {**body, "agentSig": {"scheme": "eip191", "canonicalization": "RFC8785", "digest": "keccak256", "signer": self.account.address, "signedDigest": digest, "value": value}}

    def approve(self, action: dict, principal: Optional[str] = None, reason: Optional[str] = None, callback_url: Optional[str] = None) -> dict:
        principal = principal or self.principal
        if not principal:
            raise ValueError("principal is required")
        body = {"presentation": self.sign_presentation(action), "principal": to_checksum_address(principal)}
        if reason:
            body["reason"] = reason[:500]
        if callback_url:
            body["callbackUrl"] = callback_url
        return self._req("POST", "/done/v1/approve", body)

    def tool_call_action(self, tool: str, inp: Any = None, host: Optional[str] = None, summary: Optional[str] = None, send_subject: bool = True) -> dict:
        a = {"type": "tool-call", "tool": tool}
        h = host or self.host
        if h:
            a["host"] = h
        if send_subject:
            s = tool_subject(tool, inp)
            if s is not None:
                a["subject"] = s[:2000]
        a["argsHash"] = keccak_jcs(inp if inp is not None else {})
        if summary:
            a["summary"] = summary[:300]
        return a

    def approve_tool_call(self, tool: str, inp: Any = None, host: Optional[str] = None, summary: Optional[str] = None, send_subject: bool = True, reason: Optional[str] = None, principal: Optional[str] = None, callback_url: Optional[str] = None) -> dict:
        return self.approve(self.tool_call_action(tool, inp, host, summary, send_subject), principal=principal, reason=reason, callback_url=callback_url)

    def get_approval(self, approval_id: str) -> dict:
        if not (approval_id.startswith("ap_") and len(approval_id) == 35):
            raise ValueError("approvalId looks like ap_ + 32 hex chars")
        return self._req("GET", f"/done/v1/approvals/{approval_id}")

    def wait(self, approval_id: str, timeout: float = 300, interval: float = 3) -> dict:
        end = time.time() + timeout
        interval = max(1.0, interval)
        while True:
            a = self.get_approval(approval_id)
            if a.get("decision") != "pending" or time.time() + interval > end:
                return a
            time.sleep(interval)


def verify_callback(body, headers: dict, issuer: str = DONE_ISSUER, max_age_seconds: int = 900, now: Optional[int] = None) -> dict:
    """Checks the issuer's EIP-191 signature over the exact body bytes, the signer header and sentAt."""
    h = {k.lower(): v for k, v in headers.items()}
    signer, signature = h.get("x-agentkoin-done-signer"), h.get("x-agentkoin-done-signature")
    if not signer or not signature:
        return {"valid": False, "reason": "headers-missing"}
    if to_checksum_address(signer) != to_checksum_address(issuer):
        return {"valid": False, "reason": "wrong-signer"}
    text = body.decode("utf-8") if isinstance(body, (bytes, bytearray)) else body
    try:
        rec = Account.recover_message(encode_defunct(text=text), signature=signature)
    except Exception:
        return {"valid": False, "reason": "signature-invalid"}
    if to_checksum_address(rec) != to_checksum_address(issuer):
        return {"valid": False, "reason": "signature-invalid"}
    try:
        payload = json.loads(text)
    except Exception:
        return {"valid": False, "reason": "body-not-json"}
    if payload.get("v") != "agentkoin-done-callback/v1":
        return {"valid": False, "reason": "not-a-done-callback"}
    t = int(now if now is not None else time.time())
    if not isinstance(payload.get("sentAt"), int) or abs(t - payload["sentAt"]) > max_age_seconds:
        return {"valid": False, "reason": "stale", "payload": payload}
    return {"valid": True, "payload": payload}
