"""Disposable authority and negative controls. No production LaunchAgents or model calls."""

import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import random
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cli
from authority import Broker, initialize
from common import DAY, Fault, SCHEMA, decode, digest, encode, now, uid
from storage import KINDS, PAGE

FEATURES = [
    "capture",
    "read",
    "team",
    "publish",
    "bodies",
    "sql",
    "state",
    "evidence",
    "tools",
    "assembly",
    "exposure",
    "topics",
    "import",
]
SCOPE = {
    "task": "invoices",
    "tree": "snapshot",
    "run": "run1",
    "environment": "lab",
    "tool": "meter1",
    "validator": "scalar-v1",
}


def payload(text):
    return {"encoding": "text", "value": text}


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.checkout = self.root / "project"
        self.checkout.mkdir()
        state = self.root / "state"
        state.mkdir()
        file = state / "project.sqlite"
        file.touch()
        self.project = {
            "id": uid(),
            "root": str(self.checkout),
            "worktree": str(self.checkout),
            "file": str(file),
        }
        self.time = now()
        self.until = self.time + DAY
        config = {"features": FEATURES, "reminders": {"intervalMs": 30000, "windowMs": 120000}}
        self.admin = self.open(initialize(self.project, config)["admin"])
        self.create("project")
        self.a = self.actor(
            "alice", ["review", "publisher", "capture", "host", "witness", "owner", "report", "read"]
        )
        self.b = self.actor("bob", ["review", "capture", "host", "report", "read"])
        self.control = self.actor("coordinator", ["operator", "importer", "relay"])
        self.verifier = self.actor("verifier", ["verify"])

    def create(self, name, **options):
        classes = {"kinds": sorted(KINDS), "text": sorted(KINDS), "binary": ["result"]}
        params = {"name": name, "retentionMs": 7 * DAY, "quota": 16 << 20, "classes": classes, **options}
        return self.do(self.admin, "createVault", **params)

    def open(self, key):
        b = Broker(self.project, Path(key).read_text(), clock=lambda: self.time)
        self.addCleanup(b.close)
        b.keyFile = key
        return b

    def actor(self, actor, roles, scope=None, audience="project", session=None, host="codex", child=""):
        sid = self.do(
            self.admin,
            "bind",
            actor=actor,
            session=session or uid(),
            host=host,
            child=child,
            expires=self.until,
            scope=SCOPE if scope is None else scope,
        )["sid"]
        key = self.do(
            self.admin,
            "grant",
            sid=sid,
            roles=roles,
            expires=self.until,
            destination="host",
            audience=audience,
        )
        client = self.open(key["credentialFile"])
        client.sid = sid
        client.gid = key["id"]
        return client

    def call(self, client, op, retry=None, view=None, **params):
        return client.call(
            {"op": op, "requestId": retry or uid(), "schema": SCHEMA, "params": params, "view": view}
        )

    def do(self, client, op, **params):
        response = self.call(client, op, **params)
        return response.get("receipt", response.get("items"))

    def fails(self, code, client, op, **params):
        with self.assertRaisesRegex(Fault, "^" + code + "$"):
            self.call(client, op, **params)

    def capture(self, text, **params):
        return self.do(self.a, "capture", kind="result", native=uid(), payload=payload(text), **params)[
            "ref"
        ]

    def setup_task(self, name="invoices", owner="bob", **params):
        return self.do(
            self.control,
            "assign",
            task=name,
            owner=owner,
            modules=["invoice"],
            lease=self.until,
            generation=0,
            **params
        )


