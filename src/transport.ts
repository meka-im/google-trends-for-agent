import { ProxyAgent, fetch as proxyFetch } from 'undici';
import { CookieJar } from 'tough-cookie';
import { GTrendsError } from './core.js';
import { anyAbortSignal } from './abort-signal.js';

export type TimeoutSurface = 'cli' | 'tool';

/** Actionable timeout copy: CLI exposes --timeout, tools expose timeoutMs. */
export function trendsTimeoutMessage(timeoutMs: number, surface: TimeoutSurface = 'cli'): string {
  const raise = surface === 'tool' ? 'raise timeoutMs (max 60000)' : 'raise --timeout (max 60000)';
  return `Google Trends request timed out after ${timeoutMs} ms. Retry, ${raise}, or set HTTPS_PROXY/HTTP_PROXY if this network blocks Google.`;
}

export interface TransportRequest { url: string; method?: string; body?: string; headers: Record<string, string>; timeoutMs: number; signal?: AbortSignal; timeoutSurface?: TimeoutSurface }
export interface TransportResponse { status: number; headers: Record<string, string>; body: string; rotated?: boolean }
export type Transport = ((req: TransportRequest) => Promise<TransportResponse>) & { close?: () => Promise<void> };

/** Safe error label for logs: a stable code or class name, never the raw message. */
export function errorLabel(error: unknown): string {
  if (error instanceof GTrendsError) return error.code;
  if (error instanceof Error) return error.name || 'Error';
  return 'Error';
}

/** Normalize any caller abort reason to an `AbortError` while preserving its message. */
export function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const error = new Error(reason instanceof Error && reason.message ? reason.message : 'The operation was aborted');
  error.name = 'AbortError';
  if (reason !== undefined) (error as Error & { cause?: unknown }).cause = reason;
  return error;
}

/** Throw the caller's abort reason instead of retrying an upstream error. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Race a promise against a caller abort signal so waits and sleeps stop promptly. */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Attach a rejection handler so callers that started `promise` before calling raceAbort never trigger unhandledRejection.
    void promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(abortError(signal)); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
export type ProxySource = (typeof PROXY_ENV)[number] | 'none';
export interface ProxyConfig { source: ProxySource; url: string | null }

/** HTTPS_PROXY wins over HTTP_PROXY; an empty variable is treated as unset. */
export function getProxyConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  for (const source of PROXY_ENV) {
    const url = env[source]?.trim();
    if (url) return { source, url };
  }
  return { source: 'none', url: null };
}

/** Never print proxy credentials, query tokens, or URL fragments in diagnostics. */
export function redactProxyUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (!url.host) return '<invalid URL>';
    return `${url.protocol}//${url.host}`;
  } catch { return '<invalid URL>'; }
}

export function describeProxy(env: NodeJS.ProcessEnv = process.env): string {
  const proxy = getProxyConfig(env);
  return proxy.url ? `${proxy.source}=${redactProxyUrl(proxy.url)}` : 'direct (no HTTPS_PROXY/HTTP_PROXY)';
}

/** True when Google Trends returned its CAPTCHA / unusual-traffic challenge. */
export function isChallengeResponse(res: Pick<TransportResponse, 'status' | 'headers' | 'body'>): boolean {
  const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const looksJson = /^\s*(?:\)\]\}'[,]?\s*)?[{[]/.test(res.body);
  return /\/sorry(?:\/|\b)/i.test(headers.location ?? '') ||
    // `\bcaptcha` skips asset names such as the trending page's `.grecaptcha-badge` CSS.
    !looksJson && /\bcaptcha\b|unusual traffic|\/sorry(?:\/|\b)/i.test(res.body);
}

/** HTTP 429 from Google Trends. */
export function isRateLimitResponse(res: Pick<TransportResponse, 'status'>): boolean {
  return res.status === 429;
}

const HTTP_DATE_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4})$/;
const MAX_RETRY_AFTER_SEC = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

