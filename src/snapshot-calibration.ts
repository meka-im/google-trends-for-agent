import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { TrendsResponse } from './api.js';
import { ANCHOR_WEAK_WARNING, nullTraffic, round2, toCalibrationPoint, type CalibrationPoint } from './calibration.js';
import { renderTrafficChart, type TrafficChartPoint } from './chart.js';
import type { InterestOverTime } from './core.js';
import { retryAnchors } from './dashboard-single.js';
import {
  estimateVolume,
  normalizeTerm,
  pointsOf,
  row,
  volumeCalibration,
  volumeFilter,
  volumeReferences,
} from './dashboard-volume.js';
import { settledPoints } from './filter.js';
import { markGaps, type GapPoint } from './gaps.js';
import { LOW_SAMPLE_WARNING, type TermSnapshot } from './snapshot.js';
import { resolveTimeZone } from './timezone.js';
import type { Baselines } from './traffic.js';
import { isAbortError } from './transport.js';
import { formatSnapshotSummary, trafficSnapshotEnvelope, verdictFor } from './trends-snapshot.js';
import { supportsVolumeWindow } from './volume-types.js';

export type TrafficSnapshotEnvelope = Awaited<ReturnType<typeof trafficSnapshotEnvelope>>;

export interface SnapshotMultiTierCalibrationOptions {
  anchor?: string;
  baselines?: Baselines;
  svg?: boolean;
  points?: boolean;
  timeZone?: string;
  runCompare: (keywords: string[]) => Promise<TrendsResponse | undefined>;
}

/** Project a trends_snapshot envelope for compact (points=false) or full (points=true) callers. */
export function projectSnapshotPoints<T extends Record<string, unknown>>(envelope: T, includePoints: boolean): T {
  const seriesObj = row(envelope.series);
  const hasSeries = envelope.series !== undefined && envelope.series !== null && typeof envelope.series === 'object' && !Array.isArray(envelope.series);
  const nextSeries = hasSeries
    ? (() => {
        const pointCount = Array.isArray(seriesObj.points)
          ? seriesObj.points.length
          : typeof seriesObj.pointCount === 'number'
            ? seriesObj.pointCount
            : 0;
        const anchorPointCount = Array.isArray(seriesObj.anchorPoints)
          ? seriesObj.anchorPoints.length
          : typeof seriesObj.anchorPointCount === 'number'
            ? seriesObj.anchorPointCount
            : 0;
        if (includePoints) {
          return {
            ...seriesObj,
            pointCount,
            anchorPointCount,
          };
        }
        const { points: _points, anchorPoints: _anchorPoints, ...restSeries } = seriesObj;
        return {
          ...restSeries,
          pointCount,
          anchorPointCount,
        };
      })()
    : envelope.series;

  const calObj = row(envelope.calibration);
  const hasCal = envelope.calibration !== undefined && envelope.calibration !== null && typeof envelope.calibration === 'object' && !Array.isArray(envelope.calibration);
  const nextCalibration = hasCal && Array.isArray(calObj.series)
    ? includePoints
      ? envelope.calibration
      : {
          ...calObj,
          series: calObj.series.map(item => {
            const entry = row(item);
            const { points: _points, range, ...restEntry } = entry;
            if (range && typeof range === 'object' && !Array.isArray(range)) {
              const { points: _rangePoints, ...restRange } = range as Record<string, unknown>;
              return { ...restEntry, range: restRange };
            }
            return { ...restEntry, ...(range !== undefined ? { range } : {}) };
          }),
        }
    : envelope.calibration;

  return {
    ...envelope,
    ...(hasSeries ? { series: nextSeries } : {}),
    ...(hasCal ? { calibration: nextCalibration } : {}),
  };
}

const CHART_WRITE_WARNING = 'chart file could not be written; chart.svg is empty unless svg=true';

function extractTimeZoneFromSvg(svg: string): string | undefined {
  const match = svg.match(/<title>.* searches\/day \(([^()]+)\)<\/title>/);
  if (!match?.[1]) return undefined;
  try { return resolveTimeZone(match[1]); }
  catch { return undefined; }
}

