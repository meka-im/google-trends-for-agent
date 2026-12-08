import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GTrendsError } from './core.js';
import { abortError, throwIfAborted } from './transport.js';
import { SnapshotStore, atomicJson } from './snapshot.js';
import { ACTOR_REQUEST_PROTOCOL, ACTOR_RESPONSE_KEY, storedSnapshotSchema, type ActorToolRequest } from './actor-request.js';
import { baselinesForActor, defaultAnchorFor } from './traffic.js';
import { BASELINE_CATALOG_REVISION } from './baseline-catalog.js';
import { currentMekaBaselineVersion } from './dsh-baselines.js';
import { projectAskEnvelope, projectNowEnvelope, type GtfaTool, type ToolLiveSettings } from './tools.js';
import { projectSnapshotPoints } from './snapshot-calibration.js';
import { formatCacheAgeSuffix } from './trends-snapshot.js';
import { parseActorRuntime } from './actor-runtime.js';
import { VERSION } from './version.js';
import { describeActorRuntimeDrift } from './version-check.js';
import type { EgressMode } from './options.js';
import type { QueryPhase } from './query-progress.js';
import type { ActorRunStatus } from './query-history-types.js';
import { anyAbortSignal } from './abort-signal.js';

const API = 'https://api.apify.com/v2';
export const ACTOR_RUN_TIMEOUT_SECS = 300;
export const ACTOR_RUN_MEMORY_MB = 256;
const ACTIVE = new Set(['READY', 'RUNNING', 'ABORTING', 'TIMING-OUT']);
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT']);
const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [400, 1200];
const row = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const parseUsage = (run: Record<string, unknown>): number | null =>
  typeof run.usageTotalUsd === 'number' && Number.isFinite(run.usageTotalUsd) && run.usageTotalUsd >= 0 ? run.usageTotalUsd : null;

function sleepWithSignal(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((done, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(abortError(signal)); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); done(); }, Math.max(0, delayMs));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

export interface ActorRunOutcome {
  runId: string;
  actorId: string;
  status: ActorRunStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  usageUsd: number | null;
  toolStatus?: string | null;
}

export interface OnDemandOptions {
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  deadlineMs?: number;
  retryDelaysMs?: readonly number[];
}

