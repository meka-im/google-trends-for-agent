import { summarizeInterest } from './gaps.js';
import { toCalibrationPoint, type TrafficEstimate } from './calibration.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { queryTrends, type TrendsResponse } from './api.js';
import { isAbortError } from './transport.js';
import type { InterestOverTime, RelatedQueries, GeoResult, GeoRow } from './core.js';
import { resolveFilter, filterInput, settledPoints, type TrendsFilter } from './filter.js';
export interface SnapshotValidation {
  anchorTerm: string;
  dailySearches: number | null;
  tolerance: number | null;
  ratio: number | null;
  band: 'high' | 'mid' | 'low' | null;
  traffic: TrafficEstimate;
  note: string;
  warning?: string;
}
export interface TermSnapshot {
  schema: 'term-snapshot/1'; id: string; term: string; filter: TrendsFilter; fetchedAt: string;
  status: 'ok' | 'no_data' | 'partial' | 'blocked' | 'error'; error?: TrendsResponse['error'];
  /** Upstream stop error from optional widgets on a partial response (prevents batch amplification). */
  stopError?: { code: 'BLOCKED' | 'RATE_LIMITED'; message: string; retryAfterSec?: number };
  /** Upstream warnings retained from the fetch (e.g. a partial response). */
  warnings?: string[];
  interest: { points: { time: string; value: number; hasData?: boolean }[]; latest: number; peak: number; settledLatest: number };
  /** Shared-scale anchor curve captured with the term by trends_snapshot. */
  anchor?: { term: string; points: { time: string; value: number; hasData?: boolean }[] };
  /** Cached anchor calibration validation captured by trends_ask(validate: true). */
  validation?: SnapshotValidation;
  popular: { rank: number; query: string; value: number }[];
  rising: { rank: number; query: string; value: number; formattedValue?: string; breakout: boolean }[];
  regions: { rank: number; code: string; name: string; value: number }[];
}
export const normalizeKeyword = (term: string) => term.trim().toLowerCase();
export const LOW_SAMPLE_WARNING = 'Interest average < 1 and Popular/Rising tables empty; treated as no_data, traffic omitted';

/** An isolated noisy peak without related-query evidence is not usable demand. */
export function isLowSample(s: TermSnapshot): boolean {
  const average = summarizeInterest(s.interest.points, s.filter).average;
  return average !== null && average < 1 && !s.popular.length && !s.rising.length;
}
export function gateLowSample(s: TermSnapshot): TermSnapshot {
  if (!isLowSample(s) || s.error || s.status === 'blocked' || s.status === 'error') return s;
  return { ...s, status: 'no_data', warnings: [...new Set([...(s.warnings ?? []), LOW_SAMPLE_WARNING])] };
}

