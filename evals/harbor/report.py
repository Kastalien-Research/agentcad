"""Read Harbor trials by assignment. A missing result never becomes a product loss."""

import hashlib
import json
from datetime import datetime
from statistics import median

from cases import fingerprint, formatted

ARMS = ("stock", "unicomplex")


def read(path):
    return json.loads(path.read_text())


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def mechanism(family, evidence):
    if family == "decision":
        return evidence.get("delivered") is True
    p = evidence.get("propagation", {})
    if family == "quiet":
        return p.get("recipients") == 0 and p.get("woke") is False
    return p.get("recipients") == 1 and all(
        p.get(k) is True for k in ("contractOnly", "woke", "read", "replied", "acknowledged")
    )


def native_row(path, pair, arm, trial, task):
    e = read(path.parent / "agent/native.json")
    if e["submission"] != read(path.parent / "agent/submission.json"):
        raise ValueError("submission differs from guest snapshot")
    if trial["agent_result"]["metadata"] != {k: v for k, v in e.items() if k != "submission"}:
        raise ValueError("Harbor metadata differs from native receipt")
    scenario = read(task / "scenario.json")
    objectives = [digest((task / "instruction.md").read_text().strip())]
    publication = scenario["publication"]
    if publication:
        objectives.append(digest(scenario["review"]))
    if e.get("publication") != (digest(publication["contents"]) if publication else None):
        raise ValueError("publication mismatch")
    turns = e["turns"]
    if (
        e["arm"] != arm
        or e["client"] != pair["client"]
        or e["sandboxed"] is not True
        or e["profile"] != "default"
        or not e["version"]
        or not e["base"]
        or not e["session"]
        or scenario["family"] != pair["family"]
        or [t["objective"] for t in turns] != objectives
        or not all(t["model"] for t in turns)
        or len({t["model"] for t in turns}) != 1
    ):
        raise ValueError("worker mismatch")
    if trial["config"]["agent"]["kwargs"] != dict(client=pair["client"], task_hash=pair["task_hash"]):
        raise ValueError("agent configuration mismatch")
    timing = trial["agent_execution"]
    elapsed = datetime.fromisoformat(timing["finished_at"]) - datetime.fromisoformat(timing["started_at"])
    row = dict(
        version=e["version"],
        model=turns[0]["model"],
        base=e["base"],
        turn_limit_ms=e["turnLimitMs"],
        objectives=[t["objective"] for t in turns],
        session_hash=digest(e["session"]),
        publication=e.get("publication"),
        client_ms=sum(t["ms"] for t in turns),
        agent_ms=round(elapsed.total_seconds() * 1000),
        tools=sum(t["tools"] for t in turns),
    )
    for key in ("n_input_tokens", "n_cache_tokens", "n_output_tokens"):
        row[key] = (trial.get("agent_result") or {}).get(key)
    if arm == "unicomplex":
        row["mechanism_observed"] = mechanism(pair["family"], e)
        row["delivery"] = e.get("delivered")
        if "propagation" in e:
            row["propagation"] = {k: v for k, v in e["propagation"].items() if k not in ("change", "impact")}
    return row


