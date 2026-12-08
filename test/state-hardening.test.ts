import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RADAR_STATE_FILE, RadarStore, emptyRadarState } from '../src/radar.js';
import { TRENDING_MONITOR_FILE, TrendingMonitorStore, monitorBackoffMs, refreshMonitorRule } from '../src/trending-monitor.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await chmod(d, 0o700).catch(() => undefined);
    await rm(d, { recursive: true, force: true });
  }
});
const tmp = async (prefix: string) => { const d = await mkdtemp(join(tmpdir(), prefix)); dirs.push(d); return d; };
const backups = async (dir: string, file: string) => (await readdir(dir)).filter(n => n.startsWith(`${file}.corrupt-`));

const html = (rows: Array<{ title: string; query: string; geo: string; volume?: number }>) => {
  const data = rows.map(r => [r.title, null, r.geo, [1764572400], null, null, r.volume ?? 10_000, null, 100, ['related a'], [18], [['news1']], r.query]);
  return `<script>AF_initDataCallback({key: 'ds:0', hash: '1', data: [null, ${JSON.stringify(data)}]});</script>`;
};
const rule = { name: 'US+GB', geos: ['US', 'GB'], hours: 4 as const, categories: [], minVolume: 0, includeKeywords: [], excludeKeywords: [], intervalMinutes: 0 as const, allowActorFallback: false, dailyCap: 12 };

describe('TrendingMonitorStore corrupt-state preservation', () => {
  it('treats a missing file as a clean fresh state without writing a backup', async () => {
    const dir = await tmp('gtfa-tm-missing-');
    const store = new TrendingMonitorStore(dir);
    expect((await store.load()).rules.length).toBeGreaterThan(0);
    await store.saveRule(rule);
    expect(await backups(dir, TRENDING_MONITOR_FILE)).toEqual([]);
  });

  it.each([
    ['invalid JSON', '{"version":1,"rules":[{"id":"mine"'],
    ['wrong shape', JSON.stringify({ version: 2, rules: 'nope' })],
    ['JSON null', 'null'],
  ])('load() leaves a %s file untouched; update() quarantines it before resetting', async (_label, content) => {
    const dir = await tmp('gtfa-tm-corrupt-');
    const file = join(dir, TRENDING_MONITOR_FILE);
    await writeFile(file, content);
    const store = new TrendingMonitorStore(dir);
    expect((await store.load()).rules.length).toBe(2); // defaults in memory only
    expect(await readFile(file, 'utf8')).toBe(content);
    expect(await backups(dir, TRENDING_MONITOR_FILE)).toEqual([]);

    const next = await store.saveRule(rule);
    expect(next.rules.some(r => r.name === 'US+GB')).toBe(true);
    const found = await backups(dir, TRENDING_MONITOR_FILE);
    expect(found).toHaveLength(1);
    expect(await readFile(join(dir, found[0]!), 'utf8')).toBe(content);
    expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(1);
  });

  it('refuses to overwrite a state file that exists but cannot be read', async () => {
    const dir = await tmp('gtfa-tm-unreadable-');
    // A directory at the state path makes readFile fail with EISDIR (not ENOENT) on every platform and uid.
    await mkdir(join(dir, TRENDING_MONITOR_FILE));
    const store = new TrendingMonitorStore(dir);
    await expect(store.saveRule(rule)).rejects.toThrow(/refusing to overwrite/);
    expect(await backups(dir, TRENDING_MONITOR_FILE)).toEqual([]);
    expect((await store.load()).rules.length).toBe(2);
  });
});

