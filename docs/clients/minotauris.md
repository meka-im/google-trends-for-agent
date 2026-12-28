# Minotauris Setup Guide

[← All client guides](../clients.md)

Minotauris is an MCP client desktop app. It connects to `google-trends-for-agent` over **local stdio** (all four direct `trends_*` tools, no Apify account, Node.js >= 20) or **Apify's hosted remote HTTP MCP** (OAuth, Actor tool).

## Option 1: Local stdio MCP (4 direct `trends_*` tools)

Requires **Node.js >= 20** on the machine that runs Minotauris.

1. Open **Settings → Connections → Add connection**.
2. Fill in **Connection ID** (for example `google-trends`) and **Display Name** (for example `Google Trends`).
3. Set **Method** to **Local command**.
4. Set **Command** to `npx`.
5. In **Options**, enter one argument per line:

   ```text
   -y
   -p
   google-trends-for-agent
   gtfa-mcp
   ```

6. Under **Sign in**, choose **None**.
7. Choose **Add connection**. Minotauris tests the connection, discovers the tools, and shows `Connected · 4 tools`.

For Apify cloud egress through the same local server, add the arguments `--egress actor-public` and an environment value `APIFY_TOKEN` in the connection, as shown in the [main README](../../README.md#remote-mcp--cloud-egress-options).

## Option 2: Remote Apify Streamable HTTP MCP

1. Open **Settings → Connections → Add connection**.
2. Fill in **Connection ID** and **Display Name**.
3. Set **Method** to **Web address**.
4. Paste the address:

   ```text
   https://mcp.apify.com?tools=meka.im/google-trends-for-agent
   ```

5. Under **Sign in**, choose **Browser sign-in** and complete Apify OAuth (`full_api_access` scope). Or choose **Access key** and paste your Apify token as `Authorization: Bearer <token>`.
6. Choose **Add connection**.

This route runs the Actor on demand. The gateway exposes an Actor tool (for example `meka-dot-im--google-trends-for-agent`) plus run, Dataset, key-value-store and abort helpers, not the four direct `trends_*` names. Pass `toolRequest` (`trends_snapshot` uses `term`; `trends_compare` uses `keywords` + `calibrate: true`) and read `TOOL_RESPONSE` from the run's key-value store. See [shared `toolRequest` examples](../clients.md#calling-the-actor-via-remote-mcp-or-connector-shared-schema).

## Tools

The agent sees connected tools as `mcp.<connectionId>.<toolName>` (also through `mcp.list` and `mcp.call`).

| Tool | What it does |
| --- | --- |
| `trends_ask` | Interest, popular/rising queries, top regions, optional verdict and diff (default `US`, `now 7-d`). |
| `trends_snapshot` | Calibrated searches/day, calibration and traffic summaries, verdict, `chart7d`/`traffic7d`. |
| `trends_compare` | Relative 0–100 interest for 1–5 keywords on one scale; `calibrate: true` adds `batchVolume`. |
| `trends_now` | Trending Now by country with rank, growth, categories and links. |

Inputs and fields: [reference](../reference.md) and [MCP field guide](../mcp-api.md).

> **Unofficial. Not affiliated with or endorsed by Google.** This project calls undocumented public Google Trends endpoints that can change or fail without notice.
