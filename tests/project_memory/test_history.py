import base64
import contextlib
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
from unittest.mock import patch

from project_memory.authority import admin
from project_memory.broker import Broker
from project_memory.host import ObservationSource, queue_uncertain
from project_memory.validation import Fault, decode
from support import Case


class History(Case):
    def test_failed_connection_spools_only_opaque_receipt_and_reconciles_unknown_positions(self):
        admin(self.state, "policy", {**self.policy, "enabled": self.features + ["pending"]})
        actor = self.writer()
        self.call(actor, "capture", kind="start", nonce="lost-reply")
        profile = self.state / "observer.json"
        profile.write_text(json.dumps(actor))
        profile.chmod(0o600)
        queue_uncertain(profile, "lost-reply")
        host = ObservationSource(profile, profile)
        marker = "sensor-confidential-synthetic"
        incident = host.emit("message", "offline-canary", text=marker)
        self.assertTrue(incident["pending"])
        queue_uncertain(profile, "offline-canary")
        for path in self.state.glob("*"):
            self.assertNotIn(marker.encode(), path.read_bytes())
            self.assertNotIn(b"offline-canary", path.read_bytes())
        self.rejects("INCOMPLETE", actor, "capture", kind="end")
        result = self.call(actor, "reconcile")
        self.assertEqual((2, 1), (result["reconciled"], result["gaps"]))
        self.assertEqual(0, self.call(actor, "reconcile")["gaps"])
        self.call(actor, "capture", kind="end")
        self.assertEqual("partial", self.call(actor, "sessions")["items"][0]["coverage"])

    def test_no_handoff_standing_grant_and_reverse_withdrawal(self):
        a = self.writer(standing=["start", "test_result", "end"])
        bob = self.grant("bob", "reader", projectRead=True)
        private_reader = self.grant("else", "reader")
        self.call(a, "capture", kind="start")
        result = self.call(
            a,
            "capture",
            kind="test_result",
            action="diagnosis",
            result="failure",
            text="invoice units were wrong",
        )
        public = self.call(bob, "search", audience="project", terms=["invoice"])["items"]
        self.assertEqual(len(public), 1)
        self.assertNotEqual(result["ref"], public[0]["ref"])
        self.assertNotIn(result["ref"], json.dumps(public))
        self.rejects("UNAVAILABLE", bob, "read", ref=result["ref"], audience="project")
        self.rejects("UNAUTHENTICATED", private_reader, "sessions", audience="project")
        for i in range(4):
            self.call(a, "capture", kind="message", text="hidden invoice note")
        self.assertEqual(public, self.call(bob, "search", audience="project", terms=["invoice"])["items"])
        self.call(a, "capture", kind="end")
        self.broker = Broker(self.state, lambda: self.now)
        observed = self.call(bob, "sessions", audience="project")["items"]
        self.assertEqual(observed[0]["coverage"], "closed")
        self.call(a, "withdraw", ref=result["ref"])
        self.rejects("UNAVAILABLE", bob, "read", audience="project", ref=public[0]["ref"])
        self.assertEqual([], self.call(bob, "search", audience="project", terms=["invoice"])["items"])

    def test_exact_utf8_empty_nontext_split_and_chunk_digest(self):
        a = self.writer()
        blob = b"\0\xff" + os.urandom(65540)
        saved = self.call(a, "capture", kind="binary", base64=base64.b64encode(blob).decode())
        slices = [
            self.call(a, "read", ref=saved["ref"], lo=lo, hi=hi)["items"][0]
            for lo, hi in [(0, 65536), (65536, len(blob))]
        ]
        self.assertEqual(b"".join(base64.b64decode(s["value"]) for s in slices), blob)
        self.assertEqual(hashlib.sha256(blob).hexdigest(), slices[0]["digest"])
        self.rejects("BYTE_BOUNDARY", a, "read", ref=saved["ref"], encoding="text")
        for value in ["", "🍊 cents"]:
            ref = self.call(a, "capture", kind="message", text=value)["ref"]
            empty = self.call(a, "read", ref=ref, lo=0, hi=0)["items"][0]
            self.assertEqual("", empty["value"])
            self.assertEqual(len(value.encode()), empty["nbytes"])
            if value:
                self.rejects("BYTE_BOUNDARY", a, "read", ref=ref, lo=1, hi=1, encoding="text")
        path = next(x for x in self.state.glob("*.db") if x.name != "control.db")
        with contextlib.closing(sqlite3.connect(path)) as tamper, tamper:
            tamper.execute("UPDATE chunks SET body=x'00' WHERE part=1")
        self.rejects("INCOMPLETE", a, "read", ref=saved["ref"])

    def test_unauthorized_fields_and_classification_before_storage(self):
        a = self.writer()
        marker = "SYNTHETIC-DENIED-TEXT"
        refused = [
            "x " * 32766 + "secret=" + marker,
            '{"nested":{"value":"' + marker + '"}}',
            "https://example.test?token=" + marker,
            "/private/tmp/" + marker,
            "D-0010 " + marker,
            "Authorization: Bearer " + marker,
            "\\u0020" + marker,
        ]
        for sample in refused:
            receipt = self.call(a, "capture", kind="message", text=sample)
            self.assertEqual(receipt["fidelity"], "withheld")
            self.rejects("INCOMPLETE", a, "read", ref=receipt["ref"])
        self.rejects("INVALID", a, "capture", kind="message", data={"key": marker})
        self.rejects("INVALID", a, "capture", kind="message", principal=marker)
        self.rejects("INVALID", a, "capture", kind="message", text={"unexpected": marker})
        for path in self.state.glob("*"):
            self.assertNotIn(marker.encode(), path.read_bytes())
        with self.assertRaises(Fault):
            decode(b'{"op":"read","op":"capture"}')

    def test_nonce_conflict_gap_resync_suppression_and_rollback_controls(self):
        a = self.writer()
        row = dict(kind="message", position=1, sourceKey="host-8", nonce="first", text="sealed")
        r = self.call(a, "capture", **row)
        self.assertEqual(r["ref"], self.call(a, "capture", **row)["ref"])
        self.rejects("KEY_REUSED", a, "capture", **{**row, "text": "different"})
        self.rejects("RESYNC", a, "capture", kind="message", position=3, text="later")
        self.call(a, "capture", kind="gap", position=2, count=8)
        self.assertEqual(self.call(a, "capture", kind="message", text="later")["position"], 10)
        self.call(a, "suppress", kind="message", sourceKey="future")
        self.rejects("UNAVAILABLE", a, "capture", kind="message", sourceKey="future", text="hidden")
        self.assertEqual("partial", self.call(a, "coverage")["items"][0]["state"])

        def used(x):
            with contextlib.closing(sqlite3.connect(x)) as db:
                return db.execute("SELECT count(*) FROM events").fetchone()[0]

        path = next(x for x in self.state.glob("*.db") if x.name != "control.db" and used(x))
        backup = self.base / "old"
        shutil.copyfile(path, backup)
        self.call(a, "withdraw", ref=r["ref"])
        self.rejects("UNAVAILABLE", a, "capture", **row)
        shutil.copyfile(backup, path)
        self.rejects("FENCED", a, "read", ref=r["ref"])

    def test_frozen_page_expiry_policy_and_revocation(self):
        a = self.writer()
        for n in range(6):
            self.call(a, "capture", kind="message", text=f"seed {n}", ttlMs=1200)
        params = dict(terms=["seed"], limit=2)
        page = self.call(a, "search", **params)
        self.call(a, "capture", kind="message", text="seed seven")
        cont = self.call(a, "search", **params, cursor=page["next"])
        self.assertEqual(2, len(cont["items"]))
        self.assertEqual(cont["view"], page["view"])
        self.assertNotIn("seven", json.dumps(cont))
        self.rejects("STALE_VIEW", a, "search", cursor=cont["next"], terms=["wrong"], limit=2)
        self.now += 1300
        self.rejects("STALE_VIEW", a, "search", **params, cursor=cont["next"])
        self.assertEqual(1, len(self.call(a, "search", terms=["seed"])["items"]))
        admin(self.state, "policy", {"enabled": []})
        self.rejects("UNSUPPORTED", a, "capture", kind="message", text="cannot write now")
        self.rejects("UNSUPPORTED", a, "query", sql="SELECT count(*) FROM events")
        admin(self.state, "revoke", {"grant": a["grant"]})
        self.rejects("UNAUTHENTICATED", a, "sessions")

    def test_sql_window_and_negative_controls(self):
        a = self.writer()
        for j in range(3):
            self.call(
                a,
                "capture",
                kind="test_result",
                action="a" + str(j),
                turn="same",
                result="failure",
                text=f"Invoice trial {j}",
            )
        sql = (
            "SELECT e.ref, e.text FROM events AS e JOIN sessions AS s ON s.session_ref=e.session_ref "
            "WHERE e.kind=? ORDER BY e.ordinal LIMIT 25"
        )
        data = self.call(a, "query", sql=sql, bindings=["test_result"])["items"]
        self.assertEqual(len(data), 3)
        self.assertEqual("Invoice trial 0", data[0]["text"])
        selection = self.call(a, "select", terms=["trial 1"])["selection"]
        self.assertEqual(
            1, len(self.call(a, "query", sql=sql, bindings=["test_result"], selection=selection)["items"])
        )
        for q in (
            "ATTACH DATABASE 'dummy' AS other",
            "SELECT load_extension(?) FROM events",
            "SELECT sqlite_version() FROM events",
            "PRAGMA table_list",
            "SELECT * FROM sqlite_schema",
            "SELECT text FROM events; DELETE FROM events",
            "SELECT randomblob(10000000) FROM events",
            "SELECT rowid FROM sessions",
            "SELECT * FROM docs",
            "SELECT * FROM json_each(?)",
            "WITH c AS (SELECT * FROM events) SELECT * FROM c",
        ):
            self.rejects("QUERY_REJECTED", a, "query", sql=q)
        self.assertEqual(3, len(self.call(a, "search", terms=["invoice"])["items"]))

    def test_invalid_bindings_are_not_a_worker_outage(self):
        a = self.writer()
        self.call(a, "capture", kind="message", text="invoice")
        sql = "SELECT count(*) AS n FROM events"
        for bindings in (None, 1, True, "", {}, {"name": 1}, [True], [[]], [0] * 33):
            with self.subTest(bindings=bindings):
                self.rejects("QUERY_REJECTED", a, "query", sql=sql, bindings=bindings)
        # Shape errors do not depend on whether a saved selection is still available.
        self.rejects("QUERY_REJECTED", a, "query", sql=sql, bindings=None, selection="expired")
        self.assertEqual(self.call(a, "query", sql=sql, bindings=[])["items"], [{"n": 1}])

    def test_query_timeout_does_not_reject_the_statement_or_retry(self):
        a = self.writer()
        self.call(a, "capture", kind="message", text="invoice")
        sql = "SELECT count(*) AS n FROM events"
        self.assertEqual(self.call(a, "query", sql=sql)["items"], [{"n": 1}])
        run = subprocess.run
        attempts = []

        def stall_worker(args, **kwargs):
            if not args[-1].endswith("query_worker.py"):
                return run(args, **kwargs)
            attempts.append(kwargs["timeout"])
            raise subprocess.TimeoutExpired(args, kwargs["timeout"], output=b'[{"n": 0}]')

        with patch("project_memory.views.subprocess.run", side_effect=stall_worker):
            self.rejects("BUSY", a, "query", sql=sql)
            self.assertEqual(1, len(self.call(a, "search", terms=["invoice"])["items"]))
        self.assertEqual([0.5], attempts)
        self.rejects("QUERY_REJECTED", a, "query", sql="SELECT unknown_function(ordinal) FROM events")
        self.assertEqual(self.call(a, "query", sql=sql)["items"], [{"n": 1}])

    def test_query_budget_interruptions_discard_aggregate(self):
        a = self.writer()
        # The four joins reach the instruction budget with a small input.
        for _ in range(18):
            self.call(a, "capture", kind="start")
        run = subprocess.run
        sql = "SELECT count(*) AS n FROM events a JOIN events b JOIN events c JOIN events d JOIN events e"
        for clock, expected in (("iter([0, 1]).__next__", "BUSY"), ("lambda: 0", "LIMIT")):
            # Only replace the clock in the disposable process. SQLite still
            # interrupts the real statement through its progress callback.
            def worker_clock(args, **kwargs):
                if args[-1].endswith("query_worker.py"):
                    code = (
                        "import runpy, sys, time\n"
                        f"time.process_time = {clock}\n"
                        "runpy.run_path(sys.argv[1], run_name='__main__')"
                    )
                    args = [*args[:-1], "-c", code, args[-1]]
                return run(args, **kwargs)

            with self.subTest(expected), patch("project_memory.views.subprocess.run", side_effect=worker_clock):
                self.rejects(expected, a, "query", sql=sql)
        self.assertEqual(self.call(a, "query", sql="SELECT count(*) AS n FROM events")["items"], [{"n": 18}])

    def test_different_host_child_and_worktree(self):
        # Each grant fixes a different source namespace even with a repeated native ID.
        for opts in ({"host": "codex"}, {"host": "claude"}, {"host": "claude", "child": "c"}):
            grant = self.writer(**opts)
            self.call(grant, "capture", kind="start", sourceKey="same", nonce="same")
        self.assertEqual(3, len(self.call(grant, "sessions")["items"]))
        other = self.base / "different"
        other.mkdir()
        self.rejects("FENCED", {**grant, "tree": str(other)}, "sessions")
        old = self.root.with_name("moved")
        self.root.rename(old)
        self.root.mkdir()
        self.rejects("FENCED", grant, "sessions")

    def test_bounded_quota_and_unknown_calls(self):
        admin(self.state, "policy", {**self.policy, "bytes": 10})
        a = self.writer()
        self.call(a, "capture", kind="proposal", action="a", call="cc", targets=[])
        self.call(a, "capture", kind="timeout", action="a", call="cc")
        row = self.call(a, "capture", kind="message", text="a very long result")
        self.assertEqual("quota", row["fidelity"])
        self.assertEqual("unknown", self.call(a, "actions")["items"][0]["result"])
        sid = self.call(a, "sessions")["items"][0]["session_ref"]
        self.assertTrue(self.call(a, "turns", session=sid)["items"][0]["incompleteCalls"])
        self.assertEqual(1, self.call(a, "coverage")["coverage"]["unreportedActions"])

    def test_private_withdrawal_cannot_change_shared_cut(self):
        a = self.writer(standing=["test_result"])
        b = self.grant("bob", "reader", projectRead=True)
        for i in range(3):
            self.call(a, "capture", kind="test_result", action="x" + str(i), result="failure", text="error")
        args = dict(audience="project", terms=["error"], limit=1)
        page = self.call(b, "search", **args)
        private = self.call(a, "capture", kind="message", text="private")
        self.call(a, "withdraw", ref=private["ref"])
        follow = self.call(b, "search", **args, cursor=page["next"])
        self.assertEqual(follow["view"], page["view"])

    def test_structured_payload_requires_approval_even_without_text(self):
        a = self.writer()
        fact = dict(subject="check", predicate="state", value="failed")
        ref = self.call(a, "capture", kind="measurement", family="sensor", fact=fact)["ref"]
        narrow = self.grant("alice", "custodian", classes=["measurement"])
        self.rejects("UNAVAILABLE", narrow, "release", ref=ref)
        with self.assertRaisesRegex(Fault, "UNAUTHENTICATED"):
            self.grant("agent", "executor", destination="model")

    def test_importer_cut_is_fenced_and_rejects_holes_and_changed_replays(self):
        admin(
            self.state,
            "policy",
            {
                **self.policy,
                "enabled": ["capture", "journal", "sql"],
                "startAfter": 9,
                "sourceEpoch": "epoch-a",
                "bridge": "agent",
                "workspace": "ws",
            },
        )
        a = self.grant("alice", "reader", "importer", hubAgent="agent", classes=["journal"])
        older = self.call(a, "openImporter")
        live = self.call(a, "openImporter")
        event = {"sequence": 10, "type": "ProblemCreated", "eventId": "one"}
        page = dict(fence=live["fence"], after=9, events=[event], sourceEpoch="epoch-a", head=11)
        self.rejects("FENCED", a, "importPage", **{**page, "fence": older["fence"]})
        self.rejects("RESYNC", a, "importPage", **{**page, "events": [event, {**event, "sequence": 12}]})
        self.assertEqual([], self.call(a, "sessions")["items"])
        applied = self.call(a, "importPage", **page)
        self.assertEqual((10, "open"), (applied["after"], applied["coverage"]))
        self.assertEqual(10, self.call(a, "importPage", **page)["after"])
        self.rejects("KEY_REUSED", a, "importPage", **{**page, "events": [{**event, "eventId": "other"}]})
        self.rejects("RESYNC", a, "importPage", **{**page, "head": 10})
        self.assertEqual(1, self.call(a, "query", sql="SELECT count(*) AS n FROM events")["items"][0]["n"])

    def test_writer_rotation_preserves_independent_roles_and_late_exact_match(self):
        a = self.writer()
        replacement = self.grant("alice", "observer", classes=["message"], bodies=["message"])
        self.rejects("FENCED", a, "capture", kind="message", text="stale observer")
        self.call(a, "capture", kind="test_result", action="approved", result="failure")
        text = "x " * 32765 + "peachcobbler résumé"
        self.call(replacement, "capture", kind="message", text=text)
        hit = self.call(a, "search", terms=["peachcobbler"])["items"][0]
        self.assertIn("peachcobbler", hit["snippet"])
        lo, hi = hit["range"]
        self.assertEqual(hit["snippet"].encode(), text.encode()[lo:hi])
