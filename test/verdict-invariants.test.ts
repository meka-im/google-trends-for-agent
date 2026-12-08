import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BASELINE_CATALOG_REVISION } from '../src/baseline-catalog.js';
import { ACTOR_CACHE_SCHEMA_VERSION, OnDemandActorClient, callActorTool } from '../src/actor-on-demand.js';
import { estimateBatch } from '../src/dashboard-batch.js';
import { SPARSE_SHORT_WINDOW_WARNING } from '../src/gaps.js';
import type { SavedQuery } from '../src/query-history-types.js';
import type { TermSnapshot } from '../src/snapshot.js';
import { compareEnvelope, createTools, nowEnvelope, projectNowEnvelope } from '../src/tools.js';
import type { Transport } from '../src/transport.js';
import { VERDICT_RULE_VERSION, verdictFor } from '../src/trends-snapshot.js';
import { validateTerms } from '../src/validate.js';
import { describeActorRuntimeDrift } from '../src/version-check.js';
import { runAskCli } from '../src/ask-cli.js';
import type { queryTrends } from '../src/api.js';

const tempDirs: string[] = [];
function makeTempDir(prefix = 'gtfa-inv-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function exploreAndMultilineTransport(opts: {
  timeline: Array<{ time: string; values: number[]; hasData?: boolean[] }>;
  relatedTop?: Array<{ query: string; value: number }>;
  relatedRising?: Array<{ query: string; value: number; formattedValue?: string }>;
}): Transport {
  let lastQueries: string[] = [];
  return async req => {
    if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=1; Path=/' }, body: '' };
    const url = new URL(req.url);
    if (url.pathname.endsWith('/explore')) {
      const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as { comparisonItem?: Array<{ keyword: string }> };
      const items = parsed.comparisonItem ?? [];
      lastQueries = items.map(item => item.keyword);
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
                comparisonItem: items.map(item => ({
                  geo: { country: 'US' },
                  complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] },
                })),
              },
            },
            ...items.map((item, idx) => ({
              id: items.length === 1 ? 'RELATED_QUERIES' : `RELATED_QUERIES_${idx}`,
              token: `tok-rq-${idx}`,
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
            ...(items.length === 1 ? [{
              id: 'GEO_MAP',
              token: 'tok-geo',
              request: {
                geo: { country: 'US' },
                comparisonItem: [{ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: items[0]!.keyword }] } }],
                resolution: 'REGION',
                locale: 'en-US',
                requestOptions: { property: '', backend: 'IZG', category: 0 },
              },
            }] : []),
          ],
        })}`,
      };
    }
    if (url.pathname.endsWith('/multiline')) {
      const width = lastQueries.length;
      const timelineData = opts.timeline.map((p, idx) => {
        const values = width === 1 ? [p.values[0] ?? 0] : [p.values[0] ?? 0, p.values[1] ?? 50];
        const hasData = width === 1
          ? [p.hasData?.[0] ?? true]
          : [p.hasData?.[0] ?? true, p.hasData?.[1] ?? true];
        return {
          time: String(Math.floor(Date.parse(p.time) / 1000)),
          formattedTime: p.time,
          formattedAxisTime: p.time,
          value: values,
          hasData,
          formattedValue: values.map(String),
          isPartial: idx === opts.timeline.length - 1,
        };
      });
      return { status: 200, headers: {}, body: `)]}'\n${JSON.stringify({ default: { timelineData } })}` };
    }
    if (url.pathname.endsWith('/relatedsearches')) {
      return {
        status: 200,
        headers: {},
        body: `)]}'\n${JSON.stringify({
          default: {
            rankedList: [
              { rankedKeyword: (opts.relatedTop ?? []).map(r => ({ query: r.query, value: r.value, formattedValue: String(r.value) })) },
              { rankedKeyword: (opts.relatedRising ?? []).map(r => ({ query: r.query, value: r.value, formattedValue: r.formattedValue ?? `+${r.value}%` })) },
            ],
          },
        })}`,
      };
    }
    if (url.pathname.endsWith('/comparedgeo')) {
      return { status: 200, headers: {}, body: `)]}'\n${JSON.stringify({ default: { geoMapData: [] } })}` };
    }
    throw new Error(`Unexpected request: ${req.url}`);
  };
}

