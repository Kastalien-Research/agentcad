# /// script
# requires-python = ">=3.13"
# dependencies = ["fast-agent-mcp==0.10.80"]
# ///
"""Run the fast-agent schema owner for a payment contract handoff."""

import argparse
import asyncio
import json
import sys
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from rfc0002.fast_client import open_hub


async def run(url: str, run_id: str, summary: str, timeout: float, *, mode: str = "playground") -> None:
    scope = "contracts/payments"
    contract = "contract:" + scope

    def command(action: str) -> dict:
        return {"id": run_id + "-" + action, "teamRunId": run_id}

    def report(stage: str, **fields) -> None:
        print(json.dumps({"stage": stage, "runId": run_id, **fields}), flush=True)

    async with open_hub(url) as (client, hub):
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
        if mode == "playground":
            bootstrap = await client.poll_events("hub", "impact_detected", actor)
            if bootstrap.events or bootstrap.truncated or bootstrap.has_more or not bootstrap.cursor:
                raise RuntimeError("Writer bootstrap did not return an empty page at the journal head")
        report("writer-ready", **actor, problemId=problem, scope=scope, contractRef=contract)
        print("Type commit once the recipient has joined and completed its empty scoped poll.", file=sys.stderr, flush=True)
        if (await asyncio.to_thread(sys.stdin.readline)).strip() != "commit":
            raise RuntimeError("Change was not authorized at the recipient checkpoint")
        changed = await hub("recordWorkChange", {
            **actor, "kind": "contract_changed", "severity": "blocking",
            "summary": summary,
            "scopes": [scope], "contractRefs": [contract], "command": command("change"),
        })
        report("change-committed", changeId=changed["change"]["changeId"], impactIds=changed["impactIds"])
        impact_ids = set(changed["impactIds"])
        if not impact_ids:
            raise RuntimeError("The change committed without a targeted impact")
        if mode == "change-only":
            return
        polled = await client.poll_events("hub", "impact_detected", actor, cursor=bootstrap.cursor)
        report("writer-poll", page=polled.model_dump(mode="json", by_alias=True, exclude_none=True))
        impacts = (await hub("listImpacts", actor))["impacts"]
        targets = {i["impactId"]: i for i in impacts if i["impactId"] in impact_ids}
        if targets.keys() != impact_ids:
            raise RuntimeError("Could not read all impacts from the writer's committed change")
        deadline = asyncio.get_running_loop().time() + timeout
        while targets:
            for impact_id, impact in list(targets.items()):
                result = await hub("readChannel", {**actor, "problemId": impact["targetProblemId"]})
                messages = [m for m in result["messages"] if m["agentId"] == impact["targetAgentId"]
                            and m["timestamp"] >= changed["change"]["recordedAt"]]
                if messages:
                    report("writer-read-channel", impactId=impact_id, problemId=impact["targetProblemId"], messages=messages)
                    del targets[impact_id]
            if targets:
                if asyncio.get_running_loop().time() >= deadline:
                    raise TimeoutError(f"Recipient channel read timed out for {sorted(targets)}")
                await asyncio.sleep(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Hub modern MCP URL")
    parser.add_argument("--run-id", default="checkpoint-" + str(uuid4()))
    parser.add_argument("--summary", default="paymentMethodId changes from integer to UUIDv7 string")
    parser.add_argument("--channel-timeout", type=float, default=240, help="Seconds to await the recipient explanation")
    parser.add_argument("--mode", choices=("playground", "change-only"), default="playground",
                        help="playground observes writer-scoped delivery and reads the recipient channel; "
                             "change-only commits the change and exits for recipient recovery runs")
    args = parser.parse_args()
    asyncio.run(run(args.url, args.run_id, args.summary, args.channel_timeout, mode=args.mode))
