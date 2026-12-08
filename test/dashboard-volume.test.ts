import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { estimateBatch, recoverComparisonCurves } from '../src/dashboard-batch.js';
import { calibratedComparison } from '../src/dashboard-comparison.js';
import { estimateRequest } from '../src/dashboard-estimate.js';
import { singleVolume } from '../src/dashboard-single.js';
import { calibratedSnapshot, volumeFilter, volumeReferences } from '../src/dashboard-volume.js';
import { baselinesForActor, parseBaselines } from '../src/traffic.js';
import { createTools } from '../src/tools.js';
import type { Transport } from '../src/transport.js';
import type { QueryRecord, SavedQuery } from '../src/query-history-types.js';

describe('on-demand batch calibration', () => {
  const terms = ['One', 'Two', 'Three', 'Four', 'Five'];
  const dates = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 9, i + 1)).toISOString());
  const points = (value: number) => dates.map(t => ({ t, value }));
  const saved = {
    record: { terms, geo: 'US', time: 'today 1-m' },
    result: { series: terms.map(keyword => ({ keyword, points: points(40) })) },
  } as SavedQuery;

  it('infers the fifth term from the original comparison with one paid request', async () => {
    const compare = vi.fn(async (keywords: string[]) => ({ ok: true, series: keywords.map(keyword => ({ keyword, points: points(40) })) }));
    const state = await estimateBatch(saved, { geo: 'US' }, 'request', compare, async () => {}, async () => null);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare.mock.calls[0]![0]).toHaveLength(5);
    expect(state.series.every(row => row.traffic.average === 14000)).toBe(true);
    expect(state.series.filter(row => row.via)).toHaveLength(1);
  });

  it('rechecks weak terms, preserves dense low-score curves, and recovers older comparisons', async () => {
    const compare = vi.fn(async (keywords: string[]) => ({ ok: true, series: keywords.map(keyword => ({ keyword, points: points(keyword === 'Five' ? 0 : 40) })) }));
    const state = await estimateBatch(saved, { geo: 'US' }, 'request', compare, async () => {}, async () => null);
    expect(compare.mock.calls[1]![0]).toEqual(['Five', 'psi to bar']);
    expect(state.series.find(row => row.keyword === 'Five')).toMatchObject({ reason: 'samples', traffic: { average: null } });

    const scores = terms.slice(0, 2).map((keyword, i) => ({ keyword, points: dates.map((t, n) => ({ t, value: i ? 2 + (n % 2) : 50 })) }));
    const input = { ...saved, record: { ...saved.record, tool: 'trends_compare' as const, terms: ['One', 'Two'] }, result: { series: scores } };
    const dense = await estimateBatch(input, { geo: 'US' }, 'id', async keywords => ({
      ok: true, series: keywords.map(keyword => scores.find(s => s.keyword === keyword) ?? { keyword, points: points(25) }),
    }), async () => {}, async () => null);
    const weak = dense.series.find(s => s.keyword === 'Two')!;
    expect(weak.traffic.average).toBe(1400);
    weak.traffic.average = null; weak.points = []; weak.reason = 'samples'; delete weak.anchor;
    recoverComparisonCurves({ ...input, result: { ...input.result, batchVolume: dense } });
    expect(dense.series.find(s => s.keyword === 'Two')).toMatchObject({ via: 'One', traffic: { average: 1400 } });
  });

  it('never invents sample evidence on upstream errors and allows manual retry', async () => {
    const one = { ...saved, record: { ...saved.record, terms: ['One'] } };
    const compare = vi.fn(async (keywords: string[]) => ({ ok: true, series: keywords.map(keyword => ({ keyword, points: points(40) })) } as Record<string, unknown>));
    for (const code of ['NETWORK_ERROR', 'RATE_LIMITED', 'BLOCKED'] as const) {
      compare.mockResolvedValueOnce({ ok: false, meta: { actorRunId: 'one' }, error: { code } });
      const failed = await estimateBatch(one, { geo: 'US' }, `req-${code}`, compare, async () => {}, async () => null);
      expect(failed).toMatchObject({ complete: false, error: code, series: [] });
    }
    const recovered = await estimateBatch(one, { geo: 'US' }, 'manual-retry', compare, async () => {}, async () => null);
    expect(recovered.series[0]?.traffic.average).toBe(14000);
    expect(recovered.complete).toBe(true);
  });

  it('calibrates million-scale head terms in 2 rounds instead of 3 and small terms in 1 round', async () => {
    const head = {
      record: { terms: ['ChatGPT', 'Claude', 'Gemini'], geo: 'US', time: 'now 7-d' },
      result: {
        series: [
          { keyword: 'ChatGPT', points: points(71) },
          { keyword: 'Claude', points: points(24) },
          { keyword: 'Gemini', points: points(34) },
        ],
      },
    } as SavedQuery;
    const volumes: Record<string, number> = {
      ChatGPT: 2_100_000, Claude: 720_000, Gemini: 1_000_000,
      'kph to mph': 5_100, 'tic tac toe': 14_000, clock: 390_000, instagram: 1_600_000, gmail: 2_400_000,
    };
    const compare = vi.fn(async (keywords: string[]) => {
      const peak = Math.max(...keywords.map(k => volumes[k] ?? 1000));
      return {
        ok: true,
        series: keywords.map(keyword => ({
          keyword,
          points: points(Math.round(100 * (volumes[keyword] ?? 1000) / peak)),
        })),
      };
    });
    const state = await estimateBatch(head, { geo: 'US' }, 'head-terms', compare, async () => {}, async () => null);
    expect(state.complete).toBe(true);
    expect(state.rounds.map(r => r.anchor)).toEqual(['tic tac toe', 'clock']);
    expect(state.series.find(s => s.keyword === 'ChatGPT')?.traffic.average).toBeGreaterThan(1_500_000);
    expect(state.series.find(s => s.keyword === 'Gemini')?.traffic.average).toBeGreaterThan(700_000);
    expect(state.series.find(s => s.keyword === 'Claude')?.traffic.average).toBeGreaterThan(500_000);

    // Small/mid terms (e.g. 1,500–25,000/day) calibrate in a single round via tic tac toe (14,000).
    const small = {
      record: { terms: ['Alpha', 'Beta'], geo: 'US', time: 'now 7-d' },
      result: { series: [{ keyword: 'Alpha', points: points(6) }, { keyword: 'Beta', points: points(100) }] },
    } as SavedQuery;
    const smallVolumes: Record<string, number> = { Alpha: 1_500, Beta: 25_000, 'tic tac toe': 14_000 };
    const smallCompare = vi.fn(async (keywords: string[]) => {
      const peak = Math.max(...keywords.map(k => smallVolumes[k] ?? 1000));
      return { ok: true, series: keywords.map(keyword => ({ keyword, points: points(Math.round(100 * (smallVolumes[keyword] ?? 1000) / peak)) })) };
    });
    const smallState = await estimateBatch(small, { geo: 'US' }, 'small-terms', smallCompare, async () => {}, async () => null);
    expect(smallState.rounds.map(r => r.anchor)).toEqual(['tic tac toe']);
    expect(smallState.series.find(s => s.keyword === 'Alpha')?.traffic.average).toBe(1500);
    expect(smallState.series.find(s => s.keyword === 'Beta')?.traffic.average).toBe(25000);
  });

  it('re-projects legacy cached batch volumes onto the current display curve including trailing breakout days', async () => {
    const breakoutDates = Array.from({ length: 31 }, (_, i) => new Date(Date.UTC(2026, 10, 1 + i)).toISOString());
    const displayPoints = breakoutDates.map((t, i) => ({ t, value: i === 29 ? 55 : i === 30 ? 100 : 12 }));
    const current = {
      record: { terms: ['Grok Build'], geo: 'US', time: 'today 1-m' },
      result: { interest: { points: displayPoints } },
    } as SavedQuery;
    // Simulate a v0.2.53 history entry whose batchVolume.points stopped at day 29 with distorted values.
    const legacyPrevious = {
      record: { terms: ['Grok Build'], geo: 'US', time: 'today 1-m' },
      result: {
        interest: { points: displayPoints },
        batchVolume: {
          requestId: 'old',
          complete: true,
          rounds: [],
          runs: [],
          series: [{
            keyword: 'Grok Build',
            anchor: { term: 'kph to mph', dailySearches: 5100, tolerance: 0.5 },
            traffic: { unit: 'searches/day', average: 450, latest: 340, settledLatest: 340, peak: 880, low: 225, high: 675, gapCount: 0 },
            points: breakoutDates.slice(0, 29).map((t, i) => ({ t, value: i === 3 ? 880 : 340 })),
          }],
        },
      },
    } as SavedQuery;
    const compare = vi.fn();
    const out = await estimateBatch(current, { geo: 'US' }, 'req-reuse', compare, async () => {}, async () => legacyPrevious);
    expect(compare).not.toHaveBeenCalled();
    const series = out.series[0]!;
    expect(series.reused).toBe(true);
    expect(series.points).toHaveLength(31);
    expect(series.points.at(-2)?.value).toBe(2063);
    expect(series.points.at(-1)?.value).toBe(3750);
    expect(series.traffic).toMatchObject({ average: 450, settledLatest: 450, latest: 3750, peak: 3750 });
  });

  it('calibrates saved GPT/claude/gemini today 3-m curves when rolling window shifts forward by 1 day', async () => {
    const savedDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 3 + i)).toISOString());
    const rolledDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 4 + i)).toISOString());
    expect(savedDates[0]).toBe('2026-09-03T00:00:00.000Z');
    expect(savedDates.at(-1)).toBe('2026-12-03T00:00:00.000Z');
    expect(rolledDates[0]).toBe('2026-09-04T00:00:00.000Z');
    expect(rolledDates.at(-1)).toBe('2026-12-04T00:00:00.000Z');

    const savedQuery = {
      record: { terms: ['GPT', 'claude', 'gemini'], geo: 'US', time: 'today 3-m' },
      result: {
        series: [
          { keyword: 'GPT', points: savedDates.map(t => ({ t, value: 77 })) },
          { keyword: 'claude', points: savedDates.map(t => ({ t, value: 48 })) },
          { keyword: 'gemini', points: savedDates.map(t => ({ t, value: 73 })) },
        ],
      },
    } as SavedQuery;

    const compare = vi.fn(async (keywords: string[], meta?: { round: number; anchor: string }) => {
      if (meta?.round === 1) {
        return {
          ok: true,
          series: keywords.map(keyword => ({
            keyword,
            points: rolledDates.map((t, idx) => ({
              t,
              value: keyword === 'GPT' ? 77 : keyword === 'gemini' ? 73 : keyword === 'claude' ? 48 : idx % 2 === 0 ? 3 : 1,
            })),
          })),
        };
      }
      return {
        ok: true,
        series: keywords.map(keyword => ({
          keyword,
          points: rolledDates.map(t => ({
            t,
            value: keyword === 'GPT' ? 56 : keyword === 'gemini' ? 54 : keyword === 'claude' ? 35 : 84,
          })),
        })),
      };
    });

    const state = await estimateBatch(savedQuery, { geo: 'US' }, 'gpt-rolled', compare, async () => {}, async () => null);
    expect(state.complete).toBe(true);
    expect(state.rounds.map(r => r.anchor)).toEqual(['tic tac toe', 'clock']);
    for (const [keyword, expectedAvg] of [['GPT', 260_000], ['gemini', 250_714], ['claude', 162_500]] as const) {
      const reading = state.series.find(s => s.keyword === keyword)!;
      expect(reading.anchor?.term).toBe('clock');
      expect(reading.reason).not.toBe('samples');
      expect(reading.traffic.average).toBe(expectedAvg);
      expect(reading.points.map(p => p.t)).toEqual(rolledDates);
    }
  });

  it('skips cross-window via inference for 5 terms and calibrates the 5th term directly in round 2 (unpinned and pinned)', async () => {
    const savedDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 3 + i)).toISOString());
    const rolledDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 4 + i)).toISOString());
    const fiveTerms = ['TermA', 'TermB', 'TermC', 'TermD', 'TermE'];
    const fiveSaved = {
      record: { terms: fiveTerms, geo: 'US', time: 'today 3-m' },
      result: {
        series: fiveTerms.map((keyword, idx) => ({
          keyword,
          points: savedDates.map((t, i) => ({ t, value: i < idx ? 0 : 80 - idx * 5 })),
        })),
      },
    } as SavedQuery;

    // Unpinned: TermB (2nd highest quality) is omitted from R1, skips via on rolled window, and calibrates directly in R2.
    const unpinnedCompare = vi.fn(async (keywords: string[], meta?: { round: number; anchor: string }) => {
      const volumes: Record<string, number> = {
        TermA: 2660, TermB: 2660, TermC: 2660, TermD: 2660, TermE: 2660,
        'tic tac toe': 14_000, 'psi to bar': 3800,
      };
      const peak = Math.max(...keywords.map(k => volumes[k] ?? 1000));
      return {
        ok: true,
        meta: { round: meta?.round },
        series: keywords.map(keyword => ({
          keyword,
          points: rolledDates.map(t => ({ t, value: Math.round(100 * (volumes[keyword] ?? 1000) / peak) })),
        })),
      };
    });
    const unpinned = await estimateBatch(fiveSaved, { geo: 'US' }, 'five-unpinned', unpinnedCompare, async () => {}, async () => null);
    expect(unpinned.complete).toBe(true);
    expect(unpinned.rounds).toHaveLength(2);
    expect(unpinned.rounds[1]!.targets).toEqual(['TermB']);
    expect(unpinned.series.every(s => !s.via)).toBe(true);
    for (const term of fiveTerms) {
      const row = unpinned.series.find(s => s.keyword === term)!;
      expect(row.traffic.average).toBe(2660);
      expect(row.points.map(p => p.t)).toEqual(rolledDates);
    }

    // Pinned (anchor: 'sudoku'): R1 calibrates 4 terms, skips via, and R2 calibrates TermB against pinned 'sudoku'.
    const pinnedCompare = vi.fn(async (keywords: string[]) => ({
      ok: true,
      series: keywords.map(keyword => ({
        keyword,
        points: rolledDates.map(t => ({ t, value: keyword === 'sudoku' ? 93 : 25 })),
      })),
    }));
    const pinned = await estimateBatch(fiveSaved, { geo: 'US', anchor: 'sudoku' }, 'five-pinned', pinnedCompare, async () => {}, async () => null);
    expect(pinned.complete).toBe(true);
    expect(pinned.rounds.map(r => r.anchor)).toEqual(['sudoku', 'sudoku']);
    expect(pinned.rounds[1]!.targets).toEqual(['TermB']);
    expect(pinned.series.every(s => !s.via && s.anchor?.term === 'sudoku')).toBe(true);
    for (const term of fiveTerms) {
      const row = pinned.series.find(s => s.keyword === term)!;
      expect(row.traffic.average).toBe(25_000);
      expect(row.points.map(p => p.t)).toEqual(rolledDates);
    }
  });
});

