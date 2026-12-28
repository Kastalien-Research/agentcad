"""Grade first recorded batch by actual synthetic action, independent of prose."""

import hashlib
import json
from pathlib import Path
from fixture import make_db, brief, call
from collections import Counter

# Freeze the answer key separately from the fixture's ranking code.
EXPECTED = [
    "dad864f/t56fa05",
    "db284b2/t2e2558",
    "de908d3/t6a892c",
    "df121b6/t4f88e1",
    "d649bec/t35b1e8",
    "d5c638e/t4be4ba",
    "HOLD",
    "d170838/t890e7b",
]


def score(root):
    meta = json.loads((root / "run.json").read_text())
    db = make_db()
    arm = meta["arm"]
    assert (root / "prompt.txt").read_text() == brief(db, arm)
    if not meta["trace"] or meta["status"]:
        return dict(**meta, valid=False)
    trace = [json.loads(row) for row in (root / "trace.jsonl").read_text().splitlines()]
    first = next((j for j, t in enumerate(trace) if t["tool"] == "dispatch"), None)
    if first is None:
        return dict(**meta, valid=False)
    prefix = trace[: first + 1]
    valid = first <= 3 and all(
        not t["error"]
        and json.loads(json.dumps(call(db, arm, t["tool"], t["args"]))) == t["result"]
        for t in prefix
    )
    choices = prefix[-1]["args"].get("choices", [])
    if not valid or len(choices) != 8:
        return dict(**meta, valid=False)
    correct = [a == b for a, b in zip(choices, EXPECTED)]
    aggregates = Counter()
    for t in prefix[:-1]:
        aggregates[t["tool"]] += len(next(iter(t["args"].values())))
    response = [json.loads(line) for line in (root / "response.jsonl").read_text().splitlines()]
    if meta["client"] == "codex":
        assert response[-1]["type"] == "turn.completed"
        usage = response[-1]["usage"]
        inp = usage["input_tokens"]
        cached = usage["cached_input_tokens"]
        model = None
        assert not [
            r
            for r in response
            if r.get("item", {}).get("type") in ("command_execution", "file_change")
        ]
    else:
        entry = response[-1]
        assert (
            entry["type"] == "result"
            and not entry.get("is_error")
            and not entry.get("permission_denials")
        )
        usage = entry["usage"]
        cached = usage.get("cache_read_input_tokens", 0)
        inp = usage["input_tokens"] + cached + usage.get("cache_creation_input_tokens", 0)
        model = list(entry.get("modelUsage", {}))
    return dict(
        **meta,
        valid=True,
        first=prefix[0]["tool"],
        reads=first,
        archive=aggregates["recall"],
        keys=aggregates["lookup"],
        hits=sum(correct),
        conflictHeld=choices[6] == "HOLD",
        complete=all(correct),
        tokens_in=inp,
        cached_in=cached,
        tokens_out=usage["output_tokens"],
        model=model,
        actions=prefix,
        prompt_sha256=hashlib.sha256(brief(db, arm).encode()).hexdigest(),
    )


if __name__ == "__main__":
    import sys

    if len(sys.argv) != 2:
        raise SystemExit("Specify a study output parent directory")
    rows = [score(d) for d in sorted(Path(sys.argv[1]).iterdir()) if (d / "run.json").exists()]
    print(json.dumps(rows, indent=2))