def collect(root, pair, live):
    job = root / "jobs" / pair["job"]
    rows, errors = {}, []
    task = root / "tasks" / pair["task"]
    if fingerprint(task) != pair["task_hash"]:
        errors.append("changed task")
    for path in sorted(job.glob("*/result.json")):
        try:
            r = read(path)
            arm = r["agent_info"]["name"]
            if arm not in pair["arms"] or arm in rows or r["task_name"] != pair["task"]:
                raise ValueError("unexpected or duplicate trial")
            row = rows[arm] = dict(trial=r["trial_name"], checksum=r["task_checksum"])
            if r.get("exception_info") or not r.get("reward_valid"):
                errors.append(f"{arm} trial error")
                continue
            scores = r["verifier_result"]["rewards"]
            components = [scores[k] for k in ("within_scope", "first_correct", "final_correct")]
            if (
                any(v not in (0, 1) for v in scores.values())
                or scores["reward"] != int(all(components))
                or scores != read(path.parent / "verifier/reward.json")
            ):
                raise ValueError("invalid reward")
            if live:
                row.update(native_row(path, pair, arm, r, task))
            row["scores"] = scores
        except (OSError, KeyError, TypeError, ValueError, IndexError) as error:
            errors.append(f"{path.parent.name} invalid evidence ({error})")
    if len(rows) != 2 or not all("scores" in r for r in rows.values()):
        errors.append("incomplete pair")
    else:
        a, b = rows.values()
        if a["checksum"] != b["checksum"]:
            errors.append("different Harbor inputs")
        if live:
            for key in ("base", "version", "model", "turn_limit_ms", "publication", "objectives"):
                if a[key] != b[key]:
                    errors.append("different " + key)
        elif rows["oracle"]["scores"]["reward"] != 1 or rows["nop"]["scores"]["reward"] != 0:
            errors.append("invalid controls")
    return {**pair, "results": rows, "errors": errors}


def reject_reused_sessions(rows):
    seen = {}
    for row in rows:
        for trial in row["results"].values():
            session = trial.get("session_hash")
            if not session:
                continue
            if session in seen:
                for assignment in (seen[session], row):
                    if "shared session" not in assignment["errors"]:
                        assignment["errors"].append("shared session")
            else:
                seen[session] = row


def summarize(rows):
    complete = [r["results"] for r in rows if not r["errors"]]
    n = len(complete)
    delta = [p["unicomplex"]["scores"]["reward"] - p["stock"]["scores"]["reward"] for p in complete]
    missing = len(rows) - n
    summary = dict(
        assigned=len(rows),
        matched=n,
        invalid=missing,
        wins=delta.count(1),
        ties=delta.count(0),
        losses=delta.count(-1),
        mechanism_observed=sum(p["unicomplex"]["mechanism_observed"] for p in complete),
        paired_delta_pp=100 * sum(delta) / n if n else None,
        missing_bounds_pp=[100 * (sum(delta) + sign * missing) / len(rows) for sign in (-1, 1)],
    )
    for arm in ARMS:
        data = [p[arm] for p in complete]
        summary[arm] = {
            "successes": sum(r["scores"]["reward"] for r in data),
            "final_correct": sum(r["scores"]["final_correct"] for r in data),
            "stale": sum(r["scores"].get("stale_final", 0) for r in data),
            "median_client_ms": median(r["client_ms"] for r in data) if n else None,
            "median_agent_ms": median(r["agent_ms"] for r in data) if n else None,
            "tools": sum(r["tools"] for r in data),
        }
    return summary


def report(root, plan):
    live = plan["mode"] == "live"
    rows = [collect(root, p, live) for p in plan["pairs"]]
    if live:
        reject_reused_sessions(rows)
    result = dict(plan, pairs=rows)
    for row in rows:
        scores = {arm: r["scores"]["reward"] for arm, r in row["results"].items() if "scores" in r}
        print(row["job"], row["errors"] or scores)
    if live:
        summary = {}
        for family in sorted({r["family"] for r in rows}):
            subset = [r for r in rows if r["family"] == family]
            s = summary[family] = summarize(subset)
            print(
                f"{family}  {s['matched']}/{s['assigned']} matched, "
                f"stock {s['stock']['successes']}, Unicomplex {s['unicomplex']['successes']}, "
                f"W/T/L {s['wins']}/{s['ties']}/{s['losses']}, delta {s['paired_delta_pp']} pp, "
                f"mechanism observed {s['mechanism_observed']}/{s['matched']}"
            )
        result["families"] = summary
    (root / "report.json").write_text(formatted(result))
    return bool(rows) and all(not r["errors"] for r in rows)