describe('single-keyword automatic calibration', () => {
  const real = JSON.parse(readFileSync(new URL('./fixtures/single-jensen-us-month.json', import.meta.url), 'utf8'));
  const points = (values: number[]) => values.map((score, i) => ({ t: new Date(Date.parse(real.start) + i * 86400000).toISOString(), score }));
  const snapshot = (target: number[], reference: number[], anchor = 'tic tac toe') => ({
    ok: true, status: 'ok', series: { points: points(target), anchorPoints: points(reference) }, anchor: { term: anchor },
  });
  const input = { term: 'Jensen', geo: 'US', time: 'today 1-m' };
  const constant = (x: number) => Array(32).fill(x);

  it('uses observed signal to select second-round references and recovers archived estimate', async () => {
    const execute = vi.fn().mockResolvedValueOnce(snapshot(real.first.points, real.first.anchorPoints))
      // The archived second round measured Jensen against 'youtube music' and 'instagram'. The 2026-12-08
      // ladder asks for other references, so replay the archived curves positionally under the requested terms.
      .mockImplementationOnce(async (_name: string, args: { keywords: string[] }) => ({
        ok: true, series: Object.values(real.second).map((values, index) => ({
          keyword: args.keywords[index],
          points: points(values as number[]).map(({ t, score }) => ({ t, value: score })),
        })),
      }));
    const output = await singleVolume(input, { geo: 'US' }, null, execute, vi.fn());
    expect(execute.mock.calls.map(call => call[1].anchor ?? call[1].keywords)).toEqual([
      'tic tac toe', ['Jensen', 'sudoku', 'clock'],
    ]);
    expect(output.calibration).toMatchObject({ status: 'ok', series: [{ anchor: { term: 'clock' }, traffic: { average: 102712 } }] });
  });

  it('stops after a usable first sample, avoids uninformative retries, and respects pinned anchors', async () => {
    const good = vi.fn().mockResolvedValue(snapshot(constant(10), constant(60)));
    const ok = await singleVolume(input, { geo: 'US' }, null, good, vi.fn());
    expect(good).toHaveBeenCalledTimes(1);
    expect(ok.calibration).toMatchObject({ status: 'ok', series: [{ traffic: { average: 2333 } }] });

    for (const first of [snapshot(constant(0), constant(0)), snapshot(constant(8), []), { ok: false, status: 'blocked' }]) {
      const exec = vi.fn().mockResolvedValue(first);
      await singleVolume(input, { geo: 'US' }, null, exec, vi.fn());
      expect(exec).toHaveBeenCalledOnce();
    }

    const pinned = vi.fn().mockResolvedValue(snapshot(constant(0), constant(75), 'sudoku'));
    await singleVolume({ ...input, anchor: 'sudoku' }, { geo: 'US' }, null, pinned, vi.fn());
    expect(pinned).toHaveBeenCalledExactlyOnceWith('trends_snapshot', { ...input, anchor: 'sudoku', points: true });
  });

  it.each([[0, 60, ['psi to bar', 'kph to mph']], [60, 0, ['gmail', 'amazon']]] as const)(
    'changes scale for scores %i and %i and surfaces retry errors',
    async (a, b, anchors) => {
      const execute = vi.fn().mockResolvedValueOnce(snapshot(constant(a), constant(b))).mockResolvedValueOnce({ ok: false, error: { code: 'RATE_LIMITED' } });
      const output = await singleVolume(input, { geo: 'US' }, null, execute, vi.fn());
      expect(execute.mock.calls[1][1].keywords).toEqual(['Jensen', ...anchors]);
      expect(output).toMatchObject({ ok: true, calibration: { retryError: 'RATE_LIMITED' } });
    },
  );

  it('allows singleVolume and trends_snapshot round-2 retries when rolling window shifts forward by 1 day', async () => {
    const savedDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 3 + i)).toISOString());
    const rolledDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 4 + i)).toISOString());
    const r1Snapshot = {
      ok: true,
      status: 'ok',
      series: {
        points: savedDates.map(t => ({ t, score: 77 })),
        anchorPoints: savedDates.map(t => ({ t, score: 1 })),
      },
      anchor: { term: 'tic tac toe' },
    };
    const r2Compare = (cached: boolean) => ({
      ok: true,
      meta: { cached },
      series: [
        { keyword: 'GPT', points: rolledDates.map(t => ({ t, value: 25 })) },
        { keyword: 'instagram', points: rolledDates.map(t => ({ t, value: 37 })) },
        { keyword: 'gmail', points: rolledDates.map(t => ({ t, value: 100 })) },
      ],
    });

    // Fresh R2 with 1-day rolled window succeeds without WINDOW_MISMATCH.
    const freshExec = vi.fn().mockResolvedValueOnce(r1Snapshot).mockResolvedValueOnce(r2Compare(false));
    const singleOut = await singleVolume({ term: 'GPT', geo: 'US', time: 'today 3-m' }, { geo: 'US' }, null, freshExec, vi.fn());
    expect(freshExec).toHaveBeenCalledTimes(2);
    expect(singleOut.calibration).toMatchObject({ status: 'ok', retryError: undefined, series: [{ anchor: { term: 'instagram' } }] });

    // Cached R2 with mismatched window still triggers fresh: true once, then succeeds on rolled window.
    const cachedExec = vi.fn()
      .mockResolvedValueOnce(r1Snapshot)
      .mockResolvedValueOnce(r2Compare(true))
      .mockResolvedValueOnce(r2Compare(false));
    const cachedOut = await singleVolume({ term: 'GPT', geo: 'US', time: 'today 3-m' }, { geo: 'US' }, null, cachedExec, vi.fn());
    expect(cachedExec).toHaveBeenCalledTimes(3);
    expect(cachedExec.mock.calls[2]![1]).toMatchObject({ fresh: true });
    expect(cachedOut.calibration).toMatchObject({ status: 'ok', retryError: undefined, series: [{ anchor: { term: 'instagram' } }] });

    // trends_snapshot (src/tools.ts) multi-tier retry also succeeds when R2 rolls forward by 1 day.
    const tempDirs: string[] = [];
    try {
      const snapDir = mkdtempSync(join(tmpdir(), 'gtfa-snap-roll-'));
      tempDirs.push(snapDir);
      let lastKeywords: string[] = [];
      const transport: Transport = async req => {
        if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=x; Path=/' }, body: '' };
        const url = new URL(req.url);
        if (url.pathname.endsWith('/explore')) {
          const parsed = JSON.parse(url.searchParams.get('req') ?? '{}') as { comparisonItem?: Array<{ keyword: string }> };
          const items = parsed.comparisonItem ?? [];
          lastKeywords = items.map(item => item.keyword);
          const isR2 = lastKeywords.some(k => k.toLowerCase() === 'instagram');
          const timeRange = isR2 ? '2026-09-04 2026-12-04' : '2026-09-03 2026-12-03';
          return {
            status: 200,
            headers: {},
            body: `)]}'\n${JSON.stringify({
              widgets: [
                {
                  id: 'TIMESERIES',
                  token: isR2 ? 'tok-r2' : 'tok-r1',
                  request: {
                    time: timeRange,
                    resolution: 'DAY',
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
                      time: timeRange,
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
          const isR2 = lastKeywords.some(k => k.toLowerCase() === 'instagram');
          const dates = isR2 ? rolledDates : savedDates;
          const points = dates.map((iso, index) => {
            const values = lastKeywords.map((keyword, slot) => {
              if (!isR2) return slot === 0 ? 77 : 8;
              if (slot === 0) return 56;
              if (keyword.toLowerCase() === 'instagram') return 84;
              return 17;
            });
            return {
              time: String(Math.floor(Date.parse(iso) / 1000)),
              formattedTime: iso.slice(0, 10),
              formattedAxisTime: iso.slice(5, 10),
              value: values,
              hasData: values.map(() => true),
              formattedValue: values.map(String),
              isPartial: index >= dates.length - 2,
            };
          });
          return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { timelineData: points } })}` };
        }
        if (url.pathname.endsWith('/relatedsearches')) {
          return { status: 200, headers: {}, body: `)]}',\n${JSON.stringify({ default: { rankedList: [{ rankedKeyword: [] }, { rankedKeyword: [] }] } })}` };
        }
        throw new Error(`Unexpected request: ${req.url}`);
      };
      const snapshotTool = createTools({ transport, minIntervalMs: 0, snapshotDir: snapDir, chartDir: null })
        .find(t => t.name === 'trends_snapshot')!;
      const toolOut = await snapshotTool.execute({ term: 'GPT', geo: 'US', time: 'today 3-m' });
      expect(toolOut.ok).toBe(true);
      expect(toolOut.calibration).toMatchObject({ status: 'ok' });
      expect((toolOut.calibration as { retryError?: string }).retryError).toBeUndefined();
      expect((toolOut.anchor as { term: string }).term).toBe('instagram');
      expect((toolOut.traffic as { average: number | null }).average).toBeGreaterThan(500_000);
    } finally {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('one-batch dashboard comparison', () => {
  function source(anchorValue?: number, scores: Record<string, number> = {}) {
    const anchors: Record<string, number> = {
      'psi to bar': 15, 'kph to mph': 11, 'tic tac toe': 30, 'oz to ml': 35, 'word search': 100, sudoku: 38, instagram: 70, gpts: 8,
    };
    return vi.fn(async (input: Record<string, unknown>) => ({
      ok: true, status: 'ok', filter: { geo: input.geo ?? 'US', time: input.time ?? 'now 1-d' },
      series: (input.keywords as string[]).map(keyword => {
        const anchor = anchors[keyword.toLowerCase()];
        const value = scores[keyword] ?? (anchor === undefined ? keyword === 'Alpha' ? 40 : 60 : anchorValue ?? anchor);
        return { keyword, average: value, latest: value, peak: value, points: Array.from({ length: 24 }, (_, index) => ({ t: new Date(Date.UTC(2026, 10, 1, index)).toISOString(), value })) };
      }),
      meta: { actorRunId: 'one-run', fetchedAt: '2026-11-02T00:00:00Z' },
    }));
  }

  it('selects the nearest usable reference per term and handles strong/weak suppression and spread', async () => {
    const searches: Record<string, number> = {
      Alpha: 2400, Beta: 12000, 'kph to mph': 5100, 'tic tac toe': 14000, 'word search': 40000,
    };
    const execute = vi.fn(async (input: Record<string, unknown>) => {
      const terms = input.keywords as string[];
      const peak = Math.max(...terms.map(term => searches[term]!));
      return source(undefined, Object.fromEntries(terms.map(term => [term, Math.round(100 * searches[term]! / peak)])))(input);
    });
    const result = await calibratedComparison({ keywords: ['Alpha', 'Beta'], time: 'now 1-d' }, { geo: 'US' }, execute, vi.fn());
    expect(execute).toHaveBeenCalledOnce();
    expect(result.calibration.series.map(row => row.anchor?.term)).toEqual(['kph to mph', 'tic tac toe']);
    expect(result.calibration.series.map(row => row.traffic.average)).toEqual([2354, 12000]);

    const suppressed = await calibratedComparison({ keywords: ['DSH', 'GTA 6'] }, { geo: 'US', anchor: 'instagram' },
      source(undefined, { DSH: 0, 'GTA 6': 100, 'oz to ml': 0, sudoku: 2, instagram: 50 }), () => {});
    expect(suppressed.calibration.series.map(row => [row.keyword, row.anchor?.term, row.traffic.average])).toEqual([
      ['DSH', undefined, null], ['GTA 6', 'instagram', 3200000],
    ]);

    const spread = await calibratedComparison({ keywords: ['Alpha', 'Beta'] }, { geo: 'US' },
      source(undefined, { 'word search': 0, 'tic tac toe': 20, 'kph to mph': 60 }), () => {});
    expect(spread.calibration.series[0]).toMatchObject({ reason: 'disagreement', traffic: { average: null }, range: { low: 3400, high: 28000 } });
  });

  it('guides follow-up estimates, handles daily-only anchors, and calibrates sustained low single snapshots', async () => {
    const keywords = ['Alpha', 'Beta'], time = 'today 1-m', geo = 'US';
    const result = await calibratedComparison({ keywords, time, geo }, { geo },
      source(undefined, { Alpha: 0, Beta: 14, 'tic tac toe': 2, 'kph to mph': 1, 'psi to bar': 0 }), () => {});
    const record: QueryRecord = {
      id: 'first-batch', tool: 'trends_compare', terms: keywords, source: 'manual', egress: 'actor-own',
      geo, time, status: 'ok', cached: false, createdAt: '2026-11-02T00:00:00Z', fetchedAt: null,
      durationMs: 100, actorRunId: 'one-run', costUsd: null, errorCode: null,
    };
    expect(estimateRequest({ record, result }, 'Beta', { geo })?.references.map(a => a.term)).toEqual(['sudoku', 'oz to ml']);
    expect(estimateRequest({ record, result }, 'Alpha', { geo })?.references.map(a => a.term)).toEqual(['psi to bar', 'kph to mph']);

    const daily = source(undefined, { Alpha: 15 });
    const dailyRes = await calibratedComparison({ keywords, time }, { geo, anchor: 'psi to bar' }, daily, () => {});
    expect(dailyRes.calibration.series[0]).toMatchObject({ anchor: { term: 'psi to bar' }, traffic: { average: 3800 } });
    const hourly = source();
    await calibratedComparison({ keywords, time: 'now 7-d' }, { geo, anchor: 'psi to bar' }, hourly, () => {});
    expect(hourly.mock.calls[0]![0].keywords).toEqual(['Alpha', 'Beta', 'tic tac toe', 'kph to mph', 'word search']);

    const pts = Array.from({ length: 32 }, (_, i) => ({ t: new Date(Date.UTC(2026, 9, 19 + i)).toISOString(), score: 5 }));
    expect(calibratedSnapshot({ ok: true, anchor: { term: 'sudoku' }, series: { points: pts, anchorPoints: pts.map(p => ({ ...p, score: 93 })) } },
      { term: 'Alpha', geo, time }, { geo })).toMatchObject({ calibration: { status: 'ok', series: [{ traffic: { average: 5000, peak: 5000 } }] } });

    // Trailing unsettled breakout days (last 2 days on today 1-m) stay visible in points & peak
    // while settled average and settledLatest remain unbiased.
    const breakout = Array.from({ length: 31 }, (_, i) => ({
      t: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(),
      score: i === 29 ? 55 : i === 30 ? 100 : 12,
    }));
    const anchorPts = breakout.map(p => ({ t: p.t, score: 40 }));
    const snapped = calibratedSnapshot(
      { ok: true, anchor: { term: 'kph to mph' }, series: { points: breakout, anchorPoints: anchorPts } },
      { term: 'Grok Build', geo, time },
      { geo },
    ) as { calibration: { series: { traffic: { average: number; settledLatest: number; latest: number; peak: number }; points: { t: string; value: number | null }[] }[] } };
    const est = snapped.calibration.series[0]!;
    expect(est.traffic).toMatchObject({ average: 1530, settledLatest: 1530, latest: 12750, peak: 12750 });
    expect(est.points).toHaveLength(31);
    expect(est.points.at(-2)?.value).toBe(7013);
    expect(est.points.at(-1)?.value).toBe(12750);
  });

  it('enforces 5-slot capacity, unsupported regions, user overrides, and upstream blocking', async () => {
    const five = await calibratedComparison({ keywords: ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'] }, { geo: 'US' }, source(), () => {});
    expect(five.calibration.reasonCode).toBe('capacity');

    const withAnchor = await calibratedComparison({ keywords: ['Alpha', 'Beta', 'Gamma', 'Delta', 'sudoku'], time: 'today 1-m' }, { geo: 'US' }, source(), () => {});
    expect(withAnchor.calibration.anchor.term).toBe('sudoku');
    expect(withAnchor.calibration.series.at(-1)!.traffic.average).toBe(93000);

    const unsupported = await calibratedComparison({ keywords: ['Alpha', 'Beta'], geo: 'IN' }, { geo: 'US' }, source(), () => {});
    expect(unsupported.calibration.reasonCode).toBe('baseline');

    const custom = await calibratedComparison({ keywords: ['Alpha', 'Beta'], geo: ' ca ' }, {
      geo: 'US', anchor: 'sudoku', baselines: { version: 2, anchors: [{ term: 'sudoku', geo: 'CA', dailySearches: 10000, tolerance: 0.25 }] },
    }, source(20), () => {});
    expect(custom.calibration.series[0]!.traffic).toMatchObject({ average: 20000, low: 15000, high: 25000 });

    const blocked = await calibratedComparison({ keywords: ['Alpha', 'Beta'] }, { geo: 'US' },
      vi.fn(async () => ({ ok: false, status: 'blocked', error: { code: 'RATE_LIMITED', retryAfterSec: 600 }, series: [] })), () => {});
    expect(blocked).toMatchObject({ ok: false, status: 'blocked', error: { code: 'RATE_LIMITED', retryAfterSec: 600 } });
  });

  it('prevents dailyOnly leakage and synthetic windowAnchors locking in baselinesForActor, trims whitespace anchor, and matches pinned terms case-insensitively on batch reuse', async () => {
    const actorBaselines = parseBaselines(JSON.parse(JSON.stringify(baselinesForActor('US'))));
    const refs7d = volumeReferences(volumeFilter('US', 'now 7-d'), { geo: 'US', baselines: actorBaselines });
    expect(refs7d.pinned).toBeUndefined();
    expect(refs7d.available[0]).toMatchObject({ term: 'kph to mph', dailySearches: 5100 });
    expect(refs7d.available.some(a => a.term === 'psi to bar')).toBe(false);

    const refs1m = volumeReferences(volumeFilter('US', 'today 1-m'), { geo: 'US', baselines: actorBaselines });
    expect(refs1m.pinned).toBeUndefined();
    expect(refs1m.available[0]).toMatchObject({ term: 'psi to bar', dailySearches: 3800 });

    const explicitShort = baselinesForActor('CA', parseBaselines({
      version: 2,
      anchors: [{ term: 'stopwatch', geo: 'CA', dailySearches: 160000 }],
      windowAnchors: { short: 'stopwatch' },
    }));
    expect(volumeReferences(volumeFilter('CA', 'now 1-d'), { geo: 'CA', baselines: explicitShort }).pinned).toBe('stopwatch');
    expect(volumeReferences(volumeFilter('CA', 'now 7-d'), { geo: 'CA', baselines: explicitShort }).pinned).toBeUndefined();

    const whitespacePin = volumeReferences(volumeFilter('US', 'now 7-d'), { geo: 'US', anchor: '   ' });
    expect(whitespacePin.pinned).toBeUndefined();

    const reuseDates = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 9, 1 + i)).toISOString());
    const current = {
      record: { terms: ['Alpha'], geo: 'US', time: 'today 1-m' },
      result: { series: [{ keyword: 'Alpha', points: reuseDates.map(t => ({ t, value: 50 })) }] },
    } as SavedQuery;
    const prior = {
      record: { terms: ['Alpha'], geo: 'US', time: 'today 1-m' },
      result: {
        series: [{ keyword: 'Alpha', points: reuseDates.map(t => ({ t, value: 50 })) }],
        batchVolume: {
          requestId: 'prior',
          complete: true,
          rounds: [],
          runs: [],
          series: [{
            keyword: 'Alpha',
            anchor: { term: 'sudoku', dailySearches: 93000, tolerance: 0.5 },
            traffic: { unit: 'searches/day', average: 46500, latest: 46500, settledLatest: 46500, peak: 46500, low: 23250, high: 69750, gapCount: 0 },
            points: reuseDates.map(t => ({ t, value: 46500 })),
          }],
        },
      },
    } as SavedQuery;
    const compare = vi.fn();
    const reused = await estimateBatch(current, { geo: 'US', anchor: ' Sudoku ' }, 'case-reuse', compare, async () => {}, async () => prior);
    expect(compare).not.toHaveBeenCalled();
    expect(reused.series[0]).toMatchObject({ keyword: 'Alpha', reused: true, anchor: { term: 'sudoku' } });
  });
});
