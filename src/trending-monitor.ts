import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { atomicWriteJson, quarantineCorruptFile, readJsonStateFile, safeErrorMessage, withFileLock } from './monitor-util.js';
import { normalizeTrendingGeos } from './geos.js';
import type { EgressMode } from './options.js';
import {
  listTrending,
  trendingGrowthLabel,
  trendingVolumeLabel,
  trendsNowToTrendingResponses,
  type TrendingItem,
  type TrendingResponse,
  type TrendsNowEnvelope,
} from './trending.js';
import { throwIfAborted, type Transport } from './transport.js';
import type {
  TrendingDiffEvent,
  TrendingMonitorItem,
  TrendingMonitorRule,
  TrendingMonitorState,
  TrendingRuleSnapshot,
} from './trending-monitor-types.js';

export const TRENDING_MONITOR_FILE = 'trending-monitor.json';
const MAX_EVENTS = 120;
const MAX_RULES = 20;
const MAX_RULE_GEOS = 5;
const BACKOFF_MS = 30 * 60_000;
/** Upper bound for an upstream `Retry-After` so a hostile or buggy header cannot park the monitor indefinitely. */
const MAX_BACKOFF_MS = 24 * 60 * 60_000;

/** Cooldown after a rate-limit/block: at least the default backoff, extended by Google's `Retry-After`, capped at 24 h. */
export function monitorBackoffMs(retryAfterSec?: number): number {
  if (typeof retryAfterSec !== 'number' || !Number.isFinite(retryAfterSec) || retryAfterSec <= 0) return BACKOFF_MS;
  return Math.min(MAX_BACKOFF_MS, Math.max(BACKOFF_MS, Math.ceil(retryAfterSec) * 1000));
}

export function normalizeMonitorKey(geo: string, query: string): string {
  return `${geo.trim().toUpperCase()}::${query.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')}`;
}