class ReaderTests(Fixture):
    def test_child_unassigned_session_and_long_trial(self):
        parent = self.actor("worker", ["capture", "report"], session="worker-run", scope={})
        child = self.actor("worker", ["capture"], session="worker-run", child="helper", scope={})
        self.fails(
            "UNAUTHENTICATED",
            child,
            "capture",
            kind="start",
            native="first",
            nativeHost="codex",
            nativeSession="worker-run",
        )
        self.do(
            child,
            "capture",
            kind="start",
            native="first",
            nativeHost="codex",
            nativeSession="worker-run",
            child="helper",
        )
        proposal = self.do(parent, "capture", kind="proposal", native="first", action="a")
        self.do(parent, "ground", action=proposal["actionRef"], grounding={"status": "unknown"})
        self.do(child, "capture", kind="gap", native="crash", reason="interrupted")
        sessions = self.do(self.b, "sessions", actor="worker")
        self.assertEqual(len(sessions), 2)
        self.assertEqual({s["child"]: s["coverage"] for s in sessions}, {True: "partial", False: "open"})
        self.assertTrue(all(s["task"] is None for s in sessions))
        self.assertEqual(self.call(self.b, "coverage")["missingGrounding"], 0)
        self.until = self.time + 90 * DAY
        self.create("long", retentionMs=90 * DAY)
        author = self.actor("worker", ["capture"], audience="long")
        successor = self.actor("successor", ["read"], audience="long", host="claude")
        self.do(author, "capture", kind="result", native="retained", payload=payload("retained result"))
        self.time += 32 * DAY
        self.assertEqual(self.do(successor, "search", terms=["retained"])[0]["text"], "retained result")

    def test_unicode_and_arbitrary_spans(self):
        text = "a" * (PAGE - 1) + "€e\u0301😀"
        data = text.encode()
        ref = self.capture(text)

        def read(lo, hi, encoding="text"):
            return self.do(self.b, "read", ref=ref, lo=lo, hi=hi, encoding=encoding)[0]["data"]

        split = PAGE - 1
        for lo, hi in [
            (split, split + 1),
            (PAGE, PAGE),
            (split + 3, split + 4),
            (split + 4, split + 4),
            (split + 7, len(data)),
            (split + 5, split + 8),
        ]:
            self.fails("BYTE_BOUNDARY", self.b, "read", ref=ref, lo=lo, hi=hi, encoding="text")
        self.assertEqual(read(split, len(data)), "€e\u0301😀")
        self.assertEqual(read(split + 3, split + 3), "")
        self.assertEqual(
            b"".join(base64.b64decode(read(a, c, "base64")) for a, c in [(0, PAGE), (PAGE, len(data))]),
            data,
        )
        for raw in [b"", b"\0\xff\0", b"\0"]:
            receipt = self.do(
                self.a,
                "capture",
                kind="result",
                native=uid(),
                payload={"encoding": "base64", "value": base64.b64encode(raw).decode()},
            )
            item = self.do(self.b, "read", ref=receipt["ref"])[0]
            self.assertEqual(base64.b64decode(item["data"]), raw)
            self.assertEqual(item["digest"], digest(raw))
        self.fails("LIMIT", self.a, "read", ref=ref, lo=0, hi=len(data))
        self.fails("INVALID", self.a, "read", ref=ref, lo=3, hi=1)

    def test_resumption_and_retry_collision(self):
        self.fails("RESYNC", self.a, "capture", kind="proposal", action="x", position=3, native="k")
        params = {"kind": "proposal", "native": "k", "position": 1, "action": "x", "retry": "r1"}
        first = self.do(self.a, "capture", **params)
        self.assertEqual(first, self.do(self.open(self.a.keyFile), "capture", **params))
        self.fails("KEY_REUSED", self.a, "capture", **{**params, "action": "x1"})
        self.fails("KEY_REUSED", self.a, "capture", **{**params, "retry": "r2", "action": "x1"})
        self.do(
            self.a, "capture", kind="gap", native="missing", position=2, through=4, reason="interrupted"
        )
        self.fails("RESYNC", self.a, "capture", kind="denied", native="k2", position=4)
        self.do(self.a, "capture", kind="denied", native="k2", position=5)
        self.do(self.a, "sealStream", native="fin")
        self.fails("FENCED", self.a, "capture", kind="start", native="next")
        self.assertEqual(self.call(self.b, "coverage")["missingGrounding"], 1)
        self.assertEqual(self.do(self.b, "sessions")[0]["coverage"], "partial")

    def test_discovery_worker_and_release(self):
        refs = [self.capture("invoice " + str(i), turn="investigation") for i in range(3)]
        start = self.call(self.b, "search", terms=["invoice"], limit=1)
        self.capture("invoice new", turn="next")
        next_page = self.call(self.b, "search", terms=["invoice"], limit=1, cursor=start["next"])
        self.assertEqual(next_page["view"], start["view"])
        self.assertNotEqual(start["items"][0]["ref"], next_page["items"][0]["ref"])
        self.fails("STALE_VIEW", self.a, "search", terms=["invoice"], limit=1, cursor=start["next"])
        self.fails("STALE_VIEW", self.b, "search", terms=["new"], limit=1, cursor=start["next"])
        selected = self.call(self.b, "select", view=start["view"])["selection"]
        result = self.do(self.b, "query", selection=selected, sql="SELECT count(*) AS n FROM events")
        self.assertEqual(result, [{"n": 3}])
        self.assertEqual(len(self.do(self.b, "describe")), 9)
        for sql in [
            "SELECT * FROM sqlite_master",
            "SELECT * FROM events; DROP TABLE events",
            "SELECT random() FROM events",
            "WITH RECURSIVE a AS (SELECT 1) SELECT * FROM a",
            "SELECT * FROM events WHERE text LIKE ?",
            "SELECT * FROM pragma_table_info(?)",
            "SELECT rowid FROM events",
            "ATTACH DATABASE ? AS other",
            "SELECT * FROM events LIMIT 51",
            "select group_concat(text) from events",
        ]:
            self.fails("QUERY_REJECTED", self.b, "query", sql=sql)
        self.do(self.a, "withdraw", ref=refs[1])
        self.fails("STALE_VIEW", self.b, "search", terms=["invoice"], limit=1, cursor=start["next"])
        self.fails("UNAVAILABLE", self.b, "read", ref=refs[1])
        self.assertEqual(len(self.do(self.b, "search", terms=["invoice"])), 3)
        self.do(self.admin, "revoke", grant=self.b.gid)
        self.fails("UNAUTHENTICATED", self.b, "search", terms=["invoice"])

    def test_masks_and_distinct_permissions(self):
        self.create(
            "personal", owner="alice", standing={"destination": "project", "kinds": ["test_result"]}
        )
        private = self.actor("alice", ["capture", "witness", "read", "owner"], audience="personal")
        a = self.do(private, "capture", kind="result", payload=payload("private invoice"), native="a")
        self.fails("UNAVAILABLE", self.b, "read", ref=a["ref"])
        self.assertEqual([], self.do(self.b, "search", terms=["invoice"]))
        self.assertEqual([], self.do(self.b, "sessions"))
        c = self.do(
            private,
            "capture",
            kind="test_result",
            payload=payload("shared invoice"),
            native="b",
            result="failed",
        )
        self.assertNotEqual(c["ref"], c["published"])
        self.assertEqual(self.do(self.b, "search", terms=["invoice"])[0]["ref"], c["published"])
        self.do(private, "withdraw", ref=c["ref"])
        self.fails("UNAVAILABLE", self.b, "read", ref=c["published"])
        self.fails("UNAVAILABLE", self.b, "read", ref=c["ref"])
        self.fails(
            "UNAVAILABLE",
            private,
            "capture",
            kind="test_result",
            payload=payload("shared invoice"),
            native="b",
            result="failed",
        )
        self.fails("UNSUPPORTED", self.b, "capture", kind="test_result", native=uid(), result="passed")
        self.fails("INVALID", self.b, "capture", kind="result", native=uid(), actor="alice")
        self.fails(
            "UNAUTHENTICATED", self.a, "capture", kind="result", native=uid(), nativeSession="elsewhere"
        )
        self.fails(
            "INVALID", self.a, "capture", kind="result", native=uid(), payload=payload("secret=forbidden")
        )
        for text in [
            '{"data":{"token":"private"}}',
            "Authorization: hidden",
            "Decision context for module n",
            base64.b64encode(b"token: credentials").decode(),
            "a" * PAGE + "Token: redacted",
        ]:
            self.fails("INVALID", self.a, "capture", kind="result", native=uid(), payload=payload(text))

    def test_target_specific_declarations_and_correction(self):
        self.project["mapping"] = {
            "modules": [{"module": "invoice"}],
            "targets": [
                {"path": "src/a", "modules": ["invoice", "service"]},
                {"path": "src/b", "modules": ["service"]},
            ],
        }
        params = {"action": "work", "native": "a", "targets": ["src/a", "src/b"]}
        decl = {
            "status": "cited",
            "sources": [
                {"resource": "doc/a", "target": "src/a", "property": "units"},
                {"resource": "doc/a", "target": "src/b", "property": "units"},
                {"resource": "doc/b", "property": "unknown"},
            ],
        }
        first = self.do(self.a, "propose", grounding=decl, **params)
        self.do(self.a, "capture", kind="denied", native="a-deny", action="work")
        rows = self.do(self.b, "sources", resource="doc/a")
        self.assertEqual(len(rows), 2)
        self.assertEqual({r["result"] for r in rows}, {"denied"})
        self.assertIsNone(self.do(self.b, "sources", resource="doc/b")[0]["module_ref"])
        self.assertEqual(len(self.do(self.b, "sources", module=rows[0]["module_ref"])), 1)
        self.fails("UNAVAILABLE", self.b, "ground", action="work", grounding={"status": "none"})
        self.fails("FENCED", self.a, "ground", action="work", grounding={"status": "none"})
        replacement = self.do(
            self.a, "ground", action="work", grounding={"status": "none"}, supersedes=first["ref"]
        )
        self.assertEqual(self.do(self.b, "sources", resource="doc/a"), [])
        self.assertEqual(
            self.do(self.b, "query", sql="SELECT grounding_status, result FROM actions"),
            [{"grounding_status": "none", "result": "denied"}],
        )
        self.fails("INVALID", self.a, "propose", grounding={"status": "cited", "sources": []}, **params)
        self.do(self.a, "withdraw", ref=replacement["ref"])
        self.assertEqual(self.do(self.b, "sources", resource="doc/a"), [])


