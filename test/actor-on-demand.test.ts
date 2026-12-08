import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OnDemandActorClient, callActorTool, rewriteActorErrorMessage } from '../src/actor-on-demand.js';
import { runToolRequest } from '../src/actor-request.js';
import type { GtfaTool } from '../src/tools.js';
import { SnapshotStore, snapshotDiff, type TermSnapshot } from '../src/snapshot.js';
import { testConnection } from '../src/dsh-routes.js';
import { findAnchor, parseBaselines } from '../src/traffic.js';

const input = { protocol: 1 as const, name: 'trends_ask' as const, input: { term: 'ChatGPT' } };
const envelope = () => ({ ok: true, schemaVersion: 1, status: 'ok', term: 'ChatGPT', diff: null,
  interest: { latest: 50 }, meta: { fetchedAt: new Date().toISOString() } });
const json = (data: unknown, status = 200) => Response.json(data, { status });
const directories: string[] = [];
async function directory() { const path = await mkdtemp(join(tmpdir(), 'gtfa-demand-')); directories.push(path); return path; }
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });

function service(result = envelope()) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('/runs?')) return json({ data: { id: 'run-1', status: 'RUNNING' } });
    if (String(url).endsWith('/actor-runs/run-1')) return json({ data: { id: 'run-1', status: 'SUCCEEDED', defaultKeyValueStoreId: 'store-1' } });
    if (String(url).endsWith('/records/TOOL_RESPONSE')) return json({ protocol: 1, result, snapshots: [] });
    throw new Error('Unexpected request');
  });
}

