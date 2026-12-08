import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BASELINE_CATALOG_REVISION, automaticAnchorFor } from '../src/baseline-catalog.js';
import { estimateBatch } from '../src/dashboard-batch.js';
import type { SavedQuery } from '../src/query-history-types.js';
import { MEKA_BASELINES, MEKA_BASELINE_VERSION, mekaAnchorsFor, mekaDefaultAnchor, parseMekaBaselinesJson, setActiveMekaBaselines } from '../src/dsh-baselines.js';
import type { BatchResult } from '../src/batch-types.js';
import { calibratedCompareSummary, createTools } from '../src/tools.js';
import type { Transport } from '../src/transport.js';

/**
 * CI guard for the 2026-12-08 single-scale ladder: the bundled catalog must equal the
 * measured index 1:1, keep every pre-ladder anchor, and stay internally consistent
 * (implied searches/day of any two anchors in one region within 20%).
 */
interface FixtureAnchor {
  term: string; dailySearches: number; scale90: number; isNew: boolean;
  oldDailySearches: number | null; pointCount7d: number; nonzero7d: number;
}
interface Fixture { version: string; regions: { geo: string; anchors: FixtureAnchor[] }[] }

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/ladder-2026-12-08.json', import.meta.url)), 'utf8')) as Fixture;

/** The 59 anchors shipped through 2026-11-19; every one must survive the ladder rebuild. */
const PRE_LADDER_TERMS: Record<string, string[]> = {
  "": ["inches to yards","psi to bar","word search","feet to meters","stopwatch","sudoku","netflix","tiktok","instagram","youtube"],
  "US": ["psi to bar","kph to mph","oz to ml","word search","sudoku","youtube music","instagram","gmail","amazon"],
  "CA": ["psi to kpa","inches to mm","km to miles","sudoku","speed test","instagram","amazon"],
  "GB": ["inches to feet","word search","miles to km","crossword solver","solitaire","calculator","facebook","youtube"],
  "DE": ["zoll in mm","fahrenheit in celsius","cm in zoll","Kreuzworträtsel","Sudoku","speedtest","google maps","youtube"],
  "FR": ["cm en pouces","synonymes","taux de change","mots fléchés","sudoku","solitaire","instagram","facebook","youtube"],
  "JP": ["目覚まし","囲碁","時刻","テトリス","タイマー","電卓","翻訳","youtube"],
};
const NEW_TERMS = [['', 'crossword'], ['US', 'tic tac toe'], ['US', 'clock'], ['GB', 'speed test'], ['JP', '脳トレ']];
const REGION_COUNTS: Record<string, number> = { '': 11, US: 11, CA: 7, GB: 9, DE: 8, FR: 9, JP: 9 };
const MAX_REGION_SPREAD = 1.2;

const key = (geo: string, term: string) => `${geo}\u0000${term}`;
const fixtureRows = fixture.regions.flatMap(region => region.anchors.map(anchor => ({ geo: region.geo, ...anchor })));
const dailyOnlyFor = (anchor: FixtureAnchor) => !(anchor.pointCount7d > 0) || anchor.nonzero7d / anchor.pointCount7d < 0.8;

afterEach(() => setActiveMekaBaselines(null));

