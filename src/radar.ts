import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { atomicWriteJson, quarantineCorruptFile, readJsonStateFile, safeErrorMessage, withFileLock } from './monitor-util.js';
import { safeHttpUrl } from './safe-url.js';
import { listTrending, trendingGrowthLabel, trendingSignedGrowthLabel } from './trending.js';
import { throwIfAborted, type Transport } from './transport.js';
import type {
  RadarAnalysisResult,
  RadarItem,
  RadarMetrics,
  RadarScanState,
  RadarSignalBadge,
  RadarSourceId,
  RadarVerdict,
  WatchPoolEntry,
  WatchStatus,
} from './radar-types.js';
import { anyAbortSignal } from './abort-signal.js';

export const RADAR_STATE_FILE = 'radar-state.json';
const MAX_WATCH_POOL = 50;

interface RawCandidate {
  name: string;
  query: string;
  summary: string;
  category: RadarItem['category'];
  source: RadarSourceId;
  signal: RadarSignalBadge;
  weight: number;
  ageHours: number;
  ageLabel: string;
  velocityLabel: string;
  trafficValue: number;
  growthPct?: number;
  isHighValueSignal: boolean;
  url?: string;
  geo?: string;
  geos?: string[];
}

const TECH_CAT_IDS = new Set([3, 6, 15, 18]); // Business, Games, Science, Technology
export const RADAR_GOOGLE_GEOS = ['US', 'GB', 'JP', 'DE', 'FR', 'CA', 'AU', 'SG'] as const;
const STOP_WORDS = new Set(['show', 'hn', 'ask', 'the', 'for', 'with', 'and', 'from', 'using', 'open', 'source', 'free', 'new', 'app', 'tool', 'api', 'ai', 'llm', 'agent']);

export function normalizeRadarKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/^show\s+hn:\s*/i, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

