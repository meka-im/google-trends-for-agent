import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { queryTrends, type TrendsResponse } from './api.js';
import { isAbortError } from './transport.js';
import { renderTrafficChart, type TrafficChartPoint } from './chart.js';
import { filterInput, resolveFilter, settledPoints, type TrendsFilter } from './filter.js';
import { detectFreshSpike, isSparseShortWindow, markGaps, SPARSE_SHORT_WINDOW_WARNING } from './gaps.js';
import { gateLowSample, isLowSample, LOW_SAMPLE_WARNING, normalizeKeyword, SnapshotStore, type TermSnapshot } from './snapshot.js';
import { anchorDailySearches, baselineScopeMismatch, defaultAnchorFor, findAnchor, type Baselines } from './traffic.js';
import { calibrateTraffic, nullTraffic, round2, toCalibrationPoint } from './calibration.js';
import type { InterestOverTime, RelatedQueries } from './core.js';
import { resolveTimeZone } from './timezone.js';

export interface TrafficSnapshotOptions {
  filter?: Partial<TrendsFilter>;
  /** Explicit anchor override; when unset the region and window select the anchor. */
  anchor?: string;
  baselines?: Baselines;
  store?: SnapshotStore;
  maxAgeMin?: number;
  refresh?: 'if-stale' | 'never' | 'always';
  query?: typeof queryTrends;
  /** IANA time zone for chart labels; defaults to GTFA_TZ, then UTC. */
  timeZone?: string;
}
export interface TrafficSnapshotResult {
  snapshot: TermSnapshot;
  source: 'live' | 'cache';
  ageMin: number;
  /** Extra now 7-d snapshot when the primary window is not already now 7-d. */
  week?: TermSnapshot;
  /** Non-fatal failure of the extra 7-day fetch; the primary snapshot still succeeds. */
  weekError?: string;
}
export interface TrafficEnvelopeOptions {
  cached: boolean;
  ageMin: number;
  baselines?: Baselines;
  /** Directory for the inline SVG copies; null disables writing. Default `.gtfa/charts`. */
  chartDir?: string | null;
  /** Extra now 7-d snapshot; when omitted, a now 7-d primary is reused for chart7d. */
  week?: TermSnapshot;
  /** Non-fatal failure of the extra 7-day fetch (adds a warning). */
  weekError?: string;
  /** Explicit anchor used for the 7-day fetch; only needed when that snapshot is missing. */
  weekAnchor?: string;
  /** Embed inline SVG text (default false: chart/chart7d keep `svg: ""` and `path`). */
  svg?: boolean;
  /** IANA time zone for chart labels; defaults to GTFA_TZ, then UTC. */
  timeZone?: string;
}

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const chartZoneSlug = (timeZone: string) => {
  const base = timeZone.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'utc';
  const hash = createHash('sha1').update(timeZone).digest('hex').slice(0, 8);
  return `${base}-${hash}`;
};
const round = (n: number) => Math.round(n);
const compact = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : n >= 1000 ? `${(n / 1000).toFixed(n % 1000 ? 1 : 0)}k` : String(Math.round(n));
const shortTime = (time: string) => ({
  'now 1-H': '1h', 'now 4-H': '4h', 'now 1-d': '24h', 'now 7-d': '7d',
  'today 1-m': '1m', 'today 3-m': '3m', 'today 12-m': '12m', 'today 5-y': '5y', all: 'all',
} as Record<string, string>)[time] ?? time;
const errorNote = (e?: TrendsResponse['error']) => e ? { error: { code: e.code, message: e.message, ...(e.retryAfterSec !== undefined ? { retryAfterSec: e.retryAfterSec } : {}) } } : {};

