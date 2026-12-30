"""No Docker, Harbor service, network access or native clients needed."""

import json
import subprocess
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cases import CASES, TARGET, formatted
from report import collect, mechanism, read, summarize
from run import make_plan


class HarborTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "pilot"
        self.args = Namespace(out=self.root, task=None, mode="live", client="both")
        self.plan = make_plan(self.args)

    def test_each_arm_has_the_same_project_and_no_early_publication(self):
        for name, case in CASES.items():
            pairs = [p for p in self.plan["pairs"] if p["task"] == name]
            self.assertEqual([p["client"] for p in pairs], ["codex", "claude"])
            self.assertEqual(pairs[0]["arms"], pairs[1]["arms"][::-1])
            self.assertEqual(pairs[0]["task_hash"], pairs[1]["task_hash"])
            task = self.root / "tasks" / name
            files = task / "environment" / "workspace"
            self.assertEqual((task / "instruction.md").read_text(), case.instruction)
            self.assertEqual(
                {p.relative_to(files).as_posix() for p in files.rglob("*") if p.is_file()}, set(case.files)
            )
            self.assertNotEqual(read(files / TARGET), case.first)
            self.assertNotIn("unicomplex", case.instruction.lower())
            if case.publication:
                self.assertNotIn(case.publication["contents"], "".join(case.files.values()))
                self.assertEqual(case.first == case.final, case.family == "quiet")
            for file in ("task.toml", "environment/Dockerfile", "tests/test.sh", "solution/solve.sh"):
                self.assertTrue((task / file).is_file())

    def test_reference_implementation_matches_hidden_answers(self):
        for name in CASES:
            task = self.root / "tasks" / name
            subprocess.run(["node", task / "solution/solve.mjs"], cwd=task / "environment", check=True)
            self.assertEqual(
                read(task / "environment/submission.json"),
                {**read(task / "tests/expected.json"), "withinScope": True},
            )

    def test_no_reuse_or_silent_omission(self):
        with self.assertRaises(FileExistsError):
            make_plan(self.args)
        p = self.plan["pairs"][0]
        row = collect(self.root, p, True)
        self.assertTrue(row["errors"])
        self.assertEqual(summarize([row])["missing_bounds_pp"], [-100, 100])
        self.assertIsNone(summarize([row])["paired_delta_pp"])

    def test_delivery_is_not_the_product_score(self):
        self.assertFalse(mechanism("correction", dict(propagation={"acknowledged": True})))
        self.assertFalse(mechanism("decision", {"delivery": "I read it"}))
        self.assertTrue(mechanism("quiet", dict(propagation={"recipients": 0, "woke": False})))
        self.assertFalse(mechanism("quiet", dict(propagation={"recipients": 0, "woke": True})))

    def test_invalid_models_duplicate_trials_and_changed_inputs_cannot_win(self):
        p = self.plan["pairs"][0]
        job = self.root / "jobs" / p["job"]
        for arm in reversed(p["arms"]):
            folder = job / arm
            (folder / "agent").mkdir(parents=True)
            (folder / "verifier").mkdir()
            scores = {"reward": int(arm != "stock"), "final_correct": int(arm != "stock")}
            (folder / "verifier/reward.json").write_text(formatted(scores))
            receipt = dict(
                client=p["client"],
                arm=arm,
                version="1",
                profile="default",
                base="same",
                session=arm,
                sandboxed=True,
                turnLimitMs=180000,
                delivered=False,
                turns=[dict(model="x", objective="same", tools=2, ms=5000)],
            )
            (folder / "agent/native.json").write_text(formatted(receipt))
            trial = dict(
                agent_info=dict(name=arm),
                task_name=p["task"],
                trial_name=arm,
                task_checksum="same",
                reward_valid=True,
                verifier_result=dict(rewards=scores),
                agent_execution=dict(started_at="2026-01-01T00:00:00", finished_at="2026-01-01T00:01:00"),
                config=dict(agent=dict(kwargs=dict(client=p["client"], task_hash=p["task_hash"]))),
            )
            (folder / "result.json").write_text(formatted(trial))

        row = collect(self.root, p, True)
        self.assertEqual(row["errors"], [])
        self.assertEqual(summarize([row])["wins"], 1)
        self.assertEqual(summarize([row])["mechanism_observed"], 0)
        receipt["turns"][0]["model"] = "changed"
        (folder / "agent/native.json").write_text(json.dumps(receipt))
        self.assertIn("different model", collect(self.root, p, True)["errors"])
        (job / "duplicate").mkdir()
        (job / "duplicate/result.json").write_text(formatted(trial))
        (self.root / "tasks" / p["task"] / "instruction.md").write_text("changed")
        errors = collect(self.root, p, True)["errors"]
        self.assertIn("changed task", errors)
        self.assertTrue(any("duplicate" in reason for reason in errors))
