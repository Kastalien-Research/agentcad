"""Check native JSONL -> project SQLite on real CLIs, only against loopback.

Run after build:wiki. The repo's synthetic provider requests a single fictional
lookup. Nothing connects to a live Hub or the operator's model providers.
"""

import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import time
from http.server import ThreadingHTTPServer
from tempfile import TemporaryDirectory
from threading import Thread

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/unicomplex-impact"
sys.path.insert(0, str(ROOT / "docs/research/project-memory/lab"))
import wire  # noqa: E402


def check(client):
    observed = []
    with (
        TemporaryDirectory(prefix="uc-event-probe-") as tmp,
        ThreadingHTTPServer(("127.0.0.1", 0), wire.handler(observed, False)) as server,
    ):
        cmd, env, cwd, trace = wire.setup(client, str(Path(tmp).resolve()), server)
        node = shutil.which("node")
        env["PATH"] += os.pathsep + str(Path(node).parent)
        env["UNICOMPLEX_STATE_DIR"] = str(Path(tmp) / "state")
        subprocess.run(
            [node, PLUGIN / "project.mjs", "enable", cwd], cwd=cwd, env=env, check=True
        )
        args = [str(PLUGIN / "history.mjs"), "serve"]
        if client == "codex":
            cmd.remove("--ephemeral")
            params = {"command": node, "args": args, "required": True,
                      "env_vars": ["UNICOMPLEX_STATE_DIR", "CODEX_HOME"]}
            for key, value in params.items():
                cmd[-1:-1] = ["-c", "mcp_servers.unicomplex-history." + key + "=" + json.dumps(value)]
        else:
            cmd.remove("--no-session-persistence")
            i = cmd.index("--mcp-config") + 1
            cfg = json.loads(cmd[i])
            cfg["mcpServers"]["unicomplex-history"] = {"command": node, "args": args}
            cmd[i] = json.dumps(cfg)
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            reply = subprocess.run(cmd, cwd=cwd, env=env, input=wire.PROMPT, text=True,
                                   capture_output=True, timeout=60)
        finally:
            server.shutdown()
            worker.join()
        assert reply.returncode == 0 and wire.FINAL in reply.stdout, (reply.returncode, reply.stderr[-500:], observed)
        assert trace.is_file() and any(r.get("matched_result") for r in observed), observed
        home = Path(env["CODEX_HOME" if client == "codex" else "CLAUDE_CONFIG_DIR"])
        files = list((home / ("sessions" if client == "codex" else "projects")).rglob("*.jsonl"))
        assert files, "Client did not persist a native log"
        db = next(Path(env["UNICOMPLEX_STATE_DIR"]).glob("*/project.sqlite"))
        connection = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)
        try:
            for _ in range(75):
                events = connection.execute("SELECT stream,seq,CAST(raw AS BLOB) FROM events ORDER BY stream,seq").fetchall()
                if len(events) == sum(len(f.read_bytes().splitlines()) for f in files):
                    break
                time.sleep(0.1)
            for file in files:
                native = file.read_bytes()
                session = file.stem[-36:] if client == "codex" else file.stem
                saved = b"".join(raw for stream, _, raw in events if stream == client + ":" + session)
                assert native == saved, (client, len(native), len(saved), len(events), [
                    json.loads(line).get("type") for line in native.splitlines()[len(events):]
                ])
            assert all(any(marker.encode() in raw for _, _, raw in events)
                       for marker in [wire.MATCH, wire.CID, wire.RESULT, wire.FINAL])
            print(client, "verified", len(events), "native events including the tool call and result", flush=True)
        finally:
            connection.close()


if __name__ == "__main__":
    for host in sys.argv[1:] or ["codex", "claude"]:
        check(host)
