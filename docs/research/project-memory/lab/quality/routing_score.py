"""Rescore one sealed routing study without provider access."""

from collections import Counter
from pathlib import Path
from statistics import mean, stdev
import json, sys
import routing as r
from methods.analysis import exact_sign_p

s = r.s
ROOT = Path(__file__).resolve().parent
FIELDS = "id provider episode stage request size offset_ms elapsed_ms http terminal frames served tool_calls usage microdollars choice error".split()


def read():
    data = (ROOT / "routing-observations.jsonl").read_text().splitlines()
    assert json.loads(data[0]) == FIELDS
    return [dict(zip(FIELDS, json.loads(line), strict=True)) for line in data[1:]]


def audit(rows):
    r.verify_lock()
    cases = r.corpus()
    assert [x["id"] for x in rows] == list(range(1, r.COUNT + 1))
    assert sum(x["microdollars"] for x in rows) <= r.CAP
    products = []
    for p in s.MODELS:
        per = iter([x for x in rows if x["provider"] == p])
        for vendor, e, order in r.schedule(cases):
            if vendor != p:
                continue
            c = cases[e]
            old = r.enabled(c["old"])
            active = r.enabled(c["now"])
            trial = dict(
                episode=e, family=c["family"], provider=p, changed=c["changed"], hit=c["hit"]
            )
            prior = None
            displays = {}
            for a in ["lead", *order]:
                call = next(per)
                assert call["stage"] == a and call["episode"] == e
                _, choices, body = r.request(p, c, a, prior)
                wire = r.compact(body)
                assert call["request"] == s.digest(wire) and call["size"] == len(wire.encode())
                assert call.get("served") in (None, s.MODELS[p])
                value = call.get("choice")
                if value is not None:
                    assert call["http"] == 200 and call["terminal"] and call["tool_calls"] == 1
                    assert value in choices and call["served"] == s.MODELS[p]
                x, y = r.t.RATES[p]
                amount = r.t.cost(
                    p, call.get("usage") or {}, x * (call["size"] + 600) + y * r.LIMIT
                )
                assert round(amount, 4) == call["microdollars"]
                if a == "lead":
                    prior = value
                    trial.update(
                        lead_valid=prior is not None,
                        lead_old=old == prior,
                        lead_current=active == prior,
                    )
                else:
                    displays[a] = [site for site, _ in r.evidence(c, a, prior)]
                    record = c["records"][active]
                    action = c["labels"].index(value) if value is not None else -1
                    trial[a] = s.oracle.grade(c["family"], record["target"], action, record["seed"])
                    trial[a + "_valid"] = value is not None
                    trial[a + "_contains"] = active in displays[a]
            trial.update(
                same_RG=displays["R"] == displays["G"],
                same_GK=displays["G"] == displays["K"],
                same_RK=displays["R"] == displays["K"],
            )
            products.append(trial)
        assert next(per, None) is None
    assert len(products) == 96
    return products


def contrast(rows, plus, minus):
    pairs = [int(x[plus]) - int(x[minus]) for x in rows]
    by_family = {k: [d for d, t in zip(pairs, rows) if t["family"] == k] for k in s.oracle.FAMILIES}
    assert len(set(map(len, by_family.values()))) == 1
    totals = {k: sum(ds) for k, ds in by_family.items()}
    m = mean(pairs)
    rad = 2.20098516 * stdev([mean(v) for v in by_family.values()]) / (12**0.5)
    loo = [(sum(pairs) - sum(g)) / (len(pairs) - len(g)) for g in by_family.values()]
    return dict(
        n=len(pairs),
        wins=pairs.count(1),
        ties=pairs.count(0),
        losses=pairs.count(-1),
        delta=m,
        descriptive_t95=[max(-1, m - rad), min(1, m + rad)] if rad else None,
        leave_one_family_out=[min(loo), max(loo)],
        family_totals=totals,
        raw_p=exact_sign_p(list(totals.values())),
        by_provider={
            p: mean([d for d, t in zip(pairs, rows) if t["provider"] == p]) for p in s.MODELS
        },
    )


