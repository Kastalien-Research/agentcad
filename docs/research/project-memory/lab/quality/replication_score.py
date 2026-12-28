"""Rebuild every assignment before comparing outcomes. Offline only."""

from collections import Counter
import json
from pathlib import Path
import sys
import replication as b
from blind.audit import audit
from routing_score import contrast

s, r, t = b.s, b.r, b.t
ROOT = b.ROOT


def load():
    lines = (ROOT / "replication-observations.jsonl").read_text().splitlines()
    assert json.loads(lines[0]) == b.FIELDS
    return [dict(zip(b.FIELDS, json.loads(z), strict=True)) for z in lines[1:]]


def reconcile(directory):
    # Private pre-publication check. Publish only the whitelisted fields.
    def read(name):
        return [json.loads(z) for z in (Path(directory) / name).read_text().splitlines()]

    starts = read("started.jsonl")
    ends = sorted(read("completed.jsonl"), key=lambda r: r["id"])
    assert len(starts) == len(ends) == b.COUNT
    assert all(x.items() <= y.items() and set(y) <= set(b.FIELDS) for x, y in zip(starts, ends))
    return [{k: y.get(k) for k in b.FIELDS} for y in ends]


def check(rows):
    cases, slots = b.design()
    b.verify(cases, slots)
    assert [x["id"] for x in rows] == list(range(1, b.COUNT + 1))
    assert sum(x["microdollars"] for x in rows) <= b.CAP
    verified = []
    for p, m in s.MODELS.items():
        calls = iter([x for x in rows if x["provider"] == p])
        for block, vendor, e, order in slots:
            if vendor != p:
                continue
            c = cases[e]
            lead = None
            records = {}
            for a in ["lead", *order]:
                x = next(calls)
                assert (x["block"], x["episode"], x["stage"]) == (block, e, a)
                _, choices, payload = r.request(p, c, a, lead)
                wire = r.compact(payload)
                assert x["request"] == s.digest(wire) and x["size"] == len(wire.encode())
                assert x["served"] in (None, m)
                if x["terminal"]:
                    assert x["served"] == m
                if x["choice"] is not None:
                    assert x["choice"] in choices
                    assert x["terminal"] and x["http"] == 200 and x["tool_calls"] == 1
                cost = t.cost(p, x["usage"] or {}, b.reserve(p, x["size"]))
                assert x["microdollars"] == round(cost, 4)
                if a == "lead":
                    lead = x["choice"]
                else:
                    records[a] = x["choice"]
            verified.append((block, p, e, c, lead, records))
        assert next(calls, None) is None
    assert len(verified) == 480
    return verified


def grade(checked):
    rows = []
    for block, p, e, c, lead, answers in checked:
        active = r.enabled(c["now"])
        target = c["records"][active]
        d = dict(
            episode=e,
            block=block,
            provider=p,
            model=s.MODELS[p],
            family=c["family"],
            changed=c["changed"],
            hit=c["hit"],
            lead_valid=lead is not None,
            lead_old=lead == r.enabled(c["old"]),
            lead_current=lead == active,
        )
        displays = {}
        for a in r.ARMS:
            choice = answers[a]
            displays[a] = r.evidence(c, a, lead)
            d[a + "_contains"] = active in [k for k, _ in displays[a]]
            d[a + "_valid"] = choice is not None
            selected = c["labels"].index(choice) if choice is not None else -1
            d[a] = s.oracle.grade(c["family"], target["target"], selected, target["seed"])
            assert d[a] == (choice == c["labels"][target["target"]])
        for x, y in ["RG", "RK", "GK"]:
            key = "same_" + x + y
            d[key] = displays[x] == displays[y]
            d[key + "_different_answer"] = d[key] and answers[x] != answers[y]
        rows.append(d)
    return rows


def counts(rows):
    keys = "lead_valid lead_old lead_current same_RG same_RK same_GK same_RG_different_answer same_GK_different_answer same_RK_different_answer".split()
    keys += [a + k for a in r.ARMS for k in ("", "_valid", "_contains")]
    return dict(
        n=len(rows),
        **{k: sum(x[k] for x in rows) for k in keys},
        gated=sum(x["R" if x["changed"] else "G"] for x in rows),
    )


def summary(data, rows):
    stable = [x for x in data if not x["changed"]]
    main = contrast(stable, "G", "R")
    independent = audit(data)
    for k in ("delta", "wins", "ties", "losses", "n"):
        assert main[k] == independent[k]
    assert main["raw_p"] == independent["p"] and main["family_totals"] == independent["family_net"]
    overall = {}
    for p in ("pooled", *s.MODELS):
        g = [x for x in data if p == "pooled" or x["provider"] == p]
        d = dict(all=counts(g))
        for name, ch in [("stable", False), ("rebound", True)]:
            subset = [x for x in g if x["changed"] == ch]
            d[name] = counts(subset)
            for key, hit in [("hit", True), ("miss", False)]:
                d[name + "_" + key] = counts([x for x in subset if x["hit"] == hit])
            d[name + "_by_block"] = [
                counts([x for x in subset if x["block"] == j]) for j in range(5)
            ]
        overall[p] = d
    cost = {}
    for p in s.MODELS:
        calls = [x for x in rows if x["provider"] == p]

        def stats(calls):
            usage = Counter()
            for x in calls:
                usage.update(x["usage"] or {})
            return dict(
                calls=len(calls),
                nonterminal=sum(not x["terminal"] for x in calls),
                missing_usage=sum(not x["usage"] for x in calls),
                usage=usage,
                estimate=round(sum(x["microdollars"] for x in calls) / 1e6, 8),
            )

        cost[p] = dict(
            all=stats(calls),
            by_stage={a: stats([x for x in calls if x["stage"] == a]) for a in ["lead", *r.ARMS]},
        )
    return dict(primary=main, blind_check=independent, diagnostics=overall, cost=cost)


def replay(rows):
    checked = check(rows)
    scored = grade(checked)
    return scored, summary(scored, rows)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable assertions")
    data, res = replay(load())
    if sys.argv[1:] == ["--cells"]:
        print(s.js(data))
    elif sys.argv[1:] == ["--json"]:
        print(json.dumps(res, sort_keys=True, indent=2))
    else:
        assert res == json.loads((ROOT / "replication-results.json").read_text())
        main = res["primary"]
        print(
            "Stable G minus R, percentage points",
            round(100 * main["delta"], 2),
            "conditional two-sided p",
            main["raw_p"],
        )
