import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/mcp.js';
import { askEnvelope, createTools, SCHEMA_VERSION } from '../src/tools.js';
import { runSnapshotCli } from '../src/snapshot-cli.js';
import { diffSnapshots, LOW_SAMPLE_WARNING, snapshotDiff, SnapshotStore, snapshotTerm, type TermSnapshot } from '../src/snapshot.js';
import { validateTerms } from '../src/validate.js';
import { fetchTrafficSnapshot, snapshotTrafficTerm, trafficSnapshotEnvelope, trafficSnapshotError } from '../src/trends-snapshot.js';
import type { Baselines } from '../src/traffic.js';
import type { Transport } from '../src/transport.js';

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'gtfa-snapshot-')); dirs.push(dir); return dir; };
const chartSlug = (tz: string) => `${tz.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'utc'}-${createHash('sha1').update(tz).digest('hex').slice(0, 8)}`;
const chartPath = (dir: string, id: string, tz = 'UTC') => join(dir, `${id}-${chartSlug(tz)}.svg`);
const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/traffic-snapshot.json', import.meta.url), 'utf8')) as TermSnapshot;
const weekFixture = (): TermSnapshot => {
  const snap = fixture();
  snap.id = 'traffic-fixture-7d';
  snap.filter = { ...snap.filter, time: 'now 7-d' };
  snap.anchor.term = 'sudoku';
  snap.interest.points = [
    { time: '2026-10-25T00:00:00.000Z', value: 20 },
    { time: '2026-10-26T00:00:00.000Z', value: 0 },
    { time: '2026-10-27T00:00:00.000Z', value: 40 },
    { time: '2026-10-28T00:00:00.000Z', value: 40 },
    { time: '2026-10-29T00:00:00.000Z', value: 60 },
    { time: '2026-10-30T00:00:00.000Z', value: 80 },
    { time: '2026-10-31T00:00:00.000Z', value: 60 },
  ];
  snap.anchor.points = [
    { time: '2026-10-25T00:00:00.000Z', value: 100 },
    { time: '2026-10-26T00:00:00.000Z', value: 0 },
    { time: '2026-10-27T00:00:00.000Z', value: 100 },
    { time: '2026-10-28T00:00:00.000Z', value: 100 },
    { time: '2026-10-29T00:00:00.000Z', value: 100 },
    { time: '2026-10-30T00:00:00.000Z', value: 100 },
    { time: '2026-10-31T00:00:00.000Z', value: 100 },
  ];
  return snap;
};
const timeline = (points: { time: string; term: number; anchor: number }[]) => ({
  status: 'ok' as const, input: {},
  data: {
    interestOverTime: { timeline: points.map(p => ({ time: p.time, values: [p.term, p.anchor] })) },
    relatedQueriesByQuery: [{ query: 'Astra', top: [{ query: 'astra app', value: 100 }], rising: [] }],
  },
  meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 0, warnings: [] },
});
const timelineFor = (snap: TermSnapshot) => timeline(snap.interest.points.map((p, i) => ({ time: p.time, term: p.value, anchor: snap.anchor?.points[i]?.value ?? 0 })));
const cleanups: (() => Promise<void>)[] = [];
const originalTz = process.env.GTFA_TZ;
beforeEach(() => { delete process.env.GTFA_TZ; });
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalTz === undefined) delete process.env.GTFA_TZ;
  else process.env.GTFA_TZ = originalTz;
});
async function connect(options: { snapshotDir: string; chartDir: string; transport?: Transport; anchor?: string; baselines?: Baselines }) {
  const server = createServer({ transport: options.transport ?? (async () => ({ status: 500, headers: {}, body: '' })), minIntervalMs: 0, snapshotDir: options.snapshotDir, chartDir: options.chartDir, ...(options.anchor ? { anchor: options.anchor } : {}), ...(options.baselines ? { baselines: options.baselines } : {}) });
  const client = new Client({ name: 'snapshot-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  cleanups.push(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

describe('trends_snapshot traffic conversion', () => {
  it('converts shared-scale scores to searches/day with rounded bounds and tables', async () => {
    const chartDir = temp();
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir });
    expect(e).toMatchObject({ ok: true, schemaVersion: SCHEMA_VERSION, status: 'ok', term: 'Astra', filter: { geo: 'US', time: 'now 1-d', category: 0, property: 'web' } });
    expect(e.chart).toEqual({ svg: '', path: chartPath(chartDir, 'traffic-fixture') });
    expect(e.anchor).toEqual({ term: 'sudoku', dailySearches: 93000, tolerance: 0.5, level: 100, ratio: 0.58, source: 'baseline', note: 'Anchor calibration estimate; not measured volume' });
    expect(e.anchor7d).toMatchObject({ term: 'sudoku', dailySearches: 93000, level: null, ratio: null, note: 'No now 7-d snapshot; baseline only' });
    expect(e.traffic).toEqual({ unit: 'searches/day', average: 53940, latest: 74400, settledLatest: 55800, peak: 74400, low: 26970, high: 80910, gapCount: 1 });
    expect(e.series.points[1]).toEqual({ t: '2026-10-31T01:00:00.000Z', score: 0, traffic: 0, gap: true });
    expect(e.series.anchorPoints[1]).toEqual({ t: '2026-10-31T01:00:00.000Z', score: 0 });
    expect(e.tables.popular).toEqual([
      { rank: 1, query: 'astra app', value: 100, formattedValue: '100', estDaily: null },
      { rank: 2, query: 'astra ai', value: 50, formattedValue: '50', estDaily: null },
    ]);
    expect(e.tables.rising).toEqual([
      { rank: 1, query: 'astra ai', value: 250, formattedValue: '+250%', breakout: false, estDaily: null },
      { rank: 2, query: 'astra new', value: 5000, formattedValue: 'Breakout', breakout: true, estDaily: null },
    ]);
    expect(e.verdict).toMatchObject({ label: 'rising', confidence: 'mid', prioritize: true, reasons: ['Breakout related queries'] });
    expect(e.summary).toContain('Astra ≈ 53.9k searches/day (US·24h), 0.58× sudoku; rising');
    expect(e.meta).toMatchObject({ cached: false, snapshotId: 'traffic-fixture', exploreUrl: expect.stringContaining('q=Astra') });
    expect(e.meta.warnings?.[0]).toContain('1 low-sample gap point');
    expect(Object.keys(e).slice(0, 3)).toEqual(['ok', 'schemaVersion', 'status']);
  });

  it('excludes anchor gaps from anchorLevel instead of dividing by the raw zero-inclusive mean', async () => {
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null });
    // Raw mean would be 66.67 and inflate traffic; gap-aware level is exactly 100.
    expect(e.anchor.level).toBe(100);
    expect(e.series.anchorPoints).toHaveLength(6);
    expect(e.traffic.average).toBe(53940);
  });

  it('omits traffic when the anchor is sparse/near-zero and keeps a precise level + warning', async () => {
    const snap = fixture();
    const start = Date.parse('2026-10-31T00:00:00.000Z');
    snap.anchor = { term: 'sudoku', points: Array.from({ length: 180 }, (_, i) => ({ time: new Date(start + i * 60000).toISOString(), value: i < 3 ? 11 : 0 })) };
    const e = await trafficSnapshotEnvelope(snap, { cached: false, ageMin: 0, chartDir: null });
    expect(e.anchor.level).toBe(0.18);
    expect(e.anchor.level).not.toBe(0);
    expect(e.anchor.ratio).toBeNull();
    expect(e.traffic).toEqual({ unit: 'searches/day', average: null, latest: null, settledLatest: null, peak: null, low: null, high: null, gapCount: 1 });
    expect(e.meta.warnings).toContain('anchor too sparse/weak for calibration; traffic omitted');
    expect(e.anchor.note).toContain('anchor too sparse/weak for calibration; traffic omitted');
    expect(e.tables.popular.every(r => r.estDaily === null)).toBe(true);
  });

  it('honors a matching baselines override', async () => {
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null,
      baselines: { version: 2, anchors: [{ term: 'sudoku', dailySearches: 1000, geo: ' us ', tolerance: 0.2 }] } });
    expect(e.anchor).toMatchObject({ dailySearches: 1000, tolerance: 0.2, level: 100, ratio: 0.58 });
    expect(e.traffic).toMatchObject({ average: 580, low: 464, high: 696 });
  });

  it.each([
    { label: 'non-web property', patch: { property: 'youtube' } },
    { label: 'category', patch: { category: 1 } },
  ] as const)('does not apply an unscoped custom baseline to $label', async ({ patch }) => {
    const snap = fixture();
    snap.filter = { ...snap.filter, ...patch };
    const e = await trafficSnapshotEnvelope(snap, {
      cached: false, ageMin: 0, chartDir: null,
      baselines: { version: 2, anchors: [{ term: 'sudoku', geo: 'US', dailySearches: 12000, tolerance: 0.2 }] },
    });
    expect(e.anchor).toMatchObject({ dailySearches: null, tolerance: null, level: 100, ratio: 0.58 });
    expect(e.traffic).toEqual({ unit: 'searches/day', average: null, latest: null, settledLatest: null, peak: null, low: null, high: null, gapCount: 1 });
    expect(e.series.points.every(p => p.traffic === null)).toBe(true);
    expect(e.tables.popular.every(r => r.estDaily === null)).toBe(true);
    expect(e.tables.rising.every(r => r.estDaily === null)).toBe(true);
    expect(e.anchor.note).toContain('Baseline calibration applies only to web/all categories');
    expect(e.anchor.note).not.toContain('No calibration for geo');
    expect(e.meta.warnings).toContainEqual(expect.stringContaining('web/all categories'));
  });

  it('leaves traffic fields null and adds a note without matching non-US calibration', async () => {
    const snap = fixture();
    snap.filter = { ...snap.filter, geo: 'JP' };
    const e = await trafficSnapshotEnvelope(snap, { cached: false, ageMin: 0, chartDir: null });
    expect(e.anchor).toMatchObject({ dailySearches: null, tolerance: null, level: 100, ratio: 0.58, source: 'baseline' });
    expect(e.anchor.note).toContain('No calibration for geo JP');
    expect(e.traffic).toEqual({ unit: 'searches/day', average: null, latest: null, settledLatest: null, peak: null, low: null, high: null, gapCount: 1 });
    expect(e.tables.popular.every(r => r.estDaily === null)).toBe(true);
    expect(e.tables.rising.every(r => r.estDaily === null)).toBe(true);
    expect(e.meta.warnings).toContain('No anchor calibration for geo JP; traffic fields are null');
  });

  it('calibrates explicit Worldwide with its own baseline instead of borrowing US volume', async () => {
    const snap = fixture();
    snap.filter = { ...snap.filter, geo: '' };
    const e = await trafficSnapshotEnvelope(snap, { cached: false, ageMin: 0, chartDir: null });
    expect(e.filter.geo).toBe('');
    expect(e.anchor).toMatchObject({ dailySearches: 520000, tolerance: 0.5, ratio: 0.58, source: 'baseline' });
    expect(e.anchor.note).toContain('not measured volume');
    expect(e.traffic).toMatchObject({ unit: 'searches/day', average: 301600, low: 150800, high: 452400, gapCount: 1 });
    expect(e.meta.warnings).not.toContain('No anchor calibration for geo Worldwide; traffic fields are null');
  });

  it('emits an inline SVG with term/anchor lines and writes the same file', async () => {
    const chartDir = temp();
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, svg: true });
    expect(e.chart.svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[\s\S]*<\/svg>$/);
    expect(e.chart.svg).toContain('class="term-line"');
    expect(e.chart.svg).toContain('class="anchor-line"');
    expect(e.chart.svg).toContain('stroke-dasharray="6 5"');
    expect(e.chart.svg).toContain('(UTC)');
    expect(e.chart.svg).toContain('10/31 00:00');
    expect(e.chart.svg).toContain('>05:00<');
    expect(e.chart.svg).toMatch(/peak 74.4k · 10\/31 05:00/);
    expect(e.chart.svg).toMatch(/latest 74.4k · 10\/31 05:00/);
    expect(e.chart.svg).toContain('anchor (sudoku)');
    expect(e.chart.svg).not.toMatch(/NaN|undefined/);
    expect(e.chart.path).toBe(chartPath(chartDir, 'traffic-fixture'));
    expect(readFileSync(e.chart.path!, 'utf8')).toBe(e.chart.svg);
  });

  it('renders chart labels in an explicitly requested IANA time zone', async () => {
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null, svg: true, timeZone: 'Asia/Shanghai' });
    expect(e.chart.svg).toContain('Astra — searches/day (Asia/Shanghai)');
    expect(e.chart.svg).toContain('<title>Astra searches/day (Asia/Shanghai)</title>');
    expect(e.chart.svg).toContain('10/31 08:00');
    expect(e.chart.svg).toContain('>13:00<');
  });

  it('writes distinct chart files for different time zones of the same snapshot', async () => {
    const chartDir = temp();
    const utc = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: weekFixture() });
    const shanghai = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: weekFixture(), timeZone: 'Asia/Shanghai' });
    expect(utc.chart.path).toBe(chartPath(chartDir, 'traffic-fixture'));
    expect(utc.chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d'));
    expect(shanghai.chart.path).toBe(chartPath(chartDir, 'traffic-fixture', 'Asia/Shanghai'));
    expect(shanghai.chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d', 'Asia/Shanghai'));
    expect(new Set([utc.chart.path, utc.chart7d.path, shanghai.chart.path, shanghai.chart7d.path]).size).toBe(4);
  });

  it('keeps chart paths distinct for zones whose names differ only by sign', async () => {
    const chartDir = temp();
    const plus = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: weekFixture(), timeZone: 'Etc/GMT+1' });
    const minus = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: weekFixture(), timeZone: 'Etc/GMT-1' });
    expect(plus.chart.path).toBe(chartPath(chartDir, 'traffic-fixture', 'Etc/GMT+1'));
    expect(plus.chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d', 'Etc/GMT+1'));
    expect(minus.chart.path).toBe(chartPath(chartDir, 'traffic-fixture', 'Etc/GMT-1'));
    expect(minus.chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d', 'Etc/GMT-1'));
    expect(plus.chart.path).not.toBe(minus.chart.path);
    expect(plus.chart7d.path).not.toBe(minus.chart7d.path);
  });

  it('canonicalizes case-variant zone names for labels and chart paths', async () => {
    const chartDir = temp(), canonical = 'America/Catamarca';
    const base = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: weekFixture(), svg: true, timeZone: 'America/Argentina/ComodRivadavia' });
    expect(base.chart.svg).toContain('Astra — searches/day (America/Catamarca)');
    expect(base.chart.path).toBe(chartPath(chartDir, 'traffic-fixture', canonical));
    for (const variant of ['aMerICA/ARgentInA/CoMODRIvadAViA', 'AmERICA/ArgentinA/COmODRIvadAVIa']) {
      const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: weekFixture(), svg: true, timeZone: variant });
      expect(e.chart.svg).toContain('Astra — searches/day (America/Catamarca)');
      expect(e.chart.svg).toBe(base.chart.svg);
      expect(e.chart.path).toBe(base.chart.path);
      expect(e.chart7d.path).toBe(base.chart7d.path);
    }
  });

  it('honors GTFA_TZ for chart labels when no explicit time zone is given', async () => {
    process.env.GTFA_TZ = 'Asia/Shanghai';
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null, svg: true });
    expect(e.chart.svg).toContain('Astra — searches/day (Asia/Shanghai)');
    expect(e.chart.svg).toContain('10/31 08:00');
  });

  it('adds a calibrated now 7-d chart and traffic block alongside the primary window', async () => {
    const chartDir = temp();
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: weekFixture(), svg: true });
    expect(e.traffic7d).toEqual({ unit: 'searches/day', average: 46500, latest: 55800, settledLatest: 74400, peak: 74400, low: 23250, high: 69750, gapCount: 1 });
    expect(e.chart7d.svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[\s\S]*<\/svg>$/);
    expect(e.chart7d.svg).toContain('class="term-line"');
    expect(e.chart7d.svg).toContain('class="anchor-line"');
    expect(e.chart7d.svg).toContain('(UTC)');
    expect(e.chart7d.svg).not.toBe(e.chart.svg);
    expect(e.chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d'));
    expect(readFileSync(e.chart7d.path!, 'utf8')).toBe(e.chart7d.svg);
    expect(e.chart.path).toBe(chartPath(chartDir, 'traffic-fixture'));
  });

  it('always includes chart7d/traffic7d with a null fallback when the week snapshot is missing', async () => {
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null });
    expect(e.chart7d).toEqual({ svg: '', path: null, reason: '7-day window unavailable: no now 7-d snapshot' });
    expect(e.traffic7d).toEqual({ unit: 'searches/day', average: null, latest: null, settledLatest: null, peak: null, low: null, high: null, gapCount: 0 });
    expect(e.meta.warnings).toContain('7-day window unavailable: no now 7-d snapshot');
    const failed = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null, weekError: 'upstream 503' });
    expect(failed.chart7d).toEqual({ svg: '', path: null, reason: '7-day window unavailable: upstream 503' });
    expect(failed.meta.warnings).toContain('7-day window unavailable: upstream 503');
  });

  it.each([['BLOCKED', undefined], ['RATE_LIMITED', 30]] as const)(
    'surfaces a secondary-window %s as blocking while keeping primary traffic',
    async (code, retryAfterSec) => {
      const week = weekFixture();
      week.status = 'blocked';
      week.error = { code, message: `${code} from the 7-day window`, ...(retryAfterSec === undefined ? {} : { retryAfterSec }) };
      const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null, week });
      expect(e).toMatchObject({
        ok: false,
        status: 'blocked',
        error: { code, message: `${code} from the 7-day window`, ...(retryAfterSec === undefined ? {} : { retryAfterSec }) },
        traffic: { average: 53940 },
      });
      expect(e.summary).toBe('Astra: blocked');
      expect(e.meta.warnings?.join('\n')).toContain('7-day window blocked');
    },
  );

  it('breaks the dashed anchor line across anchor gaps instead of painting zeros', async () => {
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null, svg: true });
    // Anchor gaps at indices 1 and 4 split the dashed line; the only drawable
    // segment is the two non-gap points at indices 2 and 3.
    const anchorLine = e.chart.svg.match(/class="anchor-line" points="([^"]+)"/);
    expect(anchorLine?.[1].trim().split(/\s+/)).toHaveLength(2);
    expect(e.chart.svg).not.toMatch(/NaN|undefined/);
  });

  it('reuses the primary chart when the primary window is already now 7-d', async () => {
    const chartDir = temp();
    const e = await trafficSnapshotEnvelope(weekFixture(), { cached: false, ageMin: 0, chartDir });
    expect(e.chart7d).toEqual(e.chart);
    expect(e.traffic7d).toEqual(e.traffic);
    expect(e.traffic7d).toMatchObject({ average: 46500, settledLatest: 74400, gapCount: 1 });
    expect(e.chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d'));
  });
});

