# /// script
# requires-python = ">=3.13"
# dependencies = ["fast-agent-mcp==0.10.80"]
# ///
"""Check that the RFC writer can discover the Hub through the supplied endpoint."""

import argparse
import asyncio
import json
from uuid import uuid4

from rfc0002.fast_client import open_hub


async def discover(url: str, bootstrap: bool = False) -> None:
    # The writer and recovery recipient use this same context manager to
    # connect, list both Code Mode tools and discover the Poll descriptor.
    async with open_hub(url) as (client, hub):
        print(json.dumps({"stage": "discovery-complete", "event": "impact_detected"}), flush=True)
        if not bootstrap:
            return

        run_id = "preflight-" + str(uuid4())
        actor = (await hub("register", {"name": run_id}))["agentId"]
        workspace = await hub("createWorkspace", {
            "agentId": actor, "backend": "celld", "name": run_id,
            "description": "Disposable fast-agent discovery and bootstrap control",
            "command": {"id": run_id + "-workspace", "teamRunId": run_id},
        })
        ws = workspace["workspaceId"]
        if not ws or workspace.get("coordination", {}).get("backend") != "celld" or workspace.get("mainSessionId") != "celld:" + ws:
            raise RuntimeError("Preflight workspace did not confirm celld authority")
        page = await client.poll_events("hub", "impact_detected", {"workspaceId": ws, "agentId": actor})
        if page.events or page.truncated or page.has_more or not page.cursor:
            raise RuntimeError("Preflight bootstrap did not establish an empty committed head")
        print(json.dumps({"stage": "bootstrap-complete", "runId": run_id, "workspaceId": ws}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Exact modern MCP URL issued to this writer")
    parser.add_argument("--bootstrap", action="store_true",
                        help="Register a disposable identity, create a celld workspace and verify its first scoped poll")
    args = parser.parse_args()
    asyncio.run(discover(args.url, args.bootstrap))
