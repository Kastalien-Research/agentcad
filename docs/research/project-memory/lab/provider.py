"""Opt-in provider boundary probe. Synthetic, fixed-scope, separate from native wire.py.
This is a test driver, not a forwarding service. Zero requests by default.
No redirects, retries, user inputs, SDK auto-discovery or persistent conversation.
"""

from http.client import HTTPSConnection
from os import environ
import json
import re
import sys
from fixture import make_db, call

ENDPOINTS = {
    "openai": ("api.openai.com", "/v1/responses", "OPENAI_API_KEY"),
    "anthropic": ("api.anthropic.com", "/v1/messages", "ANTHROPIC_API_KEY"),
    "voyage": ("api.voyageai.com", "/v1/embeddings", "VOYAGE_API_KEY"),
}
MODELS = {"openai": "gpt-5.4-nano-2026-03-17", "anthropic": "claude-haiku-4-5-20251001"}
TEXT = "Fictional desk test. Use lookup with key B:cedar. After the result, return only the document ID, with no punctuation."
SCHEMA = {
    "type": "object",
    "properties": {"key": {"type": "string", "enum": ["B:cedar"]}},
    "required": ["key"],
    "additionalProperties": False,
}
DESC = "Get a fictional document ID for a desk key."
ARGS = {"key": "B:cedar"}


def compact(x):
    return json.dumps(x, ensure_ascii=True, separators=(",", ":"))


def post(provider, body):
    host, path, env_key = ENDPOINTS[provider]
    key = environ[env_key]
    payload = compact(body).encode()
    if len(payload) > (18000 if provider == "voyage" else 2500):
        raise ValueError("size")
    headers = {"Content-Type": "application/json"}
    if provider == "anthropic":
        headers.update({"x-api-key": key, "anthropic-version": "2023-06-01"})
    else:
        headers["Authorization"] = "Bearer " + key
    con = HTTPSConnection(host, timeout=35)
    try:
        con.request("POST", path, payload, headers)
        response = con.getresponse()
        if response.status != 200:
            # Deliberately do not log the error body or any headers.
            return dict(http=response.status), None
        if provider == "voyage":
            return dict(http=200), json.loads(response.read(2_000_000))
        events = []
        while len(events) < 1024:
            line = response.readline(65537)
            if not line:
                break
            if line.startswith(b"data:") and line[5:].strip() != b"[DONE]":
                events.append(json.loads(line[5:]))
        return dict(http=200, frames=len(events)), events
    finally:
        con.close()


def request(provider, cid=None, result=None):
    items = [{"role": "user", "content": TEXT}]
    common = dict(model=MODELS[provider], stream=True)
    if cid and (
        not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", cid) or result != {"document_id": "db284b2"}
    ):
        raise ValueError("invalid fixture")
    if provider == "openai":
        if cid:
            items.extend(
                [
                    dict(type="function_call", name="lookup", arguments=compact(ARGS), call_id=cid),
                    dict(type="function_call_output", call_id=cid, output=compact(result)),
                ]
            )
        return dict(
            **common,
            input=items,
            store=False,
            max_output_tokens=128,
            parallel_tool_calls=False,
            tools=[
                dict(
                    type="function", name="lookup", description=DESC, strict=True, parameters=SCHEMA
                )
            ],
            tool_choice="none" if cid else dict(type="function", name="lookup"),
        )
    if cid:
        items.extend(
            [
                dict(
                    role="assistant",
                    content=[dict(type="tool_use", name="lookup", input=ARGS, id=cid)],
                ),
                dict(
                    role="user",
                    content=[dict(type="tool_result", tool_use_id=cid, content=compact(result))],
                ),
            ]
        )
    return dict(
        **common,
        messages=items,
        max_tokens=128,
        tools=[dict(name="lookup", description=DESC, input_schema=SCHEMA)],
        tool_choice=(
            dict(type="none")
            if cid
            else dict(type="tool", name="lookup", disable_parallel_tool_use=True)
        ),
    )


