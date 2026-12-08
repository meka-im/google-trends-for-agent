import { REGIONAL_CALIBRATION_GUIDANCE } from './baseline-catalog.js';
import { currentMekaBaselineVersion } from './dsh-baselines.js';
import { z } from 'zod';
import { validateTerms, type TermVerdict } from './validate.js';
import { askTerm, SnapshotStore, gateLowSample, snapshotDiff, type TermSnapshot } from './snapshot.js';
import type { InterestOverTime } from './core.js';
import type { TrendsResponse } from './api.js';
import { DEFAULT_EXPLORE_TIMEOUT_MS, TrendsClient, type ClientOptions } from './client.js';
import { queryTrends, compareTrends } from './api.js';
import { TIME_RANGES } from './core.js';
import { fetchTrending, listTrending, TRENDING_GROWTH_CAP_PCT, trendingGrowthLabel, type TrendingHours, type TrendingResponse } from './trending.js';
import { TRENDING_GEOS, DEFAULT_TRENDING_GEOS, normalizeTrendingGeos } from './geos.js';
import { abortError, createDefaultTransport, isAbortError, RateLimiter, throwIfAborted, type Transport } from './transport.js';
import { detectGaps, summarizeInterest } from './gaps.js';
import { toCalibrationPoint } from './calibration.js';
import { fetchTrafficSnapshot, formatCacheAgeSuffix, trafficSnapshotEnvelope, trafficSnapshotError } from './trends-snapshot.js';
import type { Baselines } from './traffic.js';
import { normalizeTerm, volumeFilter } from './dashboard-volume.js';
import { applySnapshotMultiTierCalibration } from './snapshot-calibration.js';
import { estimateBatch } from './dashboard-batch.js';
import type { SavedQuery } from './query-history-types.js';
import type { BatchResult } from './batch-types.js';

const guidance = ' Light use only. On BLOCKED stop and report. On RATE_LIMITED wait retryAfterSec before a bounded retry; if absent, back off conservatively.';
const hours = z.union([z.literal(4), z.literal(24), z.literal(48), z.literal(168)]);
const nonnegative = z.number().int().nonnegative().safe();
const time = z.enum(TIME_RANGES);
const timeoutMsField = z.number().int().min(1000).max(60000).optional();

/** Output schema version shared by all four tools. */
export const SCHEMA_VERSION = 1;
/** Shared defaults for every tool: US, past 7 days, web search, all categories. */
export const DEFAULTS = { geo: 'US', time: 'now 7-d', property: '', category: 0 } as const;

/** The shared tool error envelope for arguments rejected before a request. */
export function invalidInputEnvelope(message: string) {
  return {
    ok: false as const, schemaVersion: SCHEMA_VERSION, status: 'error' as const,
    error: { code: 'INVALID_INPUT' as const, message: message || 'invalid input' },
    meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 0, durationMs: 0, warnings: [] as string[] },
  };
}

/** Normalize an MCP SDK schema-rejection message into the shared tool envelope. */
export function schemaRejectionEnvelope(message: string) {
  const cleaned = message
    .replace(/^MCP error -\d+:\s*/, '')
    .replace(/^Input validation error:\s*/i, '')
    .replace(/^Invalid arguments for tool [^:]+:\s*/i, '');
  return invalidInputEnvelope(cleaned || message);
}

/** Normalize a Zod parse failure into the same envelope. */
export function zodRejectionEnvelope(error: z.ZodError) {
  const issue = error.issues[0];
  const path = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  return invalidInputEnvelope(path + (issue?.message || 'invalid input'));
}

/** Context supplied by each transport adapter for one tool invocation. */
export interface ToolCallContext {
  signal?: AbortSignal;
  /** Internal connection probes never retry. */
  maxRetries?: 0;
  /** dsh resolves its calibration references before selecting the egress. */
  settings?: ToolLiveSettings;
}

/** Options read at call time by the dsh plugin so `.volatile()` settings apply without a restart. */
export interface ToolLiveSettings {
  /** Default geo for trends_ask/trends_compare/trends_snapshot. */
  defaultGeo?: string;
  /** Server-wide anchor override for validate/trends_snapshot. */
  anchor?: string;
  /** Optional calibration overrides. */
  baselines?: Baselines;
  /** Reuse saved snapshots (default true); false forces a fresh upstream fetch. */
  cache?: boolean;
  /** Snapshot storage directory. */
  snapshotDir?: string;
  /** Chart output directory; null disables chart files. */
  chartDir?: string | null;
}

/** Options shared by the MCP and dsh adapters. */
export interface ToolsOptions extends ClientOptions {
  /** Snapshot storage shared by trends_ask and trends_snapshot (default `.gtfa/snapshots`). */
  snapshotDir?: string;
  /** Chart directory for trends_snapshot (default `.gtfa/charts`; null disables files). */
  chartDir?: string | null;
  /** Optional calibration overrides; matching regional built-ins remain available. */
  baselines?: Baselines;
  /** Default geo for trends_ask/trends_compare/trends_snapshot (default US). */
  defaultGeo?: string;
  /** Server-wide anchor for validate/trends_snapshot (a per-call trends_snapshot anchor still wins); unset = automatic by window. */
  anchor?: string;
  /** Live values for the dsh settings UI; overrides the static fields above per call. */
  settings?: (geo?: string) => ToolLiveSettings;
}

/** One transport-neutral agent tool: the single source for MCP and dsh. */
export interface GtfaTool {
  name: (typeof PRIMARY_TOOLS)[number];
  description: string;
  inputSchema: z.ZodType<unknown>;
  execute(input: unknown, context?: ToolCallContext): Promise<Record<string, unknown>>;
}

function response(result: Record<string, unknown>) { return result; }
const avg = (xs: number[]) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length * 10) / 10 : null;
const err = (e?: TrendsResponse['error']) => e ? { error: { code: e.code, message: e.message, ...(e.retryAfterSec !== undefined ? { retryAfterSec: e.retryAfterSec } : {}) } } : {};

