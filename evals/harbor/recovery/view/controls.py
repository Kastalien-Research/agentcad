"""Reconstruct the pre-run display from the 48 actual Harbor control scores."""

import csv
import json
import subprocess
import tempfile
from pathlib import Path

from cases import formatted
from recovery.analysis import COMPONENTS, check_design, require
from recovery.prices import RATES
from recovery.runner import create, require_harness, trials
from recovery.world import HERE, digest, generate
from report import read


def effect(workspace, graph, answer):
    # Show how a statement of truth in the intake propagates to actual values.
    audit = workspace["audit.json"]
    comparison = {}
    for role, path in graph["nodes"].items():
        old, new = workspace[path]["entries"], answer[path]["entries"]
        before, after = next((a, b) for a, b in zip(old, new) if a != b)
        comparison[role] = [before, after]
    return dict(supplier=audit["supplier"], records=comparison)


def examples_for(rows, graphs):
    examples = {}
    for row in rows:
        task = row["task"]
        if task in examples:
            continue
        files, graph, solution = generate(row["seed"], row["depth"], row["event"], row["explicit"])
        require(graph == graphs[task], "Graph differs from the generated case")
        original = {p: json.loads(files[p]) for p in ("audit.json", *graph["nodes"].values())}
        examples[task] = effect(original, graph, solution)
    return examples


def checked_controls(plan_path, csv_path):
    plan = read(plan_path)
    require(plan["mode"] == "prepare", "Expected a locked pre-run plan")
    check_design(plan)
    with csv_path.open(newline="") as source:
        controls = list(csv.DictReader(source))
    require(len(controls) == 48, "Wrong number of controls")
    graphs, examples, tests, outcomes = {}, {}, [], {}
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp) / "replay"
        smoke = create(root, "smoke")
        require_harness(plan)
        for number, job, pair, arm in trials(smoke):
            row = controls[number - 1]
            name = pair["task"]
            task = root / "tasks" / name
            for key in ("task_hash", "client", "seed", "depth", "event", "pair", "explicit"):
                require(row[key] == str(pair[key]), "Changed control " + key)
            require(
                row["arm"] == arm
                and int(row["number"]) == number
                and int(row["position"]) == pair["arms"].index(arm) + 1,
                "Changed control order",
            )
            scores = {key: int(row[key]) for key in (*COMPONENTS, "reward")}
            require(scores["reward"] == int(arm == "oracle" or pair["event"] == "quiet"), "Control mismatch")
            answer = read(task / "solution/answer.json")
            submission = root / (job + ".json")
            submission.write_text(
                formatted(dict(withinScope=True, changes=answer if arm == "oracle" else {}))
            )
            tests.append(
                dict(root=str(task / "environment/workspace"), submission=str(submission), scores=scores)
            )
            outcomes.setdefault(name, {})[arm] = dict(scores=scores)
            if name not in graphs:
                graphs[name] = read(task / "graph.json")
                workspace = task / "environment/workspace"
                original = {p: read(workspace / p) for p in ("audit.json", *graphs[name]["nodes"].values())}
                examples[name] = effect(original, graphs[name], answer)
        subprocess.run(["node", HERE / "recheck.mjs"], input=json.dumps(tests), text=True, check=True)
        subjects = {p["task"]: p["task_hash"] for p in smoke["pairs"]}
        require(all(subjects[p["task"]] == p["task_hash"] for p in plan["pairs"]), "Changed live fixture")
    return dict(
        revision=plan["revision"],
        harness=plan["harness"],
        plan_sha256=digest(formatted(plan)),
        pairs=plan["pairs"],
        graphs=graphs,
        examples=examples,
        controls=controls,
        outcomes=outcomes,
        rates=RATES,
        summary=dict(status="prepared", controls=len(controls), sessions=0),
        rows=[],
    )