describe('partial snapshots and warnings', () => {
  const partialMeta = { fetchedAt: '2026-10-31T05:00:00.000Z', upstreamRequests: 2, durationMs: 1, warnings: ['related queries unavailable'] };
  it('preserves partial status and warnings in snapshotTerm and trends_ask', async () => {
    const query = vi.fn(async (input: unknown) => ({ status: 'partial' as const, input,
      data: { interestOverTime: { timeline: [{ time: '2026-10-31T00:00:00.000Z', values: [10] }, { time: '2026-10-31T01:00:00.000Z', values: [20] }] }, relatedQueries: { top: [], rising: [] }, interestBySubregion: { rows: [] } },
      meta: partialMeta }));
    const snap = await snapshotTerm('Astra', {}, { query: query as never });
    expect(snap.status).toBe('partial');
    expect(snap.warnings).toEqual(['related queries unavailable']);
    const e = askEnvelope(snap, { cached: false, ageMin: 0, diff: null });
    expect(e).toMatchObject({ ok: true, status: 'partial' });
    expect(e.meta.warnings).toContain('related queries unavailable');
  });

  it('preserves partial status and warnings in snapshotTrafficTerm and trends_snapshot', async () => {
    const query = vi.fn(async (input: unknown) => ({ status: 'partial' as const, input,
      data: { interestOverTime: { timeline: [{ time: '2026-10-31T00:00:00.000Z', values: [40, 100] }, { time: '2026-10-31T01:00:00.000Z', values: [60, 100] }] },
        relatedQueriesByQuery: [{ query: 'Astra', top: [], rising: [] }] },
      meta: partialMeta }));
    const snap = await snapshotTrafficTerm('Astra', { filter: { time: 'now 1-d' }, query: query as never });
    expect(snap.status).toBe('partial');
    expect(snap.warnings).toEqual(['related queries unavailable']);
    const e = await trafficSnapshotEnvelope(snap, { cached: false, ageMin: 0, chartDir: null });
    expect(e).toMatchObject({ ok: true, status: 'partial' });
    expect(e.meta.warnings).toContain('related queries unavailable');
    expect(e.chart7d).toEqual({ svg: '', path: null, reason: '7-day window unavailable: no now 7-d snapshot' });
    expect(e.traffic7d).toMatchObject({ average: null, gapCount: 0 });
  });
});

