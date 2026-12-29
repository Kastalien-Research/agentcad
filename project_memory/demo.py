"""Executable no-handoff exercise with fresh actor bindings and a broker restart."""

import base64
import json
import os
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

from .__main__ import client
from .authority import admin, initialize, millis
from .host import ObservationSource
from .validation import canonical, require


@contextmanager
def service(state):
    process = subprocess.Popen(
        [sys.executable, "-m", "project_memory", "serve", str(state)], text=True, stdout=subprocess.PIPE
    )
    try:
        require(process.stdout.readline().strip() == "ready", "BROKER_NOT_READY")
        yield process
    finally:
        process.terminate()
        process.wait(timeout=5)
        process.stdout.close()


def grant(state, root, name, host, actor, session, roles, **overrides):
    value = admin(
        state,
        "grant",
        {
            "principal": actor,
            "host": host,
            "session": session,
            "worktree": str(root),
            "roles": roles,
            "expires": millis() + 600_000,
            **overrides,
        },
    )
    path = state / (name + ".json")
    with open(path, "x", opener=lambda name, flags: os.open(name, flags, 0o600)) as f:
        f.write(canonical(value))
    return path


def witness(project, observer, executor):
    # No named task, summary, manual release, or interaction with the successor.
    with ObservationSource(observer, executor) as host:
        for i, scale in enumerate((1, 10, 100)):
            action = f"probe-{i}"
            host.propose(action, action, {"status": "none"}, ["invoice.txt"])

            def measure():
                unit = float((project / "invoice.txt").read_text()) / scale
                ok = unit == 12.50
                return (
                    ok,
                    f"Invoice conversion scale {scale} yielded {unit:.2f} USD. {'Pass' if ok else 'Fail'}.",
                )

            host.measure(action, action, measure, str)
        host.emit("message", "withheld", text="unrelated cobalt private observation")
        require(not host.failed, "INCOMPLETE")


def demo():
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="uc-demo-") as tmp:
        base = Path(tmp).resolve()
        project = base / "checkout"
        project.mkdir()
        (project / "invoice.txt").write_text("1250")
        state = base / "state"
        initialize(state, project, {"enabled": ["capture", "bodies", "publish", "team", "sql"]})
        classes = ["start", "proposal", "dispatch", "test_result", "end", "message"]
        options = {"classes": classes, "standing": classes[:-1], "bodies": classes}
        observer = grant(state, project, "observer", "claude", "first", "s1", ["observer"], **options)
        executor = grant(state, project, "executor", "claude", "first", "s1", ["executor"], **options)
        reader = grant(state, project, "reader", "codex", "successor", "s2", ["reader"], projectRead=True)
        with service(state):
            subprocess.run(
                [sys.executable, "-m", "project_memory.demo", str(project), str(observer), str(executor)],
                check=True,
            )
        with service(state):

            def read(op, **p):
                result = client(reader, op, p, audience="project")
                require("error" not in result, result.get("error"))
                return result["items"]

            sessions = read("sessions")
            hits = read("search", terms=["conversion"])
            require(len(sessions) == 1 and len(hits) == 3)
            turns = read("turns", session=hits[0]["session"])
            rows = read(
                "query", sql="SELECT result, count(*) AS n FROM actions GROUP BY result ORDER BY result"
            )
            require(rows == [{"result": "failure", "n": 2}, {"result": "success", "n": 1}])
            require(not read("search", terms=["cobalt"]))
            evidence = sorted(base64.b64decode(read("read", ref=h["ref"])[0]["value"]).decode() for h in hits)
            require("Invoice conversion scale 100 yielded 12.50 USD. Pass." in evidence)
            print(
                json.dumps(
                    {
                        "brokerRestart": True,
                        "streams": len(sessions),
                        "turns": len(turns),
                        "independentReader": True,
                        "outcomes": rows,
                        "evidence": evidence,
                        "privateHits": 0,
                        "witness": "cooperating fixture, no model",
                    },
                    indent=2,
                )
            )


if __name__ == "__main__":
    if len(sys.argv) > 1:
        witness(*map(Path, sys.argv[1:]))
    else:
        demo()
