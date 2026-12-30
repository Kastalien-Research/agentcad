"""Reference USD, never billed spend. The calculator requires no SDK or network."""

import csv
import json
from math import isclose
from pathlib import Path
from statistics import mean

# Frozen 2026-12-30. Per million tokens in order of normal, read, short
# write, extended write, output. See docs/reference/recovery.md for sources.
RATES = {
    "codex": (8, 0.40, 10, 20, 40),
    "codex_long": (16, 0.80, 20, 40, 60),
    "claude": (4, 0.20, 5, 8, 20),
}
MODELS = {"codex": "gpt-6.3-astra", "claude": "claude-opus-5-5"}
VIEWS = ("observed", "cold_start", "all_writes")
TOKENS = ("input", "cached", "output")


def difference(now, before):
    values = {key: now[key] - before.get(key, 0) for key in TOKENS}
    if min(values.values()) < 0 or values["cached"] > values["input"]:
        raise ValueError("Invalid thread usage delta")
    return values


def price(client, request, view="observed", first=True, *, aggregate=False):
    if view not in VIEWS or client not in MODELS:
        raise ValueError("Unknown view or client")
    if any(type(n) is not int or n < 0 for n in request.values()):
        raise ValueError("Invalid token count")
    total, cached, output = (request[k] for k in TOKENS)
    created, extended = request.get("created", 0), request.get("extended", 0)
    short = request.get("short", created - extended)
    if min(total - cached - created, short) < 0 or short + extended != created:
        raise ValueError("Contradictory cache counts")
    # Pilot data aggregated multiple requests, so threshold detection is unavailable.
    long = client == "codex" and not aggregate and total > 272_000
    base, read, write, long_write, out = RATES["codex_long" if long else client]
    if view == "cold_start" and first:
        read = write
    if view == "all_writes":
        base = read = write
    return (
        (total - cached - created) * base
        + cached * read
        + short * write
        + extended * long_write
        + output * out
    ) / 1_000_000


def unallocated_output(requests, total):
    return total["output"] - sum(r["output"] for r in requests)


def invoice_views(client, requests, total, estimated=None):
    if not requests or not total:
        raise ValueError("No complete usage evidence")
    price(client, total, aggregate=True)  # Validate the native process counts independently.
    keys = ("input", "cached", "created", "short", "extended") if client == "claude" else TOKENS
    if any(sum(r.get(k, 0) for r in requests) != total.get(k, 0) for k in keys):
        raise ValueError("Request totals do not match the client")
    # Claude's streamed assistant events may contain only partial output counts.
    # Output costs the same in every request and scenario. Keep the difference
    # at session level and independently reconcile against the CLI estimate.
    residual = unallocated_output(requests, total)
    if residual < 0 or (residual and client != "claude"):
        raise ValueError("Inconsistent output count")
    adjustment = residual * RATES["claude"][-1] / 1_000_000
    costs = {
        view: round(adjustment + sum(price(client, r, view, i == 0) for i, r in enumerate(requests)), 9)
        for view in VIEWS
    }
    if residual and (estimated is None or not isclose(costs["observed"], estimated, abs_tol=1e-9)):
        raise ValueError("Partial output counters require a matching Claude estimate")
    return costs


def summarize_pilot(rows):
    def average(client, arm, family, turn):
        return mean(
            r["observed"]
            for r in rows
            if (r["client"], r["arm"], r["family"], r["turn"]) == (client, arm, family, turn)
        )

    initial = [r for r in rows if r["arm"] == "stock" and r["turn"] == 1]
    return dict(
        invocations=len(rows),
        cached_share=sum(r["cached"] for r in rows) / sum(r["input"] for r in rows),
        pilot={k: round(sum(r[k] for r in rows), 8) for k in ("observed", "all_writes")},
        proxy_64={k: round(64 * mean(r[k] for r in initial), 8) for k in ("observed", "all_writes")},
        by_turn={
            f"{client}.{arm}.{family}.{turn}": round(average(client, arm, family, turn), 8)
            for client in MODELS
            for arm in ("stock", "unicomplex")
            for family in ("correction", "quiet")
            for turn in (1, 2)
        },
    )


def calibrate(pilot, dest):
    from cases import ROOT, formatted
    from report import collect, digest, read

    manifest = read(pilot / "plan.json")
    report = read(pilot / "report.json")
    with (ROOT / "results/trials.csv").open() as f:
        published = list(csv.DictReader(f))
    rows, events = [], []
    for pair in manifest["pairs"]:
        item = collect(pilot, pair, True)
        if item["errors"] or item not in report["pairs"]:
            raise ValueError("Pilot pair cannot be reconstructed")
        client = pair["client"]
        for arm, result in item["results"].items():
            (public,) = [r for r in published if r["trial"] == result["trial"]]
            path = pilot / "jobs" / pair["job"] / result["trial"]
            receipt = read(path / "agent/native.json")
            checks = dict(
                arm=arm,
                client=client,
                family=pair["family"],
                task=pair["task"],
                model=MODELS[client],
                version=receipt["version"],
                task_sha256=pair["task_hash"],
                base=receipt["base"],
                session_sha256=digest(receipt["session"]),
                client_ms=str(result["client_ms"]),
                reward=str(result["scores"]["reward"]),
            )
            if any(public[k] != v for k, v in checks.items()):
                raise ValueError("Pilot trial differs from the published data")
            if pair["family"] == "quiet" and arm == "unicomplex":
                events.extend(public["events"].split())
            previous, turns = {}, []
            for i, turn in enumerate(receipt["turns"], start=1):
                usage = difference(turn["usage"], previous if client == "codex" else {})
                previous = turn["usage"]
                turns.append(usage)
                costs = {k: price(client, usage, k, aggregate=True) for k in ("observed", "all_writes")}
                rows.append(
                    dict(
                        task=pair["task"],
                        family=pair["family"],
                        client=client,
                        arm=arm,
                        turn=i,
                        ms=turn["ms"],
                        tools=turn["tools"],
                        **usage,
                        **costs,
                    )
                )
            for name, field in zip(TOKENS, ("input_tokens", "cached_input", "output_tokens")):
                if sum(t[name] for t in turns) != int(public[field]):
                    raise ValueError("Pilot count mismatch")
    if len(published) != 20 or len(rows) != 32:
        raise ValueError("Unexpected calibration dataset")
    summary = summarize_pilot(rows)
    summary.update(quiet_events=len(events), quiet_inbox=events.count("inbox"))
    dest.mkdir(parents=True, mode=0o700, exist_ok=False)
    (dest / "calibration.json").write_text(formatted(dict(summary=summary, turns=rows)))
    print(formatted(summary))


if __name__ == "__main__":
    # Reprice the published, sanitized receipts with only Python's standard library.
    import sys

    receipts = json.loads(Path(sys.argv[1]).read_text())["rows"]
    for row in receipts:
        costs = invoice_views(row["client"], row["requests"], row["usage"], row.get("estimated"))
        print(row["number"], row["client"], row["arm"], costs)