/** Parse HTTP Retry-After (delta-seconds or RFC 9110 HTTP-date). Clamps valid elapsed dates to 0; omits retryAfterSec when missing or unparseable. */
export function parseRetryAfter(
  headers: Record<string, string>,
  now: () => number = Date.now,
): { delayMs: number; retryAfterSec?: number } {
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1]?.trim();
  if (!raw) return { delayMs: 0, retryAfterSec: undefined };
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isSafeInteger(seconds) || seconds > MAX_RETRY_AFTER_SEC) return { delayMs: 0, retryAfterSec: undefined };
    return { delayMs: seconds * 1000, retryAfterSec: seconds };
  }
  if (!HTTP_DATE_RE.test(raw)) return { delayMs: 0, retryAfterSec: undefined };
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return { delayMs: 0, retryAfterSec: undefined };
  const delayMs = Math.max(0, parsed - now());
  return { delayMs, retryAfterSec: Math.ceil(delayMs / 1000) };
}

/** Uses global fetch directly, or HTTPS_PROXY/HTTP_PROXY when configured. Redirects are never followed. */
export function createDefaultTransport(env: NodeJS.ProcessEnv = process.env): Transport {
  const proxy = getProxyConfig(env);
  let dispatcher: ProxyAgent | undefined;
  if (proxy.url) {
    try {
      const parsed = new URL(proxy.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('proxy URL must start with http:// or https://');
      dispatcher = new ProxyAgent({ uri: proxy.url, connect: { timeout: 6_000 } });
    } catch (error) {
      throw new GTrendsError('NETWORK_ERROR', `Invalid ${proxy.source} "${redactProxyUrl(proxy.url)}": ${error instanceof Error ? error.message : 'invalid URL'}. Set it to http://host:port, or unset it for a direct connection.`);
    }
  }
  const transport: Transport = async req => {
    const timeout = AbortSignal.timeout(req.timeoutMs);
    const signal = req.signal ? anyAbortSignal([timeout, req.signal]) : timeout;
    const init = { method: req.method ?? 'GET', body: req.body, headers: req.headers, redirect: 'manual' as const, signal };
    const res = dispatcher ? await proxyFetch(req.url, { ...init, dispatcher }) : await globalThis.fetch(req.url, init);
    const headers = Object.fromEntries(res.headers.entries());
    const cookies = res.headers.getSetCookie();
    if (cookies.length) headers['set-cookie'] = cookies.join('\n');
    return { status: res.status, headers, body: await res.text() };
  };
  if (dispatcher) {
    const agent = dispatcher;
    transport.close = async () => {
      await (agent as { close?: () => Promise<void> }).close?.();
    };
  }
  return transport;
}

export const RETRYABLE_ERROR_CODES = ['RATE_LIMITED', 'TRENDS_TIMEOUT', 'TRENDS_TEMPORARILY_UNAVAILABLE', 'NETWORK_ERROR'] as const;
export interface RetryOptions { maxRetries: number; sleep: (ms: number) => Promise<void>; maxRateLimitWaitMs?: number; signal?: AbortSignal }
const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 10_000;
const DEFAULT_ROTATED_RETRY_MAX_WAIT_MS = 1_500;
const rotatedErrors = new WeakSet<GTrendsError>();

function markRotatedError(error: GTrendsError): GTrendsError {
  rotatedErrors.add(error);
  return error;
}

export function isRotatedError(error: unknown): boolean {
  return error instanceof GTrendsError && rotatedErrors.has(error);
}

/** RATE_LIMITED honors Retry-After when it fits the bounded wait; rotated proxy IPs use a short bounded wait. */
export function retryDelayMs(error: GTrendsError, attempt: number, maxWaitMs = DEFAULT_MAX_RATE_LIMIT_WAIT_MS): number | null {
  if (!(RETRYABLE_ERROR_CODES as readonly string[]).includes(error.code)) return null;
  if (error.code !== 'RATE_LIMITED') return 0;
  if (rotatedErrors.has(error)) {
    return Math.min(maxWaitMs, DEFAULT_ROTATED_RETRY_MAX_WAIT_MS, 300 * (attempt + 1));
  }
  const retryAfterMs = error.retryAfterSec !== undefined ? error.retryAfterSec * 1000 : 0;
  if (retryAfterMs > maxWaitMs) return null;
  return Math.min(maxWaitMs, Math.max(1000, retryAfterMs, 1000 * 2 ** attempt));
}

/** Bounded retry wrapper shared by Explore and Trending Now requests. */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(options.signal);
    try {
      const value = await fn();
      throwIfAborted(options.signal);
      return value;
    } catch (error) {
      if (options.signal?.aborted) throw abortError(options.signal);
      if (!(error instanceof GTrendsError) || attempt >= options.maxRetries) throw error;
      const delay = retryDelayMs(error, attempt, options.maxRateLimitWaitMs);
      if (delay === null) throw error;
      if (delay > 0) await raceAbort(options.sleep(delay), options.signal);
      throwIfAborted(options.signal);
    }
  }
}