describe('bundled ladder baselines', () => {
  it('ships the 2026-12-08 revision with 64 anchors and the per-region counts', () => {
    expect(fixture.version).toBe('2026-12-08');
    expect(MEKA_BASELINE_VERSION).toBe(fixture.version);
    expect(BASELINE_CATALOG_REVISION).toBe(fixture.version);
    expect(MEKA_BASELINES).toHaveLength(64);
    for (const [geo, count] of Object.entries(REGION_COUNTS)) {
      expect(MEKA_BASELINES.filter(anchor => anchor.geo === geo), `region "${geo}"`).toHaveLength(count);
    }
  });

  it('keeps 100% of the 59 pre-ladder anchors and adds exactly the 5 new ones', () => {
    const bundled = new Set(MEKA_BASELINES.map(anchor => key(anchor.geo, anchor.term)));
    const old = Object.entries(PRE_LADDER_TERMS).flatMap(([geo, terms]) => terms.map(term => key(geo, term)));
    expect(old).toHaveLength(59);
    for (const entry of old) expect(bundled.has(entry), entry.replace('\u0000', '/')).toBe(true);
    const added = MEKA_BASELINES.filter(anchor => !old.includes(key(anchor.geo, anchor.term)));
    expect(added.map(anchor => key(anchor.geo, anchor.term)).sort()).toEqual(NEW_TERMS.map(([geo, term]) => key(geo!, term!)).sort());
    expect(new Set(fixtureRows.filter(row => row.isNew).map(row => key(row.geo, row.term)))).toEqual(new Set(added.map(anchor => key(anchor.geo, anchor.term))));
  });

  it('matches the measured index 1:1 in order, daily searches and dailyOnly flags', () => {
    expect(MEKA_BASELINES.map(anchor => [anchor.geo, anchor.term, anchor.dailySearches, anchor.dailyOnly]))
      .toEqual(fixtureRows.map(row => [row.geo, row.term, row.dailySearches, dailyOnlyFor(row)]));
    expect(MEKA_BASELINES.filter(anchor => anchor.dailyOnly).map(anchor => key(anchor.geo, anchor.term)).sort()).toEqual(
      [['US', 'psi to bar'], ['CA', 'psi to kpa'], ['GB', 'word search'], ['DE', 'zoll in mm'], ['FR', 'taux de change']]
        .map(([geo, term]) => key(geo!, term!)).sort());
  });

  it('sorts every region by strictly increasing dailySearches without duplicate terms', () => {
    for (const geo of Object.keys(REGION_COUNTS)) {
      const rows = MEKA_BASELINES.filter(anchor => anchor.geo === geo);
      for (let i = 1; i < rows.length; i++) {
        expect(rows[i]!.dailySearches, `${geo || 'WW'} ${rows[i - 1]!.term} -> ${rows[i]!.term}`).toBeGreaterThan(rows[i - 1]!.dailySearches);
      }
      expect(new Set(rows.map(row => row.term)).size).toBe(rows.length);
    }
  });

  it('rebuilds the same catalog through the published-index parser', () => {
    const parsed = parseMekaBaselinesJson({
      schemaVersion: 1, version: fixture.version,
      regions: fixture.regions.map(region => ({
        geo: region.geo,
        anchors: region.anchors.map(anchor => ({
          term: anchor.term, dailySearches: anchor.dailySearches,
          validation: { '7d': { pointCount: anchor.pointCount7d, nonzeroPoints: anchor.nonzero7d } },
        })),
      })),
    });
    expect(parsed.anchors).toEqual(MEKA_BASELINES);
  });

  it('keeps each region internally consistent within 20% on the measured 90d chain', () => {
    for (const region of fixture.regions) {
      const implied = region.anchors.map(anchor => ({ term: anchor.term, unit: anchor.dailySearches / anchor.scale90 }));
      const spread = Math.max(...implied.map(row => row.unit)) / Math.min(...implied.map(row => row.unit));
      expect(spread, `${region.geo || 'WW'} implied searches/day spread`).toBeLessThanOrEqual(MAX_REGION_SPREAD);
      // Pairwise form of the same gate, so a failure names the offending pair.
      for (const a of implied) for (const b of implied) {
        expect(a.unit / b.unit, `${region.geo || 'WW'}: ${a.term} vs ${b.term}`).toBeLessThanOrEqual(MAX_REGION_SPREAD);
      }
    }
  });

  it('picks the middle anchor of the ladder as the regional default', () => {
    expect(automaticAnchorFor('now 7-d', '')).toBe('sudoku');
    expect(automaticAnchorFor('now 7-d', 'US')).toBe('sudoku');
    expect(automaticAnchorFor('now 7-d', 'CA')).toBe('sudoku');
    expect(mekaDefaultAnchor('GB')?.term).toBe('solitaire');
    expect(mekaDefaultAnchor('JP')?.term).toBe('タイマー');
    expect(mekaDefaultAnchor('DE')?.term).toBe('Kreuzworträtsel');
    expect(mekaDefaultAnchor('FR')?.term).toBe('mots fléchés');
    // hourly 7-day windows skip the five dailyOnly anchors.
    expect(mekaAnchorsFor('US', 'now 7-d').map(anchor => anchor.term)).not.toContain('psi to bar');
    expect(mekaAnchorsFor('US', 'today 3-m').map(anchor => anchor.term)).toContain('psi to bar');
  });
});

