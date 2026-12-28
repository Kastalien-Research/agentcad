"""Pre-specified analysis for 12 x 8 episodes, 2 models and 5 arms. Standard library."""
import argparse
import itertools
import json
import math
import statistics
from collections import Counter
from pathlib import Path

ARMS = "ABCDF"
CONTRASTS = ("BA", "DC")
METRICS = ("passed", "action_ok")
FLAGS = ("valid", "passed", "action_ok", "looked_up")
mean = statistics.mean


def check(ok, message):
    if not ok:
        raise ValueError(message)


def index(rows, design=False):
    check(isinstance(rows, list), "Expected a JSON array")
    cells, families, stale = {}, {}, {}
    for i, row in enumerate(rows):
        check(isinstance(row, dict), f"Cell {i} is not an object")
        for name in ("episode", "family", "model", "arm"):
            check(isinstance(row.get(name), str) and row[name].strip(), f"Cell {i}: {name}")
        for name in (("stale",) if design else ("stale", *FLAGS)):
            check(type(row.get(name)) is bool, f"Cell {i}: {name} must be boolean")
        e, m, a = row["episode"], row["model"], row["arm"]
        check(len(a) == 1 and a in ARMS, f"Cell {i}: unknown arm")
        check((e, m, a) not in cells, f"Duplicate assignment {(e, m, a)}")
        check(families.setdefault(e, row["family"]) == row["family"], f"{e}: family varies")
        check(stale.setdefault(e, row["stale"]) == row["stale"], f"{e}: stale varies")
        if not design:
            check(not row["passed"] or (row["valid"] and row["action_ok"]),
                  f"Cell {i}: passed requires valid and action_ok")
        cells[e, m, a] = row
    check(sorted(Counter(families.values()).values()) == [8] * 12,
          "Expected 12 families with eight unique episodes each")
    models = sorted({m for _, m, _ in cells})
    check(len(models) == 2, "Expected exactly two named models")
    check(set(cells) == set(itertools.product(families, models, ARMS)),
          "Incomplete assignments. Recover scheduled failures as explicit cells before analysis")
    return cells, families, stale, models


def exact_sign_p(totals):
    """Two-sided test over all whole-family swaps. Zeros and equality count."""
    observed = abs(sum(totals))
    if not observed:
        return 1.0
    extreme = sum(abs(sum(s * x for s, x in zip(signs, totals))) >= observed
                  for signs in itertools.product((-1, 1), repeat=len(totals)))
    return extreme / (2 ** len(totals))


def holm2(ps):
    i, j = sorted(ps, key=ps.get)
    first = min(1.0, 2 * ps[i])
    return {i: first, j: max(first, ps[j])}


def summary(values):
    n = len(values)
    return {"n": n, "rate": mean(values) if n else None, "total": sum(values)}


def paired(cells, families, stale, models, arms, metric):
    plus, minus = arms
    episodes = sorted(families)
    groups = {f: [e for e in episodes if families[e] == f] for f in sorted(set(families.values()))}
    def y(e, m, a):
        return int(cells[e, m, a][metric])
    def d(e, m):
        return y(e, m, plus) - y(e, m, minus)
    def delta(es, ms):
        return mean([d(e, m) for e in es for m in ms]) if es else None
    def sub(es):
        return {"episodes": len(es), "delta": delta(es, models),
                "by_model": {m: delta(es, [m]) for m in models}}
    totals = {f: sum(d(e, m) for e in es for m in models) for f, es in groups.items()}
    fd = [t / 16 for t in totals.values()]
    effect = mean(fd)
    se = statistics.stdev(fd) / math.sqrt(12)
    def bounds(radius):
        return [max(-1, effect - radius), min(1, effect + radius)]
    # t(11) two-sided 95% and 97.5% quantiles. Descriptive only, null on zero variance.
    def interval(q):
        return bounds(q * se) if se else None
    def invalid_rate(arm):
        return mean([int(not cells[e, m, arm]["valid"]) for e in episodes for m in models])
    prior = {k: sub([e for e in episodes if stale[e] == b]) for k, b in
             (("stale", True), ("correct", False))}
    loo = [delta([e for e in episodes if families[e] != f], models) for f in groups]
    return {
        "delta": effect,
        "positive_arm": plus, "negative_arm": minus,
        "by_model": {m: delta(episodes, [m]) for m in models},
        "by_prior": prior,
        "by_family": {f: sub(es) for f, es in groups.items()},
        "leave_one_family_out_range": [min(loo), max(loo)],
        "episode_net_counts_in_half_units": dict(sorted(Counter(
            str(sum(d(e, m) for m in models)) for e in episodes).items())),
        "model_opposed_episodes": sum(d(e, models[0]) * d(e, models[1]) < 0 for e in episodes),
        "family_t95_descriptive": interval(2.20098516),
        "family_t97_5_descriptive": interval(2.59309268),
        # P(|mean - E mean| >= t) <= 2 exp(-n*t^2/2), episode differences in [-1,1].
        "independent_episode_hoeffding97_5": bounds(math.sqrt(2 * math.log(80) / 96)),
        "if_invalid_scores_unknown": [effect - invalid_rate(minus), effect + invalid_rate(plus)]
            if metric == "passed" else None,
        "whole_family_flip_p": exact_sign_p(list(totals.values())) if metric == "passed" else None,
    }


