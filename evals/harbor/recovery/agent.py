"""The Harbor adapter supplies an identical checkout to both fresh native clients."""

import asyncio
import json

from cases import fingerprint, formatted
from report import read
from uc_agent import NativeAgent, NativeOptions, host_env

from .world import HERE, objective


class RepairOptions(NativeOptions):
    version_pin: str


class Repair(NativeAgent):
    options_model = RepairOptions

    async def run(self, instruction, environment, context):
        task = environment.environment_dir.parent
        if (
            instruction != (task / "instruction.md").read_text()
            or fingerprint(task) != self.options.task_hash
        ):
            raise ValueError("Assignment differs from the frozen task")
        workspace = task / "environment/workspace"
        files = {
            p.relative_to(workspace).as_posix(): p.read_text() for p in workspace.rglob("*") if p.is_file()
        }
        locations = None if self.name() == "unaided" else read(task / "graph.json")["nodes"].values()
        data = dict(
            client=self.options.client,
            files=files,
            prompt=objective(instruction, locations),
            version=self.options.version_pin,
        )
        receipt = self.logs_dir.resolve() / "native.json"
        with (self.logs_dir / "native.log").open("xb") as log:
            process = await asyncio.create_subprocess_exec(
                "node",
                HERE / "native.mjs",
                "live",
                receipt,
                cwd=HERE,
                env=host_env(),
                stdin=asyncio.subprocess.PIPE,
                stdout=log,
                stderr=log,
            )
            try:
                await process.communicate(json.dumps(data).encode())
            except asyncio.CancelledError:
                if process.returncode is None:
                    process.terminate()
                    await process.wait()
                raise
        if process.returncode:
            raise RuntimeError("Native launch or verification failed. See agent/native.log.")
        evidence = read(receipt)
        if evidence["client"] != self.options.client or not evidence["sandboxed"] or not evidence["cleaned"]:
            raise RuntimeError("Unverified guest")
        context.metadata = {k: v for k, v in evidence.items() if k != "submission"}
        usage = evidence.get("usage")
        if usage:
            context.n_input_tokens = usage["input"]
            context.n_cache_tokens = usage["cached"]
            context.n_output_tokens = usage["output"]
        submission = self.logs_dir / "submission.json"
        submission.write_text(formatted(evidence["submission"]))
        await environment.upload_file(submission, "/app/submission.json")


class Unaided(Repair):
    @staticmethod
    def name():
        return "unaided"


class Perfect(Repair):
    @staticmethod
    def name():
        return "perfect"
