import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { CHROME_USER_AGENT, TrendsClient } from '../src/client.js';
import { GTrendsError } from '../src/core.js';
import { batchTrends } from '../src/api.js';
import { RateLimiter, Session, createDefaultTransport, errorLabel, parseRetryAfter, raceAbort, type Transport, type TransportRequest } from '../src/transport.js';
const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const response = (body = '', status = 200, headers: Record<string,string> = {}) => ({ body, status, headers });
const json = (value: unknown) => ")]}'\n" + JSON.stringify(value);
function fixtureTransport(explore = 'explore-single-world.txt') {
  const calls: TransportRequest[] = [];
  const transport: Transport = async req => {
    calls.push(req);
    const path = new URL(req.url).pathname;
    if (req.method === 'HEAD') return response('', 200, { 'Set-Cookie': 'NID=session; Path=/; Secure; HttpOnly' });
    if (path.endsWith('/explore')) return response(fx(explore));
    if (path.endsWith('/multiline')) return response(fx(explore === 'explore-multi.txt' ? 'multiline-multi.txt' : 'multiline-single-custom.txt'));
    if (path.endsWith('/comparedgeo')) {
      const request = JSON.parse(new URL(req.url).searchParams.get('req')!);
      return response(fx(request.resolution === 'DMA' ? 'comparedgeo-dma-single.txt' : request.resolution === 'CITY' ? 'comparedgeo-city-single.txt' : 'comparedgeo-country-world.txt'));
    }
    if (path.endsWith('/relatedsearches')) return response(fx('relatedsearches-empty.txt'));
    throw new Error('Unexpected request');
  };
  return { calls, transport };
}