/** Convert a validation row to the verdict object embedded in trends_ask. */
export function verdictEnvelope(v: TermVerdict): Record<string, unknown> {
  const warnings = [...new Set([...(v.warnings ?? []), ...(v.anchor.warning ? [v.anchor.warning] : [])])];
  return { label: v.verdict, confidence: v.confidence, reasons: v.reasons, ruleVersion: v.ruleVersion, basis: v.basis, traffic: v.anchor.traffic, anchor: { term: v.anchor.term, dailySearches: v.anchor.dailySearches, ratio: v.anchor.ratio, band: v.anchor.band, note: v.anchor.note }, ...(warnings.length ? { warnings } : {}), ...(v.freshSpike ? { freshSpike: v.freshSpike } : {}), ...(v.trendingNow ? { trendingNow: v.trendingNow } : {}), ...(v.retryAfterSec !== undefined ? { retryAfterSec: v.retryAfterSec } : {}) };
}
const TOP_ASK_REGIONS = 10;
const TOP_ASK_REGION_MOVES = 10;

function compactRegionMoves<T extends { fromRank: number; toRank: number }>(moves: readonly T[]): T[] {
  if (moves.length <= TOP_ASK_REGION_MOVES) return [...moves];
  return [...moves]
    .sort((a, b) => (Math.abs(b.fromRank - b.toRank) - Math.abs(a.fromRank - a.toRank)) || (a.toRank - b.toRank))
    .slice(0, TOP_ASK_REGION_MOVES);
}

/** Project a trends_ask envelope for compact defaults (`points=false`, `full=false`) or expanded views. */
export function projectAskEnvelope<T extends Record<string, unknown>>(
  envelope: T,
  opts: { points?: boolean; full?: boolean } = {},
): T {
  const includePoints = opts.points === true;
  const includeFull = opts.full === true;

  const interestRaw = envelope.interest;
  let nextInterest = interestRaw;
  if (!includePoints && interestRaw && typeof interestRaw === 'object' && !Array.isArray(interestRaw)) {
    const { points: _points, ...restInterest } = interestRaw as Record<string, unknown>;
    nextInterest = restInterest;
  }

  let nextRegions = envelope.regions;
  let regionsTotal: number | undefined;
  if (!includeFull && Array.isArray(envelope.regions) && envelope.regions.length > TOP_ASK_REGIONS) {
    regionsTotal = envelope.regions.length;
    nextRegions = envelope.regions.slice(0, TOP_ASK_REGIONS);
  }

  let nextDiff = envelope.diff;
  let regionMovesTotal: number | undefined;
  if (!includeFull && envelope.diff && typeof envelope.diff === 'object' && !Array.isArray(envelope.diff)) {
    const diffObj = envelope.diff as Record<string, unknown>;
    if (Array.isArray(diffObj.regionMoves) && diffObj.regionMoves.length > TOP_ASK_REGION_MOVES) {
      regionMovesTotal = diffObj.regionMoves.length;
      nextDiff = {
        ...diffObj,
        regionMoves: compactRegionMoves(diffObj.regionMoves as Array<{ fromRank: number; toRank: number }>),
      };
    }
  }

  const metaRaw = envelope.meta;
  let nextMeta = metaRaw;
  if (metaRaw && typeof metaRaw === 'object' && !Array.isArray(metaRaw)) {
    const { regionsTotal: _rt, regionMovesTotal: _rmt, warnings, ...metaRest } = metaRaw as Record<string, unknown>;
    nextMeta = {
      ...metaRest,
      ...(regionsTotal !== undefined ? { regionsTotal } : {}),
      ...(regionMovesTotal !== undefined ? { regionMovesTotal } : {}),
      ...(warnings !== undefined ? { warnings } : {}),
    };
  }

  return {
    ...envelope,
    ...(envelope.interest !== undefined ? { interest: nextInterest } : {}),
    ...(envelope.regions !== undefined ? { regions: nextRegions } : {}),
    ...(envelope.diff !== undefined ? { diff: nextDiff } : {}),
    ...(envelope.meta !== undefined ? { meta: nextMeta } : {}),
  };
}

/** Map a term snapshot (plus optional verdict/diff) to the stable trends_ask envelope.
 * Full interest points are omitted by default (`includePoints: true` / `points=true` to include);
 * regions and diff.regionMoves are capped to top 10 by default (`full: true` for complete lists). */
