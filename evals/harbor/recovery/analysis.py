"""Read back both Harbor and native evidence. Refuse silent exclusions."""

import csv
import subprocess
from statistics import median

from cases import fingerprint, formatted
from report import read

from .prices import MODELS, RATES, TOKENS, VIEWS, invoice_views, unallocated_output
from .runner import ARMS, CHECK, CLIENTS, SESSIONS, design, require_harness, trials
from .world import HERE, HISTORIES, digest, objective

COMPONENTS = ("within_scope", "unaffected", "importer", "ledger", "holds", "credit")


def require(test, reason):
    if not test:
        raise ValueError(reason)


def collect(root, job, pair, arm, clients):
    task = root / "tasks" / pair["task"]
    require(fingerprint(task) == pair["task_hash"], "Changed task")
    require(read(root / f"{job}.claim") == dict(pair=pair["pair"], arm=arm), "Unassigned attempt")
    (result_path,) = (root / "jobs" / job).glob("*/result.json")
    result = read(result_path)
    run = result_path.parent
    require(result["agent_info"]["name"] == arm and result["task_name"] == pair["task"], "Wrong assignment")
    require(not result.get("exception_info") and result["reward_valid"], "Harbor trial failed")
    scores = read(run / "verifier/reward.json")
    require(
        set(scores) == {*COMPONENTS, "reward"}
        and scores == result["verifier_result"]["rewards"]
        and all(x in (0, 1) for x in scores.values())
        and scores["reward"] == int(all(scores[k] for k in COMPONENTS)),
        "Inconsistent grade",
    )
    row = dict(
        number=int(job.split("-")[-1]),
        **{k: v for k, v in pair.items() if k != "arms"},
        arm=arm,
        position=pair["arms"].index(arm) + 1,
        checksum=result["task_checksum"],
        scores=scores,
    )
    if pair["client"] == "control":
        require(scores["within_scope"] and scores["unaffected"], "Broken control checkout")
        require(
            scores["reward"] == int(arm == "oracle" or pair["event"] == "quiet"), "Failed offline control"
        )
        return row

    evidence = read(run / "agent/native.json")
    submission = read(run / "agent/submission.json")
    require(submission == evidence.pop("submission"), "Submission mismatch")
    agent = result["agent_result"]
    require(evidence == agent["metadata"], "Metadata mismatch")
    client = pair["client"]
    expected = clients[client]
    require(
        result["config"]["agent"]["kwargs"]
        == dict(client=client, task_hash=pair["task_hash"], version_pin=expected["version"]),
        "Configuration mismatch",
    )
    require(
        evidence["cleaned"] is True
        and evidence["profile"] == "default"
        and evidence["sandboxed"] is True
        and evidence["limit"] == 300_000
        and evidence["model"] == MODELS[client]
        and evidence["effort"] == "medium"
        and all(evidence[k] == expected[k] for k in ("client", "model", "effort", "version")),
        "Client binding or cleanup failure",
    )
    require(
        evidence["session"] and evidence["base"] and (not evidence["timeout"] or not scores["reward"]),
        "Invalid termination",
    )
    graph = read(task / "graph.json")
    paths = sorted(graph["nodes"].values()) if arm == "perfect" else None
    instruction = (task / "instruction.md").read_text()
    require(evidence["objective"] == digest(objective(instruction, paths)), "Prompt mismatch")
    usage = evidence["usage"]
    for key, field in zip(TOKENS, ("n_input_tokens", "n_cache_tokens", "n_output_tokens")):
        require(usage[key] == agent[field], "Harbor totals differ from native usage")
    costs = invoice_views(client, evidence["requests"], usage, evidence.get("estimated"))
    row["unallocated_output"] = unallocated_output(evidence["requests"], usage)
    if client == "claude":
        require("estimated" in evidence, "No Claude estimate")
        row["estimate_delta"] = round(evidence["estimated"] - costs["observed"], 9)
    row.update(
        costs=costs,
        session_sha256=digest(evidence.pop("session")),
        changed=sorted(submission["changes"]),
        submission_sha256=digest(formatted(submission)),
        locations=paths,
        **evidence,
    )
    return row


def aggregate(rows, view):
    n = len(rows)
    hits = sum(r["scores"]["reward"] for r in rows)
    spending = round(sum(r["costs"][view] for r in rows), 9)
    return dict(
        n=n,
        hits=hits,
        r=hits / n,
        spent=spending,
        mean=spending / n,
        k=spending / hits if hits else None,
        median_ms=median(r["ms"] for r in rows),
    )


def compare(rows, view):
    u, g = (aggregate([r for r in rows if r["arm"] == a], view) for a in ARMS)
    require(u["n"] == g["n"], "Unequal groups")
    both = g["hits"] and u["hits"]
    budget = g["r"] * u["k"] - g["mean"] if u["hits"] else None
    cheaper = bool(both and g["k"] < u["k"])
    more_reliable = g["r"] > u["r"]
    tradeoff = bool(both and (g["r"] - u["r"]) * (g["k"] - u["k"]) > 0)
    return dict(
        unaided=u,
        perfect=g,
        budget=budget,
        cheaper=cheaper,
        more_reliable=more_reliable,
        tradeoff=tradeoff,
        opportunity=cheaper or more_reliable,
    )


