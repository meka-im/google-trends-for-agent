# Node.js MCP SDK

Use this guide to connect a Node application to the local `gtfa-mcp` server over stdio. The example lists tools without sending a Trends query or starting an Apify run.

## Local setup

In a Node.js 24 project, install the server and the v1 SDK.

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
  if (!names.includes('trends_ask')) throw new Error('Missing trends_ask');
  console.log(names);
} finally {
  await client.close();
}
```

Run `node check-trends.mjs`. The list should include `trends_ask`, `trends_snapshot`, `trends_compare` and `trends_now`. If package resolution fails, install both dependencies in the project containing the script.

## Optional Apify egress

Supply `APIFY_TOKEN` through your environment or secret manager, then run `node check-trends.mjs actor-public`. This starts the same server with `--egress actor-public`. Tool discovery checks the connection only. It does not verify the token. Actual queries in this mode send inputs to Apify and can incur charges.

For query arguments and response fields see the [MCP API](../mcp-api.md). See [client setup](../clients.md) for other hosts.
