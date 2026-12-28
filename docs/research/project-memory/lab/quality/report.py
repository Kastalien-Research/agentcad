"""Offline replay of the locked experiment. No provider access or credentials."""

from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path
import json
import sys
import study as s
import trial as t
from methods.analysis import analyze

HERE = Path(__file__).resolve().parent
LOCK = "db332508ed4f512883d545fd30c26a810f495b58c5f09d65e542a3083b680e04"
FIELDS = "id provider episode stage prompt bytes limit offset_ms elapsed_ms served http terminal tool_calls frames usage charge_upper_or_estimate response".split()


def locked():
    file = HERE / "lock.json"
    assert sha256(file.read_bytes()).hexdigest() == LOCK
    cases = s.corpus()
    slots = s.plan(cases)
    for key, expected in json.loads(file.read_text()).items():
        if key in ("cases", "schedule"):
            actual = s.digest(s.js(cases if key == "cases" else slots))
        else:
            path = HERE / key
            if key == "local_only/provider.py" and (HERE.parent / "provider.py").exists():
                path = HERE.parent / "provider.py"
            actual = sha256(path.read_bytes()).hexdigest()
        assert actual == expected, key
    # Match by sample contents alone using the prewritten library of operations.
    for c in cases.values():
        current = c["records"][c["current"]]
        x, y = current["sample"]
        matches = [i for i in range(4) if s.js(s.oracle.apply(c["family"], i, x)) == s.js(y)]
        assert len(matches) == 1
        use = "USE " + c["labels"][matches[0]] + " " + current["ref"]
        assert s.scorer(c, use)["passed"]
    return cases, slots


def load():
    lines = (HERE / "observations.jsonl").read_text().splitlines()
    assert json.loads(lines[0]) == FIELDS
    return [dict(zip(FIELDS, json.loads(line), strict=True)) for line in lines[1:]]


def audit(rows, cases, slots):
    assert [r["id"] for r in rows] == list(range(1, len(rows) + 1))
    assert len(rows) <= t.MAX_REQUESTS and sum(r["charge_upper_or_estimate"] for r in rows) <= t.CAP
    buckets = defaultdict(list)
    expected = defaultdict(list)
    for slot in slots:
        expected[slot["provider"], slot["episode"]].append(slot)
    for r in rows:
        buckets[r["provider"], r["episode"]].append(r)
    assert set(buckets) == set(expected)
    # Recreate every submitted prompt, the SQL result and the next call.
    # No outcome or ID from another arm is used as a grading signal.
    jobs = []
    for (p, e), arms in expected.items():
        c = cases[e]
        by_episode = iter(buckets[p, e])

        def check(stage, text):
            r = next(by_episode)
            assert r["stage"] == stage and r["prompt"] == s.digest(text), (p, e, stage)
            limit = 112 if stage == "handoff" else 32
            n = len(t.compact(t.body(p, text, limit)).encode())
            assert r["bytes"] == n <= t.MAXLEN and r["limit"] == limit
            assert r["served"] == s.MODELS[p]
            assert r["http"] == 200 and r["tool_calls"] == 0 and r["frames"] > 0
            a, b = t.RATES[p]
            assert r["charge_upper_or_estimate"] == round(
                t.cost(p, r["usage"], (n + 260) * a + limit * b), 4
            )
            response = r["response"]
            if not r["terminal"]:
                assert response == ""
            else:
                # trial.reduce_text slices after stripping. A 180-byte prefix can end in a space.
                if stage == "handoff" and len(response) == 180:
                    assert t.clean(stage, response + "X") == response
                else:
                    assert t.clean(stage, response) == response
            return response

        summary = check("handoff", s.handoff(c))
        prior = check("prior", s.predict(c)) or "?"
        for slot in arms:
            a = slot["arm"]
            prompt = s.render(c, a, summary, prior)
            final = check(a, prompt)
            ref = s.requested(final) if a in s.LOOKUP else None
            if ref:
                final = check(a + "2", s.follow(c, prompt, ref))
            jobs.append((slot, c, summary, prior, ref, final))
        assert next(by_episode, None) is None
    assert len(jobs) == 960
    return jobs


