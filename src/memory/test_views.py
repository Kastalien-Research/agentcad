import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import DAY, uid
from test_service import Fixture, SCOPE, payload


class Feedback(Fixture):
    def setUp(self):
        super().setUp()
        self.raw = self.capture("invoice check")
        self.tip = self.capture("decimal conversion")
        self.do(
            self.a,
            "catalog",
            version="tools1",
            tools=[
                {"name": "invoice", "description": "invoice", "tags": [], "schema": "one"},
                {"name": "decimal", "description": "decimal units", "tags": [], "schema": "two"},
            ],
        )
        self.query = {"task": "invoices", "terms": ["invoice"], "catalog": "tools1", "mode": "full"}

    def fact(self, source, value="decimal"):
        return self.do(
            self.a,
            "capture",
            kind="measurement",
            native=uid(),
            payload=payload(value),
            measurement={
                "subject": "importer",
                "predicate": "units",
                "value": value,
                "family": source,
                "procedure": "scalar-v1",
            },
        )["ref"]

    def belief(self, *basis, **extra):
        citations = [
            {"ref": ref, "range": [0, self.do(self.b, "read", ref=ref)[0]["length"]]} for ref in basis
        ]
        return self.do(
            self.a,
            "report",
            kind="claim",
            subject="importer",
            predicate="units",
            value="decimal",
            terms=["decimal"],
            statement="Try decimal",
            citations=citations,
            falsifier="Measure importer units",
            **extra
        )["ref"]

    def state(self):
        return {row["ref"]: row for row in self.do(self.b, "state", task="invoices")}

    def test_full_feedback_control_and_immediate_doubt(self):
        lead = self.belief()
        base = self.call(self.b, "suggest", **{**self.query, "mode": "raw"})
        guided = self.call(self.b, "suggest", **self.query)
        self.assertEqual(base["packet"], guided["packet"])
        self.assertEqual(base["raw"], [self.raw])
        self.assertEqual(guided["items"][0]["ref"], self.tip)
        self.assertEqual(guided["tools"], ["decimal", "invoice"])
        self.assertEqual(self.state()[lead]["status"], "working")
        control = self.call(self.b, "suggest", threshold="corroborated", **self.query)
        self.assertEqual(control["items"], base["items"])
        self.assertEqual(self.call(self.b, "suggest", tool="invoice", **self.query)["tools"], ["invoice"])
        self.assertEqual(
            self.call(self.b, "suggest", evidenceRef=self.raw, **self.query)["path"], "explicit_ref"
        )
        self.do(self.a, "bindLookup", label="current", ref=self.raw)
        self.assertEqual(
            self.call(self.b, "suggest", binding="current", **self.query)["items"], [{"ref": self.raw}]
        )
        self.fails("UNAVAILABLE", self.b, "suggest", binding="missing", **self.query)
        offer = self.call(self.b, "assemble", **self.query)
        proof = {"offer": offer["offer"], "digest": offer["digest"]}
        self.do(self.b, "recordExposure", phase="offered", attempt="one", **proof)
        self.do(self.b, "validateOffer", **proof)
        challenge = self.do(self.b, "challenge", claim=lead, reason="Counterexample detected")
        self.fails("STALE_VIEW", self.b, "validateOffer", **proof)
        revised = self.call(self.b, "suggest", **self.query)
        self.assertEqual(revised["items"][0]["ref"], challenge["ref"])
        self.assertEqual(revised["tools"], ["invoice"])
        self.assertEqual(self.state()[lead]["status"], "questioned")
        self.do(self.a, "withdraw", ref=challenge["ref"])
        self.assertEqual(self.state()[lead]["status"], "questioned")

    def test_roots_and_every_intermediate(self):
        first, copy = self.fact("same"), self.fact("same")
        shared = self.belief(first, copy)
        self.assertEqual(self.state()[shared]["origins"], 1)
        report = self.belief(first, self.fact("other"))
        descendant = self.belief(report)
        self.assertEqual(self.state()[report]["status"], "verified")
        self.assertEqual(self.state()[descendant]["origins"], 2)
        self.assertEqual(self.do(self.b, "investigate", claim=shared)[0]["answer"], "unresolved")
        audit = self.do(self.b, "investigate", claim=descendant)[0]
        self.assertEqual(audit["answer"], "supported in scope")
        self.assertEqual(len(audit["originRefs"]), 2)
        self.assertTrue(self.call(self.b, "investigate", claim=descendant, nodes=2)["truncated"])
        self.do(self.a, "challenge", claim=report, reason="Recheck sample")
        audit = self.do(self.b, "investigate", claim=descendant)[0]
        self.assertTrue(audit["conflicts"])
        self.assertEqual(audit["answer"], "unresolved")
        self.assertEqual(self.state()[descendant]["status"], "stale")
        self.do(self.a, "withdraw", ref=report)
        self.assertNotIn(descendant, self.state())
        self.assertIn(shared, self.state())

    def test_unrelated_scope_no_steering_and_no_revival(self):
        lead = self.belief()
        wrong = self.actor("other", ["read", "report"], scope={**SCOPE, "environment": "other"})
        self.fails("UNAVAILABLE", wrong, "challenge", claim=lead, reason="Other project")
        self.assertEqual(self.call(wrong, "suggest", **self.query)["path"], "raw_search")
        self.do(
            self.b,
            "report",
            kind="observation",
            subject="other",
            predicate="units",
            value="cents",
            statement="other",
        )
        self.assertEqual(self.state()[lead]["status"], "working")
        contrary = self.fact("different", "cents")
        self.assertEqual(self.state()[lead]["status"], "refuted")
        self.do(self.a, "withdraw", ref=contrary)
        self.assertEqual(self.state()[lead]["status"], "refuted")

    def test_wiki_disables_optional_assembly_and_steering(self):
        self.project["wiki"] = True
        self.belief()
        self.fails("UNSUPPORTED", self.b, "assemble", **self.query)
        result = self.call(self.b, "suggest", **self.query)
        self.assertEqual(result["path"], "raw_search")
        self.assertIsNone(result["packet"])