describe('P1: unified verdictFor and cross-tool invariants', () => {
  it('forces no_data, low confidence, null traffic/ratio, and ruleVersion 2 on 160/168 gaps + empty tables across verdictFor, trends_ask, and trends_snapshot', async () => {
    const start = Date.parse('2026-11-12T00:00:00.000Z');
    // 168 hourly points: first 8 nonzero (avg >= 1 when gaps excluded, e.g. [10, 20, 30, 40, 50, 60, 80, 100])
    // followed by 160 hasData:false gaps -> 160/167 settled buckets are gaps (gapRatio = 0.96 >= 0.5).
    const timeline = Array.from({ length: 168 }, (_, i) => ({
      time: new Date(start + i * 3_600_000).toISOString(),
      values: [i < 8 ? (i + 1) * 10 : 0, 50],
      hasData: [i < 8, true],
    }));

    const gibberishSnap: TermSnapshot = {
      schema: 'term-snapshot/1',
      id: 'gibberish-160-gaps',
      term: 'zzxq wvbnm plorft',
      filter: { geo: 'US', time: 'now 7-d', category: 0, property: '' },
      fetchedAt: '2026-11-19T00:00:00.000Z',
      status: 'ok',
      interest: {
        points: timeline.map(p => ({ time: p.time, value: p.values[0]!, ...(p.hasData[0] ? {} : { hasData: false }) })),
        latest: 80,
        peak: 80,
        settledLatest: 80,
      },
      popular: [],
      rising: [],
      regions: [],
    };
    const directVerdict = verdictFor(gibberishSnap, { average: 1363, settledLatest: 1363 });
    expect(directVerdict.ruleVersion).toBe(VERDICT_RULE_VERSION);
    expect(directVerdict.label).toBe('no_data');
    expect(directVerdict.confidence).toBe('low');
    expect(directVerdict.prioritize).toBe(false);
    expect(directVerdict.reasons).toEqual(['No related queries and >=50% settled sampling gaps']);
    expect(directVerdict.basis.gapRatio).toBeGreaterThanOrEqual(0.5);

    const transport = exploreAndMultilineTransport({ timeline });
    const tools = createTools({
      transport,
      minIntervalMs: 0,
      snapshotDir: makeTempDir('gtfa-p1-snap-'),
      chartDir: null,
    });
    const askTool = tools.find(t => t.name === 'trends_ask')!;
    const snapshotTool = tools.find(t => t.name === 'trends_snapshot')!;

    const askOut = await askTool.execute({ term: 'zzxq wvbnm plorft', geo: 'US', time: 'now 7-d', validate: true }) as Record<string, any>;
    expect(askOut.ok).toBe(true);
    expect(askOut.status).toBe('no_data');
    expect(['rising', 'spiking', 'steady']).not.toContain(askOut.verdict.label);
    expect(askOut.verdict).toMatchObject({
      label: 'no_data',
      confidence: 'low',
      ruleVersion: 2,
      basis: { source: 'interest_score_only', calibrationStatus: 'unavailable' },
      traffic: { average: null, latest: null, settledLatest: null, peak: null, low: null, high: null },
      anchor: { ratio: null, band: null },
    });
    expect(askOut.verdict.basis.gapRatio).toBeGreaterThanOrEqual(0.5);

    const snapOut = await snapshotTool.execute({ term: 'zzxq wvbnm plorft', geo: 'US', time: 'now 7-d' }) as Record<string, any>;
    expect(snapOut.ok).toBe(true);
    expect(snapOut.status).toBe('no_data');
    expect(['rising', 'spiking', 'steady']).not.toContain(snapOut.verdict.label);
    expect(snapOut.verdict).toMatchObject({
      label: 'no_data',
      confidence: 'low',
      prioritize: false,
      ruleVersion: 2,
      basis: { source: 'interest_score_only', calibrationStatus: 'unavailable' },
    });
    expect(snapOut.verdict.basis.gapRatio).toBeGreaterThanOrEqual(0.5);
    expect(snapOut.traffic.average).toBeNull();
    expect(snapOut.anchor.ratio).toBeNull();
  });

  it('keeps verdict.warnings on verdict without duplicating into meta.warnings and caps confidence cleanly', async () => {
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    // 58-point sparse now 1-H curve: >50% zeros + trailing spike (suppresses spiking and emits SPARSE_SHORT_WINDOW_WARNING)
    const values = [...Array(55).fill(0), 100, 100, 0];
    const query: typeof queryTrends = vi.fn(async input => ({
      status: 'ok' as const,
      input,
      meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 1, warnings: [] },
      data: {
        interestOverTime: {
          timeline: values.map((v, i) => ({
            time: new Date(start + i * 60_000).toISOString(),
            values: input.queries.length > 1 ? [v, 80] : [v],
          })),
        },
        relatedQueries: { top: [{ query: 'sparse app', value: 100 }], rising: [] },
        interestBySubregion: { rows: [] },
      },
    }));

    const storeDir = makeTempDir('gtfa-p1-warn-');
    const cli = await runAskCli(['sparse-term', '--validate', '--json', '--time', 'now 1-H', '--store', storeDir], { query });
    expect(cli.code).toBe(0);
    const cliEnv = JSON.parse(cli.stdout);
    expect(cliEnv.verdict.ruleVersion).toBe(2);
    expect(cliEnv.verdict.warnings).toContain(SPARSE_SHORT_WINDOW_WARNING);
    expect(cliEnv.meta.warnings ?? []).not.toContain(SPARSE_SHORT_WINDOW_WARNING);

    // Non-calibrated geo (SG) with valid positive ratio caps confidence at 'mid' when >=12 settled points
    const longValues = Array.from({ length: 16 }, (_, i) => (i < 8 ? 20 : 60));
    const sgQuery: typeof queryTrends = vi.fn(async input => ({
      status: 'ok' as const,
      input,
      meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 1, durationMs: 1, warnings: [] },
      data: {
        interestOverTime: {
          timeline: longValues.map((v, i) => ({
            time: new Date(start + i * 3_600_000).toISOString(),
            values: input.queries.length > 1 ? [v, 50] : [v],
          })),
        },
        relatedQueries: { top: [{ query: 'sg term', value: 100 }], rising: [] },
        interestBySubregion: { rows: [] },
      },
    }));
    const [sgVerdict] = await validateTerms(['sg-term'], { store: new (await import('../src/snapshot.js')).SnapshotStore(makeTempDir()), filter: { geo: 'SG', time: 'now 7-d' }, query: sgQuery });
    expect(sgVerdict!.anchor.ratio).toBeGreaterThan(0);
    expect(sgVerdict!.anchor.traffic.average).toBeNull();
    expect(sgVerdict!.basis.source).toBe('interest_score_only');
    expect(sgVerdict!.basis.calibrationStatus).toBe('unavailable');
    expect(sgVerdict!.confidence).toBe('mid');

    // Non-positive or null ratio forces confidence 'low' and nulls traffic
    const [noAnchorVerdict] = await validateTerms(['sg-term'], { store: new (await import('../src/snapshot.js')).SnapshotStore(makeTempDir()), filter: { geo: 'US', time: 'now 7-d' }, query: sgQuery, anchor: false });
    expect(noAnchorVerdict!.anchor.ratio).toBeNull();
    expect(noAnchorVerdict!.anchor.traffic.average).toBeNull();
    expect(noAnchorVerdict!.confidence).toBe('low');
    expect(noAnchorVerdict!.basis.calibrationStatus).toBe('unavailable');
  });
});

