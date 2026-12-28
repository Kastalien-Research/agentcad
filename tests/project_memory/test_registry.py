import hashlib

from project_memory.broker import Broker
from support import Case


class Registry(Case):
    features = ["coordination"]

    def setUp(self):
        super().setUp()
        self.a = self.grant("producer", "publisher", "coordinator", files=["bill.txt", "units.txt"])
        self.b = self.grant("consumer", "participant", "observer", snapshot="tree-one")
        self.other = self.grant("unrelated", "participant")
        self.call(self.a, "family", family="currency", owner="producer", suite="round")
        self.publish("c2", 0, "cents")
        self.assign("invoices", "consumer")
        self.call(self.b, "xref", work="invoices", family="currency", property="*", relation="opened")

    def publish(self, edition, serial, semantics, family="currency", deps=None, **kwargs):
        self.call(
            self.a,
            "stageEdition",
            family=family,
            edition=edition,
            semantics=semantics,
            dependencies=deps or [],
            vectors=["round to nearest"],
            artifact=semantics,
        )
        return self.call(
            self.a,
            "publish",
            edition=edition,
            serial=serial,
            summary=semantics,
            properties=["amount"],
            **kwargs,
        )

    def assign(self, work, owner, generation=0, lease=None):
        return self.call(
            self.a,
            "assign",
            work=work,
            owner=owner,
            channel="task-" + work,
            modules=[work],
            generation=generation,
            lease=lease or self.now + 600_000,
        )

    def signal(self, **p):
        return self.call(
            self.a, "signal", family="currency", properties=["amount"], summary="Changed decimal precision", **p
        )["stakeholders"][0]

    def test_two_way_no_memory_after_restart_and_clock(self):
        self.assertNotIn("capture", self.call(self.a, "capabilities")["ops"])
        review = self.publish("c3", 1, "decimal")["stakeholders"][0]
        self.assertEqual(("possible", "task-invoices"), (review["certainty"], review["channel"]))
        request = review["request"]
        self.assertEqual([], self.call(self.other, "inbox")["items"])
        self.rejects("UNAVAILABLE", self.other, "acknowledge", request=request)
        self.rejects("UNAVAILABLE", self.other, "channel", exchange=review["exchange"])
        self.assertEqual(0, self.call(self.b, "inbox", consume=True)["items"][0]["slot"])
        self.assertEqual([], self.call(self.b, "inbox", consume=True)["items"])
        self.assertIsNone(self.call(self.a, "contacts")["items"][0]["contactDelayMs"])
        self.now += 400
        intro = self.call(self.a, "send", exchange=review["exchange"], message="Check precision?")
        self.assertEqual(request, intro["request"])
        self.assertEqual(400, self.call(self.a, "contacts")["items"][0]["contactDelayMs"])
        self.now += 29600
        self.assertEqual(1, self.call(self.b, "inbox", consume=True)["items"][0]["slot"])
        self.broker = Broker(self.state, lambda: self.now)
        self.now += 30000
        self.assertEqual(2, self.call(self.b, "inbox", consume=True)["items"][0]["slot"])
        self.now += 5000
        self.call(self.b, "acknowledge", request=request)
        self.now += 25000
        self.assertEqual([], self.call(self.b, "inbox", consume=True)["items"])
        self.assertEqual([], self.call(self.a, "inbox")["items"])
        seen = self.call(self.a, "channel", exchange=review["exchange"])
        self.assertEqual(["workspace", "producer", "consumer"], [r["author"] for r in seen["messages"]])
        self.assertEqual("open", self.call(self.a, "contacts")["items"][0]["state"])
        reconsider = self.call(
            self.b,
            "send",
            exchange=review["exchange"],
            message="Support old units?",
            question=True,
            modules=["pricing"],
        )
        self.assertEqual(1, len(self.call(self.a, "pending", session="producer", modules=["pricing"])["items"]))
        self.assertEqual([], self.call(self.a, "pending", session="producer", modules=["invoices"])["items"])
        self.call(self.a, "send", exchange=review["exchange"], reply=reconsider["request"], message="Yes.")
        self.assertEqual([], self.call(self.a, "inbox")["items"])
        outcome = self.call(
            self.b,
            "send",
            exchange=review["exchange"],
            reply=request,
            disposition="stay_pinned",
            message="Use c2 on the old endpoint.",
        )
        self.assertIsNone(outcome["request"])
        self.assertEqual("reviewed", self.call(self.a, "contacts")["items"][0]["state"])

    def test_dedup_scoping_late_ack_and_reassignment(self):
        self.call(self.b, "xref", work="invoices", family="currency", property="amount", relation="assumption")
        review = self.signal(nonce="publish-once", opening="Review cents")
        self.assertEqual(2, len(review["why"]))
        again = self.call(
            self.a,
            "signal",
            family="currency",
            properties=["amount"],
            nonce="publish-once",
            opening="Review cents",
            summary="Changed decimal precision",
        )
        self.assertTrue(again["replayed"])
        self.assertEqual(review["exchange"], again["receipt"]["stakeholders"][0]["exchange"])
        self.rejects(
            "KEY_REUSED",
            self.a,
            "signal",
            family="currency",
            properties=["amount"],
            nonce="publish-once",
            summary="Other",
        )
        self.assertEqual(1, len(self.call(self.b, "inbox")["items"]))
        self.now += 125000
        self.assertTrue(self.call(self.b, "inbox")["items"][0]["timedOut"])
        self.assertFalse(self.call(self.b, "inbox", consume=True)["items"])
        self.assign("invoices", "unrelated", generation=1)
        self.rejects("FENCED", self.b, "acknowledge", request=review["request"])
        active = self.call(self.other, "inbox")["items"]
        self.assertEqual(1, len(active))
        self.assertNotEqual(active[0]["request"], review["request"])
        self.call(self.other, "acknowledge", request=active[0]["request"])
        self.assertEqual([], self.call(self.other, "inbox")["items"])

    def test_dispute_agreement_and_ordered_controls(self):
        first = self.signal()
        second = self.signal()
        self.call(
            self.b,
            "send",
            exchange=second["exchange"],
            reply=second["request"],
            message="No need for a change.",
            disposition="not_applicable",
        )
        changes = self.call(self.b, "checkReferences", work="invoices")["items"][0]
        self.assertEqual((3, 1), (changes["checked"], changes["reviewed"]))
        self.call(
            self.b,
            "send",
            exchange=first["exchange"],
            reply=first["request"],
            message="Cents required until Friday.",
            disposition="disputed",
        )
        a = self.call(self.a, "confirm", exchange=first["exchange"], terms="Keep c2 until Friday")
        self.assertFalse(a["agreed"])
        b = self.call(self.b, "confirm", exchange=first["exchange"], terms="Keep c2 until Friday")
        self.assertTrue(b["agreed"])
        self.assertEqual(3, self.call(self.b, "checkReferences", work="invoices")["items"][0]["reviewed"])

    def test_mixed_pins_historical_manifest_and_withdrawal(self):
        self.call(self.a, "family", family="invoice", owner="producer", suite="total")
        self.publish("i4", 0, "invoice v4", "invoice", ["c2"])
        old = self.call(self.b, "seal", work="invoices", roots=[{"family": "invoice", "edition": "i4"}])
        run = old["manifest"]["run"]
        self.call(self.b, "adopt", run=run, generation=0)
        self.publish("c3", 1, "decimal")
        self.rejects("HEAD_MOVED", self.b, "resolve", roots=[{"family": "currency", "serial": 1}])
        self.rejects(
            "MIXED_PINS",
            self.b,
            "seal",
            work="invoices",
            parent=run,
            roots=[{"family": "invoice", "edition": "i4"}, {"family": "currency", "edition": "c3"}],
        )
        self.assertEqual(old["manifest"], self.call(self.b, "manifest", run=run)["manifest"])
        self.publish("i5", 2, "invoice v5", "invoice", ["c3"])
        new = self.call(
            self.b, "seal", parent=run, work="invoices", roots=[{"family": "invoice", "edition": "i5"}]
        )
        successor = new["manifest"]["run"]
        self.rejects("FENCED", self.b, "adopt", run=successor, generation=0)
        self.assertEqual(
            ["currency", "invoice"], self.call(self.b, "adopt", run=successor, generation=1)["recheck"]
        )
        self.call(self.a, "withdrawEdition", edition="c3", reason="Wrong rounding")
        self.rejects("WITHDRAWN", self.b, "inspect", edition="c3")
        self.rejects(
            "WITHDRAWN", self.b, "restart", run=successor, generation=2, attempt=1, digest=new["digest"]
        )
        self.assertEqual("historical", self.call(self.b, "manifest", run=run)["status"])

    def test_artifact_acceptance_uses_independent_authority_and_current_fence(self):
        sealed = self.call(self.b, "seal", work="invoices", roots=[{"family": "currency", "serial": 1}])
        run = sealed["manifest"]["run"]
        active = self.call(self.b, "adopt", run=run, generation=0)
        pins = dict(run=run, digest=sealed["digest"], generation=active["generation"], attempt=1)
        executor = self.grant("consumer", "executor", run=run, snapshot="tree-one")
        self.rejects("MIXED_PINS", executor, "attestConsumption", **pins, observed={"c2": "wrong"})
        load = self.call(
            executor, "attestConsumption", **pins, observed={"c2": hashlib.sha256(b"cents").hexdigest()}
        )["load"]
        testfile = self.root / "bill.txt"
        testfile.write_text("1250")
        verifier = self.grant("independent", "verifier", files=["bill.txt"])
        args = dict(
            **pins,
            load=load,
            file="bill.txt",
            artifactDigest=hashlib.sha256(b"1250").hexdigest(),
            target="billing",
            suites={"round": "verified-suite-exit-0"},
            governance="policy-1",
            impacts="impact-checkpoint",
        )
        self.rejects("UNAUTHENTICATED", self.b, "verifyOutput", **args)
        proof = self.call(verifier, "verifyOutput", **args)
        testfile.write_text("12.5")
        self.rejects("DRIFT", self.a, "commitAcceptance", verification=proof["verification"])
        testfile.write_text("1250")
        accepted = self.call(self.a, "commitAcceptance", verification=proof["verification"])
        self.assertEqual(run, accepted["contractEvidence"]["runId"])
        proof = self.call(verifier, "verifyOutput", **args)
        self.call(self.b, "restart", **pins)
        self.rejects("FENCED", self.a, "commitAcceptance", verification=proof["verification"])

    def test_independent_file_probe_with_no_report(self):
        tracked = self.root / "units.txt"
        tracked.write_text("price")
        self.call(self.a, "family", family="tracked", owner="producer", suite="test", file="units.txt")
        self.publish("v1", 0, "price", "tracked")
        self.call(self.b, "xref", work="invoices", family="tracked", relation="retained", property="scale")
        self.assertFalse(self.call(self.a, "probe")["findings"])
        tracked.write_text("drift")
        self.assertEqual(1, len(self.call(self.a, "probe")["findings"]))
        self.assertEqual(1, len(self.call(self.b, "inbox")["items"]))
        self.assertFalse(self.call(self.a, "probe")["findings"])
        self.rejects("DRIFT", self.b, "resolve", roots=[{"family": "tracked", "edition": "v1"}])
        tracked.write_text("price")
        self.assertEqual(1, len(self.call(self.a, "probe")["findings"]))
        self.assertEqual(2, len(self.call(self.b, "inbox")["items"]))

    def test_advance_contact_reuses_exact_proposal_and_cancels_without_adoption(self):
        self.call(
            self.a,
            "stageEdition",
            family="currency",
            edition="c3",
            semantics="decimal",
            dependencies=[],
            vectors=["12.34"],
            artifact="precision of two",
        )
        plan = dict(edition="c3", serial=1, properties=["amount"], summary="Decimal quantities")
        request = self.call(self.a, "propose", opening="Can you stay on c2?", **plan)
        self.assertEqual("c2", self.call(self.a, "families")["items"][0]["head"])
        self.assertFalse(self.call(self.b, "checkReferences", work="invoices")["items"][0]["updates"])
        first = self.call(self.b, "inbox")["items"][0]
        self.now += 1500
        self.rejects(
            "PLAN_MISMATCH",
            self.a,
            "publish",
            proposal=request["proposal"],
            **{**plan, "summary": "Changed summary"},
        )
        made = self.call(self.a, "publish", proposal=request["proposal"], **plan)
        self.assertEqual(-1500, self.call(self.a, "contacts")["items"][0]["contactDelayMs"])
        self.assertEqual(first["request"], made["stakeholders"][0]["request"])
        self.assertEqual([first], self.call(self.b, "inbox")["items"])
        self.call(self.b, "acknowledge", request=first["request"])
        second = self.call(
            self.a,
            "propose",
            opening="Switch back?",
            edition="c2",
            serial=made["serial"],
            properties=["amount"],
            summary="Use cents",
        )
        self.assertEqual(1, len(self.call(self.b, "inbox")["items"]))
        self.call(self.a, "cancelProposal", proposal=second["proposal"], reason="Already pinned")
        self.assertEqual([], self.call(self.b, "inbox")["items"])
        self.assertEqual("c3", self.call(self.a, "families")["items"][0]["head"])

    def test_assignment_fences_old_seal_after_transfer_and_return(self):
        sealed = self.call(self.b, "seal", work="invoices", roots=[{"family": "currency", "serial": 1}])
        self.assign("invoices", "unrelated", generation=1)
        self.assign("invoices", "consumer", generation=2)
        self.rejects("FENCED", self.b, "adopt", run=sealed["manifest"]["run"], generation=0)
