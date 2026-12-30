"""Run Experiment 01. Only live, resume and continue can dispatch model requests."""

import argparse
import asyncio
import hashlib
import json
import os
import platform
import random
import subprocess
import sys
from importlib.metadata import version
from pathlib import Path

from cases import ROOT, fingerprint, formatted
from report import read
from run import HARBOR, revision

from .world import EVENTS, HERE, HISTORIES, SEEDS, digest, materialize

CLIENTS = ("codex", "claude")
ARMS = ("unaided", "perfect")
CHECK = 16
SESSIONS = 64


def source_hashes():
    sources = [*ROOT.glob("*.py"), *ROOT.glob("*.mjs"), *(ROOT.parents[1] / "scripts/workers").glob("*.mjs")]
    sources += [p for p in HERE.iterdir() if p.suffix in (".py", ".mjs", ".md", ".json")]
    return {
        str(p.relative_to(ROOT.parents[1])): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(sources)
    }


def harness():
    return digest(formatted(source_hashes()))


def require_harness(plan):
    sources = source_hashes()
    current = digest(formatted(sources))
    if current == plan["harness"]:
        return current
    # A single reviewed accounting amendment. Reconstruct the entire original
    # fingerprint, so even one byte changed outside these files fails closed.
    amendment = read(HERE / "controls/metering.json")
    allowed = {f"evals/harbor/recovery/{name}.py" for name in ("prices", "analysis", "runner")}
    original = amendment["original_files"]
    if (
        set(original) != allowed
        or amendment["amended_harness"] != current
        or amendment["original_harness"] != plan["harness"]
        or digest(formatted(plan)) not in amendment["plans"]
        or digest(formatted({**sources, **original})) != plan["harness"]
    ):
        raise RuntimeError("The protocol changed after planning")
    return current


def design(smoke=False):
    """Four balanced blocks. The first eight pairs cover all strata and seeds."""
    if smoke:
        for i, seed in enumerate(SEEDS):
            for depth in HISTORIES:
                for event in (*EVENTS, "quiet"):
                    yield seed, depth, event, i % 2 == 0, "control", ["oracle", "nop"]
        return
    rng = random.Random(23261)
    offsets = [0, 1, 2, 3] * 2
    rng.shuffle(offsets)
    strata = [(d, e, c) for d in HISTORIES for e in EVENTS for c in CLIENTS]
    order = [0, 1] * 4
    rng.shuffle(order)
    for block in range(4):
        for j in rng.sample(range(8), 8):
            i = (offsets[j] + block) % 4
            depth, event, client = strata[j]
            arms = list(ARMS)
            if (order[j] + block) % 2:
                arms.reverse()
            yield SEEDS[i], depth, event, i % 2 == 0, client, arms


def create(root, mode):
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    pairs, tasks = [], {}
    for i, (seed, depth, event, explicit, client, arms) in enumerate(design(mode == "smoke")):
        name = f"b{seed}-d{depth}-{event}"
        task = root / "tasks" / name
        if name not in tasks:
            materialize(task, seed, depth, event, explicit)
            tasks[name] = fingerprint(task)
        pairs.append(
            dict(
                pair=i + 1,
                task=name,
                seed=seed,
                depth=depth,
                event=event,
                explicit=explicit,
                client=client,
                arms=arms,
                task_hash=tasks[name],
            )
        )
    subprocess.run(["node", HERE / "verify.mjs", *(root / "tasks" / task for task in tasks)], check=True)
    plan = dict(
        mode=mode,
        protocol=1,
        revision=revision(),
        harness=harness(),
        harbor=HARBOR,
        pairs=pairs,
        platform=platform.system(),
        python=platform.python_version(),
    )
    (root / "plan.json").write_text(formatted(plan))
    return plan


def trials(plan):
    for pair in plan["pairs"]:
        for j, arm in enumerate(pair["arms"]):
            number = 2 * pair["pair"] + j - 1
            yield number, f"repair-{number:03d}", pair, arm


def preflight():
    from uc_agent import host_env

    proc = subprocess.run(
        ["node", HERE / "native.mjs", "preflight"], capture_output=True, text=True, env=host_env()
    )
    if proc.returncode:
        raise RuntimeError(proc.stderr[-1500:])
    clients = [json.loads(s) for s in proc.stdout.splitlines()]
    if [r["client"] for r in clients] != list(CLIENTS) or not all(
        r["sandboxed"] is True and r["profile"] == "default" and r["effort"] == "medium" for r in clients
    ):
        raise RuntimeError("Invalid preflight")
    return {r["client"]: r for r in clients}


