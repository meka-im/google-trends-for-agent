import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { QueryHistoryStore } from '../src/query-history.js';
import { nullTraffic } from '../src/calibration.js';
import { dashboardRoute } from '../src/dashboard-routes.js';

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

describe('QueryHistoryStore dailyVolume reconciliation & corrupt file tolerance', () => {
  it('updates and clears dailyVolume when saveVolumeCheck replaces a measurement after a failed batch retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtfa-history-vol-sync-'));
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
      await history.saveVolumeCheck(id, {
        keyword: 'blue', requestId: 'separate', sameWindow: true, egress: 'local',
        actorRunId: null, costUsd: 0, createdAt: new Date().toISOString(), fetchedAt: null,
        estimate: { keyword: 'blue', traffic: { ...nullTraffic(), average: 860 }, points: [] },
      });
      await history.saveBatch(id, { ...partial, requestId: 'b', series: [], error: 'NETWORK_ERROR' });
      expect((await history.list())[0]?.dailyVolume).toBe(860);
      expect((await history.get(id))?.record.dailyVolume).toBe(860);

      // A newer check with the same requestId updates the badge in both list() and get().
      await history.saveVolumeCheck(id, {
        keyword: 'blue', requestId: 'separate', sameWindow: true, egress: 'local',
        actorRunId: null, costUsd: 0, createdAt: new Date().toISOString(), fetchedAt: null,
        estimate: { keyword: 'blue', traffic: { ...nullTraffic(), average: 2400 }, points: [] },
      });
      expect((await history.list())[0]?.dailyVolume).toBe(2400);
      expect((await history.get(id))?.record.dailyVolume).toBe(2400);

      // Replacing that check with a failed check (no estimate) clears the badge.
      await history.saveVolumeCheck(id, {
        keyword: 'blue', requestId: 'separate', sameWindow: true, egress: 'local',
        actorRunId: null, costUsd: 0, createdAt: new Date().toISOString(), fetchedAt: null,
        errorCode: 'NETWORK_ERROR',
      });
      expect((await history.list())[0]?.dailyVolume).toBeUndefined();
      expect((await history.get(id))?.record.dailyVolume).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reconciles dailyVolume for standalone saveVolumeCheck without saveBatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtfa-history-standalone-'));
    try {
      const history = new QueryHistoryStore(dir);
      const { id } = await history.save({
        tool: 'trends_compare', input: { keywords: ['red', 'blue'] },
        result: { ok: true, status: 'ok', onDemand: true }, egress: 'local',
        source: 'manual', defaultGeo: 'US', startedAt: Date.now(),
      });
      await history.saveVolumeCheck(id, {
        keyword: 'blue', requestId: 'check-1', sameWindow: true, egress: 'local',
        actorRunId: null, costUsd: 0, createdAt: new Date().toISOString(), fetchedAt: null,
        estimate: { keyword: 'blue', traffic: { ...nullTraffic(), average: 1200 }, points: [] },
      });
      expect((await history.list())[0]?.dailyVolume).toBe(1200);
      expect((await history.get(id))?.record.dailyVolume).toBe(1200);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips corrupt volume check entries and rejects corrupt meta/result JSON cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtfa-history-corrupt-'));
    try {
      const history = new QueryHistoryStore(dir);
      const { id } = await history.save({
        tool: 'trends_compare', input: { keywords: ['red', 'blue'] },
        result: { ok: true, status: 'ok', onDemand: true }, egress: 'local',
        source: 'manual', defaultGeo: 'US', startedAt: Date.now(),
      });
      const validCheck = {
        keyword: 'blue', requestId: 'ok', sameWindow: true, egress: 'local',
        actorRunId: null, costUsd: 0, createdAt: new Date().toISOString(), fetchedAt: null,
        estimate: { keyword: 'blue', traffic: { ...nullTraffic(), average: 999 }, points: [] },
      };
      writeFileSync(join(history.directory, `${id}.volume.json`), JSON.stringify([null, {}, 'bad', validCheck]));

      const listed = await history.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.dailyVolume).toBe(999);
      const fetched = await history.get(id);
      expect(fetched?.volumeChecks).toHaveLength(1);
      await history.saveBatch(id, { requestId: 'r1', rounds: [], runs: [], complete: false, series: [], error: 'NETWORK_ERROR' });
      expect((await history.get(id))?.record.dailyVolume).toBe(999);
      await history.saveVolumeCheck(id, { ...validCheck, requestId: 'ok-2', estimate: { keyword: 'blue', traffic: { ...nullTraffic(), average: 1500 }, points: [] } });
      expect((await history.list())[0]?.dailyVolume).toBe(1500);

      // Corrupt meta/result files return null instead of throwing.
      const badMetaId = randomUUID();
      writeFileSync(join(history.directory, `${badMetaId}.meta.json`), 'null');
      writeFileSync(join(history.directory, `${badMetaId}.json`), '{}');
      expect(await history.get(badMetaId)).toBeNull();

      const badResultId = randomUUID();
      writeFileSync(join(history.directory, `${badResultId}.meta.json`), JSON.stringify({
        id: badResultId, tool: 'trends_compare', terms: ['a'], geo: 'US', time: 'now 7-d',
        source: 'manual', egress: 'local', status: 'ok', cached: false,
        createdAt: new Date().toISOString(), fetchedAt: null, durationMs: 0,
        actorRunId: null, costUsd: 0, errorCode: null,
      }));
      writeFileSync(join(history.directory, `${badResultId}.json`), '[]');
      expect(await history.get(badResultId)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps dashboard route history badges consistent across batch retries and standalone estimates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtfa-history-route-'));
    try {
      const history = new QueryHistoryStore(dir);
      const { id } = await history.save({
        tool: 'trends_compare', input: { keywords: ['red', 'blue'] },
        result: { ok: true, status: 'ok', onDemand: true }, egress: 'local',
        source: 'manual', defaultGeo: 'US', startedAt: Date.now(),
      });
      const reqId = randomUUID();
      const route = dashboardRoute({
        settings: () => ({ egress: 'local', geo: 'US', cache: true, snapshotDir: dir }),
        execute: async () => ({ ok: true }),
        batch: async (_saved, requestId, _signal, _report, publish) => {
          await publish({ requestId, rounds: [], runs: [], complete: false,
            series: [{ keyword: 'red', traffic: { ...nullTraffic(), average: 15200 }, points: [] }] });
          await publish({ requestId, rounds: [], runs: [], complete: false, series: [], error: 'NETWORK_ERROR' });
        },
        estimate: async (_saved, term, requestId) => ({
          keyword: term, requestId, sameWindow: true, egress: 'local',
          actorRunId: null, costUsd: 0, createdAt: new Date().toISOString(), fetchedAt: null,
          estimate: { keyword: term, traffic: { ...nullTraffic(), average: 3100 }, points: [] },
        }),
      }, () => undefined);

      const batchRes = await route.fetch(new Request('http://localhost/api/gtfa.dashboard', {
        method: 'POST', body: JSON.stringify({ action: 'batch', id, requestId: reqId }),
      }));
      expect(batchRes.status).toBe(200);
      expect((await batchRes.json()).saved.record.dailyVolume).toBeUndefined();

      const estRes = await route.fetch(new Request('http://localhost/api/gtfa.dashboard', {
        method: 'POST', body: JSON.stringify({ action: 'estimate', id, term: 'blue', requestId: randomUUID() }),
      }));
      expect(estRes.status).toBe(200);
      expect((await estRes.json()).saved.record.dailyVolume).toBe(3100);

      const listRes = await route.fetch(new Request('http://localhost/api/gtfa.dashboard'));
      expect((await listRes.json()).records.find((r: { id: string }) => r.id === id)?.dailyVolume).toBe(3100);
      const getRes = await route.fetch(new Request(`http://localhost/api/gtfa.dashboard?id=${id}`));
      expect((await getRes.json()).record.dailyVolume).toBe(3100);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
