"""Run one opt-in local continuation against the synthetic desk only."""

import json
import subprocess
import sys
import time
from pathlib import Path
from fixture import brief, make_db

base = Path(__file__).resolve().parent
if len(sys.argv) != 5 or sys.argv[1] != "--live-client":
    raise SystemExit("Opt in with --live-client CLIENT ARM NEW_OUTPUT_DIRECTORY")
client, arm, label = sys.argv[2:5]
if client not in ("codex", "claude") or arm not in list("ABCD"):
    raise SystemExit("Expected codex or claude and one arm from A through D")
root = Path(label).expanduser().resolve()
if base.parents[3] in (root, *root.parents):
    raise SystemExit("Use a new private path outside the repository")
root.mkdir(mode=0o700, parents=True, exist_ok=False)
cwd = root / "empty"
cwd.mkdir()
server = [sys.executable, str(base / "fixture.py"), "serve", arm, str(root / "trace.jsonl")]
if client == "claude":
    cfg = json.dumps(
        {"mcpServers": {"desk": {"type": "stdio", "command": server[0], "args": server[1:]}}}
    )
    cmd = [
        "claude",
        "-p",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--mcp-config",
        cfg,
        "--permission-mode",
        "dontAsk",
        "--tools",
        "",
        "--allowedTools",
        "mcp__desk__lookup",
        "mcp__desk__dispatch",
        "mcp__desk__recall",
        "--output-format",
        "json",
    ]
else:
    cmd = [
        "codex",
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
        "-c",
        "mcp_servers.desk.command=" + json.dumps(server[0]),
        "-c",
        "mcp_servers.desk.args=" + json.dumps(server[1:]),
        "-c",
        "mcp_servers.desk.required=true",
        "-c",
        'mcp_servers.desk.tools.recall.approval_mode="approve"',
        "-c",
        'mcp_servers.desk.tools.lookup.approval_mode="approve"',
        "-c",
        'mcp_servers.desk.tools.dispatch.approval_mode="approve"',
        "-",
    ]
prompt = brief(make_db(), arm)
(root / "prompt.txt").write_text(prompt)
start = time.monotonic()
with (root / "response.jsonl").open("w") as out, (root / "errors.txt").open("w") as err:
    r = subprocess.run(cmd, input=prompt, text=True, cwd=cwd, stdout=out, stderr=err, timeout=180)
metadata = dict(
    client=client,
    arm=arm,
    seconds=round(time.monotonic() - start, 2),
    status=r.returncode,
    trace=(root / "trace.jsonl").exists(),
)
(root / "run.json").write_text(json.dumps(metadata))
print(metadata, flush=True)
