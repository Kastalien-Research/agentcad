"""Shared wire and admission checks. No telemetry or reflective error strings."""

import base64
import hashlib
import hmac
import json
import re
import secrets

SCHEMA = "uc.memory/1"
MAX_BODY = 8 << 20
MAX_PACKET = 12 << 20
CHUNK = 65536
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}")
RESOURCE = re.compile(r"[a-zA-Z0-9_.:-]+(?:/[a-zA-Z0-9_.:-]+)*")
# Additional refusal, not a means of granting permission to collect free text.
DENIED = re.compile(
    r"(?i)(?:authorization\s*:|bearer\s+\S|(?:password|credential|secret|token|api[_-]?key)"
    r"['\"]*\s*[:=]|(?:postgres(?:ql)?|https?|file|ssh|mysql)://|(?:^|\s)(?:/[a-z]|[a-z]:\\)"
    r"|(?:\.claude|\.env|\.ssh|\.aws)(?:/|\b)|D-\d{4}\b|-----BEGIN |"
    r"(?:sk-|gh[opsru]_|AKIA)[a-z0-9_-]{12,}|\\(?:u[0-9a-f]{4}|x[0-9a-f]{2})|"
    r"%[0-9a-f]{2}|(?:[A-Za-z0-9+/]{64,}={0,2}))"
)


class Fault(Exception):
    """Public error code, never an engine diagnostic."""


def require(ok, code="INVALID"):
    if not ok:
        raise Fault(code)


def canonical(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))


def integer(n, low=0, high=2**53 - 1):
    require(type(n) is int and low <= n <= high)
    return n


def unique(pairs):
    out = {}
    for key, val in pairs:
        require(key not in out and len(key) <= 256 and key not in {"constructor", "__proto__", "prototype"})
        out[key] = val
    return out


def decode(data):
    require(len(data) <= MAX_PACKET, "LIMIT")

    def invalid(_):
        raise Fault("INVALID")

    def visit(item, depth=0):
        require(depth <= 16, "LIMIT")
        if isinstance(item, (list, dict)):
            require(len(item) <= 2048, "LIMIT")
            for v in item.values() if isinstance(item, dict) else item:
                visit(v, depth + 1)
        elif type(item) is int:
            integer(item, 1 - 2**53)
        elif isinstance(item, str):
            item.encode()

    try:
        value = json.loads(data, object_pairs_hook=unique, parse_constant=invalid, parse_float=invalid)
        visit(value)
        return value
    except (ValueError, RecursionError, UnicodeError):
        raise Fault("INVALID") from None


def fields(obj, required="", optional=""):
    allowed = set((required + " " + optional).split())
    require(isinstance(obj, dict) and set(required.split()) <= obj.keys() <= allowed)
    return obj


def ident(value):
    require(isinstance(value, str) and ID.fullmatch(value))
    return value


def resource(value):
    require(
        isinstance(value, str)
        and len(value) <= 192
        and RESOURCE.fullmatch(value)
        and not {".", ".."}.intersection(value.split("/"))
        and not DENIED.search(value)
    )
    return value


def bounded(values, cap=32, min_count=0):
    require(isinstance(values, list) and min_count <= len(values) <= cap)
    return values


def label(value, length=256):
    require(
        isinstance(value, str)
        and 0 < len(value.encode()) <= length
        and "\x00" not in value
        and not DENIED.search(value)
    )
    return value


def digest(value):
    return hashlib.sha256(value if isinstance(value, bytes) else value.encode()).hexdigest()


def keyed(key, *parts):
    return hmac.new(key.encode(), canonical(parts).encode(), hashlib.sha256).hexdigest()


def opaque():
    return secrets.token_hex(16)


def unpack(value):
    try:
        data = base64.b64decode(value, validate=True)
    except (ValueError, TypeError):
        raise Fault("INVALID") from None
    require(base64.b64encode(data).decode() == value and len(data) <= MAX_BODY, "LIMIT")
    return data


def representation(event, grant, enabled):
    """Classify the complete unit before any durable write, truncation, or hashing."""
    if "text" not in event and "base64" not in event:
        return None, "metadata"
    require(not ("text" in event and "base64" in event))
    if not enabled or event["kind"] not in grant["bodies"]:
        return None, "withheld"
    if "base64" in event:
        # Reserved for an independently approved opaque binary witness.
        if "binary" not in grant["roles"] or event["kind"] != "binary":
            return None, "withheld"
        return unpack(event["base64"]), "binary"
    text = event["text"]
    require(isinstance(text, str))
    if len(text.encode()) > MAX_BODY:
        return None, "oversize"
    if DENIED.search(text) or "\x00" in text or text.lstrip().startswith(("{", "[")):
        return None, "withheld"
    return text.encode(), event.get("fidelity", "exact")
