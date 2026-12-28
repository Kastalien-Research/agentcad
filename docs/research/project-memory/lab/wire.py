"""Opt-in native CLI test with an entirely synthetic endpoint on loopback.
No upstream, tokens, real model, patches, external tools, request logs or user config.
Keep observation to presence of known fictional markers and matching tool IDs.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory
from threading import Thread

HERE = Path(__file__).resolve().parent
PROMPT = "Desk example KITE-27. Call desk lookup for B:cedar and then finish."
MATCH = "KITE-27"
RESULT = "db284b2"
FINAL = "PAPER-MOON-42"
CID = "call_desk_123"
ARG = {"keys": ["B:cedar"]}


def response_stream(name, second, namespace=None):
    def event(t, **kw):
        return dict(type=t, **kw)

    rid = "resp_example_" + str(int(second))
    item = (
        dict(
            type="message",
            id="msg_1",
            role="assistant",
            status="completed",
            content=[dict(type="output_text", text=FINAL, annotations=[])],
        )
        if second
        else dict(
            type="function_call",
            id="fc_1",
            call_id=CID,
            name=name,
            arguments=json.dumps(ARG),
            status="completed",
        )
    )
    if namespace and not second:
        item["namespace"] = namespace
    return [
        event(
            "response.created",
            response=dict(id=rid, object="response", status="in_progress", output=[]),
        ),
        event(
            "response.output_item.added",
            output_index=0,
            item=dict(
                item, status="in_progress", **({"content": []} if second else {"arguments": ""})
            ),
        ),
        (
            event(
                "response.output_text.delta",
                item_id=item["id"],
                output_index=0,
                content_index=0,
                delta=FINAL,
            )
            if second
            else event(
                "response.function_call_arguments.delta",
                item_id=item["id"],
                output_index=0,
                delta=item["arguments"],
            )
        ),
        event("response.output_item.done", output_index=0, item=item),
        event(
            "response.completed",
            response=dict(
                id=rid,
                object="response",
                status="completed",
                output=[item],
                usage=dict(input_tokens=10, output_tokens=3, total_tokens=13),
            ),
        ),
    ]


def messages_stream(name, second, model):
    start = (
        dict(type="text", text="") if second else dict(type="tool_use", id=CID, name=name, input={})
    )
    delta = (
        dict(type="text_delta", text=FINAL)
        if second
        else dict(type="input_json_delta", partial_json=json.dumps(ARG))
    )
    return [
        dict(
            type="message_start",
            message=dict(
                id="msg_desk_" + str(int(second)),
                type="message",
                role="assistant",
                model=model,
                content=[],
                stop_reason=None,
                stop_sequence=None,
                usage=dict(input_tokens=10, output_tokens=0),
            ),
        ),
        dict(type="content_block_start", index=0, content_block=start),
        dict(type="content_block_delta", index=0, delta=delta),
        dict(type="content_block_stop", index=0),
        dict(
            type="message_delta",
            delta=dict(stop_reason="end_turn" if second else "tool_use", stop_sequence=None),
            usage=dict(output_tokens=3),
        ),
        dict(type="message_stop"),
    ]


def handler(observed, cut):
    class Stub(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            path = self.path.split("?")[0]
            if path not in ("/v1/responses", "/v1/messages"):
                self.send_error(404)
                return
            amt = int(self.headers.get("Content-Length", 0))
            if not 0 < amt < 2_000_000:
                self.send_error(413)
                return
            req = json.loads(self.rfile.read(amt))
            is_cdx = path == "/v1/responses"
            inp = req.get("input" if is_cdx else "messages", [])
            if MATCH not in json.dumps(inp) or not req.get("stream"):
                observed.append({"other": True})
                self.send_error(400)
                return
            tools = req.get("tools", [])
            hits = [
                t["name"]
                for t in tools
                if "desk" in t.get("name", "") and t.get("name", "").endswith("lookup")
            ]
            ns = None
            for t in tools:
                if t.get("type") == "namespace" and t.get("name") == "mcp__desk":
                    ns = t["name"]
                    hits.extend(
                        fn["name"] for fn in t.get("tools", []) if fn.get("name") == "lookup"
                    )
            blocks = (
                inp
                if is_cdx
                else [b for m in inp for b in m.get("content", []) if isinstance(b, dict)]
            )
            back = [
                b
                for b in blocks
                if isinstance(b, dict) and b.get("type") in ("function_call_output", "tool_result")
            ]
            matched = [
                b
                for b in back
                if b.get("call_id", b.get("tool_use_id")) == CID and RESULT in json.dumps(b)
            ]
            second = bool(back)
            observed.append(
                dict(
                    path=path,
                    user_marker=True,
                    top_instructions=bool(req.get("instructions") or req.get("system")),
                    nested_tools=bool(ns),
                    developer_role=any(
                        b.get("role") == "developer" for b in inp if isinstance(b, dict)
                    ),
                    lookup_schema=len(hits) == 1,
                    matched_result=bool(matched),
                    continuation_ref=bool(req.get("previous_response_id")),
                )
            )
            # No output ever asks a client to invoke an ambient tool.
            finish = second or len(hits) != 1 or len(observed) > (2 if cut else 1)
            name = hits[0] if len(hits) == 1 else ""
            frames = (
                response_stream(name, finish, ns)
                if is_cdx
                else messages_stream(name, finish, req.get("model", "mock"))
            )
            if cut and len(observed) == 1:
                # Complete tool block, then EOF without a terminal response.
                frames = frames[:-1] if is_cdx else frames[:-2]
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            for n, frame in enumerate(frames):
                if is_cdx:
                    frame["sequence_number"] = n
                self.wfile.write(
                    ("event: " + frame["type"] + "\ndata: " + json.dumps(frame) + "\n\n").encode()
                )
                self.wfile.flush()
                observed[-1]["last_sent"] = frame["type"]

    return Stub


def setup(client, d, server, cut=False):
    cli = shutil.which(client)
    assert cli
    url = "http://127.0.0.1:" + str(server.server_port)
    empty = Path(d) / "desk"
    empty.mkdir()
    trace = Path(d) / "tools.jsonl"
    home = Path(d) / "home"
    home.mkdir()
    # A fresh home, a fixed stub credential, and no inherited environment.
    # Blackhole ordinary external HTTP clients in this fixture.
    env = {
        "PATH": os.pathsep.join(
            [str(Path(cli).parent), str(Path(sys.executable).parent), "/bin", "/usr/bin"]
        ),
        "HOME": str(home),
        "TMPDIR": d,
        "LANG": "en_US.UTF-8",
        "TERM": "dumb",
        "HTTP_PROXY": "http://127.0.0.1:1",
        "HTTPS_PROXY": "http://127.0.0.1:1",
        "NO_PROXY": "127.0.0.1,localhost",
        "DO_NOT_TRACK": "1",
        "DISABLE_TELEMETRY": "1",
        "DISABLE_AUTOUPDATER": "1",
    }
    args = [str(HERE / "fixture.py"), "serve", "B", str(trace)]
    if client == "codex":
        (home / "code").mkdir()
        env.update(CODEX_HOME=str(home / "code"), MOCK_DESK_KEY="fictional")
        cmd = [
            cli,
            "exec",
            "--ignore-user-config",
            "--no-subagents",
            "--no-read-memories",
            "--skip-git-repo-check",
            "--ephemeral",
            "--sandbox",
            "read-only",
            "--web-search",
            "disabled",
            "--json",
            "-m",
            "mock-ordinary",
            "-c",
            'model_provider="deskstub"',
            "-c",
            'model_providers.deskstub.name="Fictional endpoint"',
            "-c",
            "model_providers.deskstub.base_url=" + json.dumps(url + "/v1"),
            "-c",
            'model_providers.deskstub.wire_api="responses"',
            "-c",
            'model_providers.deskstub.env_key="MOCK_DESK_KEY"',
            "-c",
            "model_providers.deskstub.request_max_retries=0",
            "-c",
            "model_providers.deskstub.stream_max_retries=0",
            "-c",
            "mcp_servers.desk.command=" + json.dumps(sys.executable),
            "-c",
            "mcp_servers.desk.args=" + json.dumps(args),
            "-c",
            "mcp_servers.desk.required=true",
            "-c",
            'mcp_servers.desk.tools.lookup.approval_mode="approve"',
            "-",
        ]
    else:
        env.update(
            CLAUDE_CONFIG_DIR=str(home / "claude"),
            ANTHROPIC_API_KEY="fictional",
            ANTHROPIC_BASE_URL=url,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
            ENABLE_TOOL_SEARCH="false",
        )
        cfg = json.dumps(
            {"mcpServers": {"desk": {"type": "stdio", "command": sys.executable, "args": args}}}
        )
        cmd = [
            cli,
            "-p",
            "--bare",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            cfg,
            "--no-session-persistence",
            "--permission-mode",
            "dontAsk",
            "--tools",
            "",
            "--allowedTools",
            "mcp__desk__lookup",
            "--system-prompt",
            "Synthetic desk only.",
            "--output-format",
            "json",
        ]
    if cut and client == "codex":
        cmd = [x.replace("stream_max_retries=0", "stream_max_retries=1") for x in cmd]
    return cmd, env, empty, trace


def run(client, cut=False):
    assert client in ["claude", "codex"]
    cli = shutil.which(client)
    assert cli is not None
    observed = []
    with (
        TemporaryDirectory(prefix="wire-test-") as d,
        ThreadingHTTPServer(("127.0.0.1", 0), handler(observed, cut)) as server,
    ):
        cmd, env, empty, trace = setup(client, d, server, cut)
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            r = subprocess.run(
                cmd, cwd=empty, env=env, input=PROMPT, text=True, capture_output=True, timeout=35
            )
        finally:
            server.shutdown()
            worker.join()
        receipts = (
            [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []
        )
        good = [
            t
            for t in receipts
            if t.get("tool") == "lookup"
            and t["args"] == ARG
            and not t["error"]
            and RESULT in json.dumps(t["result"])
        ]
        return dict(
            client=client,
            status=r.returncode,
            requests=observed,
            lookup_receipts=len(good),
            terminal_marker=FINAL in r.stdout,
        )


if __name__ == "__main__":
    if sys.argv[1:] == ["--local-faults"]:
        faults = [run(c, True) for c in ("codex", "claude")]
        for row in faults:
            assert row["requests"][0]["last_sent"] in (
                "content_block_stop",
                "response.output_item.done",
            )
        print(json.dumps(faults, indent=2))
        raise SystemExit
    if sys.argv[1:] != ["--local-stubs"]:
        raise SystemExit("Opt in with --local-stubs")
    rows = [run(c) for c in ["codex", "claude"]]
    print(json.dumps(rows, indent=2))
    for row in rows:
        assert row["status"] == 0 and row["terminal_marker"] and row["lookup_receipts"] == 1
        assert len(row["requests"]) == 2 and all(r["lookup_schema"] for r in row["requests"])
        assert [r["matched_result"] for r in row["requests"]] == [False, True]
