import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cleanupTempDir } from './npm-runner.mjs';

const EXPECTED_TOOLS = [
  'trends_ask',
  'trends_compare',
  'trends_now',
  'trends_snapshot',
];

const root = import.meta.resolve('../package.json');
const server = fileURLToPath(new URL('./dist/mcp-bin.js', root));
const tempDir = await mkdtemp(join(tmpdir(), 'gtfa-mcp-smoke-'));
const modes = {};

try {
  for (const mode of ['local', 'actor-public']) {
    const client = new Client({ name: 'gtfa-mcp-stdio-smoke', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [server, '--egress', mode],
      env: {
        GTFA_SNAPSHOT_DIR: tempDir,
        ...(mode === 'actor-public' ? { APIFY_TOKEN: 'smoke-test-placeholder-token' } : {}),
      },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map(tool => tool.name).sort();
      assert.deepEqual(names, EXPECTED_TOOLS, `Unexpected MCP tool list in ${mode} mode: ${names.join(', ')}`);
      modes[mode] = names;
    } finally {
      await client.close();
    }
  }
  console.log(JSON.stringify({
    ok: true,
    platform: process.platform,
    node: process.version,
    modes,
  }));
} finally {
  await cleanupTempDir(tempDir);
}
