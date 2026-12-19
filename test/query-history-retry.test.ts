import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { QueryHistoryStore } from '../src/query-history.js';
import { nullTraffic } from '../src/calibration.js';

it('recomputes the history badge when a retry replaces an incomplete batch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gtfa-history-retry-'));
  try {
    const history = new QueryHistoryStore(dir);
    const { id } = await history.save({
      tool: 'trends_compare', input: { keywords: ['red', 'blue'] },
      result: { ok: true, status: 'ok', onDemand: true }, egress: 'local',
      source: 'manual', defaultGeo: 'US', startedAt: Date.now(),
    });
    const partial = { requestId: 'a', rounds: [], runs: [], complete: false,
      series: [{ keyword: 'red', traffic: { ...nullTraffic(), average: 15200 }, points: [] }] };
    await history.saveBatch(id, partial);
    expect((await history.list())[0]?.dailyVolume).toBe(15200);
    await history.saveBatch(id, { ...partial, requestId: 'b', series: [], error: 'NETWORK_ERROR' });
    expect((await history.list())[0]?.dailyVolume).toBeUndefined();
    expect((await history.get(id))?.record.dailyVolume).toBeUndefined();
    await history.saveBatch(id, { ...partial, requestId: 'c' });
    expect((await history.list())[0]?.dailyVolume).toBe(15200);

    // A separate measurement still supports a badge after a failed batch retry.
    await history.saveVolumeCheck(id, {
      keyword: 'blue', requestId: 'separate', sameWindow: true, egress: 'local',
      actorRunId: null, costUsd: 0, createdAt: new Date().toISOString(), fetchedAt: null,
      estimate: { keyword: 'blue', traffic: { ...nullTraffic(), average: 860 }, points: [] },
    });
    await history.saveBatch(id, { ...partial, requestId: 'd', series: [], error: 'NETWORK_ERROR' });
    expect((await history.list())[0]?.dailyVolume).toBe(860);
    expect((await history.get(id))?.record.dailyVolume).toBe(860);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
