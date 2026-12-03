import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), agent: vi.fn(function(this: object) {}) }));
vi.mock('undici', () => ({ ProxyAgent: mocks.agent, fetch: mocks.fetch }));

import { createDefaultTransport } from '../src/transport.js';
import {
  ACTOR_PROXY_DEFAULTS,
  ApifyProxySession,
  STABLE_PROXY_COUNTRIES,
  actorProxyInput,
  createRotatingTransport,
  preferredProxyCountry,
  resolveActorProxySession,
} from '../src/actor-proxy.js';

afterEach(() => vi.clearAllMocks());

const request = { url: 'https://trends.google.com/trends/api/explore', headers: {}, timeoutMs: 1000 };

describe('Actor proxy wiring', () => {
  it('defaults to Apify automatic proxy and preserves an explicit proxy choice', () => {
    expect(actorProxyInput(undefined)).toEqual({
      useApifyProxy: true,
    });
    expect(ACTOR_PROXY_DEFAULTS).toEqual({ useApifyProxy: true });
    const custom = { useApifyProxy: true, apifyProxyGroups: ['DATACENTER'], apifyProxyCountry: 'GB' };
    expect(actorProxyInput(custom)).toBe(custom);
  });

  it('clears Session cookies on HTTP 429 so retries over rotated IPs do not leak tainted cookies', async () => {
    const { RateLimiter, Session } = await import('../src/transport.js');
    const seenCookies: (string | undefined)[] = [];
    let attempt = 0;
    const session = new Session(async req => {
      seenCookies.push(req.headers.cookie);
      attempt += 1;
      if (attempt === 1) {
        return { status: 200, headers: { 'set-cookie': 'NID=tainted_cookie_1; Path=/; Domain=trends.google.com' }, body: 'ok' };
      }
      if (attempt === 2) {
        return { status: 429, headers: {}, body: 'rate limited' };
      }
      return { status: 200, headers: {}, body: 'recovered' };
    }, new RateLimiter({ minIntervalMs: 0, sleep: async () => {} }));

    await session.request(request);
    await expect(session.request(request)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await session.request(request);

    expect(seenCookies[0]).toBeUndefined();
    expect(seenCookies[1]).toContain('NID=tainted_cookie_1');
    expect(seenCookies[2]).toBeUndefined();
  });

  it('rotates the proxy session id without mutating process.env', async () => {
    const before = { ...process.env };
    const ids: string[] = [];
    const provider = {
      newUrl: vi.fn(async (id?: string | number) => {
        ids.push(String(id));
        return `http://user:secret@proxy.example:8000?session=${id}`;
      }),
    };
    const session = new ApifyProxySession(provider, counter => `gtfa_test_${counter}`);
    await session.rotate();
    await session.rotate();

    expect(ids).toEqual(['gtfa_test_1', 'gtfa_test_2']);
    expect(session.currentUrl).toContain('session=gtfa_test_2');
    expect(process.env).toEqual(before);
    expect(process.env.https_proxy).toBe(before.https_proxy);
  });

  it('rotates and rebuilds the existing transport on HTTP 429', async () => {
    const provider = {
      newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`),
    };
    const session = new ApifyProxySession(provider, counter => `gtfa_${counter}`);
    await session.rotate();

    mocks.fetch
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const reasons: string[] = [];
    const urls: string[] = [];
    const transport = createRotatingTransport(session, {
      createTransport: url => { urls.push(url); return createDefaultTransport({ HTTPS_PROXY: url }); },
      onRotate: reason => reasons.push(reason),
    });

    expect((await transport(request)).status).toBe(429);
    expect(reasons).toEqual(['rate_limited']);
    expect(provider.newUrl).toHaveBeenCalledTimes(2);
    expect(urls.at(-1)).toContain('session=gtfa_2');
    expect(mocks.agent).toHaveBeenCalledTimes(2);

    expect((await transport(request)).status).toBe(200);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('rotates on a CAPTCHA challenge without changing the returned response', async () => {
    const provider = { newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`) };
    const session = new ApifyProxySession(provider, counter => `gtfa_${counter}`);
    await session.rotate();

    mocks.fetch.mockResolvedValueOnce(new Response('<html>unusual traffic captcha</html>', { status: 200 }));
    const reasons: string[] = [];
    const transport = createRotatingTransport(session, {
      createTransport: url => createDefaultTransport({ HTTPS_PROXY: url }),
      onRotate: reason => reasons.push(reason),
    });

    const response = await transport(request);
    expect(response.status).toBe(200);
    expect(response.body).toContain('captcha');
    expect(reasons).toEqual(['challenge']);
    expect(provider.newUrl).toHaveBeenCalledTimes(2);
  });

  it('rotates after a failed proxy connection and rethrows for the caller to retry', async () => {
    const provider = { newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`) };
    const session = new ApifyProxySession(provider, counter => `gtfa_${counter}`);
    await session.rotate();
    const reasons: string[] = [];
    let calls = 0;
    const transport = createRotatingTransport(session, {
      createTransport: () => async () => {
        calls += 1;
        if (calls === 1) throw new TypeError('fetch failed');
        return { status: 200, headers: {}, body: 'ok' };
      },
      onRotate: reason => reasons.push(reason),
    });
    await expect(transport(request)).rejects.toThrow('fetch failed');
    expect(reasons).toEqual(['network']);
    expect(provider.newUrl).toHaveBeenCalledTimes(2);
    expect((await transport(request)).status).toBe(200);
  });

  it('falls back from unavailable RESIDENTIAL proxy to default Apify proxy, then direct egress', async () => {
    const warnings: string[] = [];
    const autoProvider = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?session=${id}`) };

    const requested = await resolveActorProxySession(undefined, {
      isAtHome: true,
      createProxyConfiguration: vi.fn(async () => autoProvider),
    });
    expect(requested.mode).toBe('requested');
    expect(requested.rotatePerRequest).toBe(true);
    expect(requested.session?.currentTierLabel).toBe('auto-global');
    expect(requested.session?.currentUrl).toContain('session=');

    const fallbackAuto = await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }, {
      isAtHome: true,
      onFallback: msg => warnings.push(msg),
      createProxyConfiguration: vi.fn(async cfg => {
        if (Array.isArray(cfg.apifyProxyGroups)) throw new Error('RESIDENTIAL group unavailable');
        return autoProvider;
      }),
    });
    expect(fallbackAuto.mode).toBe('fallback-auto-proxy');
    expect(fallbackAuto.rotatePerRequest).toBe(true);
    expect(fallbackAuto.session?.currentTierLabel).toBe('auto-global');
    expect(fallbackAuto.session?.currentUrl).toContain('session=');
    expect(warnings.at(-1)).toContain('falling back to default Apify proxy');

    const fallbackDirect = await resolveActorProxySession(undefined, {
      isAtHome: true,
      onFallback: msg => warnings.push(msg),
      createProxyConfiguration: vi.fn(async () => { throw new Error('no proxy quota'); }),
    });
    expect(fallbackDirect.mode).toBe('direct-fallback');
    expect(fallbackDirect.rotatePerRequest).toBe(false);
    expect(fallbackDirect.session).toBeNull();
    expect(warnings.at(-1)).toContain('falling back to direct egress');

    const disabled = await resolveActorProxySession({ useApifyProxy: false }, {
      isAtHome: true,
      createProxyConfiguration: vi.fn(),
    });
    expect(disabled.mode).toBe('disabled');
    expect(disabled.rotatePerRequest).toBe(false);
    expect(disabled.session).toBeNull();

    const customOk = await resolveActorProxySession({ proxyUrls: ['http://custom:8080'] }, {
      isAtHome: false,
      createProxyConfiguration: vi.fn(async () => ({ newUrl: async () => 'http://custom:8080' })),
    });
    expect(customOk.mode).toBe('requested');
    expect(customOk.rotatePerRequest).toBe(false);

    await expect(resolveActorProxySession({ proxyUrls: ['http://custom:8080'] }, {
      isAtHome: true,
      createProxyConfiguration: vi.fn(async () => { throw new Error('bad custom proxy'); }),
    })).rejects.toThrow('bad custom proxy');
  });

  it('prefers auto-global by default with geo-aware failover tiers and preserves explicit country/groups', async () => {
    for (const country of STABLE_PROXY_COUNTRIES) {
      expect(preferredProxyCountry(country)).toBe(country);
    }
    expect(preferredProxyCountry('WORLDWIDE')).toBe('US');
    expect(preferredProxyCountry('')).toBe('US');
    expect(preferredProxyCountry('SG')).toBe('US');
    expect(preferredProxyCountry('gb-eng')).toBe('GB');

    const configs: Record<string, unknown>[] = [];
    const provider = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?session=${id}`) };
    const matched = await resolveActorProxySession(undefined, {
      isAtHome: true,
      geo: 'DE',
      createProxyConfiguration: vi.fn(async cfg => { configs.push(cfg); return provider; }),
    });
    expect(matched.mode).toBe('requested');
    expect(matched.session?.currentTierLabel).toBe('auto-global');
    expect(configs).toEqual([{ useApifyProxy: true }]);

    // Explicit apifyProxyCountry is preserved untouched on Tier 1.
    const explicitConfigs: Record<string, unknown>[] = [];
    await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'JP' }, {
      isAtHome: true,
      geo: 'US',
      createProxyConfiguration: vi.fn(async cfg => { explicitConfigs.push(cfg); return provider; }),
    });
    expect(explicitConfigs[0]).toEqual({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'JP' });

    // Legacy explicit RESIDENTIAL without country starts with geo-matched RESIDENTIAL and falls back to auto-global.
    const fallbackSteps: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const resFallback = await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }, {
      isAtHome: true,
      geo: 'IN',
      onFallback: msg => warnings.push(msg),
      createProxyConfiguration: vi.fn(async cfg => {
        fallbackSteps.push(cfg);
        if (cfg.apifyProxyCountry) throw new Error('country proxy unavailable');
        return provider;
      }),
    });
    expect(resFallback.mode).toBe('fallback-auto-proxy');
    expect(resFallback.session?.currentTierLabel).toBe('auto-global');
    expect(fallbackSteps).toEqual([
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'IN' },
      { useApifyProxy: true },
    ]);
    expect(warnings.at(-1)).toContain('auto-global');
  });

  it('rotates per request across HEAD, explore, multiline, and comparedgeo and closes replaced transports', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const provider = {
      newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`),
    };
    const proxySession = new ApifyProxySession(provider, counter => `gtfa_seq_${counter}`);
    await proxySession.rotate();

    const closedUrls: string[] = [];
    const seen: Array<{ session: string; method: string; path: string }> = [];
    const rotateEvents: Array<{ reason: string; path: string; tier: string }> = [];
    const transport = createRotatingTransport(proxySession, {
      rotatePerRequest: true,
      onRotate: (reason, info) => rotateEvents.push({ reason, ...info }),
      createTransport: proxyUrl => {
        const fn = (async req => {
          const path = new URL(req.url).pathname;
          const session = new URL(proxyUrl).searchParams.get('session') ?? '';
          seen.push({ session, method: req.method ?? 'GET', path });
          if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=nid_ok; Path=/' }, body: '' };
          if (path.endsWith('/api/explore')) return { status: 200, headers: {}, body: fx('explore-single-world.txt') };
          if (path.endsWith('/multiline')) return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
          if (path.endsWith('/comparedgeo')) return { status: 200, headers: {}, body: fx('comparedgeo-country-world.txt') };
          throw new Error(`Unexpected ${req.url}`);
        }) as ReturnType<typeof createDefaultTransport>;
        fn.close = async () => { closedUrls.push(proxyUrl); };
        return fn;
      },
    });

    const result = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {} })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime', 'interestBySubregion'] });
    expect(result.status).toBe('ok');
    expect(seen).toEqual([
      { session: 'gtfa_seq_1', method: 'HEAD', path: '/trends/' },
      { session: 'gtfa_seq_2', method: 'GET', path: '/trends/api/explore' },
      { session: 'gtfa_seq_3', method: 'GET', path: '/trends/api/widgetdata/comparedgeo' },
      { session: 'gtfa_seq_4', method: 'GET', path: '/trends/api/widgetdata/multiline' },
    ]);
    expect(closedUrls).toHaveLength(3);
    expect(rotateEvents.map(e => [e.reason, e.path])).toEqual([
      ['per_request', '/trends/api/explore'],
      ['per_request', '/trends/api/widgetdata/comparedgeo'],
      ['per_request', '/trends/api/widgetdata/multiline'],
    ]);
  });

  it('switches proxy tiers after 2 consecutive 429s for both default auto and legacy RESIDENTIAL inputs', async () => {
    const createdConfigs: Record<string, unknown>[] = [];
    const makeProvider = (tag: string) => ({
      newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=${tag}&session=${id}`),
    });

    const resolvedDefault = await resolveActorProxySession(undefined, {
      isAtHome: true,
      geo: 'US',
      createProxyConfiguration: async cfg => {
        createdConfigs.push(cfg);
        const groups = Array.isArray(cfg.apifyProxyGroups) ? cfg.apifyProxyGroups : [];
        if (groups.includes('RESIDENTIAL')) return makeProvider('residential-global');
        if (cfg.apifyProxyCountry === 'US') return makeProvider('auto-us');
        return makeProvider('auto-global');
      },
    });
    expect(resolvedDefault.session?.currentTierLabel).toBe('auto-global');
    const switches: Array<{ from: string; to: string; path: string; reason: string }> = [];
    const closed: string[] = [];
    const transportDefault = createRotatingTransport(resolvedDefault.session!, {
      onTierSwitch: info => switches.push(info),
      createTransport: url => {
        const tier = new URL(url).searchParams.get('tier')!;
        const fn = (async () => {
          if (tier === 'auto-global' || tier === 'auto-us') return { status: 429, headers: {}, body: '429' };
          return { status: 200, headers: {}, body: 'ok' };
        }) as ReturnType<typeof createDefaultTransport>;
        fn.close = async () => { closed.push(tier); };
        return fn;
      },
    });

    // 2 consecutive 429s on auto-global -> switches to auto-us; 2 on auto-us -> switches to residential-global.
    expect((await transportDefault(request)).status).toBe(429);
    expect(resolvedDefault.session?.currentTierLabel).toBe('auto-global');
    expect((await transportDefault(request)).status).toBe(429);
    expect(resolvedDefault.session?.currentTierLabel).toBe('auto-us');
    expect((await transportDefault(request)).status).toBe(429);
    expect(resolvedDefault.session?.currentTierLabel).toBe('auto-us');
    expect((await transportDefault(request)).status).toBe(429);
    expect(resolvedDefault.session?.currentTierLabel).toBe('residential-global');
    expect((await transportDefault(request)).status).toBe(200);
    expect(switches).toEqual([
      { from: 'auto-global', to: 'auto-us', path: '/trends/api/explore', reason: 'rate_limited' },
      { from: 'auto-us', to: 'residential-global', path: '/trends/api/explore', reason: 'rate_limited' },
    ]);
    expect(closed).toEqual(['auto-global', 'auto-global', 'auto-us', 'auto-us']);

    // Legacy explicit RESIDENTIAL fails over to auto-global after 2 consecutive 429s.
    const resolvedLegacy = await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }, {
      isAtHome: true,
      geo: 'US',
      createProxyConfiguration: async cfg => {
        const groups = Array.isArray(cfg.apifyProxyGroups) ? cfg.apifyProxyGroups : [];
        if (groups.includes('RESIDENTIAL')) return makeProvider('residential-us');
        return makeProvider('auto-global');
      },
    });
    expect(resolvedLegacy.session?.currentTierLabel).toBe('residential-us');
    const legacyTransport = createRotatingTransport(resolvedLegacy.session!, {
      createTransport: url => async () => {
        const tier = new URL(url).searchParams.get('tier');
        return tier === 'residential-us'
          ? { status: 429, headers: {}, body: '429' }
          : { status: 200, headers: {}, body: 'ok' };
      },
    });
    expect((await legacyTransport(request)).status).toBe(429);
    expect(resolvedLegacy.session?.currentTierLabel).toBe('residential-us');
    expect((await legacyTransport(request)).status).toBe(429);
    expect(resolvedLegacy.session?.currentTierLabel).toBe('auto-global');
    expect((await legacyTransport(request)).status).toBe(200);
  });

  it('preserves NID + token on first rotated widget 429 retry, then resets and re-explores on second retry', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const { RateLimiter } = await import('../src/transport.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const provider = {
      newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`),
    };
    const proxySession = new ApifyProxySession(provider, counter => `gtfa_${counter}`);
    await proxySession.rotate();

    let headCalls = 0;
    let exploreCalls = 0;
    const seen: Array<{ session: string; path: string; cookie: string | undefined; token: string | null }> = [];
    const transport = createRotatingTransport(proxySession, {
      rotatePerRequest: true,
      createTransport: proxyUrl => async req => {
        const url = new URL(req.url);
        const session = new URL(proxyUrl).searchParams.get('session') ?? '';
        seen.push({ session, path: url.pathname, cookie: req.headers.cookie, token: url.searchParams.get('token') });
        if (req.method === 'HEAD') {
          headCalls += 1;
          return { status: 200, headers: { 'set-cookie': `NID=nid_${headCalls}; Path=/` }, body: '' };
        }
        if (url.pathname.endsWith('/api/explore')) {
          exploreCalls += 1;
          const doc = JSON.parse(fx('explore-single-world.txt').replace(/^\)\]\}'[,]?\s*/, ''));
          for (const w of doc.widgets) w.token = `${w.id}_TOK_${exploreCalls}`;
          return { status: 200, headers: {}, body: ")]}'\n" + JSON.stringify(doc) };
        }
        if (url.pathname.endsWith('/multiline')) {
          // First 2 multiline attempts return 429; 3rd attempt (after Retry #2 re-explore) succeeds.
          if (seen.filter(s => s.path.endsWith('/multiline')).length <= 2) {
            return { status: 429, headers: { 'retry-after': '120' }, body: 'rate limited' };
          }
          return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
        }
        throw new Error(`Unexpected ${req.url}`);
      },
    });

    let now = 0;
    const sleeps: number[] = [];
    const limiter = new RateLimiter({ minIntervalMs: 0, now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; } });
    const result = await new TrendsClient({ transport, limiter, defaultMaxRetries: 4 })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });

    expect(result.status).toBe('ok');
    expect(headCalls).toBe(2);
    expect(exploreCalls).toBe(2);
    expect(sleeps).toEqual([300, 600]);
    expect(seen).toEqual([
      { session: 'gtfa_1', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_2', path: '/trends/api/explore', cookie: 'NID=nid_1', token: null },
      // Initial widget attempt on session 3 -> 429 (rotated to session 4)
      { session: 'gtfa_3', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_1', token: 'TIMESERIES_TOK_1' },
      // Retry #1 on session 4: reuses NID=nid_1 + TIMESERIES_TOK_1 without re-explore -> 429 (rotated to session 5)
      { session: 'gtfa_4', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_1', token: 'TIMESERIES_TOK_1' },
      // Retry #2: resets session, re-bootstraps NID=nid_2 on session 5, re-explores TOK_2 on session 6, multiline succeeds on session 7
      { session: 'gtfa_5', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_6', path: '/trends/api/explore', cookie: 'NID=nid_2', token: null },
      { session: 'gtfa_7', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_2', token: 'TIMESERIES_TOK_2' },
    ]);
  });

  it('treats widget HTTP 401 as retryable, resets session, re-explores, and succeeds', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const provider = {
      newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`),
    };
    const proxySession = new ApifyProxySession(provider, counter => `gtfa_${counter}`);
    await proxySession.rotate();

    let headCalls = 0;
    let exploreCalls = 0;
    const seen: Array<{ path: string; cookie: string | undefined; token: string | null }> = [];
    const transport = createRotatingTransport(proxySession, {
      rotatePerRequest: true,
      createTransport: () => async req => {
        const url = new URL(req.url);
        seen.push({ path: url.pathname, cookie: req.headers.cookie, token: url.searchParams.get('token') });
        if (req.method === 'HEAD') {
          headCalls += 1;
          return { status: 200, headers: { 'set-cookie': `NID=nid_401_${headCalls}; Path=/` }, body: '' };
        }
        if (url.pathname.endsWith('/api/explore')) {
          exploreCalls += 1;
          const doc = JSON.parse(fx('explore-single-world.txt').replace(/^\)\]\}'[,]?\s*/, ''));
          for (const w of doc.widgets) w.token = `${w.id}_T${exploreCalls}`;
          return { status: 200, headers: {}, body: ")]}'\n" + JSON.stringify(doc) };
        }
        if (url.pathname.endsWith('/multiline')) {
          if (url.searchParams.get('token') === 'TIMESERIES_T1') return { status: 401, headers: {}, body: 'unauthorized' };
          return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
        }
        throw new Error(`Unexpected ${req.url}`);
      },
    });

    const result = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {}, defaultMaxRetries: 2 })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });

    expect(result.status).toBe('ok');
    expect(headCalls).toBe(2);
    expect(exploreCalls).toBe(2);
    expect(seen).toEqual([
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_401_1', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_401_1', token: 'TIMESERIES_T1' },
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_401_2', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_401_2', token: 'TIMESERIES_T2' },
    ]);
  });

  it('re-explores instead of reusing a stale token when reExplore fails with rotated 429 after widget 401', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const provider = {
      newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`),
    };
    const proxySession = new ApifyProxySession(provider, counter => `gtfa_${counter}`);
    await proxySession.rotate();

    let headCalls = 0;
    let exploreCalls = 0;
    const seen: Array<{ path: string; cookie: string | undefined; token: string | null }> = [];
    const transport = createRotatingTransport(proxySession, {
      rotatePerRequest: true,
      createTransport: () => async req => {
        const url = new URL(req.url);
        seen.push({ path: url.pathname, cookie: req.headers.cookie, token: url.searchParams.get('token') });
        if (req.method === 'HEAD') {
          headCalls += 1;
          return { status: 200, headers: { 'set-cookie': `NID=nid_r${headCalls}; Path=/` }, body: '' };
        }
        if (url.pathname.endsWith('/api/explore')) {
          exploreCalls += 1;
          // Retry #1's reExplore fails on /api/explore with a rotated 429.
          if (exploreCalls === 2) return { status: 429, headers: {}, body: 'rate limited' };
          const doc = JSON.parse(fx('explore-single-world.txt').replace(/^\)\]\}'[,]?\s*/, ''));
          for (const w of doc.widgets) w.token = `${w.id}_FRESH_${exploreCalls}`;
          return { status: 200, headers: {}, body: ")]}'\n" + JSON.stringify(doc) };
        }
        if (url.pathname.endsWith('/multiline')) {
          if (url.searchParams.get('token') === 'TIMESERIES_FRESH_1') return { status: 401, headers: {}, body: 'unauthorized' };
          return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
        }
        throw new Error(`Unexpected ${req.url}`);
      },
    });

    const result = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {}, defaultMaxRetries: 4 })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });

    expect(result.status).toBe('ok');
    expect(seen).toEqual([
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_r1', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_r1', token: 'TIMESERIES_FRESH_1' },
      // Retry #1 reExplore: re-bootstraps nid_r2, /api/explore gets rotated 429 (clears cookies)
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_r2', token: null },
      // Retry #2 must NOT reuse nid_r1/TIMESERIES_FRESH_1; it re-bootstraps nid_r3 & re-explores TIMESERIES_FRESH_3
      { path: '/trends/', cookie: undefined, token: null },
      { path: '/trends/api/explore', cookie: 'NID=nid_r3', token: null },
      { path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_r3', token: 'TIMESERIES_FRESH_3' },
    ]);
  });

  it('does not penalize a brand-new rotated IP with a 60s wait and preserves Retry #1 widget optimization', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const { RateLimiter } = await import('../src/transport.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const provider = {
      newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`),
    };
    const proxySession = new ApifyProxySession(provider, counter => `gtfa_${counter}`);
    await proxySession.rotate();

    const seen: Array<{ proxy: string; path: string; cookie: string | undefined }> = [];
    const transport = createRotatingTransport(proxySession, {
      createTransport: proxyUrl => async req => {
        const path = new URL(req.url).pathname;
        seen.push({ proxy: proxyUrl, path, cookie: req.headers.cookie });
        if (proxyUrl.includes('session=gtfa_1')) {
          if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=nid_ip1; Path=/' }, body: '' };
          return { status: 429, headers: { 'retry-after': '120' }, body: 'rate limited' };
        }
        if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=nid_ip2; Path=/' }, body: '' };
        if (path.endsWith('/api/explore')) return { status: 200, headers: {}, body: fx('explore-single-world.txt') };
        if (path.endsWith('/multiline')) return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
        throw new Error(`Unexpected ${req.url}`);
      },
    });

    let now = 0;
    const sleeps: number[] = [];
    const limiter = new RateLimiter({
      minIntervalMs: 1000,
      now: () => now,
      sleep: async ms => { sleeps.push(ms); now += ms; },
    });
    const result = await new TrendsClient({ transport, limiter, defaultMaxRetries: 2 })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });

    expect(result.status).toBe('ok');
    expect(sleeps.every(ms => ms <= 1500)).toBe(true);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThan(5000);
    expect(seen).toEqual([
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_1', path: '/trends/', cookie: undefined },
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_1', path: '/trends/api/explore', cookie: 'NID=nid_ip1' },
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_2', path: '/trends/', cookie: undefined },
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_2', path: '/trends/api/explore', cookie: 'NID=nid_ip2' },
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_2', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_ip2' },
    ]);
  });

  it('closes the underlying ProxyAgent when transport.close() is called', async () => {
    const close = vi.fn(async () => {});
    mocks.agent.mockImplementationOnce(function (this: { close?: () => Promise<void> }) {
      this.close = close;
    });
    const transport = createDefaultTransport({ HTTPS_PROXY: 'http://proxy.example:8000' });
    await transport.close?.();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
