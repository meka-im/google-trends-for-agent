"""Discover gtfa-mcp tools and their required arguments with the Python MCP SDK."""

import argparse
import asyncio
import os

from mcp import Client, StdioServerParameters


def server_for(mode: str) -> StdioServerParameters:
    env = {}
    if snapshot_dir := os.getenv("GTFA_SNAPSHOT_DIR"):
        env["GTFA_SNAPSHOT_DIR"] = snapshot_dir
    if mode == "actor-public":
        token = os.getenv("APIFY_TOKEN", "").strip()
        if not token:
            raise SystemExit("Set APIFY_TOKEN before selecting actor-public.")
        env["APIFY_TOKEN"] = token
    return StdioServerParameters(
        command="gtfa-mcp", args=["--egress", mode], env=env
    )


async def discover(server: StdioServerParameters) -> dict[str, list[str]]:
    async with Client(server) as client:
        page = await client.list_tools()
        return {
            tool.name: tool.input_schema.get("required", [])
            for tool in page.tools
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--egress", choices=["local", "actor-public"], default="local")
    tools = asyncio.run(discover(server_for(parser.parse_args().egress)))
    for name, required in sorted(tools.items()):
        print(f"{name} requires {', '.join(required) or 'no arguments'}")
