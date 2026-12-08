import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TRENDING_MONITOR_FILE, TrendingMonitorStore, refreshMonitorRule, startTrendingScheduler } from '../src/trending-monitor.js';
import { createTrendingMonitorBoundary, trendingMonitorRoute } from '../src/trending-monitor-route.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async (prefix: string) => { const d = await mkdtemp(join(tmpdir(), prefix)); dirs.push(d); return d; };

const html = (rows: Array<{ title: string; query: string; geo?: string; volume?: number }>) => {
  const data = rows.map(r => [r.title, null, r.geo ?? 'US', [1764572400], null, null, r.volume ?? 10_000, null, 100, ['related a'], [18], [['news1']], r.query]);
  return `<script>AF_initDataCallback({key: 'ds:0', hash: '1', data: [null, ${JSON.stringify(data)}]});</script>`;
};
const ok = (rows: Parameters<typeof html>[0]) => ({ status: 200, headers: {}, body: html(rows) });
const limited = { status: 429, headers: {}, body: '' };
const base = { name: 'r', geos: ['US'], hours: 4 as const, categories: [], minVolume: 0, includeKeywords: [], excludeKeywords: [], intervalMinutes: 0 as const, allowActorFallback: false, dailyCap: 12 };

describe('refreshMonitorRule in-flight sharing', () => {
  it('shares one upstream fetch between concurrent refreshes (scheduler + manual route) of the same rule', async () => {
    const dir = await tmp('gtfa-tm-inflight-');
    const store = new TrendingMonitorStore(dir);
    const [ruleA, ruleB] = (await store.load()).rules;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transport = vi.fn(async () => { await gate; return ok([{ title: 'Alpha', query: 'alpha' }]); });

    const scheduled = refreshMonitorRule({ store, ruleId: ruleA!.id, localTransport: transport, isScheduled: true });
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    const route = trendingMonitorRoute(createTrendingMonitorBoundary({ getSnapshotDir: () => dir, localTransport: transport }), () => undefined);
    const manual = route.fetch(new Request('http://localhost/api/gtfa.trending', { method: 'POST', body: JSON.stringify({ action: 'refresh', ruleId: ruleA!.id }) }));
    const joined = refreshMonitorRule({ store, ruleId: ruleA!.id, localTransport: transport });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(transport).toHaveBeenCalledTimes(1);
    release();
    const [first, second, res] = await Promise.all([scheduled, joined, manual]);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(second.snapshot).toBe(first.snapshot);
    expect((await res.json()).ok).toBe(true);
    expect((await store.load()).dailyRuns.byRule?.[ruleA!.id]).toBe(1);

    // A later refresh is a new fetch, and a different rule is never blocked by A's in-flight entry.
    await refreshMonitorRule({ store, ruleId: ruleA!.id, localTransport: transport });
    await refreshMonitorRule({ store, ruleId: ruleB!.id, localTransport: transport });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('lets a joined caller abort without cancelling the shared fetch', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-join-abort-'));
    const ruleId = (await store.load()).rules[0]!.id;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const transport = vi.fn(async () => { await gate; return ok([{ title: 'Alpha', query: 'alpha' }]); });
    const first = refreshMonitorRule({ store, ruleId, localTransport: transport });
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    const controller = new AbortController();
    const joined = refreshMonitorRule({ store, ruleId, localTransport: transport, signal: controller.signal });
    controller.abort();
    await expect(joined).rejects.toBeDefined();
    release();
    expect((await first).snapshot.items).toHaveLength(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe('shared in-flight abort isolation', () => {
  it('keeps the fetch alive for a joined caller when the owner aborts, and aborts it only when all callers abort', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-owner-abort-'));
    const ruleId = (await store.load()).rules[0]!.id;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let upstream: AbortSignal | undefined;
    const transport = vi.fn(async (req: { signal?: AbortSignal }) => { upstream = req.signal; await gate; return ok([{ title: 'Alpha', query: 'alpha' }]); });
    const owner = new AbortController();
    const joiner = new AbortController();
    const ownerRun = refreshMonitorRule({ store, ruleId, localTransport: transport, signal: owner.signal });
    const ownerSettled = ownerRun.catch(error => error);
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    const joinedRun = refreshMonitorRule({ store, ruleId, localTransport: transport, signal: joiner.signal });
    owner.abort();
    expect(await ownerSettled).toBeDefined();
    expect(upstream!.aborted).toBe(false);
    release();
    const { snapshot } = await joinedRun;
    expect(snapshot.items).toHaveLength(1);
    expect(transport).toHaveBeenCalledTimes(1);

    // Everyone aborting cancels the shared upstream request; a later caller starts a fresh fetch.
    const a = new AbortController();
    const b = new AbortController();
    const slow = vi.fn(async (req: { signal?: AbortSignal }) => { upstream = req.signal; await new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))); return ok([]); });
    const first = refreshMonitorRule({ store, ruleId, localTransport: slow, signal: a.signal }).catch(error => error);
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    const second = refreshMonitorRule({ store, ruleId, localTransport: slow, signal: b.signal }).catch(error => error);
    a.abort();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(upstream!.aborted).toBe(false);
    b.abort();
    await Promise.all([first, second]);
    expect(upstream!.aborted).toBe(true);
    const fresh = vi.fn(async () => ok([{ title: 'Beta', query: 'beta' }]));
    expect((await refreshMonitorRule({ store, ruleId, localTransport: fresh })).snapshot.items).toHaveLength(1);
    expect(fresh).toHaveBeenCalledTimes(1);
  });
});

describe('Actor fallback error sanitization', () => {
  it('redacts secrets in envelope errors, per-geo errors and thrown errors', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-fb-'));
    const saved = await store.saveRule({ ...base, allowActorFallback: true });
    const ruleId = saved.rules.at(-1)!.id;
    const secret = 'sk-live-0123456789abcdef';
    const fail = vi.fn(async () => limited);

    const envelopeErr = vi.fn(async () => ({ egress: 'actor-public' as const, envelope: { ok: false, byGeo: [], hours: 4, error: { code: 'ACTOR_FAILED', message: `boom Bearer ${secret}\n    at x (/Users/me/file.ts:1:1)` } } as never }));
    const a = await refreshMonitorRule({ store, ruleId, localTransport: fail, actorFallback: envelopeErr });
    expect(a.snapshot.errorMessage).not.toContain(secret);
    expect(a.snapshot.errorMessage).not.toContain('/Users/me');
    expect(a.snapshot.errorMessage).toContain('boom');

    const geoErr = vi.fn(async () => ({ egress: 'actor-public' as const, envelope: { ok: true, hours: 4, byGeo: [{ geo: 'US', ok: false, items: [], error: { code: 'UPSTREAM', message: `bad https://x.test/?token=${secret}&a=1 OPENAI_API_KEY=${secret}` } }] } as never }));
    const b = await refreshMonitorRule({ store, ruleId, localTransport: fail, actorFallback: geoErr });
    expect(b.snapshot.errorMessage).toBeTruthy();
    expect(b.snapshot.errorMessage).not.toContain(secret);
    expect(b.snapshot.errorMessage).not.toContain('OPENAI_API_KEY');

    const thrown = vi.fn(async () => { throw new Error(`down Bearer ${secret}`); });
    const c = await refreshMonitorRule({ store, ruleId, localTransport: fail, actorFallback: thrown });
    expect(c.snapshot.errorMessage).not.toContain(secret);
  });
});

describe('per-rule dailyCap and pause handling', () => {
  it('counts runs per rule so one rule hitting its cap does not block another', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-cap-'));
    await store.saveRule({ ...base, name: 'A', intervalMinutes: 60, dailyCap: 1 });
    const saved = await store.saveRule({ ...base, name: 'B', intervalMinutes: 60, dailyCap: 1 });
    const a = saved.rules.find(r => r.name === 'A')!;
    const b = saved.rules.find(r => r.name === 'B')!;
    const today = new Date().toISOString().slice(0, 10);
    await store.update(state => ({ ...state, dailyRuns: { date: today, count: 1, byRule: { [a.id]: 1 } } }));
    const refreshed: string[] = [];
    const stop = startTrendingScheduler({ getStore: () => store, refresh: async id => { refreshed.push(id); }, intervalMs: 10 });
    await vi.waitFor(() => expect(refreshed.length).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 60));
    stop();
    expect(new Set(refreshed)).toEqual(new Set([b.id]));
  });

  it('records per-rule and global counts that survive reload', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-counts-'));
    const [r1, r2] = (await store.load()).rules;
    const transport = vi.fn(async () => ok([{ title: 'Alpha', query: 'alpha' }]));
    await refreshMonitorRule({ store, ruleId: r1!.id, localTransport: transport });
    await refreshMonitorRule({ store, ruleId: r1!.id, localTransport: transport });
    await refreshMonitorRule({ store, ruleId: r2!.id, localTransport: transport });
    const { dailyRuns } = await store.load();
    expect(dailyRuns.count).toBe(3);
    expect(dailyRuns.byRule).toEqual({ [r1!.id]: 2, [r2!.id]: 1 });
    const afterDelete = await store.deleteRule(r1!.id);
    expect(afterDelete.dailyRuns.byRule).toEqual({ [r2!.id]: 1 });
  });

  it('keeps rule A rate-limit pause when rule B succeeds, and lifts it once A recovers', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-pause-'));
    const [a, b] = (await store.load()).rules;
    const good = vi.fn(async () => ok([{ title: 'Alpha', query: 'alpha' }]));
    const bad = vi.fn(async () => limited);

    const paused = await refreshMonitorRule({ store, ruleId: a!.id, localTransport: bad });
    expect(paused.state.pausedUntil).toBeTruthy();
    expect(paused.state.pausedRuleId).toBe(a!.id);
    const pausedUntil = paused.state.pausedUntil;

    const afterB = await refreshMonitorRule({ store, ruleId: b!.id, localTransport: good });
    expect(afterB.snapshot.status).toBe('ok');
    expect(afterB.state.pausedUntil).toBe(pausedUntil);
    expect(afterB.state.pausedReason).toBeTruthy();
    expect((await store.load()).pausedUntil).toBe(pausedUntil);

    const afterA = await refreshMonitorRule({ store, ruleId: a!.id, localTransport: good });
    expect(afterA.state.pausedUntil).toBeNull();
    expect(afterA.state.pausedReason).toBeNull();
  });

  it('does not lift a live rate-limit pause on a different failure, even from the paused rule itself', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-pause-fail-'));
    const [a, b] = (await store.load()).rules;
    const paused = await refreshMonitorRule({ store, ruleId: a!.id, localTransport: vi.fn(async () => limited) });
    const pausedUntil = paused.state.pausedUntil;
    const networkDown = vi.fn(async () => { throw new Error('socket hang up'); });
    const sameRuleFails = await refreshMonitorRule({ store, ruleId: a!.id, localTransport: networkDown });
    expect(sameRuleFails.snapshot.status).toBe('error');
    expect(sameRuleFails.snapshot.errorCode).not.toBe('RATE_LIMITED');
    expect(sameRuleFails.state).toMatchObject({ pausedUntil, pausedRuleId: a!.id });
    const otherRuleFails = await refreshMonitorRule({ store, ruleId: b!.id, localTransport: networkDown });
    expect(otherRuleFails.state).toMatchObject({ pausedUntil, pausedRuleId: a!.id });
    // An unattributed (legacy) pause is lifted by any healthy refresh.
    await store.update(state => ({ ...state, pausedRuleId: null }));
    const healed = await refreshMonitorRule({ store, ruleId: b!.id, localTransport: vi.fn(async () => ok([{ title: 'Alpha', query: 'alpha' }])) });
    expect(healed.state.pausedUntil).toBeNull();
  });

  it('prioritizes a RATE_LIMITED geo over an earlier NETWORK_ERROR geo so the pause activates', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-severity-'));
    const a = (await store.load()).rules[0]!;
    await store.update(state => ({ ...state, rules: state.rules.map(r => (r.id === a.id ? { ...r, geos: ['US', 'GB'] } : r)) }));
    let calls = 0;
    const mixed = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      return { status: 429, headers: { 'retry-after': '1800' }, body: '' };
    });
    const result = await refreshMonitorRule({ store, ruleId: a.id, localTransport: mixed, minIntervalMs: 0 });
    expect(result.snapshot.errorCode).toBe('RATE_LIMITED');
    expect(result.state.pausedUntil).toBeTruthy();
    expect(result.state.pausedRuleId).toBe(a.id);
    expect(Date.parse(result.state.pausedUntil!) - Date.now()).toBeGreaterThanOrEqual(1_700_000);
  });

  it('seeds per-rule counts from a same-day legacy global count so caps are not reset by the upgrade', async () => {
    const dir = await tmp('gtfa-tm-legacy-');
    const store = new TrendingMonitorStore(dir);
    const seed = await store.load();
    const today = new Date().toISOString().slice(0, 10);
    const legacy = { ...seed, dailyRuns: { date: today, count: 5 } };
    await writeFile(join(dir, TRENDING_MONITOR_FILE), JSON.stringify(legacy));
    const loaded = await store.load();
    expect(loaded.dailyRuns.count).toBe(5);
    expect(loaded.dailyRuns.byRule).toEqual(Object.fromEntries(seed.rules.map(r => [r.id, 5])));
    // A capped rule stays skipped by the scheduler after the upgrade.
    const saved = await store.saveRule({ ...base, name: 'capped', intervalMinutes: 60, dailyCap: 3 });
    const capped = saved.rules.find(r => r.name === 'capped')!;
    await store.update(state => ({ ...state, dailyRuns: { ...state.dailyRuns, byRule: { ...state.dailyRuns.byRule, [capped.id]: 5 } } }));
    const refreshed: string[] = [];
    const stop = startTrendingScheduler({ getStore: () => store, refresh: async id => { refreshed.push(id); }, intervalMs: 10 });
    await new Promise(resolve => setTimeout(resolve, 80));
    stop();
    expect(refreshed).toEqual([]);
    // Yesterday's legacy count is discarded; a fresh day starts at zero.
    await writeFile(join(dir, TRENDING_MONITOR_FILE), JSON.stringify({ ...seed, dailyRuns: { date: '2000-01-01', count: 9 } }));
    expect((await store.load()).dailyRuns).toMatchObject({ count: 0, byRule: {} });
  });

  it('drops an expired pause on load and when the paused rule is deleted', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-pause-exp-'));
    const [a] = (await store.load()).rules;
    await store.update(state => ({ ...state, pausedUntil: new Date(Date.now() - 1000).toISOString(), pausedReason: 'old', pausedRuleId: a!.id }));
    expect(await store.load()).toMatchObject({ pausedUntil: null, pausedReason: null, pausedRuleId: null });
    await store.update(state => ({ ...state, pausedUntil: new Date(Date.now() + 600_000).toISOString(), pausedReason: 'active', pausedRuleId: a!.id }));
    expect((await store.load()).pausedUntil).toBeTruthy();
    expect((await store.deleteRule(a!.id)).pausedUntil).toBeNull();
  });
});

describe('unread notifications', () => {
  it('accumulate across manual refreshes until explicitly marked read', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-unread-'));
    const ruleId = (await store.load()).rules[0]!.id;
    let rows = [{ title: 'Alpha', query: 'alpha' }];
    const transport = vi.fn(async () => ok(rows));
    await refreshMonitorRule({ store, ruleId, localTransport: transport });
    rows = [...rows, { title: 'Beta', query: 'beta' }];
    const second = await refreshMonitorRule({ store, ruleId, localTransport: transport });
    expect(second.snapshot.unreadCount).toBe(1);
    rows = [...rows, { title: 'Gamma', query: 'gamma' }];
    const third = await refreshMonitorRule({ store, ruleId, localTransport: transport });
    expect(third.snapshot.unreadCount).toBe(2);
    const read = await store.markRead(ruleId);
    expect(read.snapshots[ruleId]!.unreadCount).toBe(0);
  });
});
