import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEKA_BASELINES_URL,
  MEKA_BASELINE_VERSION,
  currentMekaBaselineVersion,
  mekaAnchorsFor,
  parseMekaBaselinesJson,
  setActiveMekaBaselines,
} from '../src/dsh-baselines.js';
import { createMekaBaselinesSync } from '../src/dsh-baselines-sync.js';

const samplePayload = (version = '2026-11-25', extraDaily = 12000) => ({
  schemaVersion: 1,
  version,
  searchProperty: 'web',
  category: 0,
  regions: [
    {
      geo: '',
      anchors: [
        {
          term: 'stopwatch',
          dailySearches: 160000,
          validation: { '7d': { pointCount: 168, nonzeroPoints: 168, peak: 80 } },
        },
      ],
    },
    {
      geo: 'US',
      anchors: [
        {
          term: 'psi to bar',
          dailySearches: 480,
          validation: { '7d': { pointCount: 169, nonzeroPoints: 114, peak: 13 } },
        },
        {
          term: 'sudoku',
          dailySearches: extraDaily,
          validation: { '7d': { pointCount: 168, nonzeroPoints: 168, peak: 90 } },
        },
      ],
    },
  ],
});

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'gtfa-baselines-sync-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setActiveMekaBaselines(null);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('MEKA baselines parser', () => {
  it('parses v1 catalog JSON and derives dailyOnly from 7d nonzero density', () => {
    const parsed = parseMekaBaselinesJson(samplePayload());
    expect(parsed.version).toBe('2026-11-25');
    expect(parsed.anchors).toEqual([
      { geo: '', term: 'stopwatch', dailySearches: 160000, dailyOnly: false },
      { geo: 'US', term: 'psi to bar', dailySearches: 480, dailyOnly: true },
      { geo: 'US', term: 'sudoku', dailySearches: 12000, dailyOnly: false },
    ]);
  });

  it('rejects unsupported schema versions or empty payloads', () => {
    expect(() => parseMekaBaselinesJson({ schemaVersion: 2, version: '2026-11-25', regions: [] })).toThrow();
    expect(() => parseMekaBaselinesJson({ schemaVersion: 1, version: '', regions: [] })).toThrow();
    expect(() => parseMekaBaselinesJson(null)).toThrow();
  });

  it('rejects fractional dailySearches < 0.5 that round to 0 instead of keeping dailySearches: 0', () => {
    const parsed = parseMekaBaselinesJson({
      schemaVersion: 1,
      version: '2026-12-05',
      regions: [{
        geo: 'US',
        anchors: [
          { term: 'tiny-frac', dailySearches: 0.25 },
          { term: 'half-up', dailySearches: 0.5 },
          { term: 'sudoku', dailySearches: 88000, validation: { '7d': { pointCount: 168, nonzeroPoints: 168 } } },
        ],
      }],
    });
    expect(parsed.anchors.map(a => [a.term, a.dailySearches])).toEqual([
      ['half-up', 1],
      ['sudoku', 88000],
    ]);
    expect(() => parseMekaBaselinesJson({
      schemaVersion: 1,
      version: '2026-12-05',
      regions: [{ geo: 'US', anchors: [{ term: 'tiny-only', dailySearches: 0.25 }] }],
    })).toThrow(/no valid anchors/i);
  });
});