/** Fetch the shared-scale term+anchor comparison and the term's related queries in one logical query. */
export async function snapshotTrafficTerm(term: string, opts: TrafficSnapshotOptions = {}): Promise<TermSnapshot> {
  resolveTimeZone(opts.timeZone);
  const filter = resolveFilter(opts.filter), query = opts.query ?? queryTrends, anchorTerm = opts.anchor?.trim() || defaultAnchorFor(filter.time, opts.baselines, filter.geo);
  const same = normalizeKeyword(term) === normalizeKeyword(anchorTerm);
  let r: TrendsResponse;
  try { r = await query({ queries: same ? [term] : [term, anchorTerm], ...filterInput(filter), dataTypes: ['interestOverTime', 'relatedQueries'] }); }
  catch (e) {
    if (isAbortError(e)) throw e;
    r = { status: 'error', input: term, error: { code: 'NETWORK_ERROR', message: String(e) }, meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 0, durationMs: 0, warnings: [] } };
  }
  const timeline = (r.data?.interestOverTime as InterestOverTime | undefined)?.timeline ?? [];
  const anchorIndex = same ? 0 : 1;
  const points = timeline.map(p => toCalibrationPoint(p, 0));
  const anchorPoints = timeline.map(p => toCalibrationPoint(p, anchorIndex));
  const byQuery = r.data?.relatedQueriesByQuery as { query: string; top: RelatedQueries['top'] | null; rising: RelatedQueries['rising'] | null }[] | undefined;
  const first = byQuery?.[0];
  const single = r.data?.relatedQueries as RelatedQueries | undefined;
  const related = { top: first?.top ?? single?.top ?? [], rising: first?.rising ?? single?.rising ?? [] };
  return gateLowSample({
    schema: 'term-snapshot/1', id: randomUUID(), term, filter, fetchedAt: r.meta.fetchedAt,
    status: ['BLOCKED', 'RATE_LIMITED'].includes(r.error?.code ?? '') ? 'blocked' : r.status === 'partial' ? 'partial' : r.status === 'error' ? 'error' : points.some(p => p.value > 0) ? 'ok' : 'no_data',
    ...(r.error ? { error: r.error } : {}),
    ...(r.meta.stopError ? { stopError: r.meta.stopError } : {}),
    ...(r.meta.warnings.length ? { warnings: [...r.meta.warnings] } : {}),
    interest: { points, latest: points.at(-1)?.value ?? 0, peak: Math.max(0, ...points.map(p => p.value)), settledLatest: settledPoints(points, filter).at(-1)?.value ?? 0 },
    anchor: { term: anchorTerm, points: anchorPoints },
    popular: related.top.map((p, i) => ({ rank: i + 1, query: p.query, value: p.value })),
    rising: related.rising.map((p, i) => ({ rank: i + 1, query: p.query, value: p.value, formattedValue: p.formattedValue, breakout: /breakout/i.test(p.formattedValue) })),
    regions: [],
  });
}

async function fetchOne(term: string, opts: TrafficSnapshotOptions, store: SnapshotStore, filter: TrendsFilter, anchorTerm: string): Promise<Omit<TrafficSnapshotResult, 'week' | 'weekError'>> {
  const old = (await store.history(term, filter, 1, anchorTerm))[0], age = old ? Math.max(0, (Date.now() - Date.parse(old.fetchedAt)) / 60000) : Infinity;
  if (old && (old.status === 'ok' || old.status === 'no_data') && (opts.refresh === 'never' || opts.refresh !== 'always' && age <= (opts.maxAgeMin ?? 360))) return { snapshot: gateLowSample({ ...old, term }), source: 'cache' as const, ageMin: age };
  if (opts.refresh === 'never') throw new Error('no cached snapshot');
  const snapshot = await snapshotTrafficTerm(term, { ...opts, filter, anchor: anchorTerm });
  await store.save(snapshot);
  return { snapshot, source: 'live' as const, ageMin: Math.max(0, (Date.now() - Date.parse(snapshot.fetchedAt)) / 60000) };
}

/** Cached snapshot fetch for trends_snapshot / CLI snapshot (same 360-minute default as ask).
 * Loads a now 7-d comparison after the primary unless the primary is blocked or already now 7-d. */
