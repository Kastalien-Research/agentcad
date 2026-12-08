# /// script
# requires-python = ">=3.13"
# dependencies = ["fast-agent-mcp==0.10.80"]
# ///
"""Check that the RFC writer can discover the Hub through the supplied endpoint."""

import argparse
import asyncio
import json

from rfc0002.fast_client import open_hub


async def discover(url: str) -> None:
    # The writer and recovery recipient use this same context manager to
    # connect, list both Code Mode tools and discover the Poll descriptor.
    async with open_hub(url):
        print(json.dumps({"stage": "discovery-complete", "event": "impact_detected"}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Exact modern MCP URL issued to this writer")
    asyncio.run(discover(parser.parse_args().url))
