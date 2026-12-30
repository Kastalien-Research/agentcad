"""Synthetic evidence to test the audit paths. No client, Docker or network."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cases import fingerprint, formatted
from recovery.analysis import collect, gate_record, validate_gate
from recovery.prices import MODELS
from recovery.world import digest, materialize, objective


class Evidence(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = root = Path(folder.name)
        self.task = task = root / "tasks" / "b173-d1-limited"
        materialize(task, 173, 1, "limited", True)
        client = "codex"
        self.pair = dict(
            pair=1,
            task=task.name,
            seed=173,
            depth=1,
            explicit=True,
            event="limited",
            client=client,
            task_hash=fingerprint(task),
            arms=["perfect", "unaided"],
        )
        self.job = job = "repair-001"
        (root / f"{job}.claim").write_text(formatted(dict(pair=1, arm="perfect")))
        self.trial = trial = root / "jobs" / job / "harbor-test"
        (trial / "verifier").mkdir(parents=True)
        (trial / "agent").mkdir()
        scores = dict(reward=1, importer=1, ledger=1, credit=1, holds=1, within_scope=1, unaffected=1)
        (trial / "verifier/reward.json").write_text(formatted(scores))
        self.clients = {client: dict(client=client, version="fixture", effort="medium", model=MODELS[client])}
        paths = json.loads((task / "graph.json").read_text())["nodes"].values()
        prompt = objective((task / "instruction.md").read_text(), paths)
        usage = dict(input=100, cached=20, output=50)
        self.metadata = dict(
            **self.clients[client],
            session="session-A",
            base="base-commit",
            profile="default",
            cleaned=True,
            sandboxed=True,
            ms=5000,
            limit=300_000,
            timeout=False,
            tools=3,
            objective=digest(prompt),
            usage=usage,
            requests=[usage.copy()],
        )
        self.submission = dict(
            withinScope=True, changes=json.loads((task / "solution/answer.json").read_text())
        )
        self.result = dict(
            agent_info=dict(name="perfect"),
            task_name=task.name,
            reward_valid=True,
            task_checksum="checksum",
            verifier_result=dict(rewards=scores),
            config=dict(
                agent=dict(
                    kwargs=dict(client=client, task_hash=self.pair["task_hash"], version_pin="fixture")
                )
            ),
            agent_result=dict(
                metadata=self.metadata, n_input_tokens=100, n_cache_tokens=20, n_output_tokens=50
            ),
        )
        self.save()

    def save(self):
        (self.trial / "result.json").write_text(formatted(self.result))
        (self.trial / "agent/native.json").write_text(
            formatted(dict(self.metadata, submission=self.submission))
        )
        (self.trial / "agent/submission.json").write_text(formatted(self.submission))

    def inspect(self):
        return collect(self.root, self.job, self.pair, "perfect", self.clients)

    def test_redaction_and_provenance(self):
        row = self.inspect()
        self.assertNotIn("session-A", formatted(row))
        self.assertNotIn("decision", formatted(row))
        self.assertEqual(row["session_sha256"], digest("session-A"))
        self.assertEqual(sorted(self.submission["changes"]), row["locations"])
        self.assertEqual(row["submission_sha256"], digest(formatted(self.submission)))
        (self.trial / "agent/submission.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "Submission"):
            self.inspect()

    def test_changed_reference_and_unverified_receipts(self):
        for key, value in dict(
            limit=100,
            sandboxed=False,
            cleaned=False,
            model="fallback",
            effort="high",
            objective="different",
            requests=[],
            profile="other",
            timeout=True,
        ).items():
            with self.subTest(key=key):
                previous = self.metadata[key]
                self.metadata[key] = value
                self.save()
                with self.assertRaises(ValueError):
                    self.inspect()
                self.metadata[key] = previous
        self.save()
        self.assertEqual(self.inspect()["number"], 1)
        (self.task / "instruction.md").write_text("alternate assignment")
        with self.assertRaisesRegex(ValueError, "Changed task"):
            self.inspect()

    def test_grade_and_meter_tampering(self):
        self.metadata["requests"][0]["output"] = 51
        self.save()
        with self.assertRaisesRegex(ValueError, "totals"):
            self.inspect()
        self.metadata["requests"][0]["output"] = 50
        self.result["verifier_result"]["rewards"]["credit"] = 0
        self.save()
        with self.assertRaisesRegex(ValueError, "grade"):
            self.inspect()

    def test_gate_is_bound_to_ordered_first_block(self):
        report = dict(
            rows=[dict(number=i, timeout=False) for i in range(1, 17)],
            plan_sha256="plan",
            summary=dict(status="instrumentation", costs={"observed": 8}, max_claude_estimate_gap=0),
        )
        (self.root / "checkpoint.json").write_text(formatted(gate_record(report)))
        validate_gate(self.root, report)
        report["rows"].reverse()
        with self.assertRaisesRegex(ValueError, "changed"):
            validate_gate(self.root, report)
        report["rows"][0]["timeout"] = True
        with self.assertRaisesRegex(ValueError, "timeout"):
            validate_gate(self.root, report)