export async function fetchTrafficSnapshot(term: string, opts: TrafficSnapshotOptions = {}): Promise<TrafficSnapshotResult> {
  resolveTimeZone(opts.timeZone);
  const store = opts.store ?? new SnapshotStore(), filter = resolveFilter(opts.filter);
  const explicit = opts.anchor?.trim();
  const anchorTerm = explicit || defaultAnchorFor(filter.time, opts.baselines, filter.geo);
  const weekAnchor = explicit || defaultAnchorFor('now 7-d', opts.baselines, filter.geo);
  const result = await fetchOne(term, opts, store, filter, anchorTerm);
  if (filter.time === 'now 7-d') return { ...result, week: result.snapshot };
  if (result.snapshot.status === 'blocked' || result.snapshot.stopError) {
    const code = result.snapshot.error?.code ?? result.snapshot.stopError?.code ?? 'BLOCKED';
    return { ...result, weekError: `Primary window ${code}; 7-day window skipped` };
  }
  let weekError: string | undefined;
  try {
    const week = await fetchOne(term, opts, store, { ...filter, time: 'now 7-d' }, weekAnchor);
    return { ...result, week: week.snapshot };
  } catch (e) {
    if (isAbortError(e)) throw e;
    weekError = e instanceof Error ? e.message : String(e);
    return { ...result, weekError };
  }
}

/** Baseline block for a window that has no snapshot (e.g. the extra 7-day fetch failed). */
function baselineAnchor(term: string, filter: TrendsFilter, baselines?: Baselines) {
  const calibration = findAnchor(baselines, term, filter.geo, filter);
  const daily = calibration ? anchorDailySearches(calibration) : null;
  const scopeMismatch = baselineScopeMismatch(filter);
  return {
    term,
    dailySearches: daily === null ? null : round(daily),
    tolerance: daily === null ? null : calibration?.tolerance ?? .5,
    level: null,
    ratio: null,
    source: 'baseline' as const,
    note: scopeMismatch
      ? `${scopeMismatch}; traffic fields are null`
      : daily === null
        ? `No calibration for geo ${filter.geo || 'Worldwide'}; baseline only`
        : 'No now 7-d snapshot; baseline only',
  };
}

/** Calibrate one shared-scale snapshot into traffic, series points and an inline SVG. */
function calibrate(snap: TermSnapshot, opts: TrafficEnvelopeOptions) {
  const filter = snap.filter;
  const anchorTerm = snap.anchor?.term ?? defaultAnchorFor(filter.time, opts.baselines, filter.geo);
  const calibration = findAnchor(opts.baselines, anchorTerm, filter.geo, filter);
  const daily = calibration ? anchorDailySearches(calibration) : null;
  const tolerance = daily === null ? null : calibration?.tolerance ?? .5;
  const scopeMismatch = baselineScopeMismatch(filter);
  const scopeWarning = scopeMismatch ? `${scopeMismatch}; traffic fields are null` : undefined;
  const lowSample = isLowSample(snap);
  const c = calibrateTraffic(snap.interest.points, snap.anchor?.points ?? [], { filter, dailySearches: lowSample ? null : daily, tolerance });
  if (lowSample) { c.ratio = null; c.note = LOW_SAMPLE_WARNING; c.warning = LOW_SAMPLE_WARNING; }
  else if (daily === null) c.note = scopeMismatch ? `${scopeMismatch}; traffic fields are null` : `No calibration for geo ${filter.geo || 'Worldwide'}; traffic fields are null`;
  const anchor = {
    term: anchorTerm,
    dailySearches: daily === null ? null : round(daily),
    tolerance,
    level: c.anchorSampleCount ? round2(c.anchorLevel) : null,
    ratio: c.ratio,
    source: 'baseline' as const,
    note: c.note,
  };
  const chartPoints: TrafficChartPoint[] = c.termMarked.map((p, i) => ({ t: p.time, traffic: c.seriesTraffic[i], ...(p.gap ? { gap: true } : {}) }));
  const anchorChartPoints: TrafficChartPoint[] = c.anchorMarked.map((p, i) => ({ t: p.time, traffic: p.gap ? null : c.anchorTraffic[i], ...(p.gap ? { gap: true } : {}) }));
  const svg = renderTrafficChart({ term: snap.term, points: chartPoints, anchorPoints: anchorChartPoints, anchorTerm, ...(opts.timeZone !== undefined ? { timeZone: opts.timeZone } : {}) });
  return {
    filter, anchorTerm, daily, tolerance, termMarked: c.termMarked, anchorMarked: c.anchorMarked,
    anchorKept: c.anchorKept, anchorLevel: c.anchorLevel, kept: c.kept, factor: c.factor,
    trafficAverage: c.traffic.average, gapCount: c.traffic.gapCount, traffic: c.traffic, anchor,
    seriesTraffic: c.seriesTraffic, anchorTraffic: c.anchorTraffic, svg,
    ...(c.warning ? { warning: c.warning } : scopeWarning ? { warning: scopeWarning } : {}),
  };
}