describe('P2 + P3: mega-term isolation, batchVolume.complete, baselineCatalogRevision & meta.warnings', () => {
  const dates = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 9, i + 1)).toISOString());

  it('isolates calibrated mega-term in round 2 and rescues smaller terms against a lower-tier anchor in round 3', async () => {
    const saved = {
      record: { terms: ['gemini', 'gemini 4'], geo: 'US', time: 'today 1-m' },
      result: {
        series: [
          { keyword: 'gemini', points: dates.map(t => ({ t, value: 100 })) },
          { keyword: 'gemini 4', points: dates.map(t => ({ t, value: 14 })) },
        ],
      },
    } as SavedQuery;

    const compare = vi.fn(async (keywords: string[], meta?: { round: number; anchor: string; targets: string[] }) => {
      if (meta?.round === 1) {
        // Round 1 (word search 40k): gemini crushes word search so settledBase < 3
        return {
          ok: true,
          series: keywords.map(keyword => ({
            keyword,
            points: dates.map(t => ({ t, value: keyword === 'gemini' ? 100 : keyword === 'gemini 4' ? 14 : 2 })),
          })),
        };
      }
      if (meta?.round === 2) {
        // Round 2 (youtube music 190k): gemini (~380k) calibrates cleanly, while gemini 4 (~20k) is crushed below signal threshold
        return {
          ok: true,
          series: keywords.map(keyword => ({
            keyword,
            points: dates.map(t => ({ t, value: keyword === 'youtube music' ? 50 : keyword === 'gemini' ? 100 : 2 })),
          })),
        };
      }
      // Round 3 (lower-tier anchor < 190k, e.g. oz to ml 41k or sudoku 93k): gemini is stripped, gemini 4 calibrates cleanly!
      return {
        ok: true,
        series: keywords.map(keyword => ({
          keyword,
          points: dates.map(t => ({ t, value: keyword === 'gemini 4' ? 25 : 88 })),
        })),
      };
    });

    const state = await estimateBatch(saved, { geo: 'US' }, 'mega-rescue', compare, async () => {}, async () => null);
    expect(state.baselineCatalogRevision).toBe(BASELINE_CATALOG_REVISION);
    expect(state.rounds).toHaveLength(3);
    expect(state.rounds[1]!.anchor).toBe('youtube music');
    expect(state.rounds[2]!.targets).toEqual(['gemini 4']);
    expect(state.rounds[2]!.daily).toBeLessThan(state.rounds[1]!.daily);
    expect(state.complete).toBe(true);
    expect(state.series.find(s => s.keyword === 'gemini')?.traffic.average).toBe(380_000);
    expect(state.series.find(s => s.keyword === 'gemini 4')?.traffic.average).toBeGreaterThan(0);
  });

  it('sets batchVolume.complete = false on partial calibration (1/5) and appends calibration incomplete warning in trends_compare', async () => {
    const start = Date.UTC(2026, 10, 12, 0, 0, 0);
    let lastQueries: string[] = [];
    const transport: Transport = async req => {
      if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=x; Path=/' }, body: '' };
      const url = new URL(req.url);
      if (url.pathname.endsWith('/explore')) {
        const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as { comparisonItem?: Array<{ keyword: string }> };
        const items = parsed.comparisonItem ?? [];
        lastQueries = items.map(item => item.keyword);
        return {
          status: 200,
          headers: {},
          body: `)]}'\n${JSON.stringify({
            widgets: [{
              id: 'TIMESERIES',
              token: 'tok',
              request: {
                time: '2026-11-12 2026-11-19',
                resolution: 'HOUR',
                locale: 'en-US',
                requestOptions: { property: '', backend: 'IZG', category: 0 },
                comparisonItem: items.map(item => ({ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })),
              },
            }],
          })}`,
        };
      }
      if (url.pathname.endsWith('/multiline')) {
        const timelineData = Array.from({ length: 12 }, (_, idx) => {
          const values = lastQueries.map(k => (k === 'alpha' ? 80 : ['kph to mph', 'tic tac toe', 'word search', 'oz to ml', 'sudoku', 'youtube music', 'clock'].includes(k.toLowerCase()) ? 50 : 0));
          return {
            time: String(Math.floor((start + idx * 3_600_000) / 1000)),
            formattedTime: `Nov 12 ${idx}:00`,
            formattedAxisTime: `${idx}:00`,
            value: values,
            hasData: values.map(() => true),
            formattedValue: values.map(String),
            isPartial: idx === 11,
          };
        });
        return { status: 200, headers: {}, body: `)]}'\n${JSON.stringify({ default: { timelineData } })}` };
      }
      throw new Error(`Unexpected request: ${req.url}`);
    };

    const compareTool = createTools({ transport, minIntervalMs: 0 }).find(t => t.name === 'trends_compare')!;
    const out = await compareTool.execute({
      keywords: ['alpha', 'beta', 'gamma', 'delta', 'epsilon'],
      geo: 'US',
      time: 'now 7-d',
      calibrate: true,
    }) as Record<string, any>;

    expect(out.ok).toBe(true);
    expect(out.batchVolume.baselineCatalogRevision).toBe(BASELINE_CATALOG_REVISION);
    expect(out.batchVolume.complete).toBe(false);
    expect(out.meta.warnings).toContain(
      'Calibration incomplete (1/5 keywords calibrated; unavailable: beta [samples], gamma [samples], delta [samples], epsilon [samples])',
    );
  });
});

