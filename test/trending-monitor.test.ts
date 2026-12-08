import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TrendingMonitorStore,
  diffSnapshotItems,
  filterMonitorItems,
  refreshMonitorRule,
  startTrendingScheduler,
} from '../src/trending-monitor.js';
import { TRENDING_GROWTH_CAP_PCT, trendingGrowthLabel } from '../src/trending.js';
import { createTrendingMonitorBoundary, trendingMonitorRoute } from '../src/trending-monitor-route.js';
import type { TrendingItem } from '../src/trending.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function makeItem(overrides: Partial<TrendingItem> = {}): TrendingItem {
  return {
    rank: 1,
    title: 'Grok Build',
    query: 'grok build',
    geo: 'US',
    volume: 50_000,
    volumeLabel: '50K+',
    growthPct: 1000,
    categoryIds: [18],
    categories: ['Technology'],
    startedAt: '2026-12-01T07:00:00.000Z',
    endedAt: null,
    active: true,
    relatedQueries: ['cursor grok build', 'grok bot'],
    newsCount: 12,
    ...overrides,
  };
}

function mockTrendingHtml(items: Array<{ title: string; query: string; geo: string; volume: number; growthPct: number; categoryIds: number[] }>): string {
  const rows = items.map(i => [
    i.title, null, i.geo, [1764572400], null, null, i.volume, null, i.growthPct, ['related a'], i.categoryIds, [['news1']], i.query,
  ]);
  return `<script>AF_initDataCallback({key: 'ds:0', hash: '1', data: [null, ${JSON.stringify(rows)}]});</script>`;
}