describe('trends_compare calibrate summary attribution', () => {
  const batch = (series: BatchResult['series']): BatchResult => ({ requestId: 'r', rounds: [], series, complete: true, runs: [] });
  const reading = (keyword: string, average: number | null, extra: Record<string, unknown> = {}) => ({
    keyword, points: [], traffic: { average, low: null, high: null, latest: null, settledLatest: null, peak: null, gapCount: 0 }, ...extra,
  }) as unknown as BatchResult['series'][number];
  const anchor = (term: string) => ({ term, dailySearches: 93000, tolerance: 0.5 });
  const base = 'gemini 4 vs claude (US·now 7-d): gemini 4 latest 20/peak 30, claude latest 10/peak 12';

  it('appends calibrated searches/day and the anchor name per keyword', () => {
    const out = calibratedCompareSummary(base, ['gemini 4', 'claude'], batch([
      reading('gemini 4', 91_156, { anchor: anchor('sudoku') }),
      reading('claude', 5_700, { anchor: anchor('word search'), via: 'gemini 4' }),
    ]));
    expect(out.startsWith(`${base}; calibrated (${BASELINE_CATALOG_REVISION}): `)).toBe(true);
    expect(out).toContain('gemini 4 ≈ 91.2k/d (via sudoku)');
    expect(out).toContain('claude ≈ 5.7k/d (via word search through gemini 4)');
  });

  it('formats millions, reports below-floor readings and omits unavailable keywords', () => {
    const out = calibratedCompareSummary(base, ['gemini 4', 'claude', 'ghost'], batch([
      reading('gemini 4', 1_240_000, { anchor: anchor('crossword') }),
      reading('claude', null, { below: 3800, anchor: anchor('psi to bar') }),
      reading('ghost', null),
    ]));
    expect(out).toContain('gemini 4 ≈ 1.24M/d (via crossword)');
    expect(out).toContain('claude < 3.8k/d (via psi to bar)');
    expect(out).not.toContain('ghost');
    expect(calibratedCompareSummary(base, ['ghost'], batch([reading('ghost', null)]))).toBe(base);
  });

  it('attributes the active synced catalog revision, not the bundled one', async () => {
    setActiveMekaBaselines({ source: 'synced', version: '2099-01-01-synced', syncedAt: '2099-01-01T00:00:00.000Z', anchors: MEKA_BASELINES });
    const out = calibratedCompareSummary(base, ['gemini 4'], batch([reading('gemini 4', 91_156, { anchor: anchor('sudoku') })]));
    expect(out).toContain('calibrated (2099-01-01-synced): ');
    expect(out).not.toContain(`calibrated (${BASELINE_CATALOG_REVISION})`);
    const saved = { record: { terms: [], geo: 'US', time: 'today 1-m' }, result: { series: [] } } as unknown as SavedQuery;
    const state = await estimateBatch(saved, { geo: 'US' }, 'synced', async () => ({ ok: true, series: [] }), async () => {}, async () => null);
    expect(state.baselineCatalogRevision).toBe('2099-01-01-synced');
    setActiveMekaBaselines(null);
    const bundled = await estimateBatch(saved, { geo: 'US' }, 'bundled', async () => ({ ok: true, series: [] }), async () => {}, async () => null);
    expect(bundled.baselineCatalogRevision).toBe(BASELINE_CATALOG_REVISION);
  });

  const start = Date.UTC(2026, 10, 12, 0, 0, 0);
  function transport(): Transport {
    let lastCount = 1;
    return async req => {
      if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=x; Path=/' }, body: '' };
      const url = new URL(req.url);
      if (url.pathname.endsWith('/explore')) {
        const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as { comparisonItem?: Array<{ keyword: string }> };
        const items = parsed.comparisonItem ?? [];
        lastCount = Math.max(1, items.length);
        return {
          status: 200, headers: {},
          body: `)]}'\n${JSON.stringify({ widgets: [{ id: 'TIMESERIES', token: 'tok', request: {
            time: '2026-11-12 2026-11-19', resolution: 'HOUR', locale: 'en-US',
            requestOptions: { property: '', backend: 'IZG', category: 0 },
            comparisonItem: items.map(item => ({ geo: { country: 'US' }, complexKeywordsRestriction: { keyword: [{ type: 'BROAD', value: item.keyword }] } })),
          } }] })}`,
        };
      }
      if (url.pathname.endsWith('/multiline')) {
        const points = Array.from({ length: 12 }, (_, index) => ({
          time: String(Math.floor((start + index * 3_600_000) / 1000)),
          formattedTime: `Nov 12 ${index}:00`, formattedAxisTime: `${index}:00`,
          value: Array.from({ length: lastCount }, (_, slot) => slot === 0 ? 50 : 25),
          hasData: Array.from({ length: lastCount }, () => true),
          formattedValue: Array.from({ length: lastCount }, (_, slot) => slot === 0 ? '50' : '25'),
          isPartial: index === 11,
        }));
        return { status: 200, headers: {}, body: `)]}'\n${JSON.stringify({ default: { timelineData: points } })}` };
      }
      throw new Error(`Unexpected request: ${req.url}`);
    };
  }

  it('names the anchor and calibrated volume only when calibrate is true', async () => {
    const compare = createTools({ transport: transport(), minIntervalMs: 0 }).find(tool => tool.name === 'trends_compare')!;
    const plain = await compare.execute({ keywords: ['chatgpt'], geo: 'US', time: 'now 7-d' }) as Record<string, any>;
    expect(plain.batchVolume).toBeUndefined();
    expect(plain.summary).toBe('chatgpt (US·now 7-d): chatgpt latest 50/peak 50');
    expect(plain.summary).not.toMatch(/calibrated|≈|\/d\b|via /);

    const calibrated = await compare.execute({ keywords: ['chatgpt'], geo: 'US', time: 'now 7-d', calibrate: true }) as Record<string, any>;
    expect(calibrated.ok).toBe(true);
    expect(calibrated.batchVolume.complete).toBe(true);
    const reading = calibrated.batchVolume.series[0];
    expect(calibrated.summary.startsWith(`${plain.summary}; calibrated (${BASELINE_CATALOG_REVISION}): chatgpt ≈ `)).toBe(true);
    expect(calibrated.summary).toMatch(/chatgpt ≈ [\d.]+[kM]?\/d \(via /);
    expect(calibrated.summary).toContain(`(via ${reading.anchor.term})`);
    expect(mekaAnchorsFor('US').map(row => row.term)).toContain(reading.anchor.term);
  });
});