export function askEnvelope(snap: TermSnapshot, extra: { cached: boolean; ageMin: number; verdict?: Record<string, unknown>; diff: unknown; diffReason?: string; includePoints?: boolean; full?: boolean; warnings?: string[] }) {
  snap = gateLowSample(snap);
  const status = extra.verdict?.label === 'no_data' && snap.status === 'ok' ? 'no_data' as const : snap.status;
  const ok = ['ok', 'no_data', 'partial'].includes(status);
  const interest = summarizeInterest(snap.interest.points, snap.filter);
  const verdictWarnings = Array.isArray(extra.verdict?.warnings)
    ? new Set(extra.verdict.warnings.filter((w): w is string => typeof w === 'string'))
    : undefined;
  const warnings: string[] = [];
  if (interest.gapCount) warnings.push(`${interest.gapCount} low-sample gap point${interest.gapCount === 1 ? '' : 's'} in interest series (zero values between nonzero points) excluded from aggregates and verdict`);
  if (snap.warnings?.length) warnings.push(...snap.warnings);
  if (extra.warnings?.length) warnings.push(...extra.warnings.filter(w => !verdictWarnings?.has(w)));
  const uniqueWarnings = [...new Set(warnings)];
  const allRegions = snap.regions.map(r => ({ geo: r.code, name: r.name, value: r.value }));
  const full = extra.full === true;
  const regionsTotal = !full && allRegions.length > TOP_ASK_REGIONS ? allRegions.length : undefined;
  const regions = regionsTotal !== undefined ? allRegions.slice(0, TOP_ASK_REGIONS) : allRegions;
  let diff = extra.diff ?? null;
  let regionMovesTotal: number | undefined;
  if (!full && diff && typeof diff === 'object' && !Array.isArray(diff)) {
    const diffObj = diff as Record<string, unknown>;
    if (Array.isArray(diffObj.regionMoves) && diffObj.regionMoves.length > TOP_ASK_REGION_MOVES) {
      regionMovesTotal = diffObj.regionMoves.length;
      diff = {
        ...diffObj,
        regionMoves: compactRegionMoves(diffObj.regionMoves as Array<{ fromRank: number; toRank: number }>),
      };
    }
  }
  const cacheSuffix = formatCacheAgeSuffix(extra.cached, extra.ageMin);
  return {
    ok, schemaVersion: SCHEMA_VERSION, status, term: snap.term,
    summary: ok ? `${snap.term}: latest ${interest.settledLatest}, peak ${interest.peak}; ${snap.popular.length} popular, ${snap.rising.length} rising` + (snap.rising[0] ? `; top rising "${snap.rising[0].query}"` : '') + cacheSuffix : `${snap.term}: ${status}`,
    filter: { geo: snap.filter.geo, time: snap.filter.time, category: snap.filter.category, property: snap.filter.property || 'web' },
    interest: { ...(extra.includePoints ? { points: interest.points.map(p => ({ t: p.time, value: p.value, ...(p.gap ? { gap: true } : {}) })) } : {}), average: interest.average, latest: interest.latest, settledLatest: interest.settledLatest, peak: interest.peak, gapCount: interest.gapCount },
    tables: {
      popular: snap.popular.map(r => ({ rank: r.rank, query: r.query, value: r.value, formattedValue: String(r.value) })),
      rising: snap.rising.map(r => ({ rank: r.rank, query: r.query, value: r.value, formattedValue: r.breakout ? 'Breakout' : `+${r.value}%`, breakout: r.breakout })),
    },
    regions,
    ...(extra.verdict ? { verdict: extra.verdict } : {}),
    diff, ...(extra.diffReason ? { diffReason: extra.diffReason } : {}),
    ...err(snap.error),
    meta: { cached: extra.cached, ageMin: Math.round(extra.ageMin * 10) / 10, fetchedAt: snap.fetchedAt, snapshotId: snap.id,
      exploreUrl: 'https://trends.google.com/trends/explore?' + new URLSearchParams({ q: snap.term, geo: snap.filter.geo, date: snap.filter.time }),
      ...(regionsTotal !== undefined ? { regionsTotal } : {}),
      ...(regionMovesTotal !== undefined ? { regionMovesTotal } : {}),
      ...(uniqueWarnings.length ? { warnings: uniqueWarnings } : {}) },
  };
}
/** If the verdict is blocked (e.g. anchor comparison blocked/rate-limited) while the term snapshot was fine, mark the envelope failed so agents back off. */
export function blockedVerdict<T extends { ok: boolean; verdict?: Record<string, unknown>; meta?: unknown }>(env: T): T | (Omit<T, 'ok'> & { ok: false; status: 'blocked'; error: { code: string; message: string; retryAfterSec?: number } }) {
  const v = env.verdict;
  if (!env.ok || v?.label !== 'blocked') return env;
  const reasons = (v.reasons as string[] | undefined) ?? [], code = [...reasons].reverse().find(r => r === 'BLOCKED' || r === 'RATE_LIMITED') ?? 'BLOCKED';
  const { meta, ...rest } = env;
  return { ...rest, ok: false, status: 'blocked', error: { code, message: (v.anchor as { note?: string } | undefined)?.note || 'validation blocked', ...(typeof v.retryAfterSec === 'number' ? { retryAfterSec: v.retryAfterSec } : {}) }, meta } as never;
}
/** First keyword that collides after trim, case-fold, and whitespace collapse; otherwise undefined. */
export function findDuplicateKeyword(keywords: string[]): string | undefined {
  const seen = new Set<string>();
  return keywords.find(k => {
    const n = k.trim().toLowerCase().replace(/\s+/g, ' ');
    return seen.has(n) || !seen.add(n);
  });
}
/** Map a TrendsResponse for 1–5 distinct keywords to the stable trends_compare envelope. */
export function compareEnvelope(keywords: string[], r: TrendsResponse, filter: { geo: string; time: string } = { geo: DEFAULTS.geo, time: DEFAULTS.time }) {
  const iot = r.data?.interestOverTime as InterestOverTime | undefined;
  const series = keywords.map((keyword, i) => {
    const rawPoints = (iot?.timeline ?? []).map(p => {
      const cp = toCalibrationPoint(p, i);
      return { t: cp.time, value: cp.value, ...(cp.hasData === false ? { hasData: false } : {}) };
    });
    const gaps = detectGaps(rawPoints, filter);
    const points = rawPoints.map((p, idx) => gaps[idx] ? { ...p, gap: true } : p);
    const kept = rawPoints.filter((_, idx) => !gaps[idx]);
    return { keyword, points, average: iot?.averages?.[i] ?? avg(kept.map(p => p.value)), latest: kept.at(-1)?.value ?? 0, peak: Math.max(0, ...kept.map(p => p.value)) };
  });
  let compressed: typeof series = [];
  let leader: (typeof series)[number] | undefined;
  if (series.length >= 2) {
    const maxPeak = Math.max(...series.map(s => s.peak));
    leader = series.find(s => s.peak === maxPeak);
    if (maxPeak >= 50 && leader) {
      compressed = series.filter(s => s.peak <= 5 && s.keyword !== leader!.keyword);
    }
  }
  const compressedSet = new Set(compressed.map(s => s.keyword));
  const summary = `${keywords.join(' vs ')} (${filter.geo}·${filter.time}): ` +
    series.map(s => compressedSet.has(s.keyword)
      ? `${s.keyword} <5% of peak (scale compressed)`
      : `${s.keyword} latest ${s.latest}/peak ${s.peak}`).join(', ');
  const warnings = compressed.length && leader
    ? [...r.meta.warnings, `Scale compression: ${compressed.map(s => s.keyword).join(', ')} <= 5% of ${leader.keyword} peak; compare similar-scale terms or calibrate individually via trends_snapshot`]
    : r.meta.warnings;
  return { ok: r.status !== 'error', schemaVersion: SCHEMA_VERSION, status: r.status, filter, summary, series, ...err(r.error),
    meta: { fetchedAt: r.meta.fetchedAt, upstreamRequests: r.meta.upstreamRequests, durationMs: r.meta.durationMs, warnings } };
}
const compactDaily = (value: number): string => value >= 1_000_000 ? `${Number((value / 1_000_000).toPrecision(3))}M`
  : value >= 1_000 ? `${Number((value / 1_000).toPrecision(3))}k` : String(Math.round(value));

