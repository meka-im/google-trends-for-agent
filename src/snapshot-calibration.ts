import type { TrendsResponse } from './api.js';
import { calibrateTraffic, round2, type CalibrationPoint } from './calibration.js';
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
import { markGaps } from './gaps.js';
import type { TermSnapshot } from './snapshot.js';
import type { Baselines } from './traffic.js';
import { isAbortError } from './transport.js';
import { formatSnapshotSummary, trafficSnapshotEnvelope, verdictFor } from './trends-snapshot.js';
import { supportsVolumeWindow } from './volume-types.js';

export type TrafficSnapshotEnvelope = Awaited<ReturnType<typeof trafficSnapshotEnvelope>>;

export interface SnapshotMultiTierCalibrationOptions {
  anchor?: string;
  baselines?: Baselines;
  runCompare: (keywords: string[]) => Promise<TrendsResponse | undefined>;
}

/** Extract numeric 0-100 timeline points per keyword from a raw TrendsResponse. */
function batchSeriesFromResponse(keywords: string[], follow: TrendsResponse): Map<string, CalibrationPoint[]> {
  const timeline = (follow.data?.interestOverTime as InterestOverTime | undefined)?.timeline ?? [];
  return new Map(keywords.map((keyword, index) => [
    normalizeTerm(keyword),
    timeline.flatMap(point => {
      const score = point.values[index] ?? 0;
      return typeof point.time === 'string' && Number.isFinite(Date.parse(point.time)) &&
        typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 100
        ? [{ time: point.time, value: score }]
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
  if (!env.ok || env.status === 'blocked') return env;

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
  const targetPts = pointsOf(seriesObj.points, 'score');
  const refPts = pointsOf(seriesObj.anchorPoints, 'score');
  const actualAnchor = row(env.anchor).term;
  const used = typeof actualAnchor === 'string' ? refs.lookup(actualAnchor) : undefined;
  let estimate = estimateVolume(term, targetPts, used ? [{ anchor: used, points: refPts }] : [], volFilter, 'baseline');
  const rounds: string[][] = [typeof actualAnchor === 'string' ? [actualAnchor] : []];
  let retryError: string | undefined;
  let second: CalibrationPoint[] = [];
  let secondBatch = new Map<string, CalibrationPoint[]>();
  let hasRound2Settled = false;

  const refPeak = Math.max(0, ...refPts.map(p => p.value));
  const cachedUsableCalibration = env.meta.cached &&
    env.traffic.average !== null &&
    typeof env.anchor.level === 'number' &&
    env.anchor.level >= 3 &&
    refPeak >= 10;

  if (!forcedAnchor && used && supportsVolumeWindow(filter.time) && !estimate.anchor && !estimate.range && !cachedUsableCalibration) {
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
          retryError = 'WINDOW_MISMATCH';
        }
      }
    }
  }

  const calibration = volumeCalibration([estimate]);
  const rescuedByMultiTier = (env.traffic.average === null || rounds.length > 1) &&
    estimate.traffic.average !== null &&
    Boolean(estimate.anchor);

  if (!rescuedByMultiTier || !estimate.anchor) {
    return {
      ...env,
      calibration: {
        ...calibration,
        status: estimate.range ? 'ok' : calibration.status,
        rounds,
        ...(retryError ? { retryError } : {}),
      },
    };
  }

  const upgradedTraffic = estimate.traffic;
  const anchorPts = rounds.length > 1 ? (secondBatch.get(normalizeTerm(estimate.anchor.term)) ?? []) : [];
  const recal = rounds.length > 1 && second.length && anchorPts.length
    ? calibrateTraffic(second, anchorPts, {
        filter: volFilter,
        dailySearches: estimate.anchor.dailySearches,
        tolerance: estimate.anchor.tolerance,
      })
    : undefined;
  const fallbackRatio = estimate.anchor.dailySearches && estimate.anchor.dailySearches > 0 && estimate.traffic.average !== null
    ? round2(estimate.traffic.average / estimate.anchor.dailySearches)
    : null;
  const upgradedAnchor = {
    ...env.anchor,
    term: estimate.anchor.term,
    dailySearches: estimate.anchor.dailySearches,
    tolerance: estimate.anchor.tolerance,
    level: recal ? (recal.anchorSampleCount ? round2(recal.anchorLevel) : null) : env.anchor.level,
    ratio: recal ? (recal.ratio ?? fallbackRatio) : (env.anchor.ratio ?? fallbackRatio),
    note: 'Multi-tier MEKA anchor calibration estimate; not measured volume',
  };

  const rescuedWithRound2 = rounds.length > 1 && hasRound2Settled;
  const upgradedStatus = rescuedWithRound2 && env.status === 'no_data' ? 'ok' as const : env.status;
  const upgradedVerdict = rescuedWithRound2
    ? verdictFor({ ...snap, status: upgradedStatus, interest: { ...snap.interest, points: second } }, upgradedTraffic)
    : env.verdict;
  const upgradedSeries = rescuedWithRound2
    ? (() => {
        const termMarked = recal?.termMarked ?? markGaps(second);
        const anchorMarked = recal?.anchorMarked ?? markGaps(anchorPts);
        return {
          points: termMarked.map((p, i) => ({
            t: p.time,
            score: p.value,
            traffic: recal ? (recal.seriesTraffic[i] ?? estimate.points[i]?.value ?? null) : (estimate.points[i]?.value ?? null),
            ...(p.gap ? { gap: true as const } : {}),
          })),
          anchorPoints: anchorMarked.map(p => ({ t: p.time, score: p.value })),
        };
      })()
    : env.series;
  const upgradedSummary = formatSnapshotSummary(
    snap.term,
    upgradedStatus,
    filter,
    upgradedTraffic.average,
    upgradedAnchor.ratio,
    upgradedAnchor.term,
    upgradedVerdict.label,
  );

  return {
    ...env,
    status: upgradedStatus,
    summary: upgradedSummary,
    anchor: upgradedAnchor,
    traffic: upgradedTraffic,
    series: upgradedSeries,
    verdict: upgradedVerdict,
    ...(filter.time === 'now 7-d' ? { anchor7d: upgradedAnchor, traffic7d: upgradedTraffic } : {}),
    calibration: {
      ...calibration,
      status: estimate.range ? 'ok' : calibration.status,
      rounds,
      ...(retryError ? { retryError } : {}),
    },
  };
}
