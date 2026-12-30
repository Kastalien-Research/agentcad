"""Harbor external agents. Docker receives only the captured JSON for grading."""

import asyncio
import json
import os
import sys
from typing import Literal

from harbor.agents.base import BaseAgent
from harbor.agents.options import AgentOptions

from cases import CASES, ROOT, fingerprint, formatted


def host_env():
    return {
        key: os.environ[key]
        for key in ("HOME", "USER", "PATH", "TMPDIR", "DOCKER_CONFIG")
        if key in os.environ
    }


class NativeOptions(AgentOptions):
    client: Literal["codex", "claude"]
    task_hash: str


class NativeAgent(BaseAgent):
    options_model = NativeOptions

    def version(self):
        return "1"

    async def setup(self, environment):
        if sys.platform != "darwin":
            raise RuntimeError("This evaluation requires native macOS SandVault clients.")

    async def run(self, instruction, environment, context):
        task = environment.environment_dir.parent
        case = CASES[task.name]
        if instruction != case.instruction or fingerprint(task) != self.options.task_hash:
            raise ValueError("Task differs from the frozen assignment.")
        scenario = json.loads((task / "scenario.json").read_text())
        files = {name: (task / "environment/workspace" / name).read_text() for name in case.files}
        if files != case.files or scenario != case.scenario:
            raise ValueError("Fixture changed.")
        data = dict(
            client=self.options.client,
            arm=self.name(),
            instruction=instruction,
            files=files,
            review=scenario["review"],
            publication=scenario["publication"],
            # Host-only control facts. No answer key goes to the guest.
            expected=dict(first=case.first, final=case.final),
        )
        receipt = self.logs_dir.resolve() / "native.json"
        with (self.logs_dir / "native.log").open("xb") as log:
            process = await asyncio.create_subprocess_exec(
                "node",
                ROOT / "native.mjs",
                "live",
                receipt,
                cwd=ROOT,
                env=host_env(),
                stdin=asyncio.subprocess.PIPE,
                stdout=log,
                stderr=log,
            )
            try:
                await process.communicate(formatted(data).encode())
            except asyncio.CancelledError:
                if process.returncode is None:
                    process.terminate()
                    await process.wait()
                raise
        if process.returncode:
            raise RuntimeError("Native trial failed. See agent/native.log.")
        evidence = json.loads(receipt.read_text())
        if (evidence["arm"], evidence["client"], evidence["sandboxed"]) != (
            self.name(),
            self.options.client,
            True,
        ):
            raise RuntimeError("Unexpected guest binding.")
        context.metadata = {k: v for k, v in evidence.items() if k != "submission"}
        usage = [t.get("usage") for t in evidence["turns"]]
        if all(usage):
            # Codex reports thread totals. Each Claude process reports its invocation.
            if self.options.client == "codex":
                usage = usage[-1:]
            context.n_input_tokens = sum(u["input"] for u in usage)
            context.n_cache_tokens = sum(u["cached"] for u in usage)
            context.n_output_tokens = sum(u["output"] for u in usage)
        submission = self.logs_dir / "submission.json"
        submission.write_text(formatted(evidence["submission"]))
        await environment.upload_file(submission, "/app/submission.json")


class Stock(NativeAgent):
    @staticmethod
    def name():
        return "stock"


class Unicomplex(NativeAgent):
    @staticmethod
    def name():
        return "unicomplex"