/**
 * Append per-keyword calibrated daily searches and the anchor each estimate used to a
 * trends_compare summary. Returns the summary unchanged when nothing is calibrated.
 */
export function calibratedCompareSummary(summary: string, keywords: readonly string[], batchVolume: BatchResult): string {
  const parts = keywords.flatMap(keyword => {
    const reading = batchVolume.series.find(s => normalizeTerm(s.keyword) === normalizeTerm(keyword));
    if (!reading) return [];
    const anchor = reading.anchor?.term;
    const via = anchor
      ? ` (via ${anchor}${reading.via && normalizeTerm(reading.via) !== normalizeTerm(anchor) ? ` through ${reading.via}` : ''})`
      : '';
    const average = reading.traffic.average;
    if (average != null && average > 0) return [`${keyword} ≈ ${compactDaily(average)}/d${via}`];
    if (reading.below != null && reading.below > 0) return [`${keyword} < ${compactDaily(reading.below)}/d${via}`];
    return [];
  });
  return parts.length ? `${summary}; calibrated (${currentMekaBaselineVersion()}): ${parts.join(', ')}` : summary;
}
/** Project a trends_now envelope for compact defaults (`relatedLimit: 5`, `full: false`) or full relatedQueries. */
export function projectNowEnvelope<T extends Record<string, unknown>>(
  envelope: T,
  opts: { relatedLimit?: number; full?: boolean } = {},
): T {
  const includeFull = opts.full === true;
  const relatedLimit = typeof opts.relatedLimit === 'number' ? opts.relatedLimit : 5;
  if (!Array.isArray(envelope.byGeo)) return envelope;
  return {
    ...envelope,
    byGeo: envelope.byGeo.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const geoObj = entry as Record<string, unknown>;
      if (!Array.isArray(geoObj.items)) return geoObj;
      return {
        ...geoObj,
        items: geoObj.items.map(rawItem => {
          if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return rawItem;
          const item = rawItem as Record<string, unknown>;
          const growthPct = typeof item.growthPct === 'number' && Number.isFinite(item.growthPct) ? item.growthPct : undefined;
          const growthCapped = item.growthCapped === true || (growthPct !== undefined && growthPct >= TRENDING_GROWTH_CAP_PCT);
          const growthFields = growthPct !== undefined
            ? {
                growthLabel: typeof item.growthLabel === 'string' && item.growthLabel ? item.growthLabel : trendingGrowthLabel(growthPct),
                ...(growthCapped ? { growthCapped: true } : {}),
              }
            : {};
          const { relatedQueriesTotal: existingTotal, growthCapped: existingCapped, ...rest } = item;
          const base = {
            ...rest,
            ...(growthPct === undefined && existingCapped !== undefined ? { growthCapped: existingCapped } : {}),
            ...growthFields,
          };
          if (!Array.isArray(item.relatedQueries)) return base;
          const total = typeof existingTotal === 'number' ? existingTotal : item.relatedQueries.length;
          if (includeFull) {
            return { ...base, relatedQueries: item.relatedQueries };
          }
          const truncated = total > relatedLimit;
          return {
            ...base,
            relatedQueries: item.relatedQueries.slice(0, relatedLimit),
            ...(truncated ? { relatedQueriesTotal: total } : {}),
          };
        }),
      };
    }),
  };
}
/** Map Trending Now results (one or many geos) to the stable trends_now envelope. */
export function nowEnvelope(results: TrendingResponse[], hours: TrendingHours, opts?: { relatedLimit?: number; full?: boolean }) {
  const okCount = results.filter(r => r.status === 'ok').length;
  const status = results.length && okCount === results.length ? 'ok' : okCount ? 'partial' : 'error';
  const includeFull = opts?.full === true;
  const relatedLimit = opts?.relatedLimit ?? 5;
  return { ok: status !== 'error', schemaVersion: SCHEMA_VERSION, status, hours, geos: results.map(x => x.geo),
    summary: { geos: results.length, ok: okCount, failed: results.length - okCount },
    byGeo: results.map(x => ({ geo: x.geo, ok: x.status === 'ok', fetchedAt: x.fetchedAt,
      items: x.items.map(i => {
        const truncated = !includeFull && i.relatedQueries.length > relatedLimit;
        const growthCapped = i.growthCapped ?? i.growthPct >= TRENDING_GROWTH_CAP_PCT;
        return {
          rank: i.rank, title: i.title, query: i.query, traffic: i.volume, trafficLabel: i.volumeLabel,
          growthPct: i.growthPct, growthLabel: i.growthLabel ?? trendingGrowthLabel(i.growthPct),
          ...(growthCapped ? { growthCapped: true } : {}),
          startedAt: i.startedAt, endedAt: i.endedAt, active: i.active, categories: i.categories,
          relatedQueries: truncated ? i.relatedQueries.slice(0, relatedLimit) : i.relatedQueries,
          ...(truncated ? { relatedQueriesTotal: i.relatedQueries.length } : {}),
          newsCount: i.newsCount, link: 'https://trends.google.com/trends/explore?' + new URLSearchParams({ q: i.query, geo: x.geo, date: ({ 4: 'now 4-H', 24: 'now 1-d', 48: 'now 7-d', 168: 'now 7-d' } as const)[hours] }),
        };
      }),
      ...err(x.error) })),
    ...err(results.find(x => x.error)?.error), meta: { fetchedAt: new Date().toISOString() } };
}

