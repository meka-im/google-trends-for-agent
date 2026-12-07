import { queryTrends, type TrendsResponse } from './api.js';
import type { InterestOverTime } from './core.js';
import { resolveFilter, filterInput, type TrendsFilter } from './filter.js';
import { detectFreshSpike, isSparseShortWindow, settledNonGapPoints, SPARSE_SHORT_WINDOW_WARNING, summarizeInterest } from './gaps.js';
import { askTerm, isLowSample, LOW_SAMPLE_WARNING, SnapshotStore, type SnapshotValidation, type TermSnapshot } from './snapshot.js';
import { fetchTrending, type TrendingItem } from './trending.js';
import { anchorDailySearches, baselineScopeMismatch, defaultAnchorFor, findAnchor, type Baselines } from './traffic.js';
import { calibrateTraffic, nullTraffic, toCalibrationPoint, type TrafficEstimate } from './calibration.js';
export { detectFreshSpike } from './gaps.js';
export interface LeadInput { name: string; variants?: string[]; source?: string; url?: string; firstSeen?: string }
export function parseLeadInput(json: unknown): LeadInput[] {
  if (typeof json === 'string') { try { return parseLeadInput(JSON.parse(json)); } catch { return [{ name: json }]; } }
  if (Array.isArray(json)) return json.flatMap(x => typeof x === 'string' ? [{ name: x }] : parseLeadInput(x));
  if (!json || typeof json !== 'object') return [];
  const row = json as Record<string, unknown>;
  for (const field of ['leads', 'rows', 'keywords', 'table']) if (Array.isArray(row[field])) return parseLeadInput(row[field]);
  const name = row.name ?? row.term ?? row.keyword;
  return typeof name === 'string' && name.trim() ? [{ ...row, name } as unknown as LeadInput] : [];
}
export interface TermVerdict {
  term: string; input: LeadInput; filter: TrendsFilter; verdict: 'spiking' | 'rising' | 'steady' | 'flat' | 'no_data' | 'blocked'; freshSpike?: { ratio: number; baseline: number; recent: number; recheckAfterMin: number };
  confidence: 'high' | 'mid' | 'low'; reasons: string[]; interest: TermSnapshot['interest'];
  popular: TermSnapshot['popular']; rising: TermSnapshot['rising']; regions: TermSnapshot['regions'];
  /** `traffic` is searches/day (shared snapshot formula). */
  anchor: { term: string; dailySearches: number | null; ratio: number | null; band: 'high' | 'mid' | 'low' | null; traffic: TrafficEstimate; note: string; warning?: string };
  warnings?: string[];
  trendingNow?: TrendingItem; retryAfterSec?: number; snapshotId: string; fetchedAt: string; source: 'live' | 'cache'; exploreUrl: string;
}
export interface ValidateOptions {
  filter?: Partial<TrendsFilter>; anchor?: string | false; store?: SnapshotStore; maxAgeMin?: number; query?: typeof queryTrends;
  trending?: boolean; refresh?: 'if-stale' | 'never' | 'always'; concurrency?: 1; stopOnBlocked?: boolean; baselines?: Baselines; trendingFetch?: typeof fetchTrending;
}
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
/** Compare the settled final half with the earlier half. Daily rises must persist
 * through the third-from-last point; breakout evidence can independently qualify. */