def correct(results):
    highest = 0
    for n, key in enumerate(sorted(results, key=lambda k: results[k]["raw_p"])):
        one = results[key]
        highest = max(highest, min(1, (len(results) - n) * one["raw_p"]))
        one.update(holm=highest, bonferroni_five=min(1, 5 * one["raw_p"]))


def summarize(jobs, rows):
    main = dict(
        KR=contrast(jobs, "K", "R"),
        GR_unchanged=contrast([x for x in jobs if not x["changed"]], "G", "R"),
        GR_rebound=contrast([x for x in jobs if x["changed"]], "G", "R"),
    )
    correct(main)

    def tally(group):
        keys = ["lead_valid", "lead_old", "lead_current", "same_RG", "same_GK", "same_RK"]
        keys += [a + k for a in r.ARMS for k in ("", "_contains", "_valid")]
        return dict(n=len(group), **{k: sum(t[k] for t in group) for k in keys})

    detail = {}
    for p in ["pooled", *s.MODELS]:
        g = [x for x in jobs if p == "pooled" or x["provider"] == p]
        d = {"all": tally(g)}
        for label, ch in (("unchanged", False), ("rebound", True)):
            subset = [x for x in g if x["changed"] == ch]
            d[label] = tally(subset)
            for kind, b in (("hit", True), ("miss", False)):
                d[label + "_" + kind] = tally([x for x in subset if x["hit"] == b])
        d["gated_G_else_R"] = sum(t["R" if t["changed"] else "G"] for t in g)
        detail[p] = d
    cost = {}
    for p in s.MODELS:
        calls = [x for x in rows if x["provider"] == p]
        usage = Counter()
        for x in calls:
            usage.update(x.get("usage") or {})

        def price(g):
            return round(sum(x["microdollars"] for x in g) / 1e6, 8)

        cost[p] = dict(
            calls=len(calls),
            usage=usage,
            estimate=price(calls),
            nonterminal=sum(not x.get("terminal") for x in calls),
            missing_usage=sum(not x.get("usage") for x in calls),
            by_stage={a: price([x for x in calls if x["stage"] == a]) for a in ["lead", *r.ARMS]},
        )
    return dict(primary=main, diagnostics=detail, cost=cost)


def selftest():
    q = [
        dict(family=f, provider=p, hit=x, changed=y, H=False, R=False, G=not y, K=True)
        for f in s.oracle.FAMILIES
        for p in s.MODELS
        for x in (True, False)
        for y in (True, False)
    ]
    fields = "lead_valid lead_old lead_current same_RG same_GK same_RK".split()
    fields += [a + k for a in r.ARMS for k in ("_contains", "_valid")]
    for trial in q:
        trial.update({f: True for f in fields})
    res = summarize(q, [])
    assert res["diagnostics"]["pooled"]["gated_G_else_R"] == 48
    assert res["primary"]["KR"]["wins"] == 96
    assert res["primary"]["KR"]["raw_p"] == 2 / 4096
    assert res["primary"]["GR_unchanged"]["holm"] == 6 / 4096
    assert res["primary"]["GR_rebound"]["holm"] == 1
    assert res["primary"]["GR_rebound"]["delta"] == 0
    assert contrast(q, "R", "K")["losses"] == 96
    print("Matched synthetic signs, Holm, crossovers and denominators")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable assertions")
    if sys.argv[1:] == ["--self-test"]:
        selftest()
    else:
        rows = read()
        jobs = audit(rows)
        result = summarize(jobs, rows)
        if sys.argv[1:] == ["--json"]:
            print(json.dumps(result, sort_keys=True, indent=2))
        elif sys.argv[1:] == ["--cells"]:
            print(s.js(jobs))
        else:
            assert result == json.loads((ROOT / "routing-results.json").read_text())
            for k, x in result["primary"].items():
                print(k, "pp", round(x["delta"] * 100, 2), "conditional Holm p", x["holm"])