const ASK_DOC = `${REGIONAL_CALIBRATION_GUIDANCE} Input: term (required); geo (default US; "" = Worldwide; supported country codes are normalized to uppercase); time (now 1-H|now 4-H|now 1-d|now 7-d|today 1-m|today 3-m|today 12-m|today 5-y|all, default now 7-d; note: minute-level short windows now 1-H / now 4-H frequently have sparse sampling gaps—prefer now 7-d for reliable trend baselines); fresh (default false: reuse a saved snapshot under 360 min); validate (default false: add verdict; anchor automatic by region and window); points (default false: include the full interest series); full (default false: return all regions and diff.regionMoves instead of top 10); timeoutMs (optional, 1000–60000; Explore default ${DEFAULT_EXPLORE_TIMEOUT_MS}). Requests use web search and category 0; calibration baselines cover only web search/category 0. Output: ok, schemaVersion, status (ok|no_data|partial|blocked|error), term, summary (embeds ", cached <N>m ago" or ", cached <N>h ago" when meta.cached is true and ageMin >= 5), filter{geo,time,category,property}, interest{average,latest,settledLatest,peak,gapCount,points?[{t,value,gap?}]} (points omitted by default; set points=true), tables{popular[{rank,query,value,formattedValue}], rising[{rank,query,value,formattedValue,breakout}]} (rising[].value is Google Trends raw percent-growth number, e.g. 250 = +250%, and values >= 5000 such as 282150 display as "Breakout" in formattedValue, NOT search volume; use trends_compare(..., calibrate: true) for sub-term daily search estimates), regions[{geo,name,value}] (capped to top 10 by default; set full=true for all), verdict? {label,confidence,reasons,ruleVersion,basis{source,settledPoints,gapPoints,gapRatio,calibrationStatus?},traffic{unit:"searches/day",average,latest,settledLatest,peak,low,high,gapCount}|null,anchor{term,dailySearches,ratio,band,note},warnings?,freshSpike?,trendingNow?,retryAfterSec?} (ruleVersion 2; shares verdictFor and reliability gates with trends_snapshot; interest.average < 1 with empty Popular/Rising tables or >=50% settled sampling gaps with empty Popular/Rising tables returns low-confidence no_data with null numeric traffic and ratio; any gapRatio >= 0.5 or uncalibrated/non-positive ratio nulls numeric traffic and ratio with basis.source "interest_score_only" and calibrationStatus "unavailable"; short hourly windows with >50% zero settled buckets suppress false spiking and attach a warning; verdict.warnings stays on verdict and is not duplicated in meta.warnings; cached snapshots reuse matching saved validation without re-querying), diff (current vs latest usable prior successful snapshot, including on cache hits; case-insensitive keyword matching, original display spelling; regionMoves capped to top 10 largest |fromRank - toRank| moves by default with full=true for all; null with diffReason for failed/no-data current data, no usable prior success, or incompatible history; failures are saved for diagnostics but never reused as cache or diff baselines; use fresh=true to save a new snapshot), error?{code,message,retryAfterSec?}, meta{cached,ageMin,fetchedAt,snapshotId,exploreUrl,regionsTotal?,regionMovesTotal?,warnings?}.`;
const SNAPSHOT_DOC = `${REGIONAL_CALIBRATION_GUIDANCE} Input: term (required); geo (default US; "" = Worldwide; supported country codes are normalized to uppercase); time (same enum, default now 7-d; note: minute-level short windows now 1-H / now 4-H frequently have sparse sampling gaps—prefer now 7-d / traffic7d for reliable daily volume and trend baselines); anchor (optional; omit for automatic multi-tier selection by region and window; an explicit anchor forces both the primary and 7-day fetches); fresh (default false: reuse a saved snapshot under 360 min); svg (default false: embed inline SVG text; chart/chart7d.svg is "" by default and chart.path is still written—set svg=true when inline SVG text is needed directly instead of chart.path); points (default false: include series.points, series.anchorPoints, and calibration.series[*].points/range.points; omitted by default to keep context compact while keeping series.pointCount and calibration summaries); tz (IANA time zone for chart labels; default GTFA_TZ, then UTC; invalid names return INVALID_INPUT); timeoutMs (optional, 1000–60000; Explore default ${DEFAULT_EXPLORE_TIMEOUT_MS}). Primary and now 7-d requests use web search/category 0; calibration baselines cover only web search/category 0. One shared-scale interest comparison [term, anchor] plus the term's Popular/Rising related queries, with automatic second-round multi-tier anchor retry when no explicit anchor is pinned and round 1 is out of range. A BLOCKED/RATE_LIMITED primary skips the extra now 7-d fetch. Output: ok, schemaVersion, status (ok|no_data|partial|blocked|error), term, summary (embeds ", cached <N>m ago" or ", cached <N>h ago" inside the region/window tag when meta.cached is true and ageMin >= 5), filter{geo,time,category,property}, windowNote? (present on now 1-H / now 4-H envelopes advising traffic7d), anchor{term,dailySearches,tolerance,level,ratio,source,note} (primary window; level keeps 2 decimals; ratio null when the anchor is too sparse/weak or calibration.status is "unavailable" with reasonCode "samples" or "anchor"), anchor7d{term,dailySearches,tolerance,level,ratio,source,note} (the extra now 7-d window and the baseline it used; equals anchor when time is already now 7-d, and is baseline-only when the 7-day fetch is unavailable), traffic{unit:"searches/day",average,latest,settledLatest,peak,low,high,gapCount} (numeric fields null without calibration, when the anchor reliability gate fails, when calibration.status is "unavailable" (reasonCode "samples" or "anchor"), or when term average < 1 and Popular/Rising tables are empty (low-confidence no_data)), calibration?{status,reasonCode,catalogVersion,settledOnly,anchor?,series,rounds?} (calibration.series[*].points and range.points are omitted unless points=true), series{pointCount,anchorPointCount,points?[{t,score,traffic,gap?}],anchorPoints?[{t,score}]} (points and anchorPoints omitted by default; set points=true), chart{svg,path}, chart7d{svg,path,reason?} (always present: the now 7-d curve, same calibration; reuses chart when time is already now 7-d; \`{svg:"",path:null,reason}\` when the 7-day fetch is unavailable or chart file writing is disabled/fails), traffic7d{same fields as traffic} (always present; null numeric fields when the 7-day fetch is unavailable), tables{popular[{rank,query,value,formattedValue,estDaily}],rising[{rank,query,value,formattedValue,breakout,estDaily}],note?} (rising[].value is Google Trends raw percent-growth number, e.g. 250 = +250%, values >= 5000 such as 282150 display as "Breakout" in formattedValue, NOT search volume; tables.*.estDaily is always null because related queries are intra-group relative scores rather than shared-scale volume—tables.note points to trends_compare(..., calibrate: true) for sub-term daily search estimates whenever popular or rising is non-empty), verdict{label,confidence,reasons,prioritize,ruleVersion,basis{source,settledPoints,gapPoints,gapRatio,calibrationStatus?},warnings?} (ruleVersion 2; gapRatio >= 0.5 with empty Popular/Rising tables returns low-confidence no_data with null traffic, and >= 0.5 with related queries forces flat with low confidence and null traffic; when calibration is unavailable, basis.source is "interest_score_only", basis.calibrationStatus is "unavailable", and confidence is capped at "mid"; verdict.warnings stays on verdict and is not duplicated in meta.warnings), error?{code,message,retryAfterSec?}, meta{cached,ageMin,fetchedAt,snapshotId,exploreUrl,warnings?}.`;
const COMPARE_DOC = `Input: keywords (1-5 distinct, required); geo (default US; "" = Worldwide; supported country codes are normalized to uppercase); time (same enum, default now 7-d); calibrate (default false: run multi-tier MEKA batch volume calibration and attach batchVolume with per-keyword estimated searches/day—also the recommended way to get daily search estimates for sub-terms/related queries from trends_ask or trends_snapshot, where tables.*.estDaily is null); timeoutMs (optional, 1000–60000; Explore default ${DEFAULT_EXPLORE_TIMEOUT_MS}). Requests use web search and category 0. Output: ok, schemaVersion, status (ok|partial|error), filter{geo,time}, summary (one line; marks peers <=5% of a >=50 leader peak as "<5% of peak (scale compressed)"; with calibrate=true it ends with "; calibrated (<catalog version>): <keyword> ≈ <N>k/d (via <anchor>), ..." naming each keyword's calibrated searches/day and the single-scale ladder anchor it used, e.g. "gemini 4 ≈ 91.2k/d (via sudoku)"; unchanged when calibrate=false), series[{keyword,points[{t,value}],average,latest,peak}], batchVolume?{requestId,baselineCatalogRevision?,series,rounds,runs,complete,error?}, error?{code,message,retryAfterSec?}, meta{fetchedAt,upstreamRequests,durationMs,warnings} (warnings notes scale compression and incomplete batch calibration with calibrated counts and unavailable keyword reasons). Values are relative 0-100 across all keywords in the call; latest/peak are gap-aware.`;
const trendingDoc = () => `Input: geos (list of up to 30 country codes, uppercased and deduped in order | "default" | "all"; default "default" = ${DEFAULT_TRENDING_GEOS.map(g => g.code).join(' ')}); hours (Trending Now window in hours, 4|24|48|168, default 24; not the Explore time enum); limit (per geo, default 10); relatedLimit (0–100, default 5: max relatedQueries per item when full=false; truncated items include relatedQueriesTotal); full (default false: return full relatedQueries per item); timeoutMs (optional, 1000–60000; Trending Now default 15000). Stops after the first block. Supported geos: ${TRENDING_GEOS.map(g => g.code).join(' ')}. Output: ok, schemaVersion, status (ok|partial|error), hours, geos, summary{geos,ok,failed}, byGeo[{geo,ok,fetchedAt,items[{rank,title,query,traffic,trafficLabel,growthPct,growthLabel,growthCapped?,startedAt,endedAt,active,categories,relatedQueries,relatedQueriesTotal?,newsCount,link}],error?}] (growthPct is Google Trends' upstream percentage growth capped at ${TRENDING_GROWTH_CAP_PCT}, so >= ${TRENDING_GROWTH_CAP_PCT}% means "1000%+" rather than an exact 10x rise; read growthLabel e.g. "1000%+" and growthCapped: true), error? (first failure), meta{fetchedAt}.`;

