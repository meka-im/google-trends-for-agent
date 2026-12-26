[← All client guides](../clients.md)

# Node.js MCP SDK

Use this guide to connect a Node application to the local `gtfa-mcp` server over stdio. The example lists tools without sending a Trends query or starting an Apify run. On a fresh install without a local baseline cache, `gtfa-mcp` starts a one-time baseline sync from `meka.im`.

## Local setup

In a Node.js 20.6+ project, install the server and the v1 SDK.

```sh
npm install google-trends-for-agent @modelcontextprotocol/sdk@1
```

Save this as `check-trends.mjs`. It resolves the installed server entry point and uses the current Node executable, so Windows does not need a shell wrapper.

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const root = import.meta.resolve('google-trends-for-agent/package.json');
const server = fileURLToPath(new URL('./dist/mcp-bin.js', root));
const mode = process.argv[2] ?? 'local';
if (!['local', 'actor-public'].includes(mode)) throw new Error('Use local or actor-public');
const token = process.env.APIFY_TOKEN;
if (mode === 'actor-public' && !token) throw new Error('Set APIFY_TOKEN first');

const client = new Client({ name: 'trends-example', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [server, '--egress', mode],
  env: mode === 'actor-public' ? { APIFY_TOKEN: token } : {},
});
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name);
  const expected = ['trends_ask', 'trends_snapshot', 'trends_compare', 'trends_now'];
  const missing = expected.filter(name => !names.includes(name));
  if (missing.length) throw new Error('Missing tools: ' + missing.join(', '));
  console.log(names);
} finally {
  await client.close();
}
```

Run `node check-trends.mjs`. The list should include `trends_ask`, `trends_snapshot`, `trends_compare` and `trends_now`. If package resolution fails, install both dependencies in the project containing the script.

## Proxies and custom settings

The SDK forwards a small default set of environment variables, including `PATH`. If you need a proxy or custom settings, add only the required variables to the transport’s `env` object. For example, add `HTTPS_PROXY: process.env.HTTPS_PROXY` if it is set. The same applies to `HTTP_PROXY`, `NO_PROXY`, `GTFA_SNAPSHOT_DIR`, `GTFA_CHART_DIR`, `GTFA_TZ` and `GTFA_BASELINES`. Avoid spreading `process.env` into the child process, as it may contain unrelated secrets.

## Optional Apify egress

Supply `APIFY_TOKEN` through your environment or secret manager, then run `node check-trends.mjs actor-public`. This starts the same server with `--egress actor-public`. Tool discovery checks the connection only. It does not verify the token. Actual queries in this mode send inputs to Apify and can incur charges.

For query arguments and response fields see the [MCP API](../mcp-api.md).
