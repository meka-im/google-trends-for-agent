import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Schema from '@deepseek-ai/schemastery';
import { Config, baselinesFromConfig, register, resolveGtfaSettings } from '../src/dsh.js';
import { setActiveMekaBaselines } from '../src/dsh-baselines.js';
import { BUILTIN_ANCHOR_TERMS } from '../src/options.js';
import { createTools } from '../src/tools.js';
import type { Transport } from '../src/transport.js';

const dirs: string[] = [];
afterEach(() => {
  setActiveMekaBaselines(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(name: string) {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function askTransport(onExplore?: () => void): Transport {
  return async req => {
    const path = new URL(req.url).pathname;
    if (req.method === 'HEAD') return { status: 200, headers: { 'set-cookie': 'NID=x; Path=/' }, body: '' };
    if (path.endsWith('/explore')) {
      onExplore?.();
      return { status: 200, headers: {}, body: fixture('explore-single-world.txt') };
    }
    if (path.endsWith('/multiline')) return { status: 200, headers: {}, body: fixture('multiline-single-custom.txt') };
    if (path.endsWith('/comparedgeo')) return { status: 200, headers: {}, body: fixture('comparedgeo-country-world.txt') };
    if (path.endsWith('/relatedsearches')) return { status: 200, headers: {}, body: fixture('relatedsearches-single.txt') };
    throw new Error(`unexpected ${path}`);
  };
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gtfa-dsh-config-'));
  dirs.push(dir);
  return dir;
}

describe('dsh Config schema', () => {
  it('exposes defaults and the secret role on the Apify token', () => {
    const schema = Config! as unknown as { dict: Record<string, { meta: Record<string, unknown> }> };
    const values = Config!({}) as Record<string, { get(): unknown }>;
    expect(schema.dict.egress.meta.default).toBe('local');
    expect(schema.dict.apifyToken.meta.role).toBe('secret');
    expect(String(schema.dict.apifyToken.meta.description)).toMatch(/^Advanced fallback Apify API token; Apify OAuth takes priority\./);
    expect(String(schema.dict.apifyToken.meta.description)).toMatch(/cordis\.patch\.yml.*APIFY_TOKEN/);
    expect(schema.dict.apifyToken.meta.default).toBeUndefined();
    expect(schema.dict.apifyActor.meta.default).toBeUndefined();
    expect(schema.dict.geo.meta.default).toBe('US');
    expect(schema.dict.cache.meta.default).toBe(true);
    expect(values.egress.get()).toBe('local');
    expect(values.geo.get()).toBe('US');
    expect(values.cache.get()).toBe(true);
  });

  it('accepts the three current egress values', () => {
    for (const egress of ['local', 'actor-public', 'actor-own'] as const) {
      expect(resolveGtfaSettings(Config!({ egress }) as never).egress).toBe(egress);
    }
  });

  it('migrates the removed apify egress to actor-own with a notice', () => {
    expect(resolveGtfaSettings(Config!({ egress: 'apify' }) as never)).toMatchObject({
      egress: 'actor-own',
      egressNotice: 'renamed',
    });
  });

  it('falls back to local with a notice for any other unknown egress', () => {
    expect(resolveGtfaSettings(Config!({ egress: 'mcp' }) as never)).toMatchObject({
      egress: 'local',
      egressNotice: 'unknown',
    });
  });

  it('accepts and trims the Actor id, and leaves it unset by default', () => {
    expect(resolveGtfaSettings(Config!({ apifyActor: ' actor-1 ' }) as never).apifyActor).toBe('actor-1');
    expect(resolveGtfaSettings(Config!({}) as never).apifyActor).toBeUndefined();
  });

  it('accepts Worldwide (empty geo) and rejects unknown geos', () => {
    expect(resolveGtfaSettings(Config!({ geo: '' }) as never).geo).toBe('');
    expect(resolveGtfaSettings(Config!({ geo: 'GB' }) as never).geo).toBe('GB');
    expect(() => Config!({ geo: 'ZZ' })).toThrow(/\$\.geo/);
  });

  it('validates inline baselines with the shared traffic rules', () => {
    expect(baselinesFromConfig({ anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500 }] })).toMatchObject({
      version: 2,
      anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500 }],
    });
    expect(baselinesFromConfig({ anchors: [], windowAnchors: {} })).toBeUndefined();
    expect(() => baselinesFromConfig({ anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500, tolerance: 2 }] }))
      .toThrow(/tolerance must be a number from 0 to 1/);
    expect(() => baselinesFromConfig({ anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500 }], windowAnchors: { short: 'chairs' } }))
      .toThrow(/not in anchors or the built-in anchors/);
    expect(Config!({ baselines: { anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500 }], windowAnchors: { short: 'gpts' } } }))
      .toBeTruthy();
  });

  it('preserves explicit Worldwide baseline rows through the Host schema', () => {
    const settings = resolveGtfaSettings(Config!({ geo: '', baselines: {
      anchors: [{ term: 'sudoku', geo: '', dailySearches: 123000, tolerance: 0.25 }],
      windowAnchors: { long: 'sudoku' },
    } }) as never);
    expect(settings.geo).toBe('');
    expect(settings.baselines).toEqual({ version: 2,
      anchors: [{ term: 'sudoku', geo: '', dailySearches: 123000, tolerance: 0.25 }],
      windowAnchors: { long: 'sudoku' },
    });
    expect(baselinesFromConfig({ anchors: [{ term: 'sudoku', dailySearches: 1234 }] })?.anchors[0].geo).toBe('US');
    expect(() => baselinesFromConfig({ anchors: [{ term: 'sudoku', geo: null, dailySearches: 1234 }] })).toThrow(/invalid baseline anchor/);
    expect(resolveGtfaSettings(Config!({ baselines: { windowAnchors: { short: 'calculator', long: 'テトリス' } } }) as never).baselines?.windowAnchors)
      .toEqual({ short: 'calculator', long: 'テトリス' });
  });

  it('rejects invalid baseline edits at Config time and validates window anchors against active MEKA baselines', () => {
    for (const dailySearches of [0, -1]) {
      expect(() => Config!({ baselines: { anchors: [{ term: 'gpts', geo: 'US', dailySearches }] } }))
        .toThrow(/dailySearches must be a positive number/);
    }
    expect(() => Config!({ baselines: { anchors: [{ term: '  ', geo: 'US', dailySearches: 3500 }] } }))
      .toThrow(/anchor term must not be blank/);
    expect(() => resolveGtfaSettings(Config!({ baselines: { anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500 }], windowAnchors: { short: 'unknown' } } }) as never))
      .toThrow(/not in anchors or the built-in anchors/);
    setActiveMekaBaselines({
      source: 'synced',
      version: '2026-12-01',
      syncedAt: '2026-12-01T00:00:00.000Z',
      anchors: [{ geo: 'US', term: 'synced anchor', dailySearches: 50000, dailyOnly: false }],
    });
    expect(resolveGtfaSettings(Config!({ baselines: { anchors: [{ term: 'gpts', geo: 'US', dailySearches: 3500 }], windowAnchors: { short: 'synced anchor' } } }) as never).baselines?.windowAnchors)
      .toEqual({ short: 'synced anchor' });
    expect(() => resolveGtfaSettings(Config!({}) as never)).not.toThrow();
  });

  it('unwraps volatile values into runtime defaults', () => {
    expect(resolveGtfaSettings(Config!({}) as never)).toEqual({
      egress: 'local',
      geo: 'US',
      cache: true,
      snapshotDir: '.gtfa/snapshots',
      chartDir: '.gtfa/charts',
    });
  });

  it('applies live default geo and cache reads per call', async () => {
    const dir = tempDir();
    let explores = 0;
    let settings = { cache: false, defaultGeo: 'US' };
    const tools = createTools({
      transport: askTransport(() => { explores += 1; }),
      snapshotDir: dir,
      chartDir: null,
      settings: () => settings,
      minIntervalMs: 0,
    });
    const ask = tools.find(tool => tool.name === 'trends_ask')!;
    const first = await ask.execute({ term: 'bitcoin' });
    expect((first.filter as { geo: string }).geo).toBe('US');
    expect(explores).toBe(1);
    await ask.execute({ term: 'bitcoin' });
    expect(explores).toBe(2); // cache: false always fetches fresh
    settings = { cache: true, defaultGeo: 'US' };
    const cached = await ask.execute({ term: 'bitcoin' });
    expect((cached.filter as { geo: string }).geo).toBe('US');
    expect(explores).toBe(2); // cache: true reuses the fresh snapshot
    expect((cached.meta as { cached: boolean }).cached).toBe(true);
    settings = { cache: true, defaultGeo: 'GB' };
    const otherGeo = await ask.execute({ term: 'bitcoin' });
    expect((otherGeo.filter as { geo: string }).geo).toBe('GB');
    expect(explores).toBe(3); // a different geo has no cached snapshot
    settings = { cache: false, defaultGeo: '' };
    const worldwide = await ask.execute({ term: 'bitcoin' });
    expect((worldwide.filter as { geo: string }).geo).toBe('');
    expect(explores).toBe(4);
    const explicitWorldwide = await ask.execute({ term: 'bitcoin', geo: '' });
    expect((explicitWorldwide.filter as { geo: string }).geo).toBe('');
    expect(explores).toBe(5);
  });
});

