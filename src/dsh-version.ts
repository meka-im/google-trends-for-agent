import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActorRunStore } from './actor-run-ledger.js';
import { parseActorRuntime, type ActorRuntime } from './actor-runtime.js';
import { BASELINE_CATALOG_REVISION } from './baseline-catalog.js';
import { readCappedText } from './dsh-baselines-sync.js';
import { GTFA_PUBLIC_ACTOR_ID, type EgressMode } from './options.js';
import { QueryHistoryStore } from './query-history.js';
import { VERSION } from './version.js';
import {
  GTFA_LATEST_RELEASE_API_URL,
  GTFA_RELEASES_URL,
  compareSemver,
  formatUpgradeCommand,
  isSafeReleaseUrl,
  parseSemver,
  type ObservedActorRuntime,
  type ReleaseInfo,
  type VersionCheckErrorCode,
  type VersionStatusSnapshot,
} from './version-check.js';

const SAFE_PROFILE_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const PROFILE_PATH_RE = /(?:^|[/\\])profiles[/\\]([a-zA-Z0-9._-]{1,64})(?:[/\\]|$)/;

/** Detect the active dsh profile name (e.g. desktop, web, tui) from env or runtime paths. */
export function detectDshProfileName(options: {
  env?: NodeJS.ProcessEnv;
  paths?: (string | null | undefined)[];
} = {}): string {
  const env = options.env ?? process.env;
  const fromEnv = typeof env.DSH_PROFILE === 'string' ? env.DSH_PROFILE.trim() : '';
  if (fromEnv && SAFE_PROFILE_RE.test(fromEnv)) return fromEnv;
  const candidates = options.paths ?? [
    (() => { try { return dirname(fileURLToPath(import.meta.url)); } catch { return ''; } })(),
    process.cwd(),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const match = PROFILE_PATH_RE.exec(raw);
    if (match?.[1] && SAFE_PROFILE_RE.test(match[1])) return match[1];
  }
  return 'web';
}

const CACHE_FILE = '.version-status.json';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const MAX_OBSERVED_ACTORS = 16;
/** After a failed GitHub release check (403/429/network/http), skip automatic re-checks for this long. */
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000;
/** How long an "this actor has no runtime in history" scan result is trusted before history is scanned again. */
const NEGATIVE_LOOKUP_TTL_MS = 5 * 60 * 1000;

interface StoredVersionCache {
  schemaVersion: 1;
  checkedAt: string | null;
  latestRelease: ReleaseInfo | null;
  observedActors: Record<string, ObservedActorRuntime>;
  clearedActors?: Record<string, string>;
  /** Last failed release check; throttles repeated upstream stalls from UI polling. */
  lastFailureAt?: string | null;
  lastFailureError?: VersionCheckErrorCode | null;
}

export interface VersionStatusQuery {
  egress: EgressMode;
  apifyActor?: string;
  refresh?: boolean;
  signal?: AbortSignal;
}

export interface VersionStatusBoundary {
  status(query: VersionStatusQuery): Promise<VersionStatusSnapshot>;
  recordActorRuntime(actorId: string, runtime: ActorRuntime | null | undefined): Promise<void>;
  markActorRebuilt(actorId: string): Promise<void>;
  clearActorRuntime(actorId: string): Promise<void>;
}

export interface VersionStatusMonitorOptions {
  getSnapshotDir: () => string;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  ttlMs?: number;
  pluginVersion?: string;
  baselineCatalogRevision?: string;
  releaseApiUrl?: string;
  profileName?: string;
}

function emptyCache(): StoredVersionCache {
  return { schemaVersion: 1, checkedAt: null, latestRelease: null, observedActors: {}, clearedActors: {} };
}