describe('RadarStore corrupt-state preservation', () => {
  it('treats a missing file as a clean first scan without a backup', async () => {
    const dir = await tmp('gtfa-radar-missing-');
    const store = new RadarStore(dir);
    await store.addToWatchPool({ term: 'alpha' });
    expect(await backups(dir, RADAR_STATE_FILE)).toEqual([]);
    expect((await store.load()).watchPool.map(e => e.name)).toEqual(['alpha']);
  });

  it.each([
    ['invalid JSON', '{"version":1,"items":[],"watchPool":[{"name":"keep me"'],
    ['wrong shape', JSON.stringify({ version: 1, items: 'nope', watchPool: [{ name: 'keep me' }] })],
  ])('load() leaves a %s file untouched; update() quarantines it before resetting', async (_label, content) => {
    const dir = await tmp('gtfa-radar-corrupt-');
    const file = join(dir, RADAR_STATE_FILE);
    await writeFile(file, content);
    const store = new RadarStore(dir);
    expect((await store.load()).watchPool).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(content);
    expect(await backups(dir, RADAR_STATE_FILE)).toEqual([]);

    await store.addToWatchPool({ term: 'beta' });
    const found = await backups(dir, RADAR_STATE_FILE);
    expect(found).toHaveLength(1);
    expect(await readFile(join(dir, found[0]!), 'utf8')).toBe(content);
    expect((await store.load()).watchPool.map(e => e.name)).toEqual(['beta']);
  });

  it('keeps a valid state intact and refuses to overwrite an unreadable one', async () => {
    const dir = await tmp('gtfa-radar-unreadable-');
    await mkdir(join(dir, RADAR_STATE_FILE));
    const store = new RadarStore(dir);
    await expect(store.addToWatchPool({ term: 'gamma' })).rejects.toThrow(/refusing to overwrite/);
    expect(await backups(dir, RADAR_STATE_FILE)).toEqual([]);

    const dir2 = await tmp('gtfa-radar-valid-');
    const store2 = new RadarStore(dir2);
    await store2.save({ ...emptyRadarState(), watchPool: [] });
    await store2.addToWatchPool({ term: 'delta' });
    expect(await backups(dir2, RADAR_STATE_FILE)).toEqual([]);
  });
});

describe('multi-geo partial refresh', () => {
  it('carries a failed geo forward and does not report it as NEW on recovery (US+GB)', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-partial-'));
    const saved = await store.saveRule(rule);
    const ruleId = saved.rules.at(-1)!.id;
    let gbDown = false;
    let usRows = [{ title: 'Alpha', query: 'alpha', volume: 10_000 }];
    const transport = vi.fn(async (req: { url: string }) => {
      const geo = new URL(req.url).searchParams.get('geo')!;
      if (geo === 'GB' && gbDown) throw new Error('socket hang up');
      const rows = geo === 'GB' ? [{ title: 'Gordon', query: 'gordon', volume: 20_000 }] : usRows;
      return { status: 200, headers: {}, body: html(rows.map(r => ({ ...r, geo }))) };
    });
    const run = () => refreshMonitorRule({ store, ruleId, localTransport: transport, minIntervalMs: 0 });

    const first = await run();
    expect(first.snapshot.status).toBe('ok');
    expect(first.snapshot.unreadCount).toBe(0);

    gbDown = true;
    usRows = [{ title: 'Alpha', query: 'alpha', volume: 10_000 }, { title: 'Beta', query: 'beta', volume: 5_000 }];
    const partial = await run();
    expect(partial.snapshot.status).toBe('partial');
    expect(partial.snapshot.items.map(i => `${i.geo}:${i.title}:${i.diffStatus}`).sort())
      .toEqual(['GB:Gordon:steady', 'US:Alpha:steady', 'US:Beta:new']);
    expect(partial.snapshot.unreadCount).toBe(1);

    gbDown = false;
    const recovered = await run();
    expect(recovered.snapshot.status).toBe('ok');
    expect(recovered.snapshot.items.map(i => `${i.geo}:${i.title}:${i.diffStatus}`).sort())
      .toEqual(['GB:Gordon:steady', 'US:Alpha:steady', 'US:Beta:steady']);
    expect(recovered.snapshot.newCount).toBe(0);
    expect(recovered.snapshot.unreadCount).toBe(1);
  });

  it('does not resurrect items of an ok geo that disappeared upstream', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-partial-drop-'));
    const ruleId = (await store.saveRule(rule)).rules.at(-1)!.id;
    let phase = 0;
    const transport = vi.fn(async (req: { url: string }) => {
      const geo = new URL(req.url).searchParams.get('geo')!;
      if (geo === 'GB' && phase === 1) throw new Error('socket hang up');
      const rows = geo === 'US' && phase === 1 ? [{ title: 'Beta', query: 'beta' }] : [{ title: geo === 'US' ? 'Alpha' : 'Gordon', query: geo === 'US' ? 'alpha' : 'gordon' }];
      return { status: 200, headers: {}, body: html(rows.map(r => ({ ...r, geo }))) };
    });
    await refreshMonitorRule({ store, ruleId, localTransport: transport, minIntervalMs: 0 });
    phase = 1;
    const partial = await refreshMonitorRule({ store, ruleId, localTransport: transport, minIntervalMs: 0 });
    expect(partial.snapshot.items.map(i => `${i.geo}:${i.title}`).sort()).toEqual(['GB:Gordon', 'US:Beta']);
  });
});