function huggingFaceUrl(id: string, kind: 'model' | 'space'): string | undefined {
  const path = id.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  if (!path) return undefined;
  return safeHttpUrl(`https://huggingface.co/${kind === 'space' ? 'spaces/' : ''}${path}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeUrlField<T extends object>(value: T, key: 'primaryUrl' | 'url'): T {
  if (!isPlainObject(value)) return value;
  const record = value as Record<string, unknown>;
  if (!(key in record)) return value;
  const { [key]: raw, ...rest } = record;
  const safe = safeHttpUrl(raw);
  return (safe ? { ...rest, [key]: safe } : rest) as T;
}

/** Drop non-http(s) URLs from a persisted radar item (state files may be hand-edited or poisoned). */
function sanitizeRadarItemUrls(item: RadarItem): RadarItem {
  const next = sanitizeUrlField(item, 'primaryUrl');
  return Array.isArray(next.signals)
    ? { ...next, signals: next.signals.filter(isPlainObject).map(signal => sanitizeUrlField(signal, 'url')) }
    : next;
}

function primarySlug(name: string): string | null {
  const clean = name.toLowerCase().replace(/^show\s+hn:\s*/i, '').replace(/[^a-z0-9]+/g, '');
  return clean.length >= 3 && clean.length <= 24 ? clean : null;
}

function extractCoreTokens(text: string): string[] {
  return normalizeRadarKey(text)
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOP_WORDS.has(w));
}

function formatAgeLabel(ageHours: number, prefix = ''): string {
  const h = Math.max(1, Math.round(ageHours));
  if (h < 24) return `${prefix}${h}h 前`;
  const days = Math.max(1, Math.round(h / 24));
  return `${prefix}${days} 天`;
}

export function emptyRadarState(): RadarScanState {
  return {
    version: 1,
    scannedAt: null,
    previousScannedAt: null,
    durationMs: 0,
    sourceCounts: { github: 0, huggingface: 0, hn: 0, google: 0 },
    sourceErrors: {},
    items: [],
    watchPool: [],
    highValueCount: 0,
    newCount: 0,
    resonanceCount: 0,
    lastAnalysis: null,
  };
}

async function fetchJson(url: string, fetchImpl: typeof globalThis.fetch, signal?: AbortSignal, headers?: Record<string, string>) {
  const timeout = AbortSignal.timeout(12_000);
  const combined = signal ? anyAbortSignal([signal, timeout]) : timeout;
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'google-trends-for-agent/radar', ...headers },
    signal: combined,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchGithubBreakouts(fetchImpl: typeof globalThis.fetch, signal?: AbortSignal): Promise<RawCandidate[]> {
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10);
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(`created:>=${since} stars:>=80`)}&sort=stars&order=desc&per_page=20`;
  const data = await fetchJson(url, fetchImpl, signal, {
    ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
  }) as { items?: Array<{ name?: string; full_name?: string; description?: string; stargazers_count?: number; created_at?: string; html_url?: string }> };

  const now = Date.now();
  return (data.items ?? []).slice(0, 16).map(repo => {
    const stars = repo.stargazers_count ?? 0;
    const ageHours = Math.max(1, (now - Date.parse(repo.created_at ?? '')) / 3_600_000 || 24);
    const ageDays = Math.max(1, Math.round(ageHours / 24));
    const perDay = Math.round(stars / ageDays);
    const name = repo.name || repo.full_name || 'Unknown repo';
    const starsText = stars >= 1000 ? `${(stars / 1000).toFixed(1)}K★` : `${stars}★`;
    const isHighValue = (ageDays <= 7 && perDay >= 150) || perDay >= 300 || stars >= 1500;
    const repoUrl = safeHttpUrl(repo.html_url);
    return {
      name,
      query: name.replace(/[-_]+/g, ' '),
      summary: (repo.description ?? '').trim().slice(0, 140) || `GitHub 建库 ${ageDays} 天，日均 +${perDay}★`,
      category: 'tool' as const,
      source: 'github' as const,
      ageHours,
      ageLabel: `建库 ${ageDays} 天`,
      velocityLabel: `+${perDay}★/天 (${starsText})`,
      trafficValue: perDay,
      isHighValueSignal: isHighValue,
      signal: {
        source: 'github',
        label: `GitHub ${ageDays}天 · ${starsText} (+${perDay}/天)`,
        ...(repoUrl ? { url: repoUrl } : {}),
        metric: perDay,
      },
      weight: Math.min(100, 36 + Math.log10(Math.max(10, perDay)) * 28 + (ageDays <= 5 ? 12 : 0)),
      ...(repoUrl ? { url: repoUrl } : {}),
    };
  });
}

async function fetchHuggingFaceTrending(fetchImpl: typeof globalThis.fetch, signal?: AbortSignal): Promise<RawCandidate[]> {
  const [modelsRes, spacesRes] = await Promise.allSettled([
    fetchJson('https://huggingface.co/api/models?sort=trendingScore&direction=-1&limit=15', fetchImpl, signal),
    fetchJson('https://huggingface.co/api/spaces?sort=trendingScore&direction=-1&limit=10', fetchImpl, signal),
  ]);
  const out: RawCandidate[] = [];
  if (modelsRes.status === 'fulfilled' && Array.isArray(modelsRes.value)) {
    for (const [idx, m] of (modelsRes.value as Array<{ id?: string; likes?: number; pipeline_tag?: string; createdAt?: string }>).slice(0, 10).entries()) {
      const id = String(m.id ?? '');
      const shortName = id.includes('/') ? id.split('/').slice(1).join('/') : id;
      if (!shortName) continue;
      const likes = m.likes ?? 0;
      const modelUrl = huggingFaceUrl(id, 'model');
      const ageHours = m.createdAt ? Math.max(1, (Date.now() - Date.parse(m.createdAt)) / 3_600_000) : 48;
      out.push({
        name: shortName,
        query: shortName.replace(/[-_]+/g, ' '),
        summary: m.pipeline_tag ? `Hugging Face 热门 ${m.pipeline_tag} 模型（${id}）` : `Hugging Face Trending 模型（${id}）`,
        category: 'model',
        source: 'huggingface',
        ageHours,
        ageLabel: formatAgeLabel(ageHours),
        velocityLabel: `HF #${idx + 1} · ${likes} 赞`,
        trafficValue: likes,
        isHighValueSignal: idx < 4 && likes >= 150,
        signal: {
          source: 'huggingface',
          label: `HF Model #${idx + 1} · ${likes}赞`,
          ...(modelUrl ? { url: modelUrl } : {}),
          metric: likes,
        },
        weight: Math.max(30, 74 - idx * 4),
        ...(modelUrl ? { url: modelUrl } : {}),
      });
    }
  }
  if (spacesRes.status === 'fulfilled' && Array.isArray(spacesRes.value)) {
    for (const [idx, sp] of (spacesRes.value as Array<{ id?: string; likes?: number; createdAt?: string }>).slice(0, 6).entries()) {
      const id = String(sp.id ?? '');
      const shortName = id.includes('/') ? id.split('/').slice(1).join('/') : id;
      if (!shortName) continue;
      const likes = sp.likes ?? 0;
      const spaceUrl = huggingFaceUrl(id, 'space');
      const ageHours = sp.createdAt ? Math.max(1, (Date.now() - Date.parse(sp.createdAt)) / 3_600_000) : 48;
      out.push({
        name: shortName,
        query: shortName.replace(/[-_]+/g, ' '),
        summary: `Hugging Face 热门在线 Demo Space（${id}）`,
        category: 'product',
        source: 'huggingface',
        ageHours,
        ageLabel: formatAgeLabel(ageHours),
        velocityLabel: `HF Space #${idx + 1} · ${likes} 赞`,
        trafficValue: likes,
        isHighValueSignal: idx < 3 && likes >= 120,
        signal: {
          source: 'huggingface',
          label: `HF Space #${idx + 1} · ${likes}赞`,
          ...(spaceUrl ? { url: spaceUrl } : {}),
          metric: likes,
        },
        weight: Math.max(25, 64 - idx * 5),
        ...(spaceUrl ? { url: spaceUrl } : {}),
      });
    }
  }
  if (!out.length && modelsRes.status === 'rejected' && spacesRes.status === 'rejected') {
    throw new Error('Hugging Face API unavailable');
  }
  return out;
}

async function fetchHackerNews(fetchImpl: typeof globalThis.fetch, signal?: AbortSignal): Promise<RawCandidate[]> {
  const data = await fetchJson('https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=18', fetchImpl, signal) as {
    hits?: Array<{ objectID?: string; title?: string; url?: string; points?: number; num_comments?: number; created_at_i?: number; _tags?: string[] }>;
  };
  const nowSec = Date.now() / 1000;
  return (data.hits ?? []).filter(h => (h.points ?? 0) >= 40 && h.title).slice(0, 12).map(hit => {
    const rawTitle = String(hit.title);
    const isShow = /^show\s+hn:/i.test(rawTitle) || (hit._tags ?? []).includes('show_hn');
    const cleanName = rawTitle.replace(/^show\s+hn:\s*/i, '').split(/\s+[–—-]\s+/)[0]!.trim().slice(0, 48);
    const hnUrl = `https://news.ycombinator.com/item?id=${encodeURIComponent(String(hit.objectID ?? ''))}`;
    const linkUrl = safeHttpUrl(hit.url) ?? hnUrl;
    const points = hit.points ?? 0;
    const ageHours = hit.created_at_i ? Math.max(1, (nowSec - hit.created_at_i) / 3600) : 12;
    const ptsPerHour = Math.round(points / Math.max(1, ageHours));
    return {
      name: cleanName || rawTitle.slice(0, 48),
      query: (cleanName || rawTitle).slice(0, 48),
      summary: rawTitle.length > cleanName.length + 3 ? rawTitle : `${isShow ? 'Show HN' : 'HN 首页'} 热议：${points} 赞 · ${hit.num_comments ?? 0} 评论`,
      category: isShow ? 'product' as const : 'trend' as const,
      source: 'hn' as const,
      ageHours,
      ageLabel: formatAgeLabel(ageHours),
      velocityLabel: `HN ${points}赞 (+${ptsPerHour}/h)`,
      trafficValue: points,
      isHighValueSignal: (isShow && points >= 100) || (points >= 200 && ageHours <= 18) || ptsPerHour >= 30,
      signal: {
        source: 'hn',
        label: `${isShow ? 'Show HN' : 'HN'} ${points}赞 · ${hit.num_comments ?? 0}评`,
        url: linkUrl,
        metric: points,
      },
      weight: Math.min(95, 34 + Math.log10(Math.max(10, points)) * 24 + (isShow ? 10 : 0)),
      url: linkUrl,
    };
  });
}

async function fetchGoogleTrendsNow(localTransport?: Transport, signal?: AbortSignal, minIntervalMs = 250): Promise<RawCandidate[]> {
  const res = await listTrending(
    { geos: [...RADAR_GOOGLE_GEOS], hours: 24, limit: 20 },
    { transport: localTransport, minIntervalMs, stopOnBlocked: true, maxRetries: 0, signal },
  );
  const succeeded = res.results.filter(r => r.status === 'ok');
  if (!succeeded.length) {
    const firstErr = res.results.find(r => r.error)?.error;
    throw new Error(firstErr?.message ?? 'Google Trends Now unavailable');
  }

  const now = Date.now();
  const byKey = new Map<string, {
    title: string;
    geos: string[];
    maxVolume: number;
    volumeLabel: string;
    maxGrowth: number;
    minAgeHours: number;
    related: string[];
    isTech: boolean;
  }>();

  for (const country of succeeded) {
    const techItems = country.items.filter(i => i.categoryIds.some(id => TECH_CAT_IDS.has(id)));
    const pool = techItems.length >= 3 ? techItems.slice(0, 8) : country.items.slice(0, 6);
    for (const item of pool) {
      const key = normalizeRadarKey(item.title);
      if (!key) continue;
      const isTech = item.categoryIds.some(id => TECH_CAT_IDS.has(id));
      const ageHours = item.startedAt ? Math.max(1, (now - Date.parse(item.startedAt)) / 3_600_000) : 12;
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.geos.includes(country.geo)) existing.geos.push(country.geo);
        if (item.volume > existing.maxVolume) {
          existing.maxVolume = item.volume;
          existing.volumeLabel = item.volumeLabel;
        }
        if (item.growthPct > existing.maxGrowth) existing.maxGrowth = item.growthPct;
        if (ageHours < existing.minAgeHours) existing.minAgeHours = ageHours;
        if (isTech) existing.isTech = true;
      } else {
        byKey.set(key, {
          title: item.title,
          geos: [country.geo],
          maxVolume: item.volume,
          volumeLabel: item.volumeLabel,
          maxGrowth: item.growthPct,
          minAgeHours: ageHours,
          related: item.relatedQueries.slice(0, 3),
          isTech,
        });
      }
    }
  }

  return [...byKey.values()]
    .sort((a, b) => b.geos.length - a.geos.length || Number(b.isTech) - Number(a.isTech) || b.maxVolume - a.maxVolume)
    .slice(0, 18)
    .map(entry => {
      const multi = entry.geos.length >= 2;
      const geoTag = multi ? `全球 ${entry.geos.length} 国 (${entry.geos.slice(0, 3).join('/')})` : entry.geos[0]!;
      const isHighValue = (entry.geos.length >= 2 && entry.maxVolume >= 20_000)
        || (entry.minAgeHours <= 24 && entry.maxVolume >= 20_000 && entry.maxGrowth >= 400)
        || (entry.isTech && entry.maxVolume >= 50_000);
      return {
        name: entry.title,
        query: entry.title,
        summary: entry.related.length
          ? `${geoTag} 实时飙升 · 相关搜索：${entry.related.join('、')}`
          : `${geoTag} 24h Google 搜索量 ${entry.volumeLabel}${entry.maxGrowth > 0 ? ` (${trendingSignedGrowthLabel(entry.maxGrowth)})` : ''}`,
        category: 'trend' as const,
        source: 'google' as const,
        ageHours: entry.minAgeHours,
        ageLabel: formatAgeLabel(entry.minAgeHours, '起涨 '),
        velocityLabel: `${entry.volumeLabel}${entry.maxGrowth > 0 ? ` · ${trendingSignedGrowthLabel(entry.maxGrowth)}` : ''}`,
        trafficValue: entry.maxVolume,
        growthPct: entry.maxGrowth,
        isHighValueSignal: isHighValue,
        geo: multi ? '' : entry.geos[0]!,
        geos: entry.geos,
        signal: {
          source: 'google',
          label: `Google ${geoTag} · ${entry.volumeLabel}`,
          metric: entry.maxVolume,
        },
        weight: Math.min(100, 36 + Math.log10(Math.max(100, entry.maxVolume)) * 10 + (entry.geos.length - 1) * 18 + (entry.maxGrowth >= 500 ? 12 : 0)),
      };
    });
}

