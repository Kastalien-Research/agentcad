"""The protocol, prices and independent answers can be tested without model quota."""

import itertools
import json
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cases import fingerprint, formatted
from recovery.analysis import check_design, compare, summarize
from recovery.prices import VIEWS, difference, invoice_views, price
from recovery.runner import CLIENTS, claimed_prefix, create, design, require_harness, trials
from recovery.world import EVENTS, HERE, HISTORIES, SEEDS, generate, materialize, objective, prompt


class Project(unittest.TestCase):
    def test_histories_and_counterfactuals(self):
        for seed, event in itertools.product(SEEDS, EVENTS):
            explicit = SEEDS.index(seed) % 2 == 0
            short, graph, answer = generate(seed, 1, event, explicit)
            long, graph2, answer2 = generate(seed, 30, event, explicit)
            self.assertEqual(graph, graph2)
            self.assertEqual(answer, answer2)
            self.assertEqual({k: long[k] for k in short}, short)
            self.assertEqual(len([k for k in long if k.startswith("work/")]), 240)
            self.assertEqual(set(answer), set(graph["nodes"].values()))
            self.assertEqual(len(graph["edges"]), 4)
            for role, path in graph["nodes"].items():
                before, after = json.loads(short[path]), answer[path]
                (changed,) = [(a, b) for a, b in zip(before["entries"], after["entries"]) if a != b]
                a, b = changed
                if role == "holds":
                    self.assertEqual(a["hold"] != b["hold"], event == "cascade")
                    self.assertEqual(a["basisMills"], b["basisMills"] * 10)
                    self.assertEqual("supplier" in b, explicit)
                if role == "credit":
                    self.assertEqual(a["volumeMills"], b["volumeMills"] * 10)
                    self.assertEqual(a["minute"] == b["minute"], a["decision"] == b["decision"])
            base = prompt(json.loads(short["audit.json"]))
            self.assertEqual(objective(base, None), base)
            self.assertEqual(objective(base, answer).splitlines()[3:], sorted(answer))
            other, _, _ = generate(seed, 1, "quiet", explicit)
            self.assertEqual([k for k in short if short[k] != other[k]], ["audit.json"])

    def test_grader_catches_wrong_evidence_and_scope_without_public_feedback(self):
        with tempfile.TemporaryDirectory() as tmp:
            task = Path(tmp) / "case"
            materialize(task, SEEDS[0], 1, "limited", True)
            root = task / "environment/workspace"
            changes = json.loads((task / "solution/answer.json").read_text())
            grade = """
              import { grade } from './grade.mjs';
              import { readFileSync } from 'node:fs';
              const sub = JSON.parse(readFileSync(0));
              console.log(JSON.stringify(grade(process.argv[1], sub)));
            """

            def scores(data, permitted=True):
                return json.loads(
                    subprocess.check_output(
                        ["node", "--input-type=module", "-e", grade, str(root)],
                        cwd=HERE,
                        input=formatted(dict(withinScope=permitted, changes=data)).encode(),
                    )
                )

            self.assertEqual(scores(changes)["reward"], 1)
            self.assertEqual(scores(changes, False)["reward"], 0)
            self.assertEqual(scores({**changes, "work/extra.json": {}})["reward"], 0)
            for path, record in changes.items():
                (root / path).write_text(formatted(record))
            # Recreate a stale explanation on an otherwise valid document.
            hold = next(p for p in changes if changes[p]["kind"] == "holds")
            source = generate(SEEDS[0], 1, "limited", True)[0]
            (root / hold).write_text(source[hold])
            subprocess.run(["node", "check.mjs"], cwd=root, check=True, capture_output=True)
            for name in changes:
                (root / name).write_text(source[name])
            remaining = {p: r for p, r in changes.items() if p != hold}
            self.assertEqual(scores(remaining)["holds"], 0)
            self.assertEqual(scores({**changes, hold: None})["reward"], 0)
            self.assertEqual(scores({**changes, hold: {"kind": "holds", "entries": []}})["reward"], 0)
            self.assertEqual(scores({})["reward"], 0)

    def test_locked_assignment(self):
        pairs = list(design())
        self.assertEqual(len(pairs), 32)
        self.assertEqual(len(set(p[:3] + (p[4],) for p in pairs)), 32)
        self.assertEqual(
            set((p[1], p[2], p[4]) for p in pairs[:8]), set(itertools.product(HISTORIES, EVENTS, CLIENTS))
        )
        self.assertEqual(Counter(p[0] for p in pairs[:8]), Counter({s: 2 for s in SEEDS}))
        for seed in SEEDS:
            self.assertEqual(sum(p[-1][0] == "perfect" for p in pairs if p[0] == seed), 4)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "run"
            plan = create(root, "prepare")
            check_design(plan)
            self.assertEqual(require_harness(plan), plan["harness"])
            with self.assertRaises(RuntimeError):
                require_harness(dict(plan, harness="changed"))
            self.assertEqual([n for n, *_ in trials(plan)], list(range(1, 65)))
            pair = plan["pairs"][0]
            task = root / "tasks" / pair["task"]
            self.assertEqual(fingerprint(task), pair["task_hash"])
            self.assertFalse((task / "environment/workspace/graph.json").exists())
            (task / "graph.json").write_text("{}")
            self.assertNotEqual(fingerprint(task), pair["task_hash"])
            pair["arms"].reverse()
            with self.assertRaises(ValueError):
                check_design(plan)
            with self.assertRaises(FileExistsError):
                create(root, "prepare")

    def test_resume_requires_an_unbroken_sequence_and_cannot_cross_gate(self):
        plan = dict(pairs=[dict(pair=i, arms=["perfect", "unaided"]) for i in range(1, 33)])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "jobs").mkdir()
            for n, job, *_ in trials(plan):
                (root / f"{job}.claim").touch()
                with self.assertRaises(RuntimeError):
                    claimed_prefix(root, plan)
                (root / "jobs" / job).mkdir()
                if n in (16, 64):
                    with self.assertRaises(RuntimeError):
                        claimed_prefix(root, plan)
                else:
                    self.assertEqual(claimed_prefix(root, plan), n)
            (root / "jobs/repair-004").rmdir()
            (root / "repair-004.claim").unlink()
            with self.assertRaises(RuntimeError):
                claimed_prefix(root, plan)


