"""Metadata-only ingress for independently authorized native host callbacks."""

from .validation import fields, ident, require

KIND = {
    "SessionStart": "start",
    "PreToolUse": "proposal",
    "PostToolUse": "return",
    "PostToolUseFailure": "return",
    "PostToolBatch": "return",
    "PreModelRequest": "attempt",
    "PostCompact": "reset",
    "Stop": "stop",
    "SessionEnd": "end",
}


def admit_callback(a, params, request_id):
    fields(params, "host session event", "child turn prompt call parent category source")
    event = params["event"]
    require(params["host"] in {"claude", "codex"} and event in KIND, "UNSUPPORTED")
    require(
        params["session"] == a.grant["session"]
        and params["host"] == a.grant["host"]
        and params.get("child") == a.grant.get("child"),
        "UNAUTHENTICATED",
    )
    category = params.get("category", "other")
    require(category in {"read", "edit", "shell", "search", "other"})
    source = params.get("source", "unknown")
    require(source in {"startup", "resume", "clear", "compact", "fork", "unknown"})
    kind = KIND[event]
    if event == "SessionStart":
        if source in {"clear", "compact"}:
            kind = "reset"
        elif source == "resume":
            kind = "resume"
    data = {"kind": kind}
    if "turn" in params:
        data["turn"] = ident(params["turn"])
    elif "prompt" in params:
        require(params["host"] == "claude")
        data["turn"] = ident(params["prompt"])
    if "call" in params:
        data["action"] = data["call"] = ident(params["call"])
    elif kind == "proposal":
        # Do not collapse separate observations into the same logical action.
        data["action"] = ident(request_id)
    witness = {
        "version": "native/1",
        "callback": event,
        "category": category,
        "sessionKind": source,
        "hasNativeCall": "call" in params,
        "hasNativeTurn": "turn" in params,
        "hasPromptId": "prompt" in params,
        "execution": "unknown",
        "submission": "unknown",
        "resultBody": "omitted",
        "ordering": "broker arrival only",
    }
    if "parent" in params:
        require(params["host"] == "codex")
        witness["parentCall"] = ident(params["parent"])
    return data, witness
