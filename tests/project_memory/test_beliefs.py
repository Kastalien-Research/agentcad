from project_memory.authority import KINDS
from support import Case


class Beliefs(Case):
    features = ["coordination", "capture", "bodies", "derive", "evidence", "tools", "observe", "inject"]

    def setup_policy(self):
        self.policy.update(
            {
                "catalog": "tools-v1",
                "tools": [
                    {
                        "name": "inspect_invoice",
                        "tags": ["invoice"],
                        "description": "See invoice",
                        "schema": "v1",
                    },
                    {"name": "inspect_proxy", "tags": ["header"], "description": "Check proxy", "schema": "v1"},
                ],
            }
        )

    def setUp(self):
        super().setUp()
        self.a = self.grant("planner", "coordinator", "publisher")
        b = self.grant("investigator", "participant", snapshot="tree")
        self.call(self.a, "family", family="network", owner="planner", suite="trace")
        self.call(
            self.a,
            "stageEdition",
            family="network",
            edition="n1",
            artifact="network v1",
            dependencies=[],
            semantics="header required",
            vectors=["enable"],
        )
        self.call(self.a, "publish", edition="n1", serial=0, properties=["*"], summary="trace requirements")
        self.call(
            self.a,
            "assign",
            work="incident",
            owner="investigator",
            modules=["net"],
            channel="billing",
            generation=0,
            lease=self.now + 600_000,
        )
        seal = self.call(b, "seal", work="incident", roots=[{"family": "network", "serial": 1}])
        run = seal["manifest"]["run"]
        self.call(b, "adopt", run=run, generation=0)
        self.b = self.grant(
            "investigator",
            "agent",
            "host",
            "executor",
            "observer",
            "reader",
            "custodian",
            snapshot="tree",
            run=run,
            environment="prod",
            toolVersion="1",
            task="incident",
            classes=sorted(KINDS),
            bodies=sorted(KINDS),
        )
        self.call(
            self.b,
            "attestConsumption",
            run=run,
            generation=1,
            attempt=1,
            digest=seal["digest"],
            observed={"n1": seal["manifest"]["pins"][0]["digest"]},
        )
        self.raw = self.call(self.b, "capture", kind="message", text="invoice request rejected")["ref"]
        self.hint = self.call(self.b, "capture", kind="message", text="proxy trace available")["ref"]
        self.fact = {"subject": "upstream", "predicate": "header", "value": "missing"}

    def claim(self, evidence=None, **extra):
        p = {"fact": self.fact, "terms": ["proxy"], "evidence": evidence or [], "check": "Inspect upstream"}
        return self.call(self.b, "report", kind="claim", **{**p, **extra})["ref"]

    def suggest(self, **args):
        return self.call(
            self.b, "suggest", **{"terms": ["invoice"], "treatment": "full", "catalog": "tools-v1", **args}
        )

    def test_one_belief_can_shift_both_lanes_but_not_grant_access(self):
        self.assertEqual("raw_search", self.suggest()["path"])
        lead = self.claim([self.raw])
        result = self.suggest()
        self.assertEqual(lead, result["lead"])
        self.assertEqual(self.raw, result["raw"][0]["ref"])
        self.assertEqual(self.hint, result["items"][0]["ref"])
        self.assertEqual("inspect_proxy", result["tools"][0]["name"])
        self.assertEqual("inspect_invoice", self.suggest(tool="inspect_invoice")["tools"][0]["name"])
        self.assertEqual([], self.suggest(catalog="wrong")["tools"])
        self.assertEqual("raw_search", self.suggest(policy="verified")["path"])
        self.assertEqual("raw_search", self.suggest(treatment="raw")["path"])
        self.assertEqual("explicit_ref", self.suggest(ref=self.raw)["path"])
        self.rejects("UNAVAILABLE", self.b, "suggest", terms=["invoice"], tool="inspect_pr0xy")
        self.call(self.a, "withdrawEdition", edition="n1", reason="Changed ordering")
        self.assertEqual("raw_search", self.suggest()["path"])

    def test_copies_do_not_verify_and_intermediate_removal_invalidates(self):
        first, second, third = [
            self.call(self.b, "capture", kind="measurement", fact=self.fact, family=family)["ref"]
            for family in ["origin", "origin", "other"]
        ]
        before = self.claim([first, second])
        self.claim([before, third])
        graph = self.call(self.b, "graph")["items"]
        self.assertEqual([("working", 1), ("verified", 2)], [(c["status"], c["roots"]) for c in graph])
        self.call(self.b, "withdraw", ref=before)
        self.assertEqual([], self.call(self.b, "graph")["items"])
        self.assertEqual("raw_search", self.suggest()["path"])

    def test_relevant_doubt_and_transitive_invalidation_precede_next_selection(self):
        lead = self.claim([self.raw])
        self.claim([lead])
        packet = self.call(self.b, "state")
        self.assertEqual("conditioned_search", self.suggest()["path"])
        self.call(self.b, "challenge", claim=lead, reason="Recent upstream header present", ttlMs=50)
        self.assertEqual("raw_search", self.suggest()["path"])
        self.rejects(
            "STALE_VIEW",
            self.b,
            "recordExposure",
            stage="submitted",
            packet=packet["packet"],
            epoch=packet["epoch"],
        )
        self.now += 100
        self.assertEqual(["questioned", "stale"], [c["status"] for c in self.call(self.b, "graph")["items"]])
        self.assertEqual("raw_search", self.suggest()["path"])
        replacement = self.claim([self.hint], supersedes=lead)
        self.assertEqual(replacement, self.suggest()["lead"])
        self.call(
            self.b,
            "capture",
            kind="measurement",
            family="independent",
            fact={**self.fact, "value": "present"},
            ttlMs=50,
        )
        self.assertEqual("raw_search", self.suggest()["path"])
        self.now += 100
        self.assertIn("refuted", [c["status"] for c in self.call(self.b, "graph")["items"]])
        self.assertEqual("raw_search", self.suggest()["path"])

    def test_packet_inclusion_and_priority(self):
        self.rejects("INCOMPLETE", self.b, "assemble", gate="wiki-hold")
        lead = self.claim()
        offer = self.call(self.b, "assemble", gate="clear")
        self.assertEqual("unknown", offer["inclusion"])
        p = offer["offered"]
        self.assertEqual(lead, p["items"][0]["ref"])
        self.assertEqual(
            "included",
            self.call(self.b, "recordExposure", packet=p["packet"], stage="included", epoch=p["epoch"])[
                "recorded"
            ],
        )
        self.call(self.b, "capture", kind="reset")
        self.rejects(
            "STALE_VIEW", self.b, "recordExposure", packet=p["packet"], stage="submitted", epoch=p["epoch"]
        )