export function defaultTrendingRules(nowIso = new Date().toISOString()): TrendingMonitorRule[] {
  return [
    {
      id: 'preset-us-tech-4h',
      name: 'US Tech & Business (4h)',
      geos: ['US'],
      hours: 4,
      categories: [18, 3],
      minVolume: 0,
      includeKeywords: [],
      excludeKeywords: [],
      intervalMinutes: 0,
      allowActorFallback: false,
      dailyCap: 12,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'preset-us-top-24h',
      name: 'US Trending 24h',
      geos: ['US'],
      hours: 24,
      categories: [],
      minVolume: 20_000,
      includeKeywords: [],
      excludeKeywords: [],
      intervalMinutes: 0,
      allowActorFallback: false,
      dailyCap: 12,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

export function emptyMonitorState(nowIso = new Date().toISOString()): TrendingMonitorState {
  return {
    version: 1,
    rules: defaultTrendingRules(nowIso),
    snapshots: {},
    events: [],
    dailyRuns: { date: nowIso.slice(0, 10), count: 0, byRule: {} },
    pausedUntil: null,
    pausedReason: null,
    pausedRuleId: null,
  };
}

/** Compare previous and current Trending items to label NEW and SURGING entries. */
export function diffSnapshotItems(
  prevItems: readonly TrendingMonitorItem[] | undefined,
  nextItems: readonly TrendingItem[],
): { items: TrendingMonitorItem[]; newCount: number; surgingCount: number } {
  const hasBaseline = Array.isArray(prevItems) && prevItems.length > 0;
  const prevByKey = new Map<string, TrendingMonitorItem>();
  for (const item of prevItems ?? []) prevByKey.set(normalizeMonitorKey(item.geo, item.query), item);

  let newCount = 0;
  let surgingCount = 0;
  const items: TrendingMonitorItem[] = nextItems.map(item => {
    const key = normalizeMonitorKey(item.geo, item.query);
    if (!hasBaseline) return { ...item, diffStatus: 'steady' };
    const prior = prevByKey.get(key);
    if (!prior) {
      newCount++;
      return { ...item, diffStatus: 'new' };
    }
    if (item.volume > prior.volume) {
      surgingCount++;
      return {
        ...item,
        diffStatus: 'surging',
        previousVolume: prior.volume,
        previousVolumeLabel: prior.volumeLabel || trendingVolumeLabel(prior.volume),
      };
    }
    return { ...item, diffStatus: 'steady' };
  });

  // Sort: new first, then surging, then by volume desc, then rank asc.
  const order = { new: 0, surging: 1, steady: 2 } as const;
  items.sort((a, b) => order[a.diffStatus] - order[b.diffStatus] || b.volume - a.volume || a.rank - b.rank);
  return { items, newCount, surgingCount };
}

export function filterMonitorItems(
  items: readonly TrendingMonitorItem[],
  options: {
    categories?: readonly number[];
    minVolume?: number;
    includeKeywords?: readonly string[];
    excludeKeywords?: readonly string[];
    search?: string;
    onlyChanges?: boolean;
  },
): TrendingMonitorItem[] {
  const cats = options.categories?.length ? new Set(options.categories) : null;
  const minVol = options.minVolume ?? 0;
  const includes = (options.includeKeywords ?? []).map(k => k.trim().toLowerCase()).filter(Boolean);
  const excludes = (options.excludeKeywords ?? []).map(k => k.trim().toLowerCase()).filter(Boolean);
  const searchTokens = (options.search ?? '').split(/[\s,，]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const searchPos = searchTokens.filter(t => !t.startsWith('-'));
  const searchNeg = searchTokens.filter(t => t.startsWith('-') && t.length > 1).map(t => t.slice(1));

  return items.filter(item => {
    if (options.onlyChanges && item.diffStatus === 'steady') return false;
    if (item.volume < minVol) return false;
    if (cats && !item.categoryIds.some(id => cats.has(id))) return false;
    const haystack = [item.title, item.query, ...item.relatedQueries, ...item.categories].join(' ').toLowerCase();
    if (includes.length && !includes.some(kw => haystack.includes(kw))) return false;
    if (excludes.some(kw => haystack.includes(kw))) return false;
    if (searchPos.length && !searchPos.every(kw => haystack.includes(kw))) return false;
    if (searchNeg.some(kw => haystack.includes(kw))) return false;
    return true;
  });
}

function sanitizeRunsByRule(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object') {
    for (const [id, n] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) out[id] = Math.floor(n);
    }
  }
  return out;
}

/**
 * Same-day state written before per-rule tracking has only a global `count`. Seed every known rule with it
 * (conservative: attribution is unknown) so upgrading mid-day never resets any rule's daily cap to zero.
 */
function loadDailyRuns(raw: Partial<TrendingMonitorState['dailyRuns']>, rules: readonly { id?: unknown }[], today: string): TrendingMonitorState['dailyRuns'] {
  const count = typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count > 0 ? Math.floor(raw.count) : 0;
  const hasByRule = raw.byRule !== null && typeof raw.byRule === 'object' && !Array.isArray(raw.byRule);
  if (hasByRule) return { date: today, count, byRule: sanitizeRunsByRule(raw.byRule) };
  const byRule: Record<string, number> = {};
  if (count > 0) {
    for (const rule of rules) if (rule && typeof rule.id === 'string') byRule[rule.id] = count;
  }
  return { date: today, count, byRule };
}

/** Runs recorded today for one rule; used by the scheduler to enforce `rule.dailyCap` per rule. */
export function dailyRunsForRule(state: TrendingMonitorState, ruleId: string): number {
  return state.dailyRuns.byRule?.[ruleId] ?? 0;
}

export class TrendingMonitorStore {
  readonly filePath: string;
  constructor(private readonly snapshotDir: string) {
    this.filePath = join(snapshotDir, TRENDING_MONITOR_FILE);
  }

  /** Validate and normalize parsed JSON; null when the shape is not a v1 monitor state. */
  private tryNormalize(parsed: Partial<TrendingMonitorState> | null | undefined): TrendingMonitorState | null {
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.rules)) return null;
    const today = new Date().toISOString().slice(0, 10);
    const dailyRuns: TrendingMonitorState['dailyRuns'] = parsed.dailyRuns?.date === today
      ? loadDailyRuns(parsed.dailyRuns, parsed.rules, today)
      : { date: today, count: 0, byRule: {} };
    const pauseActive = typeof parsed.pausedUntil === 'string' && Date.parse(parsed.pausedUntil) > Date.now();
    return {
      version: 1,
      rules: parsed.rules,
      snapshots: parsed.snapshots && typeof parsed.snapshots === 'object' ? parsed.snapshots : {},
      events: Array.isArray(parsed.events) ? parsed.events.slice(0, MAX_EVENTS) : [],
      dailyRuns,
      pausedUntil: pauseActive ? parsed.pausedUntil! : null,
      pausedReason: pauseActive ? (parsed.pausedReason ?? null) : null,
      pausedRuleId: pauseActive ? (parsed.pausedRuleId ?? null) : null,
    };
  }

  private normalize(parsed: unknown): TrendingMonitorState | null {
    try { return this.tryNormalize(parsed as Partial<TrendingMonitorState>); } catch { return null; }
  }

  /** Read-only: a missing, corrupt, or unreadable file yields defaults in memory and never touches the file on disk. */
  async load(): Promise<TrendingMonitorState> {
    const read = await readJsonStateFile(this.filePath);
    if (read.kind === 'ok') return this.normalize(read.value) ?? emptyMonitorState();
    return emptyMonitorState();
  }

  /**
   * Load for a mutation. Only a missing file is a clean fresh start. A corrupt or wrong-shape file is moved
   * aside as `<path>.corrupt-<ts>` before defaults are used; an unreadable file refuses the mutation.
   */
  private async loadForUpdate(): Promise<TrendingMonitorState> {
    const read = await readJsonStateFile(this.filePath);
    if (read.kind === 'missing') return emptyMonitorState();
    if (read.kind === 'unreadable') {
      throw new Error(`Cannot read ${TRENDING_MONITOR_FILE}; refusing to overwrite it (${safeErrorMessage(read.error, 'read failed')}).`);
    }
    if (read.kind === 'ok') {
      const state = this.normalize(read.value);
      if (state) return state;
    }
    await quarantineCorruptFile(this.filePath);
    return emptyMonitorState();
  }

  async save(state: TrendingMonitorState): Promise<void> {
    await atomicWriteJson(this.filePath, state);
  }

  /** Serialized read-modify-write so scheduler refreshes and UI edits never clobber each other. */
  async update(mutator: (state: TrendingMonitorState) => TrendingMonitorState | Promise<TrendingMonitorState>): Promise<TrendingMonitorState> {
    return withFileLock(this.filePath, async () => {
      const next = await mutator(await this.loadForUpdate());
      await this.save(next);
      return next;
    });
  }

  async saveRule(input: Omit<TrendingMonitorRule, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<TrendingMonitorState> {
    const geos = normalizeTrendingGeos(input.geos.slice(0, MAX_RULE_GEOS));
    return this.update(state => {
      const nowIso = new Date().toISOString();
      const existing = input.id ? state.rules.find(r => r.id === input.id) : undefined;
      if (!existing && state.rules.length >= MAX_RULES) {
        throw new Error(`Maximum ${MAX_RULES} monitor rules allowed.`);
      }
      const rule: TrendingMonitorRule = {
        id: existing?.id ?? randomUUID(),
        name: input.name.trim().slice(0, 60) || `${geos.join(', ')} (${input.hours}h)`,
        geos,
        hours: input.hours,
        categories: [...new Set(input.categories.filter(n => Number.isInteger(n) && n > 0))],
        minVolume: Math.max(0, Math.floor(input.minVolume || 0)),
        includeKeywords: input.includeKeywords.map(k => k.trim()).filter(Boolean).slice(0, 20),
        excludeKeywords: input.excludeKeywords.map(k => k.trim()).filter(Boolean).slice(0, 20),
        intervalMinutes: input.intervalMinutes,
        allowActorFallback: Boolean(input.allowActorFallback),
        dailyCap: Math.min(48, Math.max(1, Math.floor(input.dailyCap || 12))),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      const rules = existing ? state.rules.map(r => r.id === rule.id ? rule : r) : [...state.rules, rule];
      return { ...state, rules };
    });
  }

  async deleteRule(ruleId: string): Promise<TrendingMonitorState> {
    return this.update(state => {
      const snapshots = { ...state.snapshots };
      delete snapshots[ruleId];
      const byRule = { ...(state.dailyRuns.byRule ?? {}) };
      delete byRule[ruleId];
      const clearsPause = state.pausedRuleId === ruleId;
      return {
        ...state,
        dailyRuns: { ...state.dailyRuns, byRule },
        ...(clearsPause ? { pausedUntil: null, pausedReason: null, pausedRuleId: null } : {}),
        rules: state.rules.filter(r => r.id !== ruleId),
        snapshots,
        events: state.events.filter(e => e.ruleId !== ruleId),
      };
    });
  }

  async markRead(ruleId?: string): Promise<TrendingMonitorState> {
    return this.update(state => {
      const snapshots: Record<string, TrendingRuleSnapshot> = {};
      for (const [id, snap] of Object.entries(state.snapshots)) {
        snapshots[id] = !ruleId || id === ruleId ? { ...snap, unreadCount: 0 } : snap;
      }
      return { ...state, snapshots };
    });
  }
}

export interface RefreshRuleOptions {
  store: TrendingMonitorStore;
  ruleId: string;
  localTransport?: Transport;
  /** Optional Actor fallback executor — only invoked when local fails AND rule.allowActorFallback is true. */
  actorFallback?: (input: { geos: string[]; hours: TrendingMonitorRule['hours']; limit: number }, signal?: AbortSignal) => Promise<{
    envelope: TrendsNowEnvelope & { ok?: boolean; status?: string; error?: { code?: string; message?: string }; meta?: { actorUsageUsd?: number | null } };
    egress: EgressMode;
  }>;
  signal?: AbortSignal;
  /** Informational only: scheduled and manual refreshes both keep unread notifications until `markRead`. */
  isScheduled?: boolean;
  /** Gap between per-geo upstream requests; defaults to the Trending Now limiter (1.5 s). Tests pass 0. */
  minIntervalMs?: number;
}

type RefreshOutcome = { state: TrendingMonitorState; snapshot: TrendingRuleSnapshot };

interface Flight {
  promise: Promise<RefreshOutcome>;
  /** Signal handed to the shared upstream fetch; aborted only once every attached caller has aborted. */
  controller: AbortController;
  callers: number;
}

/** Process-wide in-flight refreshes keyed by state file + rule, shared by the scheduler and manual route. */
const inFlightRefreshes = new Map<string, Flight>();

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

/** Attach one caller to a flight: its own abort rejects only its promise, and cancels the fetch only when it was the last caller. */
function attachToFlight(flight: Flight, signal: AbortSignal | undefined): Promise<RefreshOutcome> {
  flight.callers++;
  if (!signal) return flight.promise;
  return new Promise<RefreshOutcome>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => finish(() => {
      flight.callers--;
      if (flight.callers <= 0) flight.controller.abort(signal.reason);
      reject(abortError(signal));
    });
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
  });
}