/** The four agent-facing tools. Everything else stays in the library. */
export const PRIMARY_TOOLS = ['trends_ask', 'trends_compare', 'trends_now', 'trends_snapshot'] as const;

/** Create the transport-neutral tool list used by the MCP server and the dsh plugin. */
export function createTools(options: ToolsOptions = {}): GtfaTool[] {
  const transport = options.transport ?? createDefaultTransport();
  const limiter = options.limiter ?? new RateLimiter({ ...options, minIntervalMs: options.minIntervalMs ?? 1500 });
  const defaultGeo = options.defaultGeo !== undefined ? options.defaultGeo.trim() : DEFAULTS.geo;
  const anchorOverride = options.anchor?.trim() || undefined;
  const live = (geo?: string, context?: ToolCallContext): Required<Pick<ToolLiveSettings, 'defaultGeo' | 'cache' | 'snapshotDir' | 'chartDir'>> & Pick<ToolLiveSettings, 'anchor' | 'baselines'> => {
    const values = context?.settings ?? options.settings?.(geo) ?? {};
    return {
      defaultGeo: values.defaultGeo !== undefined ? values.defaultGeo.trim() : defaultGeo,
      anchor: values.anchor?.trim() || anchorOverride,
      baselines: values.baselines ?? options.baselines,
      cache: values.cache ?? true,
      snapshotDir: values.snapshotDir?.trim() || options.snapshotDir?.trim() || '.gtfa/snapshots',
      chartDir: values.chartDir !== undefined ? values.chartDir : options.chartDir !== undefined ? options.chartDir : '.gtfa/charts',
    };
  };
  const geoField = options.settings ? z.string().trim().optional() : z.string().default(defaultGeo);
  const scoped = (context: ToolCallContext | undefined, timeoutMs?: number) => {
    throwIfAborted(context?.signal);
    const signal = context?.signal ?? options.signal;
    const effectiveDefaultMaxRetries = context?.maxRetries === 0 ? 0 : options.defaultMaxRetries;
    const scopedTransport: Transport = signal
      ? request => transport({ ...request, signal })
      : transport;
    const client = new TrendsClient({ ...options, transport: scopedTransport, limiter, signal, timeoutSurface: 'tool', ...(effectiveDefaultMaxRetries !== undefined ? { defaultMaxRetries: effectiveDefaultMaxRetries } : {}) });
    const query = (input: unknown) => {
      const body = input && typeof input === 'object' ? { ...(input as Record<string, unknown>) } : {};
      return queryTrends(timeoutMs !== undefined ? { ...body, timeoutMs } : input, { client, signal });
    };
    return { client, query, shared: { ...options, transport: scopedTransport, limiter, signal, timeoutSurface: 'tool' as const, ...(effectiveDefaultMaxRetries !== undefined ? { maxRetries: effectiveDefaultMaxRetries } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) } };
  };

  const ask: GtfaTool = {
    name: 'trends_ask',
    description: 'Ask about one term. ' + ASK_DOC + guidance,
    inputSchema: z.object({
      term: z.string().trim().min(1).max(100),
      geo: geoField,
      time: time.default(DEFAULTS.time),
      fresh: z.boolean().default(false),
      validate: z.boolean().default(false),
      points: z.boolean().default(false),
      full: z.boolean().default(false),
      timeoutMs: timeoutMsField,
    }),
    async execute(raw, context) {
      const parsed = ask.inputSchema.safeParse(raw ?? {});
      if (!parsed.success) return zodRejectionEnvelope(parsed.error);
      const { term, geo, time: range, fresh, validate, points, full, timeoutMs } = parsed.data as { term: string; geo?: string; time: (typeof TIME_RANGES)[number]; fresh: boolean; validate: boolean; points: boolean; full: boolean; timeoutMs?: number };
      const settings = live(geo, context);
      const { query, shared } = scoped(context, timeoutMs);
      const store = new SnapshotStore(settings.snapshotDir);
      const filter = { geo: geo !== undefined ? geo.trim() : settings.defaultGeo, time: range, category: DEFAULTS.category, property: DEFAULTS.property };
      const refresh = fresh || settings.cache === false ? 'always' : undefined;
      let snap: TermSnapshot | undefined, history: TermSnapshot[] | undefined, cached = false, ageMin = 0, verdict: Record<string, unknown> | undefined;
      if (validate) {
        const [v] = await validateTerms([term], { filter, store, refresh, query, anchor: settings.anchor, baselines: settings.baselines, trendingFetch: input => fetchTrending(input, shared) });
        history = await store.history(term, filter);
        snap = history.find(snapshot => snapshot.id === v.snapshotId);
        cached = v.source === 'cache'; ageMin = Math.max(0, (Date.now() - Date.parse(v.fetchedAt)) / 60000);
        verdict = verdictEnvelope(v);
        if (!snap) return response({ ok: false, schemaVersion: SCHEMA_VERSION, status: v.verdict, term, filter: { ...filter, property: 'web' }, verdict, diff: null, diffReason: 'No snapshot', meta: { cached: false, fetchedAt: v.fetchedAt } });
      } else {
        const a = await askTerm(term, { filter, store, refresh, query });
        snap = a.snapshot; cached = a.source === 'cache'; ageMin = a.ageMin;
      }
      snap = { ...snap, term };
      const diff = snapshotDiff(snap, history ?? await store.history(term, filter));
      return response(blockedVerdict(askEnvelope(snap, { cached, ageMin, verdict, ...diff, includePoints: points, full })));
    },
  };

  const snapshot: GtfaTool = {
    name: 'trends_snapshot',
    description: 'Calibrated searches/day snapshot for one term against a shared-scale anchor. ' + SNAPSHOT_DOC + guidance,
    inputSchema: z.object({
      term: z.string().trim().min(1).max(100),
      geo: geoField,
      time: time.default(DEFAULTS.time),
      anchor: z.string().trim().min(1).max(100).optional(),
      fresh: z.boolean().default(false),
      svg: z.boolean().default(false),
      points: z.boolean().default(false),
      tz: z.string().trim().min(1).max(100).optional(),
      timeoutMs: timeoutMsField,
    }),
    async execute(raw, context) {
      const parsed = snapshot.inputSchema.safeParse(raw ?? {});
      if (!parsed.success) return zodRejectionEnvelope(parsed.error);
      const { term, geo, time: range, anchor, fresh, svg, points, tz, timeoutMs } = parsed.data as { term: string; geo?: string; time: (typeof TIME_RANGES)[number]; anchor?: string; fresh: boolean; svg: boolean; points: boolean; tz?: string; timeoutMs?: number };
      const settings = live(geo, context);
      const { client, query } = scoped(context, timeoutMs);
      const store = new SnapshotStore(settings.snapshotDir);
      const filter = { geo: geo !== undefined ? geo.trim() : settings.defaultGeo, time: range, category: DEFAULTS.category, property: DEFAULTS.property };
      try {
        const forcedAnchor = anchor ?? settings.anchor;
        const refresh = fresh || settings.cache === false ? 'always' : undefined;
        const a = await fetchTrafficSnapshot(term, { filter, store, anchor: forcedAnchor, baselines: settings.baselines, refresh, query, timeZone: tz });
        const env = await trafficSnapshotEnvelope(a.snapshot, { cached: a.source === 'cache', ageMin: a.ageMin, baselines: settings.baselines, chartDir: settings.chartDir, week: a.week, weekAnchor: forcedAnchor, svg, timeZone: tz, ...(a.weekError ? { weekError: a.weekError } : {}) });
        const volFilter = volumeFilter(filter.geo, filter.time);
        const calibrated = await applySnapshotMultiTierCalibration(a.snapshot, env, {
          ...(forcedAnchor ? { anchor: forcedAnchor } : {}),
          ...(settings.baselines ? { baselines: settings.baselines } : {}),
          svg,
          points,
          ...(tz !== undefined ? { timeZone: tz } : {}),
          runCompare: keywords => compareTrends(keywords, {
            geo: volFilter.geo,
            timeRange: filter.time,
            category: DEFAULTS.category,
            searchType: 'web',
            dataTypes: ['interestOverTime'],
            client,
            signal: context?.signal,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          } as never),
        });
        return response(calibrated);
      } catch (e) {
        if (isAbortError(e)) throw e;
        if (context?.signal?.aborted) throw abortError(context.signal);
        return response(trafficSnapshotError(term, e instanceof Error ? e.message : String(e), filter));
      }
    },
  };

  const compare: GtfaTool = {
    name: 'trends_compare',
    description: 'Compare relative search interest for 1–5 distinct keywords (e.g. a candidate against an anchor). ' + COMPARE_DOC + guidance,
    inputSchema: z.object({
      keywords: z.array(z.string().trim().min(1).max(100)).min(1).max(5),
      geo: geoField,
      time: time.default(DEFAULTS.time),
      calibrate: z.boolean().default(false),
      fresh: z.boolean().default(false),
      timeoutMs: timeoutMsField,
    }),
    async execute(raw, context) {
      const parsed = compare.inputSchema.safeParse(raw ?? {});
      if (!parsed.success) return zodRejectionEnvelope(parsed.error);
      const { keywords, geo, time: range, calibrate, timeoutMs } = parsed.data as { keywords: string[]; geo?: string; time: (typeof TIME_RANGES)[number]; calibrate: boolean; timeoutMs?: number };
      const settings = live(geo, context);
      const geoValue = (geo !== undefined ? geo.trim() : settings.defaultGeo).toUpperCase();
      const { client } = scoped(context, timeoutMs);
      const dup = findDuplicateKeyword(keywords);
      if (dup !== undefined) return response({ ok: false, schemaVersion: SCHEMA_VERSION, status: 'error', filter: { geo: geoValue, time: range }, series: [], error: { code: 'INVALID_INPUT', message: `duplicate keyword: "${dup.trim()}"; each keyword must be unique` }, meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 0, durationMs: 0, warnings: [] } });
      const r = await compareTrends(keywords, { geo: geoValue, timeRange: range, category: DEFAULTS.category, searchType: 'web', dataTypes: ['interestOverTime'], client, signal: context?.signal, ...(context?.maxRetries === 0 ? { maxRetries: 0 } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) } as never);
      const env = compareEnvelope(keywords, r, { geo: geoValue, time: range });
      if (!calibrate || !env.ok) return response(env);
      const synthetic: SavedQuery = {
        record: {
          id: 'inline-compare',
          createdAt: env.meta.fetchedAt,
          tool: 'trends_compare',
          source: 'agent',
          terms: keywords,
          geo: geoValue,
          time: range,
          status: env.status,
          egress: 'local',
          cached: false,
          fetchedAt: env.meta.fetchedAt,
          errorCode: null,
          durationMs: env.meta.durationMs,
          costUsd: null,
          actorRunId: null,
        },
        result: env as unknown as Record<string, unknown>,
      };
      const batchVolume = await estimateBatch(
        synthetic,
        { geo: geoValue, ...(settings.anchor ? { anchor: settings.anchor } : {}), ...(settings.baselines ? { baselines: settings.baselines } : {}) },
        'inline-compare',
        async batchKeywords => {
          const batchRes = await compareTrends(batchKeywords, {
            geo: geoValue, timeRange: range, category: DEFAULTS.category, searchType: 'web',
            dataTypes: ['interestOverTime'], client, signal: context?.signal,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          } as never);
          return compareEnvelope(batchKeywords, batchRes, { geo: geoValue, time: range }) as unknown as Record<string, unknown>;
        },
        async () => {},
        async () => null,
      );
      if (batchVolume.error === 'BLOCKED' || batchVolume.error === 'RATE_LIMITED') {
        return response({
          ...env,
          ok: false,
          status: 'blocked',
          error: {
            code: batchVolume.error,
            message: batchVolume.errorMessage ?? (batchVolume.error === 'RATE_LIMITED'
              ? 'Google Trends rate limit (HTTP 429) during calibration comparison.'
              : 'Google Trends blocked calibration comparison.'),
            ...(batchVolume.retryAfterSec !== undefined ? { retryAfterSec: batchVolume.retryAfterSec } : {}),
          },
          batchVolume,
        });
      }
      if (!batchVolume.complete) {
        const unavailable = keywords.flatMap(kw => {
          const reading = batchVolume.series.find(s => normalizeTerm(s.keyword) === normalizeTerm(kw));
          const isCalibrated = reading != null && (reading.traffic.average != null || reading.below != null);
          if (isCalibrated) return [];
          const reason = reading?.reason ?? batchVolume.error ?? 'unavailable';
          return [`${kw} [${reason}]`];
        });
        const calibratedCount = keywords.length - unavailable.length;
        const warning = `Calibration incomplete (${calibratedCount}/${keywords.length} keywords calibrated; unavailable: ${unavailable.join(', ')})`;
        return response({
          ...env,
          summary: calibratedCompareSummary(env.summary, keywords, batchVolume),
          meta: { ...env.meta, warnings: [...env.meta.warnings, warning] },
          batchVolume,
        });
      }
      return response({ ...env, summary: calibratedCompareSummary(env.summary, keywords, batchVolume), batchVolume });
    },
  };

  const now: GtfaTool = {
    name: 'trends_now',
    description: 'Trending Now for one or more countries, fetched sequentially. ' + trendingDoc() + guidance,
    inputSchema: z.object({
      geos: z.union([z.array(z.string()).min(1), z.literal('default'), z.literal('all')]).default('default'),
      hours: hours.default(24),
      limit: nonnegative.default(10),
      relatedLimit: z.number().int().min(0).max(100).default(5),
      full: z.boolean().default(false),
      timeoutMs: timeoutMsField,
    }),
    async execute(raw, context) {
      const parsed = now.inputSchema.safeParse(raw ?? {});
      if (!parsed.success) return zodRejectionEnvelope(parsed.error);
      const { geos, hours: window, limit, relatedLimit, full, timeoutMs } = parsed.data as { geos: string[] | 'default' | 'all'; hours: TrendingHours; limit: number; relatedLimit: number; full: boolean; timeoutMs?: number };
      const { shared } = scoped(context, timeoutMs);
      let list: string[];
      try { list = normalizeTrendingGeos(geos); }
      catch (error) { return response(invalidInputEnvelope(error instanceof Error ? error.message : 'invalid geos')); }
      const r = await listTrending({ geos: list, hours: window, limit }, { ...shared, stopOnBlocked: true });
      return response(nowEnvelope(r.results, window, { relatedLimit, full }));
    },
  };

  return [ask, snapshot, compare, now];
}