/** Each call owns one bounded run. No Standby URL, health request, or heartbeat. */
export class OnDemandActorClient {
  private readonly fetch: typeof fetch;
  private readonly retryDelaysMs: readonly number[];
  constructor(private readonly options: OnDemandOptions = {}) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.retryDelaysMs = (options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS).slice(0, 2);
  }

  private async fetchWithRetry(url: string, init: RequestInit, signal: AbortSignal, retry = true): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      const response = await this.fetch(url, {
        ...init,
        signal: anyAbortSignal([signal, AbortSignal.timeout(15_000)]),
      });
      if (!retry || !TRANSIENT_HTTP_STATUSES.has(response.status) || attempt >= this.retryDelaysMs.length) {
        return response;
      }
      await response.body?.cancel();
      await sleepWithSignal(this.retryDelaysMs[attempt]!, signal);
    }
  }

  private async request(
    path: string,
    token: string,
    signal: AbortSignal,
    method = 'GET',
    body?: unknown,
    retry = method === 'GET',
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchWithRetry(`${API}${path}`, {
      method, redirect: 'error',
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, signal, retry);
    if (!response.ok) {
      await response.body?.cancel();
      throw new GTrendsError(response.status === 401 || response.status === 403 || response.status === 404 ? 'INVALID_INPUT' : 'NETWORK_ERROR',
        response.status === 401 || response.status === 403 ? 'Apify rejected the token or OAuth session. Sign in again.' : `Apify API returned HTTP ${response.status}.`);
    }
    // Bound both the response and its body; never forward API error text or secrets.
    const text = await response.text();
    if (text.length > 8_000_000) throw new GTrendsError('NETWORK_ERROR', 'Apify response is too large.');
    try { return row(JSON.parse(text)); }
    catch { throw new GTrendsError('NETWORK_ERROR', 'Apify returned invalid JSON.'); }
  }

  async check(token: string, actorId: string, signal = new AbortController().signal) {
    if (!actorId.trim()) throw new GTrendsError('INVALID_INPUT', 'Select or deploy your google-trends-for-agent Actor in Plugins → Google Trends.');
    // Existence/authentication is enough here. Actor/default-build details can
    // include megabytes of source and readme; do not download that body.
    const response = await this.fetchWithRetry(`${API}/acts/${encodeURIComponent(actorId)}/builds/default`, {
      method: 'GET', redirect: 'error', headers: { authorization: `Bearer ${token}` },
    }, signal);
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new GTrendsError('INVALID_INPUT', 'Apify rejected the token or OAuth session. Sign in again.');
    if (response.status === 404) throw new GTrendsError('INVALID_INPUT', 'Build this Actor before running a query (HTTP 404).');
    if (!response.ok) throw new GTrendsError('NETWORK_ERROR', `Apify API returned HTTP ${response.status}.`);
  }

  private async readOutput(storeId: unknown, token: string, signal: AbortSignal, protocol: ActorToolRequest['protocol']) {
    if (typeof storeId !== 'string') throw new GTrendsError('NETWORK_ERROR', 'Apify returned no result store.');
    const output = await this.request(`/key-value-stores/${encodeURIComponent(storeId)}/records/${ACTOR_RESPONSE_KEY}`, token, signal);
    if (output.protocol !== protocol || typeof row(output.result).ok !== 'boolean') {
      throw new GTrendsError('INVALID_INPUT', `This Actor build does not support on-demand protocol v${protocol}. Rebuild the Actor.`);
    }
    return output;
  }

  /** Read a completed run already billed to this account. */
  async readCompletedResult(token: string, runId: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const run = row((await this.request(`/actor-runs/${encodeURIComponent(runId)}`, token, signal)).data);
    if (run.id !== runId || run.status !== 'SUCCEEDED') throw new GTrendsError('NETWORK_ERROR', 'Saved Apify result is unavailable.');
    return row((await this.readOutput(run.defaultKeyValueStoreId, token, signal, ACTOR_REQUEST_PROTOCOL)).result);
  }

  /** Read terminal billing and runtime status for an existing run without starting any billable work. */
  async readRunBilling(token: string, runId: string, signal: AbortSignal): Promise<{
    status: ActorRunStatus;
    usageUsd: number | null;
    finishedAt?: string;
    durationMs?: number | null;
  } | null> {
    try {
      const run = row((await this.request(`/actor-runs/${encodeURIComponent(runId)}`, token, signal)).data);
      const statusRaw = String(run.status ?? '');
      if (!TERMINAL.has(statusRaw)) return null;
      const usageUsd = parseUsage(run);
      const startedAtMs = typeof run.startedAt === 'string' ? Date.parse(run.startedAt) : NaN;
      const finishedAt = typeof run.finishedAt === 'string' && Number.isFinite(Date.parse(run.finishedAt)) ? run.finishedAt : undefined;
      const stats = row(run.stats);
      const durationMs = finishedAt && Number.isFinite(startedAtMs)
        ? Math.max(0, Date.parse(finishedAt) - startedAtMs)
        : typeof stats.runTimeSecs === 'number' && Number.isFinite(stats.runTimeSecs) && stats.runTimeSecs >= 0
          ? Math.round(stats.runTimeSecs * 1000)
          : undefined;
      return {
        status: statusRaw as ActorRunStatus,
        usageUsd,
        ...(finishedAt ? { finishedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    } catch {
      return null;
    }
  }

  async call(
    token: string,
    actorId: string,
    input: ActorToolRequest,
    callerSignal?: AbortSignal,
    progress?: (phase: QueryPhase) => void,
    started?: (id: string) => void,
    finished?: (outcome: ActorRunOutcome) => void | Promise<void>,
  ) {
    throwIfAborted(callerSignal);
    if (!actorId.trim()) throw new GTrendsError('INVALID_INPUT', 'Select or deploy your google-trends-for-agent Actor in Plugins → Google Trends.');
    const deadline = AbortSignal.timeout(this.options.deadlineMs ?? 330_000);
    const signal = callerSignal ? anyAbortSignal([callerSignal, deadline]) : deadline;
    const runStartedMs = Date.now();
    let runId: string | undefined, terminal = false;
    let finalStatus: ActorRunStatus = 'ERROR';
    let finalUsageUsd: number | null = null;
    let finalToolStatus: string | null = null;
    try {
      progress?.('starting');
      // Never retry this POST (even on 502/503/504): an ambiguous response must not duplicate paid work.
      let run = row((await this.request(`/acts/${encodeURIComponent(actorId)}/runs?timeout=${ACTOR_RUN_TIMEOUT_SECS}&memory=${ACTOR_RUN_MEMORY_MB}&waitForFinish=0`, token, signal, 'POST', { toolRequest: input }, false)).data);
      if (typeof run.id !== 'string') throw new GTrendsError('NETWORK_ERROR', 'Apify returned no run id.');
      runId = run.id;
      finalUsageUsd = parseUsage(run) ?? finalUsageUsd;
      started?.(runId);
      while (ACTIVE.has(String(run.status))) {
        progress?.(run.status === 'READY' ? 'queued' : 'running');
        await sleepWithSignal(this.options.pollIntervalMs ?? 1500, signal);
        run = row((await this.request(`/actor-runs/${encodeURIComponent(runId)}`, token, signal)).data);
        finalUsageUsd = parseUsage(run) ?? finalUsageUsd;
      }
      if (!TERMINAL.has(String(run.status))) throw new GTrendsError('NETWORK_ERROR', 'Apify returned an unknown run state.');
      terminal = true;
      finalStatus = String(run.status) as ActorRunStatus;
      finalUsageUsd = parseUsage(run) ?? finalUsageUsd;
      if (run.status !== 'SUCCEEDED') throw new GTrendsError(run.status === 'TIMED-OUT' ? 'TRENDS_TIMEOUT' : 'NETWORK_ERROR', `Apify run ended with ${String(run.status)}. Update the Actor if it does not support on-demand tool requests.`);
      progress?.('reading');
      const output = await this.readOutput(run.defaultKeyValueStoreId, token, signal, input.protocol);
      const parsedResult = row(output.result);
      finalToolStatus = typeof parsedResult.status === 'string' ? parsedResult.status : parsedResult.ok === false ? 'error' : 'ok';
      return { result: parsedResult, runtime: parseActorRuntime(output.runtime), snapshots: Array.isArray(output.snapshots) ? output.snapshots : [], runId,
        ...(finalUsageUsd !== null ? { usageUsd: finalUsageUsd } : {}) };
    } catch (error) {
      if (callerSignal?.aborted) throw abortError(callerSignal);
      if (deadline.aborted) throw new GTrendsError('TRENDS_TIMEOUT', 'On-demand Actor run exceeded its deadline.');
      if (error instanceof GTrendsError) throw error;
      throw new GTrendsError('NETWORK_ERROR', 'Could not complete the on-demand Apify run.');
    } finally {
      if (runId && !terminal) {
        // Cancellation also stops cloud billing. A separate cleanup signal is
        // essential because the caller's signal may already be aborted.
        const aborted = await this.request(`/actor-runs/${encodeURIComponent(runId)}/abort?gracefully=false`, token, AbortSignal.timeout(10_000), 'POST', undefined, true)
          .then(res => row(res.data))
          .catch((): Record<string, unknown> => ({}));
        finalUsageUsd = parseUsage(aborted) ?? finalUsageUsd;
        finalStatus = callerSignal?.aborted || aborted.status === 'ABORTED'
          ? 'ABORTED'
          : deadline.aborted ? 'TIMED-OUT' : 'ERROR';
      }
      if (runId && finished) {
        await Promise.resolve(finished({
          runId,
          actorId,
          status: finalStatus,
          startedAt: new Date(runStartedMs).toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - runStartedMs),
          usageUsd: finalUsageUsd,
          toolStatus: finalToolStatus,
        })).catch(() => {});
      }
    }
  }
}

/** Replace local-CLI proxy hints in Actor-originated 429/challenge errors with cloud Actor guidance. */
export function rewriteActorErrorMessage(result: Record<string, unknown>): Record<string, unknown> {
  const err = row(result.error);
  if (typeof err.code !== 'string' || typeof err.message !== 'string') return result;
  if (!/HTTPS_PROXY|HTTP_PROXY/i.test(err.message)) return result;
  let nextMessage: string | null = null;
  if (err.code === 'RATE_LIMITED') {
    nextMessage = 'Google Trends rate limit (HTTP 429) on the Apify Actor. Proxies were rotated, but Google still rate-limited this run—wait a few seconds and retry.';
  } else if (err.code === 'BLOCKED') {
    nextMessage = 'Google Trends returned a challenge (CAPTCHA/unusual traffic) on the Apify Actor. Wait a moment and retry.';
  } else if (err.code === 'TRENDS_TIMEOUT') {
    nextMessage = 'Google Trends timed out on the Apify Actor. Wait a moment and retry.';
  }
  if (!nextMessage) return result;
  return { ...result, error: { ...err, message: nextMessage } };
}

export const ACTOR_CACHE_SCHEMA_VERSION = 5;

function canonicalizeCacheInput(name: GtfaTool['name'], input: Record<string, unknown>, geo: string, calibrates: boolean, cloudSettings: Record<string, unknown>) {
  const { fresh: _fresh, timeoutMs: _timeoutMs, svg: _svg, points: _points, full: _full, relatedLimit: _relatedLimit, ...rest } = input;
  const normalized: Record<string, unknown> = {
    ...(name === 'trends_now' ? { geos: 'default', hours: 24, limit: 10 } : { time: 'now 7-d' }),
    ...(name === 'trends_ask' ? { validate: false } : {}),
    ...(name === 'trends_compare' ? { calibrate: false } : {}),
    ...rest,
    ...(name === 'trends_now' ? {} : { geo: geo.trim().toUpperCase() }),
  };
  if (name === 'trends_now' && Array.isArray(normalized.geos)) {
    normalized.geos = normalized.geos.map(g => String(g).trim().toUpperCase());
  }
  if (typeof normalized.term === 'string') normalized.term = normalized.term.trim().toLowerCase().replace(/\s+/g, ' ');
  if (Array.isArray(normalized.keywords)) {
    normalized.keywords = normalized.keywords.map(k => String(k).trim().toLowerCase().replace(/\s+/g, ' '));
  }
  if (typeof normalized.anchor === 'string') normalized.anchor = normalized.anchor.trim().toLowerCase().replace(/\s+/g, ' ');
  const sorted = Object.fromEntries(Object.keys(normalized).sort().map(k => [k, normalized[k]]));
  return {
    name,
    input: sorted,
    ...(calibrates ? { anchor: cloudSettings.anchor ?? null, baselines: cloudSettings.baselines ?? null } : {}),
  };
}

function hasPrimaryTimeline(name: GtfaTool['name'], envelope: Record<string, unknown>): boolean {
  if (name === 'trends_ask') return row(envelope.interest).average !== null && row(envelope.interest).average !== undefined;
  if (name === 'trends_snapshot') {
    const series = row(envelope.series);
    return (Array.isArray(series.points) && series.points.length > 0) ||
      (typeof series.pointCount === 'number' && series.pointCount > 0);
  }
  if (name === 'trends_compare') {
    return Array.isArray(envelope.series) && envelope.series.some(s => Array.isArray(row(s).points) && (row(s).points as unknown[]).length > 0);
  }
  return true;
}

function injectCachedSummaryFreshness(name: GtfaTool['name'], envelope: Record<string, unknown>, ageMin: number): Record<string, unknown> {
  if (typeof envelope.summary !== 'string' || !['ok', 'no_data', 'partial'].includes(String(envelope.status))) {
    return envelope;
  }
  const stripped = envelope.summary.replace(/, cached \d+(?:\.\d+)?[mh] ago/g, '');
  const suffix = formatCacheAgeSuffix(true, ageMin);
  if (!suffix) return stripped === envelope.summary ? envelope : { ...envelope, summary: stripped };
  if (name === 'trends_snapshot') {
    const injected = stripped.replace(/\(([^()]*·[^()]*)\)(?=(?:, [^;]+)?; [a-z_]+$)/, `($1${suffix})`);
    return { ...envelope, summary: injected !== stripped ? injected : `${stripped}${suffix}` };
  }
  return { ...envelope, summary: `${stripped}${suffix}` };
}

function remapCachedLabels(name: GtfaTool['name'], envelope: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> {
  if ((name === 'trends_ask' || name === 'trends_snapshot') && typeof input.term === 'string') {
    return { ...envelope, term: input.term };
  }
  if (name === 'trends_compare' && Array.isArray(input.keywords) && Array.isArray(envelope.series)) {
    const requested = new Map(input.keywords.map(k => [String(k).trim().toLowerCase().replace(/\s+/g, ' '), String(k)]));
    return {
      ...envelope,
      series: envelope.series.map(s => {
        const entry = row(s);
        const key = String(entry.keyword ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
        return requested.has(key) ? { ...entry, keyword: requested.get(key) } : entry;
      }),
    };
  }
  return envelope;
}

/** Local result reuse avoids starting an Actor at all on a snapshot cache hit. */
export async function callActorTool(client: OnDemandActorClient, options: {
  token: string; actorId: string; name: GtfaTool['name']; input: Record<string, unknown>;
  settings: ToolLiveSettings; egress?: EgressMode; started?: (id: string) => void;
  onRunFinished?: (outcome: ActorRunOutcome) => void | Promise<void>;
  signal?: AbortSignal; progress?: (phase: QueryPhase) => void;
}) {
  throwIfAborted(options.signal);
  const { input, settings, name } = options;
  const store = new SnapshotStore(settings.snapshotDir);
  const geo = String(input.geo ?? settings.defaultGeo ?? 'US');
  const legacyActorCalibrates = name === 'trends_snapshot' || (name === 'trends_ask' && input.validate === true);
  const calibrates = legacyActorCalibrates || (name === 'trends_compare' && input.calibrate === true);
  const cloudSettings = { defaultGeo: settings.defaultGeo, anchor: settings.anchor,
    baselines: legacyActorCalibrates ? baselinesForActor(geo, settings.baselines) : settings.baselines,
    cache: settings.cache, charts: settings.chartDir !== null };
  const cacheable = name === 'trends_ask' || name === 'trends_snapshot' || name === 'trends_compare' || name === 'trends_now';
  const cacheKeyPayload = [
    ACTOR_CACHE_SCHEMA_VERSION,
    currentMekaBaselineVersion(),
    options.actorId,
    canonicalizeCacheInput(name, input, geo, calibrates, cloudSettings),
  ];
  const key = createHash('sha256').update(JSON.stringify(cacheKeyPayload)).digest('hex');
  const cachePath = join(store.dir, '.actor-results', `${key}.json`);
  const reusableEnvelope = (envelope: Record<string, unknown>) => {
    const status = String(envelope.status);
    if (envelope.error) return false;
    if (status === 'ok' || status === 'no_data') return true;
    return status === 'partial' && hasPrimaryTimeline(name, envelope);
  };
  const hasRequestedDetail = (envelope: Record<string, unknown>) => {
    if (name === 'trends_snapshot' && input.points === true) {
      return Array.isArray(row(envelope.series).points);
    }
    if (name === 'trends_ask') {
      if (input.points === true && !Array.isArray(row(envelope.interest).points)) return false;
      if (input.full === true) {
        const meta = row(envelope.meta);
        if (typeof meta.regionsTotal === 'number' || typeof meta.regionMovesTotal === 'number') return false;
      }
    }
    if (name === 'trends_now') {
      const wantFull = input.full === true;
      const wantLimit = typeof input.relatedLimit === 'number' ? input.relatedLimit : 5;
      const byGeo = Array.isArray(envelope.byGeo) ? envelope.byGeo : [];
      for (const geoEntry of byGeo) {
        const items = Array.isArray(row(geoEntry).items) ? (row(geoEntry).items as unknown[]) : [];
        for (const item of items) {
          const it = row(item);
          if (typeof it.relatedQueriesTotal === 'number' && (wantFull || (Array.isArray(it.relatedQueries) && wantLimit > it.relatedQueries.length))) {
            return false;
          }
        }
      }
    }
    return true;
  };
  let result: Record<string, unknown> | undefined;
  if (cacheable && settings.cache !== false && !input.fresh) {
    try {
      const cached = row(JSON.parse(await readFile(cachePath, 'utf8')));
      const envelope = row(cached.result), meta = row(envelope.meta);
      const age = Date.now() - Date.parse(String(meta.fetchedAt));
      if (age >= 0 && age < 360 * 60_000 && reusableEnvelope(envelope) && hasRequestedDetail(envelope)) {
        options.progress?.('cache');
        const ageMin = Math.round(age / 6000) / 10;
        const withFreshness = injectCachedSummaryFreshness(name, { ...envelope, meta: { ...meta, cached: true, ageMin } }, ageMin);
        result = remapCachedLabels(name, withFreshness, input);
      }
    } catch { /* A missing or damaged local cache is fetched again. */ }
  }
  if (!result) {
    const history: NonNullable<ActorToolRequest['history']> = [];
    if (cacheable && typeof input.term === 'string') {
      for (const time of [input.time ?? 'now 1-d', 'now 7-d']) for (const anchor of [undefined, defaultAnchorFor(String(time), cloudSettings.baselines, geo), 'gpts', 'sudoku', settings.anchor, input.anchor, settings.baselines?.windowAnchors?.short, settings.baselines?.windowAnchors?.long]) {
        const saved = await store.history(input.term, { geo: String(input.geo ?? settings.defaultGeo ?? 'US'), time: String(time) } as never, 2, typeof anchor === 'string' ? anchor : undefined);
        for (const snapshot of saved) {
          const parsed = storedSnapshotSchema.safeParse(snapshot);
          if (parsed.success && !history.some(row => row.id === snapshot.id)) history.push(parsed.data);
        }
      }
    }
    const actorInput = name === 'trends_snapshot'
      ? { ...input, svg: true, points: true }
      : name === 'trends_ask'
        ? { ...input, points: true, full: true }
        : name === 'trends_now'
          ? { ...input, full: true }
          : input;
    const output = await client.call(options.token, options.actorId, {
      protocol: ACTOR_REQUEST_PROTOCOL, name, input: actorInput,
      settings: cloudSettings, history: history.slice(0, 12),
    }, options.signal, options.progress, options.started, options.onRunFinished);
    throwIfAborted(options.signal);
    result = rewriteActorErrorMessage({ ...output.result, meta: { ...row(output.result.meta), actorRunId: output.runId, execution: 'on-demand', actorRuntime: output.runtime,
      ...(output.usageUsd !== undefined ? { actorUsageUsd: output.usageUsd } : {}) } });
    for (const snapshot of output.snapshots) {
      const parsed = storedSnapshotSchema.safeParse(snapshot);
      if (parsed.success) await store.save(parsed.data as never);
    }
    if (cacheable && reusableEnvelope(result)) await atomicJson(cachePath, { result });
    // Client-vs-Actor version drift is a property of this call, not of the data: attach it to meta.warnings only
    // after the cache write so an Actor upgrade never replays a stale drift warning from the 360-minute cache.
    const runtimeWarning = describeActorRuntimeDrift(output.runtime, VERSION, BASELINE_CATALOG_REVISION, options.egress).warning;
    if (runtimeWarning) {
      const meta = row(result.meta);
      result = { ...result, meta: { ...meta, warnings: [...(Array.isArray(meta.warnings) ? meta.warnings as unknown[] : []), runtimeWarning] } };
    }
  }
  if (name === 'trends_snapshot') {
    result = structuredClone(result);
    for (const field of ['chart', 'chart7d']) {
      const chart = row(result[field]);
      if (!Object.keys(chart).length) continue;
      let path: string | null = null;
      if (settings.chartDir !== null && typeof chart.svg === 'string' && chart.svg) {
        const directory = resolve(settings.chartDir ?? '.gtfa/charts');
        await mkdir(directory, { recursive: true });
        path = join(directory, `${randomUUID()}.svg`);
        await writeFile(path, chart.svg);
      }
      result[field] = { ...chart, path, svg: input.svg ? chart.svg ?? '' : '' };
    }
    result = projectSnapshotPoints(result, input.points === true);
  } else if (name === 'trends_ask') {
    result = projectAskEnvelope(structuredClone(result), { points: input.points === true, full: input.full === true });
  } else if (name === 'trends_now') {
    result = projectNowEnvelope(structuredClone(result), {
      ...(typeof input.relatedLimit === 'number' ? { relatedLimit: input.relatedLimit } : {}),
      full: input.full === true,
    });
  }
  throwIfAborted(options.signal);
  return result;
}
