# /// script
# requires-python = ">=3.13"
# dependencies = ["fast-agent-mcp==0.10.80"]
# ///
"""Run the schema owner for the fast-agent to Playground checkpoint."""

import argparse
import asyncio
import json
import sys
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from fast_agent.config import Settings
from fast_agent.context import cleanup_context, initialize_context
from fast_agent.mcp.mcp_aggregator import MCPAggregator


async def run(url: str, run_id: str) -> None:
    settings = Settings(
        mcp={"servers": {"hub": {"transport": "http", "url": url, "protocol_mode": "modern"}}},
        session_history=False,
        logger={"type": "none"},
        otel={"enabled": False},
    )
    context = await initialize_context(settings)
    scope = "contracts/payments"
    contract = "contract:" + scope

    def command(action: str) -> dict:
        return {"id": run_id + "-" + action, "teamRunId": run_id}

    def report(stage: str, **fields) -> None:
        print(json.dumps({"stage": stage, "runId": run_id, **fields}), flush=True)

    try:
        async with MCPAggregator(server_names=["hub"], context=context) as client:
            discovered = (await client.list_tools()).tools
            execute = next(t.name for t in discovered if t.name.endswith("thoughtbox_execute"))
            if not any(t.name.endswith("thoughtbox_search") for t in discovered):
                raise RuntimeError("Hub did not advertise thoughtbox_search")

            async def hub(method: str, args: dict) -> dict:
                code = f"async () => await tb.hub.{method}({json.dumps(args)})"
                reply = await client.call_tool(execute, {"code": code})
                if reply.is_error:
                    raise RuntimeError(f"{method} failed: {reply.content}")
                body = json.loads(reply.content[0].text)
                if body.get("error") or body.get("truncated"):
                    raise RuntimeError(f"{method} failed: {body}")
                return body["result"]

            writer = (await hub("register", {"name": run_id + "-schema-owner"}))["agentId"]
            workspace = await hub("createWorkspace", {
                "agentId": writer, "backend": "celld", "name": run_id,
                "description": "Schema owner and API consumer coordinating a payment contract.",
                "command": command("workspace"),
            })
            ws = workspace["workspaceId"]
            if workspace.get("coordination", {}).get("backend") != "celld" or workspace.get("mainSessionId") != "celld:" + ws:
                raise RuntimeError("Hub did not confirm the celld workspace authority")
            actor = {"workspaceId": ws, "agentId": writer}
            problem = (await hub("createProblem", {
                **actor, "title": "Schema owner", "description": "Own the shared payment contract.",
                "command": command("owner-problem"),
            }))["problem"]["id"]
            claim = await hub("claimProblem", {**actor, "problemId": problem, "command": command("owner-claim")})
            if claim["problem"]["assignedTo"] != writer:
                raise RuntimeError("Schema owner did not acquire the problem")
            lease = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
            await hub("declareWorkIntent", {
                **actor, "problemId": problem, "readScopes": [], "writeScopes": [scope],
                "contractRefs": [contract], "leaseUntil": lease, "command": command("owner-intent"),
            })
            bootstrap = await client.poll_events("hub", "impact_detected", actor)
            if bootstrap.events or bootstrap.truncated or bootstrap.has_more or not bootstrap.cursor:
                raise RuntimeError("Writer bootstrap did not return an empty page at the journal head")
            report("writer-ready", **actor, problemId=problem, scope=scope, contractRef=contract)
            print("Type commit once Playground has joined and completed its empty scoped poll.", file=sys.stderr, flush=True)
            if (await asyncio.to_thread(sys.stdin.readline)).strip() != "commit":
                raise RuntimeError("Change was not authorized at the recipient checkpoint")
            changed = await hub("recordWorkChange", {
                **actor, "kind": "contract_changed", "severity": "blocking",
                "summary": "paymentMethodId changes from integer to UUIDv7 string",
                "scopes": [scope], "contractRefs": [contract], "command": command("change"),
            })
            report("change-committed", changeId=changed["change"]["changeId"], impactIds=changed["impactIds"])
            polled = await client.poll_events("hub", "impact_detected", actor, cursor=bootstrap.cursor)
            report("writer-poll", page=polled.model_dump(mode="json", by_alias=True, exclude_none=True))
    finally:
        await cleanup_context()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Hub modern MCP URL")
    parser.add_argument("--run-id", default="checkpoint-" + str(uuid4()))
    args = parser.parse_args()
    asyncio.run(run(args.url, args.run_id))