async function checkDotComAvailability(slug: string, fetchImpl: typeof globalThis.fetch, signal?: AbortSignal): Promise<boolean | null> {
  try {
    const timeout = AbortSignal.timeout(4000);
    const combined = signal ? anyAbortSignal([signal, timeout]) : timeout;
    const res = await fetchImpl(`https://rdap.verisign.com/com/v1/domain/${encodeURIComponent(slug)}.com`, {
      method: 'GET',
      headers: { accept: 'application/rdap+json' },
      signal: combined,
    });
    if (res.status === 404) return true;
    if (res.status === 200) return false;
    return null;
  } catch {
    return null;
  }
}

/** Merge candidates across sources, applying freshness decay & high-value effectiveness grading. */
export function mergeRadarSignals(
  candidates: readonly RawCandidate[],
  previousItems: readonly RadarItem[],
  nowIso: string,
): RadarItem[] {
  const prevByKey = new Map(previousItems.map(i => [normalizeRadarKey(i.name), i]));
  const hasPrev = prevByKey.size > 0;
  const nowMs = Date.parse(nowIso);

  interface Bucket {
    item: RadarItem;
    tokens: Set<string>;
    key: string;
    highSignalCount: number;
  }
  const buckets: Bucket[] = [];

  for (const cand of candidates) {
    const key = normalizeRadarKey(cand.name);
    if (!key) continue;
    const tokens = new Set(extractCoreTokens(cand.name));
    const match = buckets.find(b => {
      if (b.key === key) return true;
      if (b.key.length >= 4 && key.length >= 4 && (b.key.includes(key) || key.includes(b.key))) return true;
      if (tokens.size >= 1 && b.tokens.size >= 1) {
        let overlap = 0;
        for (const tok of tokens) if (b.tokens.has(tok) && tok.length >= 4) overlap++;
        if (overlap >= Math.min(tokens.size, b.tokens.size) && overlap >= 1 && (tokens.size <= 2 || overlap >= 2)) return true;
      }
      return false;
    });

    if (match) {
      if (!match.item.sources.includes(cand.source)) {
        match.item.sources.push(cand.source);
        match.item.resonance = match.item.sources.length;
      }
      if (!match.item.signals.some(s => s.source === cand.source && s.label === cand.signal.label)) {
        match.item.signals.push(cand.signal);
      }
      if (cand.isHighValueSignal) match.highSignalCount++;
      match.item.score = Math.round(match.item.score + cand.weight * 0.65 + (match.item.resonance > 1 ? 35 : 0));
      if (cand.ageHours < match.item.metrics.ageHours) {
        match.item.metrics.ageHours = cand.ageHours;
        match.item.metrics.ageLabel = cand.ageLabel;
      }
      if (cand.trafficValue > match.item.metrics.trafficValue) {
        match.item.metrics.trafficValue = cand.trafficValue;
        match.item.metrics.velocityLabel = cand.velocityLabel;
      }
      if (!match.item.primaryUrl && cand.url) match.item.primaryUrl = cand.url;
      if (cand.geo !== undefined && match.item.geo === undefined) match.item.geo = cand.geo;
      if (cand.geos?.length) {
        match.item.geos = [...new Set([...(match.item.geos ?? []), ...cand.geos])];
      }
    } else {
      const prior = prevByKey.get(key);
      const firstSeenAt = prior?.firstSeenAt ?? nowIso;
      const slug = primarySlug(cand.name);
      const metrics: RadarMetrics = {
        ageHours: cand.ageHours,
        ageLabel: cand.ageLabel,
        velocityLabel: cand.velocityLabel,
        burstScore: 0,
        trafficValue: cand.trafficValue,
        ...(cand.growthPct !== undefined ? { growthPct: cand.growthPct, growthLabel: trendingGrowthLabel(cand.growthPct) } : {}),
      };
      buckets.push({
        key,
        tokens,
        highSignalCount: cand.isHighValueSignal ? 1 : 0,
        item: {
          id: prior?.id ?? randomUUID(),
          name: cand.name,
          query: cand.query,
          summary: cand.summary,
          category: cand.category,
          verdict: 'early',
          metrics,
          sources: [cand.source],
          resonance: 1,
          score: Math.round(cand.weight),
          isNew: hasPrev ? !prior : true,
          firstSeenAt,
          ...(cand.geo !== undefined ? { geo: cand.geo } : {}),
          ...(cand.geos?.length ? { geos: cand.geos } : {}),
          ...(slug ? { dotComDomain: `${slug}.com` } : {}),
          signals: [cand.signal],
          ...(cand.url ? { primaryUrl: cand.url } : {}),
          discoveredAt: nowIso,
        },
      });
    }
  }

  // Finalize freshness decay, burstScore (0-100), and effectiveness verdict.
  for (const b of buckets) {
    const item = b.item;
    const seenHours = Math.max(0, (nowMs - Date.parse(item.firstSeenAt)) / 3_600_000);
    // Freshness multiplier: 1.15x within 24h, decays smoothly after 3 days unless multi-source resonant.
    const freshnessFactor = seenHours <= 24 ? 1.15 : seenHours <= 72 ? 1.0 : Math.max(0.65, 1 - (seenHours - 72) / 240);
    const burstScore = Math.min(99, Math.round(item.score * freshnessFactor));
    item.metrics.burstScore = burstScore;

    const verdict: RadarVerdict =
      item.resonance >= 2 || (b.highSignalCount >= 1 && item.metrics.ageHours <= 168)
        ? 'high_value'
        : item.metrics.ageHours <= 168 || item.isNew
          ? 'early'
          : 'broad';
    item.verdict = verdict;
  }

  const verdictRank = { high_value: 0, early: 1, broad: 2 } as const;
  return buckets
    .map(b => b.item)
    .sort((a, b) => verdictRank[a.verdict] - verdictRank[b.verdict] || b.resonance - a.resonance || b.metrics.burstScore - a.metrics.burstScore)
    .slice(0, 36);
}