describe('on-demand Actor execution', () => {
  it('starts one bounded run, polls it, and returns the complete tool envelope without Standby traffic', async () => {
    const expected = envelope(), fetch = service(expected);
    const result = await new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 }).call('secret', 'owner~actor', input);
    expect(result.result).toEqual(expected);
    const starts = fetch.mock.calls.filter(([url]) => String(url).includes('/runs?'));
    expect(starts).toHaveLength(1);
    const url = new URL(String(starts[0]![0]));
    expect(url.searchParams.get('timeout')).toBe('300');
    expect(url.searchParams.get('memory')).toBe('256');
    expect(JSON.parse(String(starts[0]![1]!.body))).toEqual({ toolRequest: input });
    expect(fetch.mock.calls.every(([url]) => String(url).startsWith('https://api.apify.com/v2/'))).toBe(true);
  });

  it('aborts the owned run when a caller cancels, using an independent cleanup signal', async () => {
    const caller = new AbortController();
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/runs?')) { queueMicrotask(() => caller.abort()); return json({ data: { id: 'cancel-me', status: 'RUNNING' } }); }
      expect(String(url)).toContain('/actor-runs/cancel-me/abort?gracefully=false');
      expect(init!.signal!.aborted).toBe(false);
      return json({ data: { status: 'ABORTED' } });
    });
    await expect(new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 }).call('secret', 'actor', input, caller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cleans up a known run on a polling failure and does not duplicate paid work', async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/runs?')) return json({ data: { id: 'known', status: 'RUNNING' } });
      if (String(url).includes('/abort?')) return json({ data: { status: 'ABORTED' } });
      throw new TypeError('private upstream text');
    });
    await expect(new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 }).call('secret', 'actor', input))
      .rejects.toMatchObject({ code: 'NETWORK_ERROR', message: 'Could not complete the on-demand Apify run.' });
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/runs?'))).toHaveLength(1);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/actor-runs/known/abort?'))).toBe(true);
  });

  it('does not retry an ambiguous run-start response', async () => {
    const fetch = vi.fn(async () => { throw new TypeError('connection lost'); });
    await expect(new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch }).call('secret', 'actor', input)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('checks only Actor metadata and never starts a run', async () => {
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.apify.com/v2/acts/actor/builds/default');
      expect(init!.method).toBe('GET');
      return json({ data: { taggedBuilds: { latest: { buildId: 'build' } } } });
    });
    await new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch }).check('secret', 'actor');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('the production connection check uses metadata and cannot create paid work', async () => {
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.apify.com/v2/acts/meka.im~google-trends-for-agent/builds/default');
      expect(init!.method).toBe('GET');
      return json({ data: { taggedBuilds: { latest: { buildId: 'built' } } } });
    });
    expect(await testConnection({ egress: 'actor-public', apifyToken: 'secret', fetch: fetch as typeof globalThis.fetch }))
      .toMatchObject({ ok: true, actorId: 'meka.im~google-trends-for-agent' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reuses successful snapshots without a cloud run and honors fresh', async () => {
    const fetch = service();
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const settings = { snapshotDir: await directory(), chartDir: null, cache: true };
    const options = { token: 'secret', actorId: 'actor', name: 'trends_ask' as const, input: { term: 'ChatGPT' }, settings };
    await callActorTool(client, options);
    expect(await callActorTool(client, options)).toMatchObject({ meta: { cached: true } });
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/runs?'))).toHaveLength(1);
    await callActorTool(client, { ...options, input: { ...options.input, fresh: true } });
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/runs?'))).toHaveLength(2);
  });

  it.each([
    { geo: 'CA', anchor: 'sudoku', daily: 14000 },
    { geo: 'JP', anchor: 'タイマー', daily: 59000 },
    { geo: 'GB', anchor: 'solitaire', daily: 83000 },
    { geo: '', anchor: 'sudoku', daily: 520000 },
  ])('forwards $geo regional calibration to both native cloud tools', async ({ geo, anchor, daily }) => {
    const fetch = service(), client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    for (const name of ['trends_ask', 'trends_snapshot'] as const) {
      await callActorTool(client, { token: 'secret', actorId: 'actor', name,
        input: { term: 'ChatGPT', geo, validate: true, fresh: true },
        settings: { defaultGeo: 'US', snapshotDir: await directory(), chartDir: null },
      });
    }
    const starts = fetch.mock.calls.filter(([url]) => String(url).includes('/runs?'));
    expect(starts).toHaveLength(2);
    for (const [, init] of starts) {
      const request = JSON.parse(String(init!.body)).toolRequest;
      expect(request.input.geo).toBe(geo);
      const baselines = parseBaselines(request.settings.baselines);
      expect(baselines.windowAnchors).toEqual({ short: anchor, long: anchor });
      expect(findAnchor(baselines, anchor, geo)?.dailySearches).toBe(daily);
    }
  });

  it('keeps a user regional override when preparing a calibrated cloud request', async () => {
    const fetch = service();
    await callActorTool(new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 }), {
      token: 'secret', actorId: 'actor', name: 'trends_ask', input: { term: 'ChatGPT', validate: true },
      settings: { defaultGeo: 'CA', snapshotDir: await directory(), chartDir: null,
        baselines: { version: 2, anchors: [{ term: 'sudoku', geo: ' ca ', dailySearches: 4321, tolerance: 0.2 }] } },
    });
    const start = fetch.mock.calls.find(([url]) => String(url).includes('/runs?'))!;
    const baselines = parseBaselines(JSON.parse(String(start[1]!.body)).toolRequest.settings.baselines);
    expect(findAnchor(baselines, 'sudoku', 'CA')).toMatchObject({ dailySearches: 4321, tolerance: 0.2 });
  });

  it('writes returned charts locally and projects inline SVG according to the caller', async () => {
    const result = { ...envelope(), chart: { path: '/remote/chart.svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' } };
    const fetch = service(result);
    const output = await callActorTool(new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 }), {
      token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'ChatGPT', svg: false },
      settings: { snapshotDir: await directory(), chartDir: await directory() },
    });
    const chart = output.chart as { path: string; svg: string };
    expect(chart.path).not.toBe('/remote/chart.svg');
    expect(await readFile(chart.path, 'utf8')).toBe(result.chart.svg);
    expect(chart.svg).toBe('');
  });

  it('never reuses failed or partial results', async () => {
    const fetch = service({ ...envelope(), ok: false, status: 'blocked' });
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const options = { token: 'secret', actorId: 'actor', name: 'trends_ask' as const, input: { term: 'ChatGPT' }, settings: { snapshotDir: await directory(), chartDir: null } };
    await callActorTool(client, options); await callActorTool(client, options);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/runs?'))).toHaveLength(2);
  });

  it('preserves snapshot history and diffs across separate cloud processes', async () => {
    let response: unknown;
    let number = 0;
    const ids: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/runs?')) {
        number++;
        const cloudDir = await directory();
        const toolRequest = JSON.parse(String(init!.body)).toolRequest;
        if (number === 2) expect(toolRequest.history).toHaveLength(1);
        response = await runToolRequest(toolRequest, { snapshotDir: cloudDir, chartDir: cloudDir,
          create: () => [{ name: 'trends_ask', execute: async () => {
            const store = new SnapshotStore(cloudDir);
            const snapshot: TermSnapshot = { schema: 'term-snapshot/1', id: randomUUID(), term: 'ChatGPT',
              filter: { geo: 'US', time: 'now 1-d', category: 0, property: '' }, fetchedAt: new Date().toISOString(), status: 'ok',
              interest: { points: [{ time: '2026-11-15T00:00:00Z', value: 50 }], latest: 50, settledLatest: 50, peak: 50 },
              popular: [], rising: [], regions: [] };
            ids.push(snapshot.id); await store.save(snapshot);
            return { ...envelope(), filter: { ...snapshot.filter, property: 'web' }, meta: { fetchedAt: snapshot.fetchedAt, snapshotId: snapshot.id },
              ...snapshotDiff(snapshot, await store.history('ChatGPT', snapshot.filter)) };
          } } as unknown as GtfaTool] });
        return json({ data: { id: `run-${number}`, status: 'SUCCEEDED', defaultKeyValueStoreId: `store-${number}` } });
      }
      return json(response);
    });
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch });
    const options = { token: 'secret', actorId: 'actor', name: 'trends_ask' as const, input: { term: 'ChatGPT', fresh: true },
      settings: { snapshotDir: await directory(), chartDir: null } };
    const first = await callActorTool(client, options);
    expect(first.diff).toBeNull();
    const second = await callActorTool(client, options);
    expect(second.diff).toMatchObject({ from: ids[0], to: ids[1] });
    expect(number).toBe(2);
  });
});

