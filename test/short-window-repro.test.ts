import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { queryTrends } from '../src/api.js';
import { storedSnapshotSchema } from '../src/actor-request.js';
import { pointsOf } from '../src/dashboard-volume.js';
import { detectFreshSpike, detectGaps, markGaps, SPARSE_SHORT_WINDOW_WARNING } from '../src/gaps.js';
import { SnapshotStore, snapshotTerm, type TermSnapshot } from '../src/snapshot.js';
import { applySnapshotMultiTierCalibration } from '../src/snapshot-calibration.js';
import { askEnvelope, compareEnvelope, createTools } from '../src/tools.js';
import { formatCacheAgeSuffix, snapshotTrafficTerm, trafficSnapshotEnvelope, VERDICT_RULE_VERSION, verdictFor } from '../src/trends-snapshot.js';
import { validateTerms } from '../src/validate.js';
import type { Transport } from '../src/transport.js';

const tempDirs: string[] = [];
const roDirs: string[] = [];

function tempDir(prefix = 'gtfa-repro-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roDirs.splice(0)) {
    try { chmodSync(dir, 0o755); } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createAskTransport(score: number, onRequest?: () => void): Transport {
  return async req => {
    if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=x; Path=/' }, body: '' };
    onRequest?.();
    const url = new URL(req.url);
    if (url.pathname.endsWith('/explore')) {
      const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as { comparisonItem?: Array<{ keyword: string }> };
      const items = parsed.comparisonItem ?? [];
      return {
        status: 200,
        headers: {},
        body: `)]}'\n${JSON.stringify({
          widgets: [
            { id: 'TIMESERIES', token: 'tok-ts', request: { time: '2026-11-11 2026-11-18', resolution: 'HOUR', locale: 'en-US', requestOptions: { property: '', backend: 'IZG', category: 0 }, comparisonItem: items.map(item => ({ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })) } },
            ...(items.length === 1 ? [{ id: 'GEO_MAP', token: 'tok-geo', request: { geo: { country: 'US' }, comparisonItem: [{ time: '2026-11-11 2026-11-18', complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: items[0]!.keyword }] } }], resolution: 'REGION', locale: 'en-US', requestOptions: { property: '', backend: 'IZG', category: 0 } } }] : []),
            ...items.map((item, idx) => ({ id: items.length === 1 ? 'RELATED_QUERIES' : `RELATED_QUERIES_${idx}`, token: `tok-rq-${idx}`, request: { restriction: { geo: { country: 'US' }, time: '2026-11-11 2026-11-18', complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } }, metric: ['TOP', 'RISING'], requestOptions: { property: '', backend: 'IZG', category: 0 } } })),
          ],
        })}`,
      };
    }
    if (url.pathname.endsWith('/multiline')) {
      const width = url.searchParams.get('req')?.includes('sudoku') ? 2 : 1;
      const points = Array.from({ length: 10 }, (_, i) => ({
        time: String(Math.floor(Date.UTC(2026, 10, 18, i) / 1000)),
        formattedTime: `h${i}`,
        formattedAxisTime: `${i}:00`,
        value: width === 2 ? [score, 50] : [score],
        hasData: width === 2 ? [true, true] : [true],
        formattedValue: width === 2 ? [String(score), '50'] : [String(score)],
        isPartial: i === 9,
      }));
      return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { timelineData: points } })}` };
    }
    if (url.pathname.endsWith('/comparedgeo')) {
      return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { geoMapData: [{ geoCode: 'US-CA', geoName: 'California', value: [100], formattedValue: ['100'], hasData: [true], maxValueIndex: 0 }] } })}` };
    }
    if (url.pathname.endsWith('/relatedsearches')) {
      return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { rankedList: [{ rankedKeyword: [{ query: 'ask rel', value: 100, formattedValue: '100' }] }, { rankedKeyword: [] }] } })}` };
    }
    throw new Error(`Unexpected ${req.url}`);
  };
}

function hourlyTimeline(values: number[], hasDataFlags?: boolean[], anchorValues?: number[]) {
  const start = Date.parse('2026-11-18T00:00:00.000Z');
  return values.map((v, i) => ({
    time: new Date(start + i * 60_000).toISOString(),
    formattedTime: `t${i}`,
    values: anchorValues ? [v, anchorValues[i] ?? 80] : [v],
    formattedValues: anchorValues ? [String(v), String(anchorValues[i] ?? 80)] : [String(v)],
    hasData: anchorValues
      ? [hasDataFlags ? hasDataFlags[i]! : true, true]
      : [hasDataFlags ? hasDataFlags[i]! : true],
    isPartial: i === values.length - 1,
  }));
}

describe('Fix 1: short-window hasData:false gaps & false spiking suppression', () => {
  it('preserves hasData:false only when false across snapshotTerm, snapshotTrafficTerm, validateTerms, compareEnvelope, and storedSnapshotSchema', async () => {
    const timeline = hourlyTimeline([0, 50, 0, 80], [false, true, true, true], [80, 80, 80, 80]);
    const query: typeof queryTrends = vi.fn(async input => ({
      status: 'ok' as const,
      input,
      meta: { fetchedAt: '2026-11-18T01:00:00.000Z', upstreamRequests: 1, durationMs: 1, warnings: [] },
      data: {
        interestOverTime: { timeline: input.queries.length > 1 ? timeline : timeline.map(p => ({ ...p, values: [p.values[0]], hasData: [p.hasData[0]] })) },
        relatedQueries: { top: [{ query: 'test query', value: 100 }], rising: [] },
        relatedQueriesByQuery: [{ query: 'test', top: [{ query: 'test query', value: 100 }], rising: [] }],
        interestBySubregion: { rows: [] },
      },
    }));

    const snap = await snapshotTerm('test', { time: 'now 1-H' }, { query });
    expect(snap.interest.points[0]).toEqual({ time: timeline[0]!.time, value: 0, hasData: false });
    expect(snap.interest.points[1]).toEqual({ time: timeline[1]!.time, value: 50 });
    expect('hasData' in snap.interest.points[1]!).toBe(false);

    const trafficSnap = await snapshotTrafficTerm('test', { filter: { time: 'now 1-H' }, query });
    expect(trafficSnap.interest.points[0]?.hasData).toBe(false);
    expect('hasData' in trafficSnap.interest.points[1]!).toBe(false);
    expect('hasData' in trafficSnap.anchor!.points[0]!).toBe(false);

    const parsed = storedSnapshotSchema.safeParse(trafficSnap);
    expect(parsed.success).toBe(true);

    const cmp = compareEnvelope(['a', 'b'], {
      status: 'ok',
      input: {},
      data: { interestOverTime: { timeline, averages: null } },
      meta: { fetchedAt: '2026-11-18T01:00:00.000Z', upstreamRequests: 1, durationMs: 1, warnings: [] },
    }, { geo: 'US', time: 'now 1-H' });
    // Even with <= 50% nonzero if sparse, index 0 is marked gap:true because hasData:false
    expect(cmp.series[0]!.points[0]).toEqual({ t: timeline[0]!.time, value: 0, hasData: false, gap: true });
    expect(cmp.series[0]!.points[1]).toEqual({ t: timeline[1]!.time, value: 50 });

    // detectGaps marks hasData:false unconditionally even when <= 50% nonzero
    expect(detectGaps([
      { value: 0, hasData: false },
      { value: 10 },
      { value: 0 },
      { value: 0, hasData: false },
    ])).toEqual([true, false, false, true]);
  });

  it('suppresses false spiking on 58-point sparse now 1-H (both hasData:true zeros and hasData:false buckets) and attaches warning', async () => {
    // Case A: 58 points with >50% real zero buckets (hasData: true) and spike at end [..., 100, 100, 0(partial)]
    const sparseZeros = [...Array(55).fill(0), 100, 100, 0];
    expect(detectFreshSpike(sparseZeros.slice(0, -1), { time: 'now 1-H' })).toBeUndefined();
    // Sparse baseline with dense-ish tail or ending on 0
    expect(detectFreshSpike([0, 0, 0, 0, 0, 0, 100, 100], { time: 'now 1-H' })).toBeUndefined();
    expect(detectFreshSpike([0, 5, 0, 5, 0, 5, 100, 0], { time: 'now 1-H' })).toBeUndefined();

    const queryZeros: typeof queryTrends = vi.fn(async input => ({
      status: 'ok' as const,
      input,
      meta: { fetchedAt: '2026-11-18T01:00:00.000Z', upstreamRequests: 1, durationMs: 1, warnings: [] },
      data: {
        interestOverTime: { timeline: hourlyTimeline(sparseZeros, undefined, Array(58).fill(80)) },
        relatedQueries: { top: [{ query: 'sparse top', value: 100 }], rising: [] },
        relatedQueriesByQuery: [{ query: 'sparse', top: [{ query: 'sparse top', value: 100 }], rising: [] }],
        interestBySubregion: { rows: [] },
      },
    }));

    const store = new SnapshotStore(tempDir());
    const [verdict] = await validateTerms(['sparse'], { store, filter: { geo: 'US', time: 'now 1-H' }, query: queryZeros });
    expect(verdict!.verdict).not.toBe('spiking');
    expect(verdict!.freshSpike).toBeUndefined();
    expect(verdict!.warnings).toContain(SPARSE_SHORT_WINDOW_WARNING);

    const tSnap = await snapshotTrafficTerm('sparse', { filter: { geo: 'US', time: 'now 1-H' }, query: queryZeros });
    const vFor = verdictFor(tSnap, { settledLatest: 1000 });
    expect(vFor.label).not.toBe('spiking');
    expect(vFor.warnings).toContain(SPARSE_SHORT_WINDOW_WARNING);
    const tEnv = await trafficSnapshotEnvelope(tSnap, { cached: false, ageMin: 0, chartDir: null });
    expect(tEnv.verdict.label).not.toBe('spiking');
    expect(tEnv.verdict.warnings).toContain(SPARSE_SHORT_WINDOW_WARNING);
    expect(tEnv.meta.warnings ?? []).not.toContain(SPARSE_SHORT_WINDOW_WARNING);

    // Case B: 58 points with 48 hasData:false zero buckets + 9 nonzero settled + 1 partial
    const mixedValues = [...Array(48).fill(0), ...Array(7).fill(10), 100, 100, 0];
    const mixedHasData = [...Array(48).fill(false), ...Array(10).fill(true)];
    const queryMixed: typeof queryTrends = vi.fn(async input => ({
      status: 'ok' as const,
      input,
      meta: { fetchedAt: '2026-11-18T01:00:00.000Z', upstreamRequests: 1, durationMs: 1, warnings: [] },
      data: {
        interestOverTime: { timeline: hourlyTimeline(mixedValues, mixedHasData, Array(58).fill(80)) },
        relatedQueries: { top: [{ query: 'mixed top', value: 100 }], rising: [] },
        relatedQueriesByQuery: [{ query: 'mixed', top: [{ query: 'mixed top', value: 100 }], rising: [] }],
        interestBySubregion: { rows: [] },
      },
    }));

    const [mixedVerdict] = await validateTerms(['mixed'], { store: new SnapshotStore(tempDir()), filter: { geo: 'US', time: 'now 1-H' }, query: queryMixed });
    expect(mixedVerdict!.verdict).not.toBe('spiking');
    expect(mixedVerdict!.freshSpike).toBeUndefined();
    expect(mixedVerdict!.warnings).toContain(SPARSE_SHORT_WINDOW_WARNING);
  });
});

describe('Fix 2: deterministic snapshotId reproducibility in validateTerms / trends_ask', () => {
  it('reuses saved s.validation on cache hit with 0 comparison calls and identical traffic on same snapshotId', async () => {
    const store = new SnapshotStore(tempDir());
    let compareCount = 0;
    const query: typeof queryTrends = vi.fn(async input => {
      const isCompare = input.queries.length > 1;
      if (isCompare) compareCount++;
      const values = isCompare
        ? [20 + compareCount * 15, 20, 20, 20, 20]
        : [20, 20, 20, 20, 20];
      return {
        status: 'ok' as const,
        input,
        meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 1, warnings: [] },
        data: {
          interestOverTime: { timeline: hourlyTimeline(values, undefined, isCompare ? Array(5).fill(50) : undefined) },
          relatedQueries: { top: [{ query: 'alpha tool', value: 100 }], rising: [] },
          interestBySubregion: { rows: [] },
        },
      };
    });

    const [first] = await validateTerms(['alpha'], { store, filter: { geo: 'US', time: 'now 7-d' }, query });
    expect(first!.source).toBe('live');
    expect(compareCount).toBe(1);

    const [second] = await validateTerms(['alpha'], { store, filter: { geo: 'US', time: 'now 7-d' }, query });
    expect(second!.source).toBe('cache');
    expect(second!.snapshotId).toBe(first!.snapshotId);
    expect(compareCount).toBe(1); // 0 new comparison requests!
    expect(second!.anchor.traffic).toEqual(first!.anchor.traffic);
    expect(second!.anchor.ratio).toBe(first!.anchor.ratio);

    // Changing baselines (dailySearches) invalidates cached validation and triggers live comparison
    const [recalibrated] = await validateTerms(['alpha'], {
      store,
      filter: { geo: 'US', time: 'now 7-d' },
      query,
      baselines: { version: 2, anchors: [{ term: 'sudoku', geo: 'US', dailySearches: 44000, tolerance: 0.5 }], windowAnchors: { short: 'sudoku', long: 'sudoku' } },
    });
    expect(recalibrated!.source).toBe('cache');
    expect(recalibrated!.snapshotId).toBe(first!.snapshotId);
    expect(compareCount).toBe(2);
    expect(recalibrated!.anchor.dailySearches).toBe(44000);
  });

  it('does not cache failed Comparison unavailable validation and retries on next call', async () => {
    const store = new SnapshotStore(tempDir());
    let failCompare = true;
    const query: typeof queryTrends = vi.fn(async input => {
      if (input.queries.length > 1 && failCompare) {
        return {
          status: 'error' as const,
          input,
          error: { code: 'NETWORK_ERROR' as const, message: 'offline' },
          meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 1, warnings: [] },
        };
      }
      return {
        status: 'ok' as const,
        input,
        meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 1, warnings: [] },
        data: {
          interestOverTime: { timeline: hourlyTimeline([25, 25, 25, 25, 25], undefined, input.queries.length > 1 ? Array(5).fill(50) : undefined) },
          relatedQueries: { top: [{ query: 'beta app', value: 100 }], rising: [] },
          interestBySubregion: { rows: [] },
        },
      };
    });

    const [first] = await validateTerms(['beta'], { store, filter: { geo: 'US', time: 'now 7-d' }, query });
    expect(first!.anchor.note).toBe('Comparison unavailable');

    failCompare = false;
    const [retried] = await validateTerms(['beta'], { store, filter: { geo: 'US', time: 'now 7-d' }, query });
    expect(retried!.source).toBe('cache');
    expect(retried!.anchor.note).toBe('Anchor calibration estimate; not measured volume');
    expect(retried!.anchor.traffic.average).not.toBeNull();
  });

  it('trends_ask(validate: true) returns identical verdict.traffic and snapshotId on cache hit with zero upstream requests', async () => {
    const snapDir = tempDir();
    let requests = 0;
    const transport = createAskTransport(30, () => { requests++; });
    const askTool = createTools({ transport, minIntervalMs: 0, snapshotDir: snapDir }).find(t => t.name === 'trends_ask')!;
    const first = await askTool.execute({ term: 'repro-ask', geo: 'US', time: 'now 7-d', validate: true }) as Record<string, any>;
    expect(first.ok).toBe(true);
    expect(first.status).toBe('ok');
    const reqsAfterFirst = requests;
    expect(reqsAfterFirst).toBeGreaterThan(0);

    const second = await askTool.execute({ term: 'repro-ask', geo: 'US', time: 'now 7-d', validate: true }) as Record<string, any>;
    expect(second.ok).toBe(true);
    expect(second.meta.cached).toBe(true);
    expect(second.meta.snapshotId).toBe(first.meta.snapshotId);
    expect(second.verdict.traffic).toEqual(first.verdict.traffic);
    expect(requests).toBe(reqsAfterFirst);
  });
});

describe('Fix 3: eliminate split-brain on calibration.reasonCode === "samples"', () => {
  it('nulls top-level traffic, anchor.ratio, verdict.prioritize, series.points[].traffic and updates summary/warnings on 58-point sparse now 1-H', async () => {
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    const points = Array.from({ length: 58 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: i === 55 ? 100 : 0,
      ...(i !== 55 ? { hasData: false } : {}),
    }));
    const anchorPoints = Array.from({ length: 58 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: 80,
    }));
    const snap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'sparse-1h-samples',
      term: 'sparse-term',
      filter: { geo: 'US', time: 'now 1-H', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points, latest: 0, peak: 100, settledLatest: 0 },
      anchor: { term: 'sudoku', points: anchorPoints },
      popular: [{ rank: 1, query: 'sparse-term app', value: 100 }],
      rising: [],
      regions: [],
    };
    const baseEnv = await trafficSnapshotEnvelope(snap, { cached: false, ageMin: 0, chartDir: null });
    const result = await applySnapshotMultiTierCalibration(snap, baseEnv, {
      points: true,
      runCompare: async () => undefined,
    });

    expect(result.calibration.status).toBe('unavailable');
    expect(result.calibration.reasonCode).toBe('samples');
    expect(result.traffic).toEqual({
      unit: 'searches/day',
      average: null,
      latest: null,
      settledLatest: null,
      peak: null,
      low: null,
      high: null,
      gapCount: baseEnv.traffic.gapCount,
    });
    expect(result.anchor.ratio).toBeNull();
    expect(result.anchor.note).toBe('Insufficient settled target samples for reliable calibration; traffic omitted');
    expect(result.verdict.prioritize).toBe(false);
    expect(result.summary).toContain('no calibrated traffic');
    expect(result.meta.warnings).toContain('Insufficient settled target samples for reliable calibration; traffic omitted');
    expect((result.series as { points: Array<{ traffic: number | null }> }).points.every(p => p.traffic === null)).toBe(true);

    // On now 7-d, anchor7d and traffic7d mirror anchor and traffic when samples are unavailable
    const snap7d: TermSnapshot = { ...snap, id: 'sparse-7d-samples', filter: { ...snap.filter, time: 'now 7-d' } };
    const base7d = await trafficSnapshotEnvelope(snap7d, { cached: false, ageMin: 0, chartDir: null });
    const result7d = await applySnapshotMultiTierCalibration(snap7d, base7d, {
      runCompare: async () => undefined,
    });
    expect(result7d.traffic).toEqual({
      unit: 'searches/day',
      average: null,
      latest: null,
      settledLatest: null,
      peak: null,
      low: null,
      high: null,
      gapCount: base7d.traffic.gapCount,
    });
    expect(result7d.traffic7d).toEqual(result7d.traffic);
    expect(result7d.anchor7d.ratio).toBeNull();
    expect(result7d.anchor7d.note).toBe('Insufficient settled target samples for reliable calibration; traffic omitted');
  });

  it('preserves hasData:false / gap:true through pointsOf and snapshot calibration without diluting <=50% nonzero series', async () => {
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    // 35 hasData:false zero buckets + 23 nonzero buckets = 58 points (<=50% nonzero)
    const points = Array.from({ length: 58 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: i >= 35 ? 40 : 0,
      ...(i < 35 ? { hasData: false } : {}),
    }));
    const anchorPoints = Array.from({ length: 58 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: 80,
    }));
    expect(pointsOf([{ t: points[0]!.time, score: 0, gap: true }], 'score')).toEqual([
      { time: points[0]!.time, value: 0, hasData: false },
    ]);

    const snap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'sparse-hasdata-58',
      term: 'sparse-hasdata',
      filter: { geo: 'US', time: 'now 1-H', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points, latest: 40, peak: 40, settledLatest: 40 },
      anchor: { term: 'sudoku', points: anchorPoints },
      popular: [{ rank: 1, query: 'sparse-hasdata app', value: 100 }],
      rising: [],
      regions: [],
    };
    const baseEnv = await trafficSnapshotEnvelope(snap, { cached: false, ageMin: 0, chartDir: null });
    expect(baseEnv.traffic.gapCount).toBe(35);
    const result = await applySnapshotMultiTierCalibration(snap, baseEnv, {
      runCompare: async () => undefined,
    });
    // Must not produce a diluted 57-point calibration.series[0].traffic contradicting env.traffic
    expect(result.calibration.status).toBe('unavailable');
    expect(result.calibration.series[0]!.traffic.average).toBeNull();
  });

  it('unifies calibration.reasonCode === "anchor" on now 4-H without clobbering 7d fields, and nulls 7d fields on now 7-d', async () => {
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    // Target has strong signal, but round-1 anchor has low mean (< 3) and peak (< 10)
    // so calibrateTraffic still computes a bogus scaled estimate while estimateVolume returns reason: 'anchor'.
    const points = Array.from({ length: 16 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: i === 14 ? 100 : 20,
    }));
    const weakAnchorPoints = Array.from({ length: 16 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: i % 2 === 0 ? 2 : 0,
    }));
    const weekSnap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'healthy-week-7d',
      term: 'noisy-anchor-term',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: {
        points: Array.from({ length: 16 }, (_, i) => ({
          time: new Date(start + i * 3_600_000).toISOString(),
          value: 40,
        })),
        latest: 40,
        peak: 40,
        settledLatest: 40,
      },
      anchor: {
        term: 'sudoku',
        points: Array.from({ length: 16 }, (_, i) => ({
          time: new Date(start + i * 3_600_000).toISOString(),
          value: 80,
        })),
      },
      popular: [{ rank: 1, query: 'noisy top', value: 100 }],
      rising: [],
      regions: [],
    };
    const snap4h: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'weak-anchor-4h',
      term: 'noisy-anchor-term',
      filter: { geo: 'US', time: 'now 4-H', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points, latest: 20, peak: 100, settledLatest: 20 },
      anchor: { term: 'sudoku', points: weakAnchorPoints },
      popular: [{ rank: 1, query: 'noisy top', value: 100 }],
      rising: [],
      regions: [],
    };
    const base4h = await trafficSnapshotEnvelope(snap4h, { cached: false, ageMin: 0, chartDir: null, week: weekSnap });
    // Before multi-tier calibration gate, round-1 single-anchor produced an inflated peak.
    expect(base4h.traffic.peak).not.toBeNull();
    const res4h = await applySnapshotMultiTierCalibration(snap4h, base4h, {
      points: true,
      runCompare: async () => undefined,
    });
    const expectedNote = 'Anchor calibration unreliable for this window (sparse/weak or out-of-range anchor); traffic omitted';
    expect(res4h.calibration.status).toBe('unavailable');
    expect(res4h.calibration.reasonCode).toBe('anchor');
    expect(res4h.traffic).toEqual({
      unit: 'searches/day',
      average: null,
      latest: null,
      settledLatest: null,
      peak: null,
      low: null,
      high: null,
      gapCount: base4h.traffic.gapCount,
    });
    expect(res4h.anchor.ratio).toBeNull();
    expect(res4h.anchor.note).toBe(expectedNote);
    expect(res4h.verdict.prioritize).toBe(false);
    expect(res4h.summary).toContain('no calibrated traffic');
    expect(res4h.meta.warnings).toContain(expectedNote);
    expect((res4h.series as { points: Array<{ traffic: number | null }> }).points.every(p => p.traffic === null)).toBe(true);
    // 7d fields stay untouched when primary window !== 'now 7-d'
    expect(res4h.traffic7d).toEqual(base4h.traffic7d);
    expect(res4h.anchor7d).toEqual(base4h.anchor7d);

    // When primary window IS 'now 7-d', anchor7d and traffic7d are also nulled
    const snap7d: TermSnapshot = { ...snap4h, id: 'weak-anchor-7d', filter: { ...snap4h.filter, time: 'now 7-d' } };
    const base7d = await trafficSnapshotEnvelope(snap7d, { cached: false, ageMin: 0, chartDir: null });
    const res7d = await applySnapshotMultiTierCalibration(snap7d, base7d, {
      runCompare: async () => undefined,
    });
    expect(res7d.calibration.status).toBe('unavailable');
    expect(res7d.calibration.reasonCode).toBe('anchor');
    expect(res7d.traffic7d).toEqual(res7d.traffic);
    expect(res7d.anchor7d.ratio).toBeNull();
    expect(res7d.anchor7d.note).toBe(expectedNote);
  });
});

describe('Fix 2 (DSH retest): reconcile verdict with trailing zero and sparse short windows', () => {
  const snapshotPoints = (values: number[]) => {
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    return values.map((value, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value,
    }));
  };

  it('suppresses steady -> flat, caps confidence at low, and attaches warning on short hourly trailingZero', () => {
    const values = [20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 30, 30, 0, 10]; // last point (10) is unsettled
    const snap4h: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'trailing-zero-4h',
      term: 'trailing-zero',
      filter: { geo: 'US', time: 'now 4-H', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points: snapshotPoints(values), latest: 10, peak: 30, settledLatest: 0 },
      popular: [{ rank: 1, query: 'tz top', value: 100 }],
      rising: [],
      regions: [],
    };
    const v4h = verdictFor(snap4h, { settledLatest: 0 });
    expect(v4h.label).toBe('flat');
    expect(v4h.confidence).toBe('low');
    expect(v4h.reasons).toContain('Latest settled bucket is 0; steady verdict suppressed');
    expect(v4h.warnings).toContain(SPARSE_SHORT_WINDOW_WARNING);

    // Non-hourly window still suppresses steady and caps confidence at low without short-window warning
    const snap7d: TermSnapshot = { ...snap4h, id: 'trailing-zero-7d', filter: { ...snap4h.filter, time: 'now 7-d' } };
    const v7d = verdictFor(snap7d, { settledLatest: 0 });
    expect(v7d.label).toBe('flat');
    expect(v7d.confidence).toBe('low');
    expect(v7d.reasons).toContain('Latest settled bucket is 0; steady verdict suppressed');
    expect(v7d.warnings).toBeUndefined();
  });

  it('caps confidence at low when short hourly zeroFraction >= 0.3 even with nonzero latest, while keeping normal steady high', () => {
    // 4 zeros out of 13 settled points (30.8% zeros), nonzero tail
    const sparseishValues = [0, 0, 0, 0, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20];
    const snap1h: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'zero-frac-1h',
      term: 'zero-frac',
      filter: { geo: 'US', time: 'now 1-H', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points: snapshotPoints(sparseishValues), latest: 20, peak: 20, settledLatest: 20 },
      popular: [{ rank: 1, query: 'zf top', value: 100 }],
      rising: [],
      regions: [],
    };
    const v1h = verdictFor(snap1h, { settledLatest: 500 });
    expect(v1h.confidence).toBe('low');

    // Healthy steady curve on now 7-d still stays steady with high confidence
    const healthyValues = Array.from({ length: 16 }, () => 25);
    const snapHealthy7d: TermSnapshot = {
      ...snap1h,
      id: 'healthy-7d',
      filter: { ...snap1h.filter, time: 'now 7-d' },
      interest: { points: snapshotPoints(healthyValues), latest: 25, peak: 25, settledLatest: 25 },
    };
    const vHealthy = verdictFor(snapHealthy7d, { settledLatest: 500 });
    expect(vHealthy.label).toBe('steady');
    expect(vHealthy.confidence).toBe('high');
  });
});

describe('Fix 4: explicit chart7d.reason when chart7d.path === null', () => {
  it('explains disabled chartDir, chart write error, blocked 7d, and weekError', async () => {
    const baseSnap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'primary-1d',
      term: 'Astra',
      filter: { geo: 'US', time: 'now 1-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points: [{ time: '2026-11-18T00:00:00.000Z', value: 40 }, { time: '2026-11-18T01:00:00.000Z', value: 60 }], latest: 60, peak: 60, settledLatest: 40 },
      anchor: { term: 'sudoku', points: [{ time: '2026-11-18T00:00:00.000Z', value: 80 }, { time: '2026-11-18T01:00:00.000Z', value: 80 }] },
      popular: [],
      rising: [],
      regions: [],
    };
    const weekSnap: TermSnapshot = { ...baseSnap, id: 'week-7d', filter: { ...baseSnap.filter, time: 'now 7-d' } };

    const disabled = await trafficSnapshotEnvelope(baseSnap, { cached: false, ageMin: 0, chartDir: null, week: weekSnap });
    expect(disabled.chart7d).toEqual({ svg: '', path: null, reason: 'chart output disabled (chartDir=null)' });

    const blockedWeek: TermSnapshot = { ...weekSnap, status: 'blocked', error: { code: 'RATE_LIMITED', message: 'slow down' } };
    const blockedEnv = await trafficSnapshotEnvelope(baseSnap, { cached: false, ageMin: 0, chartDir: null, week: blockedWeek });
    expect(blockedEnv.chart7d).toEqual({ svg: '', path: null, reason: '7-day window blocked: slow down' });

    const blockingFile = join(tempDir(), 'not-a-dir');
    writeFileSync(blockingFile, 'x');
    const writeErrEnv = await trafficSnapshotEnvelope(baseSnap, { cached: false, ageMin: 0, chartDir: blockingFile, week: weekSnap });
    expect(writeErrEnv.chart7d.path).toBeNull();
    expect((writeErrEnv.chart7d as { reason?: string }).reason).toMatch(/^chart write error:/);
  });
});

describe('Fix 5: graceful EPERM/EACCES/EROFS fallback in SnapshotStore.save()', () => {
  // Windows NTFS ignores POSIX chmod(0o555) on directories; covered on Ubuntu Node 20 & 24.
  it.skipIf(process.platform === 'win32')('falls back in-memory on read-only store dir without throwing and keeps trends_ask(validate:true) working', async () => {
    const parent = tempDir('gtfa-ro-');
    const snapshotDir = join(parent, '.gtfa', 'snapshots');
    chmodSync(parent, 0o555);
    roDirs.push(parent);

    const store = new SnapshotStore(snapshotDir);
    const snap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: '11111111-1111-4111-8111-111111111111',
      term: 'readonly-term',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points: [{ time: '2026-11-18T00:00:00.000Z', value: 40 }, { time: '2026-11-18T01:00:00.000Z', value: 60 }], latest: 60, peak: 60, settledLatest: 40 },
      popular: [{ rank: 1, query: 'ro q', value: 100 }],
      rising: [],
      regions: [],
    };
    const savedPath = await store.save(snap);
    expect(savedPath).toBeNull();
    expect(await store.history('readonly-term', { geo: 'US', time: 'now 7-d' })).toHaveLength(1);

    // Full trends_ask(validate: true) via createTools using a read-only snapshotDir
    const roToolParent = tempDir('gtfa-ro-tool-');
    const roToolSnapDir = join(roToolParent, '.gtfa', 'snapshots');
    chmodSync(roToolParent, 0o555);
    roDirs.push(roToolParent);

    const transport = createAskTransport(25);

    const askTool = createTools({ transport, minIntervalMs: 0, snapshotDir: roToolSnapDir }).find(t => t.name === 'trends_ask')!;
    const out = await askTool.execute({ term: 'ro-live', geo: 'US', time: 'now 7-d', validate: true }) as Record<string, unknown>;
    expect(out.ok).toBe(true);
    expect((out.verdict as { anchor: { dailySearches: number } }).anchor.dailySearches).toBe(93000);
  });

  it('rethrows unexpected non-permission filesystem errors in save() and history()', async () => {
    const fileAsDir = join(tempDir(), 'regular-file');
    writeFileSync(fileAsDir, 'not a dir');
    const store = new SnapshotStore(fileAsDir);
    const snap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: '22222222-2222-4222-8222-222222222222',
      term: 'err-term',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points: [], latest: 0, peak: 0, settledLatest: 0 },
      popular: [],
      rising: [],
      regions: [],
    };
    await expect(store.save(snap)).rejects.toThrow(/EEXIST|ENOTDIR/);
    // Place the regular file at the term cache directory itself so readdir throws ENOTDIR
    // on both POSIX and Windows (Windows returns ENOENT for child paths under a file).
    const histDir = tempDir('gtfa-enotdir-');
    const histStore = new SnapshotStore(histDir);
    writeFileSync(join(histDir, histStore.key('err-term', snap.filter)), 'not a dir');
    await expect(histStore.history('err-term', snap.filter)).rejects.toThrow(/ENOTDIR/);
  });
});

describe('v67 verdict, gap launch, freshness, windowNote, and tables.note contracts', () => {
  it('preserves pre-launch leading hasData:false zeros on non-hourly windows so launching terms classify as rising', async () => {
    const start = Date.parse('2026-11-11T00:00:00.000Z');
    // 14 points on now 7-d: 9 pre-launch leading zeros with hasData:false, 4 active points (with 1 interior gap after launch), 1 unsettled
    const values = [0, 0, 0, 0, 0, 0, 0, 0, 0, 40, 0, 80, 100, 90];
    const hasData = [false, false, false, false, false, false, false, false, false, true, false, true, true, true];
    const points = values.map((value, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      value,
      ...(hasData[i] === false ? { hasData: false } : {}),
    }));
    const anchorPoints = values.map((_, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      value: 80,
    }));

    // Non-hourly window keeps i < first (0..8) as real zeros and only marks i > first (index 10) as gap
    expect(detectGaps(points, { time: 'now 7-d' })).toEqual([
      false, false, false, false, false, false, false, false, false, false, true, false, false, false,
    ]);
    // Short hourly window, omitted filter, and all-zero still mark every hasData:false as gap
    expect(detectGaps(points, { time: 'now 1-H' })).toEqual(hasData.map(h => h === false));
    expect(detectGaps(points)).toEqual(hasData.map(h => h === false));
    expect(detectGaps(points.slice(0, 5), { time: 'now 7-d' })).toEqual([true, true, true, true, true]);
    expect(markGaps(points, { time: 'now 7-d' })[10]?.gap).toBe(true);
    expect(markGaps(points, { time: 'now 7-d' })[0]?.gap).toBeUndefined();

    const snap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'gemini-4-launch',
      term: 'gemini 4',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T00:00:00.000Z',
      status: 'ok',
      interest: { points, latest: 90, peak: 100, settledLatest: 100 },
      anchor: { term: 'sudoku', points: anchorPoints },
      popular: [{ rank: 1, query: 'gemini 4 release', value: 100 }],
      rising: [{ rank: 1, query: 'gemini 4 model', value: 5000, breakout: true }],
      regions: [],
    };
    const env = await trafficSnapshotEnvelope(snap, { cached: false, ageMin: 0, chartDir: null });
    expect(env.traffic.gapCount).toBe(1);
    expect(env.verdict.label).toBe('rising');
    expect(env.verdict.ruleVersion).toBe(VERDICT_RULE_VERSION);
    expect(env.verdict.basis).toEqual({
      source: 'calibrated_traffic',
      settledPoints: 13,
      gapPoints: 1,
      gapRatio: 0.08,
    });

    const cmp7d = compareEnvelope(['gemini 4'], {
      status: 'ok',
      input: {},
      data: {
        interestOverTime: {
          timeline: points.map(p => ({
            time: p.time,
            formattedTime: p.time,
            values: [p.value],
            formattedValues: [String(p.value)],
            hasData: [p.hasData !== false],
          })),
          averages: null,
        },
      },
      meta: { fetchedAt: '2026-11-18T00:00:00.000Z', upstreamRequests: 1, durationMs: 1, warnings: [] },
    }, { geo: 'US', time: 'now 7-d' });
    expect(cmp7d.series[0]!.points[0]).not.toHaveProperty('gap');
    expect(cmp7d.series[0]!.points[10]).toMatchObject({ gap: true });
  });

  it('surfaces cache freshness in summary for formatCacheAgeSuffix, trafficSnapshotEnvelope, askEnvelope, and multi-tier calibration', async () => {
    expect(formatCacheAgeSuffix(false, 216)).toBe('');
    expect(formatCacheAgeSuffix(true, undefined)).toBe('');
    expect(formatCacheAgeSuffix(true, Number.NaN)).toBe('');
    expect(formatCacheAgeSuffix(true, 4.9)).toBe('');
    expect(formatCacheAgeSuffix(true, 12.4)).toBe(', cached 12m ago');
    expect(formatCacheAgeSuffix(true, 180)).toBe(', cached 3h ago');
    expect(formatCacheAgeSuffix(true, 216)).toBe(', cached 3.6h ago');

    const start = Date.parse('2026-11-11T00:00:00.000Z');
    const points = Array.from({ length: 14 }, (_, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      value: i < 7 ? 10 : 60,
    }));
    const anchorPoints = Array.from({ length: 14 }, (_, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      value: 50,
    }));
    const snap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'cached-summary-id',
      term: 'gemini 4',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T00:00:00.000Z',
      status: 'ok',
      interest: { points, latest: 60, peak: 60, settledLatest: 60 },
      anchor: { term: 'sudoku', points: anchorPoints },
      popular: [],
      rising: [],
      regions: [],
    };
    const env = await trafficSnapshotEnvelope(snap, { cached: true, ageMin: 216, chartDir: null });
    expect(env.summary).toContain('(US·7d, cached 3.6h ago)');
    expect(env.summary).toMatch(/; rising$/);

    const calibrated = await applySnapshotMultiTierCalibration(snap, env, {
      runCompare: async () => undefined,
    });
    expect(calibrated.summary).toContain('(US·7d, cached 3.6h ago)');
    expect(calibrated.verdict.basis).toMatchObject({
      source: 'calibrated_traffic',
      calibrationStatus: 'ok',
    });

    const askFresh = askEnvelope(snap, { cached: true, ageMin: 4, diff: null });
    expect(askFresh.summary).not.toContain(', cached');
    const askAged = askEnvelope(snap, { cached: true, ageMin: 216, diff: null });
    expect(askAged.summary).toContain(', cached 3.6h ago');
  });

  it('adds windowNote on short hourly windows and tables.note when related queries are present', async () => {
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    const points = Array.from({ length: 14 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: 40,
    }));
    const anchorPoints = Array.from({ length: 14 }, (_, i) => ({
      time: new Date(start + i * 60_000).toISOString(),
      value: 80,
    }));
    const snap1h: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'window-note-1h',
      term: 'Astra',
      filter: { geo: 'US', time: 'now 1-H', category: 0, property: '' },
      fetchedAt: '2026-11-18T01:00:00.000Z',
      status: 'ok',
      interest: { points, latest: 40, peak: 40, settledLatest: 40 },
      anchor: { term: 'sudoku', points: anchorPoints },
      popular: [{ rank: 1, query: 'astra app', value: 100 }],
      rising: [],
      regions: [],
    };
    const env1h = await trafficSnapshotEnvelope(snap1h, { cached: false, ageMin: 0, chartDir: null });
    expect(env1h.windowNote).toBe(
      'Minute-level short windows (now 1-H / now 4-H) frequently have sparse sampling gaps; prefer traffic7d (now 7-d) for reliable daily volume and trend baselines.',
    );
    expect(env1h.tables.note).toBe(
      'Related queries use intra-group relative scores (estDaily is null); call trends_compare(..., calibrate: true) for sub-term daily search estimates.',
    );
    const calibrated1h = await applySnapshotMultiTierCalibration(snap1h, env1h, {
      runCompare: async () => undefined,
    });
    expect(calibrated1h.windowNote).toBe(env1h.windowNote);

    const snap7d: TermSnapshot = {
      ...snap1h,
      id: 'no-window-note-7d',
      filter: { ...snap1h.filter, time: 'now 7-d' },
      popular: [],
      rising: [],
    };
    const env7d = await trafficSnapshotEnvelope(snap7d, { cached: false, ageMin: 0, chartDir: null });
    expect(env7d).not.toHaveProperty('windowNote');
    expect(env7d.tables).not.toHaveProperty('note');
  });

  it('forces flat with low confidence when gapRatio >= 0.5 and caps confidence at mid on calibrationUnavailable', async () => {
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    // 10 settled points: 5 interior/trailing hasData:false gaps (gapRatio = 0.5) and 5 rising non-gap points
    const values = [20, 20, 0, 0, 0, 0, 0, 60, 80, 90, 90];
    const hasData = [true, true, false, false, false, false, false, true, true, true, true];
    const points = values.map((value, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      value,
      ...(hasData[i] === false ? { hasData: false } : {}),
    }));
    const snapGapHeavy: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'gap-ratio-half',
      term: 'gap-heavy',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T12:00:00.000Z',
      status: 'ok',
      interest: { points, latest: 90, peak: 90, settledLatest: 90 },
      popular: [{ rank: 1, query: 'gap-heavy app', value: 100 }],
      rising: [],
      regions: [],
    };
    const vGap = verdictFor(snapGapHeavy, { average: 1000, settledLatest: 1000 });
    expect(vGap.ruleVersion).toBe(VERDICT_RULE_VERSION);
    expect(vGap.basis).toEqual({
      source: 'calibrated_traffic',
      settledPoints: 10,
      gapPoints: 5,
      gapRatio: 0.5,
    });
    expect(vGap.label).toBe('flat');
    expect(vGap.confidence).toBe('low');
    expect(vGap.reasons).toContain('More than half of settled buckets are sampling gaps; trend verdict suppressed');

    const vGapEmpty = verdictFor({ ...snapGapHeavy, popular: [], rising: [] }, { average: 1000, settledLatest: 1000 });
    expect(vGapEmpty.label).toBe('no_data');
    expect(vGapEmpty.confidence).toBe('low');
    expect(vGapEmpty.prioritize).toBe(false);
    expect(vGapEmpty.reasons).toEqual(['No related queries and >=50% settled sampling gaps']);

    // High confidence steady/rising curve (>=12 settled points) drops to 'mid' when calibrationUnavailable
    const healthyPoints = Array.from({ length: 16 }, (_, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      value: i < 8 ? 20 : 60,
    }));
    const weakAnchor = Array.from({ length: 16 }, (_, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      value: i % 2 === 0 ? 2 : 0,
    }));
    const snapHighConf: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'cal-unavail-cap',
      term: 'cap-term',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-18T12:00:00.000Z',
      status: 'ok',
      interest: { points: healthyPoints, latest: 60, peak: 60, settledLatest: 60 },
      anchor: { term: 'sudoku', points: weakAnchor },
      popular: [],
      rising: [],
      regions: [],
    };
    const baseEnv = await trafficSnapshotEnvelope(snapHighConf, { cached: false, ageMin: 0, chartDir: null });
    expect(baseEnv.verdict.confidence).toBe('high');
    const unavail = await applySnapshotMultiTierCalibration(snapHighConf, baseEnv, {
      runCompare: async () => undefined,
    });
    expect(unavail.verdict.confidence).toBe('mid');
    expect(unavail.verdict.prioritize).toBe(false);
    expect(unavail.verdict.basis).toEqual({
      source: 'interest_score_only',
      settledPoints: 15,
      gapPoints: 0,
      gapRatio: 0,
      calibrationStatus: 'unavailable',
    });
  });
});