async function resolveChartTimeZone(explicit: string | undefined, chart: { svg: string; path: string | null }): Promise<string> {
  if (explicit !== undefined) return resolveTimeZone(explicit);
  const fromInline = extractTimeZoneFromSvg(chart.svg);
  if (fromInline) return fromInline;
  if (chart.path) {
    try {
      const fromFile = extractTimeZoneFromSvg(await readFile(chart.path, 'utf8'));
      if (fromFile) return fromFile;
    } catch { /* fall back to environment/default timezone */ }
  }
  return resolveTimeZone(undefined);
}

const SAMPLES_UNAVAILABLE_NOTE = 'Insufficient settled target samples for reliable calibration; traffic omitted';
const ANCHOR_UNAVAILABLE_NOTE = 'Anchor calibration unreliable for this window (sparse/weak or out-of-range anchor); traffic omitted';

function withSnapshotHasData(
  pts: CalibrationPoint[],
  raw: readonly { time: string; hasData?: boolean }[] | undefined,
): CalibrationPoint[] {
  if (!raw?.some(p => p.hasData === false)) return pts;
  const falseTimes = new Set(raw.filter(p => p.hasData === false).map(p => p.time));
  return pts.map(p => (p.hasData !== false && falseTimes.has(p.time) ? { ...p, hasData: false } : p));
}

/** Extract numeric 0-100 timeline points per keyword from a raw TrendsResponse. */
function batchSeriesFromResponse(keywords: string[], follow: TrendsResponse): Map<string, CalibrationPoint[]> {
  const timeline = (follow.data?.interestOverTime as InterestOverTime | undefined)?.timeline ?? [];
  return new Map(keywords.map((keyword, index) => [
    normalizeTerm(keyword),
    timeline.flatMap(point => {
      const cp = toCalibrationPoint(point, index);
      return typeof cp.time === 'string' && Number.isFinite(Date.parse(cp.time)) &&
        typeof cp.value === 'number' && Number.isFinite(cp.value) && cp.value >= 0 && cp.value <= 100
        ? [cp]
        : [];
    }),
  ]));
}