function sanitizeHighlight(line: string): string {
  const cleaned = line
    .replace(/^[-*•+]\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|\s)__([^_]+)__(?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= 120) return cleaned;
  const slice = cleaned.slice(0, 120);
  const boundary = slice.lastIndexOf(' ');
  const trimmed = (boundary >= 60 ? slice.slice(0, boundary) : slice).replace(/[.,;:(\-\s]+$/, '');
  return `${trimmed}…`;
}

/** Extract up to 3 concise highlights from a GitHub Release body. */
export function extractReleaseHighlights(body: unknown, fallbackName?: unknown): string[] {
  const out: string[] = [];
  if (typeof body === 'string' && body.trim()) {
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('>')) continue;
      if (!/^[-*•+]\s+/.test(line)) continue;
      const cleaned = sanitizeHighlight(line);
      if (cleaned.length >= 6 && !out.includes(cleaned)) out.push(cleaned);
      if (out.length >= 3) break;
    }
  }
  if (!out.length && typeof fallbackName === 'string' && fallbackName.trim()) {
    const cleaned = sanitizeHighlight(fallbackName);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function parseReleasePayload(raw: unknown): ReleaseInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  if (doc.draft === true || doc.prerelease === true) return null;
  const tagName = typeof doc.tag_name === 'string' ? doc.tag_name.trim() : '';
  const parsed = parseSemver(tagName);
  if (!parsed) return null;
  const version = `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ''}`;
  const url = isSafeReleaseUrl(doc.html_url) ? doc.html_url : `${GTFA_RELEASES_URL}/tag/${encodeURIComponent(tagName)}`;
  const publishedAt = typeof doc.published_at === 'string' && Number.isFinite(Date.parse(doc.published_at))
    ? doc.published_at : null;
  return {
    version,
    tagName,
    url,
    publishedAt,
    highlights: extractReleaseHighlights(doc.body, doc.name),
  };
}

function parseStoredCache(raw: unknown): StoredVersionCache {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyCache();
  const doc = raw as Record<string, unknown>;
  if (doc.schemaVersion !== 1) return emptyCache();
  const checkedAt = typeof doc.checkedAt === 'string' && Number.isFinite(Date.parse(doc.checkedAt))
    ? doc.checkedAt : null;
  let latestRelease: ReleaseInfo | null = null;
  if (doc.latestRelease && typeof doc.latestRelease === 'object' && !Array.isArray(doc.latestRelease)) {
    const rel = doc.latestRelease as Record<string, unknown>;
    if (typeof rel.version === 'string' && parseSemver(rel.version) && isSafeReleaseUrl(rel.url)) {
      latestRelease = {
        version: rel.version,
        tagName: typeof rel.tagName === 'string' && rel.tagName.trim() ? rel.tagName.trim() : `v${rel.version}`,
        url: rel.url,
        publishedAt: typeof rel.publishedAt === 'string' && Number.isFinite(Date.parse(rel.publishedAt)) ? rel.publishedAt : null,
        highlights: Array.isArray(rel.highlights)
          ? rel.highlights.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 3)
          : [],
      };
    }
  }
  const observedActors: Record<string, ObservedActorRuntime> = {};
  if (doc.observedActors && typeof doc.observedActors === 'object' && !Array.isArray(doc.observedActors)) {
    for (const [key, entry] of Object.entries(doc.observedActors as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const runtime = parseActorRuntime(item);
      if (!runtime) continue;
      const actorId = typeof item.actorId === 'string' && item.actorId.trim() ? item.actorId.trim() : key.trim();
      const observedAt = typeof item.observedAt === 'string' && Number.isFinite(Date.parse(item.observedAt))
        ? item.observedAt : null;
      if (actorId && observedAt) {
        observedActors[actorId] = { ...runtime, actorId, observedAt };
      }
    }
  }
  const clearedActors: Record<string, string> = {};
  if (doc.clearedActors && typeof doc.clearedActors === 'object' && !Array.isArray(doc.clearedActors)) {
    for (const [key, value] of Object.entries(doc.clearedActors as Record<string, unknown>)) {
      if (key.trim() && typeof value === 'string' && Number.isFinite(Date.parse(value))) {
        clearedActors[key.trim()] = value;
      }
    }
  }
  const lastFailureAt = typeof doc.lastFailureAt === 'string' && Number.isFinite(Date.parse(doc.lastFailureAt)) ? doc.lastFailureAt : null;
  const lastFailureError = doc.lastFailureError === 'network' || doc.lastFailureError === 'rate-limited' || doc.lastFailureError === 'http'
    ? doc.lastFailureError : null;
  return {
    schemaVersion: 1, checkedAt, latestRelease, observedActors, clearedActors,
    ...(lastFailureAt && lastFailureError ? { lastFailureAt, lastFailureError } : {}),
  };
}

async function writeCacheAtomically(path: string, payload: StoredVersionCache): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

function pruneObservedActors(map: Record<string, ObservedActorRuntime>): Record<string, ObservedActorRuntime> {
  const entries = Object.entries(map);
  if (entries.length <= MAX_OBSERVED_ACTORS) return map;
  entries.sort((a, b) => Date.parse(b[1].observedAt) - Date.parse(a[1].observedAt));
  return Object.fromEntries(entries.slice(0, MAX_OBSERVED_ACTORS));
}