describe('trends_snapshot 7-day fetch', () => {
  it('loads the primary and now 7-d windows together when primary is 1-d', async () => {
    const chartDir = temp(), store = new SnapshotStore(temp());
    const query = vi.fn(async (input: { timeRange?: string }) => timelineFor(input.timeRange === 'now 7-d' ? weekFixture() : fixture()));
    const r = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store, query: query as never });
    expect(query).toHaveBeenCalledTimes(2);
    const calls = query.mock.calls.map(([input]) => input as { timeRange?: string; queries: string[] });
    expect(calls.map(c => c.timeRange)).toEqual(['now 1-d', 'now 7-d']);
    expect(calls.map(c => c.timeRange).sort()).toEqual(['now 1-d', 'now 7-d']);
    expect(calls.find(c => c.timeRange === 'now 1-d')?.queries).toEqual(['Astra', 'sudoku']);
    expect(calls.find(c => c.timeRange === 'now 7-d')?.queries).toEqual(['Astra', 'sudoku']);
    expect(r.snapshot.filter.time).toBe('now 1-d');
    expect(r.week?.filter.time).toBe('now 7-d');
    expect(r.snapshot.anchor?.term).toBe('sudoku');
    expect(r.week?.anchor?.term).toBe('sudoku');
    const e = await trafficSnapshotEnvelope(r.snapshot, { cached: r.source === 'cache', ageMin: r.ageMin, chartDir, week: r.week, svg: true });
    expect(e.anchor).toMatchObject({ term: 'sudoku', dailySearches: 93000, ratio: 0.58 });
    expect(e.anchor7d).toMatchObject({ term: 'sudoku', dailySearches: 93000, ratio: 0.5 });
    expect(e.traffic.average).not.toBeNull();
    expect(e.chart.svg).not.toBe(e.chart7d?.svg);
    expect(e.chart.svg).toContain('anchor (sudoku)');
    expect(e.chart7d?.svg).toContain('anchor (sudoku)');
    expect(e.traffic7d).toMatchObject({ average: 46500, gapCount: 1 });
    expect(e.chart.path).not.toBe(e.chart7d?.path);
  });

  it.each(['BLOCKED', 'RATE_LIMITED'] as const)('skips the 7-day request when the primary window is %s', async code => {
    const store = new SnapshotStore(temp());
    const query = vi.fn(async (input: { timeRange?: string }) => ({
      status: 'error' as const,
      input,
      error: { code, message: `${code} from primary` },
      meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 0, warnings: [] },
    }));
    const r = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store, query: query as never });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0].timeRange).toBe('now 1-d');
    expect(r.snapshot.status).toBe('blocked');
    expect(r.week).toBeUndefined();
    expect(r.weekError).toBe(`Primary window ${code}; 7-day window skipped`);
  });

  it('keeps the primary snapshot and the non-abort 7-day error snapshot', async () => {
    const store = new SnapshotStore(temp());
    const query = vi.fn(async (input: { timeRange?: string }) => {
      if (input.timeRange === 'now 7-d') throw new Error('week unavailable');
      return timelineFor(fixture());
    });
    const r = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store, query: query as never });
    expect(query).toHaveBeenCalledTimes(2);
    expect(r.snapshot.status).toBe('ok');
    expect(r.week).toMatchObject({ status: 'error', error: { code: 'NETWORK_ERROR', message: expect.stringContaining('week unavailable') } });
    expect(r.weekError).toBeUndefined();
  });

  it('propagates aborts from the 7-day request', async () => {
    const store = new SnapshotStore(temp());
    const abort = new Error('cancelled');
    abort.name = 'AbortError';
    const query = vi.fn(async (input: { timeRange?: string }) => {
      if (input.timeRange === 'now 7-d') throw abort;
      return timelineFor(fixture());
    });
    await expect(fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store, query: query as never }))
      .rejects.toBe(abort);
  });

  it('normalizes geo before snapshot cache lookup and envelope display', async () => {
    const store = new SnapshotStore(temp());
    const query = vi.fn(async (input: { timeRange?: string }) => timelineFor(weekFixture()));
    const first = await fetchTrafficSnapshot('Astra', { filter: { geo: ' us ', time: 'now 7-d' }, store, query: query as never });
    const second = await fetchTrafficSnapshot('Astra', { filter: { geo: 'us', time: 'now 7-d' }, store, query: query as never });
    expect(first.snapshot.filter.geo).toBe('US');
    expect(second.source).toBe('cache');
    expect(query).toHaveBeenCalledTimes(1);
    const e = await trafficSnapshotEnvelope(second.snapshot, { cached: true, ageMin: second.ageMin, chartDir: null });
    expect(e.filter.geo).toBe('US');
  });

  it('uses an explicit anchor for both windows when a baselines override exists', async () => {
    const chartDir = temp(), store = new SnapshotStore(temp());
    const baselines = { version: 2 as const, anchors: [{ term: 'chairs', dailySearches: 143000, geo: 'US', tolerance: 0.5 }] };
    const query = vi.fn(async (input: { timeRange?: string }) => timelineFor(input.timeRange === 'now 7-d' ? weekFixture() : fixture()));
    const r = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store, query: query as never, baselines, anchor: 'chairs' });
    const calls = query.mock.calls.map(([input]) => input as { queries: string[] });
    expect(calls.map(c => c.queries)).toEqual([['Astra', 'chairs'], ['Astra', 'chairs']]);
    const e = await trafficSnapshotEnvelope(r.snapshot, { cached: r.source === 'cache', ageMin: r.ageMin, chartDir, week: r.week, baselines });
    expect(e.anchor).toMatchObject({ term: 'chairs', dailySearches: 143000 });
    expect(e.anchor7d).toMatchObject({ term: 'chairs', dailySearches: 143000 });
    expect(e.traffic.average).not.toBeNull();
    expect(e.traffic7d.average).not.toBeNull();
  });

  it('honors windowAnchors overrides for the short window while keeping MEKA default for 7-d', async () => {
    const chartDir = temp(), store = new SnapshotStore(temp());
    const baselines = { version: 2 as const, anchors: [{ term: 'chairs', dailySearches: 143000, geo: 'US', tolerance: 0.5 }], windowAnchors: { short: 'chairs' } };
    const query = vi.fn(async (input: { timeRange?: string }) => timelineFor(input.timeRange === 'now 7-d' ? weekFixture() : fixture()));
    const r = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store, query: query as never, baselines });
    const calls = query.mock.calls.map(([input]) => input as { timeRange?: string; queries: string[] });
    expect(calls.find(c => c.timeRange === 'now 1-d')?.queries).toEqual(['Astra', 'chairs']);
    expect(calls.find(c => c.timeRange === 'now 7-d')?.queries).toEqual(['Astra', 'sudoku']);
    const e = await trafficSnapshotEnvelope(r.snapshot, { cached: r.source === 'cache', ageMin: r.ageMin, chartDir, week: r.week, baselines });
    expect(e.anchor).toMatchObject({ term: 'chairs', dailySearches: 143000 });
    expect(e.anchor7d).toMatchObject({ term: 'sudoku', dailySearches: 93000 });
  });

  it('honors a long windowAnchors mapping and lets an explicit anchor beat both mappings', async () => {
    const baselines = { version: 2 as const, anchors: [
      { term: 'chairs', dailySearches: 143000, geo: 'US', tolerance: 0.5 },
      { term: 'thesaurus', dailySearches: 25700, geo: 'US', tolerance: 0.5 },
    ], windowAnchors: { short: 'chairs', long: 'thesaurus' } };
    const query = vi.fn(async (input: { timeRange?: string }) => timelineFor(input.timeRange === 'now 7-d' ? weekFixture() : fixture()));
    const auto = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store: new SnapshotStore(temp()), query: query as never, baselines });
    const autoCalls = query.mock.calls.map(([input]) => input as { timeRange?: string; queries: string[] });
    expect(autoCalls.find(c => c.timeRange === 'now 1-d')?.queries).toEqual(['Astra', 'chairs']);
    expect(autoCalls.find(c => c.timeRange === 'now 7-d')?.queries).toEqual(['Astra', 'thesaurus']);
    const autoEnvelope = await trafficSnapshotEnvelope(auto.snapshot, { cached: false, ageMin: 0, chartDir: null, week: auto.week, baselines });
    expect(autoEnvelope.anchor7d).toMatchObject({ term: 'thesaurus', dailySearches: 25700 });
    query.mockClear();
    await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store: new SnapshotStore(temp()), query: query as never, baselines, anchor: 'gpts' });
    expect(query.mock.calls.map(([input]) => (input as { queries: string[] }).queries)).toEqual([['Astra', 'gpts'], ['Astra', 'gpts']]);
  });

  it('keeps an explicit anchor in the baseline-only anchor7d when the week snapshot is missing', async () => {
    const baselines = { version: 2 as const, anchors: [{ term: 'chairs', dailySearches: 143000, geo: 'US', tolerance: 0.5 }] };
    const e = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null, weekError: 'upstream 503', weekAnchor: 'chairs', baselines });
    expect(e.anchor7d).toMatchObject({ term: 'chairs', dailySearches: 143000, level: null, ratio: null });
    const auto = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null, weekError: 'upstream 503' });
    expect(auto.anchor7d).toMatchObject({ term: 'sudoku', dailySearches: 93000, level: null, ratio: null });
  });

  it('rejects an invalid IANA time zone before querying upstream', async () => {
    const store = new SnapshotStore(temp()), query = vi.fn();
    await expect(fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store, query: query as never, timeZone: 'Not/AZone' }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(query).not.toHaveBeenCalled();
  });

  it('makes no duplicate upstream call when primary is already now 7-d', async () => {
    const chartDir = temp(), store = new SnapshotStore(temp());
    const query = vi.fn(async (input: { timeRange?: string }) => timelineFor(input.timeRange === 'now 7-d' ? weekFixture() : fixture()));
    const r = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 7-d' }, store, query: query as never });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatchObject({ timeRange: 'now 7-d', queries: ['Astra', 'sudoku'] });
    expect(r.snapshot.anchor?.term).toBe('sudoku');
    expect(r.week).toBe(r.snapshot);
    const e = await trafficSnapshotEnvelope(r.snapshot, { cached: r.source === 'cache', ageMin: r.ageMin, chartDir, week: r.week });
    expect(e.anchor).toMatchObject({ term: 'sudoku', dailySearches: 93000 });
    expect(e.anchor7d).toEqual(e.anchor);
    expect(e.chart7d).toEqual(e.chart);
    expect(e.traffic7d).toEqual(e.traffic);
  });
});