export interface RateLimitOptions {
  minIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
/** Share one limiter across sessions to apply spacing to all requests from a client. */
export class RateLimiter {
  private tail: Promise<void> = Promise.resolve();
  private nextAt = 0;
  private backoffMs = 0;
  readonly interval: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  constructor(options: RateLimitOptions = {}) {
    this.interval = options.minIntervalMs ?? 1000;
    if (!Number.isFinite(this.interval) || this.interval < 0) throw new RangeError('minIntervalMs must be non-negative');
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal);
    const previous = this.tail;
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    // A cancelled waiter must not release later callers past an active predecessor.
    this.tail = previous.then(() => turn);
    try {
      await raceAbort(previous, signal);
      throwIfAborted(signal);
      const wait = this.nextAt - this.now();
      if (wait > 0) await raceAbort(this.sleep(wait), signal);
      throwIfAborted(signal);
      this.nextAt = this.now() + this.interval;
      return await fn();
    } finally { release(); }
  }
  penalize(retryAfterMs = 0): void {
    this.backoffMs = Math.min(60_000, Math.max(1000, this.interval * 2, this.backoffMs * 2, retryAfterMs));
    this.nextAt = Math.max(this.nextAt, this.now() + this.backoffMs);
  }
  resetBackoff(): void {
    this.backoffMs = 0;
    this.nextAt = Math.min(this.nextAt, this.now() + this.interval);
  }
  recover(): void { this.backoffMs = Math.floor(this.backoffMs / 2); }
}

export interface SessionRequestOptions {
  preserveSessionOnRotatedRateLimit?: boolean;
  retryableStatusCodes?: readonly number[];
}

export class Session {
  private jar = new CookieJar();
  private bootstrapped = false;
  upstreamRequests = 0;
  constructor(private transport: Transport, private limiter: RateLimiter) {}

  async hasCookies(url: string): Promise<boolean> {
    return (await this.jar.getCookies(url)).length > 0;
  }

  async needsBootstrap(url: string): Promise<boolean> {
    if (await this.hasCookies(url)) return false;
    return !this.bootstrapped;
  }

  reset(): void {
    this.clearSession();
  }

  private clearSession(): void {
    this.jar = new CookieJar();
    this.bootstrapped = false;
  }

  private rateLimitDetails(headers: Record<string, string>) {
    const { delayMs, retryAfterSec } = parseRetryAfter(headers, this.limiter.now);
    return { delay: delayMs, retryAfterSec };
  }

  private throwRateOrBlock(
    blocked: boolean,
    res: TransportResponse,
    headers: Record<string, string>,
    preserveSession = false,
  ): never {
    // Clear tainted cookies unless the caller explicitly preserves the current session
    // across a rotated IP retry (e.g. reusing existing NID + token on the first retry).
    if (!preserveSession) this.clearSession();
    const { delay, retryAfterSec } = this.rateLimitDetails(headers);
    if (!blocked && res.rotated) this.limiter.resetBackoff();
    else this.limiter.penalize(delay);
    const message = blocked
      ? 'Google Trends returned a challenge (CAPTCHA/unusual traffic) for this IP. Stop and report; retry later, reduce request rate, or set HTTPS_PROXY/HTTP_PROXY to use a different egress.'
      : `Google Trends rate limit (HTTP 429). ${retryAfterSec !== undefined ? `Wait ${retryAfterSec}s` : 'Wait a few seconds'} before retrying; lower request rate or set HTTPS_PROXY/HTTP_PROXY.`;
    const error = new GTrendsError(blocked ? 'BLOCKED' : 'RATE_LIMITED', message, retryAfterSec);
    if (!blocked && res.rotated) markRotatedError(error);
    throw error;
  }