describe('MEKA baselines sync lifecycle', () => {
  it('syncs once on initial install when no local cache exists, then skips network on subsequent boots', async () => {
    const dir = await makeTempDir();
    const fetch1 = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(MEKA_BASELINES_URL);
      return Response.json(samplePayload('2026-11-25', 91000));
    });

    const firstBoot = createMekaBaselinesSync({
      getSnapshotDir: () => dir,
      fetch: fetch1 as unknown as typeof fetch,
      now: () => new Date('2026-11-25T10:00:00.000Z'),
    });
    firstBoot.ensureInitialSync();
    await vi.waitFor(() => expect(fetch1).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(currentMekaBaselineVersion()).toBe('2026-11-25'));

    const cached = JSON.parse(await readFile(join(dir, '.meka-baselines.json'), 'utf8'));
    expect(cached.version).toBe('2026-11-25');
    expect(mekaAnchorsFor('US', 'now 7-d')).toEqual([
      { geo: 'US', term: 'sudoku', dailySearches: 91000, dailyOnly: false },
    ]);

    // Simulate restart: reset in-memory state, boot second instance pointing at the same snapshotDir.
    setActiveMekaBaselines(null);
    expect(currentMekaBaselineVersion()).toBe(MEKA_BASELINE_VERSION);

    const fetch2 = vi.fn(async () => Response.json(samplePayload('2026-12-01', 99000)));
    const secondBoot = createMekaBaselinesSync({
      getSnapshotDir: () => dir,
      fetch: fetch2 as unknown as typeof fetch,
      now: () => new Date('2026-11-26T10:00:00.000Z'),
    });
    secondBoot.ensureInitialSync();
    await vi.waitFor(() => expect(currentMekaBaselineVersion()).toBe('2026-11-25'));
    expect(fetch2).not.toHaveBeenCalled();

    // Subsequent updates happen only on explicit manual sync.
    const manual = await secondBoot.sync();
    expect(fetch2).toHaveBeenCalledTimes(1);
    expect(manual.ok).toBe(true);
    expect(manual.updated).toBe(true);
    expect(manual.status.source).toBe('synced');
    expect(manual.status.version).toBe('2026-12-01');
    expect(currentMekaBaselineVersion()).toBe('2026-12-01');

    // Repeating manual sync with identical remote data reports updated: false.
    const repeat = await secondBoot.sync();
    expect(repeat.ok).toBe(true);
    expect(repeat.updated).toBe(false);
  });

  it('keeps current baselines intact when meka.im is unreachable or returns invalid data', async () => {
    const dir = await makeTempDir();
    const offline = createMekaBaselinesSync({
      getSnapshotDir: () => dir,
      fetch: (async () => { throw new Error('offline'); }) as unknown as typeof fetch,
    });
    const failed = await offline.sync();
    expect(failed.ok).toBe(false);
    expect(failed.code).toBe('network');
    expect(failed.status.source).toBe('bundled');
    expect(failed.status.version).toBe(MEKA_BASELINE_VERSION);

    const invalid = createMekaBaselinesSync({
      getSnapshotDir: () => dir,
      fetch: (async () => Response.json({ schemaVersion: 99 })) as unknown as typeof fetch,
    });
    const badPayload = await invalid.sync();
    expect(badPayload.ok).toBe(false);
    expect(badPayload.code).toBe('invalid');
    expect(badPayload.status.version).toBe(MEKA_BASELINE_VERSION);
  });

  it('rejects oversized MEKA baselines via Content-Length and via streamed bytes without caching them', async () => {
    const dir = await makeTempDir();
    const declared = createMekaBaselinesSync({
      getSnapshotDir: () => dir,
      fetch: (async () => new Response('{}', { headers: { 'content-length': String(3 * 1024 * 1024) } })) as unknown as typeof fetch,
    });
    expect(await declared.sync()).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('size limit') });
    let cancelled = false;
    const bigBody = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; } });
    const declaredStream = createMekaBaselinesSync({
      getSnapshotDir: () => dir,
      fetch: (async () => new Response(bigBody, { headers: { 'content-length': String(3 * 1024 * 1024) } })) as unknown as typeof fetch,
    });
    expect(await declaredStream.sync()).toMatchObject({ ok: false, code: 'invalid' });
    expect(cancelled).toBe(true);

    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(512 * 1024)); if (pulled > 50) controller.close(); },
    });
    const streamed = createMekaBaselinesSync({ getSnapshotDir: () => dir, fetch: (async () => new Response(body)) as unknown as typeof fetch });
    expect(await streamed.sync()).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('size limit') });
    expect(pulled).toBeLessThan(10);
  });

  it('strips a UTF-8 BOM from streamed baselines exactly like response.text()', async () => {
    const dir = await makeTempDir();
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(samplePayload('2026-12-02')))]);
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); } });
    const sync = createMekaBaselinesSync({ getSnapshotDir: () => dir, fetch: (async () => new Response(body)) as unknown as typeof fetch, now: () => new Date('2026-12-02T10:00:00.000Z') });
    expect(await sync.sync()).toMatchObject({ ok: true });
  });

  it('ignores cached anchors whose dailySearches < 0.5 rounds to 0', async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, '.meka-baselines.json'), JSON.stringify({
      schemaVersion: 1,
      version: '2026-12-05',
      syncedAt: '2026-12-05T00:00:00.000Z',
      anchors: [{ geo: 'US', term: 'tiny-cached', dailySearches: 0.25, dailyOnly: false }],
    }));
    const sync = createMekaBaselinesSync({
      getSnapshotDir: () => dir,
      fetch: (async () => { throw new Error('offline'); }) as unknown as typeof fetch,
    });
    const status = await sync.status();
    expect(status.source).toBe('bundled');
    expect(status.version).toBe(MEKA_BASELINE_VERSION);
  });

  it('reports persisted=false when cache write fails and causes gtfa baselines --sync to exit non-zero', async () => {
    const dir = await makeTempDir();
    // Create a file at the snapshot directory path so mkdir/write fails reliably without relying on root/chmod semantics.
    const blockedPath = join(dir, 'not-a-directory');
    await writeFile(blockedPath, 'occupied');
    const fetchMock = vi.fn(async () => Response.json(samplePayload('2026-12-06', 88000)));
    const sync = createMekaBaselinesSync({
      getSnapshotDir: () => blockedPath,
      fetch: fetchMock as unknown as typeof fetch,
    });
    const res = await sync.sync();
    expect(res.ok).toBe(true);
    expect(res.persisted).toBe(false);
    expect(res.persistError).toBeTruthy();

    const { runBaselinesCli } = await import('../src/baselines-cli.js');
    const cli = await runBaselinesCli(['--sync', '--store', blockedPath], { fetch: fetchMock as unknown as typeof fetch });
    expect(cli.code).toBe(1);
    expect(cli.stderr).toContain('Failed to persist MEKA baselines cache');
  });

  describe('shared sync caller abort isolation', () => {
    const gatedFetch = () => {
      let release!: () => void;
      const gate = new Promise<void>(res => { release = res; });
      let upstreamSignal: AbortSignal | undefined;
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        upstreamSignal = init?.signal ?? undefined;
        await Promise.race([
          gate,
          new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
        ]);
        return Response.json(samplePayload('2026-12-07', 77000));
      });
      return { fetchMock, release, signal: () => upstreamSignal };
    };

    it('lets other live callers finish when one caller aborts a shared in-flight sync', async () => {
      const dir = await makeTempDir();
      const { fetchMock, release, signal } = gatedFetch();
      const sync = createMekaBaselinesSync({ getSnapshotDir: () => dir, fetch: fetchMock as unknown as typeof fetch });
      const first = new AbortController();
      const a = sync.sync(first.signal);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const b = sync.sync();
      const c = sync.sync(new AbortController().signal);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      first.abort();
      await expect(a).resolves.toMatchObject({ ok: false, code: 'network' });
      expect(signal()!.aborted).toBe(false);
      release();
      await expect(b).resolves.toMatchObject({ ok: true, updated: true });
      await expect(c).resolves.toMatchObject({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('cancels the upstream fetch only when the last caller aborts, and a later sync starts fresh', async () => {
      const dir = await makeTempDir();
      const { fetchMock, release, signal } = gatedFetch();
      const sync = createMekaBaselinesSync({ getSnapshotDir: () => dir, fetch: fetchMock as unknown as typeof fetch });
      const one = new AbortController();
      const two = new AbortController();
      const a = sync.sync(one.signal);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      const b = sync.sync(two.signal);
      one.abort();
      await a;
      expect(signal()!.aborted).toBe(false);
      two.abort();
      await expect(b).resolves.toMatchObject({ ok: false, code: 'network' });
      expect(signal()!.aborted).toBe(true);

      release();
      const fresh = await sync.sync();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fresh).toMatchObject({ ok: true });
    });
  });
});
