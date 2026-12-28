"""Offline finite worlds for the optional inference-boundary question. Python 3.10+."""
from collections import defaultdict
from itertools import product
import json


OUTCOMES = ("upstream_cut", "downstream_cut", "denied", "accepted_only", "failed", "applied")
SHARED = ("attempt_count", "same_operation", "shared_prefix", "reported_units_and_missing")
STAGES = ("proposal_arrived", "accepted", "executed", "applied")
EXTERNAL = ("effective_inclusion", "charge_first", "current_effect")
RELAY = "passive"
HOST = "collector_receipts"


def encode(value):
    return json.dumps(value, separators=(",", ":"), sort_keys=True)


def histories(mixed):
    # A cut before a full block, a cut downstream, or four distinct host outcomes.
    for outcome_index, outcome in enumerate(OUTCOMES):
        for bits in product((False, True), repeat=7 + int(mixed)):
            sdk_retry, same, shared, considered, effective, charged, present = bits[:7]
            bypass = mixed and bits[7]
            calls = []
            # Tuples are role, logical operation, prefix version, reply, reported units.
            if sdk_retry:
                calls.append(("primary", "edit", "v1", "no_terminal", None))
            calls.append(("primary", "edit", "v1",
                          "proposal_then_cut" if outcome_index > 0 else "no_terminal", None))
            calls.append(("primary", "edit" if same else "other", "v1", "final", 4))
            calls.append(("peer", "read", "v1" if shared else "v2", "final", 2))
            if bypass:
                calls.append(("direct", "extra", "v3", "final", 1))
            gateway = tuple(row for row in calls if row[0] != "direct")
            host = tuple((*row[:3], "no_terminal" if row[3] == "proposal_then_cut"
                          and outcome_index == 1 else row[3], row[4]) for row in calls)
            # Explicit stage outcomes, including negatives. Missing records cannot stand in for these.
            stages = tuple(outcome_index >= i for i in (2, 3, 4, 5))
            hidden = tuple(host[int(sdk_retry):])
            facts = {
                "attempt_count": len(calls),
                "same_operation": same,
                "shared_prefix": shared,
                "reported_units_and_missing": (sum(r[-1] or 0 for r in calls), sum(r[-1] is None for r in calls)),
                "upstream_proposal_at_relay": outcome_index > 0,
                **dict(zip(STAGES, stages)),
                "candidate_considered_then_omitted": considered,
                "effective_inclusion": effective,
                "charge_first": charged,
                "current_effect": present
            }
            views = {
                "one_application": (tuple(r for r in hidden if r[0] == "primary"), stages, considered),
                "collector_opaque_sdk": (hidden, stages, considered),
                "collector_boundary": host,
                HOST: (host, stages, considered),
                "passive_no_logical_ids": tuple((r[0], *r[2:]) for r in gateway),
                RELAY: gateway,
                "passive_stages": (gateway, stages),
                "passive_stages_selection": (gateway, stages, considered),
                "union": (gateway, host, stages, considered)
            }
            yield outcome, facts, views


def study(mixed):
    worlds = list(histories(mixed))
    result = {}
    for arm in worlds[0][2]:
        classes = defaultdict(list)
        for _, facts, views in worlds:
            classes[encode(views[arm])].append(facts)
        exact = {key: 0 for key in worlds[0][1]}
        for members in classes.values():
            for key in exact:
                if len({row[key] for row in members}) == 1:
                    exact[key] += len(members)
        result[arm] = {
            "distinct_traces": len(classes),
            "always_identified": [k for k, n in exact.items() if n == len(worlds)],
            "always_unknown": [k for k, n in exact.items() if n == 0],
            "identified_worlds": exact,
            "exact_cells": sum(exact.values()),
            "unknown_cells": len(worlds) * len(exact) - sum(exact.values())
        }
        assert all(exact[key] == 0 for key in EXTERNAL)
    n = len(worlds)
    assert all(result[HOST]["identified_worlds"][key] == n for key in SHARED + STAGES)
    assert result[RELAY]["identified_worlds"]["attempt_count"] == (0 if mixed else n)
    assert result["collector_opaque_sdk"]["identified_worlds"]["attempt_count"] == 0
    assert result["passive_no_logical_ids"]["identified_worlds"]["same_operation"] == 0
    assert result[RELAY]["identified_worlds"]["executed"] == n // 6
    assert result[HOST]["identified_worlds"]["upstream_proposal_at_relay"] == 4 * n // 6
    assert result["union"]["always_unknown"] == list(EXTERNAL)
    return {"worlds":n, "questions":len(worlds[0][1]), "arms":result}


def witness():
    worlds = list(histories(False))
    target = next(v[RELAY] for outcome, f, v in worlds if outcome == "applied"
                  and f["attempt_count"] == 3 and f["same_operation"] and f["shared_prefix"])
    cases = {}
    for outcome, facts, views in worlds:
        if encode(views[RELAY]) == encode(target):
            cases[outcome] = {key:facts[key] for key in STAGES}
    assert len(cases) == 5
    assert len({r["executed"] for r in cases.values()}) == 2
    # Check all four external distinctions without using the relay to infer them.
    pair = [(o,f,v) for o,f,v in worlds if o == "applied" and v[RELAY]==target]
    assert len({f["charge_first"] for _,f,_ in pair}) == 2
    assert len({f["current_effect"] for _,f,_ in pair}) == 2
    assert len({f["candidate_considered_then_omitted"] for _,f,_ in pair}) == 2
    assert len({f["effective_inclusion"] for _,f,_ in pair}) == 2
    return {"same_gateway_bytes": encode(target), "compatible_stage_outcomes":cases}


if __name__ == "__main__":
    print(json.dumps({"example": witness(), "closed": study(False), "optional_bypass": study(True)}, indent=2))