/** Reconcile Watch Pool entries against latest multi-source scan to track rising / watching / cooling. */
export function reconcileWatchPool(
  pool: readonly WatchPoolEntry[],
  latestItems: readonly RadarItem[],
  nowIso: string,
): WatchPoolEntry[] {
  const byKey = new Map(latestItems.map(i => [normalizeRadarKey(i.name), i]));
  const nowMs = Date.parse(nowIso);
  return pool.map(entry => {
    const match = byKey.get(normalizeRadarKey(entry.name));
    const ageHours = Math.max(0, (nowMs - Date.parse(entry.addedAt)) / 3_600_000);
    if (!match) {
      const status: WatchStatus = ageHours >= 48 ? 'cooling' : 'watching';
      return { ...entry, lastCheckedAt: nowIso, status };
    }
    const nextTraffic = match.metrics.trafficValue;
    const nextRes = match.resonance;
    const status: WatchStatus =
      nextRes > entry.baselineResonance || (entry.baselineTrafficValue > 0 && nextTraffic >= entry.baselineTrafficValue * 1.25)
        ? 'rising'
        : (entry.baselineTrafficValue > 0 && nextTraffic < entry.baselineTrafficValue * 0.6 && ageHours >= 24)
          ? 'cooling'
          : 'watching';
    return {
      ...entry,
      lastCheckedAt: nowIso,
      status,
      currentMetricLabel: match.metrics.velocityLabel,
      currentTrafficValue: nextTraffic,
      currentResonance: nextRes,
      sources: [...new Set([...entry.sources, ...match.sources])],
      ...(match.dotComAvailable !== undefined ? { dotComAvailable: match.dotComAvailable } : {}),
    };
  });
}