/**
 * Choose the most severe per-geo failure: RATE_LIMITED/BLOCKED outrank other errors so a limit on any geo
 * activates the pause, and the longest Retry-After among limit errors is kept.
 */
function pickPrimaryGeoError(responses: readonly TrendingResponse[]): NonNullable<TrendingResponse['error']> | undefined {
  const errors = responses.flatMap(r => (r.error ? [r.error] : []));
  const limits = errors.filter(e => e.code === 'RATE_LIMITED' || e.code === 'BLOCKED');
  if (limits.length === 0) return errors[0];
  const primary = limits.find(e => e.code === 'RATE_LIMITED') ?? limits[0]!;
  const retries = limits.map(e => e.retryAfterSec).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return retries.length ? { ...primary, retryAfterSec: Math.max(...retries) } : primary;
}


export async function refreshMonitorRule(options: RefreshRuleOptions): Promise<RefreshOutcome> {
  const key = `${options.store.filePath}\u0000${options.ruleId}`;
  const existing = inFlightRefreshes.get(key);
  // Join the running fetch instead of issuing an overlapping upstream request for the same rule.
  if (existing && !existing.controller.signal.aborted) return attachToFlight(existing, options.signal);
  const controller = new AbortController();
  const flight: Flight = { controller, callers: 0, promise: undefined as unknown as Promise<RefreshOutcome> };
  flight.promise = runRefresh({ ...options, signal: controller.signal });
  inFlightRefreshes.set(key, flight);
  const clear = () => { if (inFlightRefreshes.get(key) === flight) inFlightRefreshes.delete(key); };
  flight.promise.then(clear, clear);
  return attachToFlight(flight, options.signal);
}

