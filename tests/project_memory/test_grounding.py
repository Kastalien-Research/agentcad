import json

from support import Case


class Grounding(Case):
    features = ["capture", "bodies", "team", "publish", "sql", "moduleRank"]

    def setUp(self):
        super().setUp()
        self.wiki = self.root / ".claude/decision-wiki.json"
        self.wiki.parent.mkdir()
        self.wiki.write_text(
            json.dumps(
                {
                    "version": 1,
                    "modules": {
                        "core": {"globs": ["src/**"]},
                        "retry": {"globs": ["src/retry/**"], "gate": False},
                    },
                }
            )
        )
        self.alice = self.writer(snapshot="tree-one", standing=["proposal", "test_result", "ground"])
        self.reader = self.grant("bob", "reader", projectRead=True)
        self.pointers = [
            {
                "resource": "k8s/jobs",
                "property": "retry limit",
                "locator": "backoffLimit",
                "revision": "v1",
                "target": "src/retry/" + file,
            }
            for file in ("a.ts", "b.ts")
        ]
        self.targets = [p["target"] for p in self.pointers] + ["misc/config"]

    def test_overlap_grouped_correction_and_reverse_lookup(self):
        original = self.call(
            self.alice,
            "capture",
            kind="proposal",
            action="change",
            targets=self.targets,
            grounding={"status": "cited", "sources": self.pointers},
        )
        self.call(self.alice, "capture", kind="test_result", action="change", result="failure")
        for actor, audience in [(self.alice, "private"), (self.reader, "project")]:
            rows = self.call(actor, "sources", audience=audience, resource="k8s/jobs")["items"]
            self.assertEqual(2, len(rows))
            for row in rows:
                self.assertEqual(
                    [row], self.call(actor, "sources", audience=audience, module=row["module_ref"])["items"]
                )
                self.assertEqual("failure", row["result"])
            self.assertEqual({"core", "retry"}, {r["module_ref"].split("@")[0] for r in rows})
        self.rejects("FENCED", self.alice, "ground", action="change", grounding={"status": "none"})
        self.call(
            self.alice, "ground", action="change", grounding={"status": "unknown"}, supersedes=original["ref"]
        )
        self.assertEqual([], self.call(self.alice, "sources", resource="k8s/jobs")["items"])
        self.assertEqual(
            [], self.call(self.reader, "sources", audience="project", resource="k8s/jobs")["items"]
        )
        actions = self.call(self.alice, "actions")["items"]
        self.assertEqual(("unknown", "failure"), (actions[0]["grounding_status"], actions[0]["result"]))

    def test_browsing_unreported_and_unmapped_are_distinct(self):
        self.call(self.alice, "capture", kind="open", targets=self.targets, resource="k8s/jobs")
        self.call(self.alice, "capture", kind="proposal", action="missing", targets=self.targets)
        self.rejects(
            "INVALID",
            self.alice,
            "capture",
            kind="proposal",
            action="invalid",
            targets=self.targets,
            grounding={"status": "cited", "sources": []},
        )
        self.call(
            self.alice, "capture", kind="proposal", action="none", targets=[], grounding={"status": "none"}
        )
        self.assertEqual(
            ["unreported", "none"], [a["grounding_status"] for a in self.call(self.alice, "actions")["items"]]
        )
        self.assertEqual(
            ["opened", "opened"], [s["relation"] for s in self.call(self.alice, "sources")["items"]]
        )
        self.wiki.unlink()
        self.call(
            self.alice,
            "capture",
            kind="proposal",
            action="unmapped",
            targets=self.targets,
            grounding={"status": "cited", "sources": [self.pointers[0]]},
        )
        self.assertIsNone(self.call(self.alice, "sources", relation="cited")["items"][0]["module_ref"])
        self.assertEqual(1, self.call(self.alice, "coverage")["coverage"]["unreportedActions"])

    def test_line_adjusted_associations_only_take_distinct_executed_families(self):
        for action in ("first", "second"):
            self.call(
                self.alice,
                "capture",
                kind="proposal",
                action=action,
                targets=self.targets,
                grounding={"status": "cited", "sources": self.pointers},
            )
            self.call(self.alice, "capture", kind="test_result", action=action, result="failure")
        modules = sorted({r["module_ref"] for r in self.call(self.alice, "sources")["items"]})
        args = dict(
            topics=["kubernetes"],
            sizes=dict(zip(modules, [300, 300_000])),
            tags={"k8s/jobs": {"v1": ["kubernetes"]}},
            snapshot="tree-one",
        )
        ranks = self.call(self.alice, "moduleRank", **args)["items"]
        self.assertEqual([1, 1], [m["D"] for m in ranks])
        self.assertGreater(ranks[0]["score"], ranks[1]["score"])
        self.rejects("INCOMPLETE", self.alice, "moduleRank", **{**args, "tags": {}})

    def test_native_action_handle_and_supersession_never_revive_a_retired_pointer(self):
        event = self.call(
            self.alice,
            "capture",
            kind="proposal",
            action="first",
            targets=self.targets,
            grounding={"status": "cited", "sources": self.pointers},
        )
        action = self.call(self.alice, "actions")["items"][0]["action_ref"]
        child = self.writer(child="kid")
        self.rejects("UNAVAILABLE", child, "ground", action=action, grounding={"status": "none"})
        correction = self.call(
            self.alice, "ground", action=action, grounding={"status": "none"}, supersedes=event["ref"]
        )
        self.call(self.alice, "withdraw", ref=correction["ref"])
        self.assertEqual([], self.call(self.alice, "sources")["items"])
        self.assertEqual([], self.call(self.reader, "sources", audience="project")["items"])
