"""Invoke the Claude Code state protection hook with an isolated environment."""
import json
import os
import pathlib
import subprocess

HOOKS_DIR = pathlib.Path(__file__).resolve().parent.parent

def run_hook(hook: str, payload: dict, env: dict) -> subprocess.CompletedProcess:
    child = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
    child.update({key: str(value) for key, value in env.items() if value is not None})
    return subprocess.run(
        ["python3", str(HOOKS_DIR / hook)],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        env=child,
    )


def bash(command: str) -> dict:
    return {"tool_name": "Bash", "tool_input": {"command": command}}


def write(path, tool: str = "Write", key: str = "file_path") -> dict:
    return {"tool_name": tool, "tool_input": {key: str(path)}}


def hub_env(data_dir=None, workspace=None, home=None) -> dict:
    """A child environment. Omitted keys are genuinely absent, not empty."""
    env = {}
    if data_dir is not None:
        env["HUB_DATA_DIR"] = str(data_dir)
    if workspace is not None:
        env["HUB_WORKSPACE"] = workspace
    if home is not None:
        env["HOME"] = str(home)
    return env
