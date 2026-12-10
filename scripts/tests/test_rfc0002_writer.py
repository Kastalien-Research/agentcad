"""Exercise the fast-agent writer CLI with an in-process client double."""

import io
import json
import runpy
import sys
import unittest
from contextlib import asynccontextmanager, redirect_stderr, redirect_stdout
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch


WRITER = Path(__file__).resolve().parents[1] / "rfc0002-writer.py"
ACTOR = {"workspaceId": "ws", "agentId": "writer"}


class WriterModeTest(unittest.TestCase):
    def run_writer(self, *options, impact_ids=("impact",)):
        calls = []

        async def poll_events(server, event, scope, cursor=None):
            self.assertEqual((server, event, scope), ("hub", "impact_detected", ACTOR))
            calls.append(("poll", cursor))
            return SimpleNamespace(events=[], truncated=False, has_more=False, cursor="next",
                                   model_dump=lambda **kwargs: {"events": [], "cursor": "next"})

        async def hub(method, args):
            calls.append((method, args))
            responses = {
                "register": {"agentId": "writer"},
                "createWorkspace": {"workspaceId": "ws", "coordination": {"backend": "celld"},
                                    "mainSessionId": "celld:ws"},
                "createProblem": {"problem": {"id": "schema"}},
                "claimProblem": {"problem": {"assignedTo": "writer"}},
                "declareWorkIntent": {},
                "recordWorkChange": {"change": {"changeId": "change", "recordedAt": "2026-01-01"},
                                     "impactIds": list(impact_ids)},
                "listImpacts": {"impacts": [{"impactId": "impact", "targetProblemId": "adapter",
                                              "targetAgentId": "recipient"}]},
                "readChannel": {"messages": [{"agentId": "recipient", "timestamp": "2026-01-02",
                                               "content": "Read the schema change."}]},
            }
            return responses[method]

        @asynccontextmanager
        async def open_hub(url):
            self.assertEqual(url, "https://example.invalid/mcp")
            yield SimpleNamespace(poll_events=poll_events), hub

        fast_client = ModuleType("rfc0002.fast_client")
        fast_client.open_hub = open_hub
        argv = [str(WRITER), "--url", "https://example.invalid/mcp", "--run-id", "r", *options]
        output = io.StringIO()
        with patch.dict(sys.modules, {"rfc0002.fast_client": fast_client}), patch.object(sys, "argv", argv), \
                patch.object(sys, "stdin", io.StringIO("commit\n")), redirect_stdout(output), redirect_stderr(io.StringIO()):
            runpy.run_path(str(WRITER), run_name="__main__")
        return calls, [json.loads(line) for line in output.getvalue().splitlines()]

    def test_recovery_writer_commits_and_exits(self):
        calls, records = self.run_writer("--mode", "change-only")
        self.assertEqual([name for name, _ in calls], [
            "register", "createWorkspace", "createProblem", "claimProblem", "declareWorkIntent", "recordWorkChange",
        ])
        self.assertEqual(calls[-1][1]["command"], {"id": "r-change", "teamRunId": "r"})
        self.assertEqual([record["stage"] for record in records], ["writer-ready", "change-committed"])
        self.assertEqual(records[-1]["impactIds"], ["impact"])

    def test_default_writer_observes_control_and_recipient_message(self):
        calls, records = self.run_writer()
        self.assertEqual(calls[-5], ("poll", None))
        self.assertEqual([name for name, _ in calls[-4:]], ["recordWorkChange", "poll", "listImpacts", "readChannel"])
        self.assertEqual(calls[-3], ("poll", "next"))
        self.assertEqual(calls[-1][1], {**ACTOR, "problemId": "adapter"})
        self.assertEqual([record["stage"] for record in records], [
            "writer-ready", "change-committed", "writer-poll", "writer-read-channel",
        ])
        self.assertEqual(records[-1]["messages"][0]["agentId"], "recipient")

    def test_change_only_still_requires_a_targeted_impact(self):
        with self.assertRaisesRegex(RuntimeError, "without a targeted impact"):
            self.run_writer("--mode", "change-only", impact_ids=())


if __name__ == "__main__":
    unittest.main()