export async function snapshotTerm(term: string, filter: Partial<TrendsFilter> = {}, opts: { query?: typeof queryTrends } = {}): Promise<TermSnapshot> {
  const f = resolveFilter(filter), query = opts.query ?? queryTrends;
  let r: TrendsResponse;
  try { r = await query({ queries: [term], ...filterInput(f), dataTypes: ['interestOverTime', 'relatedQueries', 'interestBySubregion'] }); }
  catch (e) {
    if (isAbortError(e)) throw e;
    r = { status: 'error', input: term, error: { code: 'NETWORK_ERROR', message: String(e) }, meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 0, durationMs: 0, warnings: [] } };
  }
  const points = ((r.data?.interestOverTime as InterestOverTime)?.timeline ?? []).map(p => toCalibrationPoint(p, 0));
  const related = r.data?.relatedQueries as RelatedQueries | undefined;
  const rows = (r.data?.interestBySubregion as GeoResult<GeoRow>)?.rows ?? [];
  return gateLowSample({ schema: 'term-snapshot/1', id: randomUUID(), term, filter: f, fetchedAt: r.meta.fetchedAt,
    status: ['BLOCKED', 'RATE_LIMITED'].includes(r.error?.code ?? '') ? 'blocked' : r.status === 'partial' ? 'partial' : r.status === 'error' ? 'error' : points.some(p => p.value > 0) ? 'ok' : 'no_data',
    ...(r.error ? { error: r.error } : {}),
    ...(r.meta.stopError ? { stopError: r.meta.stopError } : {}),
    ...(r.meta.warnings.length ? { warnings: [...r.meta.warnings] } : {}),
    interest: { points, latest: points.at(-1)?.value ?? 0, peak: Math.max(0, ...points.map(p => p.value)), settledLatest: settledPoints(points, f).at(-1)?.value ?? 0 },
    popular: (related?.top ?? []).map((p, i) => ({ rank: i + 1, query: p.query, value: p.value })),
    rising: (related?.rising ?? []).map((p, i) => ({ rank: i + 1, query: p.query, value: p.value, formattedValue: p.formattedValue, breakout: /breakout/i.test(p.formattedValue) })),
    regions: [...rows].sort((a, b) => b.values[0] - a.values[0]).map((p, i) => ({ rank: i + 1, code: p.geoCode, name: p.geoName, value: p.values[0] })) });
}
const READONLY_FS_CODES = new Set(['EPERM', 'EACCES', 'EROFS']);
const HISTORY_READ_CONCURRENCY = 8;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function pointsValid(points: unknown): boolean {
  return Array.isArray(points) && points.every(p => isObject(p) && typeof p.time === 'string' &&
    Number.isFinite(p.value) && (p.hasData === undefined || typeof p.hasData === 'boolean'));
}

const nullableFinite = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));
function trafficValid(t: unknown): boolean {
  return isObject(t) && t.unit === 'searches/day' &&
    nullableFinite(t.average) && nullableFinite(t.latest) && nullableFinite(t.settledLatest) &&
    nullableFinite(t.peak) && nullableFinite(t.low) && nullableFinite(t.high) &&
    typeof t.gapCount === 'number' && Number.isInteger(t.gapCount) && t.gapCount >= 0;
}
function validationValid(v: unknown): boolean {
  if (v === undefined) return true;
  return isObject(v) && typeof v.anchorTerm === 'string' &&
    nullableFinite(v.dailySearches) && nullableFinite(v.tolerance) && nullableFinite(v.ratio) &&
    (v.band === null || v.band === 'high' || v.band === 'mid' || v.band === 'low') &&
    trafficValid(v.traffic) && typeof v.note === 'string' &&
    (v.warning === undefined || typeof v.warning === 'string');
}
function errorValid(e: unknown): boolean {
  if (e === undefined) return true;
  return isObject(e) && typeof e.code === 'string' && typeof e.message === 'string' &&
    (e.retryAfterSec === undefined || (typeof e.retryAfterSec === 'number' && Number.isFinite(e.retryAfterSec)));
}
function stopErrorValid(e: unknown): boolean {
  if (e === undefined) return true;
  return isObject(e) && (e.code === 'BLOCKED' || e.code === 'RATE_LIMITED') && typeof e.message === 'string' &&
    (e.retryAfterSec === undefined || (typeof e.retryAfterSec === 'number' && Number.isFinite(e.retryAfterSec)));
}

function isSnapshotShape(v: unknown): v is TermSnapshot {
  const queries = (rows: unknown, rising = false) => Array.isArray(rows) && rows.every(q =>
    isObject(q) && typeof q.query === 'string' && Number.isFinite(q.value) &&
    (!rising || ((q.formattedValue === undefined || typeof q.formattedValue === 'string') && typeof q.breakout === 'boolean')));
  return isObject(v) && typeof v.id === 'string' && typeof v.term === 'string' &&
    typeof v.fetchedAt === 'string' && Number.isFinite(Date.parse(v.fetchedAt)) &&
    typeof v.status === 'string' && ['ok', 'no_data', 'partial', 'blocked', 'error'].includes(v.status) &&
    errorValid(v.error) && stopErrorValid(v.stopError) && validationValid(v.validation) &&
    isObject(v.filter) && typeof v.filter.geo === 'string' && typeof v.filter.time === 'string' &&
    isObject(v.interest) && pointsValid(v.interest.points) &&
    (v.anchor === undefined || (isObject(v.anchor) && typeof v.anchor.term === 'string' && pointsValid(v.anchor.points))) &&
    queries(v.popular) && queries(v.rising, true) && Array.isArray(v.regions) &&
    v.regions.every(region => isObject(region) && typeof region.code === 'string' && typeof region.name === 'string' && Number.isFinite(region.rank) && Number.isFinite(region.value)) &&
    (v.warnings === undefined || (Array.isArray(v.warnings) && v.warnings.every(w => typeof w === 'string')));
}