async function runRefresh(options: RefreshRuleOptions): Promise<RefreshOutcome> {
  const state = await options.store.load();
  const rule = state.rules.find(r => r.id === options.ruleId);
  if (!rule) throw new Error('Monitor rule not found.');

  const startedAt = Date.now();
  let egressUsed: EgressMode = 'local';
  let costUsd: number | null = 0;
  let responses: TrendingResponse[] = [];
  let status: 'ok' | 'partial' | 'error' = 'error';
  let errorCode: string | undefined;
  let errorMessage: string | undefined;
  let retryAfterSec: number | undefined;

  // 1. Always attempt free local direct fetch first ($0 Apify cost).
  const local = await listTrending(
    { geos: rule.geos, hours: rule.hours, limit: 60 },
    { transport: options.localTransport, stopOnBlocked: true, maxRetries: 0, signal: options.signal, ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}) },
  );
  responses = local.results;
  status = local.status;
  const firstErr = pickPrimaryGeoError(local.results);
  errorCode = firstErr?.code;
  retryAfterSec = firstErr?.retryAfterSec;
  errorMessage = firstErr?.message ? safeErrorMessage(new Error(firstErr.message), 'Trending Now request failed.') : undefined;

  // 2. Only fall back to Actor when explicitly enabled on the rule AND local failed.
  if (status === 'error' && rule.allowActorFallback && options.actorFallback) {
    try {
      const fallback = await options.actorFallback({ geos: rule.geos, hours: rule.hours, limit: 60 }, options.signal);
      egressUsed = fallback.egress;
      costUsd = typeof fallback.envelope.meta?.actorUsageUsd === 'number' ? fallback.envelope.meta.actorUsageUsd : null;
      if (fallback.envelope.ok && Array.isArray(fallback.envelope.byGeo)) {
        responses = trendsNowToTrendingResponses(fallback.envelope, rule.hours);
        const okCount = responses.filter(r => r.status === 'ok').length;
        status = okCount === responses.length ? 'ok' : okCount > 0 ? 'partial' : 'error';
        const fbErr = pickPrimaryGeoError(responses);
        errorCode = fbErr?.code;
        retryAfterSec = fbErr?.retryAfterSec;
        errorMessage = fbErr?.message ? safeErrorMessage(new Error(fbErr.message), 'Actor fallback failed.') : undefined;
      } else {
        errorCode = fallback.envelope.error?.code ?? errorCode ?? 'NETWORK_ERROR';
        retryAfterSec = (fallback.envelope.error as { retryAfterSec?: number } | undefined)?.retryAfterSec ?? retryAfterSec;
        const fallbackMessage = fallback.envelope.error?.message;
        errorMessage = fallbackMessage ? safeErrorMessage(new Error(fallbackMessage), 'Actor fallback failed.') : (errorMessage ?? 'Actor fallback failed.');
      }
    } catch (err) {
      errorMessage = safeErrorMessage(err, 'Actor fallback failed.');
    }
  }
  throwIfAborted(options.signal);

  const fetchedAt = new Date().toISOString();
  const durationMs = Math.max(0, Date.now() - startedAt);
  const mergedItems: TrendingItem[] = responses.flatMap(r => r.status === 'ok' ? r.items : []);
  // Geos that failed this round: their prior items are carried forward so recovery does not report them as brand-new.
  const failedGeos = new Set(responses.filter(r => r.status !== 'ok').map(r => r.geo.trim().toUpperCase()));

  let snapshot!: TrendingRuleSnapshot;
  const nextState = await options.store.update(live => {
    // Re-read inside the lock: the rule may have been edited or deleted, and edits made during the fetch must survive.
    if (!live.rules.some(r => r.id === rule.id)) throw new Error('Monitor rule not found.');
    const previous = live.snapshots[rule.id];
    let newEvents: TrendingDiffEvent[] = [];
    if (status === 'error' && previous) {
      // Preserve previous items on transient error so the dashboard stays useful.
      snapshot = { ...previous, fetchedAt, egressUsed, durationMs, costUsd, status: 'error', errorCode, errorMessage };
    } else {
      const carried: TrendingItem[] = status === 'partial' && previous
        ? previous.items
          .filter(item => failedGeos.has(item.geo.trim().toUpperCase()))
          .map(({ diffStatus: _diffStatus, previousVolume: _previousVolume, previousVolumeLabel: _previousVolumeLabel, ...item }) => item) as TrendingItem[]
        : [];
      const diff = diffSnapshotItems(previous?.items, [...mergedItems, ...carried]);
      // Count new/surging only among items that match the rule's configured filters.
      const matched = filterMonitorItems(diff.items, {
        categories: rule.categories,
        minVolume: rule.minVolume,
        includeKeywords: rule.includeKeywords,
        excludeKeywords: rule.excludeKeywords,
      });
      const matchedNew = matched.filter(i => i.diffStatus === 'new');
      const matchedSurging = matched.filter(i => i.diffStatus === 'surging');
      const unreadDelta = matchedNew.length + matchedSurging.length;
      snapshot = {
        ruleId: rule.id,
        fetchedAt,
        previousFetchedAt: previous?.fetchedAt ?? null,
        egressUsed,
        durationMs,
        costUsd,
        status,
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        items: diff.items,
        newCount: matchedNew.length,
        surgingCount: matchedSurging.length,
        unreadCount: (previous?.unreadCount ?? 0) + unreadDelta,
      };
      newEvents = [...matchedNew, ...matchedSurging].slice(0, 20).map(item => ({
        id: randomUUID(),
        ruleId: rule.id,
        ruleName: rule.name,
        geo: item.geo,
        title: item.title,
        query: item.query,
        type: item.diffStatus === 'new' ? 'new' : 'surging',
        volume: item.volume,
        volumeLabel: item.volumeLabel,
        ...(item.previousVolumeLabel ? { previousVolumeLabel: item.previousVolumeLabel } : {}),
        growthPct: item.growthPct,
        growthLabel: trendingGrowthLabel(item.growthPct),
        detectedAt: fetchedAt,
      }));
    }
    const today = fetchedAt.slice(0, 10);
    const sameDay = live.dailyRuns.date === today;
    const byRule = sameDay ? { ...(live.dailyRuns.byRule ?? {}) } : {};
    byRule[rule.id] = (byRule[rule.id] ?? 0) + 1;
    const dailyRuns = { date: today, count: (sameDay ? live.dailyRuns.count : 0) + 1, byRule };
    const hitLimit = errorCode === 'RATE_LIMITED' || errorCode === 'BLOCKED';
    const nowMs = Date.now();
    const livePauseActive = typeof live.pausedUntil === 'string' && Date.parse(live.pausedUntil) > nowMs;
    let pause: Pick<TrendingMonitorState, 'pausedUntil' | 'pausedReason' | 'pausedRuleId'>;
    if (hitLimit) {
      const backoffMs = monitorBackoffMs(retryAfterSec);
      if (livePauseActive && Date.parse(live.pausedUntil!) > nowMs + backoffMs) {
        // A new limit hit must never shorten a longer live pause (e.g. a 2 h Retry-After vs. a later short/missing one).
        pause = { pausedUntil: live.pausedUntil!, pausedReason: live.pausedReason ?? null, pausedRuleId: live.pausedRuleId ?? null };
      } else {
        pause = {
          pausedUntil: new Date(nowMs + backoffMs).toISOString(),
          pausedReason: errorMessage ?? `Google Trends rate limit reached; auto-poll paused for ${Math.round(backoffMs / 60_000)} minutes.`,
          pausedRuleId: rule.id,
        };
      }
    } else if (livePauseActive && !(status !== 'error' && (!live.pausedRuleId || live.pausedRuleId === rule.id))) {
      // Another rule's success, or any failed refresh, must not lift a live rate-limit backoff on the shared egress IP.
      pause = { pausedUntil: live.pausedUntil!, pausedReason: live.pausedReason ?? null, pausedRuleId: live.pausedRuleId ?? null };
    } else {
      pause = { pausedUntil: null, pausedReason: null, pausedRuleId: null };
    }
    return {
      ...live,
      snapshots: { ...live.snapshots, [rule.id]: snapshot },
      events: [...newEvents, ...live.events].slice(0, MAX_EVENTS),
      dailyRuns,
      ...pause,
    };
  });
  return { state: nextState, snapshot };
}

