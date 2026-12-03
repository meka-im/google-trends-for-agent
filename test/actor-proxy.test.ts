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
  it('defaults to global residential rotation and preserves an explicit proxy choice', () => {
    expect(actorProxyInput(undefined)).toEqual({
      useApifyProxy: true,
      apifyProxyGroups: ['RESIDENTIAL'],
    });
    expect(ACTOR_PROXY_DEFAULTS.apifyProxyGroups).toEqual(['RESIDENTIAL']);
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
    expect(requested.session?.currentUrl).toContain('session=');

    const fallbackAuto = await resolveActorProxySession(undefined, {
      isAtHome: true,
      onFallback: msg => warnings.push(msg),
      createProxyConfiguration: vi.fn(async cfg => {
        if (Array.isArray(cfg.apifyProxyGroups)) throw new Error('RESIDENTIAL group unavailable');
        return autoProvider;
      }),
    });
    expect(fallbackAuto.mode).toBe('fallback-auto-proxy');
    expect(fallbackAuto.session?.currentUrl).toContain('session=');
    expect(warnings.at(-1)).toContain('falling back to default Apify proxy');

    const fallbackDirect = await resolveActorProxySession(undefined, {
      isAtHome: true,
      onFallback: msg => warnings.push(msg),
      createProxyConfiguration: vi.fn(async () => { throw new Error('no proxy quota'); }),
    });
    expect(fallbackDirect.mode).toBe('direct-fallback');
    expect(fallbackDirect.session).toBeNull();
    expect(warnings.at(-1)).toContain('falling back to direct egress');

    const disabled = await resolveActorProxySession({ useApifyProxy: false }, {
      isAtHome: true,
      createProxyConfiguration: vi.fn(),
    });
    expect(disabled.mode).toBe('disabled');
    expect(disabled.session).toBeNull();

    await expect(resolveActorProxySession({ proxyUrls: ['http://custom:8080'] }, {
      isAtHome: true,
      createProxyConfiguration: vi.fn(async () => { throw new Error('bad custom proxy'); }),
    })).rejects.toThrow('bad custom proxy');
  });

  it('prefers a stable residential country matching geo and falls back cleanly before auto proxy', async () => {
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
    expect(configs[0]).toEqual({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'DE' });

    // Explicit apifyProxyCountry is preserved untouched.
    const explicitConfigs: Record<string, unknown>[] = [];
    await resolveActorProxySession({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'JP' }, {
      isAtHome: true,
      geo: 'US',
      createProxyConfiguration: vi.fn(async cfg => { explicitConfigs.push(cfg); return provider; }),
    });
    expect(explicitConfigs[0]).toEqual({ useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'JP' });

    // Country-constrained RESIDENTIAL failure falls back to unconstrained RESIDENTIAL, then auto proxy.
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
    expect(resFallback.mode).toBe('requested');
    expect(fallbackSteps).toEqual([
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'], apifyProxyCountry: 'IN' },
      { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
    ]);
    expect(warnings.at(-1)).toContain('global RESIDENTIAL');
  });

  it('does not penalize a brand-new rotated IP with a 60s wait and resets cookies on 429', async () => {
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
});
