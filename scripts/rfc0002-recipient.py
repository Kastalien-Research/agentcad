# /// script
# requires-python = ">=3.13"
# dependencies = ["fast-agent-mcp==0.10.80"]
# ///
"""Run the payment API consumer using fast-agent's native Events poll client."""

import argparse
import asyncio
import hashlib
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import httpx

from rfc0002.fast_client import HubToolError, open_hub
from rfc0002.recipient_state import locked_state

EVENT = "impact_detected"


def report(stage, **fields):
    print(json.dumps({"stage": stage, **fields}), flush=True)


def only(items, description):
    if len(items) != 1:
        raise RuntimeError(f"Expected one {description}, found {len(items)}")
    return items[0]


async def setup(client, hub, args, state, save):
    writer = only([v for line in args.writer_ready.read_text().splitlines() if line.startswith("{")
                   and (v := json.loads(line)).get("stage") == "writer-ready"], "writer-ready record")
    run, ws = writer["runId"], writer["workspaceId"]
    binding = {"event": EVENT, "url": args.url, "workspaceId": ws, "runId": run}
    if state and state["binding"] != binding:
        raise RuntimeError("This state belongs to a different endpoint, event, workspace or run")
    if not state:
        state.update(binding=binding, lease=(datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
                     cursor=None, jobs={})
        save()
    name = run + "-api-consumer"
    if "agentId" not in state:
        if args.agent_id:
            identity = await hub("whoami", {"agentId": args.agent_id})
            if identity.get("name") != name or identity.get("agentId") != args.agent_id:
                raise ValueError("The supplied registration receipt belongs to another participant")
            state["agentId"] = args.agent_id
        else:
            if state.get("registering"):
                raise RuntimeError("Registration outcome unknown. Recover --agent-id from the registration receipt.")
            state["registering"] = True
            save()
            state["agentId"] = (await hub("register", {"name": name}))["agentId"]
        save()
    scope = {"workspaceId": ws, "agentId": state["agentId"]}
    if state["agentId"] == writer["agentId"]:
        raise ValueError("Writer and recipient must be distinct")
    if state["cursor"] is None:
        async def mutate(method, action, **fields):
            return await hub(method, {**scope, **fields, "command": {"id": run + "-consumer-" + action, "teamRunId": run}})
        await mutate("joinWorkspace", "join")
        result = await mutate("createProblem", "problem", title="API consumer",
                              description="Publish the adapter design with top-level paymentMethodIdType and sourceImpactId.")
        problem_id = result["problem"]["id"]
        claimed = await mutate("claimProblem", "claim", problemId=problem_id)
        if claimed["problem"]["assignedTo"] != state["agentId"]:
            raise RuntimeError("API consumer did not acquire the problem")
        await mutate("declareWorkIntent", "intent", problemId=problem_id, readScopes=[writer["scope"]],
                     writeScopes=[], contractRefs=[writer["contractRef"]], leaseUntil=state["lease"])
        await mutate("updateProblem", "draft", problemId=problem_id, status="in-progress",
                     output={"paymentMethodIdType": "integer", "sourceImpactId": None})
        page = await client.poll_events("hub", EVENT, scope)
        if page.events or page.truncated or page.has_more or not page.cursor:
            raise RuntimeError("Initial poll did not establish an empty committed head")
        state.update(cursor=page.cursor, problemId=problem_id)
        save()
    report("consumer-ready", **scope, problemId=state["problemId"], runId=run, cursor=state["cursor"])


async def read_journal(hub, scope):
    rows = []
    while True:
        after = rows[-1]["sequence"] if rows else 0
        page = (await hub("readWorkspaceEvents", {**scope, "after": after, "limit": 12}))["events"]
        for row in page:
            if row["workspaceId"] != scope["workspaceId"] or row["sequence"] != after + 1:
                raise RuntimeError("Incomplete workspace journal")
            rows.append(row)
            after = row["sequence"]
        if len(page) < 12:
            return rows


def prepare_actions(scope, run, impact, change, problem, generation):
    # The recovery example consumes the writer's declared field change. Its
    # artifact is derived from the prior design, the new type and the real impact.
    change_parts = re.fullmatch(r"([A-Za-z][A-Za-z0-9_]*) changes from (.+?) to (.+?)[.]?", change["summary"].strip())
    if not change_parts or change["kind"] != "contract_changed":
        raise ValueError(f"The payment consumer cannot interpret this change: {change['summary']}")
    field, old, new = change_parts.groups()
    key = field + "Type"
    output = dict(problem.get("output") or {})
    new_type = new.split()[-1].lower()
    if key not in output or new_type not in {"string", "integer", "number", "boolean", "object", "array", "null"}:
        raise ValueError(f"The committed change does not describe a supported field in the claimed design: {field}")
    reasons = ", ".join(reason["target"] for reason in impact["matchingReasons"])
    message = f"The API must validate {field} as {new} and stop accepting {old} as its contract type. The change matches {reasons}."
    impact_id = impact["impactId"]
    output.update({key: new_type, "sourceImpactId": impact_id})
    prefix = "consumer-" + hashlib.sha256(impact_id.encode()).hexdigest()
    def command(label):
        return {"id": prefix + "-" + label, "teamRunId": run}
    target = {**scope, "problemId": problem["id"]}
    return {
        "postMessage": {**target, "content": message, "command": command("post")},
        "acknowledgeImpact": {**scope, "impactId": impact_id, "disposition": "accepted", "command": command("ack")},
        "updateProblem": {**target, "intentGeneration": generation, "status": "resolved", "resolution": message,
                          "output": output, "command": command("resolve")},
    }


async def handle(hub, scope, state, save, impact_id, args):
    job = state["jobs"][impact_id]
    turn = str(uuid4())
    report("turn-started", turnId=turn, impactId=impact_id, eventId=job.get("eventId"))
    impacts = (await hub("listImpacts", {**scope, "targetAgentId": scope["agentId"]}))["impacts"]
    impact = only([i for i in impacts if i["impactId"] == impact_id and i["targetAgentId"] == scope["agentId"]], "targeted impact")
    rows = await read_journal(hub, scope)
    change_row = only([row for row in rows if row["type"] == "work_change_recorded"
                       and row["data"]["change"]["changeId"] == impact["changeId"]], "underlying change")
    change = change_row["data"]["change"]
    problem_id = impact["targetProblemId"]
    job.update(changeSequence=change_row["sequence"], problemId=problem_id)
    problem = only([p for p in (await hub("listProblems", scope))["problems"] if p["id"] == problem_id], "claimed problem")
    messages = (await hub("readChannel", {**scope, "problemId": problem_id}))["messages"]
    if problem.get("assignedTo") != scope["agentId"]:
        raise RuntimeError("Recipient no longer owns the impacted problem")
    receipts = {row["commandId"]: row for row in rows if row["actor"]["agentId"] == scope["agentId"]}
    if "actions" not in job:
        intents = [row["data"]["intent"] for row in rows if row["type"] == "work_intent_declared"
                   and row["data"]["intent"]["agentId"] == scope["agentId"] and row["data"]["intent"]["problemId"] == problem_id]
        if not intents or intents[-1]["generation"] != impact["targetIntentGeneration"]:
            raise RuntimeError("Impacted intent has been superseded")
        job["actions"] = prepare_actions(scope, state["binding"]["runId"], impact, change, problem, intents[-1]["generation"])
        save()
    actions = job["actions"]
    for method, arguments in actions.items():
        command_id = arguments["command"]["id"]
        row = receipts.get(command_id)
        if row:
            data = row["data"]
            if method == "postMessage" and (row["type"] != "message_posted" or data["message"] not in messages or
                                             data["message"]["content"] != arguments["content"]):
                raise RuntimeError("Recorded post differs from the intended response")
            if method == "acknowledgeImpact" and (row["type"] != "impact_acknowledged" or
                                                   data["impactId"] != impact_id or impact.get("disposition") != "accepted"):
                raise RuntimeError("Recorded acknowledgement differs from the intended disposition")
            if method == "updateProblem":
                published = [r["data"]["output"] for r in rows if r["type"] == "problem_status_changed" and
                             r["data"]["problemId"] == problem_id and "output" in r["data"]]
                if row["type"] != "problem_status_changed" or data.get("output") != arguments["output"] or not published or problem.get("output") != published[-1]:
                    raise RuntimeError("Could not reconcile the resolved design")
            continue
        if method == "acknowledgeImpact" and impact["status"] == "acknowledged":
            if impact.get("disposition") != "accepted":
                raise RuntimeError("Impact already has a conflicting disposition")
            continue
        if method == "updateProblem":
            pending = any(i["impactId"] != impact_id and i["targetProblemId"] == problem_id and
                          i["severity"] == "blocking" and i["status"] == "pending" for i in impacts)
            earlier = any(other is not job and not other.get("complete") and other.get("changeSequence", 0) < job["changeSequence"]
                          and other.get("problemId") == problem_id for other in state["jobs"].values())
            if pending or earlier:
                report("resolution-deferred", turnId=turn, impactId=impact_id, problemId=problem_id)
                return
        if args.step_effects:
            report("effect-ready", turnId=turn, method=method, commandId=command_id)
            if (await asyncio.to_thread(sys.stdin.readline)).strip() != "continue":
                raise RuntimeError("Recipient stopped before the announced effect")
        await hub(method, arguments)
        report("effect-committed", turnId=turn, method=method, commandId=command_id)
    job["complete"] = True
    save()
    report("turn-completed", turnId=turn, impactId=impact_id, problemId=problem_id)


async def poll(client, hub, args, state, save):
    scope = {"workspaceId": state["binding"]["workspaceId"], "agentId": state["agentId"]}
    replay = args.action == "replay"
    cursor = state.get("lastDeliveryCursor") if replay else state["cursor"]
    if not cursor:
        raise RuntimeError("No stored delivery cursor to replay")
    page = await client.poll_events("hub", EVENT, scope, cursor=cursor, max_events=args.max_events, max_age_ms=args.max_age_ms)
    if not page.cursor:
        raise RuntimeError("The poll returned no cursor")
    report("poll", inputCursor=cursor, page=page.model_dump(mode="json", by_alias=True, exclude_none=True))
    jobs = state["jobs"]
    selected = []
    for event in page.events:
        data = event.data
        if event.name != EVENT or not event.event_id or set(data) != {"impactId"} or not isinstance(data["impactId"], str) or not data["impactId"].strip():
            raise RuntimeError("Invalid impact occurrence")
        job = jobs.setdefault(data["impactId"], {})
        if job.get("eventId", event.event_id) != event.event_id:
            raise RuntimeError("Conflicting event identity for the same impact")
        job.update(eventId=event.event_id, inputCursor=cursor)
        selected.append(data["impactId"])
    if page.truncated:
        pending = (await hub("listImpacts", {**scope, "targetAgentId": scope["agentId"], "status": "pending"}))["impacts"]
        for impact in pending:
            jobs.setdefault(impact["impactId"], {"inputCursor": cursor})
        acknowledged = (await hub("listImpacts", {**scope, "targetAgentId": scope["agentId"], "status": "acknowledged"}))["impacts"]
        unfinished = {p["id"] for p in (await hub("listProblems", scope))["problems"] if
                      p.get("assignedTo") == scope["agentId"] and p["status"] in {"open", "in-progress"}}
        for impact in acknowledged:
            if impact.get("disposition") == "accepted" and impact["targetProblemId"] in unfinished:
                jobs.setdefault(impact["impactId"], {"inputCursor": cursor})
        report("gap-reconciled", inputCursor=cursor, pending=[i["impactId"] for i in pending])
    if page.events and not replay:
        state["lastDeliveryCursor"] = cursor
    save()
    for key in dict.fromkeys([*(key for key, job in jobs.items() if not job.get("complete")), *selected]):
        await handle(hub, scope, state, save, key, args)
    if not replay:
        state["cursor"] = page.cursor
        save()
    return 0 if page.has_more else (page.next_poll_ms or 1000) / 1000


async def run(args):
    with locked_state(args.state) as (state, save):
        if args.action != "setup" and (not state.get("cursor") or state["binding"]["url"] != args.url):
            raise ValueError("Run setup with this state file and role endpoint first")
        async with open_hub(args.url) as (client, hub):
            if args.action == "setup":
                await setup(client, hub, args, state, save)
                return
            backoff = 0.25
            while True:
                try:
                    delay = await poll(client, hub, args, state, save)
                    backoff = 0.25
                except Exception as error:
                    cause = error
                    retryable = False
                    while cause is not None:
                        response = getattr(cause, "error", None)
                        data = getattr(response, "data", None)
                        if (isinstance(cause, (httpx.TransportError, ConnectionError, TimeoutError))
                            or isinstance(data, dict) and data.get("retryable") is True
                            or isinstance(cause, HubToolError) and cause.retryable
                            or not isinstance(cause, HubToolError) and "[CELLD_UNAVAILABLE]" in str(cause)):
                            retryable = True
                            break
                        cause = cause.__cause__
                    if args.action != "run" or not retryable:
                        raise
                    report("retrying", cursor=state["cursor"], reason=str(error), delay=backoff)
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, 5)
                    continue
                if args.action != "run":
                    return
                await asyncio.sleep(delay)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("setup", "run", "once", "replay"))
    parser.add_argument("--url", required=True, help="This recipient's modern MCP endpoint")
    parser.add_argument("--state", required=True, type=Path, help="Private durable subscription file")
    parser.add_argument("--writer-ready", type=Path, help="Writer's setup JSON lines")
    parser.add_argument("--agent-id", help="Recover a registration receipt during interrupted setup")
    parser.add_argument("--max-age-ms", type=int, help="Bound journal replay age")
    parser.add_argument("--max-events", type=int, default=8)
    parser.add_argument("--step-effects", action="store_true", help="Wait for 'continue' on stdin before each business mutation")
    args = parser.parse_args()
    if args.action == "setup" and not args.writer_ready:
        parser.error("setup requires --writer-ready")
    if args.max_events < 1 or (args.max_age_ms is not None and args.max_age_ms < 0):
        parser.error("max-events must be positive and max-age-ms nonnegative")
    asyncio.run(run(args))