describe('Apify Actor transport', () => {
  it('never puts the configured token in a tool envelope or an error message', async () => {
    const token = 'super-secret-apify-token';
    const fetchMock = vi.fn(async () => new Response(`rejected token: ${token}`, { status: 401 }));
    const unexpectedFetch = vi.fn(async () => { throw new Error('Unexpected live request'); });
    vi.stubGlobal('fetch', unexpectedFetch);
    const logged = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const tools = await (async () => {
      const registered: { execute: (args: unknown, exec: { signal?: AbortSignal }) => Promise<Record<string, unknown>> }[] = [];
      const ctx = { tools: { register: (definition: unknown) => registered.push(definition as never) } };
      await register(ctx, { egress: 'actor-own', apifyToken: token, apifyActor: 'actor-1', chartDir: null }, {
        onDemand: {
          fetch: fetchMock as unknown as typeof fetch,
        },
        minIntervalMs: 0,
      });
      return registered;
    })();
    const compare = tools.find(tool => (tool as unknown as { name?: string }).name === 'trends_compare');
    const result = await compare!.execute({ keywords: ['alpha', 'beta'] }, { signal: new AbortController().signal });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^https:\/\/api\.apify\.com\/v2\/acts\/actor-1\/runs\?/),
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ authorization: `Bearer ${token}` }) }));
    expect(unexpectedFetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(String((result.error as { message?: string })?.message)).not.toContain(token);
    for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(token);
  });
});