describe('trends_snapshot schema and CLI', () => {
  it('rejects missing/invalid input with the shared envelope and no network', async () => {
    const transport = vi.fn<Transport>();
    const client = await connect({ snapshotDir: temp(), chartDir: temp(), transport });
    for (const args of [{}, { term: '' }, { term: 'Astra', time: 'now 2-H' }, { term: 'Astra', tz: 'Not/AZone' }]) {
      const r = await client.callTool({ name: 'trends_snapshot', arguments: args });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ ok: false, schemaVersion: SCHEMA_VERSION, status: 'error', error: { code: 'INVALID_INPUT' }, meta: { upstreamRequests: 0 } });
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('serves a saved snapshot through the MCP tool and writes the chart', async () => {
    const storeDir = temp(), chartDir = temp();
    const snap = fixture(), week = weekFixture(), now = new Date().toISOString();
    snap.fetchedAt = now; week.fetchedAt = now;
    await new SnapshotStore(storeDir).save(snap);
    await new SnapshotStore(storeDir).save(week);
    const client = await connect({ snapshotDir: storeDir, chartDir });
    const r = await client.callTool({ name: 'trends_snapshot', arguments: { term: 'Astra', time: 'now 1-d' } });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toMatchObject({ ok: true, schemaVersion: SCHEMA_VERSION, status: 'ok', term: 'Astra', traffic: { average: 53940 }, traffic7d: { average: 46500 }, anchor: { term: 'sudoku', dailySearches: 93000 }, anchor7d: { term: 'sudoku', dailySearches: 93000 }, meta: { cached: true } });
    const { tools } = await client.listTools();
    expect((tools.find(t => t.name === 'trends_snapshot')!.inputSchema as { required?: string[] }).required).not.toContain('anchor');
    expect((r.structuredContent as { chart: { path: string } }).chart.path).toBe(chartPath(chartDir, 'traffic-fixture'));
    expect((r.structuredContent as { chart7d: { path: string } }).chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d'));
    expect((r.structuredContent as { chart: { svg: string } }).chart.svg).toBe('');
    expect((r.structuredContent as { chart7d: { svg: string } }).chart7d.svg).toBe('');
    expect(JSON.parse((r.content as { text: string }[])[0].text)).toEqual(r.structuredContent);
    const withSvg = await client.callTool({ name: 'trends_snapshot', arguments: { term: 'Astra', time: 'now 1-d', svg: true } });
    expect((withSvg.structuredContent as { chart: { svg: string } }).chart.svg).toContain('<svg');
    expect((withSvg.structuredContent as { chart7d: { svg: string } }).chart7d.svg).toContain('<svg');
  });

  it('uses the server-wide anchor for both windows when the call omits anchor', async () => {
    const storeDir = temp(), chartDir = temp();
    const day = fixture(), week = weekFixture(), now = new Date().toISOString();
    day.fetchedAt = now; week.fetchedAt = now;
    day.anchor.term = 'chairs'; week.anchor.term = 'chairs';
    await new SnapshotStore(storeDir).save(day);
    await new SnapshotStore(storeDir).save(week);
    const baselines: Baselines = { version: 2, anchors: [{ term: 'chairs', geo: 'US', dailySearches: 143000, tolerance: 0.5 }] };
    const client = await connect({ snapshotDir: storeDir, chartDir, anchor: 'chairs', baselines });
    const r = await client.callTool({ name: 'trends_snapshot', arguments: { term: 'Astra', time: 'now 1-d' } });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toMatchObject({ anchor: { term: 'chairs', dailySearches: 143000 }, anchor7d: { term: 'chairs', dailySearches: 143000 }, traffic: { average: 82940 }, meta: { cached: true } });
  });

  it('lets a per-call anchor win over the server-wide anchor', async () => {
    const storeDir = temp(), chartDir = temp();
    const day = fixture(), week = weekFixture(), now = new Date().toISOString();
    day.fetchedAt = now; week.fetchedAt = now;
    day.anchor.term = 'word search'; week.anchor.term = 'word search';
    await new SnapshotStore(storeDir).save(day);
    await new SnapshotStore(storeDir).save(week);
    const client = await connect({ snapshotDir: storeDir, chartDir, anchor: 'chairs' });
    const r = await client.callTool({ name: 'trends_snapshot', arguments: { term: 'Astra', time: 'now 1-d', anchor: 'word search' } });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toMatchObject({ anchor: { term: 'word search', dailySearches: 40000 }, anchor7d: { term: 'word search', dailySearches: 40000 }, meta: { cached: true } });
  });

  it('CLI snapshot --json emits the same envelope shape as MCP', async () => {
    const storeDir = temp(), chartDir = temp();
    const snap = fixture(), week = weekFixture(), now = new Date().toISOString();
    snap.fetchedAt = now; week.fetchedAt = now;
    await new SnapshotStore(storeDir).save(snap);
    await new SnapshotStore(storeDir).save(week);
    const query = vi.fn();
    const r = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json', '--store', storeDir, '--chart-dir', chartDir], { query: query as never });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ ok: true, schemaVersion: 1, status: 'ok', term: 'Astra', traffic: { average: 53940, settledLatest: 55800 }, traffic7d: { average: 46500, settledLatest: 74400 }, anchor: { term: 'sudoku', dailySearches: 93000 }, anchor7d: { term: 'sudoku', dailySearches: 93000 }, meta: { cached: true } });
    expect(Object.keys(out).slice(0, 3)).toEqual(['ok', 'schemaVersion', 'status']);
    expect(out.chart.path).toBe(chartPath(chartDir, 'traffic-fixture'));
    expect(out.chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d'));
    expect(out.chart.svg).toBe('');
    expect(out.chart7d.svg).toBe('');
    expect(query).not.toHaveBeenCalled();
    const withSvg = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json', '--svg', '--store', storeDir, '--chart-dir', chartDir], { query: query as never });
    expect(JSON.parse(withSvg.stdout).chart.svg).toContain('<svg');
    expect(JSON.parse(withSvg.stdout).chart7d.svg).toContain('<svg');
  });

  it('CLI snapshot --tz renders the requested zone and uses GTFA_TZ when --tz is absent', async () => {
    const storeDir = temp(), chartDir = temp();
    const snap = fixture(), week = weekFixture(), now = new Date().toISOString();
    snap.fetchedAt = now; week.fetchedAt = now;
    await new SnapshotStore(storeDir).save(snap);
    await new SnapshotStore(storeDir).save(week);
    const query = vi.fn();
    const shanghai = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json', '--svg', '--tz', 'Asia/Shanghai', '--store', storeDir, '--chart-dir', chartDir], { query: query as never });
    expect(shanghai.code).toBe(0);
    expect(JSON.parse(shanghai.stdout).chart.svg).toContain('Astra — searches/day (Asia/Shanghai)');
    expect(JSON.parse(shanghai.stdout).chart.svg).toContain('10/31 08:00');
    expect(JSON.parse(shanghai.stdout).chart.path).toBe(chartPath(chartDir, 'traffic-fixture', 'Asia/Shanghai'));
    expect(JSON.parse(shanghai.stdout).chart7d.path).toBe(chartPath(chartDir, 'traffic-fixture-7d', 'Asia/Shanghai'));
    process.env.GTFA_TZ = 'Asia/Shanghai';
    const fromEnv = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json', '--svg', '--store', storeDir, '--chart-dir', chartDir], { query: query as never });
    expect(fromEnv.code).toBe(0);
    expect(JSON.parse(fromEnv.stdout).chart.svg).toContain('Astra — searches/day (Asia/Shanghai)');
    expect(query).not.toHaveBeenCalled();
  });

  it('CLI snapshot loads GTFA_BASELINES and fails clearly on an invalid file', async () => {
    const storeDir = temp(), chartDir = temp(), dir = temp();
    const snap = fixture(), week = weekFixture(), now = new Date().toISOString();
    snap.fetchedAt = now; week.fetchedAt = now;
    await new SnapshotStore(storeDir).save(snap);
    await new SnapshotStore(storeDir).save(week);
    const good = join(dir, 'baselines.json'), bad = join(dir, 'v1.json');
    writeFileSync(good, JSON.stringify({ version: 2, anchors: [{ term: 'sudoku', geo: 'US', dailySearches: 19800, tolerance: 0.5 }] }));
    writeFileSync(bad, JSON.stringify({ version: 1, anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500 }] }));
    const previous = process.env.GTFA_BASELINES;
    try {
      process.env.GTFA_BASELINES = good;
      const r = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json', '--store', storeDir, '--chart-dir', chartDir], { query: vi.fn() as never });
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.anchor).toMatchObject({ term: 'sudoku', dailySearches: 19800 });
      expect(out.traffic.average).toBeGreaterThan(11000);
      expect(out.anchor7d).toMatchObject({ term: 'sudoku', dailySearches: 19800 });
      process.env.GTFA_BASELINES = bad;
      const failed = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json', '--store', storeDir, '--chart-dir', chartDir], { query: vi.fn() as never });
      expect(failed.code).not.toBe(0);
      expect(failed.stdout + failed.stderr).toMatch(/GTFA_BASELINES: Invalid baselines:.*version 1/);
    } finally {
      if (previous === undefined) delete process.env.GTFA_BASELINES; else process.env.GTFA_BASELINES = previous;
    }
  });

  it('CLI snapshot --tz rejects an invalid IANA zone with INVALID_INPUT', async () => {
    const r = await runSnapshotCli(['Astra', '--json', '--tz', 'Not/AZone']);
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, schemaVersion: 1, status: 'error', error: { code: 'INVALID_INPUT' } });
  });

  it('CLI snapshot --json returns INVALID_INPUT for bad flags', async () => {
    const r = await runSnapshotCli(['Astra', '--json', '--bogus']);
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, schemaVersion: 1, status: 'error', error: { code: 'INVALID_INPUT' } });
  });

  it('CLI snapshot rescues zero-vs-sudoku terms via round-2 lower-tier anchor and upgrades verdict, series, and summary', async () => {
    const storeDir = temp(), chartDir = temp();
    const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 9, 1 + i)).toISOString());
    const weekDays = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 9, 24, i)).toISOString());
    const query = vi.fn(async (input: { queries: string[]; timeRange?: string }) => {
      const hasPsi = input.queries.some(q => q.toLowerCase() === 'psi to bar');
      if (hasPsi) {
        return {
          status: 'ok' as const,
          input,
          data: {
            interestOverTime: {
              timeline: days.map((time, idx) => ({
                time,
                values: input.queries.map((q, slot) => {
                  if (slot === 0) return idx < 15 ? 15 : 45;
                  if (q.toLowerCase() === 'psi to bar') return 38;
                  if (q.toLowerCase() === 'kph to mph') return 51;
                  return 0;
                }),
              })),
            },
          },
          meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 0, warnings: [] },
        };
      }
      const pts = input.timeRange === 'now 7-d' ? weekDays : days;
      return timeline(pts.map(time => ({ time, term: 0, anchor: 100 })));
    });

    const compactStoreDir = temp(), compactChartDir = temp();
    const compactCli = await runSnapshotCli(['niche-term', '--time', 'today 1-m', '--json', '--store', compactStoreDir, '--chart-dir', compactChartDir], { query: query as never });
    expect(compactCli.code).toBe(0);
    const compactOut = JSON.parse(compactCli.stdout);
    expect(compactOut.status).toBe('ok');
    expect(compactOut.series).toEqual({ pointCount: days.length, anchorPointCount: days.length });
    expect(compactOut.calibration.series[0]).not.toHaveProperty('points');
    expect(compactOut.calibration.series[0]).toMatchObject({ keyword: 'niche-term', anchor: { term: 'psi to bar' }, traffic: { average: 2893 } });

    const r = await runSnapshotCli(['niche-term', '--time', 'today 1-m', '--points', '--json', '--store', storeDir, '--chart-dir', chartDir], { query: query as never });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.status).toBe('ok');
    expect(out.calibration.rounds).toHaveLength(2);
    expect(out.calibration.rounds[0]).toEqual(['sudoku']);
    expect(out.calibration.rounds[1]).toContain('psi to bar');
    expect(out.anchor).toMatchObject({ term: 'psi to bar', dailySearches: 3800, level: 38, ratio: 0.76 });
    expect(out.traffic.average).toBe(2893);
    expect(out.verdict.label).toBe('rising');
    expect(out.summary).toContain('niche-term ≈ 2.9k searches/day (US·1m), 0.76× psi to bar; rising');
    expect(out.series.points[0]).toMatchObject({ score: 15 });
    expect(out.series.points.at(-1)).toMatchObject({ score: 45 });
    expect(out.series.anchorPoints[0]).toMatchObject({ score: 38 });
    expect(JSON.stringify(compactOut).length).toBeLessThan(JSON.stringify(out).length);
  });

  it('CLI snapshot honors GTFA_SNAPSHOT_DIR and GTFA_CHART_DIR with explicit flags taking precedence', async () => {
    const envStoreDir = temp(), envChartDir = temp(), flagStoreDir = temp(), flagChartDir = temp();
    const now = new Date().toISOString();
    const snap = fixture(), week = weekFixture();
    snap.fetchedAt = now; week.fetchedAt = now;
    await new SnapshotStore(envStoreDir).save(snap);
    await new SnapshotStore(envStoreDir).save(week);

    const flagSnap = fixture(), flagWeek = weekFixture();
    flagSnap.id = 'flag-fixture'; flagWeek.id = 'flag-fixture-7d';
    flagSnap.fetchedAt = now; flagWeek.fetchedAt = now;
    await new SnapshotStore(flagStoreDir).save(flagSnap);
    await new SnapshotStore(flagStoreDir).save(flagWeek);

    const prevStore = process.env.GTFA_SNAPSHOT_DIR;
    const prevChart = process.env.GTFA_CHART_DIR;
    try {
      process.env.GTFA_SNAPSHOT_DIR = envStoreDir;
      process.env.GTFA_CHART_DIR = envChartDir;
      const query = vi.fn();
      const fromEnv = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json'], { query: query as never });
      expect(fromEnv.code).toBe(0);
      const envOut = JSON.parse(fromEnv.stdout);
      expect(envOut.meta).toMatchObject({ cached: true, snapshotId: 'traffic-fixture' });
      expect(envOut.chart.path).toBe(chartPath(envChartDir, 'traffic-fixture'));
      expect(readFileSync(envOut.chart.path, 'utf8')).toContain('<svg');

      const fromFlags = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--json', '--store', flagStoreDir, '--chart-dir', flagChartDir], { query: query as never });
      expect(fromFlags.code).toBe(0);
      const flagOut = JSON.parse(fromFlags.stdout);
      expect(flagOut.meta).toMatchObject({ cached: true, snapshotId: 'flag-fixture' });
      expect(flagOut.chart.path).toBe(chartPath(flagChartDir, 'flag-fixture'));
      expect(readFileSync(flagOut.chart.path, 'utf8')).toContain('<svg');
      expect(query).not.toHaveBeenCalled();
    } finally {
      if (prevStore === undefined) delete process.env.GTFA_SNAPSHOT_DIR; else process.env.GTFA_SNAPSHOT_DIR = prevStore;
      if (prevChart === undefined) delete process.env.GTFA_CHART_DIR; else process.env.GTFA_CHART_DIR = prevChart;
    }
  });

  it('round-2 rescue strips stale low-sample/weak-anchor warnings, preserves unrelated warnings, and re-renders saved SVGs', async () => {
    const storeDir = temp(), chartDir = temp();
    const hours = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 9, 24, i)).toISOString());
    const transport: Transport = async req => {
      if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=x; Path=/' }, body: '' };
      const url = new URL(req.url);
      if (url.pathname.endsWith('/explore')) {
        const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as { comparisonItem?: Array<{ keyword: string }> };
        const items = parsed.comparisonItem ?? [];
        const isR2 = items.some(item => item.keyword.toLowerCase() === 'kph to mph');
        return {
          status: 200,
          headers: {},
          body: `)]}'\n${JSON.stringify({
            widgets: [
              {
                id: 'TIMESERIES',
                token: isR2 ? 'tok-r2' : 'tok-r1',
                request: {
                  time: '2026-10-24 2026-10-31',
                  resolution: 'HOUR',
                  locale: 'en-US',
                  requestOptions: { property: '', backend: 'IZG', category: 0 },
                  comparisonItem: items.map(item => ({ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })),
                },
              },
              ...items.map((item, index) => ({
                id: items.length === 1 ? 'RELATED_QUERIES' : `RELATED_QUERIES_${index}`,
                token: `tok-rq-${index}`,
                request: {
                  restriction: {
                    geo: { country: 'US' },
                    time: '2026-10-24 2026-10-31',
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
        const isR2 = url.searchParams.get('req')?.includes('kph to mph');
        const points = hours.map((iso, index) => {
          const values = isR2
            ? [index < 6 ? 15 : 45, 24, 80]
            : [0, 100];
          return {
            time: String(Math.floor(Date.parse(iso) / 1000)),
            formattedTime: iso.slice(0, 16),
            formattedAxisTime: iso.slice(11, 16),
            value: values,
            hasData: values.map(() => true),
            formattedValue: values.map(String),
            isPartial: index === hours.length - 1,
          };
        });
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { timelineData: points } })}` };
      }
      if (url.pathname.endsWith('/relatedsearches')) {
        // Related queries answer OK (empty): a 429 here is a stopError and must NOT trigger round 2.
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { rankedList: [{ rankedKeyword: [] }, { rankedKeyword: [] }] } })}` };
      }
      throw new Error(`Unexpected request: ${req.url}`);
    };

    const snapshotTool = createTools({ transport, minIntervalMs: 0, snapshotDir: storeDir, chartDir, defaultMaxRetries: 0 })
      .find(t => t.name === 'trends_snapshot')!;
    const out = await snapshotTool.execute({ term: 'niche-term', geo: 'US', time: 'now 7-d', svg: true, tz: 'Asia/Shanghai' }) as {
      ok: boolean;
      status: string;
      chart: { svg: string; path: string | null };
      chart7d: { svg: string; path: string | null };
      meta: { warnings?: string[] };
    };
    expect(out.ok).toBe(true);
    expect(out.status).toBe('ok');
    expect(out.meta.warnings ?? []).not.toContain(LOW_SAMPLE_WARNING);
    expect(out.meta.warnings ?? []).not.toContain('anchor too sparse/weak for calibration; traffic omitted');
    expect(out.chart.svg).toContain('anchor (kph to mph)');
    expect(out.chart.svg).toContain('Asia/Shanghai');
    expect(out.chart.svg).not.toContain('No calibrated traffic');
    expect(out.chart7d.svg).toBe(out.chart.svg);
    expect(out.chart.path).toBeTruthy();
    const diskSvg = readFileSync(out.chart.path!, 'utf8');
    expect(diskSvg).toBe(out.chart.svg);
    expect(diskSvg).not.toContain('No calibrated traffic');

    // Also verify CLI snapshot with svg: false overwrites the chart file on disk and preserves --tz.
    const cliStoreDir = temp(), cliChartDir = temp();
    const cli = await runSnapshotCli(['niche-term', '--time', 'now 7-d', '--json', '--tz', 'Asia/Shanghai', '--store', cliStoreDir, '--chart-dir', cliChartDir], {
      query: (async (input: { queries: string[] }) => {
        const isR2 = input.queries.some(q => q.toLowerCase() === 'kph to mph');
        return {
          status: 'ok' as const,
          input,
          data: {
            interestOverTime: {
              timeline: hours.map((time, idx) => ({
                time,
                values: isR2 ? [idx < 6 ? 15 : 45, 24, 80] : [0, 100],
              })),
            },
            relatedQueriesByQuery: [{ query: 'niche-term', top: [], rising: [] }],
          },
          meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 0, warnings: ['upstream note'] },
        };
      }) as never,
    });
    expect(cli.code).toBe(0);
    const cliOut = JSON.parse(cli.stdout) as {
      chart: { svg: string; path: string | null };
      chart7d: { svg: string; path: string | null };
      meta: { warnings?: string[] };
    };
    expect(cliOut.chart.svg).toBe('');
    expect(cliOut.chart7d.svg).toBe('');
    expect(cliOut.meta.warnings).toEqual(['upstream note']);
    const cliDiskSvg = readFileSync(cliOut.chart.path!, 'utf8');
    expect(cliDiskSvg).toContain('anchor (kph to mph)');
    expect(cliDiskSvg).toContain('Asia/Shanghai');
    expect(cliDiskSvg).not.toContain('No calibrated traffic');
  });

  it('round-2 keeps anchor level, ratio, and series.points[i].traffic on the same settled-only scale when trailing anchor points spike', async () => {
    const storeDir = temp();
    const days = Array.from({ length: 31 }, (_, i) => new Date(Date.UTC(2026, 10, 1 + i)).toISOString());
    const weekDays = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 10, 24, i)).toISOString());
    const query = vi.fn(async (input: { queries: string[]; timeRange?: string }) => {
      const hasKph = input.queries.some(q => q.toLowerCase() === 'kph to mph');
      if (hasKph) {
        return {
          status: 'ok' as const,
          input,
          data: {
            interestOverTime: {
              timeline: days.map((time, idx) => ({
                time,
                values: input.queries.map((q, slot) => {
                  if (slot === 0) return idx >= 29 ? 100 : 12;
                  if (q.toLowerCase() === 'kph to mph') return idx >= 29 ? 100 : 40;
                  if (q.toLowerCase() === 'psi to bar') return 0;
                  return 0;
                }),
              })),
            },
          },
          meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 0, warnings: [] },
        };
      }
      const pts = input.timeRange === 'now 7-d' ? weekDays : days;
      return timeline(pts.map(time => ({ time, term: 0, anchor: 100 })));
    });

    const r = await runSnapshotCli(['spike-term', '--time', 'today 1-m', '--points', '--json', '--store', storeDir], { query: query as never, chartDir: null });
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    // Settled anchor mean is 40 (ignoring trailing unsettled 100s), settled factor = 5100 / 40 = 127.5.
    expect(out.anchor).toMatchObject({ term: 'kph to mph', dailySearches: 5100, level: 40, ratio: 0.3 });
    expect(out.traffic).toMatchObject({ average: 1530, settledLatest: 1530, latest: 12750, peak: 12750 });
    expect(out.series.points[0].traffic).toBe(1530);
    expect(out.series.points.at(-1).traffic).toBe(12750);
    expect(out.calibration.series[0].points.at(-1).value).toBe(12750);
  });

  it('trafficSnapshotError and CLI snapshot return a clean INVALID_INPUT envelope instead of crashing when gtfa.config.json is malformed', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'gtfa.config.json'), '{not-valid-json');
    const prevCwd = process.cwd();
    try {
      process.chdir(dir);
      const env = trafficSnapshotError('Astra', 'bad config');
      expect(env).toMatchObject({
        ok: false,
        schemaVersion: 1,
        status: 'error',
        error: { code: 'INVALID_INPUT', message: 'bad config' },
        meta: { term: 'Astra', filter: { geo: 'US', time: 'now 7-d' } },
      });

      const cli = await runSnapshotCli(['Astra', '--json']);
      expect(cli.code).toBe(4);
      expect(JSON.parse(cli.stdout)).toMatchObject({
        ok: false,
        schemaVersion: 1,
        status: 'error',
        error: { code: 'INVALID_INPUT' },
        meta: { filter: { geo: 'US', time: 'now 7-d' } },
      });
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('CLI snapshot validates egress, empty flags, and Actor-egress constraints before fetching, and formats text when --json is omitted', async () => {
    const storeDir = temp(), chartDir = temp();
    const origFetch = globalThis.fetch;
    const prevToken = process.env.APIFY_TOKEN;
    const prevEgress = process.env.GTFA_EGRESS;
    const fetchSpy = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/runs?')) return Response.json({ data: { id: 'snap-run-1', status: 'SUCCEEDED', defaultKeyValueStoreId: 'snap-store-1' } });
      if (u.includes('/records/TOOL_RESPONSE')) {
        const env = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir: null });
        return Response.json({ protocol: 1, snapshots: [], result: env });
      }
      throw new Error(`unexpected ${u}`);
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      process.env.APIFY_TOKEN = 'apify_api_test';
      delete process.env.GTFA_EGRESS;

      for (const badArgs of [
        ['Astra', '--egress', 'bogus'],
        ['Astra', '--egress', ''],
        ['Astra', '--actor', ''],
        ['Astra', '--max-age', ''],
        ['Astra', '--max-age', 'bogus'],
        ['Astra', '--time', ''],
        ['Astra', '--chart-dir', ''],
        ['Astra', '--store', ''],
        ['Astra', '--anchor', ''],
        ['Astra', '--egress', 'actor-public', '--max-age', 'bogus'],
        ['Astra', '--egress', 'actor-public', '--max-age', '10'],
      ]) {
        const r = await runSnapshotCli([...badArgs, ...(badArgs.includes('--store') ? [] : ['--store', storeDir]), ...(badArgs.includes('--chart-dir') ? [] : ['--chart-dir', chartDir])]);
        expect(r.code).toBe(4);
        expect(JSON.parse(r.stdout).error.code).toBe('INVALID_INPUT');
      }
      process.env.GTFA_EGRESS = 'bogus';
      expect((await runSnapshotCli(['Astra', '--store', storeDir, '--chart-dir', chartDir])).code).toBe(4);
      expect(fetchSpy).not.toHaveBeenCalled();

      delete process.env.GTFA_EGRESS;
      const textOut = await runSnapshotCli(['Astra', '--time', 'now 1-d', '--fresh', '--egress', 'actor-public', '--store', storeDir, '--chart-dir', chartDir]);
      expect(textOut.code).toBe(0);
      expect(textOut.stdout).toContain('Astra ≈');
      expect(textOut.stdout).toContain('filter: US · now 1-d');
      expect(() => JSON.parse(textOut.stdout)).toThrow();
    } finally {
      globalThis.fetch = origFetch;
      if (prevToken === undefined) delete process.env.APIFY_TOKEN; else process.env.APIFY_TOKEN = prevToken;
      if (prevEgress === undefined) delete process.env.GTFA_EGRESS; else process.env.GTFA_EGRESS = prevEgress;
    }
  });

  it('skips the extra 7-day fetch on partial primary stopError and avoids writing empty chart7d SVG on week error', async () => {
    const storeDir = temp(), chartDir = temp();
    const partialQuery = vi.fn(async (input: { timeRange?: string }) => ({
      status: 'partial' as const,
      input,
      data: {
        interestOverTime: {
          timeline: [10, 20, 30, 40, 50].map((v, i) => ({ time: new Date(Date.UTC(2026, 9, 25 + i)).toISOString(), values: [v, 80] })),
        },
        relatedQueriesByQuery: [{ query: 'Astra', top: null, rising: null }],
      },
      meta: {
        fetchedAt: new Date().toISOString(),
        upstreamRequests: 3,
        durationMs: 1,
        warnings: ['relatedQueries: RATE_LIMITED'],
        stopError: { code: 'RATE_LIMITED' as const, message: 'limited', retryAfterSec: 90 },
      },
    }));
    const skipped = await fetchTrafficSnapshot('Astra', { filter: { time: 'now 1-d' }, store: new SnapshotStore(storeDir), query: partialQuery as never });
    expect(partialQuery).toHaveBeenCalledTimes(1);
    expect(skipped.week).toBeUndefined();
    expect(skipped.weekError).toContain('RATE_LIMITED');

    const failedWeek = weekFixture();
    failedWeek.status = 'error';
    failedWeek.error = { code: 'NETWORK_ERROR', message: 'week offline' };
    failedWeek.interest.points = [];
    failedWeek.anchor.points = [];
    const env = await trafficSnapshotEnvelope(fixture(), { cached: false, ageMin: 0, chartDir, week: failedWeek, svg: true });
    expect(env.ok).toBe(true);
    expect(env.chart7d).toEqual({ svg: '', path: null, reason: '7-day window failed: week offline' });
    expect(env.traffic7d.average).toBeNull();
    expect(env.meta.warnings?.some(w => w.includes('7-day window failed: week offline'))).toBe(true);
    expect(() => readFileSync(chartPath(chartDir, failedWeek.id), 'utf8')).toThrow();
  });

  it('elevates round-2 calibration RATE_LIMITED to top-level envelope error while keeping primary series', async () => {
    const storeDir = temp(), chartDir = temp();
    const primarySnap = fixture();
    primarySnap.filter = { ...primarySnap.filter, time: 'now 7-d' };
    primarySnap.interest.points = primarySnap.interest.points.map(p => ({ ...p, value: 0 }));
    const baseEnv = await trafficSnapshotEnvelope(primarySnap, { cached: false, ageMin: 0, chartDir });
    const { applySnapshotMultiTierCalibration } = await import('../src/snapshot-calibration.js');
    const elevatedCompact = await applySnapshotMultiTierCalibration(primarySnap, baseEnv, {
      runCompare: async () => ({
        status: 'error',
        input: {},
        error: { code: 'RATE_LIMITED', message: 'round 2 limited', retryAfterSec: 120 },
        meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 1, warnings: [] },
      }),
    });
    expect(elevatedCompact.series).toEqual({ pointCount: primarySnap.interest.points.length, anchorPointCount: primarySnap.anchor!.points.length });
    const elevated = await applySnapshotMultiTierCalibration(primarySnap, baseEnv, {
      points: true,
      runCompare: async () => ({
        status: 'error',
        input: {},
        error: { code: 'RATE_LIMITED', message: 'round 2 limited', retryAfterSec: 120 },
        meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 1, warnings: [] },
      }),
    });
    expect(elevated.ok).toBe(false);
    expect(elevated.status).toBe('blocked');
    expect(elevated.error).toMatchObject({ code: 'RATE_LIMITED', retryAfterSec: 120 });
    expect(elevated.calibration).toMatchObject({ retryError: 'RATE_LIMITED', retryAfterSec: 120 });
    expect(elevated.series.points.length).toBe(primarySnap.interest.points.length);
  });

  it('honors a partial primary snapshot stopError in the envelope and skips round-2 calibration compare', async () => {
    const chartDir = temp();
    const stopError = { code: 'RATE_LIMITED' as const, message: 'relatedQueries limited', retryAfterSec: 90 };
    const partial = fixture();
    partial.filter = { ...partial.filter, time: 'now 7-d' };
    partial.interest.points = partial.interest.points.map(p => ({ ...p, value: 0 }));
    const { applySnapshotMultiTierCalibration } = await import('../src/snapshot-calibration.js');
    const runCompare = vi.fn(async () => undefined);

    // Control: the same snapshot without stopError still runs the round-2 retry.
    const controlEnv = await trafficSnapshotEnvelope(partial, { cached: false, ageMin: 0, chartDir });
    await applySnapshotMultiTierCalibration(partial, controlEnv, { runCompare });
    expect(runCompare).toHaveBeenCalledTimes(1);
    runCompare.mockClear();

    const stopped = { ...partial, id: 'partial-stop', status: 'partial' as const, warnings: ['relatedQueries: RATE_LIMITED'], stopError };
    const env = await trafficSnapshotEnvelope(stopped, { cached: false, ageMin: 0, chartDir });
    expect(env.ok).toBe(false);
    expect(env.status).toBe('blocked');
    expect(env.error).toEqual({ code: 'RATE_LIMITED', message: 'relatedQueries limited', retryAfterSec: 90 });
    expect(env.series.points.length).toBe(partial.interest.points.length);
    const result = await applySnapshotMultiTierCalibration(stopped, env, { points: true, runCompare });
    expect(runCompare).not.toHaveBeenCalled();
    expect(result.status).toBe('blocked');
    expect(result.error).toMatchObject({ code: 'RATE_LIMITED', retryAfterSec: 90 });

    // Defense in depth: even if a caller hands over a non-blocked envelope, a stopError skips round 2.
    await applySnapshotMultiTierCalibration(stopped, controlEnv, { runCompare });
    expect(runCompare).not.toHaveBeenCalled();
  });

  it('defaults trends_snapshot to compact series & calibration (omitting 3x points) while preserving math, charts, and range metadata', async () => {
    const storeDir = temp(), chartDir = temp();
    const hours = Array.from({ length: 168 }, (_, i) => new Date(Date.UTC(2026, 10, 1, i)).toISOString());
    const transport: Transport = async req => {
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
                  time: '2026-11-01 2026-11-08',
                  resolution: 'HOUR',
                  locale: 'en-US',
                  requestOptions: { property: '', backend: 'IZG', category: 0 },
                  comparisonItem: items.map(item => ({ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })),
                },
              },
              ...items.map((item, index) => ({
                id: items.length === 1 ? 'RELATED_QUERIES' : `RELATED_QUERIES_${index}`,
                token: `tok-rq-${index}`,
                request: {
                  restriction: {
                    geo: { country: 'US' },
                    time: '2026-11-01 2026-11-08',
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
        const points = hours.map((iso, index) => ({
          time: String(Math.floor(Date.parse(iso) / 1000)),
          formattedTime: iso.slice(0, 16),
          formattedAxisTime: iso.slice(11, 16),
          value: [40, 80],
          hasData: [true, true],
          formattedValue: ['40', '80'],
          isPartial: index === hours.length - 1,
        }));
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { timelineData: points } })}` };
      }
      if (url.pathname.endsWith('/relatedsearches')) {
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { rankedList: [{ rankedKeyword: [] }, { rankedKeyword: [] }] } })}` };
      }
      throw new Error(`Unexpected request: ${req.url}`);
    };

    const snapshotTool = createTools({ transport, minIntervalMs: 0, snapshotDir: storeDir, chartDir }).find(t => t.name === 'trends_snapshot')!;
    const compact = await snapshotTool.execute({ term: 'compact-test', geo: 'US', time: 'now 7-d' }) as Record<string, any>;
    const full = await snapshotTool.execute({ term: 'compact-test', geo: 'US', time: 'now 7-d', points: true }) as Record<string, any>;

    expect(compact.traffic).toEqual(full.traffic);
    expect(compact.anchor).toEqual(full.anchor);
    expect(compact.verdict).toEqual(full.verdict);
    expect(compact.chart.path).toBeTruthy();
    expect(readFileSync(compact.chart.path, 'utf8')).toBe(readFileSync(full.chart.path, 'utf8'));
    expect(compact.series).toEqual({ pointCount: 168, anchorPointCount: 168 });
    expect(compact.series).not.toHaveProperty('points');
    expect(compact.series).not.toHaveProperty('anchorPoints');
    expect(compact.calibration).toMatchObject({
      status: 'ok',
      reasonCode: 'ok',
      catalogVersion: full.calibration.catalogVersion,
      rounds: [['sudoku']],
    });
    expect(compact.calibration.series[0]).toMatchObject({
      keyword: 'compact-test',
      anchor: { term: 'sudoku' },
      traffic: full.traffic,
      period: full.calibration.series[0].period,
    });
    expect(compact.calibration.series[0]).not.toHaveProperty('points');

    expect(full.series.points).toHaveLength(168);
    expect(full.series.anchorPoints).toHaveLength(168);
    expect(full.calibration.series[0].points).toHaveLength(168);

    const compactBytes = JSON.stringify(compact).length;
    const fullBytes = JSON.stringify(full).length;
    expect(compactBytes).toBeLessThan(fullBytes * 0.25);

    // Also verify calibration.series[*].range.points is omitted when points=false and preserved when points=true.
    const { projectSnapshotPoints } = await import('../src/snapshot-calibration.js');
    const withRange = {
      series: { points: [{ t: '1', score: 10 }], anchorPoints: [{ t: '1', score: 20 }] },
      calibration: {
        status: 'ok',
        reasonCode: 'disagreement',
        catalogVersion: 'v1',
        rounds: [['sudoku'], ['a', 'b']],
        series: [{
          keyword: 'k',
          reason: 'disagreement',
          traffic: { unit: 'searches/day', average: null },
          points: [],
          range: { low: 100, high: 500, anchors: ['a', 'b'], points: [{ t: '1', low: 100, high: 500 }] },
          period: { from: '1', to: '1' },
        }],
      },
    };
    const projectedCompact = projectSnapshotPoints(withRange, false);
    expect(projectedCompact.series).toEqual({ pointCount: 1, anchorPointCount: 1 });
    expect(projectedCompact.calibration.series[0]).not.toHaveProperty('points');
    expect(projectedCompact.calibration.series[0]!.range).toEqual({ low: 100, high: 500, anchors: ['a', 'b'] });
    const projectedFull = projectSnapshotPoints(withRange, true);
    expect(projectedFull.calibration.series[0]!.range.points).toEqual([{ t: '1', low: 100, high: 500 }]);

    const help = await runSnapshotCli(['--help']);
    expect(JSON.parse(help.stdout).help).toContain('--points');
  });

  it('exposes verdict.ruleVersion, verdict.basis, tables.note, and schema caveats via MCP', async () => {
    const storeDir = temp(), chartDir = temp();
    const snap = fixture(), week = weekFixture(), now = new Date().toISOString();
    snap.fetchedAt = now; week.fetchedAt = now;
    await new SnapshotStore(storeDir).save(snap);
    await new SnapshotStore(storeDir).save(week);
    const client = await connect({ snapshotDir: storeDir, chartDir });
    const { tools } = await client.listTools();
    const snapshotDesc = tools.find(t => t.name === 'trends_snapshot')!.description!;
    const askDesc = tools.find(t => t.name === 'trends_ask')!.description!;
    expect(snapshotDesc).toContain('windowNote');
    expect(snapshotDesc).toContain('ruleVersion');
    expect(snapshotDesc).toContain('tables.note');
    expect(snapshotDesc).toContain('now 1-H / now 4-H');
    expect(askDesc).toContain('now 1-H / now 4-H');
    expect(askDesc).toContain('cached');

    const res = await client.callTool({ name: 'trends_snapshot', arguments: { term: 'Astra', time: 'now 1-d' } });
    const body = res.structuredContent as Record<string, any>;
    expect(body.verdict.ruleVersion).toBe(2);
    expect(body.verdict.basis).toEqual({
      source: 'calibrated_traffic',
      settledPoints: 5,
      gapPoints: 1,
      gapRatio: 0.2,
    });
    expect(body.tables.note).toContain('trends_compare(..., calibrate: true)');

    const res7d = await client.callTool({ name: 'trends_snapshot', arguments: { term: 'Astra', time: 'now 7-d' } });
    const body7d = res7d.structuredContent as Record<string, any>;
    expect(body7d.verdict.ruleVersion).toBe(2);
    expect(body7d.verdict.basis).toEqual({
      source: 'calibrated_traffic',
      settledPoints: 6,
      gapPoints: 1,
      gapRatio: 0.17,
      calibrationStatus: 'ok',
    });
  });

  it('R2: unifies Round-1 top-level traffic, traffic7d, calibration.series[0].traffic, and compare.batchVolume (diff === 0)', async () => {
    const storeDir = temp(), chartDir = temp();
    const start = Date.parse('2026-11-01T00:00:00.000Z');
    const timelinePoints = Array.from({ length: 24 }, (_, idx) => {
      const iso = new Date(start + idx * 3_600_000).toISOString();
      const isGap = idx === 10;
      const isTrailingUnsettled = idx === 23;
      const termVal = isGap ? 0 : isTrailingUnsettled ? 25 : 9 + (idx % 3); // settled non-gap mean = 10
      const anchorVal = isGap ? 0 : 63;
      return {
        time: String(Math.floor(Date.parse(iso) / 1000)),
        formattedTime: iso.slice(0, 16),
        formattedAxisTime: iso.slice(11, 16),
        value: [termVal, anchorVal],
        hasData: [!isGap, !isGap],
        formattedValue: [String(termVal), String(anchorVal)],
        isPartial: isTrailingUnsettled,
      };
    });

    const snapPoints = timelinePoints.map(p => ({
      time: new Date(Number(p.time) * 1000).toISOString(),
      value: p.value[0]!,
      ...(p.hasData[0] === false ? { hasData: false } : {}),
    }));
    const anchorPoints = timelinePoints.map(p => ({
      time: new Date(Number(p.time) * 1000).toISOString(),
      value: p.value[1]!,
      ...(p.hasData[1] === false ? { hasData: false } : {}),
    }));
    const rawSnap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'r2-unify-7d',
      term: 'r2-term',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: new Date().toISOString(),
      status: 'ok',
      interest: { points: snapPoints, latest: 25, peak: 25, settledLatest: 11 },
      anchor: { term: 'sudoku', points: anchorPoints },
      popular: [{ rank: 1, query: 'r2-term app', value: 100 }],
      rising: [],
      regions: [],
    };
    const baseEnv = await trafficSnapshotEnvelope(rawSnap, { cached: false, ageMin: 0, chartDir: null });
    // Pre-unification baseline (`calibrateTraffic()`) differs from `estimateVolume()`.
    const { applySnapshotMultiTierCalibration } = await import('../src/snapshot-calibration.js');
    const unifiedDirect = await applySnapshotMultiTierCalibration(rawSnap, baseEnv, {
      points: true,
      runCompare: async () => undefined,
    });
    expect(baseEnv.traffic.average).not.toBe(unifiedDirect.calibration.series[0]!.traffic.average);
    expect(unifiedDirect.traffic).toEqual(unifiedDirect.calibration.series[0]!.traffic);
    expect(unifiedDirect.traffic7d).toEqual(unifiedDirect.traffic);
    expect(unifiedDirect.anchor).toMatchObject({
      term: 'sudoku',
      level: 63,
      ratio: 0.16,
      note: 'Anchor calibration estimate; not measured volume',
    });

    const transport: Transport = async req => {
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
                  time: '2026-11-01 2026-11-08',
                  resolution: 'HOUR',
                  locale: 'en-US',
                  requestOptions: { property: '', backend: 'IZG', category: 0 },
                  comparisonItem: items.map(item => ({ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })),
                },
              },
              ...items.map((item, index) => ({
                id: items.length === 1 ? 'RELATED_QUERIES' : `RELATED_QUERIES_${index}`,
                token: `tok-rq-${index}`,
                request: {
                  restriction: {
                    geo: { country: 'US' },
                    time: '2026-11-01 2026-11-08',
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
        const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as {
          requestOptions?: unknown;
          comparisonItem?: Array<{ complexKeywordsRestriction?: { keyword?: Array<{ value: string }> } }>;
        };
        const reqItems = parsed.comparisonItem ?? [];
        const points = timelinePoints.map(p => ({
          ...p,
          value: reqItems.length === 1 ? [p.value[0]!] : p.value,
          hasData: reqItems.length === 1 ? [p.hasData[0]!] : p.hasData,
          formattedValue: reqItems.length === 1 ? [p.formattedValue[0]!] : p.formattedValue,
        }));
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { timelineData: points } })}` };
      }
      if (url.pathname.endsWith('/relatedsearches')) {
        return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { rankedList: [{ rankedKeyword: [] }, { rankedKeyword: [] }] } })}` };
      }
      throw new Error(`Unexpected request: ${req.url}`);
    };

    const snapshotTool = createTools({ transport, minIntervalMs: 0, snapshotDir: storeDir, chartDir }).find(t => t.name === 'trends_snapshot')!;
    const compareTool = createTools({ transport, minIntervalMs: 0, snapshotDir: storeDir, chartDir, anchor: 'sudoku' }).find(t => t.name === 'trends_compare')!;

    const snapOut = await snapshotTool.execute({ term: 'r2-term', geo: 'US', time: 'now 7-d', points: true }) as Record<string, any>;
    const cmpOut = await compareTool.execute({ keywords: ['r2-term'], geo: 'US', time: 'now 7-d', calibrate: true }) as Record<string, any>;

    const batchSeries = cmpOut.batchVolume.series.find((s: { keyword: string }) => s.keyword === 'r2-term');
    expect(snapOut.traffic.average).toBe(snapOut.traffic7d.average);
    expect(snapOut.traffic.average).toBe(snapOut.calibration.series[0].traffic.average);
    expect(snapOut.traffic.average).toBe(batchSeries.traffic.average);
    expect(snapOut.traffic.average - batchSeries.traffic.average).toBe(0);
    expect(snapOut.traffic).toEqual(snapOut.calibration.series[0].traffic);
    expect(snapOut.summary).toContain('14.7k searches/day');
    expect(snapOut.summary).toContain('0.16× sudoku');
    expect(snapOut.verdict.basis).toMatchObject({ source: 'calibrated_traffic', calibrationStatus: 'ok' });
    expect(snapOut.series.points[10]).toMatchObject({ gap: true, traffic: 0 });
    expect(snapOut.series.points[23].traffic).toBe(snapOut.calibration.series[0].points[23].value);

    // applySnapshotMultiTierCalibration keeps chart re-rendering scoped to Round 2 (Round 1 does not rewrite chart files).
    const { statSync } = await import('node:fs');
    const diskBaseEnv = await trafficSnapshotEnvelope(rawSnap, { cached: true, ageMin: 10, chartDir });
    const initialMtime = statSync(diskBaseEnv.chart.path!).mtimeMs;
    await new Promise(resolve => setTimeout(resolve, 25));
    const round1Cached = await applySnapshotMultiTierCalibration(rawSnap, diskBaseEnv, {
      runCompare: async () => undefined,
    });
    expect(round1Cached.traffic.average).toBe(snapOut.traffic.average);
    expect(statSync(round1Cached.chart.path!).mtimeMs).toBe(initialMtime);
  });
});

describe('SnapshotStore.history corrupt-file tolerance', () => {
  it('ignores nested corruption and snapshots from another key before limiting history', async () => {
    const dir = temp(), store = new SnapshotStore(dir);
    const good = fixture();
    await store.save(good);
    const folder = join(dir, store.key(good.term, good.filter, good.anchor?.term));
    const bad = [
      { interest: { ...good.interest, points: [null] } },
      { anchor: { ...good.anchor, points: [{}] } },
      { anchor: { ...good.anchor, term: 'other anchor' } },
      { status: 'unknown' },
      { popular: [{ rank: 1 }] },
      { fetchedAt: 'not-a-date' },
      { term: 'a different term' },
      { filter: { ...good.filter, geo: 'CA' } },
    ];
    bad.forEach((change, i) => writeFileSync(join(folder, i + '.json'),
      JSON.stringify({ ...good, id: 'bad-' + i, fetchedAt: '2026-12-01T00:00:00Z', ...change })));
    expect(await store.latest(good.term, good.filter, good.anchor?.term)).toEqual(good);
    expect(await store.history(good.term, good.filter, Infinity, good.anchor?.term)).toEqual([good]);
  });

  it('skips truncated, malformed and wrongly-shaped snapshot files and still returns valid history', async () => {
    const dir = temp(), store = new SnapshotStore(dir);
    const good = { ...fixture(), id: 'good-1', fetchedAt: '2026-11-01T00:00:00.000Z' };
    const newer = { ...fixture(), id: 'good-2', fetchedAt: '2026-11-02T00:00:00.000Z' };
    await store.save(good); await store.save(newer);
    const folder = join(dir, store.key(good.term, good.filter, good.anchor?.term));
    writeFileSync(join(folder, 'a-truncated.json'), '{"schema":"term-snapshot/1","id":"x","fetchedAt":"2026-1');
    writeFileSync(join(folder, 'b-empty.json'), '');
    writeFileSync(join(folder, 'c-null.json'), 'null');
    writeFileSync(join(folder, 'd-shape.json'), '{"id":1}');
    writeFileSync(join(folder, 'd2-partial.json'), JSON.stringify({ id: 'partial', fetchedAt: '2026-11-03T00:00:00.000Z' }));
    writeFileSync(join(folder, 'd3-partial.json'), JSON.stringify({ id: 'partial2', fetchedAt: '2026-11-04T00:00:00.000Z', term: 'x', filter: {}, interest: {}, popular: [], rising: [], regions: [] }));
    mkdirSync(join(folder, 'e-dir.json'));
    const history = await store.history(good.term, good.filter, Infinity, good.anchor?.term);
    expect(history.map(row => row.id)).toEqual(['good-2', 'good-1']);
    expect((await store.latest(good.term, good.filter, good.anchor?.term))?.id).toBe('good-2');
  });

  it('reads large histories through a bounded worker pool', async () => {
    const dir = temp(), store = new SnapshotStore(dir);
    const base = fixture();
    for (let i = 0; i < 40; i++) await store.save({ ...base, id: `row-${i}`, fetchedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() });
    const history = await store.history(base.term, base.filter, Infinity, base.anchor?.term);
    expect(history).toHaveLength(40);
    expect(history[0]!.id).toBe('row-39');
  });

  it('rejects corrupt validation, error, stopError, rising, and region fields without crashing validateTerms', async () => {
    const dir = temp(), store = new SnapshotStore(dir);
    const good = { ...fixture(), anchor: undefined, fetchedAt: '2026-11-01T00:00:00.000Z' };
    await store.save(good);
    const folder = join(dir, store.key(good.term, good.filter));
    const bad = [
      { validation: {} },
      { validation: null },
      { validation: { anchorTerm: 'sudoku', dailySearches: 1000, tolerance: 0.5, ratio: 1, band: 'bad', traffic: {}, note: '' } },
      { error: {} },
      { stopError: { code: 'OTHER', message: 'nope' } },
      { regions: [{ code: 'US', rank: 1 }] },
      { rising: [{ rank: 1, query: 'x', value: 100 }] },
    ];
    bad.forEach((change, i) => writeFileSync(join(folder, `bad-${i}.json`),
      JSON.stringify({ ...good, id: `bad-${i}`, fetchedAt: '2026-12-01T00:00:00.000Z', ...change })));

    expect(await store.latest(good.term, good.filter)).toEqual(good);
    const verdicts = await validateTerms([good.term], { store, filter: good.filter, refresh: 'never', anchor: false });
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.snapshotId).toBe(good.id);
  });

  it('guards snapshotDiff and diffSnapshots against corrupt entries passed directly', () => {
    const good = fixture();
    const corrupt = { ...good, id: 'corrupt-1', interest: { ...good.interest, points: [null] } } as unknown as TermSnapshot;
    const validPrev = { ...good, id: 'prev-1', fetchedAt: '2026-10-30T05:00:00.000Z' };
    expect(diffSnapshots(corrupt, good)).toBeNull();
    expect(diffSnapshots(good, corrupt)).toBeNull();
    expect(snapshotDiff(good, [good, corrupt, null as unknown as TermSnapshot, validPrev]).diff?.from).toBe('prev-1');
  });
});