export const VERDICT_RULE_VERSION = 2;
export const SHORT_HOURLY_WINDOW_NOTE = 'Minute-level short windows (now 1-H / now 4-H) frequently have sparse sampling gaps; prefer traffic7d (now 7-d) for reliable daily volume and trend baselines.';
export const RELATED_TABLES_NOTE = 'Related queries use intra-group relative scores (estDaily is null); call trends_compare(..., calibrate: true) for sub-term daily search estimates.';

export interface VerdictBasis {
  source: 'calibrated_traffic' | 'interest_score_only';
  settledPoints: number;
  gapPoints: number;
  gapRatio: number;
  calibrationStatus?: 'ok' | 'unavailable';
}

/** Format a compact cache freshness suffix when cached and at least 5 minutes old. */
export function formatCacheAgeSuffix(cached?: boolean, ageMin?: number): string {
  if (!cached || typeof ageMin !== 'number' || !Number.isFinite(ageMin) || ageMin < 5) return '';
  if (ageMin < 60) return `, cached ${Math.round(ageMin)}m ago`;
  return `, cached ${(Math.round((ageMin / 60) * 10) / 10).toFixed(1).replace(/\.0$/, '')}h ago`;
}

export function verdictFor(snap: TermSnapshot, traffic: { average?: number | null; settledLatest: number | null }): {
  label: 'blocked' | 'no_data' | 'rising' | 'spiking' | 'steady' | 'flat';
  confidence: 'low' | 'mid' | 'high';
  reasons: string[];
  prioritize: boolean;
  ruleVersion: number;
  basis: VerdictBasis;
  warnings?: string[];
} {
  const settledAll = settledPoints(markGaps(snap.interest.points, snap.filter), snap.filter);
  const settledCount = settledAll.length;
  const gapPoints = settledAll.filter(p => p.gap).length;
  const gapRatio = settledCount ? round2(gapPoints / settledCount) : 0;
  const basis: VerdictBasis = {
    source: typeof traffic.average === 'number' ? 'calibrated_traffic' : 'interest_score_only',
    settledPoints: settledCount,
    gapPoints,
    gapRatio,
  };
  const values = settledAll.filter(p => !p.gap).map(p => p.value);
  const reasons: string[] = [];
  if (snap.status === 'blocked') { reasons.push(snap.error?.code ?? 'BLOCKED'); return { label: 'blocked' as const, confidence: 'low' as const, reasons, prioritize: false, ruleVersion: VERDICT_RULE_VERSION, basis }; }
  if (snap.status === 'error' || snap.status === 'no_data' || isLowSample(snap) || !values.some(v => v > 0)) { reasons.push(snap.error?.message ?? (isLowSample(snap) ? LOW_SAMPLE_WARNING : 'No settled search interest')); return { label: 'no_data' as const, confidence: 'low' as const, reasons, prioritize: false, ruleVersion: VERDICT_RULE_VERSION, basis }; }
  if (snap.popular.length === 0 && snap.rising.length === 0 && gapRatio >= 0.5) {
    reasons.push('No related queries and >=50% settled sampling gaps');
    return {
      label: 'no_data' as const,
      confidence: 'low' as const,
      reasons,
      prioritize: false,
      ruleVersion: VERDICT_RULE_VERSION,
      basis,
    };
  }
  const sparseShortWindow = isSparseShortWindow(snap.interest.points, values, snap.filter);
  const shortHourly = /^now \d+-H$/.test(snap.filter.time);
  const zeroFraction = values.length ? values.filter(v => v === 0).length / values.length : 0;
  const trailingZero = values.length > 0 && (values.at(-1) === 0 || traffic.settledLatest === 0);
  const spike = sparseShortWindow || gapRatio >= 0.5 ? undefined : detectFreshSpike(values, snap.filter);
  let label: 'rising' | 'spiking' | 'steady' | 'flat' = 'flat';
  if (gapRatio >= 0.5) {
    label = 'flat';
    reasons.push('More than half of settled buckets are sampling gaps; trend verdict suppressed');
  } else if (spike) {
    label = 'spiking';
    reasons.push(`Fresh spike: last points avg ${spike.recent.toFixed(0)} vs earlier avg ${spike.baseline.toFixed(1)} (${spike.ratio.toFixed(1)}×); recheck in ~${spike.recheckAfterMin} min`);
  } else {
    const split = Math.ceil(values.length / 2), early = mean(values.slice(0, split)), tail = mean(values.slice(split));
    if (snap.rising.some(r => r.breakout)) { label = 'rising'; reasons.push('Breakout related queries'); }
    else if (values.length >= 2 && tail >= 1.5 * early) { label = 'rising'; reasons.push('Settled tail mean >= 1.5 × earlier mean'); }
    else if (early > 0 && tail <= .67 * early) { label = 'flat'; reasons.push('Settled tail mean <= 0.67 × earlier mean'); }
    else if (Math.max(...values) >= 10 && tail >= early) {
      if (trailingZero) { label = 'flat'; reasons.push('Latest settled bucket is 0; steady verdict suppressed'); }
      else { label = 'steady'; reasons.push('Settled peak >= 10 with no decline'); }
    }
    else reasons.push('Insufficient sustained rise or decline');
  }
  const baseConfidence: 'low' | 'mid' | 'high' = label === 'spiking' ? 'mid' : values.length >= 12 ? 'high' : values.length >= 4 ? 'mid' : 'low';
  const confidence: 'low' | 'mid' | 'high' = gapRatio >= 0.5 || trailingZero || sparseShortWindow || (shortHourly && zeroFraction >= 0.3) ? 'low' : baseConfidence;
  const warnings = sparseShortWindow || (trailingZero && shortHourly) ? [SPARSE_SHORT_WINDOW_WARNING] : undefined;
  return {
    label,
    confidence,
    reasons,
    prioritize: typeof traffic.settledLatest === 'number' && traffic.settledLatest >= 300,
    ruleVersion: VERDICT_RULE_VERSION,
    basis,
    ...(warnings ? { warnings } : {}),
  };
}

