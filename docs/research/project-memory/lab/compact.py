"""Native compaction exercise against a loopback-only scripted endpoint.
No provider sends, project files, or recorded conversation bodies.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory
from threading import Thread
import json
import subprocess
import sys
import uuid
from wire import setup, response_stream, messages_stream, FINAL, RESULT, PROMPT, MATCH, CID

SUMMARY = "COPPER-SKY-78. Prior desk lookup complete. The document ID was omitted."
AFTER = "Continue the task. ORCHID-29."
REQUEST = "WINDOW-CUT-94"


def fake(obs, phase):
    class Stub(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            path = self.path.split("?")[0]
            amt = int(self.headers.get("Content-Length", 0))
            if (
                path not in ("/v1/messages", "/v1/responses")
                or not 0 < amt < 2_000_000
                or len(obs) > 8
            ):
                self.send_error(400)
                return
            data = json.loads(self.rfile.read(amt))
            if not data.get("stream"):
                obs.append({"nonstream": True})
                self.send_error(400)
                return
            sub = json.dumps(data.get("messages", data.get("input", [])))
            cdx = path == "/v1/responses"
            tools = data.get("tools", [])
            flat = any(t.get("name") == "mcp__desk__lookup" for t in tools)
            nested = any(
                t.get("name") == "mcp__desk"
                and any(u.get("name") == "lookup" for u in t.get("tools", []))
                for t in tools
            )
            compact = REQUEST in sub or phase[0] == "compact"
            after = SUMMARY.split(".")[0] in sub
            first = not obs and MATCH in sub and (flat or nested)
            obs.append(
                dict(
                    phase="summary_request" if compact else phase[0],
                    original=MATCH in sub,
                    tool_value=RESULT in sub,
                    call_id=CID in sub,
                    prior_answer=FINAL in sub,
                    summary=after,
                    continued="ORCHID-29" in sub,
                )
            )
            name = "lookup" if nested else "mcp__desk__lookup"
            frames = (
                response_stream(name, not first, "mcp__desk" if nested else None)
                if cdx
                else messages_stream(name, not first, data.get("model", "mock"))
            )
            if compact:
                frames = json.loads(json.dumps(frames).replace(FINAL, SUMMARY))
            if cdx and first:
                # Fictional accounting exercises the client's own token threshold.
                frames[-1]["response"]["usage"] = {
                    "input_tokens": 41000,
                    "total_tokens": 41003,
                    "output_tokens": 3,
                }
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            for n, f in enumerate(frames):
                if cdx:
                    f["sequence_number"] = n
                self.wfile.write(
                    ("event: " + f["type"] + "\ndata: " + json.dumps(f) + "\n\n").encode()
                )
                self.wfile.flush()

    return Stub


def exercise(client):
    obs = []
    statuses = []
    phase = ["initial"]
    with (
        TemporaryDirectory(prefix="compaction-test-") as d,
        ThreadingHTTPServer(("127.0.0.1", 0), fake(obs, phase)) as server,
    ):
        cmd, env, empty, trace = setup(client, d, server)
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()

        def one(phase_name, args, text):
            phase[0] = phase_name
            r = subprocess.run(
                cmd + args,
                cwd=empty,
                env=env,
                input=text,
                text=True,
                capture_output=True,
                timeout=35,
            )
            statuses.append(
                dict(
                    phase=phase_name,
                    status=r.returncode,
                    answer_marker=FINAL in r.stdout,
                    explicit_boundary="compact_boundary" in r.stdout,
                    insufficient="not enough messages" in r.stdout.lower(),
                )
            )

        try:
            if client == "claude":
                sid = str(uuid.uuid4())
                cmd.remove("--no-session-persistence")
                cmd[-1] = "stream-json"
                cmd.append("--verbose")
                one("initial", ["--session-id", sid], PROMPT)
                one("compact", ["--resume", sid], "/compact")
                one("resume", ["--resume", sid], AFTER)
            else:
                cmd[-1:] = [
                    "-c",
                    "model_context_window=125000",
                    "-c",
                    "model_auto_compact_token_limit=32000",
                    "-c",
                    "compact_prompt=" + json.dumps(REQUEST + " Summarize the test."),
                    "-",
                ]
                one("initial", [], PROMPT)
        finally:
            server.shutdown()
            worker.join()
        receipts = (
            [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []
        )
        return dict(
            client=client,
            events=obs,
            processes=statuses,
            verified_lookups=sum(
                r["tool"] == "lookup" and not r["error"] and RESULT in json.dumps(r["result"])
                for r in receipts
            ),
        )


if __name__ == "__main__":
    if sys.argv[1:] != ["--local-compaction"]:
        raise SystemExit("Opt in with --local-compaction")
    print(json.dumps([exercise(c) for c in ("codex", "claude")], indent=2))