/** Read snapshot files with bounded concurrency; a corrupt/truncated/unreadable file is skipped, never fatal. */
async function readSnapshotFiles(dir: string, files: string[]): Promise<TermSnapshot[]> {
  const out: Array<TermSnapshot | null> = new Array(files.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const i = next++;
      try {
        const value = JSON.parse(await readFile(join(dir, files[i]), 'utf8')) as unknown;
        if (isSnapshotShape(value)) out[i] = value;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (e instanceof SyntaxError || code === 'ENOENT' || code === 'EISDIR' || (code && READONLY_FS_CODES.has(code))) continue;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(HISTORY_READ_CONCURRENCY, files.length) }, worker));
  return out.filter((row): row is TermSnapshot => row !== null);
}

export class SnapshotStore {
  private readonly fallback = new Map<string, TermSnapshot[]>();
  constructor(public dir = '.gtfa/snapshots') {}
  key(term: string, filter: TrendsFilter, anchorTerm?: string) { return normalizeKeyword(term).replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 60) + '-' + createHash('sha256').update(JSON.stringify([normalizeKeyword(term), filter.geo, filter.time, filter.category, filter.property, filter.hl ?? '', ...(anchorTerm ? ['anchor', normalizeKeyword(anchorTerm)] : [])])).digest('hex').slice(0, 16); }
  async save(s: TermSnapshot): Promise<string | null> {
    const key = this.key(s.term, s.filter, s.anchor?.term);
    const stem = s.fetchedAt.replace(/:/g, '-') + '-' + s.id;
    const path = join(this.dir, key, stem + '.json');
    try {
      await atomicJson(path, s);
      return path;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code && READONLY_FS_CODES.has(code)) {
        const existing = this.fallback.get(key) ?? [];
        const rowStem = (row: TermSnapshot) => row.fetchedAt.replace(/:/g, '-') + '-' + row.id;
        this.fallback.set(key, [structuredClone(s), ...existing.filter(row => rowStem(row) !== stem)]);
        return null;
      }
      throw e;
    }
  }
  async history(term: string, filter: Partial<TrendsFilter> = {}, limit = Infinity, anchorTerm?: string): Promise<TermSnapshot[]> {
    const key = this.key(term, resolveFilter(filter), anchorTerm);
    const dir = join(this.dir, key);
    let disk: TermSnapshot[] = [];
    try {
      const files = (await readdir(dir)).filter(f => f.endsWith('.json'));
      // A well-formed file copied from another term or anchor is not a cache hit.
      disk = (await readSnapshotFiles(dir, files)).filter(row => this.key(row.term, row.filter, row.anchor?.term) === key);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && !(code && READONLY_FS_CODES.has(code) && this.fallback.has(key))) throw e;
    }
    const mem = this.fallback.get(key) ?? [];
    if (!mem.length) return disk.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt)).slice(0, limit);
    const byStem = new Map<string, TermSnapshot>();
    const rowStem = (row: TermSnapshot) => row.fetchedAt.replace(/:/g, '-') + '-' + row.id;
    for (const row of disk) byStem.set(rowStem(row), row);
    for (const row of mem) byStem.set(rowStem(row), row);
    return [...byStem.values()].sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt)).slice(0, limit);
  }
  async latest(term: string, filter: Partial<TrendsFilter> = {}, anchorTerm?: string) { return (await this.history(term, filter, 1, anchorTerm))[0] ?? null; }
}
export async function askTerm(term: string, opts: { maxAgeMin?: number; refresh?: 'if-stale' | 'never' | 'always'; store?: SnapshotStore; filter?: Partial<TrendsFilter>; query?: typeof queryTrends } = {}) {
  const store = opts.store ?? new SnapshotStore(), filter = resolveFilter(opts.filter);
  const old = await store.latest(term, filter), age = old ? Math.max(0, (Date.now() - Date.parse(old.fetchedAt)) / 60000) : Infinity;
  if (old && (old.status === 'ok' || old.status === 'no_data') && (opts.refresh === 'never' || opts.refresh !== 'always' && age <= (opts.maxAgeMin ?? 360))) return { snapshot: gateLowSample({ ...old, term }), source: 'cache' as const, ageMin: age };
  if (opts.refresh === 'never') throw new Error('no cached snapshot');
  const snapshot = await snapshotTerm(term, filter, opts); await store.save(snapshot);
  return { snapshot, source: 'live' as const, ageMin: Math.max(0, (Date.now() - Date.parse(snapshot.fetchedAt)) / 60000) };
}
export function diffSnapshots(prev: TermSnapshot, next: TermSnapshot) {
  if (!isSnapshotShape(prev) || !isSnapshotShape(next)) return null;
  if (!matchingSnapshots(prev, next) || !usableDiffSnapshot(prev) || !usableDiffSnapshot(next)) return null;
  const key = normalizeKeyword;
  return { term: next.term, filter: next.filter, from: prev.id, to: next.id,
    newPopular: next.popular.filter(n => !prev.popular.some(p => key(p.query) === key(n.query))).map(p => p.query),
    droppedPopular: prev.popular.filter(p => !next.popular.some(n => key(p.query) === key(n.query))).map(p => p.query),
    newRising: next.rising.filter(n => !prev.rising.some(p => key(p.query) === key(n.query))),
    risingUp: next.rising.flatMap(n => { const p = prev.rising.find(p => key(p.query) === key(n.query)); return p && n.value > p.value ? [{ query: n.query, from: p.value, to: n.value }] : []; }),
    regionMoves: next.regions.flatMap(n => { const p = prev.regions.find(p => p.code === n.code); return p && p.rank !== n.rank ? [{ code: n.code, fromRank: p.rank, toRank: n.rank }] : []; }),
    interestDelta: (() => { const from = summarizeInterest(prev.interest.points, prev.filter).settledLatest, to = summarizeInterest(next.interest.points, next.filter).settledLatest; return { latestFrom: from, latestTo: to, delta: to - from }; })() };
}

