"""Controlled browser diagnostic. The HTML button exercises the real helper's CDP path."""
import asyncio
import json
import os
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

from playwright.async_api import async_playwright


class Fixture(BaseHTTPRequestHandler):
    subscription = None
    bodies = []

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b"<html><body>Setup fixture</body></html>")

    def do_POST(self):
        assert self.path == "/api/mcp/events/subscriptions"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Fixture.bodies.append(body)
        if Fixture.subscription is None:
            Fixture.subscription = {"id": "esub_native", **body, "locality": "local", "desiredState": "active"}
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"subscription": Fixture.subscription}).encode())


async def main():
    tmp = Path(os.environ["RUNNER_TEMP"])
    if sys.argv[1] == "fixture":
        fixture = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        Thread(target=fixture.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{fixture.server_port}"
        token = "local"
    elif sys.argv[1] == "component":
        origin = "http://127.0.0.1:16274"
        token = "isolated-local-test"
    else:
        deadline = time.monotonic() + 120
        url = None
        while not url and time.monotonic() < deadline:
            for line in (tmp / "inspector-private.log").read_text().splitlines():
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if isinstance(obj, dict) and obj.get("event") == "ready":
                    url = obj["url"]
            if not url:
                await asyncio.sleep(0.25)
        if not url:
            raise RuntimeError("Pinned Inspector did not issue a ready record")
        target = urlsplit(url)
        origin = f"{target.scheme}://{target.netloc}"
        token = parse_qs(target.fragment)["token"][0]

    body = {"host": None, "projectId": "diagnostic", "serverId": "agentcad", "eventName": "impact_detected",
            "arguments": {"workspaceId": "profile-diagnostic", "agentId": "recipient"}, "mode": "poll"}
    consumer = {"stage": "consumer-ready", "server": body["serverId"], "event": body["eventName"], "arguments": body["arguments"]}
    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        ready = folder / "consumer.json"
        ready.write_text(json.dumps(consumer))
        async with async_playwright() as playwright:
            profile = folder / "chrome"
            context = await playwright.chromium.launch_persistent_context(str(profile), channel="chrome", headless=True,
                        args=["--remote-debugging-port=0"])
            cdp_port = (profile / "DevToolsActivePort").read_text().splitlines()[0]
            page = context.pages[0]
            await page.goto(origin, wait_until="domcontentloaded")
            if sys.argv[1] != "fixture":
                response = await context.request.post(origin + "/api/mcp/events/list", data={"serverId": "agentcad"},
                    headers={"Origin": origin, "X-MCP-Session-Auth": "Bearer " + token})
                if not response.ok:
                    raise RuntimeError(f"Native Inspector events/list returned HTTP {response.status}")
                catalog = await response.json()
                assert catalog["protocolVersion"] == "2026-07-28" and catalog["support"]["beta"]
                assert any(e["name"] == "impact_detected" for e in catalog["events"])
            await page.set_content("<button id='connect'>Connect</button><output></output>")
            await page.evaluate("""({body, token}) => {
                document.querySelector("button").onclick = async () => {
                    const response = await fetch("/api/mcp/events/subscriptions", {
                        method: "POST", headers: {"Content-Type": "application/json", "X-MCP-Session-Auth": "Bearer " + token},
                        body: JSON.stringify(body)
                    });
                    const result = await response.json();
                    document.querySelector("output").textContent = JSON.stringify(result);
                };
            }""", {"body": body, "token": token})
            helper = await asyncio.create_subprocess_exec(sys.executable, "scripts/rfc0002-bind-playground.py",
                    "--cdp-url", "http://127.0.0.1:" + cdp_port, "--inspector-origin", origin,
                    "--consumer-ready", str(ready), "--timeout", "30", stdout=asyncio.subprocess.PIPE)
            try:
                assert json.loads(await asyncio.wait_for(helper.stdout.readline(), 30))["stage"] == "ready-for-connect"
                await page.locator("button").click()
                result = json.loads(await asyncio.wait_for(helper.stdout.readline(), 40))
                assert await helper.wait() == 0
                await page.wait_for_function("document.querySelector('output').textContent.length > 0")
                native = json.loads(await page.locator("output").inner_text())["subscription"]
                assert native["id"] == result["subscriptionId"] and native["profile"] == "beta@c77b843"
                assert native["arguments"] == body["arguments"]
            finally:
                if helper.returncode is None:
                    helper.kill()
                    await helper.wait()
                await context.close()
    if sys.argv[1] == "fixture":
        assert Fixture.bodies == [{**body, "profile": "beta@c77b843"}, body]
        fixture.shutdown()
    print("Chromium binding verified (" + sys.argv[1] + "): native profile, original request and matching identity")


asyncio.run(main())
