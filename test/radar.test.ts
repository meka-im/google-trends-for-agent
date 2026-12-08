import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RadarStore, analyzeRadarState, mergeRadarSignals, reconcileWatchPool, scanMultiSourceRadar } from '../src/radar.js';
import { capGrowthInText } from '../src/trending-growth.js';
import type { RadarItem, WatchPoolEntry } from '../src/radar-types.js';
import { createRadarBoundary, radarRoute } from '../src/radar-route.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('Multi-source AI New-Term Radar', () => {
  it('detects cross-platform resonance and ranks multi-source hits first', () => {
    const items = mergeRadarSignals([
      {
        name: 'Grok Build', query: 'Grok Build', summary: 'GH breakout', category: 'tool', source: 'github',
        signal: { source: 'github', label: 'GitHub 3天 · 2.4K★' }, weight: 70,
        ageHours: 72, ageLabel: '建库 3 天', velocityLabel: '+800★/天 (2.4K★)', trafficValue: 800, isHighValueSignal: true,
      },
      {
        name: 'Show HN: Grok Build - AI coder', query: 'Grok Build', summary: 'HN hit', category: 'product', source: 'hn',
        signal: { source: 'hn', label: 'Show HN 412赞' }, weight: 65,
        ageHours: 6, ageLabel: '6h 前', velocityLabel: 'HN 412赞 (+68/h)', trafficValue: 412, isHighValueSignal: true,
      },
      {
        name: 'Single Term', query: 'Single Term', summary: 'HF model', category: 'model', source: 'huggingface',
        signal: { source: 'huggingface', label: 'HF #1' }, weight: 80,
        ageHours: 48, ageLabel: '2 天', velocityLabel: 'HF #1 · 900 赞', trafficValue: 900, isHighValueSignal: true,
      },
    ], [], '2026-12-01T10:00:00.000Z');

    expect(items[0]).toMatchObject({ name: 'Grok Build', resonance: 2, verdict: 'high_value' });
    expect(items[0]!.sources).toEqual(['github', 'hn']);
    expect(items[1]).toMatchObject({ name: 'Single Term', resonance: 1, verdict: 'high_value' });
  });

  it('scans 4 sources in parallel, stays resilient on partial failure, and generates instant AI analysis', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-radar-'));
    dirs.push(dir);
    const store = new RadarStore(dir);

    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes('api.github.com')) {
        return new Response(JSON.stringify({
          items: [{ name: 'onetake', full_name: 'feitangyuan/onetake', description: 'One-take promo films', stargazers_count: 1400, created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), html_url: 'https://github.com/feitangyuan/onetake' }],
        }), { status: 200 });
      }
      if (s.includes('huggingface.co/api/models')) {
        return new Response(JSON.stringify([{ id: 'Qwen/Qwen-Image-2.1', likes: 980, pipeline_tag: 'text-to-image' }]), { status: 200 });
      }
      if (s.includes('huggingface.co/api/spaces')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (s.includes('hn.algolia.com')) {
        return new Response(JSON.stringify({
          hits: [{ objectID: '123', title: 'Show HN: onetake – continuous promo videos', points: 320, num_comments: 85, _tags: ['show_hn'] }],
        }), { status: 200 });
      }
      if (s.includes('rdap.verisign.com')) return new Response('', { status: 404 });
      return new Response('', { status: 404 });
    });

    const failGoogleTransport = vi.fn(async () => ({ status: 429, headers: {}, body: '' }));
    const scanned = await scanMultiSourceRadar({
      store,
      fetch: mockFetch as unknown as typeof globalThis.fetch,
      localTransport: failGoogleTransport,
      checkDomains: true,
    });

    expect(scanned.sourceCounts.github).toBe(1);
    expect(scanned.sourceCounts.huggingface).toBe(1);
    expect(scanned.sourceCounts.hn).toBe(1);
    expect(scanned.sourceErrors.google).toBeTruthy();
    expect(scanned.resonanceCount).toBe(1);
    expect(scanned.items[0]).toMatchObject({ name: 'onetake', resonance: 2, dotComAvailable: true });

    const { analysis } = await analyzeRadarState({ store, fetch: mockFetch as unknown as typeof globalThis.fetch });
    expect(analysis.bullets.length).toBeGreaterThan(0);
    expect(analysis.promptForChat).toContain('onetake');

    const route = radarRoute(createRadarBoundary({ getSnapshotDir: () => dir, fetch: mockFetch as unknown as typeof globalThis.fetch, localTransport: failGoogleTransport }), () => undefined);
    const getRes = await (await route.fetch(new Request('http://localhost/api/gtfa.radar'))).json();
    expect(getRes.ok).toBe(true);
    expect(getRes.state.items[0].name).toBe('onetake');

    // Watch Pool add & remove
    const added = await (await route.fetch(new Request('http://localhost/api/gtfa.radar', {
      method: 'POST',
      body: JSON.stringify({ action: 'watchAdd', itemId: getRes.state.items[0].id }),
    }))).json();
    expect(added.ok).toBe(true);
    expect(added.state.watchPool).toHaveLength(1);
    expect(added.state.watchPool[0].name).toBe('onetake');

    const poolAnalysis = await analyzeRadarState({ store, scope: 'pool', fetch: mockFetch as unknown as typeof globalThis.fetch });
    expect(poolAnalysis.analysis.scope).toBe('pool');
    expect(poolAnalysis.analysis.promptForChat).toContain('onetake');
  });

  const jsonFetch = (extra?: (url: string) => Response | Promise<Response> | undefined) => vi.fn(async (url: string | URL) => {
    const s = String(url);
    const custom = await extra?.(s);
    if (custom) return custom;
    if (s.includes('api.github.com')) return new Response(JSON.stringify({ items: [] }), { status: 200 });
    if (s.includes('huggingface.co/api')) return new Response(JSON.stringify([]), { status: 200 });
    if (s.includes('hn.algolia.com')) return new Response(JSON.stringify({ hits: [] }), { status: 200 });
    return new Response('', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  const googleHtml = (rows: Array<{ title: string; volume: number; growthPct: number }>, geo: string) =>
    `<script>AF_initDataCallback({key: 'ds:0', hash: '1', data: [null, ${JSON.stringify(rows.map(r => [r.title, null, geo, [Math.floor(Date.now() / 1000) - 7200], null, null, r.volume, null, r.growthPct, ['related a'], [18], [['n']], r.title.toLowerCase()]))}]});</script>`;

  it('caps Google growth at 1000%+ in scanned labels and rewrites legacy persisted labels', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-radar-cap-'));
    dirs.push(dir);
    const store = new RadarStore(dir);
    const transport = vi.fn(async (req: { url: string }) => {
      const geo = new URL(req.url).searchParams.get('geo')!;
      return { status: 200, headers: {}, body: googleHtml([{ title: 'Grok Build', volume: 50_000, growthPct: 2500 }, { title: 'Calm Term', volume: 20_000, growthPct: 320 }], geo) };
    });
    const state = await scanMultiSourceRadar({ store, fetch: jsonFetch(), localTransport: transport, checkDomains: false, googleMinIntervalMs: 0 });
    const hot = state.items.find(i => i.name === 'Grok Build')!;
    expect(hot.metrics.velocityLabel).toBe('50K+ · 1000%+');
    expect(hot.metrics).toMatchObject({ growthPct: 2500, growthLabel: '1000%+' });
    expect(hot.summary).not.toMatch(/2,500%|2500%/);
    expect(JSON.stringify(state.items.map(i => [i.summary, i.metrics.velocityLabel]))).not.toContain('2,500');
    const calm = state.items.find(i => i.name === 'Calm Term')!;
    expect(calm.metrics.velocityLabel).toContain('+320%');
    expect(capGrowthInText('50K+ · +2,500%')).toBe('50K+ · 1000%+');
    expect(capGrowthInText('+999% and 1,000% and 1000%+')).toBe('+999% and 1000%+ and 1000%+');
  });

  it('moves Watch Pool entries between watching, rising and cooling', () => {
    const now = '2026-12-10T00:00:00.000Z';
    const entry = (over: Partial<WatchPoolEntry>): WatchPoolEntry => ({
      id: over.name ?? 'x', name: 'x', query: 'x', geo: 'US', addedAt: '2026-12-09T20:00:00.000Z', lastCheckedAt: '2026-12-09T20:00:00.000Z', status: 'watching',
      baselineMetricLabel: '1K', baselineTrafficValue: 1000, baselineResonance: 1, currentMetricLabel: '1K', currentTrafficValue: 1000, currentResonance: 1, sources: ['hn'], ...over,
    });
    const item = (name: string, trafficValue: number, resonance: number): RadarItem => ({
      id: name, name, query: name, summary: '', category: 'tool', verdict: 'early',
      metrics: { ageHours: 5, ageLabel: '5h', velocityLabel: `${trafficValue}`, burstScore: 50, trafficValue }, sources: ['hn', 'github'].slice(0, resonance) as RadarItem['sources'],
      resonance, score: 10, isNew: false, firstSeenAt: now, signals: [], discoveredAt: now,
    });
    const pool = [
      entry({ name: 'steady' }), entry({ name: 'climber' }), entry({ name: 'resonant' }), entry({ name: 'faded', addedAt: '2026-12-08T00:00:00.000Z' }),
      entry({ name: 'gone-young' }), entry({ name: 'gone-old', addedAt: '2026-12-01T00:00:00.000Z' }),
    ];
    const next = reconcileWatchPool(pool, [item('steady', 1100, 1), item('climber', 1300, 1), item('resonant', 900, 2), item('faded', 400, 1)], now);
    const status = Object.fromEntries(next.map(e => [e.name, e.status]));
    expect(status).toEqual({ steady: 'watching', climber: 'rising', resonant: 'rising', faded: 'cooling', 'gone-young': 'watching', 'gone-old': 'cooling' });
    expect(next.find(e => e.name === 'climber')).toMatchObject({ currentTrafficValue: 1300, baselineTrafficValue: 1000, lastCheckedAt: now });
    expect(next.find(e => e.name === 'resonant')!.sources).toEqual(['hn', 'github']);
  });

  it('keeps Watch Pool edits made during a slow scan and dedupes pool entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-radar-race-'));
    dirs.push(dir);
    const store = new RadarStore(dir);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slowFetch = jsonFetch(url => url.includes('hn.algolia.com') ? gate.then(() => new Response(JSON.stringify({ hits: [] }), { status: 200 })) : undefined);
    const scanning = scanMultiSourceRadar({ store, fetch: slowFetch, localTransport: vi.fn(async () => ({ status: 429, headers: {}, body: '' })), checkDomains: false });
    await vi.waitFor(() => expect(slowFetch).toHaveBeenCalled());
    await store.addToWatchPool({ term: 'Mid Scan Term', geo: 'gb' });
    await store.addToWatchPool({ term: 'mid  scan term!' });
    release();
    const done = await scanning;
    expect(done.watchPool).toHaveLength(1);
    expect(done.watchPool[0]).toMatchObject({ name: 'Mid Scan Term', geo: 'GB', status: 'watching' });
    expect((await store.load()).watchPool).toHaveLength(1);
    await expect(store.addToWatchPool({})).rejects.toThrow(/Keyword is required/);
    const removed = await store.removeFromWatchPool(done.watchPool[0]!.id);
    expect(removed.watchPool).toEqual([]);
  });

  it('rejects invalid radar requests, returns 409 for concurrent scans, and never leaks secrets or stacks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-radar-route-'));
    dirs.push(dir);
    const secret = 'sk-test-abcdef1234567890';
    vi.stubEnv('DEEPSEEK_API_KEY', secret);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const boundary = {
      getSnapshotDir: () => dir,
      scan: vi.fn(async () => { await gate; throw new Error(`upstream said Bearer ${secret} (key ${secret})\n    at leakyFrame (/Users/x/radar.ts:9:9)`); }),
      analyze: vi.fn(async () => { throw new Error('should not be reached'); }),
    };
    const route = radarRoute(boundary, () => undefined);
    const post = (body: unknown, raw = false) => route.fetch(new Request('http://localhost/api/gtfa.radar', { method: 'POST', body: raw ? String(body) : JSON.stringify(body) }));
    for (const bad of [{ action: 'unknown' }, { action: 'scan', extra: true }, { action: 'watchAdd' }, { action: 'watchAdd', term: 'x', geo: 'USA' }, { action: 'watchAdd', term: 'x'.repeat(101) },
      { action: 'watchRemove' }, { action: 'analyze', question: 'q'.repeat(301) }, { action: 'analyze', scope: 'everything' }]) {
      expect((await post(bad)).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
    }
    expect((await post('{oops', true)).status).toBe(400);
    expect((await post('x'.repeat(33 * 1024), true)).status).toBe(413);
    expect((await route.fetch(new Request('http://localhost/api/gtfa.radar', { method: 'PUT' }))).status).toBe(405);
    expect(boundary.scan).not.toHaveBeenCalled();

    const first = post({ action: 'scan' });
    await vi.waitFor(() => expect(boundary.scan).toHaveBeenCalled());
    expect((await post({ action: 'scan' })).status).toBe(409);
    release();
    const failed = await first;
    const text = await failed.text();
    expect(failed.status).toBe(500);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('leakyFrame');
    expect(text).not.toContain('/Users/');
    // The scan lock is released after a failure so the next scan can run.
    boundary.scan.mockRejectedValueOnce(new Error('again'));
    expect((await post({ action: 'scan' })).status).toBe(500);
    expect(boundary.scan).toHaveBeenCalledTimes(2);
  });

  it('passes AbortSignal to sources, stops cancelled scans, and falls back safely when the LLM call fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfa-radar-abort-'));
    dirs.push(dir);
    const store = new RadarStore(dir);
    const controller = new AbortController();
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchSpy = vi.fn(async (url: string | URL, init?: RequestInit) => {
      signals.push(init?.signal);
      if (String(url).includes('hn.algolia.com')) controller.abort();
      return new Response(JSON.stringify(String(url).includes('algolia') ? { hits: [] } : String(url).includes('github') ? { items: [] } : []), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    await expect(scanMultiSourceRadar({ store, fetch: fetchSpy, localTransport: vi.fn(async () => ({ status: 429, headers: {}, body: '' })), checkDomains: false, signal: controller.signal })).rejects.toThrow();
    expect(signals.length).toBeGreaterThanOrEqual(3);
    expect(signals.every(sig => sig instanceof AbortSignal)).toBe(true);
    expect((await store.load()).scannedAt).toBeNull();

    // Seed one item, then make the LLM endpoint fail with an error that echoes the key.
    const secret = 'sk-llm-secret-0123456789';
    vi.stubEnv('DEEPSEEK_API_KEY', secret);
    await store.save({ ...(await store.load()), scannedAt: '2026-12-10T00:00:00.000Z', items: mergeRadarSignals([{
      name: 'Onetake', query: 'onetake', summary: 's', category: 'tool', source: 'github', signal: { source: 'github', label: 'GH' }, weight: 70,
      ageHours: 24, ageLabel: '1d', velocityLabel: '+100★/天', trafficValue: 100, isHighValueSignal: true,
    }], [], '2026-12-10T00:00:00.000Z') });
    const failing = vi.fn(async () => { throw new Error(`connect ECONNRESET Authorization: Bearer ${secret}`); }) as unknown as typeof globalThis.fetch;
    const { analysis } = await analyzeRadarState({ store, fetch: failing });
    expect(failing).toHaveBeenCalledOnce();
    expect(analysis.mode).toBe('structured');
    expect(JSON.stringify(analysis)).not.toContain(secret);
    expect(await readFile(store.filePath, 'utf8')).not.toContain(secret);
    await expect(analyzeRadarState({ store, fetch: failing, signal: AbortSignal.abort() })).rejects.toThrow();

    // Plain-http, non-local LLM base URLs are never called with the API key.
    vi.stubEnv('DEEPSEEK_BASE_URL', 'http://evil.test/v1');
    const spy = vi.fn() as unknown as typeof globalThis.fetch;
    expect((await analyzeRadarState({ store, fetch: spy })).analysis.mode).toBe('structured');
    expect(spy).not.toHaveBeenCalled();

    // A well-formed https LLM answer is used and saved.
    vi.stubEnv('DEEPSEEK_BASE_URL', 'https://llm.example/v1');
    const ok = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ headline: 'Act on Onetake', bullets: [{ title: 'Why', detail: 'Fast star growth', action: 'Watch' }] }) } }] }), { status: 200 })) as unknown as typeof globalThis.fetch;
    const llm = await analyzeRadarState({ store, fetch: ok });
    expect(llm.analysis).toMatchObject({ mode: 'llm', headline: 'Act on Onetake' });
    expect((await store.load()).lastAnalysis?.headline).toBe('Act on Onetake');
  });
});
