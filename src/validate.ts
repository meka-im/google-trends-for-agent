import { queryTrends, type TrendsResponse } from './api.js';
import type { InterestOverTime } from './core.js';
import { resolveFilter, filterInput, type TrendsFilter } from './filter.js';
import { detectFreshSpike, settledNonGapPoints, summarizeInterest } from './gaps.js';
import { askTerm, SnapshotStore, type SnapshotValidation, type TermSnapshot } from './snapshot.js';
import { fetchTrending, type TrendingItem } from './trending.js';
import { anchorDailySearches, baselineScopeMismatch, defaultAnchorFor, findAnchor, type Baselines } from './traffic.js';
import { calibrateTraffic, nullTraffic, toCalibrationPoint, type TrafficEstimate } from './calibration.js';
import { verdictFor, type VerdictBasis } from './trends-snapshot.js';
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
  ruleVersion: number;
  basis: VerdictBasis;
  warnings?: string[];
  trendingNow?: TrendingItem; retryAfterSec?: number; snapshotId: string; fetchedAt: string; source: 'live' | 'cache'; exploreUrl: string;
}
export interface ValidateOptions {
  filter?: Partial<TrendsFilter>; anchor?: string | false; store?: SnapshotStore; maxAgeMin?: number; query?: typeof queryTrends;
  trending?: boolean; refresh?: 'if-stale' | 'never' | 'always'; concurrency?: 1; stopOnBlocked?: boolean; baselines?: Baselines; trendingFetch?: typeof fetchTrending;
}
function finalizeVerdictCalibration(row: TermVerdict) {
  if (row.verdict === 'blocked') {
    row.anchor.ratio = null;
    row.anchor.band = null;
    row.anchor.traffic = nullTraffic(row.anchor.traffic.gapCount);
    row.basis.source = 'interest_score_only';
    row.basis.calibrationStatus = 'unavailable';
    row.confidence = 'low';
    delete row.freshSpike;
    return;
  }
  if (row.verdict === 'no_data' || row.basis.gapRatio >= 0.5 || row.anchor.ratio === null || row.anchor.ratio <= 0) {
    row.anchor.ratio = null;
    row.anchor.band = null;
    row.anchor.traffic = nullTraffic(row.anchor.traffic.gapCount);
    row.basis.source = 'interest_score_only';
    row.basis.calibrationStatus = 'unavailable';
    row.confidence = 'low';
    return;
  }
  const hasCalibratedTraffic = typeof row.anchor.traffic.average === 'number';
  row.basis.source = hasCalibratedTraffic ? 'calibrated_traffic' : 'interest_score_only';
  row.basis.calibrationStatus = hasCalibratedTraffic ? 'ok' : 'unavailable';
  if (row.basis.calibrationStatus === 'unavailable' && row.confidence === 'high') {
    row.confidence = 'mid';
  }
}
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
    const baseVerdict = verdictFor(s, { average: null, settledLatest: interest.settledLatest });
    const verdict = baseVerdict.label;
    const reasons = [...baseVerdict.reasons];
    const basis: VerdictBasis = { ...baseVerdict.basis };
    const ruleVersion = baseVerdict.ruleVersion;
    const spike = verdict === 'spiking' ? detectFreshSpike(values, filter) : undefined;
    let retryAfterSec: number | undefined;
    if (s.status === 'blocked') {
      if (s.error?.retryAfterSec !== undefined) retryAfterSec = s.error.retryAfterSec;
      blockError ??= s.error ?? { code: 'BLOCKED', message: 'skipped after upstream block' };
      if (opts.stopOnBlocked !== false) blocked = true;
    }
    const anchor: TermVerdict['anchor'] = {
      term: anchorTerm || 'none',
      dailySearches: roundedDaily,
      ratio: null,
      band: null,
      traffic: nullTraffic(interest.gapCount),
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
    const rowWarnings = baseVerdict.warnings?.length ? [...baseVerdict.warnings] : undefined;
    const eligibleForCalibration = anchorTerm && verdict !== 'blocked' && verdict !== 'no_data' && basis.gapRatio < 0.5 && !blocked && !s.stopError;
    const cachedValidation = answer.source === 'cache' &&
      opts.refresh !== 'always' &&
      eligibleForCalibration &&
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
    const row: TermVerdict = { term, input: lead, filter, verdict, ...(spike ? { freshSpike: spike } : {}), confidence: baseVerdict.confidence, reasons,
      interest: { ...s.interest, points: interest.points, latest: interest.latest, peak: interest.peak, settledLatest: interest.settledLatest }, popular: s.popular.slice(0, 5), rising: s.rising.slice(0, 5), regions: s.regions.slice(0, 5), anchor,
      ruleVersion, basis,
      ...(rowWarnings ? { warnings: rowWarnings } : {}), ...(match ? { trendingNow: match } : {}), ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      snapshotId: s.id, fetchedAt: s.fetchedAt, source: answer.source, exploreUrl: 'https://trends.google.com/trends/explore?' + new URLSearchParams({ q: term, geo: filter.geo, date: filter.time, cat: String(filter.category), gprop: filter.property }) };
    results.push(row);
    if (!cachedValidation && eligibleForCalibration) pending.push({ term, snapshot: s, anchor, row });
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
  for (const row of results) finalizeVerdictCalibration(row);
  return results;
}