class Recovery(Fixture):
    def test_restoration_retires_old_handles_and_preserves_withdrawal(self):
        removed = self.capture("removed invoice")
        kept = self.capture("kept invoice")
        snapshot = self.do(self.a, "snapshot")
        self.do(self.a, "withdraw", ref=removed)
        self.do(self.a, "restore", **snapshot)
        self.fails("UNAVAILABLE", self.b, "read", ref=kept)
        self.fails("UNAVAILABLE", self.b, "read", ref=removed)
        hits = self.do(self.b, "search", terms=["invoice"])
        self.assertEqual([item["text"] for item in hits], ["kept invoice"])
        self.assertNotEqual(hits[0]["ref"], kept)
        self.fails("FENCED", self.a, "capture", kind="start", native=uid(), generation=1)

    def test_backup_cannot_erase_new_durable_admission(self):
        self.capture("first")
        snapshot = self.do(self.a, "snapshot")
        kept = self.capture("later")
        self.fails("RESYNC", self.a, "restore", **snapshot)
        self.assertEqual(self.do(self.b, "read", ref=kept, encoding="text")[0]["data"], "later")

    def test_time_of_release_and_payload_expiry(self):
        self.create("short", owner="alice", retentionMs=1000)
        user = self.actor("alice", ["read", "capture"], audience="short")
        receipt = self.do(user, "capture", kind="result", native="one", payload=payload("visible"))
        self.time += 1001
        self.fails("UNAVAILABLE", user, "read", ref=receipt["ref"])
        self.assertEqual(self.do(user, "search", terms=["visible"]), [])
        self.fails("UNAVAILABLE", user, "capture", kind="result", native="one", payload=payload("visible"))
        self.time = self.until
        self.fails("UNAUTHENTICATED", user, "sessions")


if __name__ == "__main__":
    unittest.main(verbosity=2)