describe('monitor 429 pause honours Retry-After', () => {
  it('computes max(30 min, Retry-After) with a 24 h cap', () => {
    expect(monitorBackoffMs(undefined)).toBe(30 * 60_000);
    expect(monitorBackoffMs(0)).toBe(30 * 60_000);
    expect(monitorBackoffMs(60)).toBe(30 * 60_000);
    expect(monitorBackoffMs(2 * 3600)).toBe(2 * 3_600_000);
    expect(monitorBackoffMs(30 * 24 * 3600)).toBe(24 * 3_600_000);
    expect(monitorBackoffMs(Number.NaN)).toBe(30 * 60_000);
  });

  it('extends the persisted pause beyond 30 min when Google sends a longer Retry-After', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-retry-after-'));
    const [a] = (await store.load()).rules;
    const before = Date.now();
    const long = await refreshMonitorRule({ store, ruleId: a!.id, localTransport: vi.fn(async () => ({ status: 429, headers: { 'retry-after': '7200' }, body: '' })), minIntervalMs: 0 });
    expect(long.snapshot.errorCode).toBe('RATE_LIMITED');
    const pausedMs = Date.parse(long.state.pausedUntil!) - before;
    expect(pausedMs).toBeGreaterThanOrEqual(7200 * 1000 - 50);
    expect(pausedMs).toBeLessThan(7200 * 1000 + 5000);

    const shortStore = new TrendingMonitorStore(await tmp('gtfa-tm-retry-after-short-'));
    const short = await refreshMonitorRule({ store: shortStore, ruleId: (await shortStore.load()).rules[1]!.id, localTransport: vi.fn(async () => ({ status: 429, headers: { 'retry-after': '5' }, body: '' })), minIntervalMs: 0 });
    const shortMs = Date.parse(short.state.pausedUntil!) - Date.now();
    expect(shortMs).toBeGreaterThan(29 * 60_000);
    expect(shortMs).toBeLessThanOrEqual(30 * 60_000);
  });

  it('never shortens a longer live pause when a later rate-limit hit has a short or missing Retry-After', async () => {
    const store = new TrendingMonitorStore(await tmp('gtfa-tm-no-shrink-'));
    const [a, b] = (await store.load()).rules;
    const long = await refreshMonitorRule({ store, ruleId: a!.id, localTransport: vi.fn(async () => ({ status: 429, headers: { 'retry-after': '7200' }, body: '' })), minIntervalMs: 0 });
    const longUntil = long.state.pausedUntil!;
    const short = await refreshMonitorRule({ store, ruleId: b!.id, localTransport: vi.fn(async () => ({ status: 429, headers: {}, body: '' })), minIntervalMs: 0 });
    expect(short.snapshot.errorCode).toBe('RATE_LIMITED');
    expect(short.state).toMatchObject({ pausedUntil: longUntil, pausedRuleId: a!.id });
    expect((await store.load()).pausedUntil).toBe(longUntil);

    // A longer new deadline still extends the pause.
    const longer = await refreshMonitorRule({ store, ruleId: b!.id, localTransport: vi.fn(async () => ({ status: 429, headers: { 'retry-after': '10800' }, body: '' })), minIntervalMs: 0 });
    expect(Date.parse(longer.state.pausedUntil!)).toBeGreaterThan(Date.parse(longUntil));
    expect(longer.state.pausedRuleId).toBe(b!.id);
  });
});
