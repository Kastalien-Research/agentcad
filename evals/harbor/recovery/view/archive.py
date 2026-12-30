"""Recreate the public tasks and regrade the portable evidence with no model access."""

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from cases import formatted
from recovery.analysis import report, require, summarize, table
from recovery.prices import invoice_views, unallocated_output
from recovery.runner import CHECK, SESSIONS, create, trials
from recovery.world import HERE, digest, objective
from report import read


def public_data(thing, vocabulary):
    """Do not publish arbitrary guest text. Allow only original or reference strings."""
    if type(thing) is dict:
        for k, v in thing.items():
            public_data(k, vocabulary)
            public_data(v, vocabulary)
    elif type(thing) is list:
        for v in thing:
            public_data(v, vocabulary)
    elif type(thing) is str:
        require(thing in vocabulary, "Non-fixture text in submission. Review locally.")
    else:
        require(thing is None or type(thing) in (bool, int), "Non-fixture value")


def words(thing):
    if type(thing) is dict:
        for key, value in thing.items():
            yield key
            yield from words(value)
    elif type(thing) is list:
        for value in thing:
            yield from words(value)
    elif type(thing) is str:
        yield thing


def verify(directory):
    receipts = read(directory / "receipts.json")
    changes = read(directory / "submissions.json")
    rows = receipts["rows"]
    require(len(rows) in (CHECK, SESSIONS) and len(changes) == len(rows), "Incomplete archive")
    require(summarize(rows) == receipts["summary"], "Changed summary")
    with tempfile.TemporaryDirectory() as d:
        root = Path(d) / "replay"
        plan = create(root, "prepare")
        checks = []
        for number, job, pair, arm in trials(plan):
            if number > len(rows):
                break
            row = rows[number - 1]
            require(
                row["number"] == number
                and row["arm"] == arm
                and row["position"] == pair["arms"].index(arm) + 1
                and all(row[k] == v for k, v in pair.items() if k != "arms"),
                "Wrong arm or fixture hash",
            )
            task = root / "tasks" / pair["task"]
            graph = read(task / "graph.json")
            require(graph == receipts["graphs"][pair["task"]], "Different dependency graph")
            paths = sorted(graph["nodes"].values()) if arm == "perfect" else None
            instruction = (task / "instruction.md").read_text()
            require(
                paths == row["locations"] and digest(objective(instruction, paths)) == row["objective"],
                "Treatment changed",
            )
            require(
                row["costs"]
                == invoice_views(row["client"], row["requests"], row["usage"], row.get("estimated"))
                and row["unallocated_output"] == unallocated_output(row["requests"], row["usage"]),
                "Changed price or output allocation",
            )
            submission = changes[job]
            require(
                row["submission_sha256"] == digest(formatted(submission))
                and row["changed"] == sorted(submission["changes"]),
                "Different submission",
            )
            require(set(submission) == {"withinScope", "changes"}, "Unexpected fields in submission")
            workspace = task / "environment/workspace"
            vocabulary = set(words(read(task / "solution/answer.json")))
            for name in submission["changes"]:
                require(
                    name.startswith("work/")
                    and Path(name).parent == Path("work")
                    and (workspace / name).is_file(),
                    "Unexpected record",
                )
                vocabulary.update(words(read(workspace / name)))
            public_data(list(submission["changes"].values()), vocabulary)
            output = root / (job + ".json")
            output.write_text(formatted(submission))
            checks.append(dict(root=str(workspace), submission=str(output), scores=row["scores"]))
        subprocess.run(["node", HERE / "recheck.mjs"], input=formatted(checks), text=True, check=True)
        table(root, rows)
        require((root / "trials.csv").read_bytes() == (directory / "trials.csv").read_bytes(), "CSV mismatch")
    print("Verified", len(rows), "assignments, prompts, grades, usage calculations and trial rows")


def export(private, dest):
    plan = read(private / "plan.json")
    require(plan["mode"] == "live", "Only native receipts can be archived")
    limit = None if (private / "repair-017.claim").exists() else CHECK
    result = report(private, plan, limit)
    outputs = {}
    for n, job, _, _ in trials(plan):
        if n > len(result["rows"]):
            break
        (source,) = (private / "jobs" / job).glob("*/agent/submission.json")
        outputs[job] = read(source)
    with tempfile.TemporaryDirectory() as d:
        staging = Path(d)
        for file in ("trials.csv", "receipts.json"):
            shutil.copyfile(private / file, staging / file)
        (staging / "submissions.json").write_text(formatted(outputs))
        verify(staging)
        dest.mkdir(parents=True, exist_ok=False)
        for file in staging.iterdir():
            shutil.copyfile(file, dest / file.name)
    verify(dest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--export-from", type=Path, help="Private run to export into a new directory")
    args = parser.parse_args()
    if args.export_from:
        export(args.export_from, args.directory)
    else:
        verify(args.directory)