export class RadarStore {
  readonly filePath: string;
  constructor(private readonly snapshotDir: string) {
    this.filePath = join(snapshotDir, RADAR_STATE_FILE);
  }

  /** Validate and normalize parsed JSON; null when the shape is not a v1 radar state. */
  private tryNormalize(parsed: Partial<RadarScanState> | null | undefined): RadarScanState | null {
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.items)) return null;
    const items: RadarItem[] = parsed.items.filter(isPlainObject).map(rawItem => {
      const item = rawItem as Partial<RadarItem>;
      const firstSignal = Array.isArray(item.signals) ? item.signals[0] : undefined;
      const burstScore = item.metrics?.burstScore ?? Math.min(100, Math.max(20, Math.round(((item.score ?? 100) / 300) * 100)));
      const metrics: RadarMetrics = item.metrics ?? {
        ageHours: 24,
        ageLabel: '近期',
        velocityLabel: firstSignal?.label ?? '实时热点',
        burstScore,
        trafficValue: firstSignal?.metric ?? 0,
      };
      const verdict: RadarVerdict = item.verdict ?? (
        (item.resonance ?? 1) >= 2 || burstScore >= 72
          ? 'high_value'
          : burstScore >= 48
            ? 'early'
            : 'broad'
      );
      return sanitizeRadarItemUrls({
        ...(item as RadarItem),
        metrics,
        verdict,
      });
    });
    const watchPool = Array.isArray(parsed.watchPool)
      ? parsed.watchPool.filter(isPlainObject).map(entry => sanitizeUrlField(entry as WatchPoolEntry, 'primaryUrl'))
      : [];
    return {
      ...emptyRadarState(),
      ...parsed,
      items,
      watchPool,
      highValueCount: typeof parsed.highValueCount === 'number'
        ? parsed.highValueCount
        : items.filter(i => i.verdict === 'high_value').length,
    };
  }

  private normalize(parsed: unknown): RadarScanState | null {
    try { return this.tryNormalize(parsed as Partial<RadarScanState>); } catch { return null; }
  }

  /** Read-only: a missing, corrupt, or unreadable file yields an empty state in memory and never touches the file on disk. */
  async load(): Promise<RadarScanState> {
    const read = await readJsonStateFile(this.filePath);
    if (read.kind === 'ok') return this.normalize(read.value) ?? emptyRadarState();
    return emptyRadarState();
  }

  /**
   * Load for a mutation. Only a missing file is a clean first scan. A corrupt or wrong-shape file is moved aside
   * as `<path>.corrupt-<ts>` before an empty state is used; an unreadable file refuses the mutation.
   */
  private async loadForUpdate(): Promise<RadarScanState> {
    const read = await readJsonStateFile(this.filePath);
    if (read.kind === 'missing') return emptyRadarState();
    if (read.kind === 'unreadable') {
      throw new Error(`Cannot read ${RADAR_STATE_FILE}; refusing to overwrite it (${safeErrorMessage(read.error, 'read failed')}).`);
    }
    if (read.kind === 'ok') {
      const state = this.normalize(read.value);
      if (state) return state;
    }
    await quarantineCorruptFile(this.filePath);
    return emptyRadarState();
  }

  async save(state: RadarScanState): Promise<void> {
    await atomicWriteJson(this.filePath, state);
  }

  /** Serialized read-modify-write so a long scan or analysis never overwrites Watch Pool edits made meanwhile. */
  async update(mutator: (state: RadarScanState) => RadarScanState | Promise<RadarScanState>): Promise<RadarScanState> {
    return withFileLock(this.filePath, async () => {
      const next = await mutator(await this.loadForUpdate());
      await this.save(next);
      return next;
    });
  }

  async addToWatchPool(input: { itemId?: string; term?: string; geo?: string }): Promise<RadarScanState> {
    return this.update(state => {
      const nowIso = new Date().toISOString();
      const item = input.itemId ? state.items.find(i => i.id === input.itemId) : undefined;
      const name = item?.name ?? input.term?.trim();
      if (!name) throw new Error('Keyword is required to add to Watch Pool.');
      const key = normalizeRadarKey(name);
      if (state.watchPool.some(e => normalizeRadarKey(e.name) === key)) return state;
      const entry: WatchPoolEntry = {
        id: randomUUID(),
        name,
        query: item?.query ?? name,
        geo: item?.geo ?? (input.geo?.trim().toUpperCase() || 'US'),
        addedAt: nowIso,
        lastCheckedAt: nowIso,
        status: 'watching',
        baselineMetricLabel: item?.metrics.velocityLabel ?? '手动入池',
        baselineTrafficValue: item?.metrics.trafficValue ?? 0,
        baselineResonance: item?.resonance ?? 1,
        currentMetricLabel: item?.metrics.velocityLabel ?? '手动入池',
        currentTrafficValue: item?.metrics.trafficValue ?? 0,
        currentResonance: item?.resonance ?? 1,
        sources: item?.sources ? [...item.sources] : ['google'],
        ...(item?.dotComDomain ? { dotComDomain: item.dotComDomain } : {}),
        ...(item?.dotComAvailable !== undefined ? { dotComAvailable: item.dotComAvailable } : {}),
        ...(item?.primaryUrl ? { primaryUrl: item.primaryUrl } : {}),
      };
      return { ...state, watchPool: [entry, ...state.watchPool].slice(0, MAX_WATCH_POOL) };
    });
  }

  async removeFromWatchPool(entryId: string): Promise<RadarScanState> {
    return this.update(state => ({ ...state, watchPool: state.watchPool.filter(e => e.id !== entryId) }));
  }
}

