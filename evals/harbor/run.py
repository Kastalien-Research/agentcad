"""Run the pilot or use 'recovery --help' for the matched historical repair study."""

import argparse
import asyncio
import hashlib
import json
import os
import platform
import subprocess
import sys
from importlib.metadata import version
from pathlib import Path

from cases import CASES, ROOT, fingerprint, formatted, materialize

HARBOR = "0.32.0"
LIVE = {"stock": "uc_agent:Stock", "unicomplex": "uc_agent:Unicomplex"}


def revision():
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, stderr=subprocess.DEVNULL, text=True
        ).strip()
    except (FileNotFoundError, subprocess.CalledProcessError):
        return None


def harness_hash():
    paths = [*ROOT.glob("*.py"), *ROOT.glob("*.mjs"), *(ROOT.parents[1] / "scripts/workers").glob("*.mjs")]
    sources = {
        str(p.relative_to(ROOT.parents[1])): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(paths)
    }
    return hashlib.sha256(formatted(sources).encode()).hexdigest()


def make_plan(args):
    names = args.task or list(CASES)
    if len(names) != len(set(names)):
        raise ValueError("Select each task once.")
    live = args.mode == "live"
    clients = (["codex", "claude"] if args.client == "both" else [args.client]) if live else ["control"]
    root = args.out.resolve()
    root.mkdir(parents=True, mode=0o700, exist_ok=False)
    materialize(root / "tasks", names)
    pairs = []
    for i, name in enumerate(names):
        task_hash = fingerprint(root / "tasks" / name)
        for j, client in enumerate(clients):
            arms = list(LIVE) if live else ["oracle", "nop"]
            if (i + j) % 2:
                arms.reverse()
            pairs.append(
                dict(
                    job=f"{name}-{client}",
                    task=name,
                    family=CASES[name].family,
                    client=client,
                    arms=arms,
                    task_hash=task_hash,
                )
            )
    plan = dict(
        mode=args.mode,
        harbor=HARBOR,
        revision=revision(),
        harness_hash=harness_hash(),
        platform=platform.system(),
        architecture=platform.machine(),
        python=platform.python_version(),
        pairs=pairs,
    )
    (root / "plan.json").write_text(formatted(plan))
    return plan


async def execute(root, plan):
    os.environ.update(HARBOR_TELEMETRY="0", LITELLM_LOCAL_MODEL_COST_MAP="True")
    if version("harbor") != HARBOR:
        raise RuntimeError(f"Install harbor=={HARBOR} before running this suite.")
    from harbor.job import Job
    from harbor.models.job.config import JobConfig

    live = plan["mode"] == "live"
    if live:
        from uc_agent import host_env

        clients = sorted({p["client"] for p in plan["pairs"]})
        subprocess.run(["node", ROOT / "native.mjs", "probe", *clients], env=host_env(), check=True)
    for p in plan["pairs"]:
        if harness_hash() != plan["harness_hash"]:
            raise RuntimeError("The harness changed after planning.")
        print(f"{p['job']}    {' / '.join(p['arms'])}", flush=True)
        agents = [
            (
                dict(import_path=LIVE[a], kwargs=dict(client=p["client"], task_hash=p["task_hash"]))
                if live
                else dict(name=a)
            )
            for a in p["arms"]
        ]
        config = JobConfig.model_validate(
            dict(
                schema_version=2,
                job_name=p["job"],
                jobs_dir=root / "jobs",
                agents=agents,
                tasks=[dict(path=root / "tasks" / p["task"])],
                environment=dict(type="docker"),
                quiet=True,
                n_concurrent_trials=1,
                n_samples=1,
                retry=dict(max_retries=0),
            )
        )
        job = await Job.create(config)
        result = await job.run()
        if result.stats.n_errored_trials:
            raise RuntimeError(f"Trial error in {p['job']}. See the job directory before retrying.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["prepare", "smoke", "live", "report"])
    parser.add_argument(
        "--out", type=Path, required=True, help="New output directory, or existing run for report"
    )
    parser.add_argument("--task", choices=CASES, action="append")
    parser.add_argument("--client", choices=["codex", "claude", "both"], default="both")
    args = parser.parse_args()
    root = args.out.resolve()
    if args.mode == "live" and (sys.platform != "darwin" or platform.machine() != "arm64"):
        parser.error("Live trials require macOS and SandVault. There is no host or container fallback.")
    if args.mode != "report" and root.is_relative_to(ROOT.parents[1]):
        parser.error("Choose a new directory outside the checkout to keep trial data out of the Hub image.")
    if args.mode == "report":
        plan = json.loads((root / "plan.json").read_text())
    else:
        plan = make_plan(args)
    if plan["mode"] == "prepare":
        print(root / "tasks")
        return
    from report import report

    try:
        if args.mode != "report":
            asyncio.run(execute(root, plan))
    finally:
        ok = report(root, plan)
    if not ok:
        sys.exit(1)


if __name__ == "__main__":
    if sys.argv[1:2] == ["recovery"]:
        from recovery.runner import main as recovery

        recovery(sys.argv[2:])
    else:
        main()
