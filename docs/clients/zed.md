# Zed setup guide

[← All client guides](../clients.md)

Run the MCP server locally over stdio. Choose one configuration below. Both expose the same four tools in Zed. The difference is where the server sends your queries.

## Install once

With Node.js 20 or later, install the package so Zed can start the server directly.

```sh
npm install -g google-trends-for-agent
```

Open your **user** settings JSON in Zed. If it already has a `context_servers` object, add just the `google-trends` entry inside it. Keep other servers in place. See [Zed's custom MCP server settings](https://zed.dev/docs/ai/mcp).

## Local queries

The explicit `--egress local` sends requests directly from your machine even if Zed inherits `GTFA_EGRESS=actor-public`. No Apify account is required.

```json
{
  "context_servers": {
    "google-trends": {
      "command": "gtfa-mcp",
      "args": ["--egress", "local"]
    }
  }
}
```

## Optional Apify queries

To route queries through the public Actor, replace the previous entry with the one below. The server still runs locally over stdio. Actor calls can incur charges.

```json
{
  "context_servers": {
    "google-trends": {
      "command": "gtfa-mcp",
      "args": ["--egress", "actor-public"],
      "env": {
        "APIFY_TOKEN": "<your-apify-token>"
      }
    }
  }
}
```

Replace the placeholder only in private user settings. This stores the token as plain text. Keep it out of project settings, version control and shared configuration.

## Check the connection

1. Open **Settings → AI → MCP Servers** and check the status of `google-trends`.
2. Look for `trends_ask`, `trends_snapshot`, `trends_compare` and `trends_now` in the server's tools. Listing tools checks startup without running a Trends query or a paid Actor call.
3. If Zed cannot find the command, run `command -v gtfa-mcp` on macOS or Linux, or `where.exe gtfa-mcp` on Windows. Use the full path for `command` and make sure Zed can also find Node.js.

To switch back to direct queries, restore the local entry and remove the token.