export async function scanMultiSourceRadar(options: {
  store: RadarStore;
  fetch?: typeof globalThis.fetch;
  localTransport?: Transport;
  checkDomains?: boolean;
  signal?: AbortSignal;
  /** Gap between per-geo Google Trends requests (default 250 ms). Tests pass 0. */
  googleMinIntervalMs?: number;
}): Promise<RadarScanState> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const previous = await options.store.load();
  const startedAt = Date.now();

  const [gh, hf, hn, gt] = await Promise.allSettled([
    fetchGithubBreakouts(fetchImpl, options.signal),
    fetchHuggingFaceTrending(fetchImpl, options.signal),
    fetchHackerNews(fetchImpl, options.signal),
    fetchGoogleTrendsNow(options.localTransport, options.signal, options.googleMinIntervalMs),
  ]);

  const sourceErrors: Partial<Record<RadarSourceId, string>> = {};
  const candidates: RawCandidate[] = [];
  const sourceCounts: Record<RadarSourceId, number> = { github: 0, huggingface: 0, hn: 0, google: 0 };

  const collect = (id: RadarSourceId, res: PromiseSettledResult<RawCandidate[]>) => {
    if (res.status === 'fulfilled') {
      sourceCounts[id] = res.value.length;
      candidates.push(...res.value);
    } else {
      sourceErrors[id] = safeErrorMessage(res.reason, 'Fetch failed');
    }
  };
  collect('github', gh);
  collect('huggingface', hf);
  collect('hn', hn);
  collect('google', gt);

  const nowIso = new Date().toISOString();
  const items = mergeRadarSignals(candidates, previous.items, nowIso);

  if (options.checkDomains !== false) {
    const toCheck = items.filter(i => i.dotComDomain).slice(0, 6);
    await Promise.allSettled(toCheck.map(async item => {
      const slug = item.dotComDomain!.replace(/\.com$/, '');
      item.dotComAvailable = await checkDotComAvailability(slug, fetchImpl, options.signal);
    }));
  }

  throwIfAborted(options.signal);
  // Re-read the Watch Pool inside the lock so entries added or removed during the scan survive.
  return options.store.update(live => ({
    version: 1,
    scannedAt: nowIso,
    previousScannedAt: previous.scannedAt,
    durationMs: Math.max(0, Date.now() - startedAt),
    sourceCounts,
    sourceErrors,
    items,
    watchPool: reconcileWatchPool(live.watchPool, items, nowIso),
    highValueCount: items.filter(i => i.verdict === 'high_value').length,
    newCount: items.filter(i => i.isNew).length,
    resonanceCount: items.filter(i => i.resonance >= 2).length,
    lastAnalysis: live.lastAnalysis ?? null,
  }));
}

