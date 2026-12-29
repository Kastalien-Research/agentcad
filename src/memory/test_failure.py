"""Fault schedules use only a temporary enrollment and invented observations."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from random import Random
import subprocess
import sys
from threading import Barrier
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from authority import Broker
from common import DAY, Fault, SCHEMA, encode, uid
from storage import PAGE
from test_service import Fixture, SCOPE, payload
from topics import bm25


class QueryWorker(Fixture):
    def test_deadlines_discard_output_without_retry_and_leave_reads_available(self):
        ref = self.capture("retained observation")
        sql = "SELECT count(*) AS n FROM events"
        self.assertEqual(self.do(self.b, "query", sql=sql), [{"n": 1}])
        for deadline, stop in (
            ("wall", "time.sleep(3)"),
            ("cpu", "signal.raise_signal(signal.SIGPROF)"),
        ):
            with self.subTest(deadline=deadline):
                # Only replace the child's program. Keep real pipes, cancellation and slot handling.
                (self.root / "query_worker.py").write_text(
                    "import signal, sys, time\nsys.stdin.buffer.read()\n"
                    "print('[{\"n\":999}]', flush=True)\n" + stop
                )
                with (
                    patch("reader.BASE", self.root),
                    patch("reader.subprocess.run", wraps=subprocess.run) as run,
                ):
                    self.fails("BUSY", self.b, "query", sql=sql)
                    run.assert_called_once()
                    self.assertEqual(run.call_args.kwargs["timeout"], 0.5)
                self.assertEqual(self.do(self.b, "search", terms=["retained"])[0]["ref"], ref)
                item = self.do(self.b, "read", ref=ref, encoding="text")[0]
                self.assertEqual(item["data"], "retained observation")
                self.fails("QUERY_REJECTED", self.b, "query", sql="SELECT * FROM sqlite_master")
                self.assertEqual(self.do(self.b, "query", sql=sql), [{"n": 1}])


class Intake(Fixture):
    def test_denied_position_keeps_continuity_without_spans(self):
        self.do(self.a, "denyPosition", position=1)
        result = self.do(
            self.a, "capture", kind="result", native="suppressed", position=1, payload=payload("hidden")
        )
        self.assertEqual(result, {"kind": "withheld", "position": 1})
        self.do(self.a, "capture", kind="result", native="later", position=2, payload=payload("visible"))
        self.assertEqual([r["status"] for r in self.do(self.a, "reconcile")], ["withheld", "result"])
        self.assertEqual(self.do(self.b, "search", terms=["hidden"]), [])
        self.assertEqual(len(self.do(self.b, "select")), 1)
        self.fails(
            "UNAVAILABLE", self.a, "capture", kind="result", native="suppressed", payload=payload("hidden")
        )

    def test_abrupt_exit_before_and_after_commit(self):
        worker = """
from pathlib import Path
import json,os,sys
data = json.load(sys.stdin)
sys.path.insert(0,data["module"])
import cli
broker = cli.Broker(data["project"],Path(data["file"]).read_text())
dispatch = broker.sql
def inject(statement,*args):
    result = dispatch(statement,*args)
    if statement.startswith(data["point"]):
        os._exit(40)
    return result