export async function validateTerms(input: (string | LeadInput)[], opts: ValidateOptions = {}): Promise<TermVerdict[]> {
  if (opts.concurrency !== undefined && opts.concurrency !== 1) throw new Error('validation concurrency must be 1');
  const filter = resolveFilter(opts.filter), store = opts.store ?? new SnapshotStore(), query = opts.query ?? queryTrends;
  const geoLabel = filter.geo || 'Worldwide';
  const anchorTerm = opts.anchor === false ? '' : opts.anchor?.trim() || defaultAnchorFor(filter.time, opts.baselines, filter.geo);
  const scopeMismatch = anchorTerm ? baselineScopeMismatch(filter) : undefined;
  const calibration = findAnchor(opts.baselines, anchorTerm, filter.geo, filter);
  const daily = calibration ? anchorDailySearches(calibration) : null;
  const roundedDaily = daily === null ? null : Math.round(daily);
  const tolerance = daily === null ? null : calibration?.tolerance ?? .5;
  const noCalibrationNote = scopeMismatch
    ? `${scopeMismatch}; traffic fields are null`
    : `无法估 (no calibration for geo ${geoLabel}); traffic fields are null`;
  const scopeWarning = scopeMismatch ? `${scopeMismatch}; traffic fields are null` : undefined;
  const results: TermVerdict[] = []; let blocked = false;
  let blockError: NonNullable<TrendsResponse['error']> | undefined;
  type PendingValidation = { term: string; snapshot: TermSnapshot; anchor: TermVerdict['anchor']; row: TermVerdict };
  const pending: PendingValidation[] = [];
  const markBlocked = (entries: readonly PendingValidation[], error: NonNullable<TrendsResponse['error']>) => {
    for (const { anchor, row } of entries) {
      row.verdict = 'blocked';
      row.confidence = 'low';
      if (!row.reasons.includes(error.code)) row.reasons.push(error.code);
      anchor.note = error.message;
      if (error.retryAfterSec !== undefined) row.retryAfterSec = error.retryAfterSec;
      delete row.freshSpike;
    }
  };
  const trending = opts.trending ? await (opts.trendingFetch ?? fetchTrending)({ geo: filter.geo, hours: 24 }) : undefined;
  if (opts.stopOnBlocked !== false && ['BLOCKED', 'RATE_LIMITED'].includes(trending?.error?.code ?? '')) {
    blocked = true;
    blockError = trending!.error;
  }
  for (const lead of parseLeadInput(input)) {
    const term = lead.name;
    const answer = await askTerm(term, {
      filter,
      store,
      maxAgeMin: opts.maxAgeMin,
      refresh: blocked ? 'always' : opts.refresh,
      query: blocked
        ? async input => ({
            status: 'error',
            input,
            error: blockError ?? { code: 'BLOCKED', message: 'skipped after upstream block' },
            meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 0, durationMs: 0, warnings: [] },
          })
        : query,
    });
    const s = answer.snapshot, interest = summarizeInterest(s.interest.points, filter), settled = settledNonGapPoints(s.interest.points, filter), values = settled.map(p => p.value);
    const split = Math.ceil(values.length / 2), early = mean(values.slice(0, split)), tail = mean(values.slice(split));
    const ratio = early ? tail / early : tail > 0 ? Infinity : 0;
    const sparseShortWindow = isSparseShortWindow(s.interest.points, values, filter);
    const spike = sparseShortWindow ? undefined : detectFreshSpike(values, filter);
    let verdict: TermVerdict['verdict'] = 'flat';
    const reasons: string[] = [];
    let retryAfterSec: number | undefined;
    if (s.status === 'blocked') {
      verdict = 'blocked';
      reasons.push(s.error?.code ?? 'BLOCKED');
      if (s.error?.retryAfterSec !== undefined) retryAfterSec = s.error.retryAfterSec;
      blockError ??= s.error ?? { code: 'BLOCKED', message: 'skipped after upstream block' };
      if (opts.stopOnBlocked !== false) blocked = true;
    }
    else if (s.status === 'error' || s.status === 'no_data' || isLowSample(s) || !values.some(v => v > 0)) { verdict = 'no_data'; reasons.push(s.error?.message ?? (isLowSample(s) ? LOW_SAMPLE_WARNING : 'No settled search interest')); }
    else if (spike) { verdict = 'spiking'; reasons.push(`Fresh spike: last points avg ${spike.recent.toFixed(0)} vs earlier 24h avg ${spike.baseline.toFixed(1)} (${spike.ratio.toFixed(1)}×); recheck in ~${spike.recheckAfterMin} min`); }
    else if (values.length >= 2 && ratio >= 1.5 || s.rising.some(r => r.breakout)) { verdict = 'rising'; reasons.push(s.rising.some(r => r.breakout) ? 'Breakout related queries' : 'Settled tail mean >= 1.5 × earlier mean'); }
    else if (Math.max(...values) >= 10 && tail >= early) { verdict = 'steady'; reasons.push('Settled peak >= 10 with no decline'); }
    else reasons.push('Insufficient sustained rise or declining interest');
    const anchor: TermVerdict['anchor'] = {
      term: anchorTerm || 'none',
      dailySearches: roundedDaily,
      ratio: null,
      band: null,
      traffic: nullTraffic(),
      note: !anchorTerm ? 'Anchor disabled' : daily === null ? noCalibrationNote : 'Comparison unavailable',
      ...(scopeWarning ? { warning: scopeWarning } : {}),
    };
    const match = trending?.items.find(i => i.title.toLowerCase().includes(term.toLowerCase()) || i.query.toLowerCase().includes(term.toLowerCase()));
    if (s.stopError) {
      if (s.stopError.retryAfterSec !== undefined) retryAfterSec ??= s.stopError.retryAfterSec;
      blockError ??= s.stopError;
      if (opts.stopOnBlocked !== false) {
        blocked = true;
        anchor.note = s.stopError.message;
        if (!reasons.includes(s.stopError.code)) reasons.push(s.stopError.code);
      }
    }
    const rowWarnings = verdict !== 'blocked' && verdict !== 'no_data' && sparseShortWindow
      ? [SPARSE_SHORT_WINDOW_WARNING]
      : undefined;
    const cachedValidation = answer.source === 'cache' &&
      opts.refresh !== 'always' &&
      anchorTerm &&
      verdict !== 'blocked' &&
      verdict !== 'no_data' &&
      !blocked &&
      !s.stopError &&
      s.validation &&
      s.validation.anchorTerm.trim().toLowerCase() === anchorTerm.trim().toLowerCase() &&
      s.validation.dailySearches === roundedDaily &&
      s.validation.tolerance === tolerance &&
      s.validation.note !== 'Comparison unavailable'
      ? s.validation
      : undefined;
    if (cachedValidation) {
      anchor.ratio = cachedValidation.ratio;
      anchor.band = cachedValidation.band;
      anchor.traffic = cachedValidation.traffic;
      anchor.note = cachedValidation.note;
      const warning = cachedValidation.warning ?? scopeWarning;
      if (warning) anchor.warning = warning;
      else delete anchor.warning;
    }
    const row: TermVerdict = { term, input: lead, filter, verdict, ...(spike && verdict === 'spiking' ? { freshSpike: spike } : {}), confidence: verdict === 'spiking' ? 'mid' : verdict === 'blocked' || verdict === 'no_data' || values.length < 4 ? 'low' : values.length >= 12 ? 'high' : 'mid', reasons,
      interest: { ...s.interest, points: interest.points, latest: interest.latest, peak: interest.peak, settledLatest: interest.settledLatest }, popular: s.popular.slice(0, 5), rising: s.rising.slice(0, 5), regions: s.regions.slice(0, 5), anchor, ...(rowWarnings ? { warnings: rowWarnings } : {}), ...(match ? { trendingNow: match } : {}), ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      snapshotId: s.id, fetchedAt: s.fetchedAt, source: answer.source, exploreUrl: 'https://trends.google.com/trends/explore?' + new URLSearchParams({ q: term, geo: filter.geo, date: filter.time, cat: String(filter.category), gprop: filter.property }) };
    results.push(row);
    if (!cachedValidation && anchorTerm && verdict !== 'blocked' && verdict !== 'no_data' && !blocked && !s.stopError) pending.push({ term, snapshot: s, anchor, row });
  }
  if (blocked && blockError) markBlocked(pending, blockError);
  // One shared comparison per run: up to 4 terms + the anchor per Google request, so every
  // term in a batch is scaled against the same anchor curve.
  for (let i = 0; i < pending.length && !blocked; i += 4) {
    const batch = pending.slice(i, i + 4);
    // De-duplicate case-insensitively so a term that equals the anchor (e.g. gpts in a 7-day
    // window) is compared with itself instead of sending the same keyword twice.
    const queries: string[] = [];
    const slot = (t: string) => { const i = queries.findIndex(q => q.trim().toLowerCase() === t.trim().toLowerCase()); if (i >= 0) return i; queries.push(t); return queries.length - 1; };
    const termSlots = batch.map(b => slot(b.term)), anchorSlot = slot(anchorTerm);
    const comparison = await query({ queries, ...filterInput(filter), dataTypes: ['interestOverTime'] });
    if (['BLOCKED', 'RATE_LIMITED'].includes(comparison.error?.code ?? '')) {
      markBlocked(opts.stopOnBlocked !== false ? pending.slice(i) : batch, comparison.error!);
      if (opts.stopOnBlocked !== false) blocked = true;
      continue;
    }
    const timeline = (comparison.data?.interestOverTime as InterestOverTime)?.timeline ?? [];
    const anchorPoints = timeline.map(p => toCalibrationPoint(p, anchorSlot));
    for (const [j, b] of batch.entries()) {
      const anchor = b.anchor;
      if (comparison.status === 'error' || !timeline.length) continue;
      const termPoints = timeline.map(p => toCalibrationPoint(p, termSlots[j]));
      // Same pure calibration helper as trends_snapshot: gap-aware means over the full
      // shared-scale comparison, so the ratio and daily band are directly comparable.
      const c = calibrateTraffic(termPoints, anchorPoints, { filter, dailySearches: daily, tolerance });
      anchor.ratio = c.ratio;
      anchor.band = c.ratio === null ? null : c.ratio >= 1 ? 'high' : c.ratio >= .1 ? 'mid' : 'low';
      anchor.traffic = c.traffic;
      anchor.note = daily === null ? noCalibrationNote : c.note;
      if (c.warning) anchor.warning = c.warning;
      else if (scopeWarning) anchor.warning = scopeWarning;
      else delete anchor.warning;
      const validation: SnapshotValidation = {
        anchorTerm,
        dailySearches: anchor.dailySearches,
        tolerance,
        ratio: anchor.ratio,
        band: anchor.band,
        traffic: anchor.traffic,
        note: anchor.note,
        ...(anchor.warning ? { warning: anchor.warning } : {}),
      };
      await store.save({ ...b.snapshot, validation });
    }
  }
  return results;
}