/**
 * Tracks plugin release updates (24 h local cache, fetched lazily on UI demand)
 * and the latest observed Actor runtime per Actor id so the dsh UI can surface
 * directional upgrade prompts without blocking boot or offline profiles.
 */
export function createVersionStatusMonitor(options: VersionStatusMonitorOptions): VersionStatusBoundary {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS;
  const pluginVersion = options.pluginVersion ?? VERSION;
  const baselineCatalogRevision = options.baselineCatalogRevision ?? BASELINE_CATALOG_REVISION;
  const releaseApiUrl = options.releaseApiUrl ?? GTFA_LATEST_RELEASE_API_URL;

  let loadedPath: string | null = null;
  let loadInFlight: { path: string; promise: Promise<void> } | null = null;
  let cache: StoredVersionCache = emptyCache();
  let inFlight: Promise<{ error: VersionCheckErrorCode | null }> | null = null;
  let writeQueue: Promise<unknown> = Promise.resolve();
  /** Actors whose history scan found no runtime; keyed by actor id, scoped to one snapshot dir. */
  const negativeLookups = new Map<string, { dir: string; at: number }>();

  const cachePath = () => resolve(options.getSnapshotDir(), CACHE_FILE);

  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const task = writeQueue.catch(() => {}).then(operation);
    writeQueue = task;
    return task;
  };

  const ensureLoaded = async (): Promise<void> => {
    const path = cachePath();
    if (loadedPath === path) return;
    if (loadInFlight && loadInFlight.path === path) {
      await loadInFlight.promise;
      return;
    }
    const task = (async () => {
      let loaded: StoredVersionCache;
      try {
        const text = await readFile(path, 'utf8');
        loaded = parseStoredCache(JSON.parse(text));
      } catch {
        loaded = emptyCache();
      }
      cache = loaded;
      loadedPath = path;
    })();
    loadInFlight = { path, promise: task };
    try {
      await task;
    } finally {
      if (loadInFlight?.promise === task) loadInFlight = null;
    }
  };

  const persist = async (): Promise<void> => {
    const snapshot = cache;
    try {
      await writeCacheAtomically(cachePath(), snapshot);
    } catch {
      /* Cache persistence is best-effort and must never fail queries or UI. */
    }
  };

  const fetchLatestReleaseOnce = async (signal?: AbortSignal): Promise<{ error: VersionCheckErrorCode | null }> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('timeout')), FETCH_TIMEOUT_MS);
    const onCallerAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      const response = await fetchImpl(releaseApiUrl, {
        cache: 'no-store',
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': `google-trends-for-agent/${pluginVersion}`,
        },
        signal: controller.signal,
      });
      if (response.status === 403 || response.status === 429) {
        return { error: 'rate-limited' };
      }
      if (!response.ok) {
        return { error: 'http' };
      }
      const text = await readCappedText(response, MAX_PAYLOAD_BYTES);
      if (text === null) {
        return { error: 'http' };
      }
      const parsed = parseReleasePayload(JSON.parse(text));
      await serialize(async () => {
        await ensureLoaded();
        cache = {
          ...cache,
          checkedAt: now().toISOString(),
          lastFailureAt: null,
          lastFailureError: null,
          ...(parsed ? { latestRelease: parsed } : {}),
        };
        await persist();
      });
      return { error: null };
    } catch {
      return { error: 'network' };
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    }
  };

  /** Check GitHub and remember a failed attempt so the next polls inside the cooldown skip the upstream stall. */
  const fetchLatestRelease = async (signal?: AbortSignal): Promise<{ error: VersionCheckErrorCode | null }> => {
    const outcome = await fetchLatestReleaseOnce(signal);
    // A caller-initiated abort says nothing about GitHub's health.
    if (outcome.error && !signal?.aborted) {
      await serialize(async () => {
        await ensureLoaded();
        cache = { ...cache, lastFailureAt: now().toISOString(), lastFailureError: outcome.error };
        await persist();
      }).catch(() => undefined);
    }
    return outcome;
  };

  const buildSnapshot = (
    egress: EgressMode,
    apifyActor: string | undefined,
    checkError: VersionCheckErrorCode | null,
  ): VersionStatusSnapshot => {
    const actorId = egress === 'actor-public'
      ? GTFA_PUBLIC_ACTOR_ID
      : egress === 'actor-own'
        ? (apifyActor?.trim() || null)
        : null;
    const observedActor = actorId ? (cache.observedActors[actorId] ?? null) : null;
    const observedPublicActor = cache.observedActors[GTFA_PUBLIC_ACTOR_ID] ?? null;
    const observedOwnActor = apifyActor?.trim() ? (cache.observedActors[apifyActor.trim()] ?? null) : null;

    const cachedOlderThanPlugin = Boolean(
      cache.latestRelease && (compareSemver(pluginVersion, cache.latestRelease.version) ?? 0) > 0,
    );
    const latestRelease = cachedOlderThanPlugin ? null : cache.latestRelease;

    const releaseNewer = Boolean(
      latestRelease && (compareSemver(latestRelease.version, pluginVersion) ?? 0) > 0,
    );
    const publicActorNewer = Boolean(
      egress === 'actor-public'
      && observedActor
      && (compareSemver(observedActor.version, pluginVersion) ?? 0) > 0,
    );
    const pluginUpdateAvailable = releaseNewer || publicActorNewer;

    const actorUpdateAvailable = Boolean(
      egress === 'actor-own'
      && observedActor
      && (
        (compareSemver(observedActor.version, pluginVersion) ?? 0) < 0
        || observedActor.baselineCatalogRevision < baselineCatalogRevision
      ),
    );

    const profileName = options.profileName?.trim() || detectDshProfileName({
      paths: [
        (() => { try { return dirname(fileURLToPath(import.meta.url)); } catch { return ''; } })(),
        options.getSnapshotDir(),
        process.cwd(),
      ],
    });

    return {
      pluginVersion,
      baselineCatalogRevision,
      egress,
      actorId,
      latestRelease,
      pluginUpdateAvailable,
      observedActor,
      observedPublicActor,
      observedOwnActor,
      actorUpdateAvailable,
      checkedAt: cache.checkedAt,
      checkError,
      profileName,
      upgradeCommand: formatUpgradeCommand(profileName),
    };
  };

  const bootstrapObservedActorFromHistory = async (actorId: string): Promise<void> => {
    const trimmed = actorId.trim();
    if (!trimmed || trimmed in cache.observedActors) return;
    const dir = options.getSnapshotDir();
    const negative = negativeLookups.get(trimmed);
    if (negative && negative.dir === dir && now().getTime() - negative.at < NEGATIVE_LOOKUP_TTL_MS) return;
    const clearedAtMs = cache.clearedActors?.[trimmed] ? Date.parse(cache.clearedActors[trimmed]!) : Number.NaN;
    try {
      const snapshotDir = options.getSnapshotDir();
      const store = new QueryHistoryStore(snapshotDir);
      const [records, runs] = await Promise.all([
        store.list(),
        new ActorRunStore(snapshotDir).list().catch(() => []),
      ]);
      const hasTaggedActorOwnRuns = runs.some(run => run.egress === 'actor-own' && Boolean(run.actorId?.trim()));
      let inspected = 0;
      for (const record of records) {
        if (record.egress !== 'actor-own' || record.cached) continue;
        if (Number.isFinite(clearedAtMs) && Date.parse(record.createdAt) <= clearedAtMs) break;
        const matchingRuns = runs.filter(run => run.queryRecordId === record.id || (record.actorRunId && run.runId === record.actorRunId));
        const runActorIds = matchingRuns.map(run => run.actorId?.trim()).filter((id): id is string => Boolean(id));
        if (runActorIds.length > 0 && !runActorIds.includes(trimmed)) continue;
        if (++inspected > 5) break;
        const saved = await store.get(record.id);
        const meta = saved?.result && typeof saved.result.meta === 'object' && saved.result.meta !== null
          ? saved.result.meta as Record<string, unknown> : null;
        const rawRuntime = meta?.actorRuntime && typeof meta.actorRuntime === 'object' && !Array.isArray(meta.actorRuntime)
          ? meta.actorRuntime as Record<string, unknown> : null;
        const metaActorId = typeof meta?.actorId === 'string' && meta.actorId.trim()
          ? meta.actorId.trim()
          : typeof rawRuntime?.actorId === 'string' && rawRuntime.actorId.trim()
            ? rawRuntime.actorId.trim()
            : '';
        if (metaActorId && metaActorId !== trimmed) continue;
        if (runActorIds.length === 0 && !metaActorId && (hasTaggedActorOwnRuns || record.actorRunId)) continue;
        const runtime = parseActorRuntime(meta?.actorRuntime);
        if (!runtime) continue;
        await serialize(async () => {
          await ensureLoaded();
          if (trimmed in cache.observedActors) return;
          const latestClearedMs = cache.clearedActors?.[trimmed] ? Date.parse(cache.clearedActors[trimmed]!) : Number.NaN;
          if (Number.isFinite(latestClearedMs) && Date.parse(record.createdAt) <= latestClearedMs) return;
          cache = {
            ...cache,
            observedActors: pruneObservedActors({
              ...cache.observedActors,
              [trimmed]: { ...runtime, actorId: trimmed, observedAt: record.createdAt },
            }),
          };
          await persist();
        });
        return;
      }
      // Scan completed without finding a runtime: remember it so /status polls do not re-read history files.
      negativeLookups.set(trimmed, { dir, at: now().getTime() });
    } catch {
      /* History bootstrap is best-effort and must never fail version status reads. */
    }
  };

  return {
    async status(query: VersionStatusQuery): Promise<VersionStatusSnapshot> {
      await ensureLoaded();
      if (query.egress === 'actor-own' && query.apifyActor?.trim()) {
        await bootstrapObservedActorFromHistory(query.apifyActor.trim());
      }
      const checkedMs = cache.checkedAt ? Date.parse(cache.checkedAt) : Number.NaN;
      const cachedOlderThanPlugin = Boolean(
        cache.latestRelease && (compareSemver(pluginVersion, cache.latestRelease.version) ?? 0) > 0,
      );
      const stale = !Number.isFinite(checkedMs) || (now().getTime() - checkedMs) >= ttlMs || cachedOlderThanPlugin;
      let checkError: VersionCheckErrorCode | null = null;
      if (query.refresh || stale) {
        const failedMs = cache.lastFailureAt ? Date.parse(cache.lastFailureAt) : Number.NaN;
        const elapsedMs = now().getTime() - failedMs;
        // A future timestamp (clock skew / corrupt cache) must not block checks until that time.
        const cooling = Number.isFinite(failedMs) && cache.lastFailureError !== null && cache.lastFailureError !== undefined
          && elapsedMs >= 0 && elapsedMs < FAILURE_COOLDOWN_MS;
        // Automatic checks always honour the cooldown; an explicit refresh may retry unless GitHub rate-limited us.
        const skip = cooling && (!query.refresh || cache.lastFailureError === 'rate-limited');
        if (skip) {
          if (query.refresh) checkError = cache.lastFailureError ?? null;
        } else {
          if (!inFlight) {
            inFlight = fetchLatestRelease(query.signal).finally(() => { inFlight = null; });
          }
          const outcome = await inFlight;
          if (query.refresh) checkError = outcome.error;
        }
      }
      return buildSnapshot(query.egress, query.apifyActor, checkError);
    },

    async recordActorRuntime(actorId: string, runtime: ActorRuntime | null | undefined): Promise<void> {
      const trimmed = actorId.trim();
      if (!trimmed || !runtime) return;
      negativeLookups.clear();
      const parsed = parseActorRuntime(runtime);
      if (!parsed) return;
      await serialize(async () => {
        await ensureLoaded();
        const nextCleared = { ...(cache.clearedActors ?? {}) };
        delete nextCleared[trimmed];
        cache = {
          ...cache,
          clearedActors: nextCleared,
          observedActors: pruneObservedActors({
            ...cache.observedActors,
            [trimmed]: { ...parsed, actorId: trimmed, observedAt: now().toISOString() },
          }),
        };
        await persist();
      });
    },

    async markActorRebuilt(actorId: string): Promise<void> {
      const trimmed = actorId.trim();
      if (!trimmed) return;
      negativeLookups.delete(trimmed);
      await serialize(async () => {
        await ensureLoaded();
        const at = now().toISOString();
        cache = {
          ...cache,
          clearedActors: { ...(cache.clearedActors ?? {}), [trimmed]: at },
          observedActors: pruneObservedActors({
            ...cache.observedActors,
            [trimmed]: {
              actorId: trimmed,
              version: pluginVersion,
              baselineCatalogRevision,
              observedAt: at,
            },
          }),
        };
        await persist();
      });
    },

    async clearActorRuntime(actorId: string): Promise<void> {
      const trimmed = actorId.trim();
      if (!trimmed) return;
      negativeLookups.delete(trimmed);
      await serialize(async () => {
        await ensureLoaded();
        const next = { ...cache.observedActors };
        delete next[trimmed];
        cache = {
          ...cache,
          observedActors: next,
          clearedActors: { ...(cache.clearedActors ?? {}), [trimmed]: now().toISOString() },
        };
        await persist();
      });
    },
  };
}
