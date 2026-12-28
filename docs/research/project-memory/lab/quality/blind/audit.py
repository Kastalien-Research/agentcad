"""Blind paired routing audit. Only the unchanged-route G minus R test is inferential."""
from collections import Counter, defaultdict
import json
import sys

ARMS = "HRGK"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def describe(rows):
    net = Counter(int(r["G"]) - int(r["R"]) for r in rows)
    return dict(n=len(rows), wins=net[1], ties=net[0], losses=net[-1],
                delta=(net[1] - net[-1]) / len(rows),
                successes={a: sum(r[a] for r in rows) for a in ARMS})


def audit(rows):
    require(isinstance(rows, list) and len(rows) == 480, "Expected 480 scored rows")
    metadata, paired, strata = {}, defaultdict(set), Counter()
    models = set()
    for i, r in enumerate(rows):
        require(isinstance(r, dict), f"Row {i} must be an object")
        for k in ("episode", "family", "model"):
            require(isinstance(r.get(k), str) and r[k].strip(), f"Row {i} needs {k}")
        for k in ("hit", "changed", *ARMS):
            require(type(r.get(k)) is bool, f"Row {i} needs Boolean {k}")
        e, m = r["episode"], r["model"]
        key = (r["family"], r["changed"], r["hit"])
        require(metadata.setdefault(e, key) == key, "Inconsistent episode metadata")
        require(m not in paired[e], "Repeated episode/model")
        paired[e].add(m)
        models.add(m)
    require(len(models) == 2 and len(paired) == 240 and all(p == models for p in paired.values()),
            "Each of 240 episodes must contain the same two model snapshots")
    strata.update(metadata.values())
    require(len(strata) == 48 and set(strata.values()) == {5}
            and len({f for f, _, _ in strata}) == 12,
            "Expected five episodes in each family by changed by hit stratum")

    stable = [r for r in rows if not r["changed"]]
    totals = Counter()
    for r in stable:
        totals[r["family"]] += int(r["G"]) - int(r["R"])
    # Convolve integer family sums. Zero sums contribute two assignments.
    distribution = Counter({0: 1})
    for value in totals.values():
        updated = Counter()
        for x, count in distribution.items():
            updated[x + value] += count
            updated[x - value] += count
        distribution = updated
    threshold = abs(sum(totals.values()))
    tail = sum(count for x, count in distribution.items() if abs(x) >= threshold)
    require(sum(distribution.values()) == 4096, "Invalid randomization support")
    return dict(**describe(stable), p=tail / 4096, extreme=tail, assignments=4096,
                family_net=dict(totals),
                by_model={m: describe([r for r in stable if r["model"] == m]) for m in sorted(models)},
                by_generic={k: describe([r for r in stable if r["hit"] == b])
                            for k, b in (("hit", True), ("miss", False))},
                rebound=describe([r for r in rows if r["changed"]]))


def self_test():
    rows = [dict(episode=f"{f}-{i}", family=str(f), model=m, changed=i >= 10,
                 hit=bool(i % 2), H=False, R=i >= 10, G=i < 10, K=True)
            for m in ("first", "second") for f in range(12) for i in range(20)]
    result = audit(rows)
    require((result["delta"], result["p"], result["wins"]) == (1, 2 / 4096, 240), "Unanimous")
    require(result["rebound"]["delta"] == -1, "Stratum isolation")
    opposed = [dict(r, G=r["model"] == "first", R=r["model"] == "second") for r in rows]
    require(audit(opposed)["p"] == 1 and audit(opposed)["delta"] == 0, "Paired snapshots")
    partial = [dict(r, G=r["family"] == "0", R=False) for r in rows]
    require(audit(partial)["p"] == 1 and audit(partial)["ties"] == 220, "One family")
    reversed_one = [dict(r, G=r["family"] != "0", R=r["family"] == "0") for r in rows]
    require(audit(reversed_one[::-1])["p"] == 26 / 4096, "Ties in two-sided tail")
    for broken in (rows[:-1], rows[:-1] + [rows[0]], [dict(rows[0], G=1)] + rows[1:],
                   [dict(rows[0], changed=True)] + rows[1:],
                   [dict(r, hit=True) for r in rows],
                   [dict(rows[0], model="other")] + rows[1:]):
        try:
            audit(broken)
        except ValueError:
            continue
        raise AssertionError("Accepted malformed fixture")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 audit.py --self-test | cells.json")
    if sys.argv[1] == "--self-test":
        self_test()
    else:
        with open(sys.argv[1], encoding="utf-8") as data:
            print(json.dumps(audit(json.load(data)), indent=2, sort_keys=True))