def config(root, job, pair, arm, clients):
    from harbor.models.job.config import JobConfig

    agent = dict(name=arm)
    if clients:
        client = pair["client"]
        agent = dict(
            import_path="recovery.agent:" + arm.capitalize(),
            kwargs=dict(client=client, task_hash=pair["task_hash"], version_pin=clients[client]["version"]),
        )
    return JobConfig.model_validate(
        dict(
            schema_version=2,
            job_name=job,
            jobs_dir=root / "jobs",
            agents=[agent],
            tasks=[dict(path=root / "tasks" / pair["task"])],
            environment=dict(type="docker"),
            quiet=True,
            n_concurrent_trials=1,
            n_samples=1,
            retry=dict(max_retries=0),
        )
    )


def claimed_prefix(root, plan):
    claims = {p.stem for p in root.glob("repair-*.claim")}
    jobs = {p.name for p in (root / "jobs").glob("repair-*")}
    completed = len(claims)
    prefix = {job for n, job, _, _ in trials(plan) if n <= completed}
    if claims != prefix or jobs != prefix or completed in (0, CHECK) or completed >= SESSIONS:
        raise RuntimeError("Resume requires an uninterrupted prefix within a block")
    return completed


async def execute(root, plan, continuing, resuming=False):
    os.environ.update(HARBOR_TELEMETRY="0", LITELLM_LOCAL_MODEL_COST_MAP="True")
    if version("harbor") != HARBOR:
        raise RuntimeError(f"Install harbor=={HARBOR}")
    from harbor.job import Job
    from .analysis import check_design, collect, report, validate_gate, verified_rows

    live = plan["mode"] == "live"
    check_design(plan)
    require_harness(plan)
    completed = claimed_prefix(root, plan) if resuming else 0
    clients = preflight() if live else {}
    if continuing or resuming:
        if clients != read(root / "clients.json"):
            raise RuntimeError("Client configuration changed")
        if resuming:
            verified_rows(root, plan, completed)
            continuing = completed > CHECK
        if continuing:
            if not (root / "checkpoint.json").is_file() or (
                not resuming and (root / "repair-017.claim").exists()
            ):
                raise RuntimeError("Expected a complete instrumentation block")
            validate_gate(root, report(root, plan, CHECK))
    else:
        (root / "clients.json").write_text(formatted(clients))
    for number, job, pair, arm in trials(plan):
        if number <= completed or (live and (number <= CHECK) == continuing):
            continue
        task = root / "tasks" / pair["task"]
        require_harness(plan)
        if fingerprint(task) != pair["task_hash"]:
            raise RuntimeError("The protocol or task changed after planning")
        # The exclusive claim is never cleared. An unverified attempt cannot be silently rerun.
        with (root / f"{job}.claim").open("x") as claim:
            claim.write(formatted(dict(pair=pair["pair"], arm=arm)))
        print(f"{number:02d} {pair['task']} {pair['client']} {arm}", flush=True)
        run = await Job.create(config(root, job, pair, arm, clients))
        result = await run.run()
        if result.stats.n_errored_trials:
            raise RuntimeError(f"Trial error in {job}. Inspect private logs before proceeding.")
        collect(root, job, pair, arm, clients)


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "mode", choices=["prepare", "smoke", "live", "resume", "continue", "report", "calibrate"]
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--pilot", type=Path)
    args = parser.parse_args(argv)
    root = args.out.resolve()
    if args.mode == "calibrate":
        from .prices import calibrate

        if not args.pilot:
            parser.error("Supply --pilot with the private original Harbor run directory")
        calibrate(args.pilot.resolve(), root)
        return
    if args.mode in ("live", "resume", "continue"):
        if (
            sys.platform != "darwin"
            or platform.machine() != "arm64"
            or not root.is_relative_to(Path.home().resolve())
        ):
            parser.error(
                "Live trials require Apple Silicon SandVault and a private output path under the host home"
            )
    if root.is_relative_to(ROOT.parents[1]):
        parser.error("Keep run data outside the checkout")
    existing = args.mode in ("continue", "resume", "report")
    plan = read(root / "plan.json") if existing else create(root, args.mode)
    if args.mode in ("continue", "resume") and plan["mode"] != "live":
        parser.error("Only live sessions can be continued")
    if plan["mode"] == "prepare":
        print(root / "plan.json")
        return
    if args.mode != "report":
        asyncio.run(execute(root, plan, args.mode == "continue", args.mode == "resume"))
    from .analysis import report

    limit = CHECK if plan["mode"] == "live" and not (root / "repair-017.claim").exists() else None
    result = report(root, plan, limit)
    print(json.dumps(result["summary"], indent=2))
