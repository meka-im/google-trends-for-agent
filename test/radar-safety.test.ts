import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RADAR_STATE_FILE, RadarStore, emptyRadarState, mergeRadarSignals, normalizeRadarKey, reconcileWatchPool, scanMultiSourceRadar } from '../src/radar.js';
import { safeHttpUrl } from '../src/safe-url.js';
import type { RadarItem, WatchPoolEntry } from '../src/radar-types.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async () => { const d = await mkdtemp(join(tmpdir(), 'gtfa-radar-safety-')); dirs.push(d); return d; };

describe('safeHttpUrl', () => {
  it('accepts only http(s) URLs', () => {
    expect(safeHttpUrl('https://github.com/a/b')).toBe('https://github.com/a/b');
    expect(safeHttpUrl(' http://example.com/x?y=1 ')).toBe('http://example.com/x?y=1');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' \tjavascript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:msgbox(1)', 'file:///etc/passwd', 'ftp://x.test/a', '//evil.test/a', '/relative', 'not a url', '', 'https://user:pw@example.com/', undefined, null, 42, {}]) {
      expect(safeHttpUrl(bad), String(bad)).toBeUndefined();
    }
  });
});

describe('normalizeRadarKey is Unicode-aware', () => {
  it('keeps kana, Hangul, Cyrillic, accented Latin and CJK; still strips punctuation', () => {
    expect(normalizeRadarKey('ポケモン')).toBe('ポケモン');
    expect(normalizeRadarKey('ひらがな')).toBe('ひらがな');
    expect(normalizeRadarKey('한국')).toBe('한국');
    expect(normalizeRadarKey('Привет, Мир!')).toBe('привет мир');
    expect(normalizeRadarKey('Müller')).toBe('müller');
    expect(normalizeRadarKey('Café   Crème')).toBe('café crème');
    expect(normalizeRadarKey('你好 世界')).toBe('你好 世界');
    expect(normalizeRadarKey('Show HN: Grok-Build!')).toBe('grok build');
    expect(normalizeRadarKey('mid  scan term!')).toBe(normalizeRadarKey('Mid Scan Term'));
    expect(normalizeRadarKey('!!!')).toBe('');
  });

  it('does not collapse distinct non-ASCII names to the empty key in merge, pool add or reconcile', async () => {
    const cand = (name: string) => ({
      name, query: name, summary: '', category: 'trend' as const, source: 'google' as const,
      signal: { source: 'google' as const, label: name }, weight: 50, ageHours: 5, ageLabel: '5h', velocityLabel: '1K', trafficValue: 1000, isHighValueSignal: false,
    });
    const items = mergeRadarSignals([cand('ポケモン'), cand('한국'), cand('Müller'), cand('Москва')], [], '2026-12-01T00:00:00.000Z');
    expect(items.map(i => i.name).sort()).toEqual(['Müller', 'Москва', 'ポケモン', '한국'].sort());

    const store = new RadarStore(await tmp());
    await store.addToWatchPool({ term: 'ポケモン' });
    await store.addToWatchPool({ term: '한국' });
    await store.addToWatchPool({ term: 'ポケモン!' });
    const state = await store.addToWatchPool({ term: 'Müller' });
    expect(state.watchPool.map(e => e.name).sort()).toEqual(['Müller', 'ポケモン', '한국'].sort());

    const now = '2026-12-10T00:00:00.000Z';
    const entry = (name: string): WatchPoolEntry => ({
      id: name, name, query: name, geo: 'JP', addedAt: '2026-12-09T20:00:00.000Z', lastCheckedAt: '2026-12-09T20:00:00.000Z', status: 'watching',
      baselineMetricLabel: '1K', baselineTrafficValue: 1000, baselineResonance: 1, currentMetricLabel: '1K', currentTrafficValue: 1000, currentResonance: 1, sources: ['google'],
    });
    const item = (name: string, trafficValue: number): RadarItem => ({
      id: name, name, query: name, summary: '', category: 'tool', verdict: 'early',
      metrics: { ageHours: 5, ageLabel: '5h', velocityLabel: `${trafficValue}`, burstScore: 50, trafficValue }, sources: ['google'],
      resonance: 1, score: 10, isNew: false, firstSeenAt: now, signals: [], discoveredAt: now,
    });
    const next = reconcileWatchPool([entry('ポケモン'), entry('한국'), entry('Müller')], [item('ポケモン', 2000), item('한국', 100)], now);
    expect(Object.fromEntries(next.map(e => [e.name, e.status]))).toEqual({ 'ポケモン': 'rising', '한국': 'watching', 'Müller': 'watching' });
    expect(next.find(e => e.name === 'ポケモン')!.currentTrafficValue).toBe(2000);
  });
});