def analyze(rows, randomized=False, manifest=None):
    cells, families, stale, models = index(rows)
    if manifest is not None:
        mc, mf, ms, _ = index(manifest, design=True)
        check((set(mc), mf, ms) == (set(cells), families, stale), "Locked design mismatch")
    n_stale = {f: sum(stale[e] for e in families if families[e] == f)
               for f in sorted(set(families.values()))}
    estimates = {metric: {contrast: paired(cells, families, stale, models, contrast, metric)
                          for contrast in CONTRASTS} for metric in METRICS}
    primary = estimates["passed"]
    adjusted = holm2({c: primary[c]["whole_family_flip_p"] for c in CONTRASTS})
    for contrast, result in primary.items():
        result["holm_adjusted_p"] = adjusted[contrast]
        result["reject_sharp_null_if_assumptions_hold"] = (
            adjusted[contrast] <= .05 if randomized else None)
    warnings = []
    if not randomized:
        warnings.append("Swaps are conditional diagnostics. No verified randomization claim.")
    if manifest is None:
        warnings.append("Identity matching to a locked manifest was not checked.")
    if len(set(n_stale.values())) != 1 or min(n_stale.values()) == 0 or max(n_stale.values()) == 8:
        warnings.append("Prior composition differs or is absent. Subgroups may reflect family mix.")
    invalid = sum(not r["valid"] for r in rows)
    if invalid:
        warnings.append(f"{invalid} invalid assignments retained. Audit failures by arm and model.")
    def arm_rates(ms):
        return {a: {k: summary([int(cells[e, m, a][k]) for e in families for m in ms])
                    for k in FLAGS} for a in ARMS}
    return {
        "units": {"episodes": 96, "families": 12, "models": models, "cells": len(cells)},
        "stale_episodes_by_family": n_stale,
        "assumed_whole_family_label_randomization": randomized,
        "warnings": warnings,
        "notes": [
            "Rates and differences are fractions. Equal episode and model weights.",
            "Only passed BA and DC are primary. Whole-family flips test sharp nulls.",
            "Family t intervals are descriptive. Hoeffding requires independent episodes.",
            "No equivalence or generalization to other models or task families follows."],
        "arms": arm_rates(models),
        "model_arms": {m: arm_rates([m]) for m in models},
        "contrasts": estimates,
    }


def self_test():
    def sample(e, m, arm):
        score = (arm == "B" or (m == "m0" and arm == "D") or
                 (m == "m1" and arm == "C"))
        return {"episode": str(e), "family": str(e // 8), "model": m, "arm": arm,
                "stale": bool(e % 2), "valid": arm != "A", "passed": score,
                "action_ok": score or arm == "F", "looked_up": arm == "B"}
    rows = [sample(e, m, a) for e, m, a in itertools.product(range(96), ["m0", "m1"], ARMS)]
    results = analyze(rows, True, rows)
    tests = results["contrasts"]["passed"]
    assert tests["BA"]["delta"] == 1 and tests["BA"]["whole_family_flip_p"] == 2 / 4096
    assert tests["BA"]["holm_adjusted_p"] == 4 / 4096
    assert tests["BA"]["if_invalid_scores_unknown"] == [0, 1]
    assert tests["BA"]["family_t95_descriptive"] is None
    assert tests["DC"]["delta"] == 0 and tests["DC"]["whole_family_flip_p"] == 1
    assert tests["DC"]["model_opposed_episodes"] == 96
    assert results["arms"]["F"]["action_ok"]["rate"] == 1
    assert results["arms"]["F"]["passed"]["rate"] == 0
    assert holm2({"BA": .021, "DC": .034}) == {"BA": .042, "DC": .042}
    assert exact_sign_p([1] * 4 + [0] * 8) == .125
    assert exact_sign_p([1, 1, 1, -1]) == .625
    partial = [{**x, "passed": x["passed"] and x["family"] == "0"} for x in rows]
    p = analyze(list(reversed(partial)))["contrasts"]["passed"]["BA"]
    assert p["delta"] == 1 / 12 and p["whole_family_flip_p"] == 1
    assert p["family_t95_descriptive"][0] < 0 and p["leave_one_family_out_range"] == [0, 1/11]
    assert p["reject_sharp_null_if_assumptions_hold"] is None
    for bad in (rows[:-1], rows + [rows[0]],
                [{**rows[0], "valid": "false"}, *rows[1:]],
                [{**rows[0], "passed": True}, *rows[1:]],
                [{**rows[0], "stale": True}, *rows[1:]],
                [{**r, "episode": "unknown" if r["episode"] == "0" else r["episode"]} for r in rows]):
        try:
            analyze(bad, manifest=rows)
        except ValueError:
            continue
        raise AssertionError("Malformed design accepted")
    print("OK: ITT, model pairing, exact swaps, Holm, sensitivity, manifest and malformed rows")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path, nargs="?")
    parser.add_argument("--manifest", type=Path, help="Locked JSON array of assignment identities")
    parser.add_argument("--family-randomized", action="store_true",
                        help="Assert family exchangeable randomized slot assignment and no interference")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    elif not args.data:
        parser.error("Specify data.json or --self-test")
    else:
        try:
            output = analyze(json.loads(args.data.read_text()), args.family_randomized,
                             json.loads(args.manifest.read_text()) if args.manifest else None)
        except (OSError, ValueError) as error:
            parser.error(str(error))
        print(json.dumps(output, indent=2, sort_keys=True, allow_nan=False))