def observe(provider, events):
    usage = {}
    calls = []
    text = ""
    done = False
    if provider == "openai":
        for ev in events:
            if ev["type"] != "response.completed":
                continue
            rsp = ev["response"]
            done = True
            usage = rsp.get("usage") or {}
            for block in rsp["output"]:
                if block["type"] == "function_call":
                    calls.append((block["name"], block["call_id"], json.loads(block["arguments"])))
                if block["type"] == "message":
                    text += "".join(
                        t["text"] for t in block["content"] if t["type"] == "output_text"
                    )
    else:
        blocks = {}
        for ev in events:
            typ = ev["type"]
            if typ == "message_start":
                usage.update(ev["message"].get("usage", {}))
            if typ == "message_delta":
                usage.update(ev.get("usage", {}))
            if typ == "message_stop":
                done = True
            if typ == "content_block_start":
                blocks[ev["index"]] = [ev["content_block"], ""]
            if typ == "content_block_delta":
                d = ev["delta"]
                if d["type"] == "input_json_delta":
                    blocks[ev["index"]][1] += d["partial_json"]
                if d["type"] == "text_delta":
                    text += d["text"]
            if typ == "content_block_stop":
                b, s = blocks[ev["index"]]
                if b["type"] == "tool_use":
                    calls.append((b["name"], b["id"], json.loads(s) if s else b["input"]))
    counts = {
        k: usage.get(k)
        for k in (
            "input_tokens",
            "output_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
        )
        if k in usage
    }
    if "input_tokens_details" in usage:
        counts["cached_tokens"] = usage["input_tokens_details"].get("cached_tokens")
    assert all(v is None or type(v) == int for v in counts.values())
    return dict(terminal=done, usage=counts, tool_calls=len(calls)), calls, text.strip()


def execute(provider, send=post):
    run = dict(
        provider=provider,
        model_requested=MODELS[provider],
        attempts=[],
        independent_lookup=0,
        exact_return=False,
    )
    body = request(provider)
    for turn in range(2):
        try:
            facts, events = send(provider, body)
            run["attempts"].append(facts)
            if events is None:
                break
            data, calls, answer = observe(provider, events)
            facts.update(data)
            if not data["terminal"]:
                break
            if turn == 1:
                run["exact_return"] = not calls and answer == "db284b2"
                break
            if len(calls) != 1 or calls[0][0] != "lookup" or calls[0][2] != ARGS:
                break
            cid = calls[0][1]
            db = make_db()
            value = call(db, "B", "lookup", {"keys": ["B:cedar"]})["B:cedar"][0]
            db.close()
            run["independent_lookup"] += 1
            body = request(provider, cid, dict(document_id=value))
            run["linked_submission"] = compact(body).count(compact(cid)) == 2 and value in compact(
                body
            )
        except Exception as exc:
            run["error_class"] = type(exc).__name__
            if hasattr(exc, "verify_code"):
                run["certificate_error"] = exc.verify_code
            break
    return run


def smoke():
    from wire import response_stream, messages_stream

    def fake(p, b):
        second = "db284b2" in compact(b)
        events = (
            response_stream("lookup", second)
            if p == "openai"
            else messages_stream("lookup", second, "example")
        )
        j = compact(events).replace("PAPER-MOON-42", "db284b2")
        j = j.replace(json.dumps(json.dumps({"keys": ["B:cedar"]})), json.dumps(compact(ARGS)))
        return dict(http=200), json.loads(j)

    for p in MODELS:
        out = execute(p, fake)
        assert out["exact_return"] and out["independent_lookup"] == 1 and out["linked_submission"]
        assert len(out["attempts"]) == 2
        assert len(execute(p, lambda *a: ({"http": 429}, None))["attempts"]) == 1
        assert len(execute(p, lambda *a: ({"http": 200}, []))["attempts"]) == 1
    print("Two synthetic streams parsed, terminal and error checks passed. No network.")


if __name__ == "__main__":
    if sys.argv[1:] == ["--live-synthetic"]:
        print(json.dumps([execute(p) for p in MODELS], indent=2))
    else:
        smoke()