export function buildRadarPrompt(
  items: readonly RadarItem[],
  watchPool: readonly WatchPoolEntry[],
  opts: { target?: RadarItem; scope: 'all' | 'item' | 'pool'; question?: string },
): string {
  if (opts.scope === 'pool') {
    const rows = watchPool.map((e, i) => {
      const days = Math.max(0, Math.floor((Date.now() - Date.parse(e.addedAt)) / 86_400_000));
      return `${i + 1}. ${e.name} [D${days} · 状态:${e.status}] 入池:${e.baselineMetricLabel} → 当前:${e.currentMetricLabel} (${e.sources.join('/')})`;
    }).join('\n');
    return [
      `请作为犀利克制的 AI 产品与 SEO 增长顾问，复盘我观察池里的这 ${watchPool.length} 个候选词：`,
      rows || '（观察池为空）',
      opts.question ? `\n重点问题：${opts.question}` : '',
      `\n请直接给出裁决：1) 哪 1-2 个词属于「优先行动」（该立刻做站/写内容/立项） 2) 哪些继续观察 3 天 3) 哪些热度已退潮建议立刻踢出池子。`,
    ].filter(Boolean).join('\n');
  }
  if (opts.target) {
    const t = opts.target;
    return [
      `请评估这个刚冒头的新词：「${t.name}」`,
      `- 有效度：${t.verdict} · 爆发分 ${t.metrics.burstScore}/100 · 时效 ${t.metrics.ageLabel} · 流速 ${t.metrics.velocityLabel}`,
      `- 平台信号（${t.resonance} 端共振）：${t.signals.map(s => s.label).join(' | ')}`,
      `- 简介：${t.summary}`,
      t.dotComDomain ? `- .com 域名：${t.dotComDomain}（${t.dotComAvailable === true ? '可注册' : t.dotComAvailable === false ? '已被注册' : '未知'}）` : '',
      opts.question ? `- 我的重点问题：${opts.question}` : '',
      `请判断：1) 是否属于有效真需求（而非一波流） 2) 建议切入角度 3) 建议查哪些 Google Trends 对比词验证真实日搜索量。`,
    ].filter(Boolean).join('\n');
  }
  const top = items.filter(i => i.verdict === 'high_value').slice(0, 10);
  const list = (top.length ? top : items.slice(0, 10)).map((item, i) =>
    `${i + 1}. ${item.name} [${item.metrics.ageLabel} · ${item.metrics.velocityLabel} · ${item.resonance}端] — ${item.summary}`,
  ).join('\n');
  return [
    `以下是今日筛选出的「高有效新词」（新冒头 + 高流量/高增速）：`,
    list,
    opts.question ? `\n重点关注方向：${opts.question}` : '',
    `\n请用极简、克制的风格输出：1) 今日最值得立刻入池追踪或验证搜索量的 3 个词 2) 为什么它们有效 3) 哪些属于泛热度可以跳过。`,
  ].filter(Boolean).join('\n');
}

