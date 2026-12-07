import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), agent: vi.fn(function(this: object) {}) }));
vi.mock('undici', () => ({ ProxyAgent: mocks.agent, fetch: mocks.fetch }));

import { TRENDS_ORIGINS } from '../src/core.js';
import { createDefaultTransport } from '../src/transport.js';
import {
  ACTOR_PROXY_DEFAULTS,
  ApifyProxySession,
  STABLE_PROXY_COUNTRIES,
  actorProxyInput,
  buildActorOrigins,
  buildApifyProxyTiers,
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
    expect(ACTOR_PROXY_DEFAULTS).toEqual({
      useApifyProxy: true,
    });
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
    expect(requested.rotatePerRequest).toBe(false);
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
    expect(fallbackAuto.rotatePerRequest).toBe(false);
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

  it('prefers hybrid datacenter/residential failover by default and preserves explicit country/groups', async () => {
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

    // Default hybrid failover for geo=US: auto-global -> auto-us -> residential-us (omits remainingCleanResidentialTiers).
    const defaultHybridSteps: Record<string, unknown>[] = [];
    const defaultHybrid = await resolveActorProxySession(undefined, {
      isAtHome: true,
      geo: 'US',
      createProxyConfiguration: vi.fn(async cfg => {
        defaultHybridSteps.push(cfg);
        if (Array.isArray(cfg.apifyProxyGroups) && cfg.apifyProxyCountry === 'US') return provider;
        throw new Error('tier unavailable');
      }),
    });
    expect(defaultHybrid.session?.currentTierLabel).toBe('residential-us');
    expect(defaultHybridSteps).toEqual([
      { useApifyProxy: true },
      { useApifyProxy: true, apifyProxyCountry: 'US' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'US' },
    ]);

    // Explicit RESIDENTIAL inserts auto-global immediately after the first two residential tiers (index 2).
    const resSteps: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const resFallback = await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }, {
      isAtHome: true,
      geo: 'US',
      onFallback: msg => warnings.push(msg),
      createProxyConfiguration: vi.fn(async cfg => {
        resSteps.push(cfg);
        if (Array.isArray(cfg.apifyProxyGroups) && !cfg.apifyProxyCountry) return provider;
        throw new Error('tier unavailable');
      }),
    });
    expect(resFallback.session?.currentTierLabel).toBe('residential-global');
    expect(resSteps).toEqual([
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'US' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'CA' },
      { useApifyProxy: true },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'GB' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'AU' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'JP' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'IN' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
    ]);

    // Explicit non-RESIDENTIAL config tries requested -> auto-global -> residential-<preferred> -> residential-ca -> residential-global.
    const customGroupSteps: Record<string, unknown>[] = [];
    const customResolved = await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['DATACENTER'], apifyProxyCountry: 'GB' }, {
      isAtHome: true,
      geo: 'DE',
      createProxyConfiguration: vi.fn(async cfg => {
        customGroupSteps.push(cfg);
        if (Array.isArray(cfg.apifyProxyGroups) && !cfg.apifyProxyCountry) return provider;
        throw new Error('group unavailable');
      }),
    });
    expect(customResolved.session?.currentTierLabel).toBe('residential-global');
    expect(customGroupSteps).toEqual([
      { useApifyProxy: true, apifyProxyGroups: ['DATACENTER'], apifyProxyCountry: 'GB' },
      { useApifyProxy: true },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'DE' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'CA' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
    ]);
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
          const method = req.method ?? 'GET';
          const session = new URL(proxyUrl).searchParams.get('session') ?? '';
          seen.push({ session, method, path });
          if (method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=nid_ok; Path=/' }, body: '' };
          if (path.endsWith('/api/explore')) return { status: 200, headers: {}, body: fx('explore-single-world.txt') };
          if (path.endsWith('/multiline')) return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
          if (path.endsWith('/comparedgeo')) return { status: 200, headers: {}, body: fx('comparedgeo-country-world.txt') };
          throw new Error(`Unexpected ${req.url}`);
        }) as ReturnType<typeof createDefaultTransport>;
        fn.close = async () => { closedUrls.push(proxyUrl); };
        return fn;
      },
    });

    const client = new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {} });
    const first = await client.query({ queries: ['bitcoin'], dataTypes: ['interestOverTime', 'interestBySubregion'] });
    expect(first.status).toBe('ok');
    expect(seen).toEqual([
      { session: 'gtfa_seq_1', method: 'HEAD', path: '/trends/' },
      { session: 'gtfa_seq_2', method: 'GET', path: '/trends/api/explore' },
      { session: 'gtfa_seq_3', method: 'GET', path: '/trends/api/widgetdata/multiline' },
      { session: 'gtfa_seq_4', method: 'GET', path: '/trends/api/widgetdata/comparedgeo' },
    ]);
    expect(closedUrls).toHaveLength(3);
    expect(rotateEvents.map(e => [e.reason, e.path])).toEqual([
      ['per_request', '/trends/api/explore'],
      ['per_request', '/trends/api/widgetdata/multiline'],
      ['per_request', '/trends/api/widgetdata/comparedgeo'],
    ]);
  });

  it('keeps one sticky proxy session across HEAD, explore, multiline, and comparedgeo when rotatePerRequest is false and rotates only on error', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const provider = {
      newUrl: vi.fn(async (id?: string | number) => `http://user:secret@proxy.example:8000?session=${id}`),
    };
    const resolved = await resolveActorProxySession(undefined, {
      isAtHome: true,
      createProxyConfiguration: async () => provider,
    });
    expect(resolved.rotatePerRequest).toBe(false);

    const stickySession = new ApifyProxySession(provider, counter => `gtfa_sticky_${counter}`);
    await stickySession.rotate();
    provider.newUrl.mockClear();

    const seen: Array<{ session: string; method: string; path: string }> = [];
    const rotateEvents: Array<{ reason: string; host?: string; path: string; tier: string }> = [];
    let failFirstMultiline = true;
    const transport = createRotatingTransport(stickySession, {
      rotatePerRequest: resolved.rotatePerRequest,
      onRotate: (reason, info) => rotateEvents.push({ reason, ...info }),
      createTransport: proxyUrl => async req => {
        const path = new URL(req.url).pathname;
        const method = req.method ?? 'GET';
        const session = new URL(proxyUrl).searchParams.get('session') ?? '';
        seen.push({ session, method, path });
        if (method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=nid_sticky; Path=/' }, body: '' };
        if (path.endsWith('/api/explore')) return { status: 200, headers: {}, body: fx('explore-single-world.txt') };
        if (path.endsWith('/multiline')) {
          if (failFirstMultiline) {
            failFirstMultiline = false;
            return { status: 429, headers: {}, body: 'rate limited' };
          }
          return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
        }
        if (path.endsWith('/comparedgeo')) return { status: 200, headers: {}, body: fx('comparedgeo-country-world.txt') };
        throw new Error(`Unexpected ${req.url}`);
      },
    });

    const client = new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {}, defaultMaxRetries: 2 });
    const result = await client.query({ queries: ['bitcoin'], dataTypes: ['interestOverTime', 'interestBySubregion'] });
    expect(result.status).toBe('ok');
    expect(seen).toEqual([
      { session: 'gtfa_sticky_1', method: 'HEAD', path: '/trends/' },
      { session: 'gtfa_sticky_1', method: 'GET', path: '/trends/api/explore' },
      { session: 'gtfa_sticky_1', method: 'GET', path: '/trends/api/widgetdata/multiline' },
      // Error rotated to gtfa_sticky_2, which then stayed sticky for re-bootstrap + re-explore + multiline + comparedgeo.
      { session: 'gtfa_sticky_2', method: 'HEAD', path: '/trends/' },
      { session: 'gtfa_sticky_2', method: 'GET', path: '/trends/api/explore' },
      { session: 'gtfa_sticky_2', method: 'GET', path: '/trends/api/widgetdata/multiline' },
      { session: 'gtfa_sticky_2', method: 'GET', path: '/trends/api/widgetdata/comparedgeo' },
    ]);
    expect(provider.newUrl).toHaveBeenCalledTimes(1);
    expect(rotateEvents).toEqual([
      { reason: 'rate_limited', host: 'trends.google.com', path: '/trends/api/widgetdata/multiline', tier: 'default' },
    ]);
  });

  it('applies tiered failover thresholds (auto-global: 5, auto-country: 3, residential: 2) across default tiers and skips HEAD/explore 200 resets', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const { RateLimiter } = await import('../src/transport.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const makeProvider = (tag: string) => ({
      newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=${tag}&session=${id}`),
    });

    const resolved = await resolveActorProxySession(undefined, {
      isAtHome: true,
      geo: 'US',
      createProxyConfiguration: async cfg => {
        const groups = Array.isArray(cfg.apifyProxyGroups) ? cfg.apifyProxyGroups : [];
        if (groups.includes('RESIDENTIAL')) {
          return makeProvider(typeof cfg.apifyProxyCountry === 'string' ? `residential-${cfg.apifyProxyCountry.toLowerCase()}` : 'residential-global');
        }
        return makeProvider(typeof cfg.apifyProxyCountry === 'string' ? `auto-${cfg.apifyProxyCountry.toLowerCase()}` : 'auto-global');
      },
    });
    expect(resolved.session?.currentTierLabel).toBe('auto-global');
    expect(resolved.rotatePerRequest).toBe(false);

    const switches: Array<{ from: string; to: string; host?: string; path: string; reason: string }> = [];
    const seen: Array<{ tier: string; session: string; path: string }> = [];
    const transport = createRotatingTransport(resolved.session!, {
      rotatePerRequest: resolved.rotatePerRequest,
      onTierSwitch: info => switches.push(info),
      createTransport: url => async req => {
        const parsed = new URL(url);
        const tier = parsed.searchParams.get('tier')!;
        const session = parsed.searchParams.get('session')!;
        const path = new URL(req.url).pathname;
        seen.push({ tier, session, path });
        if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': `NID=nid_${session}; Path=/` }, body: '' };
        if (path.endsWith('/api/explore')) return { status: 200, headers: {}, body: fx('explore-single-world.txt') };
        if (path.endsWith('/multiline')) {
          if (tier !== 'residential-us') return { status: 429, headers: {}, body: '429' };
          return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
        }
        throw new Error(`Unexpected ${req.url}`);
      },
    });

    const limiter = new RateLimiter({ minIntervalMs: 0, sleep: async () => {} });
    const result = await new TrendsClient({ transport, limiter, defaultMaxRetries: 4, rotatedMaxRetries: 15 })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });

    expect(result.status).toBe('ok');
    expect(resolved.session?.currentTierLabel).toBe('residential-us');
    expect(switches).toEqual([
      { from: 'auto-global', to: 'auto-us', host: 'trends.google.fr', path: '/trends/api/widgetdata/multiline', reason: 'rate_limited' },
      { from: 'auto-us', to: 'residential-us', host: 'trends.google.es', path: '/trends/api/widgetdata/multiline', reason: 'rate_limited' },
    ]);
    const multilineSeen = seen.filter(s => s.path.endsWith('/multiline'));
    expect(multilineSeen.map(s => s.tier)).toEqual([
      'auto-global', 'auto-global', 'auto-global', 'auto-global', 'auto-global', // threshold 5
      'auto-us', 'auto-us', 'auto-us',                                         // threshold 3
      'residential-us',                                                        // succeeds
    ]);
    expect(seen.some(s => s.tier === 'residential-global' || s.tier === 'residential-ca' || s.tier === 'residential-gb' || s.tier === 'residential-au')).toBe(false);
    // Every widget failure rotated to a distinct proxy session ID, while HEAD/explore/multiline within each attempt shared one sticky session.
    expect(new Set(multilineSeen.map(s => s.session)).size).toBe(multilineSeen.length);

    // Explicit RESIDENTIAL fails over after 2 failures per clean residential country tier (auto-global threshold 5 if reached).
    const explicitRes = await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }, {
      isAtHome: true,
      geo: 'US',
      createProxyConfiguration: async cfg => {
        const groups = Array.isArray(cfg.apifyProxyGroups) ? cfg.apifyProxyGroups : [];
        return makeProvider(groups.includes('RESIDENTIAL') ? `residential-${String(cfg.apifyProxyCountry ?? 'global').toLowerCase()}` : 'auto-global');
      },
    });
    const resSwitches: string[] = [];
    const resTransport = createRotatingTransport(explicitRes.session!, {
      rotatePerRequest: explicitRes.rotatePerRequest,
      onTierSwitch: info => resSwitches.push(info.to),
      createTransport: url => async () => ({
        status: new URL(url).searchParams.get('tier') === 'auto-global' ? 200 : 429,
        headers: {},
        body: 'ok',
      }),
    });
    expect((await resTransport(request)).status).toBe(429);
    expect((await resTransport(request)).status).toBe(429);
    expect((await resTransport(request)).status).toBe(429);
    expect((await resTransport(request)).status).toBe(429);
    expect((await resTransport(request)).status).toBe(200);
    expect(resSwitches).toEqual(['residential-ca', 'auto-global']);
  });

  it('always resets session, re-bootstraps, and re-explores on every rotated widget 429 retry and caps rotated backoff at 1500ms', async () => {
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
      rotatePerRequest: false,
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
          // Initial + 6 retries fail 429; Retry #6 succeeds.
          if (seen.filter(s => s.path.endsWith('/multiline')).length <= 6) {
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
    const result = await new TrendsClient({ transport, limiter, defaultMaxRetries: 4, rotatedMaxRetries: 15 })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });

    expect(result.status).toBe('ok');
    expect(headCalls).toBe(7);
    expect(exploreCalls).toBe(7);
    expect(sleeps).toEqual([300, 600, 900, 1200, 1500, 1500]);
    expect(seen).toEqual([
      { session: 'gtfa_1', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_1', path: '/trends/api/explore', cookie: 'NID=nid_1', token: null },
      { session: 'gtfa_1', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_1', token: 'TIMESERIES_TOK_1' },
      // Retry #1..#6: every retry refreshes session, NID, and token on its rotated sticky IP
      { session: 'gtfa_2', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_2', path: '/trends/api/explore', cookie: 'NID=nid_2', token: null },
      { session: 'gtfa_2', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_2', token: 'TIMESERIES_TOK_2' },
      { session: 'gtfa_3', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_3', path: '/trends/api/explore', cookie: 'NID=nid_3', token: null },
      { session: 'gtfa_3', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_3', token: 'TIMESERIES_TOK_3' },
      { session: 'gtfa_4', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_4', path: '/trends/api/explore', cookie: 'NID=nid_4', token: null },
      { session: 'gtfa_4', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_4', token: 'TIMESERIES_TOK_4' },
      { session: 'gtfa_5', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_5', path: '/trends/api/explore', cookie: 'NID=nid_5', token: null },
      { session: 'gtfa_5', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_5', token: 'TIMESERIES_TOK_5' },
      { session: 'gtfa_6', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_6', path: '/trends/api/explore', cookie: 'NID=nid_6', token: null },
      { session: 'gtfa_6', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_6', token: 'TIMESERIES_TOK_6' },
      { session: 'gtfa_7', path: '/trends/', cookie: undefined, token: null },
      { session: 'gtfa_7', path: '/trends/api/explore', cookie: 'NID=nid_7', token: null },
      { session: 'gtfa_7', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_7', token: 'TIMESERIES_TOK_7' },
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

  it('does not penalize a brand-new rotated IP with a 60s wait', async () => {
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
      rotatePerRequest: true,
      createTransport: proxyUrl => async req => {
        const path = new URL(req.url).pathname;
        seen.push({ proxy: proxyUrl, path, cookie: req.headers.cookie });
        if (proxyUrl.includes('session=gtfa_2')) {
          return { status: 429, headers: { 'retry-after': '120' }, body: 'rate limited' };
        }
        if (req.method === 'HEAD') {
          return { status: 200, headers: { 'set-cookie': proxyUrl.includes('gtfa_1') ? 'NID=nid_ip1; Path=/' : 'NID=nid_ip2; Path=/' }, body: '' };
        }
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
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_2', path: '/trends/api/explore', cookie: 'NID=nid_ip1' },
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_3', path: '/trends/', cookie: undefined },
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_4', path: '/trends/api/explore', cookie: 'NID=nid_ip2' },
      { proxy: 'http://user:secret@proxy.example:8000?session=gtfa_5', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_ip2' },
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

  it('groups actor origins with randomized non-Anglophone regional first, Anglophone regional second, and trends.google.com last', () => {
    const nonAnglophone = new Set([
      'https://trends.google.de',
      'https://trends.google.fr',
      'https://trends.google.co.jp',
      'https://trends.google.es',
      'https://trends.google.it',
      'https://trends.google.nl',
      'https://trends.google.com.br',
      'https://trends.google.co.in',
      'https://trends.google.com.sg',
    ]);
    const anglophone = new Set([
      'https://trends.google.co.uk',
      'https://trends.google.ca',
      'https://trends.google.com.au',
    ]);

    for (const random of [() => 0, () => 0.5, () => 0.99, () => Number.NaN]) {
      const ordered = buildActorOrigins(random);
      expect(ordered).toHaveLength(TRENDS_ORIGINS.length);
      expect(new Set(ordered)).toEqual(new Set(TRENDS_ORIGINS));
      expect(new Set(ordered.slice(0, 9))).toEqual(nonAnglophone);
      expect(new Set(ordered.slice(9, 12))).toEqual(anglophone);
      expect(ordered.at(-1)).toBe('https://trends.google.com');
    }
    expect(buildActorOrigins(() => 0)).not.toEqual(buildActorOrigins(() => 0.75));
  });

  it('caps per-request timeoutMs at 10000ms and includes parsed host in onRotate and onTierSwitch', async () => {
    const tiers = [
      { label: 'tier-a', config: { useApifyProxy: true }, failoverThreshold: 1 },
      { label: 'tier-b', config: { useApifyProxy: true, apifyProxyCountry: 'CA' }, failoverThreshold: 2 },
    ];
    const providerA = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=a&s=${id}`) };
    const providerB = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=b&s=${id}`) };
    const session = new ApifyProxySession(providerA, c => `s_${c}`, {
      tiers,
      createProvider: async cfg => (cfg.apifyProxyCountry === 'CA' ? providerB : providerA),
    });
    await session.rotate();

    const seenTimeouts: number[] = [];
    const rotateInfos: Array<{ reason: string; host?: string; path: string; tier: string }> = [];
    const tierSwitches: Array<{ from: string; to: string; host?: string; path: string; reason: string }> = [];
    let callCount = 0;
    const transport = createRotatingTransport(session, {
      onRotate: (reason, info) => rotateInfos.push({ reason, ...info }),
      onTierSwitch: info => tierSwitches.push(info),
      createTransport: () => async req => {
        seenTimeouts.push(req.timeoutMs);
        callCount += 1;
        if (callCount === 1) return { status: 429, headers: {}, body: '429' };
        return { status: 200, headers: {}, body: 'ok' };
      },
    });

    await transport({ url: 'https://trends.google.de/trends/api/widgetdata/multiline', headers: {}, timeoutMs: 30_000 });
    await transport({ url: 'https://trends.google.de/trends/api/widgetdata/multiline', headers: {}, timeoutMs: 5_000 });
    // Invalid URL falls back to host: undefined and path: '<invalid-url>' without throwing.
    callCount = 0;
    await transport({ url: 'not-a-valid-url', headers: {}, timeoutMs: undefined as unknown as number });

    expect(seenTimeouts).toEqual([10_000, 5_000, 10_000]);
    expect(tierSwitches).toEqual([
      { from: 'tier-a', to: 'tier-b', host: 'trends.google.de', path: '/trends/api/widgetdata/multiline', reason: 'rate_limited' },
    ]);
    expect(rotateInfos).toEqual([
      { reason: 'rate_limited', host: 'trends.google.de', path: '/trends/api/widgetdata/multiline', tier: 'tier-b' },
      { reason: 'rate_limited', path: '<invalid-url>', tier: 'tier-b' },
    ]);
  });

  it('builds Apify proxy tiers with failoverThreshold 5 for auto-global, 3 for auto-country, and 2 for clean residential country tiers', () => {
    const defaultTiers = buildApifyProxyTiers({ useApifyProxy: true }, 'US');
    expect(defaultTiers.map(t => [t.label, t.failoverThreshold])).toEqual([
      ['auto-global', 5],
      ['auto-us', 3],
      ['residential-us', 2],
    ]);
    expect(defaultTiers.some(t => ['residential-ca', 'residential-gb', 'residential-au'].includes(t.label))).toBe(false);

    const explicitAutoTiers = buildApifyProxyTiers({ useApifyProxy: true, apifyProxyCountry: 'DE' }, 'US');
    expect(explicitAutoTiers.map(t => [t.label, t.failoverThreshold])).toEqual([
      ['auto-de', 3],
      ['auto-global', 5],
      ['residential-de', 2],
    ]);

    const explicitResTiers = buildApifyProxyTiers({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }, 'GB');
    expect(explicitResTiers.map(t => [t.label, t.failoverThreshold])).toEqual([
      ['residential-gb', 2],
      ['residential-us', 2],
      ['auto-global', 5],
      ['residential-ca', 2],
      ['residential-au', 2],
      ['residential-jp', 2],
      ['residential-in', 2],
      ['residential-global', undefined],
    ]);
  });

  it('does not rotate proxy session or record failure on bootstrap 429 with Set-Cookie', async () => {
    const { readFileSync } = await import('node:fs');
    const { TrendsClient } = await import('../src/client.js');
    const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

    const tiers = [
      { label: 'auto-global', config: { useApifyProxy: true }, failoverThreshold: 1 },
      { label: 'auto-us', config: { useApifyProxy: true, apifyProxyCountry: 'US' }, failoverThreshold: 1 },
    ];
    const providerA = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=a&s=${id}`) };
    const providerB = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=b&s=${id}`) };
    const session = new ApifyProxySession(providerA, c => `bs_${c}`, {
      tiers,
      createProvider: async cfg => (cfg.apifyProxyCountry === 'US' ? providerB : providerA),
    });
    await session.rotate();
    providerA.newUrl.mockClear();

    const recordOutcomeSpy = vi.spyOn(session, 'recordOutcome');
    const rotateEvents: Array<{ reason: string; path: string }> = [];
    const seen: Array<{ session: string; path: string; cookie: string | undefined }> = [];
    const transport = createRotatingTransport(session, {
      onRotate: (reason, info) => rotateEvents.push({ reason, path: info.path }),
      createTransport: proxyUrl => async req => {
        const url = new URL(req.url);
        const s = new URL(proxyUrl).searchParams.get('s') ?? '';
        seen.push({ session: s, path: url.pathname, cookie: req.headers.cookie });
        if (url.pathname === '/trends/' || url.pathname === '/trends/explore') {
          return { status: 429, headers: { 'Set-Cookie': 'NID=nid_bootstrap_429; Path=/' }, body: '' };
        }
        if (url.pathname.endsWith('/api/explore')) return { status: 200, headers: {}, body: fx('explore-single-world.txt') };
        if (url.pathname.endsWith('/multiline')) return { status: 200, headers: {}, body: fx('multiline-single-custom.txt') };
        throw new Error(`Unexpected ${req.url}`);
      },
    });

    // Direct transport check for both /trends/ and /trends/explore with 429 + Set-Cookie.
    const explorePageRes = await transport({ url: 'https://trends.google.com/trends/explore?geo=US', headers: {}, timeoutMs: 5_000 });
    expect(explorePageRes.status).toBe(429);
    expect(explorePageRes.rotated).toBeUndefined();

    const result = await new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {}, defaultMaxRetries: 0 })
      .query({ queries: ['bitcoin'], dataTypes: ['interestOverTime'] });
    expect(result.status).toBe('ok');
    expect(providerA.newUrl).not.toHaveBeenCalled();
    expect(providerB.newUrl).not.toHaveBeenCalled();
    expect(rotateEvents).toEqual([]);
    expect(recordOutcomeSpy).not.toHaveBeenCalledWith(false);
    expect(session.currentTierLabel).toBe('auto-global');
    expect(seen).toEqual([
      { session: 'bs_1', path: '/trends/explore', cookie: undefined },
      { session: 'bs_1', path: '/trends/', cookie: undefined },
      { session: 'bs_1', path: '/trends/api/explore', cookie: 'NID=nid_bootstrap_429' },
      { session: 'bs_1', path: '/trends/api/widgetdata/multiline', cookie: 'NID=nid_bootstrap_429' },
    ]);

    // A bootstrap 429 WITHOUT Set-Cookie still records failure and rotates.
    const noCookieTransport = createRotatingTransport(session, {
      onRotate: (reason, info) => rotateEvents.push({ reason, path: info.path }),
      createTransport: () => async () => ({ status: 429, headers: { 'set-cookie': '   ' }, body: '' }),
    });
    const emptyCookieRes = await noCookieTransport({ url: 'https://trends.google.com/trends/', headers: {}, timeoutMs: 5_000 });
    expect(emptyCookieRes.rotated).toBe(true);
    expect(recordOutcomeSpy).toHaveBeenCalledWith(false);
    expect(rotateEvents).toEqual([{ reason: 'rate_limited', path: '/trends/' }]);
  });

  it('rotates proxy session on /widgetdata/relatedsearches 429 without triggering tier failover', async () => {
    const tiers = [
      { label: 'auto-global', config: { useApifyProxy: true }, failoverThreshold: 2 },
      { label: 'auto-us', config: { useApifyProxy: true, apifyProxyCountry: 'US' }, failoverThreshold: 2 },
    ];
    const providerA = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=a&s=${id}`) };
    const providerB = { newUrl: vi.fn(async (id?: string | number) => `http://proxy.example:8000?tier=b&s=${id}`) };
    const session = new ApifyProxySession(providerA, c => `opt_${c}`, {
      tiers,
      createProvider: async cfg => (cfg.apifyProxyCountry === 'US' ? providerB : providerA),
    });
    await session.rotate();

    const recordOutcomeSpy = vi.spyOn(session, 'recordOutcome');
    const rotateEvents: Array<{ reason: string; path: string; tier: string }> = [];
    const tierSwitches: Array<{ from: string; to: string }> = [];
    const usedSessions: string[] = [];
    const transport = createRotatingTransport(session, {
      onRotate: (reason, info) => rotateEvents.push({ reason, path: info.path, tier: info.tier }),
      onTierSwitch: info => tierSwitches.push({ from: info.from, to: info.to }),
      createTransport: proxyUrl => async () => {
        usedSessions.push(new URL(proxyUrl).searchParams.get('s') ?? '');
        return { status: 429, headers: {}, body: 'rate limited' };
      },
    });

    for (let i = 0; i < 4; i++) {
      const res = await transport({ url: 'https://trends.google.de/trends/api/widgetdata/relatedsearches', headers: {}, timeoutMs: 5_000 });
      expect(res.status).toBe(429);
      expect(res.rotated).toBe(true);
    }

    expect(usedSessions).toEqual(['opt_1', 'opt_2', 'opt_3', 'opt_4']);
    expect(rotateEvents).toHaveLength(4);
    expect(rotateEvents.every(e => e.reason === 'rate_limited' && e.tier === 'auto-global')).toBe(true);
    expect(tierSwitches).toEqual([]);
    expect(session.currentTierLabel).toBe('auto-global');
    expect(recordOutcomeSpy).not.toHaveBeenCalled();

    // Non-optional widget 429 still records outcome and triggers tier failover once threshold is reached.
    await transport({ url: 'https://trends.google.de/trends/api/widgetdata/multiline', headers: {}, timeoutMs: 5_000 });
    await transport({ url: 'https://trends.google.de/trends/api/widgetdata/multiline', headers: {}, timeoutMs: 5_000 });
    expect(recordOutcomeSpy).toHaveBeenCalledTimes(2);
    expect(tierSwitches).toEqual([{ from: 'auto-global', to: 'auto-us' }]);
    expect(session.currentTierLabel).toBe('auto-us');
  });
});