/** Background scheduler for rules with intervalMinutes > 0. Never runs when all rules are manual. */
export function startTrendingScheduler(options: {
  getStore: () => TrendingMonitorStore;
  refresh: (ruleId: string, signal: AbortSignal) => Promise<void>;
  intervalMs?: number;
}): () => void {
  let running = false;
  let disposed = false;
  const controller = new AbortController();

  const tick = async () => {
    if (running || disposed) return;
    running = true;
    try {
      const store = options.getStore();
      const state = await store.load();
      if (state.pausedUntil && Date.parse(state.pausedUntil) > Date.now()) return;
      for (const rule of state.rules) {
        if (disposed || rule.intervalMinutes <= 0) continue;
        if (dailyRunsForRule(state, rule.id) >= rule.dailyCap) continue;
        const snap = state.snapshots[rule.id];
        const last = snap ? Date.parse(snap.fetchedAt) : 0;
        if (Date.now() - last >= rule.intervalMinutes * 60_000) {
          await options.refresh(rule.id, controller.signal);
          break; // At most one rule per tick to stay gentle on Google Trends.
        }
      }
    } catch { /* Scheduler errors are recorded on the snapshot and retried next interval. */ }
    finally { running = false; }
  };

  const timer = setInterval(() => { void tick(); }, options.intervalMs ?? 60_000);
  timer.unref?.();
  return () => {
    disposed = true;
    clearInterval(timer);
    controller.abort();
  };
}