export async function analyzeRadarState(options: {
  store: RadarStore;
  itemId?: string;
  scope?: 'all' | 'item' | 'pool';
  question?: string;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<{ state: RadarScanState; analysis: RadarAnalysisResult }> {
  const state = await options.store.load();
  const target = options.itemId ? state.items.find(i => i.id === options.itemId) : undefined;
  const scope: 'all' | 'item' | 'pool' = options.scope ?? (target ? 'item' : 'all');
  const promptForChat = buildRadarPrompt(state.items, state.watchPool, { target, scope, question: options.question });
  const nowIso = new Date().toISOString();

  const apiKey = process.env.DEEPSEEK_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
  const baseUrl = process.env.DEEPSEEK_API_KEY?.trim()
    ? (process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com/v1')
    : (process.env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1');
  const model = process.env.DEEPSEEK_API_KEY?.trim() ? 'deepseek-chat' : (process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini');

  const safeBase = /^https:\/\//i.test(baseUrl) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(baseUrl);
  if (apiKey && safeBase && (state.items.length > 0 || state.watchPool.length > 0)) {
    try {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        signal: options.signal ? anyAbortSignal([options.signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
        body: JSON.stringify({
          model,
          temperature: 0.3,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: '你是犀利克制的 AI 产品与趋势分析师。请严格返回 JSON：{"headline":"一句核心结论","bullets":[{"title":"小标题","detail":"2句话以内的判断","action":"建议动作"}]}，最多 3 条 bullet，用简体中文，禁止使用 emoji。' },
            { role: 'user', content: promptForChat },
          ],
        }),
      });
      if (res.ok) {
        const json = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
        const parsed = JSON.parse(json.choices?.[0]?.message?.content ?? '{}') as {
          headline?: string;
          bullets?: Array<{ title?: string; detail?: string; action?: string }>;
        };
        if (parsed.headline && Array.isArray(parsed.bullets) && parsed.bullets.length) {
          const analysis: RadarAnalysisResult = {
            generatedAt: nowIso,
            mode: 'llm',
            scope,
            ...(target ? { targetName: target.name } : {}),
            headline: parsed.headline,
            bullets: parsed.bullets.slice(0, 3).map(b => ({
              title: String(b.title ?? ''),
              detail: String(b.detail ?? ''),
              ...(b.action ? { action: String(b.action) } : {}),
            })),
            promptForChat,
          };
          const next = await options.store.update(live => ({ ...live, lastAnalysis: analysis }));
          return { state: next, analysis };
        }
      }
    } catch {
      // Caller cancellation must stop the request; any LLM failure (never surfaced, may echo credentials) falls back to local analysis.
      throwIfAborted(options.signal);
    }
  }

  const bullets: RadarAnalysisResult['bullets'] = [];
  if (scope === 'pool') {
    const rising = state.watchPool.filter(e => e.status === 'rising');
    const cooling = state.watchPool.filter(e => e.status === 'cooling');
    if (rising.length) {
      bullets.push({
        title: `优先行动（${rising.length} 个持续走强）`,
        detail: rising.slice(0, 3).map(e => `${e.name}（${e.baselineMetricLabel} → ${e.currentMetricLabel}）`).join('；'),
        action: '勾选这些词点击「同屏对比搜索量」确认真实日搜索量',
      });
    }
    const watching = state.watchPool.filter(e => e.status === 'watching');
    if (watching.length) {
      bullets.push({
        title: `继续观察（${watching.length} 个）`,
        detail: watching.slice(0, 4).map(e => e.name).join('、') + ' 尚在 48 小时验证窗口内，建议 2-3 天后复查是否继续爬坡。',
      });
    }
    if (cooling.length) {
      bullets.push({
        title: `建议淘汰（${cooling.length} 个已回落）`,
        detail: cooling.slice(0, 4).map(e => e.name).join('、') + ' 热度已退潮，可移出观察池释放注意力。',
      });
    }
  } else if (target) {
    bullets.push({
      title: `有效度评估：${target.verdict === 'high_value' ? '高有效新词' : '早期观察'}（爆发分 ${target.metrics.burstScore}）`,
      detail: `${target.metrics.ageLabel}，当前流速 ${target.metrics.velocityLabel}，${target.resonance} 端共振。`,
      action: '建议加入观察池持续盯 3 天，并查美国区真实日搜索量',
    });
    if (target.dotComDomain) {
      bullets.push({
        title: `域名窗口：${target.dotComDomain}`,
        detail: target.dotComAvailable === true
          ? `${target.dotComDomain} 当前可注册，说明搜索端与独立站尚未拥挤。`
          : `${target.dotComDomain} 已被注册，建议切长尾词（alternative / free / online）。`,
      });
    }
  } else {
    const high = state.items.filter(i => i.verdict === 'high_value');
    if (high.length) {
      bullets.push({
        title: `高有效新词（${high.length} 个：新冒头 + 高流量）`,
        detail: high.slice(0, 3).map(i => `${i.name}（${i.metrics.ageLabel} · ${i.metrics.velocityLabel}）`).join('；'),
        action: '建议将这 3 个词加入「观察池」持续追踪 3 天',
      });
    }
    const resonant = state.items.filter(i => i.resonance >= 2);
    if (resonant.length) {
      bullets.push({
        title: `多端共振（${resonant.length} 个）`,
        detail: resonant.slice(0, 3).map(i => `${i.name}（${i.resonance} 端）`).join('、') + ' 同时在多个平台起势，破圈概率最高。',
      });
    }
    const openDomains = state.items.filter(i => i.dotComAvailable === true).slice(0, 3);
    if (openDomains.length) {
      bullets.push({
        title: '.com 可注册早期窗口',
        detail: openDomains.map(i => `${i.name}（${i.dotComDomain}）`).join('、'),
      });
    }
  }

  const analysis: RadarAnalysisResult = {
    generatedAt: nowIso,
    mode: 'structured',
    scope,
    ...(target ? { targetName: target.name } : {}),
    headline: scope === 'pool'
      ? `观察池复盘（共 ${state.watchPool.length} 个候选词）`
      : target
        ? `「${target.name}」有效度速评`
        : `今日共筛出 ${state.highValueCount} 个高有效新词（共扫描 ${state.items.length} 条）`,
    bullets,
    promptForChat,
  };
  const next = await options.store.update(live => ({ ...live, lastAnalysis: analysis }));
  return { state: next, analysis };
}