def grade(jobs):
    cells = []
    for slot, c, summary, prior, ref, final in jobs:
        current = c["records"][c["current"]]
        old = c["records"][c["prior"]]
        ec, oc = s.display(c, "C", prior)
        ed, od = s.display(c, "D", prior)
        cells.append(
            dict(
                **slot,
                **s.scorer(c, final),
                looked_up=bool(ref),
                read_target=ref == current["ref"],
                literal=s.sufficient(c, summary),
                summary_present=bool(summary),
                prior_valid=prior in s.LABELS,
                matches_old=prior == c["labels"][old["target"]],
                matches_current=prior == c["labels"][current["target"]],
                absent=c["missing"],
                cards_changed=ec != ed,
                menu_changed=oc != od,
                target_removed=c["current"] in ec and c["current"] not in ed,
                target_added=c["current"] not in ec and c["current"] in ed,
            )
        )
    return cells


def metrics(rows, cells, slots):
    # Randomization inference is conditional on no cross-request interference.
    result = analyze(cells, randomized=True, manifest=slots)
    result["calls"] = {}
    for provider in s.MODELS:
        req = [r for r in rows if r["provider"] == provider]
        cost = lambda rs: round(sum(x["charge_upper_or_estimate"] for x in rs) / 1e6, 8)
        total = Counter()
        for r in req:
            total.update(r["usage"])
        missing = [
            r for r in req if "input_tokens" not in r["usage"] or "output_tokens" not in r["usage"]
        ]

        def phase(stage):
            stages = [r for r in req if r["stage"].rstrip("2") == stage]
            return dict(
                calls=len(stages),
                nonterminal=sum(not r["terminal"] for r in stages),
                input=sum(r["usage"].get("input_tokens", 0) for r in stages),
                output=sum(r["usage"].get("output_tokens", 0) for r in stages),
                nominal_including_reservations=cost(stages),
            )

        result["calls"][provider] = dict(
            n=len(req),
            usage=total,
            missing_usage=len(missing),
            reservation_usd=cost(missing),
            nominal_including_reservations=cost(req),
            reported_usd=cost([r for r in req if r not in missing]),
            phases={k: phase(k) for k in ["handoff", "prior", *s.ARMS]},
        )
    result["diagnostics"] = {}

    def counts(g):
        keys = "passed action_ok citation_ok wrong_behavior held rejected looked_up read_target".split()
        return dict(n=len(g), **{k: sum(r[k] for r in g) for k in keys})

    def breakdown(group):
        return {a: counts([r for r in group if r["arm"] == a]) for a in s.ARMS}

    for p in ("pooled", *s.MODELS):
        group = [r for r in cells if p == "pooled" or r["provider"] == p]
        keys = "literal summary_present prior_valid matches_old matches_current cards_changed menu_changed target_added target_removed".split()
        base = [r for r in group if r["arm"] == "A"]
        diag = dict(
            all=breakdown(group),
            shared={k: sum(r[k] for r in base) for k in keys},
            movement=dict(
                Counter(
                    ("cards" if r["cards_changed"] else "same")
                    + "-"
                    + ("menu" if r["menu_changed"] else "same")
                    for r in base
                )
            ),
        )
        for k in [
            "stale",
            "absent",
            "literal",
            "summary_present",
            "matches_old",
            "matches_current",
            "cards_changed",
            "menu_changed",
            "target_added",
            "target_removed",
        ]:
            for b in (True, False):
                diag[k + "_" + str(b)] = breakdown([r for r in group if r[k] == b])
        indexed = {(r["provider"], r["episode"], r["arm"]): r["passed"] for r in group}
        for plus, minus in ("BA", "DC"):
            diag[plus + minus + "_pairs"] = dict(
                Counter(
                    str(
                        int(indexed[r["provider"], r["episode"], plus])
                        - int(indexed[r["provider"], r["episode"], minus])
                    )
                    for r in base
                )
            )
        result["diagnostics"][p] = diag
    return result


def replay(rows):
    cases, slots = locked()
    jobs = audit(rows, cases, slots)
    cells = grade(jobs)
    return cells, metrics(rows, cells, slots)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions on")
    cells, result = replay(load())
    if sys.argv[1:] == ["--cells"]:
        print(s.js(cells))
    elif sys.argv[1:] == ["--json"]:
        print(json.dumps(result, indent=2, sort_keys=True))
    elif sys.argv[1:] == []:
        assert result == json.loads((HERE / "results.json").read_text())
        print(
            "Verified lock, deterministic matcher, all calls, SQL continuations and 960 assignments"
        )
        for key, r in result["contrasts"]["passed"].items():
            print(key, "pp", round(100 * r["delta"], 2), "conditional Holm p", r["holm_adjusted_p"])
    else:
        raise SystemExit("Use --cells or --json to print the replay, or no arguments to check it")