describe('one-off native tool request', () => {
  it('requires diagnostic protocol v2 for a no-retry comparison and rejects other probe tools', async () => {
    const execute = vi.fn(async () => ({ ok: true, schemaVersion: 1, status: 'ok' }));
    const create = vi.fn(() => [{ name: 'trends_compare', execute } as unknown as GtfaTool]);
    const probe = { protocol: 2, name: 'trends_compare', input: { keywords: ['ChatGPT', 'Gemini', 'weather'] } };
    expect(await runToolRequest(probe, { snapshotDir: await directory(), chartDir: await directory(), create }))
      .toMatchObject({ protocol: 2, result: { ok: true }, snapshots: [] });
    expect(execute).toHaveBeenCalledExactlyOnceWith(probe.input, { maxRetries: 0 });
    const wrongTool = await runToolRequest({ ...probe, name: 'trends_ask' }, { snapshotDir: await directory(), chartDir: await directory(), create });
    expect(wrongTool.result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('validates the protocol and history before executing a tool', async () => {
    const create = vi.fn(() => []);
    const result = await runToolRequest({ ...input, protocol: 9 }, { snapshotDir: await directory(), chartDir: await directory(), create });
    expect(result.result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(create).not.toHaveBeenCalled();
  });

  it('retains tool arguments, runtime defaults and the full response', async () => {
    const execute = vi.fn(async () => envelope());
    const create = vi.fn(settings => {
      expect(settings.defaultGeo).toBe('US'); expect(settings.chartDir).toBeNull();
      return [{ name: 'trends_ask', execute } as unknown as GtfaTool];
    });
    const result = await runToolRequest({ ...input, settings: { charts: false } }, { snapshotDir: await directory(), chartDir: await directory(), create });
    expect(execute).toHaveBeenCalledWith(input.input);
    expect(result).toMatchObject({ protocol: 1, result: { interest: { latest: 50 }, diff: null } });
  });
});

describe('own Actor updates and runtime metadata', () => {
  const API = 'https://api.apify.com/v2';
  const SOURCE = 'https://github.com/meka-im/google-trends-for-agent';
  function backend(source: string = SOURCE, owned = true) {
    return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).slice(API.length);
      if (path === '/acts?my=1&limit=1000') return Response.json({ data: { items: owned ? [{ id: 'mine', name: 'google-trends-for-agent' }] : [] } });
      if (path === '/acts/mine/builds?desc=1&limit=1') return Response.json({ data: { items: [] } });
      if (path === '/acts/mine/versions/0.1') return Response.json({ data: { sourceType: 'GIT_REPO', gitRepoUrl: source, envVars: [{ name: 'CUSTOM', value: 'keep' }] } });
      if (path === '/acts/mine/builds?version=0.1&tag=latest' && init?.method === 'POST') return Response.json({ data: { id: 'new-build' } });
      throw new Error('Unexpected request');
    });
  }

  it('starts one official-source build and refuses custom/pinned or unowned Actors without leaking secrets', async () => {
    const { ApifyActorClient } = await import('../src/apify-actor.js');
    const fetchOk = backend();
    expect(await new ApifyActorClient({ fetch: fetchOk as typeof globalThis.fetch }).updateActor('secret', 'mine')).toEqual({ ok: true, actorId: 'mine', buildId: 'new-build' });
    expect(fetchOk.mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(1);

    for (const badSource of [`${SOURCE}#fixed-sha`, 'https://github.com/someone/custom']) {
      const f = backend(badSource);
      expect(await new ApifyActorClient({ fetch: f as typeof globalThis.fetch }).updateActor('secret', 'mine')).toMatchObject({ ok: false, code: 'unsupported-source' });
      expect(f.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
    }

    const unowned = backend(SOURCE, false);
    expect(await new ApifyActorClient({ fetch: unowned as typeof globalThis.fetch }).updateActor('secret', 'mine')).toMatchObject({ ok: false });

    const failing = backend();
    const orig = failing.getMockImplementation()!;
    failing.mockImplementation(async (url, init) => { if (init?.method === 'POST') throw new Error('secret'); return orig(url, init); });
    const err = await new ApifyActorClient({ fetch: failing as typeof globalThis.fetch }).updateActor('secret', 'mine');
    expect(err).toMatchObject({ ok: false, code: 'network' });
    expect(JSON.stringify(err)).not.toContain('secret');
  });

  it('attaches runtime-drift warnings to meta.warnings after the cache write and never bakes them into the cache', async () => {
    const result = envelope();
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/runs?')) return json({ data: { id: 'run-1', status: 'RUNNING' } });
      if (String(url).endsWith('/actor-runs/run-1')) return json({ data: { id: 'run-1', status: 'SUCCEEDED', defaultKeyValueStoreId: 'store-1' } });
      if (String(url).endsWith('/records/TOOL_RESPONSE')) return json({ protocol: 1, runtime: { version: '0.0.1', baselineCatalogRevision: '2026-01-01' }, result, snapshots: [] });
      throw new Error('Unexpected request');
    });
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const settings = { snapshotDir: await directory(), chartDir: null, cache: true };
    const options = { token: 'secret', actorId: 'actor', name: 'trends_ask' as const, input: { term: 'ChatGPT' }, settings };
    const live = await callActorTool(client, options) as Record<string, any>;
    expect(live.warnings).toBeUndefined();
    expect(live.meta.warnings).toEqual([expect.stringMatching(/Actor.*v0\.0\.1.*behind client/)]);
    const cacheFiles = (await readdir(settings.snapshotDir, { recursive: true })).filter(f => String(f).endsWith('.json') && !String(f).includes('/'));
    for (const file of cacheFiles) expect(await readFile(join(settings.snapshotDir, String(file)), 'utf8')).not.toMatch(/behind client/);
    const cached = await callActorTool(client, options) as Record<string, any>;
    expect(cached.meta.cached).toBe(true);
    expect(JSON.stringify(cached)).not.toMatch(/behind client/);
    expect(cached.warnings).toBeUndefined();
  });

  it('reports and normalizes Actor runtime metadata without guessing from buildNumber', async () => {
    const { parseActorRuntime } = await import('../src/actor-runtime.js');
    const { VERSION } = await import('../src/version.js');
    const { BASELINE_CATALOG_REVISION } = await import('../src/baseline-catalog.js');
    const req = await runToolRequest({ protocol: 1, name: 'trends_compare', input: {} }, {
      snapshotDir: '/unused', chartDir: '/unused',
      create: () => [{ name: 'trends_compare', execute: async () => ({ ok: true }) } as unknown as GtfaTool],
    });
    expect(req).toMatchObject({ runtime: { version: VERSION, baselineCatalogRevision: BASELINE_CATALOG_REVISION } });

    for (const runtime of [undefined, { version: 'secret', baselineCatalogRevision: 'today' }, { version: '0.2.23', baselineCatalogRevision: '2026-11-19' }]) {
      const fetch = vi.fn(async (url: string | URL | Request) => String(url).includes('/runs?')
        ? Response.json({ data: { id: 'run', status: 'SUCCEEDED', buildNumber: '0.1.1', defaultKeyValueStoreId: 'store' } })
        : Response.json({ protocol: 1, runtime, result: { ok: true }, snapshots: [] }));
      const output = await new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch }).call('secret', 'mine', { protocol: 1, name: 'trends_compare', input: {} });
      expect(output.runtime).toEqual(parseActorRuntime(runtime));
      expect(JSON.stringify(output)).not.toContain('secret');
    }
  });

  it('rewrites local HTTPS_PROXY hints on cloud Actor 429 errors', () => {
    const rewritten = rewriteActorErrorMessage({
      ok: false,
      status: 'blocked',
      error: {
        code: 'RATE_LIMITED',
        message: 'Google Trends rate limit (HTTP 429). Wait a few seconds before retrying; lower request rate or set HTTPS_PROXY/HTTP_PROXY.',
      },
    });
    expect((rewritten.error as { message: string }).message).not.toContain('HTTPS_PROXY');
    expect((rewritten.error as { message: string }).message).toContain('Apify Actor');
  });

  it('uses deployment defaultBaselines in runToolRequest when request omits baselines, and lets explicit baselines override', async () => {
    const seen: unknown[] = [];
    const defaultBaselines = { version: 2 as const, anchors: [{ term: 'env-anchor', geo: 'US', dailySearches: 5555 }] };
    const requestBaselines = { version: 2 as const, anchors: [{ term: 'req-anchor', geo: 'US', dailySearches: 7777 }] };

    await runToolRequest({ protocol: 1, name: 'trends_compare', input: {}, settings: {} }, {
      snapshotDir: '/unused', chartDir: '/unused', defaultBaselines,
      create: settings => {
        seen.push(settings.baselines);
        return [{ name: 'trends_compare', execute: async () => ({ ok: true }) } as unknown as GtfaTool];
      },
    });
    await runToolRequest({ protocol: 1, name: 'trends_compare', input: {}, settings: { baselines: requestBaselines } }, {
      snapshotDir: '/unused', chartDir: '/unused', defaultBaselines,
      create: settings => {
        seen.push(settings.baselines);
        return [{ name: 'trends_compare', execute: async () => ({ ok: true }) } as unknown as GtfaTool];
      },
    });
    expect(seen[0]).toEqual(defaultBaselines);
    expect(seen[1]).toMatchObject({ anchors: [{ term: 'req-anchor', dailySearches: 7777 }] });
  });

  it('fetches full trends_snapshot via Actor, shares cache across points/svg flags, projects compact defaults, and guards truncated caches', async () => {
    const fullSnapshot = {
      ok: true,
      schemaVersion: 1,
      status: 'partial',
      term: 'Astra',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: 'web' },
      traffic: { unit: 'searches/day', average: 5000, latest: 6000, settledLatest: 5000, peak: 7000, low: 2500, high: 7500, gapCount: 0 },
      series: {
        points: [{ t: '2026-11-01T00:00:00Z', score: 20, traffic: 5000 }],
        anchorPoints: [{ t: '2026-11-01T00:00:00Z', score: 80 }],
      },
      calibration: {
        status: 'ok',
        reasonCode: 'ok',
        catalogVersion: '2026-11-19',
        settledOnly: true,
        rounds: [['sudoku']],
        series: [{
          keyword: 'Astra',
          anchor: { term: 'sudoku', dailySearches: 88000, tolerance: 0.5 },
          traffic: { unit: 'searches/day', average: 5000, latest: 6000, settledLatest: 5000, peak: 7000, low: 2500, high: 7500, gapCount: 0 },
          points: [{ t: '2026-11-01T00:00:00Z', value: 5000 }],
          range: { low: 4000, high: 6000, anchors: ['sudoku'], points: [{ t: '2026-11-01T00:00:00Z', low: 4000, high: 6000 }] },
          period: { from: '2026-11-01T00:00:00Z', to: '2026-11-01T00:00:00Z' },
        }],
      },
      chart: { path: '/remote/chart.svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      chart7d: { path: '/remote/chart.svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      meta: { fetchedAt: new Date().toISOString() },
    };
    const starts: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/runs?')) {
        starts.push(JSON.parse(String(init!.body)).toolRequest.input);
        return json({ data: { id: `run-${starts.length}`, status: 'SUCCEEDED', defaultKeyValueStoreId: `store-${starts.length}` } });
      }
      if (String(url).endsWith('/records/TOOL_RESPONSE')) return json({ protocol: 1, result: fullSnapshot, snapshots: [] });
      throw new Error('Unexpected request');
    });
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const settings = { snapshotDir: await directory(), chartDir: await directory(), cache: true };

    // 1. Default compact call fetches svg: true, points: true from Actor, caches full, returns compact.
    const compact = await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'Astra' }, settings }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ term: 'Astra', svg: true, points: true });
    expect(compact.series).toEqual({ pointCount: 1, anchorPointCount: 1 });
    expect(compact.series).not.toHaveProperty('points');
    expect(compact.series).not.toHaveProperty('anchorPoints');
    expect(compact.calibration.series[0]).not.toHaveProperty('points');
    expect(compact.calibration.series[0].range).toEqual({ low: 4000, high: 6000, anchors: ['sudoku'] });
    expect(compact.chart.svg).toBe('');
    expect(await readFile(compact.chart.path, 'utf8')).toBe(fullSnapshot.chart.svg);

    // 2. Subsequent points: true, svg: true hits cache with 0 extra Actor runs and returns full points + SVG.
    const expanded = await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'Astra', points: true, svg: true }, settings }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(expanded.meta.cached).toBe(true);
    expect(expanded.series.points).toHaveLength(1);
    expect(expanded.series.anchorPoints).toHaveLength(1);
    expect(expanded.calibration.series[0].points).toHaveLength(1);
    expect(expanded.calibration.series[0].range.points).toHaveLength(1);
    expect(expanded.chart.svg).toBe(fullSnapshot.chart.svg);

    // 3. Subsequent compact call also hits cache with 0 extra Actor runs.
    const compactAgain = await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'Astra' }, settings }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(compactAgain.meta.cached).toBe(true);
    expect(compactAgain.series).toEqual({ pointCount: 1, anchorPointCount: 1 });

    // 4. Truncated (compact) partial snapshot from legacy/mocked Actor is accepted for compact callers
    //    but NEVER served to a points: true caller.
    let returnCompact = true;
    const guardStarts: number[] = [];
    const guardFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/runs?')) {
        guardStarts.push(1);
        return json({ data: { id: `g-${guardStarts.length}`, status: 'SUCCEEDED', defaultKeyValueStoreId: `gs-${guardStarts.length}` } });
      }
      if (String(url).endsWith('/records/TOOL_RESPONSE')) {
        return json({
          protocol: 1,
          snapshots: [],
          result: returnCompact
            ? { ...fullSnapshot, series: { pointCount: 1, anchorPointCount: 1 } }
            : fullSnapshot,
        });
      }
      throw new Error('Unexpected request');
    });
    const guardClient = new OnDemandActorClient({ fetch: guardFetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const guardSettings = { snapshotDir: await directory(), chartDir: null, cache: true };
    const firstGuard = await callActorTool(guardClient, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'Astra' }, settings: guardSettings });
    expect(firstGuard.series).toEqual({ pointCount: 1, anchorPointCount: 1 });
    // Compact hit reuses truncated partial cache.
    await callActorTool(guardClient, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'Astra' }, settings: guardSettings });
    expect(guardStarts).toHaveLength(1);
    // points: true bypasses truncated cache and fetches full.
    returnCompact = false;
    const upgradedGuard = await callActorTool(guardClient, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'Astra', points: true }, settings: guardSettings }) as Record<string, any>;
    expect(guardStarts).toHaveLength(2);
    expect(upgradedGuard.series.points).toHaveLength(1);
  });

  it('fetches full trends_ask via Actor, shares cache across points/full flags, projects compact defaults, and guards truncated caches', async () => {
    const fullAsk = {
      ok: true,
      schemaVersion: 1,
      status: 'ok',
      term: 'ChatGPT',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: 'web' },
      interest: {
        points: [{ t: '2026-11-01T00:00:00Z', value: 50 }, { t: '2026-11-02T00:00:00Z', value: 80 }],
        average: 65, latest: 80, settledLatest: 50, peak: 80, gapCount: 0,
      },
      tables: { popular: [], rising: [] },
      regions: Array.from({ length: 14 }, (_, i) => ({ geo: `US-${i + 1}`, name: `State ${i + 1}`, value: 100 - i })),
      diff: {
        term: 'chatgpt',
        from: 'a',
        to: 'b',
        newPopular: [],
        droppedPopular: [],
        newRising: [],
        risingUp: [],
        regionMoves: Array.from({ length: 12 }, (_, i) => ({ code: `US-${i + 1}`, fromRank: i + 1, toRank: 12 - i })),
        interestDelta: { latestFrom: 40, latestTo: 50, delta: 10 },
      },
      meta: { cached: false, ageMin: 0, fetchedAt: new Date().toISOString(), snapshotId: 'b', exploreUrl: 'https://trends.google.com/trends/explore?q=ChatGPT' },
    };
    const starts: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/runs?')) {
        starts.push(JSON.parse(String(init!.body)).toolRequest.input);
        return json({ data: { id: `run-${starts.length}`, status: 'SUCCEEDED', defaultKeyValueStoreId: `store-${starts.length}` } });
      }
      if (String(url).endsWith('/records/TOOL_RESPONSE')) return json({ protocol: 1, result: fullAsk, snapshots: [] });
      throw new Error('Unexpected request');
    });
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const settings = { snapshotDir: await directory(), chartDir: null, cache: true };

    const compact = await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_ask', input: { term: 'ChatGPT' }, settings }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ term: 'ChatGPT', points: true, full: true });
    expect(compact.interest).not.toHaveProperty('points');
    expect(compact.regions).toHaveLength(10);
    expect(compact.diff.regionMoves).toHaveLength(10);
    expect(compact.meta).toMatchObject({ regionsTotal: 14, regionMovesTotal: 12 });

    const expanded = await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_ask', input: { term: 'ChatGPT', points: true, full: true }, settings }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(expanded.meta.cached).toBe(true);
    expect(expanded.interest.points).toHaveLength(2);
    expect(expanded.regions).toHaveLength(14);
    expect(expanded.diff.regionMoves).toHaveLength(12);
    expect(expanded.meta).not.toHaveProperty('regionsTotal');
    expect(expanded.meta).not.toHaveProperty('regionMovesTotal');
  });

  it('retries transient HTTP 502/503/504 up to 2 times in request() and check(), cancelling failed bodies and respecting AbortSignal', async () => {
    const cancelledBodies: number[] = [];
    const transientResponse = (status: number) => new Response(
      new ReadableStream({ cancel() { cancelledBodies.push(status); } }),
      { status },
    );

    // Succeeds on 3rd attempt (502 -> 503 -> 200) in request() via call()
    let pollAttempts = 0;
    const fetchRecover = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/runs?')) return json({ data: { id: 'run-retry', status: 'RUNNING' } });
      if (String(url).endsWith('/actor-runs/run-retry')) {
        pollAttempts++;
        if (pollAttempts === 1) return transientResponse(502);
        if (pollAttempts === 2) return transientResponse(503);
        return json({ data: { id: 'run-retry', status: 'SUCCEEDED', defaultKeyValueStoreId: 'store-retry' } });
      }
      if (String(url).endsWith('/records/TOOL_RESPONSE')) return json({ protocol: 1, result: envelope(), snapshots: [] });
      throw new Error('Unexpected request');
    });
    const client = new OnDemandActorClient({
      fetch: fetchRecover as typeof globalThis.fetch,
      pollIntervalMs: 0,
      retryDelaysMs: [0, 0],
    });
    const ok = await client.call('secret', 'actor', input);
    expect(ok.result).toMatchObject({ ok: true, term: 'ChatGPT' });
    expect(pollAttempts).toBe(3);
    expect(cancelledBodies).toEqual([502, 503]);

    // Exhausts 3 attempts on persistent 504
    let exhaustCalls = 0;
    const fetchExhaust = vi.fn(async () => {
      exhaustCalls++;
      return transientResponse(504);
    });
    await expect(new OnDemandActorClient({
      fetch: fetchExhaust as typeof globalThis.fetch,
      retryDelaysMs: [0, 0],
    }).check('secret', 'actor')).rejects.toMatchObject({ code: 'NETWORK_ERROR', message: 'Apify API returned HTTP 504.' });
    expect(exhaustCalls).toBe(3);

    // check() recovers after transient 503 -> 504 -> 200
    let checkAttempts = 0;
    const fetchCheckRecover = vi.fn(async () => {
      checkAttempts++;
      if (checkAttempts === 1) return transientResponse(503);
      if (checkAttempts === 2) return transientResponse(504);
      return json({ data: { taggedBuilds: { latest: { buildId: 'build' } } } });
    });
    await new OnDemandActorClient({
      fetch: fetchCheckRecover as typeof globalThis.fetch,
      retryDelaysMs: [0, 0],
    }).check('secret', 'actor');
    expect(checkAttempts).toBe(3);

    // 401/403/404 stay non-retriable INVALID_INPUT
    for (const status of [401, 403, 404]) {
      const fetchAuth = vi.fn(async () => json({ error: 'nope' }, status));
      await expect(new OnDemandActorClient({
        fetch: fetchAuth as typeof globalThis.fetch,
        retryDelaysMs: [0, 0],
      }).check('secret', 'actor')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(fetchAuth).toHaveBeenCalledTimes(1);
    }

    // Respects AbortSignal during retry backoff delay
    const controller = new AbortController();
    const fetchAbort = vi.fn(async () => {
      queueMicrotask(() => controller.abort());
      return transientResponse(503);
    });
    await expect(new OnDemandActorClient({
      fetch: fetchAbort as typeof globalThis.fetch,
      retryDelaysMs: [5_000, 5_000],
    }).check('secret', 'actor', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchAbort).toHaveBeenCalledTimes(1);

    // Never retries POST /runs on 502/503/504 so ambiguous responses cannot duplicate paid work
    for (const status of [502, 503, 504]) {
      const fetchRunStart = vi.fn(async () => transientResponse(status));
      await expect(new OnDemandActorClient({
        fetch: fetchRunStart as typeof globalThis.fetch,
        pollIntervalMs: 0,
        retryDelaysMs: [0, 0],
      }).call('secret', 'actor', input)).rejects.toMatchObject({ code: 'NETWORK_ERROR', message: `Apify API returned HTTP ${status}.` });
      expect(fetchRunStart).toHaveBeenCalledTimes(1);
    }

    // Retries GET output read on 502/503/504 and succeeds
    let outputAttempts = 0;
    const fetchOutputRetry = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/runs?')) return json({ data: { id: 'run-out', status: 'SUCCEEDED', defaultKeyValueStoreId: 'store-out' } });
      if (String(url).endsWith('/records/TOOL_RESPONSE')) {
        outputAttempts++;
        if (outputAttempts === 1) return transientResponse(504);
        return json({ protocol: 1, result: envelope(), snapshots: [] });
      }
      throw new Error('Unexpected request');
    });
    const outRes = await new OnDemandActorClient({
      fetch: fetchOutputRetry as typeof globalThis.fetch,
      pollIntervalMs: 0,
      retryDelaysMs: [0, 0],
    }).call('secret', 'actor', input);
    expect(outRes.result).toMatchObject({ ok: true, term: 'ChatGPT' });
    expect(outputAttempts).toBe(2);
  });

  it('injects and rewrites live cache age suffix inside result.summary on local Actor cache hits', async () => {
    const fetchedAt = new Date(Date.now() - 216 * 60_000).toISOString(); // 3.6h ago
    const snapshotEnvelope = {
      ok: true,
      schemaVersion: 1,
      status: 'ok',
      term: 'gemini 4',
      summary: 'gemini 4 ≈ 107.5k searches/day (US·7d, cached 10m ago), 0.67× stopwatch; rising',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: 'web' },
      series: {
        points: [{ t: '2026-11-01T00:00:00Z', score: 20, traffic: 5000 }],
        anchorPoints: [{ t: '2026-11-01T00:00:00Z', score: 80 }],
      },
      chart: { path: '/remote/chart.svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      chart7d: { path: '/remote/chart.svg', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      meta: { cached: false, ageMin: 0, fetchedAt },
    };
    const askFullEnvelope = {
      ok: true,
      schemaVersion: 1,
      status: 'ok',
      term: 'gemini 4',
      summary: 'gemini 4: latest 50, peak 80; 1 popular, 1 rising; top rising "gemini 4 api"',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: 'web' },
      interest: {
        points: [{ t: '2026-11-01T00:00:00Z', value: 50 }],
        average: 50, latest: 50, settledLatest: 50, peak: 80, gapCount: 0,
      },
      tables: { popular: [], rising: [] },
      regions: [],
      diff: null,
      meta: { cached: false, ageMin: 0, fetchedAt },
    };
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/runs?')) {
        const name = JSON.parse(String(init!.body)).toolRequest.name;
        return json({ data: { id: `run-${name}`, status: 'SUCCEEDED', defaultKeyValueStoreId: `store-${name}` } });
      }
      if (String(url).endsWith('/store-trends_snapshot/records/TOOL_RESPONSE')) {
        return json({ protocol: 1, result: snapshotEnvelope, snapshots: [] });
      }
      if (String(url).endsWith('/store-trends_ask/records/TOOL_RESPONSE')) {
        return json({ protocol: 1, result: askFullEnvelope, snapshots: [] });
      }
      throw new Error(`Unexpected request: ${String(url)}`);
    });
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const settings = { snapshotDir: await directory(), chartDir: null, cache: true };

    await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'gemini 4' }, settings });
    const cachedSnap = await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_snapshot', input: { term: 'gemini 4' }, settings });
    expect(cachedSnap.meta).toMatchObject({ cached: true });
    expect(cachedSnap.summary).toBe('gemini 4 ≈ 107.5k searches/day (US·7d, cached 3.6h ago), 0.67× stopwatch; rising');

    await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_ask', input: { term: 'gemini 4' }, settings });
    const cachedAsk = await callActorTool(client, { token: 'secret', actorId: 'actor', name: 'trends_ask', input: { term: 'gemini 4' }, settings });
    expect(cachedAsk.meta).toMatchObject({ cached: true });
    expect(cachedAsk.summary).toBe('gemini 4: latest 50, peak 80; 1 popular, 1 rising; top rising "gemini 4 api", cached 3.6h ago');
  });
});
