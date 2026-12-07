import { settledPoints, type TrendsFilter } from './filter.js';

/** A point whose value is missing/too low to be trusted as real search interest. */
export interface GapPoint { gap?: true }
export interface GapSummary<T extends { time: string; value: number }> {
  points: (T & GapPoint)[];
  gapCount: number;
  average: number | null;
  latest: number;
  settledLatest: number;
  peak: number;
}

/** Google sometimes emits isolated zero points between healthy values on low-sample
 * curves, or explicit `hasData: false` buckets. Mark every `hasData === false` point
 * as a gap when `filter` is omitted, on short hourly windows (`now *-H`), or when the
 * series is all zero (`first === -1`); on non-hourly windows (`now 1-d`, `now 7-d`,
 * `today *`, `all`) keep pre-launch leading zeros (`i < first`) as real zeroes and
 * only mark interior/trailing `hasData === false` (`i > first`). Also treat interior
 * zeros between the first and last nonzero point as gaps when >50% of all points are nonzero. */
export function detectGaps(
  points: readonly { value: number; hasData?: boolean }[],
  filter?: Pick<TrendsFilter, 'time'>,
): boolean[] {
  const shortHourly = Boolean(filter && /^now \d+-H$/.test(filter.time));
  const first = points.findIndex(p => p.value !== 0);
  const markAllHasDataFalse = !filter || shortHourly || first === -1;
  const flags = points.map((p, i) => p.hasData === false && (markAllHasDataFalse || i > first));
  if (!points.length || points.filter(p => p.value !== 0).length * 2 <= points.length) return flags;
  const last = points.length - 1 - [...points].reverse().findIndex(p => p.value !== 0);
  for (let i = first + 1; i < last; i++) {
    if (points[i].value === 0) flags[i] = true;
  }
  return flags;
}

/** Copy points and add `gap: true` to detected gaps; raw values are left untouched. */
export function markGaps<T extends { time: string; value: number; hasData?: boolean }>(
  points: readonly T[],
  filter?: Pick<TrendsFilter, 'time'>,
): (T & GapPoint)[] {
  const flags = detectGaps(points, filter);
  return points.map((point, i) => flags[i] ? { ...point, gap: true } : { ...point });
}

/** Settled points with gap points removed (used by verdict calculations). */
export function settledNonGapPoints<T extends { time: string; value: number; hasData?: boolean }>(points: readonly T[], filter: TrendsFilter): (T & GapPoint)[] {
  return settledPoints(markGaps(points, filter), filter).filter(point => !point.gap);
}

const avg = (xs: number[]) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length * 10) / 10 : null;
const mean = (xs: readonly number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const nonzeroCount = (xs: readonly number[]) => xs.filter(v => v > 0).length;

export const SPARSE_SHORT_WINDOW_WARNING = 'Sparse short-window sampling (>50% zero buckets); spike detection suppressed';

/** True when a non-empty numeric series has strictly < 50% nonzero entries. */
export const isSparseSeries = (xs: readonly number[]): boolean => xs.length > 0 && nonzeroCount(xs) * 2 < xs.length;

/** True when a short hourly window (`now *-H`) has < 50% nonzero settled buckets. */
export function isSparseShortWindow(
  points: readonly { time: string; value: number; hasData?: boolean }[],
  values: readonly number[],
  filter: Pick<TrendsFilter, 'time'>,
): boolean {
  if (!/^now \d+-H$/.test(filter.time)) return false;
  if (isSparseSeries(values)) return true;
  const settledRaw = settledPoints([...points], filter as TrendsFilter);
  return settledRaw.length > 0 && nonzeroCount(settledRaw.map(p => p.value)) * 2 < settledRaw.length;
}

/** Short windows only (now 1-d / 4-H / 1-H): the last 1-2 settled points jump well above
 * the rest of the window (>= 3× its mean and >= 20 absolute, and +15 over the mean).
 * Suppresses false spikes when the series or baseline has < 50% nonzero points, or ends on 0
 * with a sparse baseline. */
export function detectFreshSpike(
  values: readonly number[],
  filter: Pick<TrendsFilter, 'time'>,
): { ratio: number; baseline: number; recent: number; recheckAfterMin: number } | undefined {
  if (!/^now \d+-[dH]$/.test(filter.time) || /^now 7-d$/.test(filter.time) || values.length < 8) return;
  const baseline = values.slice(0, -2);
  if (isSparseSeries(values) || isSparseSeries(baseline)) return;
  if (values[values.length - 1] === 0 && nonzeroCount(baseline) * 2 <= baseline.length) return;
  const recentVals = values.slice(-2), base = mean(baseline), recent = Math.max(mean(recentVals), recentVals[recentVals.length - 1]);
  if (recent >= 20 && recent >= base + 15 && recent >= 3 * Math.max(base, 1)) {
    return { ratio: recent / Math.max(base, 1), baseline: base, recent, recheckAfterMin: 60 };
  }
}

/** Envelope-facing interest statistics. Gap points are excluded from every aggregate. */
export function summarizeInterest<T extends { time: string; value: number; hasData?: boolean }>(points: readonly T[], filter: TrendsFilter): GapSummary<T> {
  const marked = markGaps(points, filter);
  const kept = marked.filter(point => !point.gap);
  const settled = settledPoints(marked, filter).filter(point => !point.gap);
  return {
    points: marked,
    gapCount: marked.length - kept.length,
    average: avg(kept.map(point => point.value)),
    latest: kept.at(-1)?.value ?? 0,
    settledLatest: settled.at(-1)?.value ?? 0,
    peak: Math.max(0, ...kept.map(point => point.value)),
  };
}
