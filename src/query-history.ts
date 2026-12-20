import { recoverComparisonCurves } from './dashboard-batch.js';
import type { BatchResult } from './batch-types.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { normalizeTerm, row, rows } from './dashboard-volume.js';
import type { EgressMode } from './options.js';
import type { QueryRecord, QueryToolName, SavedQuery, VolumeCheck } from './query-history-types.js';
export type { QueryRecord, SavedQuery } from './query-history-types.js';

export const HISTORY_LIMIT = 1000;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const object = (v: unknown): Record<string, unknown> => isPlainObject(v) ? v : {};
const positiveNumber = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
const isValidRecordMeta = (record: unknown, expectedId: string): record is QueryRecord =>
  isPlainObject(record) && record.id === expectedId && Array.isArray(record.terms) &&
  typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt));
const isVolumeCheck = (v: unknown): v is VolumeCheck =>
  isPlainObject(v) && typeof v.keyword === 'string' && typeof v.requestId === 'string' && typeof v.createdAt === 'string' &&
  (v.actorRunId === null || v.actorRunId === undefined || typeof v.actorRunId === 'string') &&
  (v.costUsd === null || v.costUsd === undefined || (typeof v.costUsd === 'number' && Number.isFinite(v.costUsd))) &&
  (v.estimate === undefined || isPlainObject(v.estimate));
function extractDailyVolume(result: Record<string, unknown>, checks?: readonly VolumeCheck[]): number | null {
  for (const item of rows(row(result.batchVolume).series)) {
    const avg = positiveNumber(row(item.traffic).average);
    if (avg !== null) return avg;
  }
  for (const check of [...(checks ?? [])].reverse()) {
    const avg = positiveNumber(row(row(check.estimate).traffic).average);
    if (avg !== null) return avg;
  }
  for (const item of rows(row(result.calibration).series)) {
    const avg = positiveNumber(row(item.traffic).average);
    if (avg !== null) return avg;
  }
  return positiveNumber(row(result.traffic).average);
}
function reconcileDailyVolume(record: QueryRecord, result: Record<string, unknown>, checks?: readonly VolumeCheck[]): boolean {
  const dailyVolume = extractDailyVolume(result, checks);
  if ((record.dailyVolume ?? null) === dailyVolume) return false;
  if (dailyVolume === null) delete record.dailyVolume;
  else record.dailyVolume = dailyVolume;
  return true;
}
const queues = new Map<string, Promise<unknown>>();
const VOLUME_SUFFIX = '.volume.json';
const FILE_SUFFIXES = ['.json', '.meta.json', VOLUME_SUFFIX];
/** Files without a valid `.meta.json` younger than this are never swept (a concurrent writer may still be mid-save). */
const ORPHAN_GRACE_MS = 60_000;
const ARTIFACT_NAME = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\.meta|\.volume)?\.json$/;