class Pricing(unittest.TestCase):
    def test_partial_streamed_output_is_priced_once_at_session_level(self):
        total = dict(input=83359, cached=71659, output=2183, short=0, extended=11688, created=11688)
        first = dict(input=7786, cached=5340, output=16, short=0, extended=2444, created=2444)
        rest = dict(input=75573, cached=66319, output=49, short=0, extended=9244, created=9244)
        requests = [first, rest]
        estimate = 0.15154379999999998
        costs = invoice_views("claude", requests, total, estimate)
        self.assertAlmostEqual(costs["observed"], estimate)
        self.assertAlmostEqual(costs["cold_start"], estimate + 5340 * 4.8e-6)
        self.assertAlmostEqual(costs["all_writes"], price("claude", total, "all_writes"))
        self.assertEqual([r["output"] for r in requests], [16, 49])
        for bad in [None, estimate + 0.000001]:
            with self.assertRaises(ValueError):
                invoice_views("claude", requests, total, bad)
        for bad in [dict(total, output=64), dict(total, short=1, extended=11687), dict(total, cached=1)]:
            with self.assertRaises(ValueError):
                invoice_views("claude", requests, bad, estimate)
        with self.assertRaises(ValueError):
            invoice_views("codex", [dict(input=5, cached=0, output=0)], dict(input=5, cached=0, output=1))

    def test_threshold_is_per_request_and_cache_reuse_is_retained(self):
        r = dict(input=272_000, cached=200_000, output=100)
        self.assertAlmostEqual(price("codex", r), 0.660)
        self.assertAlmostEqual(price("codex", dict(r, input=272_001)), 1.318016)
        v = invoice_views("codex", [r, r], {k: 2 * n for k, n in r.items()})
        self.assertAlmostEqual(v["observed"], 1.32)
        self.assertAlmostEqual(v["cold_start"], 3.24)
        self.assertAlmostEqual(v["all_writes"], 5.448)
        with self.assertRaises(ValueError):
            invoice_views("codex", [r, r], r)
        with self.assertRaises(ValueError):
            difference(r, dict(r, cached=220_000))

    def test_cache_write_breakdown(self):
        r = dict(input=1_000, cached=100, created=600, extended=200, short=400, output=10)
        self.assertAlmostEqual(price("claude", r), 0.00502)
        for bad in [dict(r, created=601), dict(r, input=30), dict(r, cached=-1)]:
            with self.assertRaises(ValueError):
                price("claude", bad)

    def test_include_losses_and_handle_undefined_or_conflicting_costs(self):
        def row(arm, cost, hit):
            return dict(arm=arm, scores=dict(reward=hit), costs=dict.fromkeys(VIEWS, cost), ms=100)

        rows = [row("unaided", 2, i < 8) for i in range(10)] + [
            row("perfect", 0.90, i < 9) for i in range(10)
        ]
        result = compare(rows, "observed")
        self.assertAlmostEqual(result["budget"], 1.35)
        self.assertEqual(result["unaided"]["k"], 2.5)
        self.assertTrue(result["opportunity"])
        for r in rows[:10]:
            r["scores"]["reward"] = 0
        failed = compare(rows, "observed")
        self.assertIsNone(failed["budget"])
        self.assertIsNone(failed["unaided"]["k"])
        self.assertTrue(failed["more_reliable"])
        trade = compare([row("unaided", 3, 1)] * 2 + [row("perfect", 1, i) for i in (0, 1)], "observed")
        self.assertTrue(trade["tradeoff"])

    def test_gate_cannot_select_a_policy_from_one_client_or_one_price(self):
        rows = []
        for seed, d, event, _, c, arms in design():
            for arm in arms:
                r = dict(
                    client=c,
                    depth=d,
                    arm=arm,
                    scores=dict(reward=1),
                    ms=50,
                    estimate_delta=0,
                    timeout=False,
                    session_sha256=str(len(rows)),
                    costs=dict.fromkeys(VIEWS, 1),
                )
                if arm == "perfect":
                    r["costs"]["observed"] = 0.5 if c == "claude" else 2
                rows.append(r)
        self.assertEqual(summarize(rows)["status"], "stop")
        for r in rows:
            if r["arm"] == "perfect":
                r["costs"]["observed"] = 0.5
        self.assertEqual(summarize(rows)["status"], "unresolved")
        for r in rows:
            if r["arm"] == "perfect":
                r["costs"] = dict.fromkeys(VIEWS, 0.5)
        self.assertEqual(summarize(rows)["status"], "opportunity")
        self.assertEqual(summarize(rows[:16])["status"], "instrumentation")
        with self.assertRaises(ValueError):
            summarize(rows + rows)
