[← All client guides](../clients.md)

# Python MCP SDK

Use this Python example to check the connection and inspect required arguments before sending a query. It starts `gtfa-mcp` over stdio, reads the tools' JSON schemas with `list_tools()` and closes the session. It makes no Trends query and starts no Actor run. On a fresh install the server can still sync its baseline catalog once from `meka.im`.

## Local setup

Use Node.js 20 or later and Python 3.10 or later. In an activated Python virtual environment, install the SDK and put the server on your PATH.

```sh
python -m pip install "mcp==2.3.0"
npm install -g google-trends-for-agent
```

Save [check_trends.py](check_trends.py) locally and run it from the same directory. From a repository checkout, the file is in `docs/clients/`.

```sh
python check_trends.py --egress local
```

This passes `--egress local` to the server, even if your shell sets another mode. It requires no Apify account. Expect these four lines from the current server.

```text
trends_ask requires term
trends_compare requires keywords
trends_now requires no arguments
trends_snapshot requires term
```

In an async Python application or notebook, import the helpers instead of starting a second event loop.

```python
from check_trends import discover, server_for

required = await discover(server_for("local"))
print(required["trends_compare"])  # ['keywords']
```

## Optional Apify egress

Supply `APIFY_TOKEN` through your environment or secret manager. Keep it out of source files and command arguments.

```sh
python check_trends.py --egress actor-public
```

The script still launches the local server. It forwards the token only for `--egress actor-public`. Discovery alone cannot verify the token. Calling a tool in this mode sends inputs to Apify and can incur charges.

## Troubleshooting

- If the SDK cannot find `gtfa-mcp`, check that the Python process can see the npm global bin directory and Node.js. Restart your IDE or notebook kernel after changing PATH.
- If you already have a baseline cache, set `GTFA_SNAPSHOT_DIR` to its directory. The example passes this path explicitly. Add any other required server settings individually instead of forwarding your entire environment.

See the [MCP API](../mcp-api.md) for optional arguments and response fields.

From a source checkout with the SDK installed, run `npm run build` and then `python -m unittest test.test_python_sdk` to exercise both routes against the local build. The test uses a temporary baseline cache and a placeholder token.
