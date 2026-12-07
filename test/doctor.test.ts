import { describe, expect, it, vi } from 'vitest';
import { runDoctor } from '../src/doctor.js';
import { formatDoctor } from '../src/doctor-cli.js';
import { queryTrends } from '../src/api.js';
import { TrendsClient } from '../src/client.js';
import type { TrendsResponse } from '../src/api.js';
import type { Transport } from '../src/transport.js';
const response = (status = 200, body = '', headers: Record<string, string> = {}) => ({ status, body, headers });
const okQuery = async (): Promise<TrendsResponse> => ({
  status: 'ok', input: { queries: ['gpts'] },
  data: { interestOverTime: { timeline: Array.from({ length: 12 }, (_, i) => ({ time: String(i), values: [50] })) } },
  meta: { upstreamRequests: 3, durationMs: 10, warnings: [], fetchedAt: '2026-01-01T00:00:00.000Z' },
});
const okTransport: Transport = async () => response();
describe('gtfa doctor', () => {
  it('passes node, reachability, literal direct proxy, and one gpts fetch', async () => {
    const r = await runDoctor({ env: {}, nodeVersion: 'v20.11.0', transport: okTransport, query: okQuery });
    expect(r.ok).toBe(true);
    expect(r.checks.map(c => c.name)).toEqual(['node', 'reachability', 'proxy', 'fetch']);
    expect(r.checks.every(c => c.ok)).toBe(true);
    expect(r.summary).toEqual({ passed: 4, failed: 0 });
    expect(r.checks[0].detail).toContain('v20.11.0');
    expect(r.checks[2].detail).toContain('direct');
    expect(r.checks[3].detail).toContain('12 interest points');
    expect(r.proxy).toEqual({ source: 'none', url: null, direct: true });
  });
  it('honors HTTP_PROXY and redacts credentials', async () => {
    const r = await runDoctor({ env: { HTTP_PROXY: 'http://alice:secret@proxy.example.test:8080' }, nodeVersion: 'v22.0.0', transport: okTransport, query: okQuery });
    expect(r.ok).toBe(true);
    expect(r.checks[2].detail).toContain('HTTP_PROXY=');
    expect(r.checks[2].detail).toContain('proxy.example.test:8080');
    expect(r.checks[2].detail).not.toContain('alice');
    expect(r.checks[2].detail).not.toContain('secret');
    expect(r.proxy).toMatchObject({ source: 'HTTP_PROXY', direct: false });
  });
  it('fails old Node, bad proxy config, unreachable host, and skips the fetch', async () => {
    const r = await runDoctor({ env: { HTTPS_PROXY: 'socks5://alice:secret@proxy.example.test:1080' }, nodeVersion: '18.19.0', transport: async () => response(429) });
    expect(r.ok).toBe(false);
    expect(r.summary).toEqual({ passed: 0, failed: 4 });
    expect(r.checks[0]).toMatchObject({ name: 'node', ok: false });
    expect(r.checks[0].hint).toContain('nodejs.org');
    expect(r.checks[1]).toMatchObject({ name: 'reachability', ok: false });
    expect(r.checks[2]).toMatchObject({ name: 'proxy', ok: false });
    expect(r.checks[2].hint).toContain('http://host:port');
    expect(r.checks[3]).toMatchObject({ name: 'fetch', ok: false });
    expect(r.checks[2].detail).not.toContain('alice');
    expect(r.checks[2].detail).not.toContain('secret');
  });
  it('reports actionable fetch failures', async () => {
    const rate = await runDoctor({ env: {}, nodeVersion: 'v20.0.0', transport: okTransport, query: async () => ({ status: 'error', input: {}, error: { code: 'RATE_LIMITED', message: 'rate limit' }, meta: { upstreamRequests: 1, durationMs: 1, warnings: [], fetchedAt: '2026-01-01T00:00:00.000Z' } }) });
    expect(rate.ok).toBe(false);
    expect(rate.checks[3]).toMatchObject({ name: 'fetch', ok: false, detail: expect.stringContaining('RATE_LIMITED'), hint: expect.stringContaining('retryAfterSec') });
  });

  it('does not re-bootstrap or retry after a successful explore hits a widget 429', async () => {
    const requests: string[] = [];
    const transport: Transport = async request => {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method ?? 'GET'} ${path}`);
      if (request.method === 'HEAD') return response(200, '', { 'set-cookie': 'NID=diagnostic; Path=/' });
      if (path === '/trends/api/explore') return response(200, ")]}'\n" + JSON.stringify({ widgets: [{
        id: 'TIMESERIES', token: 'fixture-token', request: {
          comparisonItem: [{ complexKeywordsRestriction: { keyword: [{ value: 'gpts' }] } }],
          requestOptions: { property: '', category: 0 },
        },
      }] }));
      if (path === '/trends/api/widgetdata/multiline') return response(429);
      throw new Error(`Unexpected diagnostic path: ${path}`);
    };
    const client = new TrendsClient({ transport, minIntervalMs: 0, sleep: async () => {} });
    const result = await runDoctor({ env: {}, transport,
      query: input => queryTrends(input, { client }),
    });
    expect(result.ok).toBe(false);
    const fetchResult = result.checks.find(check => check.name === 'fetch');
    expect(fetchResult?.detail).toContain('RATE_LIMITED');
    expect(fetchResult?.detail).not.toContain('Wait a few seconds');
    expect(fetchResult).not.toHaveProperty('retryAfterSec');
    expect(fetchResult?.hint).toContain('not provided');
    expect(fetchResult?.hint).toContain('HTTPS_PROXY');
    expect(formatDoctor(result)).not.toContain('Wait a few seconds');
    expect(requests).toEqual([
      'HEAD /trends/', // reachability succeeds; it does not prove widget access
      'HEAD /trends/', 'GET /trends/api/explore', 'GET /trends/api/widgetdata/multiline',
    ]);
  });

  it('preserves a widget retry-after in structured diagnostics and the human hint', async () => {
    const result = await runDoctor({ env: {}, transport: okTransport,
      query: async () => ({ status: 'error', input: {},
        error: { code: 'RATE_LIMITED', message: 'widget limited', retryAfterSec: 60 },
        meta: { upstreamRequests: 3, durationMs: 1, warnings: [], fetchedAt: '2026-01-01T00:00:00.000Z' } }),
    });
    const fetch = result.checks.find(check => check.name === 'fetch');
    expect(fetch).toMatchObject({ ok: false, retryAfterSec: 60 });
    expect(fetch?.hint).toContain('60');
  });

  it('does not invent a cooldown when the upstream omits Retry-After', async () => {
    const result = await runDoctor({ env: {}, transport: okTransport,
      query: async () => ({ status: 'error', input: {},
        error: { code: 'RATE_LIMITED', message: 'widget limited' },
        meta: { upstreamRequests: 3, durationMs: 1, warnings: [], fetchedAt: '2026-01-01T00:00:00.000Z' } }),
    });
    const fetch = result.checks.find(check => check.name === 'fetch');
    expect(fetch).not.toHaveProperty('retryAfterSec');
    expect(fetch?.hint).toContain('not provided');
  });

  it.each([
    ['delta seconds', '60', undefined, 60],
    ['HTTP date', 'Thu, 01 Jan 2026 00:01:00 GMT', '2026-01-01T00:00:00Z', 60],
  ])('retains reachability Retry-After %s and skips the fetch', async (_label, value, clock, seconds) => {
    if (clock) vi.spyOn(Date, 'now').mockReturnValue(Date.parse(clock));
    try {
      const query = vi.fn(okQuery);
      const result = await runDoctor({ env: {},
        transport: async () => response(429, '', { 'Retry-After': value! }), query });
      expect(query).not.toHaveBeenCalled();
      expect(result.checks.find(check => check.name === 'reachability')).toMatchObject({ retryAfterSec: seconds });
      expect(result.checks.find(check => check.name === 'fetch')).toMatchObject({ retryAfterSec: seconds });
    } finally { vi.restoreAllMocks(); }
  });

  it('retains Retry-After on reachability challenge (BLOCKED) responses and propagates it to skipped fetch', async () => {
    const query = vi.fn(okQuery);
    const result = await runDoctor({ env: {},
      transport: async () => response(302, '', { location: 'https://www.google.com/sorry/index', 'Retry-After': '45' }), query });
    expect(query).not.toHaveBeenCalled();
    const reachability = result.checks.find(check => check.name === 'reachability');
    const fetchResult = result.checks.find(check => check.name === 'fetch');
    expect(reachability).toMatchObject({ ok: false, retryAfterSec: 45 });
    expect(fetchResult).toMatchObject({ ok: false, retryAfterSec: 45 });
    expect(reachability?.hint).toContain('45');
    expect(fetchResult?.hint).toContain('45');
  });

  it.each([
    ['explicit zero', '0', undefined],
    ['elapsed HTTP date', 'Thu, 01 Jan 2026 00:00:00 GMT', '2026-01-01T00:01:00Z'],
  ])('clamps %s Retry-After to 0 without omitting retryAfterSec', async (_label, value, clock) => {
    if (clock) vi.spyOn(Date, 'now').mockReturnValue(Date.parse(clock));
    try {
      const query = vi.fn(okQuery);
      const result = await runDoctor({ env: {},
        transport: async () => response(429, '', { 'Retry-After': value }), query });
      expect(query).not.toHaveBeenCalled();
      const reachability = result.checks.find(check => check.name === 'reachability');
      const fetchResult = result.checks.find(check => check.name === 'fetch');
      expect(reachability).toMatchObject({ ok: false, retryAfterSec: 0 });
      expect(fetchResult).toMatchObject({ ok: false, retryAfterSec: 0 });
      expect(reachability?.hint).toContain('elapsed (0 seconds)');
      expect(fetchResult?.hint).toContain('elapsed (0 seconds)');
    } finally { vi.restoreAllMocks(); }
  });

  it.each(['-5', 'not-a-date'])('omits retryAfterSec for unparseable or negative Retry-After %s', async value => {
    const query = vi.fn(okQuery);
    const result = await runDoctor({ env: {},
      transport: async () => response(429, '', { 'Retry-After': value }), query });
    expect(query).not.toHaveBeenCalled();
    const reachability = result.checks.find(check => check.name === 'reachability');
    const fetchResult = result.checks.find(check => check.name === 'fetch');
    expect(reachability).not.toHaveProperty('retryAfterSec');
    expect(fetchResult).not.toHaveProperty('retryAfterSec');
    expect(reachability?.hint).toContain('not provided');
  });

  it.each([
    ['redirect', 302, '', { location: 'https://www.google.com/sorry/index' }],
    ['challenge page', 200, '<html>unusual traffic captcha</html>', {}],
    ['rate limit', 429, '', {}],
  ] as const)('stops the gpts fetch after a reachability %s', async (_name, status, body, headers) => {
    const query = vi.fn(okQuery);
    const r = await runDoctor({ env: {}, nodeVersion: 'v20.0.0', transport: async () => response(status, body, headers), query });
    expect(r.ok).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(r.checks[1]).toMatchObject({ name: 'reachability', ok: false });
    expect(r.checks[3]).toMatchObject({ name: 'fetch', ok: false, detail: expect.stringContaining('skipped after upstream') });
  });

  it('keeps rate-limit semantics for a 429 that also contains challenge text', async () => {
    const query = vi.fn(okQuery);
    const r = await runDoctor({ env: {}, nodeVersion: 'v20.0.0', transport: async () => response(429, 'captcha'), query });
    expect(query).not.toHaveBeenCalled();
    expect(r.checks[1]).toMatchObject({ ok: false, hint: expect.stringContaining('retryAfterSec') });
    expect(r.checks[3].detail).toContain('RATE_LIMITED');
  });

  it('passes the selected timeout to both reachability and fetch', async () => {
    const transportTimeouts: number[] = [];
    const queryTimeouts: number[] = [];
    const r = await runDoctor({
      env: {},
      nodeVersion: 'v20.0.0',
      timeoutMs: 1500,
      transport: async request => { transportTimeouts.push(request.timeoutMs); return response(); },
      query: async input => { queryTimeouts.push(Number(input.timeoutMs)); return okQuery(); },
    });
    expect(r.ok).toBe(true);
    expect(transportTimeouts).toEqual([1500]);
    expect(queryTimeouts).toEqual([1500]);
  });

  it('validates doctor CLI --timeout flags and keeps help usable', async () => {
    const { runDoctorCli } = await import('../src/doctor-cli.js');
    expect((await runDoctorCli(['--help', '--timeout', 'bogus'])).code).toBe(0);
    expect((await runDoctorCli(['--timeout', '999', '--json'])).code).toBe(4);
    expect((await runDoctorCli(['--timeout', '60001', '--json'])).code).toBe(4);
  });

  it('fails fetch immediately on bootstrap 429 even when Set-Cookie is present', async () => {
    const requests: string[] = [];
    const transport: Transport = async request => {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method ?? 'GET'} ${path}`);
      if (requests.length === 1) return response(200); // reachability passes
      if (requests.length === 2) return response(429, '', { 'set-cookie': 'NID=ratelimit; Path=/', 'retry-after': '120' }); // query bootstrap 429 + cookie
      throw new Error(`Unexpected follow-up request: ${path}`);
    };
    const result = await runDoctor({ env: {}, nodeVersion: 'v20.0.0', transport });
    expect(result.ok).toBe(false);
    const fetchResult = result.checks.find(check => check.name === 'fetch');
    expect(fetchResult).toMatchObject({ ok: false, retryAfterSec: 120 });
    expect(fetchResult?.detail).toContain('RATE_LIMITED');
    expect(fetchResult?.hint).toContain('120');
    expect(requests).toEqual(['HEAD /trends/', 'HEAD /trends/']);
  });

  it('redacts proxy URL query tokens and fragments in diagnostics', async () => {
    const result = await runDoctor({
      env: { HTTPS_PROXY: 'http://alice:secret@proxy.example.test:8080/path?token=topsecret#frag' },
      nodeVersion: 'v20.0.0',
      transport: okTransport,
      query: okQuery,
    });
    expect(result.ok).toBe(true);
    expect(result.proxy).toEqual({ source: 'HTTPS_PROXY', url: 'http://proxy.example.test:8080', direct: false });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('topsecret');
    expect(serialized).not.toContain('frag');
  });
});
