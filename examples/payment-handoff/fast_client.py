"""One pinned fast-agent MCP connection for a writer or recipient."""

import json
from contextlib import asynccontextmanager

from fast_agent.config import Settings
from fast_agent.context import cleanup_context, initialize_context
from fast_agent.mcp.mcp_aggregator import MCPAggregator


class HubToolError(RuntimeError):
    def __init__(self, method, body):
        message = body.get("error") or str(body)
        super().__init__(f"{method} failed: {message}")
        self.retryable = body.get("retryable") is True or (
            "retryable" not in body and isinstance(message, str) and message.startswith("[CELLD_UNAVAILABLE]")
        )


@asynccontextmanager
async def open_hub(url):
    settings = Settings(
        mcp={"servers": {"hub": {"transport": "http", "url": url, "protocol_mode": "modern"}}},
        session_history=False, logger={"type": "none"}, otel={"enabled": False},
    )
    context = await initialize_context(settings)
    try:
        async with MCPAggregator(server_names=["hub"], context=context) as client:
            names = [t.name for t in (await client.list_tools()).tools]
            execute = next((name for name in names if name.endswith("thoughtbox_execute")), None)
            if execute is None:
                raise RuntimeError("Hub did not advertise thoughtbox_execute")
            if not any(name.endswith("thoughtbox_search") for name in names):
                raise RuntimeError("Hub did not advertise thoughtbox_search")
            descriptors = (await client.list_events("hub")).events
            if not any(d.name == "impact_detected" and d.delivery == ["poll"] for d in descriptors):
                raise RuntimeError("Hub did not advertise impact_detected poll delivery")

            async def hub(method, args):
                code = f"async () => await tb.hub.{method}({json.dumps(args)})"
                reply = await client.call_tool(execute, {"code": code})
                if reply.is_error:
                    text = getattr(next(iter(reply.content), None), "text", "")
                    try:
                        body = json.loads(text)
                    except (ValueError, TypeError):
                        body = text
                    raise HubToolError(method, body if isinstance(body, dict) else {"error": str(body)})
                body = json.loads(reply.content[0].text)
                if body.get("error") or body.get("truncated") or "result" not in body:
                    raise HubToolError(method, body)
                return body["result"]

            yield client, hub
    finally:
        await cleanup_context()