broker.sql = inject
broker.call(data["request"])
os._exit(41)
"""
        for index, point in enumerate(
            (
                "INSERT INTO archive.events",
                "INSERT INTO archive.parts",
                "INSERT INTO receipts",
                "lost response",
            )
        ):
            nonce = "exit" + str(index)
            params = {"kind": "result", "payload": payload("exit " + str(index)), "native": nonce}
            data = {
                "project": self.project,
                "module": str(Path(__file__).resolve().parent),
                "file": self.a.keyFile,
                "point": point,
                "request": {"op": "capture", "schema": SCHEMA, "requestId": nonce, "params": params},
            }
            result = subprocess.run(
                [sys.executable, "-IB", "-c", worker], input=encode(data), text=True, timeout=5
            )
            self.assertEqual(result.returncode, 41 if index == 3 else 40)
            self.assertEqual(len(self.do(self.b, "search", terms=["exit"])), index + int(index == 3))
            receipt = self.do(self.a, "capture", retry=nonce, **params)
            self.assertEqual(receipt["position"], index + 1)
            self.assertEqual(len(self.do(self.b, "search", terms=["exit"])), index + 1)

    def test_racing_writers_share_one_receipt(self):
        start = Barrier(2)

        def write(_):
            client = Broker(self.project, Path(self.a.keyFile).read_text())
            try:
                start.wait(timeout=5)
                return self.do(
                    client, "capture", kind="result", native="race", retry="first", payload=payload("race")
                )
            finally:
                client.close()

        with ThreadPoolExecutor(2) as executor:
            first, second = executor.map(write, range(2))
        self.assertEqual(first, second)
        self.assertEqual(len(self.do(self.b, "search", terms=["race"])), 1)

    def test_one_thousand_seeded_sql_interruptions_and_retries(self):
        # Separate deterministic schedules on one stream expose skipped positions
        # and duplicate acceptance. Abrupt OS-level stops are tested separately.
        initial = self.a.sql
        failures = 0
        for index in range(1000):
            seed = Random(29000 + index)
            point = seed.randrange(1, 25)
            before = seed.randrange(2)
            calls = 0

            def interrupt(statement, *args):
                nonlocal calls
                calls += 1
                if calls == point and before:
                    raise Fault("INTERRUPTED")
                result = initial(statement, *args)
                if calls == point and not before:
                    result.close()
                    raise Fault("INTERRUPTED")
                return result

            params = dict(
                kind="result",
                native="run" + str(index),
                retry="run" + str(index),
                payload=payload("sample " + str(index)),
                position=index + 1,
            )
            self.a.sql = interrupt
            try:
                self.do(self.a, "capture", **params)
            except Fault as ex:
                self.assertEqual(str(ex), "INTERRUPTED")
                failures += 1
            finally:
                self.a.sql = initial
            receipt = self.do(self.a, "capture", **params)
            self.assertEqual(receipt["position"], index + 1)
            if seed.randrange(2):
                self.assertEqual(self.do(self.a, "capture", **params), receipt)
            else:
                self.fails("KEY_REUSED", self.a, "capture", **{**params, "payload": payload("alias")})
        self.assertGreater(failures, 500)
        self.assertEqual(self.do(self.b, "query", sql="SELECT count(*) AS n FROM events"), [{"n": 1000}])
        self.assertEqual(self.do(self.a, "openStream")["next"], 1001)
        self.assertEqual(self.do(self.a, "rebuild")["indexed"], 1000)
        self.assertEqual(self.do(self.b, "search", terms=["sample", "999"])[0]["text"], "sample 999")

    def test_pressure_becomes_an_explicit_gap(self):
        self.create("tiny", owner="alice", quota=PAGE)
        client = self.actor("alice", ["read", "capture"], audience="tiny")
        event = self.do(client, "capture", native="a", kind="result", payload=payload("z" * PAGE))
        self.assertEqual(event["kind"], "gap")
        self.assertEqual(self.call(client, "coverage")["gaps"][0]["reason"], "quota")
        self.fails("UNAVAILABLE", client, "read", ref=event["ref"])

    def test_late_route_receives_a_fresh_wiki_position(self):
        self.setup_task(routed=False, assumptions=["unit"])
        self.setup_task("other", assumptions=["zip"])
        old = self.do(self.a, "change", summary="Early", assumptions=["unit"])["contacts"][0]
        middle = self.do(self.a, "change", summary="Later", assumptions=["zip"])["contacts"][0]

        def position(receipt):
            return self.b.one("SELECT position FROM requests WHERE id=?", receipt["request"])["position"]

        self.assertLess(position(old), position(middle))
        self.do(self.control, "setRoute", task="invoices", enabled=True)
        self.assertGreater(position(old), position(middle))

    def test_optional_history_shutdown_leaves_trigger_and_cleanup_alive(self):
        ref = self.capture("shared")
        self.setup_task()
        self.do(self.admin, "configure", features=[])
        self.fails("UNSUPPORTED", self.b, "search", terms=["shared"])
        self.fails("UNSUPPORTED", self.a, "capture", kind="start", native="a")
        self.do(self.a, "withdraw", ref=ref)
        self.do(self.a, "change", summary="Review", extra=["invoices"])
        self.assertEqual(len(self.do(self.b, "inbox")), 1)
        self.do(self.admin, "configure", features=["read", "team"])
        self.fails("UNAVAILABLE", self.b, "read", ref=ref)


class Importer(Fixture):
    def test_sequence_over_revision_retries_rewind_hole_and_lease_loss(self):
        self.do(
            self.admin,
            "bindHub",
            workspace="w",
            agent="agent",
            teamRun="team",
            actor="coordinator",
            importTypes=["message_posted"],
        )
        lease = {"epoch": "first", "startAfter": 7}
        self.fails("UNAVAILABLE", self.control, "leaseFeed", **lease)
        cut = {"actor": "coordinator", "audience": "project", "epoch": "first", "startAfter": 7, "head": 7}
        report = self.do(self.admin, "previewFeed", **cut)[0]
        self.do(self.admin, "approveFeed", **cut, preview=report["preview"])
        self.fails("UNSUPPORTED", self.control, "leaseFeed", backfill=True, **lease)
        self.do(self.control, "leaseFeed", **lease)

        def event(i):
            return dict(
                workspaceId="w",
                sequence=i,
                aggregateRevision=1,
                eventId="event-" + str(i),
                type="message_posted" if i % 2 == 0 else "other",
                commandId="one",
                schemaVersion="hub-event-v1",
            )

        params = {"generation": 1, "epoch": "first"}
        page = [event(8), event(9), event(10)]
        self.fails("RESYNC", self.control, "importPage", **params, events=[page[0], page[2]])
        self.assertEqual(self.do(self.control, "feed")[0]["after"], 7)
        self.assertEqual(self.do(self.b, "sessions"), [])
        for _ in range(2):
            self.assertEqual(self.do(self.control, "importPage", **params, events=page)["after"], 10)
        self.assertEqual(len(self.do(self.b, "select", kinds=["posted"])), 2)
        self.fails(
            "RESYNC", self.control, "importPage", **params, events=[{**event(10), "eventId": "second"}]
        )
        self.fails("RESYNC", self.control, "importPage", **params, events=[], head=9)
        self.fails("RESYNC", self.control, "leaseFeed", epoch="another", startAfter=7)
        self.assertEqual(self.do(self.control, "leaseFeed", **lease)["generation"], 2)
        self.fails("FENCED", self.control, "importPage", **params, events=[event(11)])
        self.time += 60001
        self.fails("FENCED", self.control, "importPage", generation=2, epoch="first", events=[event(11)])


class ModuleTrial(Fixture):
    def test_reference_scores(self):
        size = {
            "controller": 300,
            "platform": 300000,
            "gateway": 300,
            "shim": 3,
            "a": 1200,
            "b": 900,
            "c": 1500,
            "d": 1800,
        }
        evidence = {
            m: {"kubernetes": set(range(12 if m != "shim" else 1))}
            for m in ["controller", "platform", "gateway", "shim"]
        }
        ranked = bm25(size, evidence, ["kubernetes"])
        self.assertEqual(
            [(r["module"], round(r["score"], 3)) for r in ranked[:4]],
            [("controller", 1.487), ("gateway", 1.487), ("shim", 1.173), ("platform", 0.945)],
        )

    def test_two_queries_and_frozen_module_dictionary(self):
        self.project["mapping"] = {
            "modules": [{"module": "invoice"}],
            "targets": [{"path": "a", "modules": ["invoice"]}],
        }
        for i, result in enumerate(("failed", "passed", "denied")):
            key = "proposal" + str(i)
            self.do(
                self.a,
                "propose",
                action=key,
                native=key,
                targets=["a"],
                grounding={
                    "status": "cited",
                    "sources": [{"resource": "doc", "revision": "v1", "target": "a", "property": "units"}],
                },
            )
            if result != "denied":
                self.do(
                    self.a,
                    "capture",
                    action=key,
                    kind="test_result",
                    native="result" + str(i),
                    result=result,
                )
            else:
                self.do(self.a, "capture", action=key, kind="denied", native="rejected")
        module = self.do(self.b, "sources", resource="doc")[0]["module_ref"]
        stored = self.do(
            self.a,
            "dictionary",
            version="v1",
            lengths={module: 70},
            snapshot="snapshot",
            editions=[{"resource": "doc", "revision": "v1", "family": "handbook", "tags": ["unit"]}],
        )
        item = self.do(self.b, "topics", topics=["unit"], **stored)[0]
        self.assertEqual(item["counts"], {"unit": 1})
        self.assertEqual(item["families"], 1)
        self.assertEqual(len(item["citations"]), 2)
        self.capture("new evidence")
        self.fails("STALE_VIEW", self.b, "topics", topics=["unit"], **stored)


if __name__ == "__main__":
    unittest.main()
