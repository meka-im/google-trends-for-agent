import { describe, expect, it, vi } from 'vitest';
import { wrapToolsWithEgress } from '../src/egress.js';
import { TRENDING_GEOS } from '../src/geos.js';
import { resolveEgress } from '../src/options.js';
import { createTools } from '../src/tools.js';

describe('wrapToolsWithEgress pre-validation', () => {
  const byName = (fetchMock: typeof fetch) => {
    const tools = wrapToolsWithEgress(createTools({ minIntervalMs: 0 }), {
      egress: 'actor-public',
      apifyToken: 'apify_api_test_token',
      onDemand: { fetch: fetchMock },
    });
    return Object.fromEntries(tools.map(t => [t.name, t]));
  };

  it('rejects duplicate trends_compare keywords locally without starting an Actor run', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const tools = byName(fetchMock);
    const result = await tools.trends_compare!.execute({ keywords: ['ai', 'AI'] });
    expect(result).toMatchObject({
      ok: false,
      status: 'error',
      error: { code: 'INVALID_INPUT', message: expect.stringMatching(/duplicate keyword/i) },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects invalid or >30 trends_now geos locally without starting an Actor run', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const tools = byName(fetchMock);
    const badCode = await tools.trends_now!.execute({ geos: ['ZZ'] });
    expect(badCode).toMatchObject({ ok: false, status: 'error', error: { code: 'INVALID_INPUT' } });

    const tooMany = await tools.trends_now!.execute({ geos: TRENDING_GEOS.slice(0, 31).map(g => g.code) });
    expect(tooMany).toMatchObject({
      ok: false,
      status: 'error',
      error: { code: 'INVALID_INPUT', message: expect.stringMatching(/at most 30/) },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects invalid geo and invalid tz locally without starting an Actor run', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const tools = byName(fetchMock);

    for (const [name, args] of [
      ['trends_ask', { term: 'ai', geo: 'ZZ' }],
      ['trends_compare', { keywords: ['ai', 'ml'], geo: 'INVALID' }],
      ['trends_snapshot', { term: 'ai', geo: 'ZZ' }],
      ['trends_snapshot', { term: 'ai', tz: 'Mars/Olympus' }],
    ] as const) {
      const result = await tools[name]!.execute(args);
      expect(result).toMatchObject({ ok: false, status: 'error', error: { code: 'INVALID_INPUT' } });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps resolveEgress backward compatibility for unknown values', () => {
    expect(resolveEgress('mcp')).toEqual({ egress: 'local', notice: 'unknown' });
    expect(resolveEgress('apify')).toEqual({ egress: 'actor-own', notice: 'renamed' });
  });

  it('does not inject an automatic anchor as pinned or narrow baselines for unpinned Actor trends_snapshot', async () => {
    let postedBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/runs?')) {
        postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ data: { id: 'run-1', status: 'SUCCEEDED', defaultKeyValueStoreId: 'store-1' } });
      }
      if (target.endsWith('/records/TOOL_RESPONSE')) {
        return Response.json({ protocol: 1, snapshots: [], result: { ok: true, status: 'ok' } });
      }
      throw new Error(`unexpected ${target}`);
    });
    const tools = byName(fetchMock as unknown as typeof fetch);
    await tools.trends_snapshot!.execute({ term: 'ai upscaler', geo: 'US', time: 'now 1-d', fresh: true });
    const req = postedBody?.toolRequest as { input: Record<string, unknown>; settings: { anchor?: string; baselines?: { anchors?: unknown[] } } };
    expect(req.input).not.toHaveProperty('anchor');
    expect(req.settings.anchor).toBeUndefined();
    expect((req.settings.baselines?.anchors ?? []).length).toBeGreaterThan(1);
  });
});