describe('dsh Config as the browser settings form sees it', () => {
  // dsh sends Config.toJSON() to the web client, which rebuilds it with `new Schema(json)`
  // and validates the stored value; transform callbacks run there without module scope.
  const browserSchema = () => new Schema(JSON.parse(JSON.stringify(Config!.toJSON())));

  it('validates defaults and a full value without module bindings', () => {
    const schema = browserSchema();
    expect(() => schema({ egress: 'local' })).not.toThrow();
    expect(() => schema({
      egress: 'actor-own', apifyActor: 'actor-1', geo: '', anchor: 'gpts', cache: false, charts: false,
      baselines: { anchors: [{ term: 'genie', geo: 'GB', dailySearches: 120, tolerance: 0.2 }], windowAnchors: { short: 'genie', long: 'gpts' } },
    })).not.toThrow();
  });

  it('accepts every built-in and synced anchor as a window anchor in browser schema and validates unknown terms on Host', () => {
    const schema = browserSchema();
    for (const term of BUILTIN_ANCHOR_TERMS) {
      expect(() => schema({ baselines: { windowAnchors: { long: term } } })).not.toThrow();
      expect(resolveGtfaSettings(Config!({ baselines: { windowAnchors: { long: term } } }) as never).baselines?.windowAnchors).toEqual({ long: term });
    }
    expect(() => schema({ baselines: { windowAnchors: { short: 'synced anchor' } } })).not.toThrow();
    expect(() => resolveGtfaSettings(Config!({ baselines: { windowAnchors: { short: 'nope' } } }) as never))
      .toThrow(/windowAnchors\.short/);
    expect(() => schema({ geo: 'XX' })).toThrow();
  });
});