async function writeJson(path: string, value: unknown) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    const safe = JSON.stringify(value).replace(/https?:\/\/[^\s/@"]+@/gi, 'https://***@').replace(/apify_api_[a-zA-Z0-9_-]+/g, '[redacted]');
    await writeFile(temp, safe, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}

/** Local query journal, separate from the calibration/cache store. No user paths are accepted by its API. */
export class QueryHistoryStore {
  readonly directory: string;
  constructor(snapshotDir: string) { this.directory = resolve(snapshotDir, '.query-history'); }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const previous = queues.get(this.directory) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    queues.set(this.directory, task);
    void task.finally(() => { if (queues.get(this.directory) === task) queues.delete(this.directory); }).catch(() => {});
    return task;
  }
  private async entries(includeVolume = false): Promise<QueryRecord[]> {
    let names: string[];
    try { names = await readdir(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const files = new Set(names);
    const metadata = names.filter(name => name.endsWith('.meta.json') && ID.test(name.slice(0, -10)));
    const rows: Array<QueryRecord | null> = [];
    for (let offset = 0; offset < metadata.length; offset += 32) {
      rows.push(...await Promise.all(metadata.slice(offset, offset + 32).map(async name => {
        try {
          const rawRecord: unknown = JSON.parse(await readFile(join(this.directory, name), 'utf8'));
          if (!isValidRecordMeta(rawRecord, name.slice(0, -10))) return null;
          const record = rawRecord;
          if (!includeVolume || !files.has(record.id + VOLUME_SUFFIX)) return record;
          const checks = await this.volumeChecks(record.id);
          const volumeRuns = checks.filter(check => check.actorRunId).map(({ actorRunId, costUsd, createdAt }) => ({ actorRunId, costUsd, createdAt }));
          const checkedVolume = extractDailyVolume({}, checks);
          const existingRuns = Array.isArray(record.volumeRuns) ? record.volumeRuns : [];
          return { ...record, ...(record.dailyVolume == null && checkedVolume !== null ? { dailyVolume: checkedVolume } : {}), volumeRuns: [...existingRuns, ...volumeRuns] };
        } catch { return null; }
      })));
    }
    return rows.filter((row): row is QueryRecord => row !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }
  async list(): Promise<QueryRecord[]> { return this.serial(async () => (await this.entries(true)).slice(0, HISTORY_LIMIT)); }
  private async volumeChecks(id: string): Promise<VolumeCheck[]> {
    try {
      const value = JSON.parse(await readFile(join(this.directory, id + VOLUME_SUFFIX), 'utf8')) as unknown;
      return Array.isArray(value) ? value.filter(isVolumeCheck) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return [];
      throw error;
    }
  }
  private async read(id: string): Promise<SavedQuery | null> {
    try {
      const rawRecord: unknown = JSON.parse(await readFile(join(this.directory, `${id}.meta.json`), 'utf8'));
      const rawResult: unknown = JSON.parse(await readFile(join(this.directory, `${id}.json`), 'utf8'));
      if (!isValidRecordMeta(rawRecord, id) || !isPlainObject(rawResult)) return null;
      const record = rawRecord;
      const result = rawResult;
      const volumeChecks = await this.volumeChecks(id);
      const saved = { record, result, ...(volumeChecks.length ? { volumeChecks } : {}) };
      recoverComparisonCurves(saved);
      return saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    }
  }
  async get(id: string): Promise<SavedQuery | null> {
    if (!ID.test(id)) return null;
    return this.serial(async () => {
      const saved = await this.read(id);
      if (!saved) return null;
      if (saved.record.dailyVolume == null && saved.volumeChecks?.length) {
        const checkedVolume = extractDailyVolume({}, saved.volumeChecks);
        if (checkedVolume !== null) return { ...saved, record: { ...saved.record, dailyVolume: checkedVolume } };
      }
      return saved;
    });
  }
  async previousCalibration(term: string, geo: string, time: string): Promise<SavedQuery | null> {
    return this.serial(async () => {
      for (const record of await this.entries()) {
        if (record.geo !== geo || record.time !== time || !record.terms.some(t => normalizeTerm(t) === normalizeTerm(term))) continue;
        const saved = await this.read(record.id);
        const estimate = rows(row(saved?.result.calibration).series).find(s => normalizeTerm(String(s.keyword)) === normalizeTerm(term));
        if (rows(row(saved?.result.batchVolume).series).some(s => normalizeTerm(String(s.keyword)) === normalizeTerm(term) && typeof row(s.traffic).average === 'number')) return saved;
        if (estimate?.anchor || estimate?.range || saved?.volumeChecks?.some(c =>
          normalizeTerm(c.keyword) === normalizeTerm(term) && (c.estimate?.anchor || c.estimate?.range))) return saved;
      }
      return null;
    });
  }
  async saveBatch(id: string, batch: BatchResult) {
    if (!ID.test(id)) return null;
    return this.serial(async () => {
      const saved = await this.read(id);
      if (!saved) return null;
      saved.result.batchVolume = batch;
      await writeJson(join(this.directory, id + '.json'), saved.result);
      const runs = new Map((Array.isArray(saved.record.volumeRuns) ? saved.record.volumeRuns : []).map(run => [run.actorRunId, run]));
      for (const run of batch.runs) runs.set(run.actorRunId, run);
      let metaChanged = false;
      if (batch.runs.length) {
        saved.record.volumeRuns = [...runs.values()];
        metaChanged = true;
      }
      // A fresh retry replaces the old batch, including any partial estimate.
      // Preserve values still backed by a calibration or a separate volume check.
      if (reconcileDailyVolume(saved.record, saved.result, saved.volumeChecks)) {
        metaChanged = true;
      }
      if (metaChanged) {
        await writeJson(join(this.directory, id + '.meta.json'), saved.record);
      }
      return saved;
    });
  }
  async saveVolumeCheck(id: string, check: VolumeCheck): Promise<SavedQuery | null> {
    if (!ID.test(id)) return null;
    return this.serial(async () => {
      const saved = await this.read(id);
      if (!saved) return null;
      const volumeChecks = [...(saved.volumeChecks ?? [])];
      const index = volumeChecks.findIndex(previous => previous.requestId === check.requestId);
      if (index === -1) volumeChecks.push(check);
      else volumeChecks[index] = check;
      await writeJson(join(this.directory, id + VOLUME_SUFFIX), volumeChecks);
      if (reconcileDailyVolume(saved.record, saved.result, volumeChecks)) {
        await writeJson(join(this.directory, id + '.meta.json'), saved.record);
      }
      return { ...saved, volumeChecks };
    });
  }
  private async remove(ids: readonly string[]): Promise<void> {
    await Promise.all(ids.flatMap(id => FILE_SUFFIXES.map(suffix => unlink(join(this.directory, `${id}${suffix}`)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }))));
  }
  /** True only when `<id>.meta.json` is absent, unparseable, or has the wrong shape; any other I/O error keeps the id. */
  private async metaIsMissingOrInvalid(id: string): Promise<boolean> {
    try {
      const record: unknown = JSON.parse(await readFile(join(this.directory, `${id}.meta.json`), 'utf8'));
      return !isValidRecordMeta(record, id);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError;
    }
  }
  /**
   * Delete artifacts (`<id>.json`, `<id>.volume.json`, corrupt `<id>.meta.json`) that have no valid metadata, e.g. left by a crash
   * between writing the result and its metadata. Only files older than ORPHAN_GRACE_MS are removed, so another process that has
   * just written `<id>.json` and not yet its metadata never loses its result; anything left over is swept by a later save.
   */
  private async sweepOrphans(valid: ReadonlySet<string>): Promise<void> {
    let names: string[];
    try { names = await readdir(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const orphanIds = new Set<string>();
    for (const name of names) {
      const id = ARTIFACT_NAME.exec(name)?.[1];
      if (id && !valid.has(id)) orphanIds.add(id);
    }
    const now = Date.now();
    const expired: string[] = [];
    for (const id of orphanIds) {
      // Only provably metadata-less ids are orphans; a transient read failure (EACCES/EIO/EMFILE) must never cost valid history.
      if (!await this.metaIsMissingOrInvalid(id)) continue;
      let newest = 0;
      for (const suffix of FILE_SUFFIXES) {
        try { newest = Math.max(newest, (await stat(join(this.directory, `${id}${suffix}`))).mtimeMs); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      if (now - newest > ORPHAN_GRACE_MS) expired.push(id);
    }
    await this.remove(expired);
  }
  async save(options: {
    tool: QueryToolName; input: Record<string, unknown>; result: Record<string, unknown>;
    source: QueryRecord['source']; egress: EgressMode; singleVolume?: QueryRecord['singleVolume']; volumeRuns?: QueryRecord['volumeRuns']; defaultGeo: string; startedAt: number;
  }): Promise<QueryRecord> {
    const { tool, input, result } = options;
    const meta = object(result.meta), filter = object(result.filter), error = object(result.error);
    const terms = typeof input.term === 'string' ? [input.term] : Array.isArray(input.keywords) ? input.keywords as string[] : Array.isArray(input.geos) ? input.geos as string[] : [String(input.geos ?? 'default')];
    const cached = meta.cached === true;
    const record: QueryRecord = {
      ...(options.singleVolume ? { singleVolume: options.singleVolume } : {}),
      ...(options.volumeRuns?.length ? { volumeRuns: options.volumeRuns } : {}),
      id: randomUUID(), tool, terms, source: options.source, egress: options.egress,
      geo: tool === 'trends_now' ? (Array.isArray(result.geos) ? result.geos.join(', ') : Array.isArray(input.geos) ? input.geos.join(', ') : String(input.geos ?? 'default')) : String(filter.geo ?? input.geo ?? options.defaultGeo),
      time: String(filter.time ?? input.time ?? (tool === 'trends_now' ? `${input.hours ?? 24}h` : 'now 1-d')),
      status: typeof result.status === 'string' ? result.status : 'error', cached,
      createdAt: new Date(options.startedAt).toISOString(), fetchedAt: typeof meta.fetchedAt === 'string' ? meta.fetchedAt : null,
      durationMs: Math.max(0, Date.now() - options.startedAt),
      actorRunId: !cached && typeof meta.actorRunId === 'string' ? meta.actorRunId : null,
      costUsd: options.egress === 'local' || cached ? 0 : typeof meta.actorUsageUsd === 'number' && Number.isFinite(meta.actorUsageUsd) && meta.actorUsageUsd >= 0 ? meta.actorUsageUsd : null,
      errorCode: typeof error.code === 'string' ? error.code : null,
      ...(() => { const v = extractDailyVolume(result); return v !== null ? { dailyVolume: v } : {}; })(),
    };
    return this.serial(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeJson(join(this.directory, record.id + '.json'), result);
      await writeJson(join(this.directory, record.id + '.meta.json'), record);
      const all = await this.entries();
      const stale = all.slice(HISTORY_LIMIT);
      await this.remove(stale.map(row => row.id));
      await this.sweepOrphans(new Set(all.slice(0, HISTORY_LIMIT).map(row => row.id)));
      return record;
    });
  }
  async clear(ids: readonly string[]): Promise<number> {
    if (ids.some(id => !ID.test(id))) throw new Error('Invalid record id');
    return this.serial(async () => {
      let deleted = 0;
      for (const id of new Set(ids)) {
        let present = false;
        for (const suffix of FILE_SUFFIXES) {
          try { await unlink(join(this.directory, `${id}${suffix}`)); present = true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        if (present) deleted++;
      }
      return deleted;
    });
  }
}