describe('Trending Now monitor', () => {
  it('computes baseline, NEW, and SURGING diffs cleanly', () => {
    const first = diffSnapshotItems(undefined, [
      makeItem({ title: 'Alpha', query: 'alpha', volume: 10_000, volumeLabel: '10K+' }),
      makeItem({ rank: 2, title: 'Beta', query: 'beta', volume: 20_000, volumeLabel: '20K+' }),
    ]);
    expect(first.newCount).toBe(0);
    expect(first.surgingCount).toBe(0);
    expect(first.items.every(i => i.diffStatus === 'steady')).toBe(true);

    const second = diffSnapshotItems(first.items, [
      makeItem({ title: 'Alpha', query: 'alpha', volume: 50_000, volumeLabel: '50K+' }),
      makeItem({ rank: 2, title: 'Beta', query: 'beta', volume: 20_000, volumeLabel: '20K+' }),
      makeItem({ rank: 3, title: 'Grok Build', query: 'grok build', volume: 50_000, volumeLabel: '50K+' }),
    ]);
    expect(second.newCount).toBe(1);
    expect(second.surgingCount).toBe(1);
    expect(second.items[0]).toMatchObject({ title: 'Grok Build', diffStatus: 'new' });
    expect(second.items[1]).toMatchObject({ title: 'Alpha', diffStatus: 'surging', previousVolumeLabel: '10K+' });
    expect(second.items[2]).toMatchObject({ title: 'Beta', diffStatus: 'steady' });
  });

  it('filters locally by category, volume, include/exclude keywords, search and onlyChanges', () => {
    const items = [
      { ...makeItem({ title: 'Grok Build', query: 'grok build', categoryIds: [18], volume: 50_000 }), diffStatus: 'new' as const },
      { ...makeItem({ title: 'NBA Finals', query: 'nba finals', categoryIds: [17], volume: 200_000, relatedQueries: ['nba score'] }), diffStatus: 'steady' as const },
      { ...makeItem({ title: 'Cursor Agent', query: 'cursor agent', categoryIds: [18], volume: 10_000, relatedQueries: ['cursor ide'] }), diffStatus: 'surging' as const },
    ];
    expect(filterMonitorItems(items, { categories: [18], minVolume: 20_000 }).map(i => i.title)).toEqual(['Grok Build']);
    expect(filterMonitorItems(items, { search: 'grok -nba' }).map(i => i.title)).toEqual(['Grok Build']);
    expect(filterMonitorItems(items, { onlyChanges: true }).map(i => i.title)).toEqual(['Grok Build', 'Cursor Agent']);
    expect(filterMonitorItems(items, { excludeKeywords: ['nba'] }).map(i => i.title)).toEqual(['Grok Build', 'Cursor Agent']);
  });

  it('fetches free via local direct by default and only uses Actor fallback when enabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-'));
    dirs.push(dir);
    const store = new TrendingMonitorStore(dir);
    const initial = await store.load();
    const ruleId = initial.rules[0]!.id;

    // 1. Local succeeds -> Actor fallback never called, cost $0
    const actorFallback = vi.fn();
    const okTransport = vi.fn(async () => ({
      status: 200,
      headers: {},
      body: mockTrendingHtml([{ title: 'Grok Build', query: 'grok build', geo: 'US', volume: 50_000, growthPct: 1000, categoryIds: [18] }]),
    }));
    const res1 = await refreshMonitorRule({ store, ruleId, localTransport: okTransport, actorFallback });
    expect(res1.snapshot.egressUsed).toBe('local');
    expect(res1.snapshot.costUsd).toBe(0);
    expect(actorFallback).not.toHaveBeenCalled();

    // 2. Local fails (429) & allowActorFallback=false -> Actor fallback STILL not called
    const failTransport = vi.fn(async () => ({ status: 429, headers: {}, body: '' }));
    const res2 = await refreshMonitorRule({ store, ruleId, localTransport: failTransport, actorFallback });
    expect(res2.snapshot.status).toBe('error');
    expect(actorFallback).not.toHaveBeenCalled();
    expect(res2.state.pausedUntil).toBeTruthy();

    // 3. Enable allowActorFallback -> Actor fallback invoked on local failure
    await store.saveRule({ ...initial.rules[0]!, allowActorFallback: true });
    actorFallback.mockResolvedValueOnce({
      egress: 'actor-public',
      envelope: {
        ok: true,
        status: 'ok',
        hours: 4,
        byGeo: [{ geo: 'US', ok: true, items: [{ rank: 1, title: 'DeepSeek V4', query: 'deepseek v4', volume: 100_000, volumeLabel: '100K+', growthPct: 900, startedAt: '2026-12-01T07:00:00Z', endedAt: null, active: true, categoryIds: [18], categories: ['Technology'] }] }],
        meta: { actorUsageUsd: 0.0003 },
      },
    });
    const res3 = await refreshMonitorRule({ store, ruleId, localTransport: failTransport, actorFallback });
    expect(actorFallback).toHaveBeenCalledOnce();
    expect(res3.snapshot.egressUsed).toBe('actor-public');
    expect(res3.snapshot.costUsd).toBe(0.0003);
    expect(res3.snapshot.newCount).toBe(1);
    expect(res3.state.events[0]).toMatchObject({ title: 'DeepSeek V4', type: 'new' });
  });

  it('serves GET/POST on /api/gtfa.trending without upstream traffic on GET', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-route-'));
    dirs.push(dir);
    const transport = vi.fn(async () => ({
      status: 200,
      headers: {},
      body: mockTrendingHtml([{ title: 'Claude MCP', query: 'claude mcp', geo: 'US', volume: 20_000, growthPct: 500, categoryIds: [18] }]),
    }));
    const boundary = createTrendingMonitorBoundary({ getSnapshotDir: () => dir, localTransport: transport });
    const route = trendingMonitorRoute(boundary, () => undefined);

    const getRes = await (await route.fetch(new Request('http://localhost/api/gtfa.trending'))).json();
    expect(getRes.ok).toBe(true);
    expect(getRes.state.rules.length).toBeGreaterThanOrEqual(2);
    expect(transport).not.toHaveBeenCalled();

    const ruleId = getRes.state.rules[0].id;
    const refreshRes = await (await route.fetch(new Request('http://localhost/api/gtfa.trending', {
      method: 'POST',
      body: JSON.stringify({ action: 'refresh', ruleId }),
    }))).json();
    expect(refreshRes.ok).toBe(true);
    expect(refreshRes.snapshot.items).toHaveLength(1);
    expect(transport).toHaveBeenCalledOnce();
  });

  it('caps R3 growth at 1000%+ on snapshot items and diff events, never showing the raw value', async () => {
    expect(TRENDING_GROWTH_CAP_PCT).toBe(1000);
    expect(trendingGrowthLabel(999)).toBe('999%');
    expect(trendingGrowthLabel(5000)).toBe('1000%+');
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-cap-'));
    dirs.push(dir);
    const store = new TrendingMonitorStore(dir);
    const ruleId = (await store.load()).rules[0]!.id;
    const html = (rows: Array<{ title: string; query: string; volume: number; growthPct: number }>) => mockTrendingHtml(rows.map(r => ({ ...r, geo: 'US', categoryIds: [18] })));
    let body = html([{ title: 'Alpha', query: 'alpha', volume: 10_000, growthPct: 300 }]);
    const transport = vi.fn(async () => ({ status: 200, headers: {}, body }));
    await refreshMonitorRule({ store, ruleId, localTransport: transport });
    body = html([{ title: 'Alpha', query: 'alpha', volume: 10_000, growthPct: 300 }, { title: 'Hot Term', query: 'hot term', volume: 90_000, growthPct: 4800 }]);
    const { snapshot, state } = await refreshMonitorRule({ store, ruleId, localTransport: transport });
    const hot = snapshot.items.find(i => i.title === 'Hot Term')!;
    expect(hot).toMatchObject({ diffStatus: 'new', growthPct: 4800, growthLabel: '1000%+', growthCapped: true });
    expect(snapshot.items.find(i => i.title === 'Alpha')).toMatchObject({ growthLabel: '300%', growthCapped: false });
    expect(state.events[0]).toMatchObject({ title: 'Hot Term', growthLabel: '1000%+' });
  });

  it('diffs multi-region rules per geo so the same query in another region is NEW', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-geo-'));
    dirs.push(dir);
    const store = new TrendingMonitorStore(dir);
    const saved = await store.saveRule({
      name: 'US+GB', geos: ['us', 'gb'], hours: 4, categories: [], minVolume: 0, includeKeywords: [], excludeKeywords: [],
      intervalMinutes: 0, allowActorFallback: false, dailyCap: 12,
    });
    const rule = saved.rules.at(-1)!;
    expect(rule.geos).toEqual(['US', 'GB']);
    let gbRows = [{ title: 'Shared', query: 'shared', volume: 10_000, growthPct: 100 }];
    const transport = vi.fn(async (req: { url: string }) => {
      const geo = new URL(req.url).searchParams.get('geo')!;
      const rows = geo === 'GB' ? gbRows : [{ title: 'Shared', query: 'shared', volume: 10_000, growthPct: 100 }];
      return { status: 200, headers: {}, body: mockTrendingHtml(rows.map(r => ({ ...r, geo, categoryIds: [18] }))) };
    });
    const first = await refreshMonitorRule({ store, ruleId: rule.id, localTransport: transport, minIntervalMs: 0 });
    expect(first.snapshot.items.map(i => `${i.geo}:${i.diffStatus}`).sort()).toEqual(['GB:steady', 'US:steady']);
    gbRows = [{ title: 'Shared', query: 'shared', volume: 40_000, growthPct: 100 }, { title: 'GB Only', query: 'gb only', volume: 5_000, growthPct: 50 }];
    const second = await refreshMonitorRule({ store, ruleId: rule.id, localTransport: transport, minIntervalMs: 0 });
    expect(second.snapshot.items.map(i => `${i.geo}:${i.title}:${i.diffStatus}`).sort()).toEqual(['GB:GB Only:new', 'GB:Shared:surging', 'US:Shared:steady']);
    expect(second.snapshot).toMatchObject({ newCount: 1, surgingCount: 1, unreadCount: 2 });
  });

  it('keeps rule edits made during a slow refresh and refuses to resurrect a deleted rule', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-race-'));
    dirs.push(dir);
    const store = new TrendingMonitorStore(dir);
    const ruleId = (await store.load()).rules[0]!.id;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transport = vi.fn(async () => {
      await gate;
      return { status: 200, headers: {}, body: mockTrendingHtml([{ title: 'Alpha', query: 'alpha', geo: 'US', volume: 10_000, growthPct: 10, categoryIds: [18] }]) };
    });
    const pending = refreshMonitorRule({ store, ruleId, localTransport: transport });
    await vi.waitFor(() => expect(transport).toHaveBeenCalled());
    await store.saveRule({ name: 'Added mid-refresh', geos: ['JP'], hours: 24, categories: [], minVolume: 0, includeKeywords: [], excludeKeywords: [], intervalMinutes: 0, allowActorFallback: false, dailyCap: 12 });
    release();
    const { state } = await pending;
    expect(state.rules.map(r => r.name)).toContain('Added mid-refresh');
    expect((await store.load()).snapshots[ruleId]!.items).toHaveLength(1);

    let release2!: () => void;
    const gate2 = new Promise<void>(resolve => { release2 = resolve; });
    const slow = vi.fn(async () => { await gate2; return { status: 200, headers: {}, body: mockTrendingHtml([]) }; });
    const doomed = refreshMonitorRule({ store, ruleId, localTransport: slow });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    await store.deleteRule(ruleId);
    release2();
    await expect(doomed).rejects.toThrow('Monitor rule not found.');
    expect((await store.load()).snapshots[ruleId]).toBeUndefined();
  });

  it('validates rule input at the store and route boundary and redacts secrets in errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-valid-'));
    dirs.push(dir);
    const store = new TrendingMonitorStore(dir);
    const base = { name: 'r', geos: ['US'], hours: 4 as const, categories: [], minVolume: 0, includeKeywords: [], excludeKeywords: [], intervalMinutes: 0 as const, allowActorFallback: false, dailyCap: 12 };
    await expect(store.saveRule({ ...base, geos: ['ZZ'] })).rejects.toThrow(/Unsupported geo/);
    for (let i = 0; i < 18; i++) await store.saveRule({ ...base, name: `r${i}` });
    await expect(store.saveRule({ ...base, name: 'overflow' })).rejects.toThrow(/Maximum 20/);
    // A client-chosen id for a new rule is ignored; ids are always server generated.
    const fresh = new TrendingMonitorStore(await mkdtemp(join(tmpdir(), 'gtfa-tm-id-')));
    dirs.push(fresh.filePath.replace(/\/trending-monitor\.json$/, ''));
    const withId = await fresh.saveRule({ ...base, id: 'attacker-chosen' });
    expect(withId.rules.some(r => r.id === 'attacker-chosen')).toBe(false);

    const secret = 'sk-live-0123456789abcdef';
    const route = trendingMonitorRoute({
      getSnapshotDir: () => dir,
      refreshRule: async () => { throw new Error(`upstream failed Bearer ${secret} DEEPSEEK_API_KEY=${secret}\n    at secretFrame (/Users/x/file.ts:1:1)`); },
    }, () => undefined);
    const ruleId = (await store.load()).rules[0]!.id;
    const res = await route.fetch(new Request('http://localhost/api/gtfa.trending', { method: 'POST', body: JSON.stringify({ action: 'refresh', ruleId }) }));
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('secretFrame');
    expect(text).not.toContain('DEEPSEEK_API_KEY');
    for (const bad of [{ action: 'saveRule', rule: { ...base, name: 'x'.repeat(61) } }, { action: 'saveRule', rule: { ...base, geos: [] } }, { action: 'saveRule', rule: { ...base, geos: ['US', 'GB', 'JP', 'DE', 'FR', 'CA'] } }, { action: 'saveRule', rule: { ...base, dailyCap: 99 } }, { action: 'refresh' }, { action: 'saveRule', rule: { ...base, rogue: true } }]) {
      const r = await route.fetch(new Request('http://localhost/api/gtfa.trending', { method: 'POST', body: JSON.stringify(bad) }));
      expect(r.status).toBe(400);
    }
    expect((await route.fetch(new Request('http://localhost/api/gtfa.trending', { method: 'DELETE' }))).status).toBe(405);
  });

  it('writes state atomically and passes the caller AbortSignal to the local fetch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-abort-'));
    dirs.push(dir);
    const store = new TrendingMonitorStore(dir);
    const ruleId = (await store.load()).rules[0]!.id;
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const transport = vi.fn(async (req: { signal?: AbortSignal }) => { seen = req.signal; controller.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
    await expect(refreshMonitorRule({ store, ruleId, localTransport: transport, signal: controller.signal })).rejects.toThrow();
    // The shared in-flight fetch owns a derived signal that is aborted once its (only) caller aborts.
    expect(seen).toBeInstanceOf(AbortSignal);
    expect(seen!.aborted).toBe(true);
    await store.save(await store.load());
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('scheduler refreshes only due interval rules, serialises ticks, and leaves no timers after teardown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-tm-sched-'));
    dirs.push(dir);
    const store = new TrendingMonitorStore(dir);
    const clear = vi.spyOn(globalThis, 'clearInterval');
    const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    // Default presets are manual-only, so nothing fires until a rule opts in.
    let inFlight = 0, maxInFlight = 0;
    const refresh = vi.fn(async (_id: string, _signal: AbortSignal) => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await pause(40);
      inFlight--;
    });
    const stop = startTrendingScheduler({ getStore: () => store, refresh, intervalMs: 10 });
    await pause(60);
    expect(refresh).not.toHaveBeenCalled();
    const saved = await store.saveRule({ name: 'hourly', geos: ['US'], hours: 4, categories: [], minVolume: 0, includeKeywords: [], excludeKeywords: [], intervalMinutes: 60, allowActorFallback: false, dailyCap: 12 });
    const hourly = saved.rules.at(-1)!;
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(refresh.mock.calls[0]![0]).toBe(hourly.id);
    const signal = refresh.mock.calls[0]![1];
    expect(signal.aborted).toBe(false);
    stop();
    expect(signal.aborted).toBe(true);
    expect(clear).toHaveBeenCalledOnce();
    await pause(120);
    const callsAfterStop = refresh.mock.calls.length;
    await pause(80);
    expect(refresh).toHaveBeenCalledTimes(callsAfterStop);
    expect(maxInFlight).toBe(1);
    clear.mockRestore();
  });
});