/** Only complete, successful data can be a comparison baseline. Failures remain on disk for diagnostics. */
function usableDiffSnapshot(s: TermSnapshot) { return s.status === 'ok' && !s.error && !isLowSample(s); }
function matchingSnapshots(a: TermSnapshot, b: TermSnapshot) {
  const store = new SnapshotStore();
  return store.key(a.term, a.filter, a.anchor?.term) === store.key(b.term, b.filter, b.anchor?.term);
}
export function snapshotDiff(current: TermSnapshot, history: TermSnapshot[]) {
  if (!isSnapshotShape(current) || !usableDiffSnapshot(current)) return { diff: null, diffReason: 'Current snapshot has no usable successful data' };
  const safeHistory = Array.isArray(history) ? history.filter(isSnapshotShape) : [];
  const index = safeHistory.findIndex(s => s.id === current.id);
  const prior = index < 0 ? safeHistory : safeHistory.slice(index + 1);
  const previous = prior.find(s => matchingSnapshots(s, current) && usableDiffSnapshot(s));
  if (!previous) return { diff: null, diffReason: prior.some(s => !matchingSnapshots(s, current))
    ? 'Snapshot history has incompatible term or filters' : prior.length ? 'No usable prior successful snapshot' : 'Need two snapshots' };
  return { diff: diffSnapshots(previous, current) };
}

/** Writes JSON via a unique temp file and rename. */
export async function atomicJson(path: string, value: unknown) { await mkdir(dirname(path), { recursive: true }); const tmp = `${path}.${randomUUID()}.tmp`; try { await writeFile(tmp, JSON.stringify(value, null, 2)); await rename(tmp, path); } finally { await unlink(tmp).catch(() => {}); } }