class ReviewTests(Fixture):
    def test_counterproposal_and_answer_remain_in_the_affected_task(self):
        self.setup_task()
        self.do(self.control, "assign", task="source", owner="alice", modules=["currency"], generation=0)
        delta = self.do(self.a, "change", summary="Conversion", originTask="source", extra=["invoices"])
        opening = delta["contacts"][0]
        exchange = opening["exchange"]
        response = self.do(
            self.b, "reply", request=opening["request"], body="Dispute", question="What is pinned?"
        )
        pending = self.b.one("SELECT modules FROM requests WHERE id=?", response["followup"]["request"])
        self.assertEqual(decode(pending["modules"]), ["currency"])
        self.do(self.a, "reply", request=response["followup"]["request"], body="C2")
        proposal = self.do(
            self.a, "proposeTerms", exchange=exchange, terms="Use integer", work="Importer", check="Totals"
        )
        self.fails("UNAVAILABLE", self.a, "acceptTerms", exchange=exchange, proposal=proposal["proposal"])
        revision = self.do(
            self.b,
            "proposeTerms",
            exchange=exchange,
            terms="Use decimal",
            work="Both adapters",
            check="Rounding",
            supersedes=proposal["proposal"],
        )
        self.fails("UNAVAILABLE", self.b, "acceptTerms", exchange=exchange, proposal=proposal["proposal"])
        self.fails(
            "UNRESOLVED",
            self.b,
            "reportResult",
            exchange=exchange,
            proposal=revision["proposal"],
            outcome="Done",
            evidence="summary",
        )
        answer = self.do(self.a, "acceptTerms", exchange=exchange, proposal=revision["proposal"])
        self.assertEqual(answer["terms"]["terms"], "Use decimal")
        self.assertEqual(self.do(self.b, "inbox"), [])
        self.assertEqual(self.do(self.a, "inbox"), [])
        for who in (self.a, self.b):
            self.do(
                who,
                "reportResult",
                exchange=exchange,
                proposal=revision["proposal"],
                outcome="Submitted",
                evidence="fixture-" + who.actor,
            )
        channel = self.call(self.b, "channel", exchange=exchange)
        self.assertEqual(channel["items"], self.do(self.a, "channel", exchange=exchange))
        self.assertEqual({row["task"] for row in channel["items"]}, {"invoices"})
        self.assertEqual(channel["effect"], "unverified")
        self.assertEqual(channel["status"], "agreed")
        self.assertEqual(
            {row["author"] for row in channel["items"] if row["kind"] == "result"}, {"alice", "bob"}
        )

    def test_possible_indirect_reminders_and_reassignment(self):
        self.setup_task()
        self.setup_task("renderer", "alice", upstream=["invoices"])
        self.setup_task("control", "coordinator")
        self.do(
            self.b, "xref", task="invoices", family="units", property="opened", edition="c2", basis="opened"
        )
        params = {"family": "units", "summary": "decimal", "retry": "once"}
        change = self.do(self.a, "change", **params)
        self.assertEqual(change, self.do(self.a, "change", **params))
        self.assertEqual([r["task"] for r in change["contacts"]], ["invoices", "renderer"])
        ex = change["contacts"][0]
        self.assertEqual(ex["classification"], "possible")
        self.assertTrue(change["contacts"][1]["selfCheck"])
        self.assertEqual([r["tick"] for r in self.do(self.b, "inbox")], [0])
        posted = self.do(self.a, "contact", exchange=ex["exchange"], body="Please check")
        self.assertEqual(posted["request"], ex["request"])
        self.assertEqual(self.do(self.b, "channel", exchange=ex["exchange"])[0]["author"], "workspace")
        self.fails("UNAVAILABLE", self.a, "reply", request=ex["request"], body="Seen")
        for delta in (30000, 30000):
            self.time += delta
            self.do(self.control, "tick")
        self.assertEqual([r["tick"] for r in self.do(self.b, "inbox")], [0, 1, 2])
        self.time += 5000
        follow = self.do(self.b, "reply", request=ex["request"], body="Seen", question="Keep c2?")[
            "followup"
        ]
        self.time += 25000
        self.do(self.control, "tick")
        self.assertFalse(self.do(self.b, "inbox"))
        self.assertIn(follow["request"], [x["request"] for x in self.do(self.a, "inbox")])
        self.do(self.a, "reply", request=follow["request"], body="Yes")
        second = self.do(
            self.a, "contact", exchange=ex["exchange"], body="What about Friday?", newQuestion=True
        )
        self.do(
            self.control, "assign", task="invoices", owner="verifier", generation=1, modules=["invoice"]
        )
        self.fails("UNAVAILABLE", self.b, "reply", request=second["request"], body="Old reader")
        pending = self.do(self.control, "outstanding", task="invoices")
        self.assertEqual(pending[0]["target"], "verifier")
        self.time += 200000
        self.do(self.control, "tick")
        self.assertTrue(self.do(self.control, "outstanding", task="invoices")[0]["timedOut"])

    def test_missing_route_and_recovery(self):
        self.setup_task(routed=False, assumptions=["currency"])
        notice = self.do(self.a, "change", summary="Changed rounding", assumptions=["currency"])
        first = notice["contacts"][0]
        self.assertEqual(first["route"], "queued")
        self.assertEqual(self.do(self.b, "inbox"), [])
        self.fails("UNAVAILABLE", self.b, "channel", exchange=first["exchange"])
        self.do(self.control, "setRoute", task="invoices", enabled=True)
        self.assertEqual(self.do(self.open(self.b.keyFile), "inbox")[0]["request"], first["request"])


