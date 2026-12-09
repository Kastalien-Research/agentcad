"""Prepare the API consumer through the open local MCPJam Inspector connection."""

import argparse
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, urlopen


def load_stage(path: Path, key: str, value: str) -> dict:
    for line in path.read_text().splitlines():
        if line.startswith("{"):
            event = json.loads(line)
            if event.get(key) == value:
                return event
    raise ValueError(f"No {value} in {path}")


def prepare(writer: dict, inspector: dict, server: str) -> dict:
    address = urlsplit(inspector["url"])
    if address.scheme != "http" or address.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("Expected a local Inspector ready URL")
    origin = f"{address.scheme}://{address.netloc}"
    token = parse_qs(address.fragment)["token"][0]
    headers = {"Content-Type": "application/json", "Origin": origin, "X-MCP-Session-Auth": "Bearer " + token}

    def request(route: str, **fields) -> dict:
        body = json.dumps({"serverId": server, **fields}).encode()
        req = Request(origin + "/api/mcp/" + route, data=body, headers=headers)
        with urlopen(req, timeout=60) as response:
            return json.load(response)

    def hub(method: str, args: dict) -> dict:
        code = f"async () => await tb.hub.{method}({json.dumps(args)})"
        response = request("tools/execute", toolName="thoughtbox_execute", parameters={"code": code})
        if response.get("status") != "completed" or response["result"].get("isError"):
            raise RuntimeError(f"{method} failed: {response}")
        outcome = json.loads(response["result"]["content"][0]["text"])
        if outcome.get("error") or outcome.get("truncated"):
            raise RuntimeError(f"{method} failed: {outcome}")
        return outcome["result"]

    tools = {tool["name"] for tool in request("tools/list")["tools"]}
    if not {"thoughtbox_search", "thoughtbox_execute"} <= tools:
        raise RuntimeError("The connected Inspector could not discover the Hub tools")
    catalog = request("events/list")
    if catalog.get("protocolVersion") != "2026-07-28" or not catalog["support"].get("beta"):
        raise RuntimeError("Inspector did not negotiate the pinned beta Events protocol")
    if not any(event["name"] == "impact_detected" and event["delivery"] == ["poll"] for event in catalog["events"]):
        raise RuntimeError("Inspector did not discover the impact_detected Poll event")
    run_id, ws = writer["runId"], writer["workspaceId"]

    def command(action: str) -> dict:
        return {"id": run_id + "-" + action, "teamRunId": run_id}

    agent = hub("register", {"name": run_id + "-api-consumer"})["agentId"]
    if agent == writer["agentId"]:
        raise RuntimeError("The two roles require independent durable identities")
    actor = {"workspaceId": ws, "agentId": agent}
    joined = hub("joinWorkspace", {**actor, "command": command("consumer-join")})
    if joined["agentId"] != agent or joined["workspaceId"] != ws:
        raise RuntimeError("Playground did not acquire the expected workspace membership")
    problem = hub("createProblem", {
        **actor, "title": "API consumer",
        "description": (
            "Publish the adapter design with three top-level fields. paymentMethodIdType is the JSON Schema "
            "primitive type of paymentMethodId. paymentMethodIdFormat holds any declared format, or null "
            "when none is declared. sourceImpactId identifies the committed impact behind the revision."
        ),
        "command": command("consumer-problem"),
    })["problem"]["id"]
    assigned = {**actor, "problemId": problem}
    if hub("claimProblem", {**assigned, "command": command("consumer-claim")})["problem"]["assignedTo"] != agent:
        raise RuntimeError("API consumer did not acquire the problem")
    hub("declareWorkIntent", {
        **assigned, "readScopes": [writer["scope"]], "writeScopes": [], "contractRefs": [writer["contractRef"]],
        "leaseUntil": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
        "command": command("consumer-intent"),
    })
    hub("updateProblem", {
        **assigned, "status": "in-progress",
        "output": {"paymentMethodIdType": "integer", "paymentMethodIdFormat": None, "sourceImpactId": None},
        "command": command("consumer-draft"),
    })
    return {
        "stage": "consumer-ready", "runId": run_id, "server": server, "event": "impact_detected",
        "arguments": actor, "problemId": problem,
        "instructions": f"You are the API consumer in workspace {ws}, working on problem {problem} as {agent}. "
            "Fetch the indicated impact and underlying change. Explain the consequence to the schema owner in the "
            "problem channel, acknowledge the impact, and resolve your problem with the revised design and its source impact ID.",
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--writer-ready", type=Path, required=True, help="JSON lines from the waiting fast-agent writer")
    parser.add_argument("--inspector-ready", type=Path, required=True, help="Private startup JSON lines from MCPJam --json")
    parser.add_argument("--server", default="agentcad", help="Server name in the local MCPJam project")
    args = parser.parse_args()
    writer = load_stage(args.writer_ready, "stage", "writer-ready")
    inspector = load_stage(args.inspector_ready, "event", "ready")
    print(json.dumps(prepare(writer, inspector, args.server), indent=2))
