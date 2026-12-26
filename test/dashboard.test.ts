import { chmod, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { register } from '../src/dsh.js';
import { ActorRunStore } from '../src/actor-run-ledger.js';
import { QueryHistoryStore } from '../src/query-history.js';
import { TIME_RANGES } from '../src/core.js';
import type { GtfaTool } from '../src/tools.js';
import { dashboardRoute } from '../src/dashboard-routes.js';

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
type Route = { fetch(request: Request): Promise<Response> };
async function host(blocked = false) {
  const directory = await mkdtemp(join(tmpdir(), 'gtfa-dashboard-')); directories.push(directory);
  const fixture = async (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
  let keywords: string[] = [];
  const transport = vi.fn(async (request: { url: string; method?: string }) => {
    if (blocked) return { status: 429, headers: {}, body: '' };
    const path = new URL(request.url).pathname;
    let body = request.method === 'HEAD' ? '' : path.endsWith('/explore') ? await fixture('explore-multi.txt') : path.endsWith('/multiline') ? await fixture('multiline-multi.txt') : await fixture('relatedsearches-single.txt');
    if (path.endsWith('/explore')) {
      const input = JSON.parse(new URL(request.url).searchParams.get('req')!);
      keywords = input.comparisonItem.map((item: { keyword: string }) => item.keyword);
      const document = JSON.parse(body.replace(/^\)\]}'[,]?\s*/, ''));
      const widget = document.widgets.find((widget: { id: string }) => widget.id === 'TIMESERIES');
      widget.request.comparisonItem = keywords.map(keyword => ({ ...widget.request.comparisonItem[0], complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: keyword }] } }));
      body = ")]}'\n" + JSON.stringify(document);
    }
    if (path.endsWith('/multiline')) {
      const document = JSON.parse(body.replace(/^\)\]}'[,]?\s*/, ''));
      document.default.timelineData.forEach((point: Record<string, unknown>) => { point.value = keywords.map((_, i) => 80 - i * 15); point.formattedValue = keywords.map((_, i) => String(80 - i * 15)); point.hasData = keywords.map(() => true); });
      if (document.default.averages) document.default.averages = keywords.map((_, i) => 80 - i * 15);
      body = "\u0029]}'\n" + JSON.stringify(document);
    }
    return { status: 200, headers: {}, body };
  });
  const tools = new Map<string, { execute(args: unknown, options: { signal?: AbortSignal }): Promise<Record<string, unknown>> }>();
  const routes = new Map<string, Route>();
  const ctx = { tools: { register(tool: GtfaTool) { tools.set(tool.name, tool as never); } },
    get: (name: string) => name === 'connection' ? { fetch: { register(route: Route & { path: string }) { routes.set(route.path, route); return async () => {}; } } } : undefined };
  await register(ctx, { snapshotDir: directory, chartDir: null }, { transport, minIntervalMs: 0 });
  const route = routes.get('/api/gtfa.dashboard')!;
  const call = (body?: unknown, suffix = '', origin?: string) => route.fetch(new Request(`http://localhost:4321/api/gtfa.dashboard${suffix}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { ...(origin ? { origin } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { directory, tools, route, call, transport, store: new QueryHistoryStore(directory) };
}

describe('dsh query history and dashboard', () => {
  it('opens and replays retained results without any upstream traffic; records manual and Agent calls separately', async () => {
    const h = await host();
    const initial = await (await h.call()).json();
    expect(initial.records).toEqual([]); expect(h.transport).not.toHaveBeenCalled();
    const agent = await h.tools.get('trends_compare')!.execute({ keywords: ['ChatGPT', 'Gemini'], geo: 'CA', time: 'today 5-y' }, {});
    expect(agent.ok, JSON.stringify(agent.error)).toBe(true);
    const response = await h.call({ action: 'query', name: 'trends_compare', input: { keywords: ['Claude', 'Gemini'], geo: '', time: 'all' } });
    expect((await response.json()).result.ok).toBe(true);
    const rows = await new QueryHistoryStore(h.directory).list();
    expect(rows.map(row => row.source).sort()).toEqual(['agent', 'manual']);
    const manual = rows.find(row => row.source === 'manual')!;
    expect(manual).toMatchObject({ geo: '', time: 'all', terms: ['Claude', 'Gemini'], costUsd: 0 });
    const count = h.transport.mock.calls.length;
    const saved = await (await h.call(undefined, `?id=${manual.id}`)).json();
    expect(saved.result.filter.time).toBe('all');
    await h.call(); expect(h.transport).toHaveBeenCalledTimes(count);
    if (process.platform !== 'win32') expect((await stat(join(h.store.directory, `${manual.id}.json`))).mode & 0o777).toBe(0o600);
  });
  it('passes every supported time window through the actual comparison tool unchanged', async () => {
    const h = await host();
    for (const time of TIME_RANGES) {
      const response = await h.call({ action: 'query', name: 'trends_compare', input: { keywords: ['ChatGPT', 'Gemini'], time } });
      const output = (await response.json()).result;
      expect(output.ok, JSON.stringify(output.error)).toBe(true);
      expect(output.filter.time).toBe(time);
    }
    expect(new Set((await h.store.list()).map(row => row.time))).toEqual(new Set(TIME_RANGES));
  });
  it('keeps the real block code and failures, without invented series', async () => {
    const h = await host(true);
    const output = await h.tools.get('trends_compare')!.execute({ keywords: ['ChatGPT', 'Gemini'] }, {});
    expect(output.ok).toBe(false);
    const record = (await h.store.list())[0]!;
    expect(record.errorCode).toBe('RATE_LIMITED');
    expect((await h.store.get(record.id))!.result.error).toMatchObject({ code: 'RATE_LIMITED' });
  });
  it('rejects cross-site mutations, invalid queries, ids and paths; only clears requested journal files', async () => {
    const h = await host();
    expect((await h.call({ action: 'query', name: 'trends_compare', input: {} }, '', 'https://evil.example')).status).toBe(403);
    expect((await h.call({ action: 'clear', ids: ['../../secret'] })).status).toBe(400);
    expect((await h.call({ action: 'query', name: 'trends_snapshot', input: { term: 'ChatGPT', time: 'today 2-m' } })).status).toBe(200);
    expect(h.transport).not.toHaveBeenCalled();
    expect((await h.store.list()).length).toBe(0);
    await h.tools.get('trends_compare')!.execute({ keywords: ['ChatGPT', 'Gemini'] }, {});
    const row = (await h.store.list())[0]!;
    await writeFile(join(h.directory, 'cache-keep.json'), '{}');
    const result = await (await h.call({ action: 'clear', ids: [row.id] })).json();
    expect(result.deleted).toBe(1); expect(await h.store.list()).toEqual([]);
    expect((await h.call(undefined, `?id=${row.id}`)).status).toBe(404);
    expect(await readFile(join(h.directory, 'cache-keep.json'), 'utf8')).toBe('{}');
  });
  it('persists cache hits once per call but does not count an old Actor run twice; scrubs token-like error text', async () => {
    const h = await host();
    const result = { ok: true, status: 'ok', meta: { actorRunId: 'run1', actorUsageUsd: 0.001, fetchedAt: new Date().toISOString() } };
    const options = { tool: 'trends_snapshot' as const, input: { term: 'ChatGPT' }, source: 'manual' as const, egress: 'actor-public' as const, defaultGeo: 'US', startedAt: Date.now() };
    await h.store.save({ ...options, result });
    const cached = await h.store.save({ ...options, result: { ...result, meta: { ...result.meta, cached: true }, error: { message: 'apify_api_fake_secret https://u:password@proxy.example' } } });
    expect(cached).toMatchObject({ cached: true, actorRunId: null, costUsd: 0 });
    const text = await readFile(join(h.store.directory, `${cached.id}.json`), 'utf8');
    expect(text).not.toContain('fake_secret'); expect(text).not.toContain('password');
    const rows = await h.store.list(); expect(rows.length).toBe(2); expect(rows.filter(row => row.actorRunId).length).toBe(1);
  });
  it('retains the latest 1,000 calls and removes expired result copies together', async () => {
    const h = await host();
    const options = { tool: 'trends_snapshot' as const, input: { term: 'ChatGPT' }, result: { ok: true, status: 'ok' }, source: 'manual' as const, egress: 'local' as const, defaultGeo: 'US' };
    const oldest = await h.store.save({ ...options, startedAt: 0 });
    for (let offset = 0; offset < 999; offset += 25) {
      await Promise.all(Array.from({ length: Math.min(25, 999 - offset) }, async (_, i) => {
        const id = randomUUID(), record = { ...oldest, id, createdAt: new Date(1000 + offset + i).toISOString() };
        await writeFile(join(h.store.directory, `${id}.meta.json`), JSON.stringify(record));
        await writeFile(join(h.store.directory, `${id}.json`), '{}');
      }));
    }
    await h.store.save({ ...options, startedAt: Date.now() });
    expect(await h.store.list()).toHaveLength(1000);
    expect(await h.store.get(oldest.id)).toBeNull();
    await expect(stat(join(h.store.directory, `${oldest.id}.json`))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('sweeps orphaned result/volume/corrupt-meta artifacts left by crashes, keeping fresh ones and valid records', async () => {
    const h = await host();
    const options = { tool: 'trends_snapshot' as const, input: { term: 'ChatGPT' }, result: { ok: true, status: 'ok' }, source: 'manual' as const, egress: 'local' as const, defaultGeo: 'US' };
    const kept = await h.store.save({ ...options, startedAt: Date.now() - 1000 });
    const [oldResult, oldVolume, oldCorrupt, fresh] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const longAgo = new Date(Date.now() - 3_600_000);
    const put = async (name: string, content: string, old: boolean) => {
      const path = join(h.store.directory, name);
      await writeFile(path, content);
      if (old) await utimes(path, longAgo, longAgo);
    };
    await put(`${oldResult}.json`, '{}', true);
    await put(`${oldVolume}.volume.json`, '[]', true);
    await put(`${oldCorrupt}.json`, '{}', true);
    await put(`${oldCorrupt}.meta.json`, '{not json', true);
    await put(`${fresh}.json`, '{}', false);
    await h.store.save({ ...options, startedAt: Date.now() });
    const names = await readdir(h.store.directory);
    expect(names.filter(name => name.startsWith(oldResult) || name.startsWith(oldVolume) || name.startsWith(oldCorrupt))).toEqual([]);
    expect(names).toContain(`${fresh}.json`);
    expect(names).toContain(`${kept.id}.json`);
    expect(names).toContain(`${kept.id}.meta.json`);
    expect(await h.store.list()).toHaveLength(2);
  });
  it('keeps an old valid record whose metadata is transiently unreadable (EACCES) instead of sweeping it as an orphan', async () => {
    if (process.getuid?.() === 0) return; // root ignores file modes
    const h = await host();
    const options = { tool: 'trends_snapshot' as const, input: { term: 'ChatGPT' }, result: { ok: true, status: 'ok' }, source: 'manual' as const, egress: 'local' as const, defaultGeo: 'US' };
    const keep = await h.store.save({ ...options, startedAt: Date.now() - 5000 });
    const longAgo = new Date(Date.now() - 3_600_000);
    const meta = join(h.store.directory, `${keep.id}.meta.json`);
    await writeFile(join(h.store.directory, `${keep.id}.volume.json`), '[]');
    for (const suffix of ['.json', '.meta.json', '.volume.json']) await utimes(join(h.store.directory, `${keep.id}${suffix}`), longAgo, longAgo);
    await chmod(meta, 0o000);
    try {
      await h.store.save({ ...options, startedAt: Date.now() });
      const names = await readdir(h.store.directory);
      expect(names).toEqual(expect.arrayContaining([`${keep.id}.json`, `${keep.id}.meta.json`, `${keep.id}.volume.json`]));
    } finally { await chmod(meta, 0o600); }
    expect((await h.store.list()).map(row => row.id)).toContain(keep.id);
  });
  it('with a full 1,000-entry journal, evicts stale orphans but never a fresh result awaiting its metadata', async () => {
    const h = await host();
    const options = { tool: 'trends_snapshot' as const, input: { term: 'ChatGPT' }, result: { ok: true, status: 'ok' }, source: 'manual' as const, egress: 'local' as const, defaultGeo: 'US' };
    const seed = await h.store.save({ ...options, startedAt: 0 });
    for (let offset = 0; offset < 999; offset += 25) {
      await Promise.all(Array.from({ length: Math.min(25, 999 - offset) }, async (_, i) => {
        const id = randomUUID(), record = { ...seed, id, createdAt: new Date(1000 + offset + i).toISOString() };
        await writeFile(join(h.store.directory, `${id}.meta.json`), JSON.stringify(record));
        await writeFile(join(h.store.directory, `${id}.json`), '{}');
      }));
    }
    const [fresh, stale] = [randomUUID(), randomUUID()];
    await writeFile(join(h.store.directory, `${fresh}.json`), '{}');
    await writeFile(join(h.store.directory, `${stale}.json`), '{}');
    const longAgo = new Date(Date.now() - 3_600_000);
    await utimes(join(h.store.directory, `${stale}.json`), longAgo, longAgo);
    await h.store.save({ ...options, startedAt: Date.now() });
    const names = await readdir(h.store.directory);
    expect(names).toContain(`${fresh}.json`);
    expect(names).not.toContain(`${stale}.json`);
    expect(await h.store.list()).toHaveLength(1000);
  });
  it('records the actual Trending Now countries rather than the default query region', async () => {
    const h = await host();
    const record = await h.store.save({ tool: 'trends_now', input: { geos: ['CA', 'GB'], hours: 48 }, result: { ok: true, status: 'ok', geos: ['CA', 'GB'] }, source: 'agent', egress: 'local', defaultGeo: 'US', startedAt: Date.now() });
    expect(record).toMatchObject({ geo: 'CA, GB', time: '48h', terms: ['CA', 'GB'] });
  });
  it('uses exactly one Actor run and one journal record for an interest query and calibrates its terms together on demand', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gtfa-dashboard-actor-')); directories.push(directory);
    const routes = new Map<string, Route>();
    let keywords: string[] = [];
    let actorRuns = 0;
    let filter = { geo: 'US', time: 'now 1-d' };
    const actorFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/runs?')) {
        const input = JSON.parse(String(init!.body)).toolRequest.input;
        keywords = input.keywords;
        filter = { geo: input.geo ?? 'US', time: input.time };
        actorRuns++;
        return Response.json({ data: { id: 'run-' + actorRuns, status: 'SUCCEEDED', defaultKeyValueStoreId: 'one-store', usageTotalUsd: 0.001 } });
      }
      if (String(url).endsWith('/records/TOOL_RESPONSE')) return Response.json({ protocol: 1, snapshots: [], result: { ok: true, status: 'ok', schemaVersion: 1,
        filter, meta: { fetchedAt: new Date().toISOString() },
        series: keywords.map((keyword, index) => ({ keyword,
          points: Array.from({ length: 24 }, (_, day) => ({
            t: new Date(Date.UTC(2026, 10, day + 1)).toISOString(),
            value: (actorRuns === 1 ? [0, 60, 60, 21, 6] : [60, 22, 74])[index],
          })) })) } });
      throw new Error('Unexpected Actor request');
    });
    await register({ tools: { register() {} }, get: name => name === 'connection' ? { fetch: { register(route: Route & { path: string }) { routes.set(route.path, route); return async () => {}; } } } : undefined },
      { egress: 'actor-public', apifyToken: 'apify_api_test_placeholder', snapshotDir: directory, chartDir: null }, { onDemand: { fetch: actorFetch } });
    const reply = await routes.get('/api/gtfa.dashboard')!.fetch(new Request('http://localhost/api/gtfa.dashboard', { method: 'POST', body: JSON.stringify({ action: 'query', name: 'trends_compare', input: { keywords: ['Alpha', 'Beta'], time: 'today 1-m' } }) }));
    const output = (await reply.json()).result;
    expect(output.ok).toBe(true); expect(output.calibration).toBeUndefined();
    expect(keywords).toEqual(['Alpha', 'Beta']);
    expect(actorFetch.mock.calls.filter(([url]) => String(url).includes('/runs?'))).toHaveLength(1);
    const records = await new QueryHistoryStore(directory).list();
    expect(records).toHaveLength(1); expect(records[0]).toMatchObject({ terms: ['Alpha', 'Beta'], actorRunId: 'run-1', costUsd: 0.001 });

    const id = records[0]!.id, route = routes.get('/api/gtfa.dashboard')!;
    const post = (body: unknown) => route.fetch(new Request('http://localhost/api/gtfa.dashboard', { method: 'POST', body: JSON.stringify(body) }));
    expect((await post({ action: 'estimate', id, term: 'unrelated' })).status).toBe(422);
    expect(actorRuns).toBe(1);
    const check = { action: 'batch', id, requestId: randomUUID() };
    const response = await post(check);
    expect(response.status).toBe(200);
    const { saved } = await response.json();
    expect(keywords).toEqual(['Beta', 'Alpha', 'tic tac toe']);
    expect(saved.result.batchVolume.complete).toBe(true);
    expect(saved.result.batchVolume.series).toHaveLength(2);
    expect(saved.result.batchVolume.series[0].traffic.average).toBeGreaterThan(0);
    expect(saved.result).toEqual((await new QueryHistoryStore(directory).get(id))!.result);
    expect((await post({ ...check, requestId: randomUUID() })).status).toBe(200);
    expect(actorRuns).toBe(2);
    const store = new QueryHistoryStore(directory);
    expect(await store.list()).toMatchObject([{ id, volumeRuns: [{ actorRunId: 'run-2', costUsd: 0.001 }] }]);
    expect((await store.get(id))?.volumeChecks).toBeUndefined();
    expect(await store.clear([id])).toBe(1);
    await expect(stat(join(store.directory, id + '.volume.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('restores a legacy band from its completed Actor batch and counts that run once', async () => {
    const h = await host();
    const directory = h.directory, store = h.store, routes = new Map<string, Route>();
    const filter = { geo: 'US', time: 'today 1-m' };
    const timeline = Array.from({ length: 10 }, (_, i) => new Date(Date.UTC(2026, 10, i + 1)).toISOString());
    const series = [{ keyword: 'Alpha', value: 28 }, { keyword: 'kph to mph', value: 60 }, { keyword: 'oz to ml', value: 60 }]
      .map(({ keyword, value }) => ({ keyword, points: timeline.map(t => ({ t, value })) }));
    const actorFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      if (String(url).endsWith('/actor-runs/saved-run')) {
        return Response.json({ data: { id: 'saved-run', status: 'SUCCEEDED', defaultKeyValueStoreId: 'saved-store' } });
      }
      if (String(url).endsWith('/key-value-stores/saved-store/records/TOOL_RESPONSE')) {
        return Response.json({ protocol: 1, result: { ok: true, filter, series } });
      }
      return new Response(null, { status: 404 });
    });
    const record = await store.save({ tool: 'trends_compare', input: { ...filter, keywords: ['Alpha', 'Beta'] },
      result: { ok: true, status: 'ok', filter }, source: 'manual', egress: 'actor-own', defaultGeo: 'US', startedAt: Date.now() });
    const requestId = randomUUID(), createdAt = new Date().toISOString();
    await store.saveVolumeCheck(record.id, { requestId, keyword: 'Alpha', sameWindow: true, actorRunId: 'saved-run', costUsd: .001,
      egress: 'actor-own', createdAt, fetchedAt: createdAt,
      estimate: { keyword: 'Alpha', traffic: { unit: 'searches/day', average: null, latest: null, settledLatest: null, peak: null, low: null, high: null, gapCount: 0 },
        points: [], reason: 'disagreement', range: { low: 2380, high: 19133, anchors: ['kph to mph', 'oz to ml'] },
        period: { from: timeline[0]!, to: timeline[7]! } } });
    await register({ tools: { register() {} }, get: name => name === 'connection' ? { fetch: { register(route: Route & { path: string }) { routes.set(route.path, route); return async () => {}; } } } : undefined },
      { egress: 'actor-own', apifyToken: 'apify_api_test_placeholder', snapshotDir: directory, chartDir: null }, { onDemand: { fetch: actorFetch } });
    const route = routes.get('/api/gtfa.dashboard')!;
    const restore = () => route.fetch(new Request('http://localhost/api/gtfa.dashboard', { method: 'POST',
      body: JSON.stringify({ action: 'restore', id: record.id, term: 'alpha' }) }));
    const response = await restore();
    expect(response.status).toBe(200);
    const { saved } = await response.json();
    expect(saved.volumeChecks).toMatchObject([{ requestId, actorRunId: 'saved-run', costUsd: .001, estimate: {
      range: { low: 2380, high: 19133, points: timeline.map(t => ({ t, low: 2380, high: 19133 })) },
    } }]);
    expect((await restore()).status).toBe(200);
    expect(actorFetch).toHaveBeenCalledTimes(2);
    expect(await store.list()).toMatchObject([{ volumeRuns: [{ actorRunId: 'saved-run', costUsd: .001 }] }]);
  });
  it('reports only the active request progress without starting work, and clears it after cancellation', async () => {
    let started!: () => void;
    const active = new Promise<void>(resolve => { started = resolve; });
    const execute = vi.fn(async (_name, _input, signal, progress) => {
      progress?.('queued'); started();
      await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
      return { ok: true };
    });
    const route = dashboardRoute({ settings: () => ({ egress: 'actor-public', geo: 'US', cache: true, snapshotDir: '/unused' }), execute }, () => undefined);
    const controller = new AbortController(), requestId = randomUUID();
    const pending = route.fetch(new Request('http://localhost/api/gtfa.dashboard', { method: 'POST', signal: controller.signal,
      body: JSON.stringify({ action: 'query', name: 'trends_compare', requestId, input: { keywords: ['A', 'B'] } }) }));
    await active;
    const poll = (id: string) => route.fetch(new Request(`http://localhost/api/gtfa.dashboard?progress=${id}`));
    expect((await (await poll(requestId)).json()).progress).toMatchObject({ requestId, phase: 'queued' });
    expect((await (await poll(randomUUID())).json()).progress).toBeNull();
    expect(execute).toHaveBeenCalledOnce();
    controller.abort(); expect((await pending).status).toBe(502);
    expect((await (await poll(requestId)).json()).progress).toBeNull();
  });
  it('forwards fresh flag on batch estimation requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gtfa-dashboard-fresh-')); directories.push(directory);
    const store = new QueryHistoryStore(directory);
    const record = await store.save({
      tool: 'trends_ask', input: { term: 'Grok Build', geo: 'US', time: 'today 1-m' },
      result: { ok: true, status: 'ok', onDemand: true, interest: { points: [] } },
      source: 'manual', egress: 'actor-public', defaultGeo: 'US', startedAt: Date.now(),
    });
    const batch = vi.fn(async (_saved, requestId, _signal, _report, publish, fresh) => {
      expect(fresh).toBe(true);
      await publish({ requestId, series: [], rounds: [], runs: [], complete: true });
    });
    const route = dashboardRoute({ settings: () => ({ egress: 'actor-public', geo: 'US', cache: true, snapshotDir: directory }), execute: vi.fn(), batch }, () => undefined);
    const response = await route.fetch(new Request('http://localhost/api/gtfa.dashboard', {
      method: 'POST',
      body: JSON.stringify({ action: 'batch', id: record.id, fresh: true, requestId: randomUUID() }),
    }));
    expect(response.status).toBe(200);
    expect(batch).toHaveBeenCalledOnce();
  });

  it('records TIMED_OUT instead of CANCELLED and returns HTTP 504 TIMED_OUT on 120s server deadline', async () => {
    vi.useFakeTimers();
    try {
      const directory = await mkdtemp(join(tmpdir(), 'gtfa-dashboard-timeout-')); directories.push(directory);
      const routes = new Map<string, Route>();
      const stallingTransport = vi.fn((req: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => reject(req.signal?.reason ?? new Error('aborted')), { once: true });
      }));
      await register(
        {
          tools: { register() {} },
          get: (name: string) => name === 'connection'
            ? { fetch: { register(route: Route & { path: string }) { routes.set(route.path, route); return async () => {}; } } }
            : undefined,
        },
        { egress: 'local', snapshotDir: directory, chartDir: null },
        { transport: stallingTransport, minIntervalMs: 0 },
      );

      const route = routes.get('/api/gtfa.dashboard')!;
      const clientController = new AbortController();
      const pending = route.fetch(new Request('http://localhost/api/gtfa.dashboard', {
        method: 'POST',
        signal: clientController.signal,
        body: JSON.stringify({ action: 'query', name: 'trends_compare', input: { keywords: ['Alpha', 'Beta'] } }),
      }));

      await vi.advanceTimersByTimeAsync(120_500);
      const res = await pending;
      expect(res.status).toBe(504);
      expect(await res.json()).toEqual({ ok: false, code: 'TIMED_OUT', error: 'Query timed out.' });

      const records = await new QueryHistoryStore(directory).list();
      expect(records).toHaveLength(1);
      expect(records[0]!.errorCode).toBe('TIMED_OUT');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rotates past unresolvable newest pending runs in reconcileRuns so older runs are not starved', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gtfa-reconcile-rotate-')); directories.push(directory);
    const ledger = new ActorRunStore(directory);
    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    for (let i = 1; i <= 12; i++) {
      await ledger.record({
        runId: `run-${String(i).padStart(2, '0')}`,
        actorId: 'owner~gtfa',
        egress: 'actor-own',
        purpose: 'query',
        source: 'manual',
        tool: 'trends_ask',
        terms: [`term-${i}`],
        geo: 'US',
        time: 'now 7-d',
        status: 'SUCCEEDED',
        toolStatus: 'ok',
        startedAt: new Date(baseMs + i * 1000).toISOString(),
        finishedAt: new Date(baseMs + i * 1000 + 500).toISOString(),
        durationMs: 500,
        costUsd: null,
        queryRecordId: null,
      });
    }

    const routes = new Map<string, Route>();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      const id = target.split('/actor-runs/')[1];
      // Newest 10 runs (run-12..run-03) are permanently unavailable (404 -> null).
      // Older 2 runs (run-02, run-01) resolve with real usageTotalUsd.
      if (id === 'run-01' || id === 'run-02') {
        return Response.json({ data: { id, status: 'SUCCEEDED', usageTotalUsd: 0.0005, finishedAt: new Date(baseMs + 5000).toISOString() } });
      }
      return new Response(null, { status: 404 });
    });

    await register(
      {
        tools: { register() {} },
        get: (name: string) => name === 'connection'
          ? { fetch: { register(route: Route & { path: string }) { routes.set(route.path, route); return async () => {}; } } }
          : undefined,
      },
      { egress: 'actor-own', apifyActor: 'owner~gtfa', apifyToken: 'apify_api_secret', snapshotDir: directory, chartDir: null },
      { onDemand: { fetch: fetchMock as unknown as typeof fetch } },
    );

    const route = routes.get('/api/gtfa.dashboard')!;
    const postReconcile = () => route.fetch(new Request('http://localhost/api/gtfa.dashboard', {
      method: 'POST',
      body: JSON.stringify({ action: 'reconcileRuns' }),
    }));

    const first = await (await postReconcile()).json();
    expect(first).toMatchObject({ ok: true, updated: 0, remaining: 12 });

    const second = await (await postReconcile()).json();
    expect(second).toMatchObject({ ok: true, updated: 2, remaining: 10 });
    expect(second.actorRuns.find((r: { runId: string }) => r.runId === 'run-01').costUsd).toBe(0.0005);
    expect(second.actorRuns.find((r: { runId: string }) => r.runId === 'run-02').costUsd).toBe(0.0005);
  });

  it('keeps Dashboard UI queries populated with full points while Agent tool calls default to compact envelopes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gtfa-dashboard-compact-')); directories.push(directory);
    const start = Date.UTC(2026, 10, 12, 0, 0, 0);
    const transport = vi.fn(async (req: { url: string; method?: string }) => {
      if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=x; Path=/' }, body: '' };
      const url = new URL(req.url);
      if (url.pathname.endsWith('/explore')) {
        const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as { comparisonItem?: Array<{ keyword: string }> };
        const items = parsed.comparisonItem ?? [];
        return {
          status: 200,
          headers: {},
          body: `)]}'\n${JSON.stringify({
            widgets: [
              {
                id: 'TIMESERIES',
                token: 'tok-ts',
                request: {
                  time: '2026-11-12 2026-11-19',
                  resolution: 'HOUR',
                  locale: 'en-US',
                  requestOptions: { property: '', backend: 'IZG', category: 0 },
                  comparisonItem: items.map(item => ({ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })),
                },
              },
              {
                id: 'GEO_MAP',
                token: 'tok-geo',
                request: {
                  geo: { country: 'US' },
                  comparisonItem: items.map(item => ({ complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })),
                  resolution: 'REGION',
                  locale: 'en-US',
                  requestOptions: { property: '', backend: 'IZG', category: 0 },
                  dataMode: 'PERCENTAGES',
                },
              },
              ...items.map((item, index) => ({
                id: items.length === 1 ? 'RELATED_QUERIES' : `RELATED_QUERIES_${index}`,
                token: `tok-rq-${index}`,
                request: {
                  restriction: {
                    geo: { country: 'US' },
                    time: '2026-11-12 2026-11-19',
                    complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] },
                  },
                  metric: ['TOP', 'RISING'],
                  requestOptions: { property: '', backend: 'IZG', category: 0 },
                },
              })),
            ],
          })}`,
        };
      }
      if (url.pathname.endsWith('/multiline')) {
        const count = (JSON.parse(url.searchParams.get('req') ?? '{}').comparisonItem as unknown[] | undefined)?.length ?? 1;
        const timelineData = Array.from({ length: 12 }, (_, index) => ({
          time: String(Math.floor((start + index * 3600_000) / 1000)),
          formattedTime: `Nov 12 ${index}:00`,
          formattedAxisTime: `${index}:00`,
          value: Array.from({ length: count }, (_, slot) => slot === 0 ? 45 : 70),
          hasData: Array.from({ length: count }, () => true),
          formattedValue: Array.from({ length: count }, (_, slot) => slot === 0 ? '45' : '70'),
          isPartial: index === 11,
        }));
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { timelineData } })}` };
      }
      if (url.pathname.endsWith('/comparedgeo')) {
        return {
          status: 200,
          headers: {},
          body: `)]}',\n${JSON.stringify({
            default: {
              geoMapData: Array.from({ length: 14 }, (_, i) => ({ geoCode: `US-${i + 1}`, geoName: `State ${i + 1}`, value: [100 - i], formattedValue: [String(100 - i)], hasData: [true] })),
            },
          })}`,
        };
      }
      if (url.pathname.endsWith('/relatedsearches')) {
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { rankedList: [{ rankedKeyword: [] }, { rankedKeyword: [] }] } })}` };
      }
      throw new Error(`unexpected ${url.pathname}`);
    });
    const tools = new Map<string, { execute(args: unknown, options: { signal?: AbortSignal }): Promise<Record<string, unknown>> }>();
    const routes = new Map<string, Route>();
    await register(
      {
        tools: { register(tool: GtfaTool) { tools.set(tool.name, tool as never); } },
        get: (name: string) => name === 'connection' ? { fetch: { register(route: Route & { path: string }) { routes.set(route.path, route); return async () => {}; } } } : undefined,
      },
      { snapshotDir: directory, chartDir: null },
      { transport: transport as never, minIntervalMs: 0 },
    );
    const call = (body: unknown) => routes.get('/api/gtfa.dashboard')!.fetch(new Request('http://localhost/api/gtfa.dashboard', {
      method: 'POST',
      body: JSON.stringify(body),
    }));

    const agentSnap = await tools.get('trends_snapshot')!.execute({ term: 'ChatGPT', time: 'now 7-d' }, {});
    expect(agentSnap.ok).toBe(true);
    expect(agentSnap.series).toEqual({ pointCount: 12, anchorPointCount: 12 });
    expect((agentSnap.series as Record<string, unknown>).points).toBeUndefined();

    const agentAsk = await tools.get('trends_ask')!.execute({ term: 'ChatGPT', time: 'now 7-d' }, {});
    expect(agentAsk.ok).toBe(true);
    expect((agentAsk.interest as Record<string, unknown>).points).toBeUndefined();
    expect(agentAsk.regions as unknown[]).toHaveLength(10);
    expect(agentAsk.meta).toMatchObject({ regionsTotal: 14 });

    const dashSnap = (await (await call({ action: 'query', name: 'trends_snapshot', input: { term: 'ChatGPT', time: 'now 7-d' } })).json()).result;
    expect(dashSnap.ok).toBe(true);
    expect(dashSnap.series.points).toHaveLength(12);
    expect(dashSnap.series.anchorPoints).toHaveLength(12);

    const dashAsk = (await (await call({ action: 'query', name: 'trends_ask', input: { term: 'ChatGPT', time: 'now 7-d' } })).json()).result;
    expect(dashAsk.ok).toBe(true);
    expect(dashAsk.interest.points).toHaveLength(12);
    expect(dashAsk.regions).toHaveLength(14);
  });
});