class RegistryTests(Fixture):
    def setUp(self):
        super().setUp()
        self.do(self.admin, "configure", features=FEATURES + ["registry"])
        self.setup_task(families=["currency", "invoice"])
        for family in ("currency", "invoice"):
            self.do(self.control, "family", family=family, owner="alice", suite="json-fields.v1")
        self.publish("currency", "c2", 0)
        self.publish("invoice", "i4", 0, {"currency": "c2"})
        for request in self.do(self.b, "inbox"):
            self.close_request(request)
        self.sealed = self.do(self.b, "seal", work="invoices", roots=[{"family": "invoice", "serial": 1}])
        self.run = self.sealed["run"]
        current = self.do(self.b, "adopt", run=self.run, generation=0)
        self.active = {"run": self.run, "attempt": current["attempt"], "manifest": self.sealed["digest"]}
        self.reads = {p["edition"]: p["digest"] for p in self.sealed["manifest"]["pins"]}
        self.do(self.b, "attestConsumption", **self.active, observed=self.reads)
        (self.checkout / "answer.json").write_text('{"currency":1250,"invoice":1250}')

    def publish(self, family, edition, serial, deps=None):
        self.do(
            self.a,
            "stageEdition",
            family=family,
            edition=edition,
            text="Use " + edition,
            semantics="amount",
            vectors={family: 1250},
            dependencies=deps or {},
        )
        return self.do(
            self.a,
            "publish",
            family=family,
            edition=edition,
            expectedSerial=serial,
            summary="Release " + edition,
        )

    def close_request(self, r):
        self.do(self.b, "reply", request=r["request"], body="Checked")
        self.do(
            self.b, "disposition", exchange=r["exchange"], decision="keep", reason="Compatible confirmed"
        )

    def verify(self):
        return self.do(
            self.verifier,
            "verifyOutput",
            **self.active,
            path="answer.json",
            reads=self.reads,
            governance="checked",
            impacts=[]
        )["proof"]

    def test_conditional_acceptance_and_late_withdrawal(self):
        proof = self.verify()
        self.assertIn("acceptance", self.do(self.b, "commitAcceptance", proof=proof, **self.active))
        self.fails("MIXED_PINS", self.b, "attestConsumption", **self.active, observed={"c2": "bad"})
        proof = self.verify()
        self.do(
            self.a,
            "control",
            family="currency",
            edition="c2",
            kind="withdraw",
            expectedSerial=1,
            summary="Incorrect",
        )
        self.fails("WITHDRAWN", self.b, "commitAcceptance", proof=proof, **self.active)
        self.assertEqual(self.do(self.b, "manifest", run=self.run)[0]["manifest"], self.sealed["manifest"])

    def test_advance_warning_then_an_independent_drift_check(self):
        self.do(
            self.a,
            "stageEdition",
            family="currency",
            edition="c3",
            text="New decimal",
            semantics="units",
            vectors={"amount": 1250},
        )
        delta = dict(family="currency", edition="c3", expectedSerial=1, summary="Advance warning")
        warning = self.do(self.a, "proposeChange", **delta)
        self.time += 5000
        published = self.do(self.a, "publish", **delta, proposal=warning["change"])
        self.assertEqual(published["change"], warning["change"])
        self.assertEqual(len(self.do(self.b, "inbox")), 1)
        self.do(self.b, "checkReferences", work="invoices")
        self.assertEqual(len(self.do(self.b, "inbox")), 1)
        self.do(
            self.control,
            "family",
            family="source",
            owner="alice",
            suite="json-fields.v1",
            watch="answer.json",
        )
        self.do(
            self.b, "xref", task="invoices", family="source", property="input", edition="s1", basis="opened"
        )
        (self.checkout / "answer.json").write_text("modified off-path")
        first = self.do(self.b, "checkReferences", work="invoices")["references"]
        second = self.do(self.b, "checkReferences", work="invoices")["references"]
        self.assertTrue(first[-1]["drift"])
        self.assertEqual(first[-1]["drift"], second[-1]["drift"])
        self.assertEqual(len(self.do(self.b, "inbox")), 2)

    def test_attempt_change_bad_output_and_detached_verifier(self):
        proof = self.verify()
        (self.checkout / "answer.json").write_text('{"currency":12.5,"invoice":1250}')
        self.fails("FENCED", self.b, "commitAcceptance", proof=proof, **self.active)
        self.fails(
            "UNVERIFIED",
            self.verifier,
            "verifyOutput",
            **self.active,
            path="answer.json",
            reads=self.reads,
            governance="checked",
            impacts=[]
        )
        (self.checkout / "answer.json").write_text('{"currency":1250,"invoice":1250}')
        self.do(self.admin, "detach", sid=self.verifier.sid)
        self.fails("UNAVAILABLE", self.b, "commitAcceptance", proof=proof, **self.active)
        self.do(self.b, "adopt", run=self.run, generation=1, restart=True)
        self.fails("FENCED", self.b, "commitAcceptance", proof=proof, **self.active)

    def test_publication_keeps_pins_and_conflict_requires_successor(self):
        proof = self.verify()
        change = self.publish("currency", "c3", 1)
        self.assertEqual(change["contacts"][0]["classification"], "confirmed")
        self.fails(
            "HEAD_MOVED",
            self.a,
            "publish",
            family="currency",
            edition="c3",
            expectedSerial=1,
            summary="stale",
        )
        self.fails("UNRESOLVED", self.b, "commitAcceptance", proof=proof, **self.active)
        comparison = self.do(self.b, "checkReferences", work="invoices")["references"]
        self.assertTrue(any(r["loaded"] == "c2" and r["available"] == "c3" for r in comparison))
        self.assertEqual(len(self.do(self.b, "inbox")), 1)
        self.close_request(change["contacts"][0])
        self.fails("FENCED", self.b, "commitAcceptance", proof=proof, **self.active)
        self.fails(
            "MIXED_PINS",
            self.b,
            "seal",
            work="invoices",
            parent=self.run,
            roots=[{"family": "invoice", "edition": "i4"}, {"family": "currency", "edition": "c3"}],
        )
        self.publish("invoice", "i5", 1, {"currency": "c3"})
        next_run = self.do(
            self.b, "seal", work="invoices", parent=self.run, roots=[{"family": "invoice", "serial": 2}]
        )
        adopted = self.do(self.b, "adopt", run=next_run["run"], generation=1)
        self.assertEqual(adopted["recheck"], ["currency", "invoice"])
        self.fails("FENCED", self.b, "adopt", run=next_run["run"], generation=1)
        self.fails("FENCED", self.b, "attestConsumption", **self.active, observed=self.reads)


if __name__ == "__main__":
    unittest.main(verbosity=2)
