import {
  abortError,
  createDefaultTransport,
  errorLabel,
  isAbortError,
  isChallengeResponse,
  isRateLimitResponse,
  type Transport,
  type TransportRequest,
} from './transport.js';

/** Default proxy configuration exposed by the Actor input schema. */
export const ACTOR_PROXY_DEFAULTS = {
  useApifyProxy: true,
  apifyProxyGroups: ['RESIDENTIAL'],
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
}

export interface ResolvedActorProxy {
  session: ApifyProxySession | null;
  mode: 'requested' | 'fallback-auto-proxy' | 'direct-fallback' | 'disabled' | 'local-direct';
  rotateOnBootstrap: boolean;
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
  };
}

function remainingCleanResidentialTiers(excludeCountry: string): ProxyTier[] {
  return CLEAN_RESIDENTIAL_FALLBACK_COUNTRIES
    .filter(c => c !== excludeCountry)
    .map(residentialCountryTier);
}

function buildApifyProxyTiers(proxyInput: ActorProxyInput, geo?: string): ProxyTier[] {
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
  };

  let raw: ProxyTier[];
  if (groups.includes('RESIDENTIAL')) {
    if (explicitCountry) {
      raw = [
        { label: `residential-${explicitCountry.toLowerCase()}`, config: proxyInput },
        ...remainingCleanResidentialTiers(explicitCountry),
        residentialGlobalTier,
        autoGlobalTier,
      ];
    } else {
      raw = [
        { label: `residential-${country.toLowerCase()}`, config: { ...proxyInput, apifyProxyCountry: country } },
        ...remainingCleanResidentialTiers(country),
        { label: 'residential-global', config: proxyInput },
        autoGlobalTier,
      ];
    }
  } else {
    const requestedLabel = !groups.length
      ? (explicitCountry ? `auto-${explicitCountry.toLowerCase()}` : 'auto-global')
      : 'requested';
    raw = [
      { label: requestedLabel, config: proxyInput, ...(!groups.length ? { isFallbackAuto: true } : {}) },
      residentialCountryTier(country),
      residentialCountryTier('CA'),
      residentialGlobalTier,
      autoGlobalTier,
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
  if (explicitlyDisabled) return { session: null, mode: 'disabled', rotateOnBootstrap: false };
  if (!deps.isAtHome && !hasCustomProxy) return { session: null, mode: 'local-direct', rotateOnBootstrap: false };

  if (hasCustomProxy) {
    let lastError: unknown;
    try {
      const provider = await deps.createProxyConfiguration(proxyInput);
      if (provider) {
        const session = new ApifyProxySession(provider);
        const url = await session.rotate();
        if (url) return { session, mode: 'requested', rotateOnBootstrap: false };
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
      const runtimeTiers = tier.isFallbackAuto
        ? startupTiers
        : startupTiers.filter(candidate => !candidate.isFallbackAuto);
      const runtimeInitialIndex = Math.max(0, runtimeTiers.indexOf(tier));
      const session = new ApifyProxySession(provider, undefined, {
        tiers: runtimeTiers,
        initialTierIndex: runtimeInitialIndex,
        createProvider: deps.createProxyConfiguration,
        failoverThreshold: 1,
      });
      const url = await session.rotate();
      if (!url) continue;
      if (index === 0) {
        return { session, mode: 'requested', rotateOnBootstrap: true };
      }
      const mode = tier.isFallbackAuto ? 'fallback-auto-proxy' : 'requested';
      deps.onFallback?.(
        mode === 'fallback-auto-proxy'
          ? `Requested Apify proxy failed (${firstFailureReason ?? 'unavailable'}); falling back to default Apify proxy (${tier.label}).`
          : `Primary Apify proxy tier failed (${firstFailureReason ?? 'unavailable'}); using ${tier.label}.`,
      );
      return { session, mode, rotateOnBootstrap: true, fallbackReason: firstFailureReason };
    } catch (error) {
      lastError = error;
      firstFailureReason ??= errorLabel(error);
    }
  }

  const reason = firstFailureReason ?? (lastError ? errorLabel(lastError) : 'empty-url');
  if (!deps.isAtHome) {
    deps.onFallback?.('Apify proxy is unavailable locally; continuing with direct egress.');
    return { session: null, mode: 'direct-fallback', rotateOnBootstrap: false, fallbackReason: reason };
  }

  deps.onFallback?.('Apify proxy unavailable for this account; falling back to direct egress.');
  return { session: null, mode: 'direct-fallback', rotateOnBootstrap: false, fallbackReason: reason };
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
    if (this.consecutiveFailures >= this.failoverThreshold) {
      const switchedUrl = await this.tryNextTier();
      if (switchedUrl) return switchedUrl;
    }
    this.counter += 1;
    const url = (await this.provider.newUrl(this.makeSessionId(this.counter)))?.trim() || null;
    this.url = url;
    return url;
  }
}

export type RotateReason = 'per_session' | 'per_request' | 'rate_limited' | 'challenge' | 'network';

export interface RotatingTransportOptions {
  /** Build one proxy-aware transport from an explicit proxy URL. Defaults to createDefaultTransport. */
  createTransport?: (proxyUrl: string) => Transport;
  /** Keep one consistent IP across HEAD + explore + widgets of a query, rotating before subsequent bootstraps. */
  rotateOnBootstrap?: boolean;
  /** Legacy option: rotate to a fresh proxy session before each subsequent request after the first. */
  rotatePerRequest?: boolean;
  /** Called after a successful proxy-session rotation (safe path + tier only; no credentials/queries). */
  onRotate?: (reason: RotateReason, info: { path: string; tier: string }) => void;
  /** Called when consecutive failures trigger a proxy tier failover. */
  onTierSwitch?: (info: { from: string; to: string; path: string; reason: 'rate_limited' | 'challenge' | 'network' }) => void;
  /** Called when rotation fails; the current transport stays in use. */
  onError?: (error: unknown) => void;
}

function safeEndpointPath(rawUrl: string): string {
  try { return new URL(rawUrl).pathname; } catch { return '<invalid-url>'; }
}

function isBootstrapRequest(req: TransportRequest, path: string): boolean {
  return (req.method ?? 'GET').toUpperCase() === 'HEAD' || path === '/trends/' || path === '/trending';
}

function isDataEndpointPath(path: string): boolean {
  return path.includes('/widgetdata/')
    || path.includes('/_/Trends')
    || path.includes('/batchexecute')
    || path.includes('/trendingsearches')
    || path === '/trending';
}

export interface GotScrapingResponseLike {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type GotScrapingPromiseLike = Promise<GotScrapingResponseLike> & {
  cancel?: (reason?: string) => void;
};

export type GotScrapingFn = (options: Record<string, unknown>) => GotScrapingPromiseLike;

export interface GotScrapingTransportFactoryResult {
  engine: 'http2-chrome' | 'undici';
  createTransport: (proxyUrl: string) => Transport;
}

const ALLOWED_GOT_HEADERS = new Set([
  'cookie',
  'referer',
  'accept',
  'accept-language',
  'content-type',
  'upgrade-insecure-requests',
]);

function filterGotScrapingHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('sec-fetch-') || ALLOWED_GOT_HEADERS.has(lower)) {
      filtered[lower] = value;
    }
  }
  return filtered;
}

function normalizeGotResponseHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (Array.isArray(value)) {
      if (!value.length) continue;
      normalized[lower] = lower === 'set-cookie' ? value.join('\n') : value.join(', ');
    } else {
      normalized[lower] = value;
    }
  }
  return normalized;
}

/**
 * Wrap `got-scraping` into a GTFA `Transport` using HTTP/2 + Chrome TLS fingerprinting
 * while forwarding session cookies, referer, accept, and sec-fetch-* headers cleanly.
 */
export function createGotScrapingTransport(gotScraping: GotScrapingFn, proxyUrl = ''): Transport {
  const cleanProxy = proxyUrl.trim();
  // One sessionToken object per transport keeps TLS/HTTP2/header profile consistent across HEAD -> explore -> widgets.
  const sessionToken = {};
  return async req => {
    if (req.signal?.aborted) throw abortError(req.signal);
    const promise = gotScraping({
      url: req.url,
      method: req.method ?? 'GET',
      ...(req.body !== undefined ? { body: req.body } : {}),
      ...(cleanProxy ? { proxyUrl: cleanProxy } : {}),
      sessionToken,
      http2: true,
      followRedirect: false,
      throwHttpErrors: false,
      retry: { limit: 0 },
      headerGeneratorOptions: {
        browsers: ['chrome'],
        operatingSystems: ['macos', 'windows'],
        devices: ['desktop'],
      },
      headers: filterGotScrapingHeaders(req.headers),
      timeout: { request: req.timeoutMs },
    });

    let onAbort: (() => void) | undefined;
    if (req.signal) {
      onAbort = () => { promise.cancel?.(); };
      req.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const res = await promise;
      if (req.signal?.aborted) throw abortError(req.signal);
      return {
        status: res.statusCode,
        headers: normalizeGotResponseHeaders(res.headers),
        body: typeof res.body === 'string' ? res.body : String(res.body ?? ''),
      };
    } catch (error) {
      if (req.signal?.aborted) throw abortError(req.signal);
      if (isAbortError(error)) throw error;
      const code = (error as { code?: unknown } | null)?.code;
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || code === 'ETIMEDOUT') {
        const timeoutErr = error instanceof Error ? error : new Error('Request timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw error;
    } finally {
      if (req.signal && onAbort) req.signal.removeEventListener('abort', onAbort);
    }
  };
}

/**
 * Dynamically load `got-scraping` for Actor runs (HTTP/2 + Chrome TLS) and fall back
 * cleanly to `createDefaultTransport` (undici) if unavailable.
 */
export async function createGotScrapingTransportFactory(
  loadGotScraping?: () => Promise<GotScrapingFn | undefined>,
): Promise<GotScrapingTransportFactoryResult> {
  try {
    const fn = loadGotScraping
      ? await loadGotScraping()
      : await (async () => {
          const moduleName = 'got-scraping';
          const mod = (await import(moduleName)) as { gotScraping?: GotScrapingFn };
          return typeof mod?.gotScraping === 'function' ? mod.gotScraping : undefined;
        })();
    if (fn) {
      return {
        engine: 'http2-chrome',
        createTransport: proxyUrl => createGotScrapingTransport(fn, proxyUrl),
      };
    }
  } catch {
    // Fall back to undici transport when got-scraping is unavailable.
  }
  return {
    engine: 'undici',
    createTransport: proxyUrl => createDefaultTransport(proxyUrl ? { HTTPS_PROXY: proxyUrl } : {}),
  };
}

/**
 * Wraps the existing fetch transport and rotates the Apify proxy session either
 * per session (on bootstrap), per request, or when Google returns 429, a CAPTCHA
 * challenge, or a network failure. Gracefully closes replaced dispatchers and
 * reports data-endpoint outcomes for automatic runtime tier failover.
 */
export function createRotatingTransport(
  session: Pick<ApifyProxySession, 'currentUrl' | 'rotate'> & Partial<Pick<ApifyProxySession, 'recordOutcome' | 'currentTierLabel'>>,
  options: RotatingTransportOptions = {},
): Transport {
  const makeTransport = options.createTransport ?? (url => createDefaultTransport({ HTTPS_PROXY: url }));
  let current = makeTransport(session.currentUrl ?? '');
  let rotating: Promise<boolean> | null = null;
  let rotateBeforeNext = false;
  let sessionHasServedRequests = false;

  const rotate = async (reason: RotateReason, path: string): Promise<boolean> => {
    rotating ??= (async () => {
      try {
        const previousTier = session.currentTierLabel ?? 'default';
        const url = await session.rotate();
        if (url) {
          const previous = current;
          current = makeTransport(url);
          sessionHasServedRequests = false;
          void Promise.resolve().then(() => previous.close?.()).catch(() => {});
          const nextTier = session.currentTierLabel ?? 'default';
          if (nextTier !== previousTier && reason !== 'per_request' && reason !== 'per_session') {
            options.onTierSwitch?.({ from: previousTier, to: nextTier, path, reason });
          }
          options.onRotate?.(reason, { path, tier: nextTier });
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
    if (rotateBeforeNext) {
      rotateBeforeNext = false;
      await rotate('per_request', path);
    } else if (options.rotateOnBootstrap && sessionHasServedRequests && isBootstrapRequest(request, path)) {
      await rotate('per_session', path);
    }
    sessionHasServedRequests = true;
    let response: Awaited<ReturnType<Transport>>;
    try {
      response = await current(request);
    } catch (error) {
      session.recordOutcome?.(false);
      // A failed proxy connection (for example a dead residential exit) gets a
      // fresh session before the caller retries.
      if (!request.signal?.aborted) {
        const rotated = await rotate('network', path);
        rotateBeforeNext = Boolean(!rotated && options.rotatePerRequest);
      }
      throw error;
    }
    const reason = isRateLimitResponse(response) ? 'rate_limited' : isChallengeResponse(response) ? 'challenge' : null;
    if (reason) {
      session.recordOutcome?.(false);
      const rotated = await rotate(reason, path);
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