/** Run shared multi-tier MEKA anchor calibration (and round-2 lower/higher retry) on a snapshot envelope. */
export async function applySnapshotMultiTierCalibration(
  snap: TermSnapshot,
  env: TrafficSnapshotEnvelope,
  opts: SnapshotMultiTierCalibrationOptions,
) {
  const includePoints = opts.points === true;
  if (!env.ok || env.status === 'blocked') return projectSnapshotPoints(env, includePoints);

  const term = snap.term;
  const filter = snap.filter;
  const volFilter = volumeFilter(filter.geo, filter.time);
  const forcedAnchor = opts.anchor?.trim() || undefined;
  const volSettings = {
    geo: volFilter.geo,
    ...(forcedAnchor ? { anchor: forcedAnchor } : {}),
    ...(opts.baselines ? { baselines: opts.baselines } : {}),
  };
  const refs = volumeReferences(volFilter, volSettings);
  const seriesObj = row(env.series);
  const targetPts = withSnapshotHasData(pointsOf(seriesObj.points, 'score'), snap.interest.points);
  const refPts = withSnapshotHasData(pointsOf(seriesObj.anchorPoints, 'score'), snap.anchor?.points);
  const actualAnchor = row(env.anchor).term;
  const used = typeof actualAnchor === 'string' ? refs.lookup(actualAnchor) : undefined;
  let estimate = estimateVolume(term, targetPts, used ? [{ anchor: used, points: refPts }] : [], volFilter, 'baseline');
  const rounds: string[][] = [typeof actualAnchor === 'string' ? [actualAnchor] : []];
  let retryError: string | undefined;
  let followStopError: { code: 'BLOCKED' | 'RATE_LIMITED'; message: string; retryAfterSec?: number } | undefined;
  let second: CalibrationPoint[] = [];
  let secondBatch = new Map<string, CalibrationPoint[]>();
  let hasRound2Settled = false;

  const refPeak = Math.max(0, ...refPts.map(p => p.value));
  const unreliableVerdict = env.verdict.basis.gapRatio >= 0.5;
  const cachedUsableCalibration = !unreliableVerdict && env.meta.cached &&
    env.traffic.average !== null &&
    typeof env.anchor.level === 'number' &&
    env.anchor.level >= 3 &&
    refPeak >= 10;

  if (!unreliableVerdict && !forcedAnchor && used && supportsVolumeWindow(filter.time) && !estimate.anchor && !estimate.range && !cachedUsableCalibration) {
    const remaining = refs.available.filter(candidate =>
      normalizeTerm(candidate.term) !== normalizeTerm(term) && normalizeTerm(candidate.term) !== normalizeTerm(used.term));
    const next = retryAnchors(targetPts, refPts, used, remaining, volFilter);
    if (next.length) {
      const nextTerms = next.map(candidate => candidate.term);
      rounds.push(nextTerms);
      const keywords = [term, ...nextTerms];
      let follow: TrendsResponse | undefined;
      try {
        follow = await opts.runCompare(keywords);
      } catch (error) {
        if (isAbortError(error)) throw error;
      }
      const rawStop = follow?.error && ['BLOCKED', 'RATE_LIMITED'].includes(follow.error.code)
        ? follow.error
        : follow?.meta?.stopError;
      if (rawStop) {
        followStopError = {
          code: rawStop.code as 'BLOCKED' | 'RATE_LIMITED',
          message: rawStop.message,
          ...(rawStop.retryAfterSec !== undefined ? { retryAfterSec: rawStop.retryAfterSec } : {}),
        };
      }
      if (!follow || follow.status === 'error') {
        retryError = follow?.error?.code ?? 'NETWORK_ERROR';
      } else {
        secondBatch = batchSeriesFromResponse(keywords, follow);
        second = secondBatch.get(normalizeTerm(term)) ?? [];
        const newTimes = settledPoints(second, volFilter);
        if (newTimes.length > 0) {
          hasRound2Settled = true;
          estimate = estimateVolume(term, second, next.map(candidate => ({
            anchor: candidate,
            points: secondBatch.get(normalizeTerm(candidate.term)) ?? [],
          })), volFilter);
        } else {
          retryError = followStopError?.code ?? 'WINDOW_MISMATCH';
        }
      }
    }
  }

  const calibration = volumeCalibration([estimate]);
  const rescuedByMultiTier = !unreliableVerdict &&
    (env.traffic.average === null || rounds.length > 1) &&
    estimate.traffic.average !== null &&
    Boolean(estimate.anchor);

  if (!rescuedByMultiTier || !estimate.anchor) {
    const elevatedError = env.error
      ? undefined
      : followStopError
        ? {
            ok: false as const,
            status: 'blocked' as const,
            error: followStopError,
          }
        : undefined;
    const calibrationUnavailable = unreliableVerdict || (!rescuedByMultiTier &&
      !estimate.anchor &&
      !estimate.range &&
      calibration.status === 'unavailable' &&
      (calibration.reasonCode === 'samples' || calibration.reasonCode === 'anchor') &&
      !cachedUsableCalibration);
    const unavailableNote = calibration.reasonCode === 'anchor'
      ? ANCHOR_UNAVAILABLE_NOTE
      : SAMPLES_UNAVAILABLE_NOTE;
    const nextTraffic = calibrationUnavailable ? nullTraffic(env.traffic.gapCount) : env.traffic;
    const nextAnchor = calibrationUnavailable
      ? { ...env.anchor, ratio: null, note: unavailableNote }
      : env.anchor;
    const nextVerdict = calibrationUnavailable
      ? {
          ...env.verdict,
          prioritize: false,
          confidence: unreliableVerdict || env.verdict.label === 'no_data'
            ? 'low' as const
            : env.verdict.confidence === 'high' ? 'mid' as const : env.verdict.confidence,
          basis: {
            ...env.verdict.basis,
            source: 'interest_score_only' as const,
            calibrationStatus: 'unavailable' as const,
          },
        }
      : calibration.status === 'ok'
        ? {
            ...env.verdict,
            basis: {
              ...env.verdict.basis,
              source: 'calibrated_traffic' as const,
              calibrationStatus: 'ok' as const,
            },
          }
        : env.verdict;
    const effectiveStatus = elevatedError ? elevatedError.status : env.status;
    const nextSummary = calibrationUnavailable
      ? formatSnapshotSummary(
          snap.term,
          effectiveStatus,
          filter,
          nextTraffic.average,
          nextAnchor.ratio,
          nextAnchor.term,
          nextVerdict.label,
          { cached: env.meta.cached, ageMin: env.meta.ageMin },
        )
      : env.summary;
    const nextSeries = calibrationUnavailable && Array.isArray(env.series?.points)
      ? { ...env.series, points: env.series.points.map(p => ({ ...p, traffic: null })) }
      : env.series;
    const rawWarnings = Array.isArray(env.meta.warnings) ? env.meta.warnings : [];
    const nextMeta = calibrationUnavailable
      ? { ...env.meta, warnings: [...new Set([...rawWarnings, unavailableNote])] }
      : env.meta;
    return projectSnapshotPoints({
      ...env,
      ...elevatedError,
      ...(nextVerdict !== env.verdict ? { verdict: nextVerdict } : {}),
      ...(calibrationUnavailable ? {
        summary: nextSummary,
        anchor: nextAnchor,
        traffic: nextTraffic,
        ...(filter.time === 'now 7-d' ? { anchor7d: nextAnchor, traffic7d: nextTraffic } : {}),
        series: nextSeries,
        meta: nextMeta,
      } : {}),
      calibration: {
        ...calibration,
        status: unreliableVerdict ? 'unavailable' : estimate.range ? 'ok' : calibration.status,
        ...(unreliableVerdict ? { reasonCode: 'samples' as const } : {}),
        rounds,
        ...(retryError ? { retryError } : {}),
        ...(followStopError?.retryAfterSec !== undefined ? { retryAfterSec: followStopError.retryAfterSec } : {}),
      },
    }, includePoints);
  }

  const upgradedTraffic = estimate.traffic;
  const anchorPts = rounds.length > 1 ? (secondBatch.get(normalizeTerm(estimate.anchor.term)) ?? []) : [];
  const rescuedWithRound2 = rounds.length > 1 && hasRound2Settled;
  const termMarked = rescuedWithRound2 ? markGaps(second, volFilter) : [];
  const anchorMarked = rescuedWithRound2 ? markGaps(anchorPts, volFilter) : [];
  const settledTerm = rescuedWithRound2 ? settledPoints(termMarked, volFilter) : [];
  const settledAnchorByTime = rescuedWithRound2
    ? new Map(settledPoints(anchorMarked, volFilter).map(p => [Date.parse(p.time), p]))
    : new Map<number, CalibrationPoint & GapPoint>();
  const paired = settledTerm.flatMap(t => {
    const a = settledAnchorByTime.get(Date.parse(t.time));
    return a && a.value > 0 && !t.gap && !a.gap ? [{ term: t, anchor: a }] : [];
  });
  const settledAnchorMean = paired.length
    ? paired.reduce((sum, pair) => sum + pair.anchor.value, 0) / paired.length
    : null;
  const settledTermMean = paired.length
    ? paired.reduce((sum, pair) => sum + pair.term.value, 0) / paired.length
    : null;
  const settledRatio = settledAnchorMean && settledTermMean !== null
    ? round2(settledTermMean / settledAnchorMean)
    : null;
  const settledFactor = settledAnchorMean && estimate.anchor.dailySearches
    ? estimate.anchor.dailySearches / settledAnchorMean
    : null;
  const fallbackRatio = estimate.anchor.dailySearches && estimate.anchor.dailySearches > 0 && estimate.traffic.average !== null
    ? round2(estimate.traffic.average / estimate.anchor.dailySearches)
    : null;
  const upgradedAnchor = {
    ...env.anchor,
    term: estimate.anchor.term,
    dailySearches: estimate.anchor.dailySearches,
    tolerance: estimate.anchor.tolerance,
    level: rescuedWithRound2 ? (settledAnchorMean !== null ? round2(settledAnchorMean) : null) : env.anchor.level,
    ratio: rescuedWithRound2 ? (settledRatio ?? fallbackRatio) : (env.anchor.ratio ?? fallbackRatio),
    note: 'Multi-tier MEKA anchor calibration estimate; not measured volume',
  };

  const upgradedStatus = rescuedWithRound2 && env.status === 'no_data' ? 'ok' as const : env.status;
  const baseVerdict = rescuedWithRound2
    ? verdictFor({ ...snap, status: upgradedStatus, interest: { ...snap.interest, points: second } }, upgradedTraffic)
    : env.verdict;
  const upgradedVerdict = {
    ...baseVerdict,
    basis: {
      ...baseVerdict.basis,
      source: 'calibrated_traffic' as const,
      calibrationStatus: 'ok' as const,
    },
  };
  const upgradedSeries = rescuedWithRound2
    ? {
        points: termMarked.map((p, i) => ({
          t: p.time,
          score: p.value,
          traffic: p.gap ? 0 : (estimate.points[i]?.value ?? null),
          ...(p.gap ? { gap: true as const } : {}),
        })),
        anchorPoints: anchorMarked.map(p => ({ t: p.time, score: p.value })),
      }
    : env.series;
  const upgradedSummary = formatSnapshotSummary(
    snap.term,
    upgradedStatus,
    filter,
    upgradedTraffic.average,
    upgradedAnchor.ratio,
    upgradedAnchor.term,
    upgradedVerdict.label,
    { cached: env.meta.cached, ageMin: env.meta.ageMin },
  );

  let upgradedChart = env.chart;
  let upgradedChart7d = env.chart7d;
  let writeFailed = false;
  if (rescuedWithRound2) {
    const includeSvg = opts.svg ?? Boolean(env.chart.svg);
    const chartTimeZone = await resolveChartTimeZone(opts.timeZone, env.chart);
    const chartPoints: TrafficChartPoint[] = upgradedSeries.points.map(p => ({
      t: p.t,
      traffic: p.traffic,
      ...(p.gap ? { gap: true } : {}),
    }));
    const anchorChartPoints: TrafficChartPoint[] = anchorMarked.map(p => ({
      t: p.time,
      traffic: p.gap || settledFactor === null ? null : Math.round(p.value * settledFactor),
      ...(p.gap ? { gap: true } : {}),
    }));
    const renderedSvg = renderTrafficChart({
      term: snap.term,
      points: chartPoints,
      anchorPoints: anchorChartPoints,
      anchorTerm: upgradedAnchor.term,
      timeZone: chartTimeZone,
    });
    const pathsToWrite = new Set<string>();
    if (env.chart.path) pathsToWrite.add(env.chart.path);
    if (filter.time === 'now 7-d' && env.chart7d.path) pathsToWrite.add(env.chart7d.path);
    for (const path of pathsToWrite) {
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, renderedSvg);
      } catch {
        writeFailed = true;
      }
    }
    upgradedChart = { svg: includeSvg ? renderedSvg : '', path: env.chart.path };
    if (filter.time === 'now 7-d') {
      upgradedChart7d = {
        svg: includeSvg ? renderedSvg : '',
        path: env.chart7d.path,
        ...(env.chart7d.path === null && 'reason' in env.chart7d && env.chart7d.reason ? { reason: env.chart7d.reason } : {}),
      };
    }
  }

  const staleWarnings = upgradedTraffic.average !== null && upgradedStatus !== 'no_data'
    ? new Set([LOW_SAMPLE_WARNING, ANCHOR_WEAK_WARNING])
    : new Set<string>();
  const rawWarnings = Array.isArray(env.meta.warnings) ? env.meta.warnings : [];
  const filteredWarnings = [...new Set([
    ...rawWarnings.filter(w => !staleWarnings.has(w)),
    ...(writeFailed ? [CHART_WRITE_WARNING] : []),
  ])];
  const { warnings: _ignoredWarnings, ...metaRest } = env.meta;
  const upgradedMeta = filteredWarnings.length ? { ...metaRest, warnings: filteredWarnings } : metaRest;

  return projectSnapshotPoints({
    ...env,
    status: upgradedStatus,
    summary: upgradedSummary,
    anchor: upgradedAnchor,
    traffic: upgradedTraffic,
    series: upgradedSeries,
    chart: upgradedChart,
    chart7d: upgradedChart7d,
    verdict: upgradedVerdict,
    meta: upgradedMeta,
    ...(filter.time === 'now 7-d' ? { anchor7d: upgradedAnchor, traffic7d: upgradedTraffic } : {}),
    calibration: {
      ...calibration,
      status: estimate.range ? 'ok' : calibration.status,
      rounds,
      ...(retryError ? { retryError } : {}),
    },
  }, includePoints);
}