def summarize(rows):
    require(len({r["session_sha256"] for r in rows}) == len(rows), "Session reused")
    regimes = []
    for depth in HISTORIES:
        for client in (*CLIENTS, "pooled"):
            matching = [r for r in rows if r["depth"] == depth and client in (r["client"], "pooled")]
            by_price = {v: compare(matching, v) for v in VIEWS}
            regimes.append(
                dict(
                    depth=depth,
                    client=client,
                    views=by_price,
                    cache_sensitive=len({c["cheaper"] for c in by_price.values()}) > 1,
                )
            )
    # Pooled comparisons use equal client weights. Client-specific contrasts
    # are diagnostics, not extra chances to pass the advancement rule.
    pooled = [r for r in regimes if r["client"] == "pooled"]
    advance = any(all(v["opportunity"] for v in r["views"].values()) for r in pooled)
    sensitive = any(r["cache_sensitive"] for r in pooled)
    no_success = any(not any(r["views"]["observed"][a]["hits"] for a in ARMS) for r in pooled)
    status = (
        "instrumentation"
        if len(rows) != SESSIONS
        else "opportunity" if advance else "unresolved" if sensitive or no_success else "stop"
    )
    return dict(
        sessions=len(rows),
        status=status,
        hits=sum(r["scores"]["reward"] for r in rows),
        costs={v: round(sum(r["costs"][v] for r in rows), 9) for v in VIEWS},
        max_claude_estimate_gap=max(abs(r["estimate_delta"]) for r in rows if r["client"] == "claude"),
        timeouts=sum(r["timeout"] for r in rows),
        cache_sensitive=sensitive,
        regimes=regimes,
    )


def check_design(plan):
    smoke = plan["mode"] == "smoke"
    expected = list(design(smoke))
    require(len(plan["pairs"]) == len(expected), "Unexpected number of pairs")
    for i, (p, values) in enumerate(zip(plan["pairs"], expected), start=1):
        require(
            (p["seed"], p["depth"], p["event"], p["explicit"], p["client"], p["arms"]) == values
            and p["pair"] == i
            and p["task"] == f"b{p['seed']}-d{p['depth']}-{p['event']}",
            "Changed assignment",
        )


def validate_gate(root, report):
    require(
        len(report["rows"]) == CHECK and report["summary"]["status"] == "instrumentation",
        "Not a complete instrumentation block",
    )
    require(not any(r["timeout"] for r in report["rows"]), "Incomplete metering at timeout")
    require(read(root / "checkpoint.json") == gate_record(report), "Checkpoint changed")


def gate_record(report):
    return dict(
        receipts=digest(formatted(report["rows"])),
        plan=report["plan_sha256"],
        costs=report["summary"]["costs"],
        estimate_gap=report["summary"]["max_claude_estimate_gap"],
    )


def table(root, rows):
    with (root / "trials.csv").open("w", newline="") as f:
        writer = None
        for row in rows:
            fields = {
                k: row[k]
                for k in (
                    "number",
                    "pair",
                    "seed",
                    "depth",
                    "event",
                    "explicit",
                    "client",
                    "arm",
                    "position",
                    "ms",
                    "model",
                    "version",
                    "effort",
                    "tools",
                    "timeout",
                    "task_hash",
                    "base",
                    "session_sha256",
                )
                if k in row
            }
            fields.update(row["scores"])
            if "costs" in row:
                fields.update({k: row["usage"][k] for k in TOKENS})
                fields["unallocated_output"] = row["unallocated_output"]
                fields.update(row["costs"])
                fields["claude_estimate"] = row.get("estimated")
                fields["estimate_delta"] = row.get("estimate_delta")
            if writer is None:
                writer = csv.DictWriter(f, fieldnames=list(fields), lineterminator="\n")
                writer.writeheader()
            writer.writerow(fields)


def verified_rows(root, plan, limit=None):
    check_design(plan)
    clients = read(root / "clients.json")
    rows, graphs, checks = [], {}, []
    for number, job, pair, arm in trials(plan):
        if limit and number > limit:
            break
        row = collect(root, job, pair, arm, clients)
        if number % 2 == 0:
            prior = rows[-1]
            for key in ("checksum", "base", "model", "version", "task_hash"):
                require(row.get(key) == prior.get(key), "Mismatched pair " + key)
        rows.append(row)
        if clients:
            task = root / "tasks" / pair["task"]
            graphs[pair["task"]] = read(task / "graph.json")
            checks.append(
                dict(
                    root=str(task / "environment/workspace"),
                    submission=str(next((root / "jobs" / job).glob("*/agent/submission.json"))),
                    scores=row["scores"],
                )
            )
    if clients:
        subprocess.run(["node", HERE / "recheck.mjs"], input=formatted(checks), text=True, check=True)
        require(len({r["session_sha256"] for r in rows}) == len(rows), "Session reused")
    return rows, graphs, clients


def report(root, plan, limit=None):
    accounting = require_harness(plan)
    rows, graphs, clients = verified_rows(root, plan, limit)
    if clients:
        summary = summarize(rows)
    else:
        summary = dict(controls=len(rows), passed=len(rows), correct=sum(r["scores"]["reward"] for r in rows))
    result = dict(
        summary=summary,
        revision=plan["revision"],
        harness=plan["harness"],
        accounting_harness=accounting,
        rates=RATES,
        plan_sha256=digest(formatted(plan)),
        graphs=graphs,
        rows=rows,
    )
    if clients and limit == CHECK:
        checkpoint = root / "checkpoint.json"
        if checkpoint.exists():
            require(read(checkpoint) == gate_record(result), "Changed first block")
        else:
            with checkpoint.open("x") as out:
                out.write(formatted(gate_record(result)))
    if clients and not limit:
        gate = read(root / "checkpoint.json")
        require(
            gate["receipts"] == digest(formatted(rows[:CHECK])) and gate["plan"] == result["plan_sha256"],
            "The first block differs from the reviewed checkpoint",
        )
    (root / "receipts.json").write_text(formatted(result))
    table(root, rows)
    print(root / "receipts.json")
    return result
