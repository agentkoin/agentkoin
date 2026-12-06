"""RFC 8785 (JCS) canonical JSON for the values Done signs (objects, arrays, strings, integers, booleans, null)."""
import json

def _str(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)

def canonicalize(v) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if v.is_integer() and abs(v) < 2**53:
            return str(int(v))
        raise ValueError("non-integer numbers are not used in Done objects")
    if isinstance(v, str):
        return _str(v)
    if isinstance(v, (list, tuple)):
        return "[" + ",".join(canonicalize(x) for x in v) + "]"
    if isinstance(v, dict):
        keys = sorted(v.keys(), key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(_str(k) + ":" + canonicalize(v[k]) for k in keys) + "}"
    raise TypeError(f"cannot canonicalize {type(v).__name__}")