  private send(req: TransportRequest): Promise<{ res: TransportResponse; headers: Record<string, string> }> {
    throwIfAborted(req.signal);
    return this.limiter.run(async () => {
      throwIfAborted(req.signal);
      const cookie = await this.jar.getCookieString(req.url);
      throwIfAborted(req.signal);
      let res: TransportResponse;
      this.upstreamRequests++;
      try { res = await raceAbort(this.transport({ ...req, headers: { ...req.headers, ...(cookie ? { cookie } : {}) } }), req.signal); }
      catch (error) {
        if (req.signal?.aborted) throw abortError(req.signal);
        if (error instanceof GTrendsError) throw error;
        this.clearSession();
        const timeout = error instanceof Error && /timeout|abort/i.test(error.name);
        const message = timeout
          ? trendsTimeoutMessage(req.timeoutMs, req.timeoutSurface ?? 'cli')
          : 'Could not reach Google Trends (network, DNS, TLS, or proxy failure). Check connectivity/firewall; if a proxy is required, set HTTPS_PROXY or HTTP_PROXY.';
        throw new GTrendsError(timeout ? 'TRENDS_TIMEOUT' : 'NETWORK_ERROR', message);
      }
      throwIfAborted(req.signal);
      const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v]));
      // Split combined headers without splitting an Expires date's comma.
      for (const setCookie of (headers['set-cookie'] ?? '').split(/\n|,(?=\s*[^;,=\s]+\s*=)/)) {
        if (setCookie.trim()) await this.jar.setCookie(setCookie.trim(), req.url, { ignoreError: true });
      }
      return { res, headers };
    }, req.signal);
  }

  /**
   * Warm session cookies (e.g. NID) from a Google Trends entry page. Retains any
   * Set-Cookie minted alongside HTTP 429 so subsequent API calls can proceed, while
   * still stopping immediately on CAPTCHA challenges or rate limits with no cookies.
   */
  async bootstrap(req: TransportRequest, options?: { strictRateLimit?: boolean }): Promise<{ status: number; hasCookies: boolean }> {
    const { res, headers } = await this.send(req);
    const blocked = isChallengeResponse(res);
    if (blocked) this.throwRateOrBlock(true, res, headers);
    const hasCookies = await this.hasCookies(req.url);
    if (isRateLimitResponse(res)) {
      if (hasCookies && !options?.strictRateLimit) {
        this.bootstrapped = true;
        return { status: res.status, hasCookies: true };
      }
      this.throwRateOrBlock(false, res, headers);
    }
    if (res.status < 200 || res.status >= 300) {
      if (hasCookies) {
        this.bootstrapped = true;
        return { status: res.status, hasCookies: true };
      }
      if (res.status >= 500) {
        throw new GTrendsError('TRENDS_TEMPORARILY_UNAVAILABLE',
          `Google Trends is temporarily unavailable (HTTP ${res.status}). Retry in a moment; if it persists, check connectivity or set HTTPS_PROXY/HTTP_PROXY.`);
      }
      return { status: res.status, hasCookies: false };
    }
    this.bootstrapped = true;
    this.limiter.recover();
    return { status: res.status, hasCookies };
  }

  async request(req: TransportRequest, options?: SessionRequestOptions): Promise<string> {
    const { res, headers } = await this.send(req);
    const blocked = isChallengeResponse(res);
    if (blocked) this.throwRateOrBlock(true, res, headers);
    if (isRateLimitResponse(res)) {
      const preserveSession = Boolean(res.rotated && options?.preserveSessionOnRotatedRateLimit);
      this.throwRateOrBlock(false, res, headers, preserveSession);
    }
    if (res.status === 401 && options?.retryableStatusCodes?.includes(401)) {
      this.clearSession();
      throw new GTrendsError(
        'TRENDS_TEMPORARILY_UNAVAILABLE',
        'Google Trends rejected the widget token (HTTP 401); retrying with a fresh session.',
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new GTrendsError(res.status >= 500 ? 'TRENDS_TEMPORARILY_UNAVAILABLE' : 'TRENDS_PROTOCOL_CHANGED',
        res.status >= 500
          ? `Google Trends is temporarily unavailable (HTTP ${res.status}). Retry in a moment; if it persists, check connectivity or set HTTPS_PROXY/HTTP_PROXY.`
          : `Google Trends returned unexpected HTTP ${res.status}; the public endpoint may have changed. Retry later and update gtfa if it persists.`);
    }
    this.limiter.recover();
    return res.body;
  }
}