describe('radar external URL safety', () => {
  const googleDown = vi.fn(async () => ({ status: 429, headers: {}, body: '' }));

  it('omits non-http(s) upstream URLs and falls back to the HN item page', async () => {
    const store = new RadarStore(await tmp());
    const fetchMock = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.includes('api.github.com')) return new Response(JSON.stringify({ items: [{ name: 'evilrepo', description: 'x', stargazers_count: 2000, created_at: new Date(Date.now() - 2 * 86_400_000).toISOString(), html_url: 'javascript:alert(1)' }] }), { status: 200 });
      if (s.includes('huggingface.co/api/models')) return new Response(JSON.stringify([{ id: 'org/we ird?x#y', likes: 500 }]), { status: 200 });
      if (s.includes('huggingface.co/api/spaces')) return new Response(JSON.stringify([]), { status: 200 });
      if (s.includes('hn.algolia.com')) return new Response(JSON.stringify({ hits: [
        { objectID: '1', title: 'Show HN: dataurl', points: 300, url: 'data:text/html,<script>alert(1)</script>', _tags: ['show_hn'] },
        { objectID: '2', title: 'Show HN: vburl', points: 300, url: 'vbscript:msgbox(1)', _tags: ['show_hn'] },
        { objectID: '3', title: 'Show HN: goodurl', points: 300, url: 'https://example.com/post', _tags: ['show_hn'] },
        { objectID: '4&evil=1', title: 'Show HN: noUrl', points: 300, _tags: ['show_hn'] },
      ] }), { status: 200 });
      return new Response('', { status: 404 });
    });
    const state = await scanMultiSourceRadar({ store, fetch: fetchMock as unknown as typeof globalThis.fetch, localTransport: googleDown, checkDomains: false });
    const byName = (name: string) => state.items.find(i => i.name === name)!;
    expect(byName('evilrepo').primaryUrl).toBeUndefined();
    expect(byName('evilrepo').signals.every(s => s.url === undefined)).toBe(true);
    expect(byName('dataurl').primaryUrl).toBe('https://news.ycombinator.com/item?id=1');
    expect(byName('vburl').primaryUrl).toBe('https://news.ycombinator.com/item?id=2');
    expect(byName('goodurl').primaryUrl).toBe('https://example.com/post');
    expect(byName('noUrl').primaryUrl).toBe('https://news.ycombinator.com/item?id=4%26evil%3D1');
    const hf = byName('we ird?x#y');
    expect(hf.primaryUrl).toBe('https://huggingface.co/org/we%20ird%3Fx%23y');
    for (const item of state.items) {
      for (const url of [item.primaryUrl, ...item.signals.map(s => s.url)]) {
        if (url !== undefined) expect(url).toMatch(/^https?:\/\//);
      }
    }
  });

  it('scrubs unsafe URLs from a persisted radar-state.json on load', async () => {
    const dir = await tmp();
    const now = '2026-12-01T00:00:00.000Z';
    const poisoned = {
      ...emptyRadarState(),
      items: [{
        id: 'a', name: 'A', query: 'A', summary: '', category: 'tool', verdict: 'early',
        metrics: { ageHours: 1, ageLabel: '1h', velocityLabel: 'x', burstScore: 50, trafficValue: 1 }, sources: ['hn'], resonance: 1, score: 1, isNew: false, firstSeenAt: now, discoveredAt: now,
        primaryUrl: 'javascript:alert(1)',
        signals: [{ source: 'hn', label: 'bad', url: 'data:text/html,x' }, { source: 'github', label: 'ok', url: 'https://github.com/a/b' }],
      }, {
        id: 'b', name: 'B', query: 'B', summary: '', category: 'tool', verdict: 'early',
        metrics: { ageHours: 1, ageLabel: '1h', velocityLabel: 'x', burstScore: 50, trafficValue: 1 }, sources: ['hn'], resonance: 1, score: 1, isNew: false, firstSeenAt: now, discoveredAt: now,
        primaryUrl: 'https://example.com/b', signals: [],
      }],
      watchPool: [{
        id: 'w', name: 'W', query: 'W', geo: 'US', addedAt: now, lastCheckedAt: now, status: 'watching', baselineMetricLabel: '', baselineTrafficValue: 0, baselineResonance: 1,
        currentMetricLabel: '', currentTrafficValue: 0, currentResonance: 1, sources: ['hn'], primaryUrl: 'vbscript:msgbox(1)',
      }],
    };
    await writeFile(join(dir, RADAR_STATE_FILE), JSON.stringify(poisoned));
    const loaded = await new RadarStore(dir).load();
    expect(loaded.items[0]!.primaryUrl).toBeUndefined();
    expect('primaryUrl' in loaded.items[0]!).toBe(false);
    expect(loaded.items[0]!.signals[0]!.url).toBeUndefined();
    expect(loaded.items[0]!.signals[1]!.url).toBe('https://github.com/a/b');
    expect(loaded.items[1]!.primaryUrl).toBe('https://example.com/b');
    expect(loaded.watchPool[0]!.primaryUrl).toBeUndefined();
  });

  it('survives null / non-object entries in a persisted radar-state.json instead of wiping state', async () => {
    const dir = await tmp();
    const now = '2026-12-01T00:00:00.000Z';
    const good = {
      id: 'a', name: 'A', query: 'A', summary: '', category: 'tool', verdict: 'early',
      metrics: { ageHours: 1, ageLabel: '1h', velocityLabel: 'x', burstScore: 50, trafficValue: 1 }, sources: ['hn'], resonance: 1, score: 1, isNew: false, firstSeenAt: now, discoveredAt: now,
      primaryUrl: 'https://example.com/a', signals: [null, 'oops', { source: 'hn', label: 'ok', url: 'https://example.com/s' }],
    };
    await writeFile(join(dir, RADAR_STATE_FILE), JSON.stringify({ ...emptyRadarState(), items: [null, good, 7], watchPool: [null, { id: 'w', name: 'W', primaryUrl: 'javascript:1' }] }));
    const loaded = await new RadarStore(dir).load();
    expect(loaded.items.map(i => i.id)).toEqual(['a']);
    expect(loaded.items[0]!.signals).toEqual([{ source: 'hn', label: 'ok', url: 'https://example.com/s' }]);
    expect(loaded.watchPool).toHaveLength(1);
    expect(loaded.watchPool[0]!.primaryUrl).toBeUndefined();
  });
});
