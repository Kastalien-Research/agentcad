# /// script
# requires-python = ">=3.10"
# dependencies = ["playwright==1.57.0"]
# ///
"""Arm one pinned native MCPJam subscription before Playground's Connect request completes."""

import argparse
import asyncio
import json
from pathlib import Path
from urllib.parse import urlsplit


PROFILE = "beta@c77b843"


def local_origin(url: str) -> str:
    address = urlsplit(url)
    if address.scheme != "http" or address.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("Expected a loopback HTTP address")
    return f"{address.scheme}://{address.netloc}"


async def native_subscription(response, expected: dict) -> str:
    if response is None or not response.ok:
        raise RuntimeError("Inspector refused the subscription")
    view = (await response.json())["subscription"]
    required = {**expected, "profile": PROFILE, "locality": "local", "desiredState": "active"}
    if any(view.get(key) != value for key, value in required.items()):
        raise RuntimeError("The native Inspector subscription differs from the pinned recipient binding")
    if not isinstance(view.get("id"), str) or not view["id"]:
        raise RuntimeError("Inspector returned no subscription ID")
    return view["id"]


async def bind(route, expected: dict) -> dict:
    # The browser reached this handler by submitting its Connect event form.
    # Provision through the supported Inspector route during that gesture.
    # Its native idempotent create returns the same record to the stock UI.
    body = route.request.post_data_json
    if not isinstance(body, dict) or any(body.get(key) != val for key, val in expected.items()) or (
        "host" not in body or body["host"] is not None
    ):
        await route.abort()
        raise RuntimeError("Connect event must use the current consumer scope and the built-in MCPJam host")

    try:
        provision = await route.fetch(post_data={**body, "profile": PROFILE}, max_redirects=0)
        try:
            pinned_id = await native_subscription(provision, expected)
        finally:
            await provision.dispose()
    except Exception:
        await route.abort()
        raise

    await route.continue_()
    actual_id = await native_subscription(await route.request.response(), expected)
    if actual_id != pinned_id:
        raise RuntimeError("Playground received a different subscription ID than Inspector provisioned")
    return {"stage": "playground-subscription", "subscriptionId": actual_id, "projectId": body.get("projectId")}


async def run(args):
    from playwright.async_api import async_playwright

    origin = local_origin(args.inspector_origin)
    local_origin(args.cdp_url)
    consumer = json.loads(args.consumer_ready.read_text())
    if consumer.get("stage") != "consumer-ready":
        raise ValueError("Expected the setup script's consumer-ready JSON")
    expected = {"serverId": consumer["server"], "eventName": consumer["event"],
                "mode": "poll", "arguments": consumer["arguments"]}
    async with async_playwright() as playwright:
        browser = await playwright.chromium.connect_over_cdp(args.cdp_url)
        pages = [page for context in browser.contexts for page in context.pages
                 if urlsplit(page.url).scheme + "://" + urlsplit(page.url).netloc == origin]
        if len(pages) != 1:
            raise RuntimeError("Open exactly one tab for the local Inspector in this Chromium session")
        page = pages[0]
        completed = asyncio.get_running_loop().create_future()

        async def handle(route):
            if route.request.method != "POST" or completed.done():
                await route.continue_()
                return
            try:
                result = await bind(route, expected)
            except Exception as exc:
                if not completed.done():
                    completed.set_exception(exc)
            else:
                if not completed.done():
                    completed.set_result(result)

        target = origin + "/api/mcp/events/subscriptions"
        await page.route(target, handle)
        print(json.dumps({"stage": "ready-for-connect"}), flush=True)
        try:
            print(json.dumps(await asyncio.wait_for(completed, args.timeout)), flush=True)
        finally:
            await page.unroute(target, handle)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cdp-url", required=True, help="Local debugging address of the Chromium instance running Inspector")
    parser.add_argument("--inspector-origin", required=True, help="Local Inspector HTTP origin, excluding the private access token")
    parser.add_argument("--consumer-ready", required=True, type=Path, help="JSON from rfc0002-playground-setup.py")
    parser.add_argument("--timeout", default=180, type=float, help="Seconds to wait for the Connect click and native response")
    asyncio.run(run(parser.parse_args()))
