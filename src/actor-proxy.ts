import { TRENDS_ORIGINS } from './core.js';
import {
  createDefaultTransport,
  errorLabel,
  isChallengeResponse,
  isRateLimitResponse,
  type Transport,
  type TransportResponse,
} from './transport.js';

const ANGLOPHONE_REGIONAL_ORIGINS = new Set<string>([
  'https://trends.google.co.uk',
  'https://trends.google.ca',
  'https://trends.google.com.au',
]);

function shuffleOrigins(origins: readonly string[], random: () => number): string[] {
  const copy = [...origins];
  for (let i = copy.length - 1; i > 0; i--) {
    const raw = Math.floor(random() * (i + 1));
    const j = Number.isFinite(raw) ? ((raw % (i + 1)) + (i + 1)) % (i + 1) : 0;
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

/** Build an Actor origin rotation order: randomized non-Anglophone regional domains, then randomized Anglophone regional domains, then `trends.google.com` last. */
export function buildActorOrigins(random: () => number = Math.random): string[] {
  const regional = TRENDS_ORIGINS.slice(1);
  const nonAnglophone = regional.filter(origin => !ANGLOPHONE_REGIONAL_ORIGINS.has(origin));
  const anglophone = regional.filter(origin => ANGLOPHONE_REGIONAL_ORIGINS.has(origin));
  return [
    ...shuffleOrigins(nonAnglophone, random),
    ...shuffleOrigins(anglophone, random),
    TRENDS_ORIGINS[0],
  ];
}

/** Default proxy configuration exposed by the Actor input schema. */
export const ACTOR_PROXY_DEFAULTS = {
  useApifyProxy: true,
} as const;

export const STABLE_PROXY_COUNTRIES = ['US', 'GB', 'CA', 'DE', 'FR', 'AU', 'JP', 'IN'] as const;
const STABLE_PROXY_COUNTRY_SET = new Set<string>(STABLE_PROXY_COUNTRIES);
const CLEAN_RESIDENTIAL_FALLBACK_COUNTRIES = ['US', 'CA', 'GB', 'AU', 'JP', 'IN'] as const;

/** Pick a stable proxy country matching `geo` when supported, defaulting to `US`. */
export function preferredProxyCountry(geo?: string): string {
  const normalized = (geo ?? '').trim().toUpperCase();
  if (!normalized || normalized === 'WORLDWIDE') return 'US';
  const country = normalized.split('-')[0] ?? '';
  return STABLE_PROXY_COUNTRY_SET.has(country) ? country : 'US';
}

export type ActorProxyInput = Record<string, unknown>;

/** Use the user's proxy choice when present; otherwise default to Apify automatic proxy. */
export function actorProxyInput(value: unknown): ActorProxyInput {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as ActorProxyInput;
  return { ...ACTOR_PROXY_DEFAULTS };
}

export interface ProxyUrlProvider {
  newUrl(sessionId?: string | number): Promise<string | undefined>;
}

export interface ProxyTier {
  label: string;
  config: ActorProxyInput;
  isFallbackAuto?: boolean;
  failoverThreshold?: number;
}

export interface ResolvedActorProxy {
  session: ApifyProxySession | null;
  mode: 'requested' | 'fallback-auto-proxy' | 'direct-fallback' | 'disabled' | 'local-direct';
  rotatePerRequest: boolean;
  fallbackReason?: string;
}

export interface ResolveActorProxyDeps {
  isAtHome: boolean;
  createProxyConfiguration: (input: ActorProxyInput) => Promise<ProxyUrlProvider | undefined>;
  onFallback?: (message: string) => void;
  geo?: string;
}

function tierKey(cfg: ActorProxyInput): string {
  const groups = Array.isArray(cfg.apifyProxyGroups) ? [...cfg.apifyProxyGroups].map(String).sort() : [];
  const country = typeof cfg.apifyProxyCountry === 'string' ? cfg.apifyProxyCountry.trim().toUpperCase() : '';
  return JSON.stringify({ useApifyProxy: cfg.useApifyProxy !== false, groups, country });
}

function residentialCountryTier(countryCode: string): ProxyTier {
  return {
    label: `residential-${countryCode.toLowerCase()}`,
    config: { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: countryCode },
    failoverThreshold: 2,
  };
}

function remainingCleanResidentialTiers(excludeCountry: string): ProxyTier[] {
  return CLEAN_RESIDENTIAL_FALLBACK_COUNTRIES
    .filter(c => c !== excludeCountry)
    .map(residentialCountryTier);
}

export function buildApifyProxyTiers(proxyInput: ActorProxyInput, geo?: string): ProxyTier[] {
  const country = preferredProxyCountry(geo);
  const explicitCountry = typeof proxyInput.apifyProxyCountry === 'string' && proxyInput.apifyProxyCountry.trim()
    ? proxyInput.apifyProxyCountry.trim().toUpperCase()
    : undefined;
  const groups = Array.isArray(proxyInput.apifyProxyGroups)
    ? proxyInput.apifyProxyGroups.map(String).filter(Boolean)
    : [];

  const residentialGlobalTier: ProxyTier = {
    label: 'residential-global',
    config: { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
  };
  const autoGlobalTier: ProxyTier = {
    label: 'auto-global',
    config: { useApifyProxy: true },
    isFallbackAuto: true,
    failoverThreshold: 5,
  };

  let raw: ProxyTier[];
  if (!groups.length) {
    if (explicitCountry) {
      raw = [
        { label: `auto-${explicitCountry.toLowerCase()}`, config: proxyInput, isFallbackAuto: true, failoverThreshold: 3 },
        autoGlobalTier,
        residentialCountryTier(explicitCountry),
      ];
    } else {
      raw = [
        autoGlobalTier,
        { label: `auto-${country.toLowerCase()}`, config: { useApifyProxy: true, apifyProxyCountry: country }, isFallbackAuto: true, failoverThreshold: 3 },
        residentialCountryTier(country),
      ];
    }
  } else if (groups.includes('RESIDENTIAL')) {
    const primary = explicitCountry
      ? { label: `residential-${explicitCountry.toLowerCase()}`, config: proxyInput, failoverThreshold: 2 }
      : { label: `residential-${country.toLowerCase()}`, config: { ...proxyInput, apifyProxyCountry: country }, failoverThreshold: 2 };
    const rest = remainingCleanResidentialTiers(explicitCountry ?? country);
    raw = [
      primary,
      rest[0]!,
      autoGlobalTier,
      ...rest.slice(1),
      explicitCountry ? residentialGlobalTier : { label: 'residential-global', config: proxyInput },
    ];
  } else {
    raw = [
      { label: 'requested', config: proxyInput },
      autoGlobalTier,
      residentialCountryTier(country),
      residentialCountryTier('CA'),
      residentialGlobalTier,
    ];
  }

  const seen = new Set<string>();
  return raw.filter(tier => {
    const key = tierKey(tier.config);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Initialize an Apify proxy session with ordered multi-tier startup fallback and
 * runtime tier failover so callers lacking a proxy group or hitting repeated
 * upstream 429s fail over cleanly. Explicit custom `proxyUrls` still fail fast.
 */
export async function resolveActorProxySession(rawInput: unknown, deps: ResolveActorProxyDeps): Promise<ResolvedActorProxy> {
  const proxyInput = actorProxyInput(rawInput);
  const hasCustomProxy = Array.isArray(proxyInput.proxyUrls) && proxyInput.proxyUrls.length > 0;
  const explicitlyDisabled = Boolean(
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
    && (rawInput as Record<string, unknown>).useApifyProxy === false
    && !hasCustomProxy,
  );
  if (explicitlyDisabled) return { session: null, mode: 'disabled', rotatePerRequest: false };
  if (!deps.isAtHome && !hasCustomProxy) return { session: null, mode: 'local-direct', rotatePerRequest: false };

  if (hasCustomProxy) {
    let lastError: unknown;
    try {
      const provider = await deps.createProxyConfiguration(proxyInput);
      if (provider) {
        const session = new ApifyProxySession(provider);
        const url = await session.rotate();
        if (url) return { session, mode: 'requested', rotatePerRequest: false };
      }
    } catch (error) {
      lastError = error;
    }
    throw lastError instanceof Error ? lastError : new Error('Custom proxy returned no URL.');
  }

  const startupTiers = buildApifyProxyTiers(proxyInput, deps.geo);
  let lastError: unknown;
  let firstFailureReason: string | undefined;

  for (const [index, tier] of startupTiers.entries()) {
    try {
      const provider = await deps.createProxyConfiguration(tier.config);
      if (!provider) continue;
      const session = new ApifyProxySession(provider, undefined, {
        tiers: startupTiers,
        initialTierIndex: index,
        createProvider: deps.createProxyConfiguration,
        failoverThreshold: 1,
      });
      const url = await session.rotate();
      if (!url) continue;
      if (index === 0) {
        return { session, mode: 'requested', rotatePerRequest: false };
      }
      const mode = tier.isFallbackAuto ? 'fallback-auto-proxy' : 'requested';
      deps.onFallback?.(
        mode === 'fallback-auto-proxy'
          ? `Requested Apify proxy failed (${firstFailureReason ?? 'unavailable'}); falling back to default Apify proxy (${tier.label}).`
          : `Primary Apify proxy tier failed (${firstFailureReason ?? 'unavailable'}); using ${tier.label}.`,
      );
      return { session, mode, rotatePerRequest: false, fallbackReason: firstFailureReason };
    } catch (error) {
      lastError = error;
      firstFailureReason ??= errorLabel(error);
    }
  }

  const reason = firstFailureReason ?? (lastError ? errorLabel(lastError) : 'empty-url');
  if (!deps.isAtHome) {
    deps.onFallback?.('Apify proxy is unavailable locally; continuing with direct egress.');
    return { session: null, mode: 'direct-fallback', rotatePerRequest: false, fallbackReason: reason };
  }

  deps.onFallback?.('Apify proxy unavailable for this account; falling back to direct egress.');
  return { session: null, mode: 'direct-fallback', rotatePerRequest: false, fallbackReason: reason };
}

export interface ApifyProxySessionOptions {
  tiers?: ProxyTier[];
  initialTierIndex?: number;
  createProvider?: (input: ActorProxyInput) => Promise<ProxyUrlProvider | undefined>;
  failoverThreshold?: number;
}

/**
 * Holds the current Apify proxy URL and rotates its session id, with optional
 * multi-tier runtime failover after consecutive upstream failures. The URL is
 * handed to a transport explicitly (see createRotatingTransport); this class
 * never mutates process.env, because dsh shares its process with other tools.
 */
export class ApifyProxySession {
  private counter = 0;
  private url: string | null = null;
  private consecutiveFailures = 0;
  private tierIndex: number;
  private readonly tiers: ProxyTier[];
  private readonly providers = new Map<number, ProxyUrlProvider>();
  private readonly createProvider?: (input: ActorProxyInput) => Promise<ProxyUrlProvider | undefined>;
  private readonly failoverThreshold: number;

  constructor(
    private provider: ProxyUrlProvider,
    private readonly makeSessionId: (counter: number) => string = counter => `gtfa_${Date.now().toString(36)}_${counter.toString(36)}`,
    options: ApifyProxySessionOptions = {},
  ) {
    this.tiers = options.tiers?.length ? options.tiers : [{ label: 'default', config: {} }];
    this.tierIndex = Math.min(Math.max(0, options.initialTierIndex ?? 0), this.tiers.length - 1);
    this.providers.set(this.tierIndex, provider);
    this.createProvider = options.createProvider;
    this.failoverThreshold = options.failoverThreshold ?? 2;
  }

  /** The URL produced by the last successful rotation (null before the first or when unavailable). */
  get currentUrl(): string | null { return this.url; }

  /** Label of the active proxy tier (never contains credentials or URLs). */
  get currentTierLabel(): string { return this.tiers[this.tierIndex]?.label ?? 'default'; }

  /** Track consecutive failures to trigger lazy multi-tier failover during rotation. */
  recordOutcome(ok: boolean): void {
    if (ok) this.consecutiveFailures = 0;
    else this.consecutiveFailures += 1;
  }

  private async tryNextTier(): Promise<string | null> {
    if (!this.createProvider || this.tiers.length <= 1) return null;
    for (let offset = 1; offset < this.tiers.length; offset++) {
      const nextIndex = (this.tierIndex + offset) % this.tiers.length;
      const tier = this.tiers[nextIndex]!;
      try {
        let nextProvider = this.providers.get(nextIndex);
        if (!nextProvider) {
          nextProvider = await this.createProvider(tier.config);
          if (!nextProvider) continue;
          this.providers.set(nextIndex, nextProvider);
        }
        this.counter += 1;
        const url = (await nextProvider.newUrl(this.makeSessionId(this.counter)))?.trim() || null;
        if (!url) continue;
        this.tierIndex = nextIndex;
        this.provider = nextProvider;
        this.consecutiveFailures = 0;
        this.url = url;
        return url;
      } catch {
        // Skip tiers unavailable for this account and try the next candidate.
      }
    }
    return null;
  }

  /** Rotate to a fresh proxy session (advancing proxy tier after threshold failures) and return the new URL. */
  async rotate(): Promise<string | null> {
    const threshold = this.tiers[this.tierIndex]?.failoverThreshold ?? this.failoverThreshold;
    if (this.consecutiveFailures >= threshold) {
      const switchedUrl = await this.tryNextTier();
      if (switchedUrl) return switchedUrl;
    }
    this.counter += 1;
    const url = (await this.provider.newUrl(this.makeSessionId(this.counter)))?.trim() || null;
    this.url = url;
    return url;
  }
}

const MAX_PROXY_REQUEST_TIMEOUT_MS = 10_000;

export type RotateReason = 'per_request' | 'rate_limited' | 'challenge' | 'network';

export interface RotatingTransportOptions {
  /** Build one proxy-aware transport from an explicit proxy URL. Defaults to createDefaultTransport. */
  createTransport?: (proxyUrl: string) => Transport;
  /** Rotate to a fresh proxy session before each subsequent request after the first. */
  rotatePerRequest?: boolean;
  /** Called after a successful proxy-session rotation (safe host/path + tier only; no credentials/queries). */
  onRotate?: (reason: RotateReason, info: { host?: string; path: string; tier: string }) => void;
  /** Called when consecutive failures trigger a proxy tier failover. */
  onTierSwitch?: (info: { from: string; to: string; host?: string; path: string; reason: 'rate_limited' | 'challenge' | 'network' }) => void;
  /** Called when rotation fails; the current transport stays in use. */
  onError?: (error: unknown) => void;
}

function safeEndpointPath(rawUrl: string): string {
  try { return new URL(rawUrl).pathname; } catch { return '<invalid-url>'; }
}

function safeEndpointHost(rawUrl: string): string | undefined {
  try { return new URL(rawUrl).hostname || undefined; } catch { return undefined; }
}

function isDataEndpointPath(path: string): boolean {
  return path.includes('/widgetdata/')
    || path.includes('/_/Trends')
    || path.includes('/batchexecute')
    || path.includes('/trendingsearches')
    || path === '/trending';
}

function hasNonEmptySetCookie(headers: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'set-cookie' && value.trim().length > 0) return true;
  }
  return false;
}

function isBootstrapCookieRateLimit(path: string, response: Pick<TransportResponse, 'status' | 'headers'>): boolean {
  return response.status === 429
    && (path === '/trends/' || path === '/trends/explore')
    && hasNonEmptySetCookie(response.headers);
}

function isOptionalWidgetPath(path: string): boolean {
  return path.includes('/widgetdata/relatedsearches');
}

/**
 * Wraps the existing fetch transport and rotates the Apify proxy session either
 * per request or when Google returns 429, a CAPTCHA challenge, or a network failure.
 * Gracefully closes replaced dispatchers and reports data-endpoint outcomes for
 * automatic runtime tier failover.
 */
export function createRotatingTransport(
  session: Pick<ApifyProxySession, 'currentUrl' | 'rotate'> & Partial<Pick<ApifyProxySession, 'recordOutcome' | 'currentTierLabel'>>,
  options: RotatingTransportOptions = {},
): Transport {
  const makeTransport = options.createTransport ?? (url => createDefaultTransport({ HTTPS_PROXY: url }));
  let current = makeTransport(session.currentUrl ?? '');
  let rotating: Promise<boolean> | null = null;
  let rotateBeforeNext = false;

  const rotate = async (reason: RotateReason, path: string, host?: string): Promise<boolean> => {
    rotating ??= (async () => {
      try {
        const previousTier = session.currentTierLabel ?? 'default';
        const url = await session.rotate();
        if (url) {
          const previous = current;
          current = makeTransport(url);
          void Promise.resolve().then(() => previous.close?.()).catch(() => {});
          const nextTier = session.currentTierLabel ?? 'default';
          if (nextTier !== previousTier && reason !== 'per_request') {
            options.onTierSwitch?.({ from: previousTier, to: nextTier, ...(host !== undefined ? { host } : {}), path, reason });
          }
          options.onRotate?.(reason, { ...(host !== undefined ? { host } : {}), path, tier: nextTier });
          return true;
        }
      } catch (error) {
        options.onError?.(error);
      }
      return false;
    })().finally(() => { rotating = null; });
    return rotating;
  };

  return async request => {
    const path = safeEndpointPath(request.url);
    const host = safeEndpointHost(request.url);
    const timeoutMs = Math.min(request.timeoutMs ?? MAX_PROXY_REQUEST_TIMEOUT_MS, MAX_PROXY_REQUEST_TIMEOUT_MS);
    const cappedRequest = timeoutMs === request.timeoutMs ? request : { ...request, timeoutMs };
    if (rotateBeforeNext) {
      rotateBeforeNext = false;
      await rotate('per_request', path, host);
    }
    let response: Awaited<ReturnType<Transport>>;
    try {
      response = await current(cappedRequest);
    } catch (error) {
      session.recordOutcome?.(false);
      // A failed proxy connection (for example a dead residential exit) gets a
      // fresh session before the caller retries.
      if (!request.signal?.aborted) {
        const rotated = await rotate('network', path, host);
        rotateBeforeNext = Boolean(!rotated && options.rotatePerRequest);
      }
      throw error;
    }
    if (isBootstrapCookieRateLimit(path, response)) {
      return response;
    }
    const reason = isRateLimitResponse(response) ? 'rate_limited' : isChallengeResponse(response) ? 'challenge' : null;
    if (reason) {
      if (!(reason === 'rate_limited' && isOptionalWidgetPath(path))) {
        session.recordOutcome?.(false);
      }
      const rotated = await rotate(reason, path, host);
      rotateBeforeNext = Boolean(!rotated && options.rotatePerRequest);
      if (reason === 'rate_limited' && (rotated || options.rotatePerRequest)) {
        return { ...response, rotated: true };
      }
      if (rotated) return { ...response, rotated: true };
      return response;
    }
    if (isDataEndpointPath(path)) {
      session.recordOutcome?.(true);
    }
    if (options.rotatePerRequest) rotateBeforeNext = true;
    return response;
  };
}
