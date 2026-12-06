"""AgentKoin Done agent client: approve, approve_tool_call, wait, verify_callback, Claude Code hook."""
from .client import DoneClient, DoneError, NETWORKS, DONE_ISSUER, init_agent_key, load_agent_account, default_key_path, keccak_jcs, tool_subject, verify_callback, __version__
from .hooks import claude_code_hook
from .jcs import canonicalize

__all__ = ["DoneClient", "DoneError", "NETWORKS", "DONE_ISSUER", "init_agent_key", "load_agent_account", "default_key_path", "keccak_jcs", "tool_subject", "verify_callback", "claude_code_hook", "canonicalize", "__version__"]
