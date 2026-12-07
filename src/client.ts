import * as core from './core.js';
import { abortError, createDefaultTransport, isAbortError, RateLimiter, Session, throwIfAborted, withRetry, type RateLimitOptions, type SessionRequestOptions, type TimeoutSurface, type Transport } from './transport.js';
/** Default timeout for each Explore request made by a TrendsClient. */
export const DEFAULT_EXPLORE_TIMEOUT_MS = 30_000;
export const CHROME_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export interface TrendsResult {
  status: 'ok' | 'partial' | 'error';
  input?: Record<string, unknown>;
  data: Record<string, unknown>;
  error?: { code: string; message: string; retryAfterSec?: number };
  meta: {
    upstreamRequests: number;
    durationMs: number;
    warnings: string[];
    stopError?: { code: 'BLOCKED' | 'RATE_LIMITED'; message: string; retryAfterSec?: number };
  };
}
export interface ClientOptions extends RateLimitOptions {
  transport?: Transport;
  limiter?: RateLimiter;
  signal?: AbortSignal;
  timeoutSurface?: TimeoutSurface;
  defaultMaxRetries?: 0 | 1 | 2 | 3 | 4;
  rotatedMaxRetries?: number;
  origins?: readonly string[];
  strictBootstrapRateLimit?: boolean;
}
export class TrendsClient {
  private readonly transport: Transport;
  private readonly limiter: RateLimiter;
  private readonly signal: AbortSignal | undefined;
  private readonly timeoutSurface: TimeoutSurface | undefined;
  private readonly defaultMaxRetries: 0 | 1 | 2 | 3 | 4 | undefined;
  private readonly rotatedMaxRetries: number | undefined;
  private readonly origins: readonly string[];
  private readonly strictBootstrapRateLimit: boolean;
  private originCursor = 0;
  constructor(options: ClientOptions = {}) {
    if (options.rotatedMaxRetries !== undefined && (!Number.isSafeInteger(options.rotatedMaxRetries) || options.rotatedMaxRetries < 0 || options.rotatedMaxRetries > 15)) {
      throw new RangeError('rotatedMaxRetries must be an integer between 0 and 15');
    }
    if (options.origins !== undefined) {
      if (!Array.isArray(options.origins) || options.origins.length === 0) {
        throw new RangeError('origins must be a non-empty array of supported Google Trends origins');
      }
      this.origins = options.origins.map(origin => core.resolveTrendsOrigin(origin));
    } else {
      this.origins = core.TRENDS_ORIGINS;
    }
    this.transport = options.transport ?? createDefaultTransport();
    this.limiter = options.limiter ?? new RateLimiter(options);
    this.signal = options.signal;
    this.timeoutSurface = options.timeoutSurface;
    this.defaultMaxRetries = options.defaultMaxRetries;
    this.rotatedMaxRetries = options.rotatedMaxRetries;
    this.strictBootstrapRateLimit = options.strictBootstrapRateLimit ?? false;
  }
  async query(raw: unknown): Promise<TrendsResult> {
    throwIfAborted(this.signal);
    const started = this.limiter.now();
    const session = new Session(this.transport, this.limiter);
    const data: Record<string, unknown> = {};
    const warnings: string[] = [];
    let input: core.GTrendsInput | undefined;
    let optionalRateLimitError: core.GTrendsError | undefined;
    const meta = () => ({
      upstreamRequests: session.upstreamRequests,
      durationMs: this.limiter.now() - started,
      warnings,
      ...(optionalRateLimitError ? {
        stopError: {
          code: 'RATE_LIMITED' as const,
          message: optionalRateLimitError.message,
          ...(optionalRateLimitError.retryAfterSec != null ? { retryAfterSec: optionalRateLimitError.retryAfterSec } : {}),
        },
      } : {}),
    });
    try {
      const explicitRawMaxRetries = raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as Record<string, unknown>).maxRetries !== undefined;
      const effectiveRaw = this.defaultMaxRetries !== undefined && raw && typeof raw === 'object' && !Array.isArray(raw) && !explicitRawMaxRetries
        ? { ...(raw as Record<string, unknown>), maxRetries: this.defaultMaxRetries }
        : raw;
      input = core.parseGTrendsInput(effectiveRaw);
      const i = input;
      const coreMaxRetries = explicitRawMaxRetries
        ? i.maxRetries
        : this.defaultMaxRetries === 0
          ? 0
          : (this.rotatedMaxRetries ?? i.maxRetries);
      const optionalMaxRetries = Math.min(coreMaxRetries, 2);
      let originIndex = this.originCursor % this.origins.length;
      const currentOrigin = () => this.origins[originIndex]!;
      const rotateOrigin = () => {
        originIndex = (originIndex + 1) % this.origins.length;
        this.originCursor = originIndex;
      };
      const bootstrapHeaders = (v: core.GTrendsInput): Record<string, string> => ({
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': core.acceptLanguage(v.locale),
        'user-agent': CHROME_USER_AGENT,
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'none',
        'sec-fetch-user': '?1',
        'upgrade-insecure-requests': '1',
      });
      const apiHeaders = (v: core.GTrendsInput): Record<string, string> => ({
        accept: 'application/json, text/plain, */*',
        'accept-language': core.acceptLanguage(v.locale),
        'user-agent': CHROME_USER_AGENT,
        referer: core.refererUrl(v, currentOrigin()),
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
      });
      let sawRateLimit = false;
      const ensureBootstrapped = async (v: core.GTrendsInput): Promise<void> => {
        const origin = currentOrigin();
        if (!(await session.needsBootstrap(origin))) return;
        const timeoutMs = v.timeoutMs ?? DEFAULT_EXPLORE_TIMEOUT_MS;
        const headers = bootstrapHeaders(v);
        const head = await session.bootstrap({
          url: core.bootstrapUrl(v.geo, origin),
          method: 'HEAD',
          timeoutMs,
          signal: this.signal,
          timeoutSurface: this.timeoutSurface,
          headers,
        }, { strictRateLimit: this.strictBootstrapRateLimit });
        const headOk = head.status >= 200 && head.status < 300;
        if (head.hasCookies || (headOk && !sawRateLimit)) return;
        const explorePage = await session.bootstrap({
          url: core.bootstrapExploreUrl(v, origin),
          method: 'GET',
          timeoutMs,
          signal: this.signal,
          timeoutSurface: this.timeoutSurface,
          headers,
        }, { strictRateLimit: this.strictBootstrapRateLimit });
        const exploreOk = explorePage.status >= 200 && explorePage.status < 300;
        if (!explorePage.hasCookies && !exploreOk) {
          throw new core.GTrendsError(
            'TRENDS_PROTOCOL_CHANGED',
            `Google Trends returned unexpected HTTP ${explorePage.status}; the public endpoint may have changed. Retry later and update gtfa if it persists.`,
          );
        }
      };
      const rawApiRequest = (url: string, v: core.GTrendsInput, options?: SessionRequestOptions): Promise<string> => session.request({
        url,
        method: 'GET',
        timeoutMs: v.timeoutMs ?? DEFAULT_EXPLORE_TIMEOUT_MS,
        signal: this.signal,
        timeoutSurface: this.timeoutSurface,
        headers: apiHeaders(v),
      }, options);
      const exploreOnce = async (v: core.GTrendsInput): Promise<core.SelectedWidgets> => {
        await ensureBootstrapped(v);
        return core.selectWidgets(core.stripXssi(await rawApiRequest(core.exploreUrl(v, currentOrigin()), v)), v);
      };
      const explore = (v: core.GTrendsInput, maxRetries = coreMaxRetries): Promise<core.SelectedWidgets> => {
        let exploreAttempt = 0;
        let lastExploreError: unknown;
        return withRetry(
          async () => {
            try {
              if (exploreAttempt > 0 && lastExploreError instanceof core.GTrendsError && lastExploreError.code === 'RATE_LIMITED') {
                rotateOrigin();
                session.reset();
              }
              exploreAttempt++;
              return await exploreOnce(v);
            } catch (error) {
              lastExploreError = error;
              if (error instanceof core.GTrendsError && error.code === 'RATE_LIMITED') sawRateLimit = true;
              throw error;
            }
          },
          { maxRetries, sleep: this.limiter.sleep, signal: this.signal },
        );
      };
      let widgets = await explore(i, coreMaxRetries);
      const widget = async <T>(
        resolveWidget: (current: core.SelectedWidgets) => { w: core.Widget; req?: Record<string, any> },
        reExplore: () => Promise<core.SelectedWidgets>,
        path: core.WidgetPath,
        parse: (j: unknown, w: core.Widget, req: Record<string, any>) => T,
        maxRetries = coreMaxRetries,
      ): Promise<T> => {
        let attempt = 0;
        let lastError: unknown;
        return withRetry(
          async () => {
            try {
              if (attempt > 0) {
                if (lastError instanceof core.GTrendsError && lastError.code === 'RATE_LIMITED') {
                  rotateOrigin();
                }
                session.reset();
                widgets = await reExplore();
              }
              attempt++;
              const { w, req = w.request } = resolveWidget(widgets);
              const body = await rawApiRequest(core.widgetUrl(path, req, w.token, i, currentOrigin()), i, {
                retryableStatusCodes: [401],
              });
              return parse(core.stripXssi(body), w, req);
            } catch (error) {
              lastError = error;
              if (error instanceof core.GTrendsError && error.code === 'RATE_LIMITED') sawRateLimit = true;
              throw error;
            }
          },
          { maxRetries, sleep: this.limiter.sleep, signal: this.signal },
        );
      };
      let firstFailure: unknown;
      let rateLimitedOptional = false;
      // Fetch interestOverTime first so primary timeline data is preserved if optional widgets hit 429.
      const hasTimeline = i.dataTypes.includes('interestOverTime');
      const orderedTypes = hasTimeline
        ? (['interestOverTime', ...i.dataTypes.filter(t => t !== 'interestOverTime')] as core.GTrendsDataType[])
        : i.dataTypes;
      const primaryType = orderedTypes[0]!;
      const primaryKey = (primaryType === 'relatedTopics' || primaryType === 'relatedQueries') && i.queries.length > 1
        ? `${primaryType}ByQuery`
        : primaryType;
      const hasPrimaryData = () => {
        const value = data[primaryKey];
        if (!value) return false;
        if (Array.isArray(value)) return value.some(entry => (entry as { top?: unknown }).top !== null);
        return true;
      };
      for (const [typeIndex, type] of orderedTypes.entries()) {
        const typeMaxRetries = (type === 'interestOverTime' || (!hasTimeline && typeIndex === 0))
          ? coreMaxRetries
          : optionalMaxRetries;
        if (rateLimitedOptional && type !== 'interestOverTime') {
          const key = (type === 'relatedTopics' || type === 'relatedQueries') && i.queries.length > 1 ? `${type}ByQuery` : type;
          data[key] = key === type ? null : i.queries.map(query => ({ query, top: null, rising: null }));
          warnings.push(`${type}: RATE_LIMITED`);
          continue;
        }
        try {
          if (type === 'interestOverTime') {
            data[type] = await widget(
              cur => ({ w: cur.timeseries! }),
              () => exploreOnce(i),
              'multiline',
              j => core.parseTimeline(j, i.queries.length),
              typeMaxRetries,
            );
          } else if (type.startsWith('interestBy')) {
            const value = await widget(
              cur => {
                const w = cur.geoMap!;
                const req = type === 'interestByCity' ? core.cityRequest(w) : type === 'interestByMetro' ? { ...w.request, resolution: 'DMA', includeLowSearchVolumeGeos: true } : w.request;
                return { w, req };
              },
              () => exploreOnce(i),
              'comparedgeo',
              (j, _w, req) => core.parseGeo(j, i.queries.length, req) as core.GeoResult<core.GeoRow | core.CityRow>,
              typeMaxRetries,
            );
            data[type] = value;
            if (type === 'interestByCity' && !value.rows.length && value.omittedNoDataRows) { data[type] = null; warnings.push(`${type}: no_city_data`); }
          } else {
            const topics = type === 'relatedTopics';
            const entries: unknown[] = [];
            const key = i.queries.length > 1 ? `${type}ByQuery` : type;
            if (i.queries.length > 1) data[key] = entries;
            for (const [index, query] of i.queries.entries()) {
              try {
                let value: unknown;
                if (topics && i.queries.length > 1) {
                  const singleTopicInput: core.GTrendsInput = { ...i, queries: [query], dataTypes: ['relatedTopics'] };
                  let topicWidget = (await explore(singleTopicInput, typeMaxRetries)).relatedTopics!;
                  value = await widget(
                    () => ({ w: topicWidget }),
                    async () => {
                      topicWidget = (await exploreOnce(singleTopicInput)).relatedTopics!;
                      return widgets;
                    },
                    'relatedsearches',
                    (j, w) => core.parseRelatedTopics(j, w.request.metric),
                    typeMaxRetries,
                  );
                } else {
                  value = await widget(
                    cur => ({ w: topics ? cur.relatedTopics! : (cur.relatedQueries ?? cur.relatedQueriesByQuery![index]) }),
                    () => exploreOnce(i),
                    'relatedsearches',
                    (j, w) => topics ? core.parseRelatedTopics(j, w.request.metric) : core.parseRelated(j, w.request.metric),
                    typeMaxRetries,
                  );
                }
                entries.push({ query, ...(value as object) });
                if (i.queries.length === 1) data[key] = value;
              } catch (e) {
                if (i.queries.length === 1) throw e;
                if (!(e instanceof core.GTrendsError) && !(e instanceof core.ProtocolMismatch)) throw e;
                if (e instanceof core.GTrendsError && e.code === 'BLOCKED') throw e;
                if (e instanceof core.GTrendsError && e.code === 'RATE_LIMITED') {
                  if (!hasPrimaryData()) throw e;
                  optionalRateLimitError ??= e;
                  for (let j = index; j < i.queries.length; j++) {
                    entries.push({ query: i.queries[j], top: null, rising: null });
                    warnings.push(`${type}[queryIndex=${j}]: RATE_LIMITED`);
                  }
                  rateLimitedOptional = true;
                  break;
                }
                firstFailure ??= e;
                entries.push({ query, top: null, rising: null });
                warnings.push(`${type}[queryIndex=${index}]: ${e instanceof core.GTrendsError ? e.code : 'TRENDS_PROTOCOL_CHANGED'}`);
              }
            }
          }
        } catch (e) {
          if (!(e instanceof core.GTrendsError) && !(e instanceof core.ProtocolMismatch)) throw e;
          if (e instanceof core.GTrendsError && e.code === 'BLOCKED') throw e;
          if (e instanceof core.GTrendsError && e.code === 'RATE_LIMITED') {
            if (type === primaryType || !hasPrimaryData()) throw e;
            optionalRateLimitError ??= e;
            rateLimitedOptional = true;
            data[type] = null;
            warnings.push(`${type}: RATE_LIMITED`);
            continue;
          }
          firstFailure ??= e;
          data[type] = null;
          warnings.push(`${type}: ${e instanceof core.GTrendsError ? e.code : 'TRENDS_PROTOCOL_CHANGED'}`);
        }
      }
      if (firstFailure && Object.values(data).every(v => v === null || Array.isArray(v) && v.every(entry => entry.top === null))) throw firstFailure;
      return { status: warnings.length ? 'partial' : 'ok', input: core.publicInput(i), data, meta: meta() };
    } catch (e) {
      if (this.signal?.aborted) throw abortError(this.signal);
      if (isAbortError(e)) throw e;
      const error = e instanceof core.GTrendsError ? e : new core.GTrendsError('TRENDS_PROTOCOL_CHANGED', 'Google Trends returned an unexpected response shape; the public endpoints may have changed. Retry later, and check for a newer gtfa if it persists.');
      return { status: 'error', ...(input ? { input: core.publicInput(input) } : {}), data, error: { code: error.code, message: error.message, ...(error.retryAfterSec != null ? { retryAfterSec: error.retryAfterSec } : {}) }, meta: meta() };
    }
  }
}
export const runGTrendsQuery = (raw: unknown, options: ClientOptions = {}) => new TrendsClient(options).query(raw);