describe('P4: compact trends_now (relatedLimit default 5, full escape hatch, Actor cache projection)', () => {
  it('truncates relatedQueries to relatedLimit (default 5) with relatedQueriesTotal and supports full: true', () => {
    const mkItem = (n: number) => ({
      rank: 1,
      title: `Topic ${n}`,
      query: `topic ${n}`,
      geo: 'SG',
      volume: 20000,
      volumeLabel: '20K+',
      growthPct: 120,
      growthLabel: '120%',
      growthCapped: false,
      categoryIds: [18],
      categories: ['Technology'],
      startedAt: '2026-11-18T00:00:00.000Z',
      endedAt: null,
      active: true,
      relatedQueries: Array.from({ length: n }, (_, i) => `q${i + 1}`),
      newsCount: 2,
    });
    const res = [{
      status: 'ok' as const,
      geo: 'SG',
      hours: 24 as const,
      fetchedAt: '2026-11-18T01:00:00.000Z',
      items: [mkItem(8), mkItem(3)],
      meta: { upstreamRequests: 1, durationMs: 10 },
    }];

    const compact = nowEnvelope(res, 24);
    expect(compact.byGeo[0]!.items[0]!.relatedQueries).toEqual(['q1', 'q2', 'q3', 'q4', 'q5']);
    expect(compact.byGeo[0]!.items[0]!.relatedQueriesTotal).toBe(8);
    expect(compact.byGeo[0]!.items[0]!.growthLabel).toBe('120%');
    expect(compact.byGeo[0]!.items[0]).not.toHaveProperty('growthCapped');
    expect(compact.byGeo[0]!.items[1]!.relatedQueries).toEqual(['q1', 'q2', 'q3']);
    expect(compact.byGeo[0]!.items[1]).not.toHaveProperty('relatedQueriesTotal');

    const cappedRes = [{
      ...res[0]!,
      items: [{ ...mkItem(6), growthPct: 1000, growthLabel: '1000%+', growthCapped: true }],
    }];
    const cappedEnv = nowEnvelope(cappedRes, 24);
    expect(cappedEnv.byGeo[0]!.items[0]).toMatchObject({ growthPct: 1000, growthLabel: '1000%+', growthCapped: true });

    const backfilled = projectNowEnvelope({
      byGeo: [{
        geo: 'SG',
        items: [
          { rank: 1, title: 'A', query: 'a', growthPct: 150, relatedQueries: ['q1'] },
          { rank: 2, title: 'B', query: 'b', growthPct: 1000, relatedQueries: ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'] },
        ],
      }],
    });
    expect(backfilled.byGeo[0]!.items[0]).toMatchObject({ growthPct: 150, growthLabel: '150%' });
    expect(backfilled.byGeo[0]!.items[0]).not.toHaveProperty('growthCapped');
    expect(backfilled.byGeo[0]!.items[1]).toMatchObject({ growthPct: 1000, growthLabel: '1000%+', growthCapped: true, relatedQueriesTotal: 6 });

    const custom = nowEnvelope(res, 24, { relatedLimit: 2 });
    expect(custom.byGeo[0]!.items[0]!.relatedQueries).toEqual(['q1', 'q2']);
    expect(custom.byGeo[0]!.items[0]!.relatedQueriesTotal).toBe(8);

    const full = nowEnvelope(res, 24, { relatedLimit: 2, full: true });
    expect(full.byGeo[0]!.items[0]!.relatedQueries).toHaveLength(8);
    expect(full.byGeo[0]!.items[0]).not.toHaveProperty('relatedQueriesTotal');
  });

  it('sends full: true to Actor, shares cache across full/relatedLimit flags, and projects locally with 0 extra Actor runs', async () => {
    const fullNow = {
      ok: true,
      schemaVersion: 1,
      status: 'ok',
      hours: 24,
      geos: ['SG'],
      summary: { geos: 1, ok: 1, failed: 0 },
      byGeo: [{
        geo: 'SG',
        ok: true,
        fetchedAt: new Date().toISOString(),
        items: [{
          rank: 1,
          title: 'Big Topic',
          query: 'big topic',
          traffic: 50000,
          trafficLabel: '50K+',
          growthPct: 300,
          startedAt: '2026-11-18T00:00:00.000Z',
          endedAt: null,
          active: true,
          categories: ['Technology'],
          relatedQueries: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'],
          newsCount: 4,
          link: 'https://trends.google.com/trends/explore?q=big+topic&geo=SG&date=now+1-d',
        }],
      }],
      meta: { fetchedAt: new Date().toISOString() },
    };
    const starts: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/runs?')) {
        starts.push(JSON.parse(String(init!.body)).toolRequest.input);
        return Response.json({ data: { id: `run-${starts.length}`, status: 'SUCCEEDED', defaultKeyValueStoreId: `store-${starts.length}` } });
      }
      if (String(url).endsWith('/records/TOOL_RESPONSE')) {
        return Response.json({ protocol: 1, result: fullNow, snapshots: [] });
      }
      throw new Error(`Unexpected URL: ${String(url)}`);
    });
    const client = new OnDemandActorClient({ fetch: fetch as typeof globalThis.fetch, pollIntervalMs: 0 });
    const settings = { snapshotDir: makeTempDir('gtfa-p4-cache-'), chartDir: null, cache: true };

    const compact = await callActorTool(client, {
      token: 'secret', actorId: 'actor', name: 'trends_now', input: { geos: ['SG'] }, settings,
    }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ geos: ['SG'], full: true });
    expect(compact.byGeo[0].items[0].relatedQueries).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(compact.byGeo[0].items[0].relatedQueriesTotal).toBe(8);

    const expanded = await callActorTool(client, {
      token: 'secret', actorId: 'actor', name: 'trends_now', input: { geos: ['sg'], full: true }, settings,
    }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(expanded.byGeo[0].items[0].relatedQueries).toHaveLength(8);
    expect(expanded.byGeo[0].items[0]).not.toHaveProperty('relatedQueriesTotal');

    const customLimit = await callActorTool(client, {
      token: 'secret', actorId: 'actor', name: 'trends_now', input: { geos: ['SG'], relatedLimit: 2 }, settings,
    }) as Record<string, any>;
    expect(starts).toHaveLength(1);
    expect(customLimit.byGeo[0].items[0].relatedQueries).toEqual(['r1', 'r2']);
    expect(customLimit.byGeo[0].items[0].relatedQueriesTotal).toBe(8);
  });
});