describe('offline client sessions', () => {
  it('bootstraps cookies, explores, and collects only requested widgets', async () => {
    const f = fixtureTransport();
    const result = await new TrendsClient({ transport: f.transport, minIntervalMs: 0 }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });
    expect(result.status).toBe('ok');
    expect(result.meta.upstreamRequests).toBe(3);
    expect((result.data.interestOverTime as any).timeline.length).toBeGreaterThan(0);
    expect(f.calls[0].method).toBe('HEAD');
    expect(f.calls.every(c => c.headers['user-agent'] === CHROME_USER_AGENT)).toBe(true);
    expect(f.calls[0].headers).toMatchObject({
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
    });
    expect(f.calls[1].headers).toMatchObject({
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    });
    expect(f.calls[1].headers.cookie).toBe('NID=session');
    expect(f.calls[2].headers.cookie).toBe('NID=session');
    expect(f.calls.every(c => c.timeoutMs === 30000)).toBe(true);
  });
  it('collects metro and city requests with explicit resolution', async () => {
    const f = fixtureTransport();
    const result = await new TrendsClient({ transport: f.transport, minIntervalMs: 0 }).query({ queries: ['bitcoin'], geo: 'US', dataTypes: ['interestByMetro', 'interestByCity'] });
    expect(result.status).toBe('ok');
    expect((result.data.interestByMetro as any).resolution).toBe('DMA');
    expect((result.data.interestByCity as any).resolution).toBe('CITY');
    const req = JSON.parse(new URL(f.calls[2].url).searchParams.get('req')!);
    expect(req.includeLowSearchVolumeGeos).toBe(true);
  });
  it('preserves comparison keyword order for related queries', async () => {
    const f = fixtureTransport('explore-multi.txt');
    const r = await new TrendsClient({ transport: f.transport, minIntervalMs: 0 }).query({ queries: ['chatgpt', 'claude'], geo: 'US', dataTypes: ['relatedQueries'] });
    expect(r.status).toBe('ok');
    expect(r.data.relatedQueriesByQuery).toEqual([{ query: 'chatgpt', top: [], rising: [] }, { query: 'claude', top: [], rising: [] }]);
  });
  it('explores each keyword separately for comparison topics', async () => {
    const calls: TransportRequest[] = [];
    const transport: Transport = async req => {
      calls.push(req);
      if (req.method === 'HEAD') return response();
      if (new URL(req.url).pathname.endsWith('/explore')) {
        const queries = JSON.parse(new URL(req.url).searchParams.get('req')!).comparisonItem;
        if (queries.length > 1) return response(json({ widgets: [] }));
        const ex = JSON.parse(fx('explore-single-world.txt').replace(/^\)\]\}'[,]?\s*/, ''));
        ex.widgets = ex.widgets.filter((w: any) => w.id === 'RELATED_TOPICS');
        ex.widgets[0].request.restriction.complexKeywordsRestriction.keyword[0].value = queries[0].keyword;
        return response(json(ex));
      }
      return response(fx('relatedsearches-empty.txt'));
    };
    const r = await new TrendsClient({ transport, minIntervalMs: 0 }).query({ queries: ['a', 'b'], dataTypes: ['relatedTopics'] });
    expect(r.status).toBe('ok');
    expect(r.meta.upstreamRequests).toBe(6);
    expect(r.data.relatedTopicsByQuery).toEqual([{ query: 'a', top: [], rising: [] }, { query: 'b', top: [], rising: [] }]);
  });
  it.each(['<html>unusual traffic from your computer network</html>', '<form id="captcha-form">', '<html>/sorry/index</html>'])('returns BLOCKED without retrying a challenge', async body => {
    const transport = vi.fn<Transport>().mockResolvedValue(response(body));
    const r = await new TrendsClient({ transport, minIntervalMs: 0 }).query({ queries: ['coffee'] });
    expect(r.error?.code).toBe('BLOCKED');
    expect(r.meta.upstreamRequests).toBe(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(r)).not.toContain(body);
  });
  it('reports rate limits and rejects invalid input before any request', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(response('', 429));
    const client = new TrendsClient({ transport, minIntervalMs: 0 });
    expect((await client.query({ queries: [] })).meta.upstreamRequests).toBe(0);
    expect((await client.query({ queries: ['coffee'], maxRetries: 0 })).error?.code).toBe('RATE_LIMITED');
  });
  it('preserves successful keywords when a later related widget is malformed', async () => {
    const f = fixtureTransport('explore-multi.txt');
    let related = 0;
    const transport: Transport = async req => {
      if (req.url.includes('/relatedsearches') && ++related === 2) return response(json({ default: {} }));
      return f.transport(req);
    };
    const r = await new TrendsClient({ transport, minIntervalMs: 0 }).query({ queries: ['chatgpt', 'claude'], geo: 'US', dataTypes: ['relatedQueries'] });
    expect(r.status).toBe('partial');
    expect(r.data.relatedQueriesByQuery).toEqual([{ query: 'chatgpt', top: [], rising: [] }, { query: 'claude', top: null, rising: null }]);
    expect(r.meta.warnings).toEqual(['relatedQueries[queryIndex=1]: TRENDS_PROTOCOL_CHANGED']);
  });
  it('stops subsequent widgets on a blocked response and keeps collected data', async () => {
    const f = fixtureTransport();
    const transport: Transport = async req => req.url.includes('/relatedsearches') ? response('captcha') : f.transport(req);
    const r = await new TrendsClient({ transport, minIntervalMs: 0 }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime', 'relatedQueries', 'relatedTopics'] });
    expect(r.status).toBe('error');
    expect(r.error?.code).toBe('BLOCKED');
    expect(r.data.interestOverTime).toBeTruthy();
    expect(r.meta.upstreamRequests).toBe(4);
  });
  it('degrades gracefully to partial when an optional widget hits RATE_LIMITED after interestOverTime succeeds', async () => {
    const f = fixtureTransport();
    const seenPaths: string[] = [];
    const transport: Transport = async req => {
      const path = new URL(req.url).pathname;
      seenPaths.push(path);
      if (path.endsWith('/comparedgeo')) return response('', 429);
      return f.transport(req);
    };
    const r = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {} })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime', 'interestBySubregion', 'relatedQueries', 'relatedTopics'], maxRetries: 0 });
    expect(r.status).toBe('partial');
    expect(r.error).toBeUndefined();
    expect(r.data.interestOverTime).toBeTruthy();
    expect(r.data.interestBySubregion).toBeNull();
    expect(r.data.relatedQueries).toBeNull();
    expect(r.data.relatedTopics).toBeNull();
    expect(r.meta.warnings).toEqual([
      'interestBySubregion: RATE_LIMITED',
      'relatedQueries: RATE_LIMITED',
      'relatedTopics: RATE_LIMITED',
    ]);
    expect(seenPaths.filter(p => p.endsWith('/relatedsearches'))).toHaveLength(0);

    // Multi-query comparison preserves already-fetched relatedQueries entries and skips remaining widgets cleanly.
    const fMulti = fixtureTransport('explore-multi.txt');
    let relatedCount = 0;
    const multiTransport: Transport = async req => {
      const path = new URL(req.url).pathname;
      if (path.endsWith('/relatedsearches') && ++relatedCount === 2) return response('', 429);
      return fMulti.transport(req);
    };
    const multi = await new TrendsClient({ transport: multiTransport, minIntervalMs: 0, sleep: async () => {} })
      .query({ queries: ['chatgpt', 'claude'], geo: 'US', dataTypes: ['interestOverTime', 'relatedQueries', 'relatedTopics'], maxRetries: 0 });
    expect(multi.status).toBe('partial');
    expect(multi.data.interestOverTime).toBeTruthy();
    expect(multi.data.relatedQueriesByQuery).toEqual([
      { query: 'chatgpt', top: [], rising: [] },
      { query: 'claude', top: null, rising: null },
    ]);
    expect(multi.data.relatedTopicsByQuery).toEqual([
      { query: 'chatgpt', top: null, rising: null },
      { query: 'claude', top: null, rising: null },
    ]);
    expect(multi.meta.warnings).toEqual([
      'relatedQueries[queryIndex=1]: RATE_LIMITED',
      'relatedTopics: RATE_LIMITED',
    ]);

    // When interestOverTime is absent and an optional widget hits RATE_LIMITED, keep returning error.
    const noTimelineTransport: Transport = async req => req.url.includes('/relatedsearches') ? response('', 429) : f.transport(req);
    const errOnly = await new TrendsClient({ transport: noTimelineTransport, minIntervalMs: 0 })
      .query({ queries: ['bitcoin'], dataTypes: ['relatedQueries'], maxRetries: 0 });
    expect(errOnly.status).toBe('error');
    expect(errOnly.error?.code).toBe('RATE_LIMITED');

    // When interestOverTime is omitted and the primary widget succeeds before a secondary widget hits RATE_LIMITED, preserve primary data as partial.
    const primaryGeoTransport: Transport = async req => req.url.includes('/relatedsearches') ? response('', 429) : f.transport(req);
    const partialPrimary = await new TrendsClient({ transport: primaryGeoTransport, minIntervalMs: 0, sleep: async () => {} })
      .query({ queries: ['bitcoin'], dataTypes: ['interestBySubregion', 'relatedQueries'], maxRetries: 0 });
    expect(partialPrimary.status).toBe('partial');
    expect(partialPrimary.error).toBeUndefined();
    expect(partialPrimary.data.interestBySubregion).toBeTruthy();
    expect(partialPrimary.data.relatedQueries).toBeNull();
    expect(partialPrimary.meta.warnings).toEqual(['relatedQueries: RATE_LIMITED']);

    // Multi-query primary relatedQueries failing on index 0 must still return RATE_LIMITED error, not partial.
    const multiPrimaryTransport: Transport = async req => req.url.includes('/relatedsearches') ? response('', 429) : fMulti.transport(req);
    const multiErr = await new TrendsClient({ transport: multiPrimaryTransport, minIntervalMs: 0 })
      .query({ queries: ['chatgpt', 'claude'], geo: 'US', dataTypes: ['relatedQueries', 'relatedTopics'], maxRetries: 0 });
    expect(multiErr.status).toBe('error');
    expect(multiErr.error?.code).toBe('RATE_LIMITED');
  });
  it('keeps cookies within a single query session', async () => {
    const f = fixtureTransport();
    const client = new TrendsClient({ transport: f.transport, minIntervalMs: 0 });
    await client.query({ queries: ['bitcoin'] });
    await client.query({ queries: ['bitcoin'] });
    expect(f.calls[3].headers.cookie).toBeUndefined();
  });
  it('retries transient failures only up to maxRetries', async () => {
    const transport = vi.fn<Transport>().mockResolvedValue(response('', 503));
    const r = await new TrendsClient({ transport, minIntervalMs: 0 }).query({ queries: ['coffee'], maxRetries: 2 });
    expect(r.error?.code).toBe('TRENDS_TEMPORARILY_UNAVAILABLE');
    expect(transport).toHaveBeenCalledTimes(3);
  });
  it('does not retry after the caller aborts', async () => {
    const controller = new AbortController();
    const transport = vi.fn<Transport>().mockImplementation(async () => {
      controller.abort();
      return response('', 429, { 'retry-after': '1' });
    });
    await expect(new TrendsClient({ transport, minIntervalMs: 0, signal: controller.signal })
      .query({ queries: ['coffee'], maxRetries: 2 })).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe('transport and request spacing', () => {
  it('spaces concurrent requests and caps adaptive penalties at sixty seconds', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const limiter = new RateLimiter({ now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; } });
    const starts: number[] = [];
    await Promise.all([1,2,3].map(() => limiter.run(async () => { starts.push(now); })));
    expect(starts).toEqual([0,1000,2000]);
    limiter.penalize();
    await limiter.run(async () => {});
    limiter.penalize();
    await limiter.run(async () => {});
    limiter.penalize(120000);
    await limiter.run(async () => {});
    expect(sleeps).toEqual([1000,1000,2000,4000,60000]);
  });
  it('parses combined cookies, expiration, scope, and replacements', async () => {
    const calls: TransportRequest[] = [];
    const transport: Transport = async req => {
      calls.push(req);
      return response('', 200, calls.length === 1 ? { 'set-cookie': 'A=1; Path=/; Secure, B=2; Expires=Mon, 01 Jan 2040 00:00:00 GMT; Path=/trends' } : { 'set-cookie': 'A=gone; Max-Age=0; Path=/' });
    };
    const s = new Session(transport, new RateLimiter({ minIntervalMs: 0 }));
    const request = (url: string) => s.request({ url, headers: {}, timeoutMs: 1000 });
    await request('https://trends.google.com/trends/');
    await request('https://trends.google.com/trends/api/explore');
    expect(calls[1].headers.cookie).toContain('A=1');
    expect(calls[1].headers.cookie).toContain('B=2');
    await request('https://trends.google.com/other');
    expect(calls[2].headers.cookie).toBeUndefined();
  });
  it('honors Retry-After within the cap and detects redirect challenges', async () => {
    let now = 0;
    const delays: number[] = [];
    const limiter = new RateLimiter({ now: () => now, sleep: async ms => { delays.push(ms); now += ms; } });
    const transport = vi.fn<Transport>().mockResolvedValueOnce(response('', 429, { 'Retry-After': '120' })).mockResolvedValueOnce(response('', 302, { location: 'https://trends.google.com/sorry/index' }));
    const session = new Session(transport, limiter);
    const req = { url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 1000 };
    await expect(session.request(req)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(session.request(req)).rejects.toMatchObject({ code: 'BLOCKED' });
    expect(delays).toEqual([60000]);
  });
  it('clamps explicit zero and elapsed HTTP-date Retry-After to 0 in parseRetryAfter and Session errors', async () => {
    const nowMs = Date.parse('2026-01-01T00:01:00Z');
    expect(parseRetryAfter({ 'retry-after': '0' }, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: 0 });
    expect(parseRetryAfter({ 'Retry-After': 'Thu, 01 Jan 2026 00:00:00 GMT' }, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: 0 });
    expect(parseRetryAfter({}, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: undefined });
    expect(parseRetryAfter({ 'retry-after': '-5' }, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: undefined });
    expect(parseRetryAfter({ 'retry-after': 'not-a-date' }, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: undefined });
    expect(parseRetryAfter({ 'retry-after': '2027-01-02T00:00:00Z' }, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: undefined });
    expect(parseRetryAfter({ 'retry-after': 'Jan 02 2027' }, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: undefined });
    expect(parseRetryAfter({ 'retry-after': '99999999999999999999' }, () => nowMs)).toEqual({ delayMs: 0, retryAfterSec: undefined });

    for (const value of ['0', 'Thu, 01 Jan 2026 00:00:00 GMT']) {
      const session = new Session(
        async () => response('', 429, { 'Retry-After': value }),
        new RateLimiter({ minIntervalMs: 0, now: () => nowMs }),
      );
      await expect(session.request({ url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 1000 }))
        .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterSec: 0 });
    }
    const invalidSession = new Session(
      async () => response('', 429, { 'Retry-After': 'invalid' }),
      new RateLimiter({ minIntervalMs: 0, now: () => nowMs }),
    );
    const err = await invalidSession.request({ url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 1000 }).catch(e => e);
    expect(err).toMatchObject({ code: 'RATE_LIMITED' });
    expect(err.retryAfterSec).toBeUndefined();
  });
  it('does not treat JSON query text as a challenge page', async () => {
    const body = json({ query: 'captcha unusual traffic /sorry/index' });
    const session = new Session(async () => response(body), new RateLimiter({ minIntervalMs: 0 }));
    await expect(session.request({ url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 1000 })).resolves.toBe(body);
  });
  it('maps aborted transport requests to timeout errors', async () => {
    const session = new Session(async () => { throw new DOMException('aborted', 'TimeoutError'); }, new RateLimiter({ minIntervalMs: 0 }));
    await expect(session.request({ url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 1000 })).rejects.toMatchObject({ code: 'TRENDS_TIMEOUT' });
  });
  it('uses surface-specific timeout advice', async () => {
    const session = new Session(async () => { throw new DOMException('timeout', 'TimeoutError'); }, new RateLimiter({ minIntervalMs: 0 }));
    const req = { url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 8000 };
    await expect(session.request(req)).rejects.toMatchObject({
      code: 'TRENDS_TIMEOUT',
      message: expect.stringMatching(/raise --timeout \(max 60000\)/),
    });
    const cliMessage = await session.request(req).then(() => '', e => e instanceof Error ? e.message : String(e));
    expect(cliMessage).not.toContain('timeoutMs');
    const toolMessage = await session.request({ ...req, timeoutSurface: 'tool' }).then(() => '', e => e instanceof Error ? e.message : String(e));
    expect(toolMessage).toMatch(/raise timeoutMs \(max 60000\)/);
    expect(toolMessage).not.toContain('--timeout');
  });
  it('propagates a caller abort instead of a retryable timeout', async () => {
    const controller = new AbortController();
    const session = new Session(async () => {
      controller.abort();
      return response('late');
    }, new RateLimiter({ minIntervalMs: 0 }));
    await expect(session.request({ url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 1000, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
  it('rejects promptly even when the transport ignores the abort signal', async () => {
    const controller = new AbortController();
    const transport = vi.fn<Transport>(async () => {
      controller.abort();
      await new Promise<void>(() => {});
      return response();
    });
    const session = new Session(transport, new RateLimiter({ minIntervalMs: 0 }));
    await expect(session.request({ url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 1000, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('cancels a queued limiter wait without running its request', async () => {
    const limiter = new RateLimiter({ minIntervalMs: 1000, now: () => 0, sleep: () => new Promise<void>(() => {}) });
    await limiter.run(async () => {});
    const controller = new AbortController();
    const run = vi.fn(async () => {});
    const queued = limiter.run(run, controller.signal);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(run).not.toHaveBeenCalled();
  });
  it('uses global fetch with manual redirects and preserves Set-Cookie headers', async () => {
    const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
    const saved = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
    for (const key of proxyKeys) delete process.env[key];
    const mock = vi.fn().mockResolvedValue(new Response('body', { headers: { 'set-cookie': 'NID=x; Path=/' } }));
    vi.stubGlobal('fetch', mock);
    try {
      const r = await createDefaultTransport()({ url: 'https://example.test', headers: {}, timeoutMs: 1000 });
      expect(r.body).toBe('body');
      expect(r.headers['set-cookie']).toContain('NID=x');
      expect(mock.mock.calls[0][1].redirect).toBe('manual');
    } finally {
      for (const key of proxyKeys) {
        if (saved[key] !== undefined) process.env[key] = saved[key];
        else delete process.env[key];
      }
      vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network is disabled in tests'); }));
    }
  });
});

describe('safe error labels and bounded retries', () => {
  it('logs only a code or class, never the raw message', () => {
    expect(errorLabel(new GTrendsError('BLOCKED', 'challenge at https://trends.google.com/?q=private'))).toBe('BLOCKED');
    expect(errorLabel(new TypeError('proxy failed for https://user:pass@proxy.test'))).toBe('TypeError');
    expect(errorLabel('raw text')).toBe('Error');
  });

  it('backs off on 429 honoring Retry-After, caps retries, and refuses oversized Retry-After', async () => {
    let calls = 0, now = 0;
    const sleeps: number[] = [];
    const ok = fixtureTransport();
    const first429: Transport = async req => calls++ === 0 ? response('', 429, { 'retry-after': '2' }) : ok.transport(req);
    const recovered = await new TrendsClient({ transport: first429, minIntervalMs: 0, now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; } })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });
    expect(recovered.status).toBe('ok');
    expect(sleeps).toEqual([2000]);

    let expNow = 0;
    const expSleeps: number[] = [];
    const always429 = vi.fn<Transport>().mockResolvedValue(response('', 429));
    const capped = await new TrendsClient({ transport: always429, minIntervalMs: 0, now: () => expNow, sleep: async ms => { expSleeps.push(ms); expNow += ms; } })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 2 });
    expect(capped.error?.code).toBe('RATE_LIMITED');
    expect(always429).toHaveBeenCalledTimes(3);
    expect(expSleeps).toEqual([1000, 2000]);

    const huge = vi.fn<Transport>().mockResolvedValue(response('', 429, { 'retry-after': '120' }));
    const skipped = await new TrendsClient({ transport: huge, minIntervalMs: 0, sleep: async () => { throw new Error('should not sleep'); } })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 2 });
    expect(skipped.error).toMatchObject({ code: 'RATE_LIMITED', retryAfterSec: 120 });
    expect(huge).toHaveBeenCalledTimes(1);
  });

  it('cancels retry sleep on abort and returns actionable protocol errors', async () => {
    const controller = new AbortController();
    const transport = vi.fn<Transport>().mockResolvedValue(response('', 429, { 'retry-after': '2' }));
    const client = new TrendsClient({
      transport, minIntervalMs: 0, signal: controller.signal,
      sleep: async () => { controller.abort(); await new Promise<void>(() => {}); },
    });
    await expect(client.query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 2 }))
      .rejects.toMatchObject({ name: 'AbortError' });

    const bad = await new TrendsClient({
      transport: async req => req.method === 'HEAD' ? response('', 200) : response('not json'),
      minIntervalMs: 0,
    }).query({ queries: ['bitcoin'] });
    expect(bad.error?.code).toBe('TRENDS_PROTOCOL_CHANGED');
    expect(bad.error?.message).toContain('newer gtfa');
  });

  it('honors defaultMaxRetries unless raw input specifies maxRetries explicitly', async () => {
    let calls = 0;
    const ok = fixtureTransport();
    const flakyThenOk: Transport = async req => (++calls <= 2 ? response('', 429) : ok.transport(req));
    const client = new TrendsClient({
      transport: flakyThenOk,
      minIntervalMs: 0,
      sleep: async () => {},
      defaultMaxRetries: 2,
    });
    const recovered = await client.query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });
    expect(recovered.status).toBe('ok');
    // 2 retried 429s on bootstrap + 3 normal requests (bootstrap, explore, widget).
    expect(calls).toBe(5);

    calls = 0;
    const always429 = vi.fn<Transport>().mockResolvedValue(response('', 429));
    const clientNoOverride = new TrendsClient({
      transport: always429,
      minIntervalMs: 0,
      sleep: async () => {},
      defaultMaxRetries: 2,
    });
    const noRetry = await clientNoOverride.query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 0 });
    expect(noRetry.error?.code).toBe('RATE_LIMITED');
    expect(always429).toHaveBeenCalledTimes(1);
  });

  it('uses rotatedMaxRetries for core requests, honors defaultMaxRetries: 0 and explicit maxRetries: 0, and caps optional widgets at 2 retries', async () => {
    // Core explore/timeline retries > 4 times on rotated 429s when rotatedMaxRetries is set.
    let attempt = 0;
    const ok = fixtureTransport();
    const rotatedThenOk: Transport = async req => {
      if (++attempt <= 7) return { status: 429, headers: {}, body: '429', rotated: true };
      return ok.transport(req);
    };
    const recovered = await new TrendsClient({
      transport: rotatedThenOk,
      minIntervalMs: 0,
      sleep: async () => {},
      defaultMaxRetries: 4,
      rotatedMaxRetries: 12,
    }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });
    expect(recovered.status).toBe('ok');
    expect(recovered.input?.maxRetries).toBe(4);
    expect(attempt).toBe(10); // 7 rotated 429s + HEAD + explore + multiline

    // Test connection (defaultMaxRetries: 0) must stay 0 retries even when rotatedMaxRetries is set.
    const probeTransport = vi.fn<Transport>().mockResolvedValue({ status: 429, headers: {}, body: '429', rotated: true });
    const probe = await new TrendsClient({
      transport: probeTransport,
      minIntervalMs: 0,
      sleep: async () => {},
      defaultMaxRetries: 0,
      rotatedMaxRetries: 12,
    }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });
    expect(probe.error?.code).toBe('RATE_LIMITED');
    expect(probeTransport).toHaveBeenCalledTimes(1);

    // Explicit raw.maxRetries: 0 overrides rotatedMaxRetries.
    const explicitZeroTransport = vi.fn<Transport>().mockResolvedValue({ status: 429, headers: {}, body: '429', rotated: true });
    const explicitZero = await new TrendsClient({
      transport: explicitZeroTransport,
      minIntervalMs: 0,
      sleep: async () => {},
      defaultMaxRetries: 4,
      rotatedMaxRetries: 12,
    }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 0 });
    expect(explicitZero.error?.code).toBe('RATE_LIMITED');
    expect(explicitZeroTransport).toHaveBeenCalledTimes(1);

    // Optional secondary widgets (after interestOverTime succeeds) cap retries at 2 (3 attempts) before degrading to partial.
    let geoCalls = 0;
    const partialTransport: Transport = async req => {
      if (new URL(req.url).pathname.endsWith('/comparedgeo')) {
        geoCalls += 1;
        return { status: 429, headers: {}, body: '429', rotated: true };
      }
      return ok.transport(req);
    };
    const partial = await new TrendsClient({
      transport: partialTransport,
      minIntervalMs: 0,
      sleep: async () => {},
      defaultMaxRetries: 4,
      rotatedMaxRetries: 12,
    }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime', 'interestBySubregion', 'relatedQueries'] });
    expect(partial.status).toBe('partial');
    expect(partial.data.interestOverTime).toBeTruthy();
    expect(partial.data.interestBySubregion).toBeNull();
    expect(partial.data.relatedQueries).toBeNull();
    expect(geoCalls).toBe(3); // initial + 2 retries

    expect(() => new TrendsClient({ rotatedMaxRetries: 16 })).toThrow(RangeError);
  });

  it('re-bootstraps for a fresh NID when explore returns 429 and clears cookies', async () => {
    let headCount = 0;
    let exploreCount = 0;
    const calls: TransportRequest[] = [];
    const transport: Transport = async req => {
      calls.push(req);
      const path = new URL(req.url).pathname;
      if (req.method === 'HEAD') {
        headCount += 1;
        return response('', 200, { 'set-cookie': `NID=nid_${headCount}; Path=/` });
      }
      if (path.endsWith('/api/explore')) {
        exploreCount += 1;
        if (exploreCount === 1) return response('', 429);
        return response(fx('explore-single-world.txt'));
      }
      if (path.endsWith('/multiline')) return response(fx('multiline-single-custom.txt'));
      throw new Error(`Unexpected ${req.url}`);
    };
    const r = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {} })
      .query({ queries: ['bitcoin'], geo: 'GB', dataTypes: ['interestOverTime'] });
    expect(r.status).toBe('ok');
    expect(headCount).toBe(2);
    expect(calls[0].url).toBe('https://trends.google.com/trends/?geo=GB');
    expect(calls[1].headers.cookie).toBe('NID=nid_1');
    expect(calls[3].headers.cookie).toBe('NID=nid_2');
    expect(calls[4].headers.cookie).toBe('NID=nid_2');
  });

  it('keeps NID set alongside HTTP 429 on bootstrap and falls back to GET /trends/explore when HEAD omits cookies', async () => {
    const calls: TransportRequest[] = [];
    const transport: Transport = async req => {
      calls.push(req);
      const url = new URL(req.url);
      if (req.method === 'HEAD') return response('', 429, { 'set-cookie': 'NID=nid_from_429; Path=/' });
      if (url.pathname.endsWith('/api/explore')) {
        expect(req.headers.cookie).toBe('NID=nid_from_429');
        return response(fx('explore-single-world.txt'));
      }
      if (url.pathname.endsWith('/multiline')) return response(fx('multiline-single-custom.txt'));
      throw new Error(`Unexpected ${req.url}`);
    };
    const from429 = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => { throw new Error('should not sleep'); } })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 0 });
    expect(from429.status).toBe('ok');
    expect(calls.map(c => c.method)).toEqual(['HEAD', 'GET', 'GET']);

    // If HEAD returns non-2xx (e.g. 405) without cookies, fall back to GET /trends/explore?geo=...&hl=...
    const fallbackCalls: TransportRequest[] = [];
    const fallbackTransport: Transport = async req => {
      fallbackCalls.push(req);
      const url = new URL(req.url);
      if (req.method === 'HEAD') return response('', 405);
      if (url.pathname === '/trends/explore') {
        expect(url.searchParams.get('geo')).toBe('DE');
        expect(url.searchParams.get('hl')).toBe('de');
        return response('<html></html>', 200, { 'set-cookie': 'NID=nid_fallback; Path=/' });
      }
      if (url.pathname.endsWith('/api/explore')) {
        expect(req.headers.cookie).toBe('NID=nid_fallback');
        return response(fx('explore-single-world.txt'));
      }
      if (url.pathname.endsWith('/multiline')) return response(fx('multiline-single-custom.txt'));
      throw new Error(`Unexpected ${req.url}`);
    };
    const viaFallback = await new TrendsClient({ transport: fallbackTransport, minIntervalMs: 0 })
      .query({ queries: ['bitcoin'], geo: 'DE', locale: 'de', dataTypes: ['interestOverTime'], maxRetries: 0 });
    expect(viaFallback.status).toBe('ok');
    expect(fallbackCalls.map(c => new URL(c.url).pathname)).toEqual([
      '/trends/',
      '/trends/explore',
      '/trends/api/explore',
      '/trends/api/widgetdata/multiline',
    ]);

    // Challenge /sorry on bootstrap must still stop with BLOCKED even if Set-Cookie is present.
    const blocked = await new TrendsClient({
      transport: async () => response('', 302, { location: 'https://trends.google.com/sorry/index', 'set-cookie': 'NID=tainted; Path=/' }),
      minIntervalMs: 0,
    }).query({ queries: ['bitcoin'] });
    expect(blocked.error?.code).toBe('BLOCKED');
  });

  it('re-bootstraps and re-explores for a fresh token when widgetdata returns 429, bounded by maxRetries', async () => {
    let round = 0;
    const seenTokens: Array<{ path: string; token: string | null; cookie: string | undefined }> = [];
    const transport: Transport = async req => {
      const url = new URL(req.url);
      if (req.method === 'HEAD') {
        round += 1;
        return response('', 200, { 'set-cookie': `NID=nid_r${round}; Path=/` });
      }
      if (url.pathname.endsWith('/api/explore')) {
        const doc = JSON.parse(fx('explore-single-world.txt').replace(/^\)\]\}'[,]?\s*/, ''));
        for (const w of doc.widgets) w.token = `${w.id}_TOKEN_R${round}`;
        return response(json(doc));
      }
      if (url.pathname.includes('/widgetdata/')) {
        const token = url.searchParams.get('token');
        seenTokens.push({ path: url.pathname, token, cookie: req.headers.cookie });
        if (url.pathname.endsWith('/multiline') && token === 'TIMESERIES_TOKEN_R1') {
          return response('', 429);
        }
        if (url.pathname.endsWith('/multiline')) return response(fx('multiline-single-custom.txt'));
        if (url.pathname.endsWith('/relatedsearches')) return response(fx('relatedsearches-single.txt'));
      }
      throw new Error(`Unexpected ${req.url}`);
    };
    const r = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {} })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime', 'relatedQueries'], maxRetries: 1 });
    expect(r.status).toBe('ok');
    expect(seenTokens).toEqual([
      { path: '/trends/api/widgetdata/multiline', token: 'TIMESERIES_TOKEN_R1', cookie: 'NID=nid_r1' },
      { path: '/trends/api/widgetdata/multiline', token: 'TIMESERIES_TOKEN_R2', cookie: 'NID=nid_r2' },
      { path: '/trends/api/widgetdata/relatedsearches', token: 'RELATED_QUERIES_TOKEN_R2', cookie: 'NID=nid_r2' },
    ]);

    // Strictly bounded by maxRetries when widgetdata keeps returning 429.
    let widgetAttempts = 0;
    const alwaysWidget429: Transport = async req => {
      const path = new URL(req.url).pathname;
      if (req.method === 'HEAD') return response('', 200, { 'set-cookie': 'NID=nid; Path=/' });
      if (path.endsWith('/api/explore')) return response(fx('explore-single-world.txt'));
      if (path.endsWith('/multiline')) { widgetAttempts += 1; return response('', 429); }
      throw new Error(`Unexpected ${req.url}`);
    };
    const exhausted = await new TrendsClient({ transport: alwaysWidget429, minIntervalMs: 0, sleep: async () => {} })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 2 });
    expect(exhausted.error?.code).toBe('RATE_LIMITED');
    expect(widgetAttempts).toBe(3);

    // Every rotated widget 429 resets session, re-bootstraps, and re-explores (as does 401).
    let rotatedRound = 0;
    const rotatedTrace: Array<{ path: string; cookie: string | undefined; token: string | null }> = [];
    const rotatedWidgetTransport: Transport = async req => {
      const url = new URL(req.url);
      const token = url.searchParams.get('token');
      rotatedTrace.push({ path: url.pathname, cookie: req.headers.cookie, token });
      if (req.method === 'HEAD') {
        rotatedRound += 1;
        return response('', 200, { 'set-cookie': `NID=nid_rot_${rotatedRound}; Path=/` });
      }
      if (url.pathname.endsWith('/api/explore')) {
        const doc = JSON.parse(fx('explore-single-world.txt').replace(/^\)\]\}'[,]?\s*/, ''));
        for (const w of doc.widgets) w.token = `${w.id}_R${rotatedRound}`;
        return response(json(doc));
      }
      if (url.pathname.endsWith('/multiline')) {
        const count = rotatedTrace.filter(t => t.path.endsWith('/multiline')).length;
        if (count <= 4) return { status: 429, headers: {}, body: '429', rotated: true };
        if (count === 5) return { status: 401, headers: {}, body: '401', rotated: true };
        return response(fx('multiline-single-custom.txt'));
      }
      throw new Error(`Unexpected ${req.url}`);
    };
    let rotNow = 0;
    const rotSleeps: number[] = [];
    const fastReuse = await new TrendsClient({
      transport: rotatedWidgetTransport,
      minIntervalMs: 0,
      now: () => rotNow,
      sleep: async ms => { rotSleeps.push(ms); rotNow += ms; },
      defaultMaxRetries: 4,
      rotatedMaxRetries: 15,
    }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });
    expect(fastReuse.status).toBe('ok');
    expect(rotSleeps).toEqual([300, 600, 900, 1200]);
    expect(rotatedTrace).toEqual([
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_rot_1', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_rot_1', token: 'TIMESERIES_R1' },
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_rot_2', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_rot_2', token: 'TIMESERIES_R2' },
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_rot_3', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_rot_3', token: 'TIMESERIES_R3' },
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_rot_4', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_rot_4', token: 'TIMESERIES_R4' },
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_rot_5', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_rot_5', token: 'TIMESERIES_R5' },
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_rot_6', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_rot_6', token: 'TIMESERIES_R6' },
    ]);
  });

  it('calls rotateOrigin and reExplore on every consecutive widget RATE_LIMITED retry', async () => {
    let roundByOrigin = new Map<string, number>();
    const trace: Array<{ origin: string; path: string; cookie: string | undefined; token: string | null }> = [];
    const transport: Transport = async req => {
      const url = new URL(req.url);
      trace.push({ origin: url.origin, path: url.pathname, cookie: req.headers.cookie, token: url.searchParams.get('token') });
      if (req.method === 'HEAD') {
        const next = (roundByOrigin.get(url.origin) ?? 0) + 1;
        roundByOrigin.set(url.origin, next);
        return response('', 200, { 'set-cookie': `NID=nid_${url.hostname}_${next}; Path=/` });
      }
      if (url.pathname.endsWith('/api/explore')) {
        const doc = JSON.parse(fx('explore-single-world.txt').replace(/^\)\]\}'[,]?\s*/, ''));
        for (const w of doc.widgets) w.token = `${w.id}_${url.hostname}`;
        return response(json(doc));
      }
      if (url.pathname.endsWith('/widgetdata/multiline')) {
        if (url.origin !== 'https://trends.google.com') return { status: 429, headers: {}, body: '429', rotated: true };
        return response(fx('multiline-single-custom.txt'));
      }
      throw new Error(`Unexpected ${req.url}`);
    };

    const result = await new TrendsClient({
      transport,
      minIntervalMs: 0,
      sleep: async () => {},
      origins: [
        'https://trends.google.de',
        'https://trends.google.fr',
        'https://trends.google.co.jp',
        'https://trends.google.com',
      ],
    }).query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 3 });

    expect(result.status).toBe('ok');
    expect(trace).toEqual([
      { origin: 'https://trends.google.de', path: '/trends/', cookie: undefined, token: null },
      { origin: 'https://trends.google.de', path: '/trends/api/explore', cookie: 'NID=nid_trends.google.de_1', token: null },
      { origin: 'https://trends.google.de', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_trends.google.de_1', token: 'TIMESERIES_trends.google.de' },
      { origin: 'https://trends.google.fr', path: '/trends/', cookie: undefined, token: null },
      { origin: 'https://trends.google.fr', path: '/trends/api/explore', cookie: 'NID=nid_trends.google.fr_1', token: null },
      { origin: 'https://trends.google.fr', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_trends.google.fr_1', token: 'TIMESERIES_trends.google.fr' },
      { origin: 'https://trends.google.co.jp', path: '/trends/', cookie: undefined, token: null },
      { origin: 'https://trends.google.co.jp', path: '/trends/api/explore', cookie: 'NID=nid_trends.google.co.jp_1', token: null },
      { origin: 'https://trends.google.co.jp', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_trends.google.co.jp_1', token: 'TIMESERIES_trends.google.co.jp' },
      { origin: 'https://trends.google.com', path: '/trends/', cookie: undefined, token: null },
      { origin: 'https://trends.google.com', path: '/trends/api/explore', cookie: 'NID=nid_trends.google.com_1', token: null },
      { origin: 'https://trends.google.com', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_trends.google.com_1', token: 'TIMESERIES_trends.google.com' },
    ]);
  });

  it('rotates across origins on RATE_LIMITED, preserves the working origin across queries, and validates origins option', async () => {
    expect(() => new TrendsClient({ origins: [] })).toThrow(RangeError);
    expect(() => new TrendsClient({ origins: ['https://trends.google.com', 'https://evil.example'] })).toThrow(RangeError);

    const trace: Array<{ method: string; origin: string; path: string; referer?: string; cookie?: string }> = [];
    const transport: Transport = async req => {
      const url = new URL(req.url);
      trace.push({
        method: req.method ?? 'GET',
        origin: url.origin,
        path: url.pathname,
        referer: req.headers.referer,
        cookie: req.headers.cookie,
      });
      if (req.method === 'HEAD') {
        return response('', 200, { 'set-cookie': `NID=nid_${url.hostname}; Path=/` });
      }
      if (url.pathname.endsWith('/api/explore')) {
        if (url.origin === 'https://trends.google.com') return response('', 429);
        return response(fx('explore-single-world.txt'));
      }
      if (url.pathname.endsWith('/widgetdata/multiline')) {
        if (url.origin === 'https://trends.google.co.uk') return response('', 429);
        return response(fx('multiline-single-custom.txt'));
      }
      throw new Error(`Unexpected ${req.url}`);
    };

    const client = new TrendsClient({
      transport,
      minIntervalMs: 0,
      sleep: async () => {},
      origins: [
        'https://trends.google.com',
        'https://trends.google.co.uk',
        'https://trends.google.ca',
      ],
    });

    const first = await client.query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 2 });
    expect(first.status).toBe('ok');
    expect(trace).toEqual([
      { method: 'HEAD', origin: 'https://trends.google.com', path: '/trends/', referer: undefined, cookie: undefined },
      { method: 'GET', origin: 'https://trends.google.com', path: '/trends/api/explore', referer: expect.stringMatching(/^https:\/\/trends\.google\.com\/trends\/explore\?/), cookie: 'NID=nid_trends.google.com' },
      { method: 'HEAD', origin: 'https://trends.google.co.uk', path: '/trends/', referer: undefined, cookie: undefined },
      { method: 'GET', origin: 'https://trends.google.co.uk', path: '/trends/api/explore', referer: expect.stringMatching(/^https:\/\/trends\.google\.co\.uk\/trends\/explore\?/), cookie: 'NID=nid_trends.google.co.uk' },
      { method: 'GET', origin: 'https://trends.google.co.uk', path: '/trends/api/widgetdata/multiline', referer: expect.stringMatching(/^https:\/\/trends\.google\.co\.uk\/trends\/explore\?/), cookie: 'NID=nid_trends.google.co.uk' },
      { method: 'HEAD', origin: 'https://trends.google.ca', path: '/trends/', referer: undefined, cookie: undefined },
      { method: 'GET', origin: 'https://trends.google.ca', path: '/trends/api/explore', referer: expect.stringMatching(/^https:\/\/trends\.google\.ca\/trends\/explore\?/), cookie: 'NID=nid_trends.google.ca' },
      { method: 'GET', origin: 'https://trends.google.ca', path: '/trends/api/widgetdata/multiline', referer: expect.stringMatching(/^https:\/\/trends\.google\.ca\/trends\/explore\?/), cookie: 'NID=nid_trends.google.ca' },
    ]);

    trace.length = 0;
    const second = await client.query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'], maxRetries: 0 });
    expect(second.status).toBe('ok');
    expect(trace.map(t => `${t.method} ${t.origin}${t.path}`)).toEqual([
      'HEAD https://trends.google.ca/trends/',
      'GET https://trends.google.ca/trends/api/explore',
      'GET https://trends.google.ca/trends/api/widgetdata/multiline',
    ]);
  });

  it('preserves meta.stopError and retryAfterSec on optional-widget 429 and halts batchTrends', async () => {
    const f = fixtureTransport();
    let calls = 0;
    const transport: Transport = async req => {
      calls++;
      if (new URL(req.url).pathname.endsWith('/relatedsearches')) {
        return response('', 429, { 'retry-after': '120' });
      }
      return f.transport(req);
    };
    const batch = await batchTrends([
      { queries: ['bitcoin'], dataTypes: ['interestOverTime', 'relatedQueries'], maxRetries: 0 },
      { queries: ['ethereum'], dataTypes: ['interestOverTime'], maxRetries: 0 },
    ], { transport, minIntervalMs: 0, sleep: async () => {} });

    expect(calls).toBe(4); // bootstrap + explore + multiline + relatedsearches; second item skipped
    expect(batch.results[0].status).toBe('partial');
    expect(batch.results[0].error).toBeUndefined();
    expect(batch.results[0].meta.stopError).toMatchObject({ code: 'RATE_LIMITED', retryAfterSec: 120 });
    expect(batch.results[1].status).toBe('error');
    expect(batch.results[1].error).toMatchObject({ code: 'RATE_LIMITED', retryAfterSec: 120 });
  });

  it('does not leave unhandled rejections when raceAbort receives an already-aborted signal', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      controller.abort(new Error('already cancelled'));
      const failingPromise = Promise.reject(new Error('transport boom'));
      await expect(raceAbort(failingPromise, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