export function formatSnapshotSummary(
  term: string,
  status: string,
  filter: Pick<TrendsFilter, 'geo' | 'time'>,
  trafficAverage: number | null,
  anchorRatio: number | null,
  anchorTerm: string,
  verdictLabel: string,
  freshness?: { cached?: boolean; ageMin?: number },
) {
  const ok = ['ok', 'no_data', 'partial'].includes(status);
  if (!ok) return `${term}: ${status}`;
  const dailyLabel = trafficAverage === null ? 'no calibrated traffic' : `≈ ${compact(trafficAverage)} searches/day`;
  const ratioLabel = anchorRatio === null ? '' : `, ${anchorRatio}× ${anchorTerm}`;
  const ageLabel = formatCacheAgeSuffix(freshness?.cached, freshness?.ageMin);
  return `${term} ${dailyLabel} (${filter.geo}·${shortTime(filter.time)}${ageLabel})${ratioLabel}; ${verdictLabel}`;
}

/** Convert the shared-scale comparison into an agent-facing traffic envelope and write the SVG copies. */
export async function trafficSnapshotEnvelope(snap: TermSnapshot, opts: TrafficEnvelopeOptions) {
  snap = gateLowSample(snap);
  const warnings: string[] = [];
  const timeZone = resolveTimeZone(opts.timeZone);
  const chartOptions = { ...opts, timeZone };
  const zoneSlug = chartZoneSlug(timeZone);
  const primary = calibrate(snap, chartOptions);
  // Primary now 7-d is already the week curve: reuse it and avoid a duplicate upstream call.
  const weekSnap = snap.filter.time === 'now 7-d' ? snap : opts.week;
  const weekUsable = weekSnap === snap || Boolean(weekSnap && weekSnap.status !== 'error' && weekSnap.status !== 'blocked' && weekSnap.interest.points.length > 0);
  const week = weekSnap && weekUsable ? (weekSnap === snap ? primary : calibrate(weekSnap, chartOptions)) : undefined;
  const filter = snap.filter, anchorTerm = primary.anchorTerm, traffic = primary.traffic;
  // A blocked/rate-limited secondary window still means the upstream stopped us;
  // surface its code so one-off batches halt while keeping the primary data.
  const blockedWeek = weekSnap && weekSnap !== snap && ['BLOCKED', 'RATE_LIMITED'].includes(weekSnap.error?.code ?? '');
  // A partial primary snapshot (e.g. timeline OK, related queries 429) carries the upstream stop in
  // `stopError`; honor it like validate.ts so callers back off and calibration round 2 is skipped.
  const blockError = ['BLOCKED', 'RATE_LIMITED'].includes(snap.error?.code ?? '') ? snap.error : snap.stopError ?? (blockedWeek ? weekSnap.error : undefined);
  let status = blockError ? 'blocked' as const : snap.status;
  const error = blockError ?? snap.error;
  const geoLabel = filter.geo || 'Worldwide';
  const anchor7d = week ? week.anchor : baselineAnchor(opts.weekAnchor?.trim() || defaultAnchorFor('now 7-d', opts.baselines, filter.geo), filter, opts.baselines);
  if (primary.gapCount) warnings.push(`${primary.gapCount} low-sample gap point${primary.gapCount === 1 ? '' : 's'} in interest series (zero values between nonzero points) excluded from aggregates and verdict`);
  if (primary.daily === null) {
    const scopeMismatch = baselineScopeMismatch(filter);
    warnings.push(scopeMismatch ? `${scopeMismatch}; traffic fields are null` : `No anchor calibration for geo ${geoLabel}; traffic fields are null`);
  }
  else if (primary.warning) warnings.push(primary.warning);
  if (snap.warnings?.length) warnings.push(...snap.warnings);
  if (weekSnap && weekSnap !== snap) {
    if (weekSnap.status === 'error') warnings.push(`7-day window failed: ${weekSnap.error?.message ?? 'error'}`);
    else if (weekSnap.status === 'blocked') warnings.push(`7-day window blocked: ${weekSnap.error?.message ?? 'blocked'}`);
    if (weekSnap.warnings?.length) warnings.push(...weekSnap.warnings);
    if (week?.warning) warnings.push(`7-day ${week.warning}`);
  }
  if (opts.weekError) warnings.push(`7-day window unavailable: ${opts.weekError}`);
  else if (!weekSnap) warnings.push('7-day window unavailable: no now 7-d snapshot');
  const terms = {
    popular: snap.popular.map(r => ({ rank: r.rank, query: r.query, value: r.value, formattedValue: String(r.value), estDaily: null })),
    rising: snap.rising.map(r => {
      const formatted = r.formattedValue ?? (r.breakout ? 'Breakout' : `+${r.value}%`);
      return { rank: r.rank, query: r.query, value: r.value, formattedValue: formatted, breakout: r.breakout, estDaily: null };
    }),
    ...(snap.popular.length > 0 || snap.rising.length > 0 ? { note: RELATED_TABLES_NOTE } : {}),
  };
  const verdict = verdictFor(blockError ? { ...snap, status: 'blocked', error: blockError } : snap, traffic);
  const suppressUnreliableTraffic = verdict.label === 'no_data' || verdict.basis.gapRatio >= 0.5;
  const effectiveTraffic = suppressUnreliableTraffic ? nullTraffic(primary.gapCount) : traffic;
  const effectiveTrafficAverage = suppressUnreliableTraffic ? null : primary.trafficAverage;
  const effectiveAnchor = suppressUnreliableTraffic ? { ...primary.anchor, ratio: null } : primary.anchor;
  const effectiveSeriesTraffic = suppressUnreliableTraffic ? primary.seriesTraffic.map(() => null) : primary.seriesTraffic;
  if (suppressUnreliableTraffic) {
    verdict.basis.source = 'interest_score_only';
    verdict.prioritize = false;
    if (verdict.label === 'no_data' && status === 'ok') status = 'no_data';
  }
  let chartWarning = false;
  const writeChart = async (svg: string, id: string): Promise<{ path: string | null; reason?: string }> => {
    if (opts.chartDir === null) return { path: null, reason: 'chart output disabled (chartDir=null)' };
    try {
      const dir = opts.chartDir ?? '.gtfa/charts';
      const path = join(dir, `${id}-${zoneSlug}.svg`);
      await mkdir(dir, { recursive: true });
      await writeFile(path, svg);
      return { path };
    } catch (e) {
      if (!chartWarning) { warnings.push('chart file could not be written; chart.svg is empty unless svg=true'); chartWarning = true; }
      const detail = e instanceof Error ? e.message : String(e);
      return { path: null, reason: `chart write error: ${detail}` };
    }
  };
  const weekUnavailableReason = opts.weekError
    ? `7-day window unavailable: ${opts.weekError}`
    : weekSnap && weekSnap !== snap
      ? weekSnap.status === 'error'
        ? `7-day window failed: ${weekSnap.error?.message ?? 'error'}`
        : weekSnap.status === 'blocked'
          ? `7-day window blocked: ${weekSnap.error?.message ?? 'blocked'}`
          : '7-day window unavailable: empty 7-day interest series'
      : '7-day window unavailable: no now 7-d snapshot';
  const chartWrite = await writeChart(primary.svg, snap.id);
  const weekChartWrite = week
    ? (weekSnap === snap ? chartWrite : await writeChart(week.svg, weekSnap!.id))
    : { path: null, reason: weekUnavailableReason };
  const includeSvg = opts.svg === true;
  const chart = { svg: includeSvg ? primary.svg : '', path: chartWrite.path };
  const chart7d: { svg: string; path: string | null; reason?: string } = week
    ? {
        svg: includeSvg ? week.svg : '',
        path: weekChartWrite.path,
        ...(weekChartWrite.path === null ? { reason: weekChartWrite.reason ?? '7-day window unavailable' } : {}),
      }
    : { svg: '', path: null, reason: weekChartWrite.reason ?? '7-day window unavailable' };
  const effectiveAnchor7d = weekSnap === snap ? effectiveAnchor : anchor7d;
  const traffic7d = week ? (weekSnap === snap ? effectiveTraffic : week.traffic) : nullTraffic();
  const ok = ['ok', 'no_data', 'partial'].includes(status);
  const summary = formatSnapshotSummary(snap.term, status, filter, effectiveTrafficAverage, effectiveAnchor.ratio, anchorTerm, verdict.label, { cached: opts.cached, ageMin: opts.ageMin });
  return {
    ok, schemaVersion: 1 as const, status, term: snap.term, summary,
    filter: { geo: filter.geo, time: filter.time, category: filter.category, property: filter.property || 'web' },
    ...(/^now \d+-H$/.test(filter.time) ? { windowNote: SHORT_HOURLY_WINDOW_NOTE } : {}),
    anchor: effectiveAnchor, anchor7d: effectiveAnchor7d, traffic: effectiveTraffic,
    series: {
      points: primary.termMarked.map((p, i) => ({ t: p.time, score: p.value, traffic: effectiveSeriesTraffic[i], ...(p.gap ? { gap: true } : {}) })),
      anchorPoints: primary.anchorMarked.map(p => ({ t: p.time, score: p.value })),
    },
    chart,
    chart7d, traffic7d,
    tables: terms,
    verdict,
    ...errorNote(error),
    meta: {
      cached: opts.cached, ageMin: Math.round(opts.ageMin * 10) / 10, fetchedAt: snap.fetchedAt, snapshotId: snap.id,
      exploreUrl: 'https://trends.google.com/trends/explore?' + new URLSearchParams({ q: snap.term, geo: filter.geo, date: filter.time, cat: String(filter.category), gprop: filter.property || 'web' }),
      ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}),
    },
  };
}

/** Failure envelope used by the CLI/MCP wrapper for unexpected (non-upstream) errors. */
export function trafficSnapshotError(term: string, message: string, filter: Partial<TrendsFilter> = {}) {
  let f: Pick<TrendsFilter, 'geo' | 'time'>;
  try {
    f = resolveFilter(filter);
  } catch {
    f = {
      geo: (filter.geo ?? 'US').trim().toUpperCase(),
      time: filter.time ?? 'now 7-d',
    };
  }
  return {
    ok: false as const, schemaVersion: 1 as const, status: 'error' as const,
    error: { code: 'INVALID_INPUT' as const, message },
    meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 0, durationMs: 0, warnings: [] as string[], term, filter: { geo: f.geo, time: f.time } },
  };
}