describe('P5: scale-compression summary & warning in compareEnvelope', () => {
  it('marks peers <= 5 when maxPeak >= 50 as <5% of peak (scale compressed) and emits warning', () => {
    const env = compareEnvelope(
      ['gemini', 'gemini 4', 'obscure'],
      {
        status: 'ok',
        input: {},
        data: {
          interestOverTime: {
            timeline: [
              { time: '2026-11-17T00:00:00.000Z', formattedTime: 'Nov 17', values: [80, 20, 3], formattedValues: ['80', '20', '3'], hasData: [true, true, true] },
              { time: '2026-11-18T00:00:00.000Z', formattedTime: 'Nov 18', values: [100, 25, 2], formattedValues: ['100', '25', '2'], hasData: [true, true, true] },
            ],
            averages: [90, 23, 3],
          },
        },
        meta: { fetchedAt: '2026-11-18T01:00:00.000Z', upstreamRequests: 1, durationMs: 10, warnings: [] },
      },
      { geo: 'US', time: 'now 7-d' },
    );

    expect(env.summary).toBe('gemini vs gemini 4 vs obscure (US·now 7-d): gemini latest 100/peak 100, gemini 4 latest 25/peak 25, obscure <5% of peak (scale compressed)');
    expect(env.meta.warnings).toEqual([
      'Scale compression: obscure <= 5% of gemini peak; compare similar-scale terms or calibrate individually via trends_snapshot',
    ]);
  });
});

describe('P6 / R3: ACTOR_CACHE_SCHEMA_VERSION = 5 and in-memory drift hint', () => {
  it('bumps ACTOR_CACHE_SCHEMA_VERSION to 5 and clarifies in-memory vs disk upgrade in describeActorRuntimeDrift', () => {
    expect(ACTOR_CACHE_SCHEMA_VERSION).toBe(5);
    const drift = describeActorRuntimeDrift(
      { version: '0.2.68', baselineCatalogRevision: BASELINE_CATALOG_REVISION },
      '0.2.67',
      BASELINE_CATALOG_REVISION,
      'actor-public',
    );
    expect(drift.status).toBe('plugin-behind');
    expect(drift.warning).toBe(
      'Running client v0.2.67 in memory is behind Apify Actor v0.2.68; upgrade or restart dsh to load the new version.',
    );
  });
});
