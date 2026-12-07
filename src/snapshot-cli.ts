import { parseArgs } from 'node:util';
import { TIME_RANGES } from './core.js';
import { resolveFilter } from './filter.js';
import { SnapshotStore } from './snapshot.js';
import { fetchTrafficSnapshot, trafficSnapshotEnvelope, trafficSnapshotError } from './trends-snapshot.js';
import { queryTrends } from './api.js';
import { loadBaselinesFromEnv, type Baselines } from './traffic.js';
import { resolveTimeZone } from './timezone.js';
import { DEFAULT_EXPLORE_TIMEOUT_MS } from './client.js';
import { createTools } from './tools.js';
import { resolveRuntimeEgress, wrapToolsWithEgress } from './egress.js';
import { resolveEgress } from './options.js';
import { volumeFilter } from './dashboard-volume.js';
import { applySnapshotMultiTierCalibration } from './snapshot-calibration.js';

export const snapshotHelp = `Usage: gtfa snapshot <term> [options]
  One term + a shared-scale anchor comparison -> calibrated searches/day estimate,
  traffic series, related queries, verdict, and chart file paths for the requested
  window plus an always-on now 7-d curve (chart7d / traffic7d); --svg embeds SVG text.
  --geo US --time "now 7-d"          Explore filter (all categories, web)
  --anchor TERM                     Anchor override; default automatic by region and time window
  --fresh                           Force live data
  --max-age MIN                     Reuse saved snapshots younger than MIN minutes (default 360)
  --timeout MS                      Per-request timeout (integer 1000-60000; Explore default ${DEFAULT_EXPLORE_TIMEOUT_MS})
  --store DIR                       Snapshot storage (default GTFA_SNAPSHOT_DIR, then .gtfa/snapshots)
  --chart-dir DIR                   SVG output directory (default GTFA_CHART_DIR, then .gtfa/charts)
  --egress MODE                     local (default) | actor-public | actor-own (or GTFA_EGRESS)
  --actor ID                        Apify Actor id for actor-own (or GTFA_APIFY_ACTOR)
  --tz <IANA>                       Chart time zone (default GTFA_TZ, then UTC)
  --svg                             Embed inline SVG text (default: svg is "", path is kept)
  --points                          Include full series.points, anchorPoints, and calibration points (default: omitted)
  --json                            Agent envelope JSON (same as trends_snapshot)
  --pretty                          Indent JSON
  Environment: GTFA_BASELINES=/path/baselines.json overrides anchor baselines;
               GTFA_SNAPSHOT_DIR and GTFA_CHART_DIR set default --store / --chart-dir
  --help`;

function timeoutValue(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1000 || value > 60000) {
    throw new Error('timeout must be an integer between 1000 and 60000');
  }
  return value;
}

function maxAgeValue(raw: string | undefined): number {
  if (raw === undefined) return 360;
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!trimmed || !Number.isFinite(value) || value < 0) {
    throw new Error('invalid max-age');
  }
  return value;
}

function formatSnapshotText(envelope: Omit<Awaited<ReturnType<typeof trafficSnapshotEnvelope>>, 'series'> & { series?: unknown }): string {
  const weekTraffic = envelope.traffic7d, weekChart = envelope.chart7d;
  const lines = [
    envelope.summary,
    `filter: ${envelope.filter.geo} · ${envelope.filter.time} · ${envelope.filter.property} · category ${envelope.filter.category}`,
    `anchor: ${envelope.anchor.term} = ${envelope.anchor.dailySearches ?? 'n/a'} searches/day (level ${envelope.anchor.level ?? 'n/a'}, ${envelope.anchor.ratio ?? 'n/a'}×)`,
    `traffic: avg ${envelope.traffic.average ?? 'n/a'} / latest ${envelope.traffic.latest ?? 'n/a'} / settled ${envelope.traffic.settledLatest ?? 'n/a'} / peak ${envelope.traffic.peak ?? 'n/a'} / low-high ${envelope.traffic.low ?? 'n/a'}-${envelope.traffic.high ?? 'n/a'}`,
    `verdict: ${envelope.verdict.label} (${envelope.verdict.confidence}) — ${envelope.verdict.reasons.join('; ')}`,
    `chart: ${envelope.chart.path ?? (envelope.chart.svg ? 'inline only' : 'unavailable')}`,
    `anchor7d: ${envelope.anchor7d.term} = ${envelope.anchor7d.dailySearches ?? 'n/a'} searches/day (level ${envelope.anchor7d.level ?? 'n/a'}, ${envelope.anchor7d.ratio ?? 'n/a'}×)`,
    `traffic7d: avg ${weekTraffic.average ?? 'n/a'} / latest ${weekTraffic.latest ?? 'n/a'} / settled ${weekTraffic.settledLatest ?? 'n/a'} / peak ${weekTraffic.peak ?? 'n/a'} / low-high ${weekTraffic.low ?? 'n/a'}-${weekTraffic.high ?? 'n/a'}`,
    `chart7d: ${weekChart.path ?? (weekChart.svg ? 'inline only' : 'unavailable')}`,
    ...envelope.tables.popular.slice(0, 5).map(r => `popular #${r.rank} ${r.query}: ${r.formattedValue}${r.estDaily === null ? '' : ` (~${r.estDaily}/day)`}`),
    ...envelope.tables.rising.slice(0, 5).map(r => `rising  #${r.rank} ${r.query}: ${r.formattedValue}${r.estDaily === null ? '' : ` (~${r.estDaily}/day)`}`),
  ];
  return lines.join('\n');
}

function withTimeout(query: typeof queryTrends, timeoutMs: number | undefined): typeof queryTrends {
  if (timeoutMs === undefined) return query;
  return (input, options) => {
    const body = input && typeof input === 'object' && !Array.isArray(input)
      ? { ...(input as Record<string, unknown>), timeoutMs }
      : input;
    return query(body, options);
  };
}

/** `snapshot` command: calibrated traffic estimate, chart, and related queries. */
export async function runSnapshotCli(args: string[], options: { query?: typeof queryTrends; baselines?: Baselines; chartDir?: string | null } = {}) {
  let json = false, pretty = false;
  try {
    const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
      geo: { type: 'string' }, time: { type: 'string' }, anchor: { type: 'string' }, 'max-age': { type: 'string' },
      store: { type: 'string' }, 'chart-dir': { type: 'string' }, egress: { type: 'string' }, actor: { type: 'string' },
      tz: { type: 'string' }, json: { type: 'boolean' }, pretty: { type: 'boolean' }, svg: { type: 'boolean' },
      points: { type: 'boolean' }, fresh: { type: 'boolean' }, timeout: { type: 'string' }, help: { type: 'boolean' },
    } });
    json = v.json ?? false; pretty = v.pretty ?? false;
    if (v.help) return { code: 0, stdout: process.stdout.isTTY && !v.json ? snapshotHelp : JSON.stringify({ help: snapshotHelp }), stderr: '' };
    const timeoutMs = timeoutValue(v.timeout);
    if (v.egress !== undefined && !v.egress.trim()) throw new Error('egress must be local, actor-public, or actor-own');
    const rawEgress = v.egress ?? process.env.GTFA_EGRESS;
    if (resolveEgress(rawEgress).notice === 'unknown') {
      throw new Error(`invalid egress "${String(rawEgress).trim()}"; expected local, actor-public, or actor-own`);
    }
    if (v.actor !== undefined && !v.actor.trim()) throw new Error('actor must not be empty');
    if (v.store !== undefined && !v.store.trim()) throw new Error('store must not be empty');
    if (v['chart-dir'] !== undefined && !v['chart-dir'].trim()) throw new Error('chart-dir must not be empty');
    if (v.anchor !== undefined && !v.anchor.trim()) throw new Error('anchor must not be empty');
    if (v.time !== undefined && !(TIME_RANGES as readonly string[]).includes(v.time)) {
      throw new Error(`time must be one of: ${TIME_RANGES.join(', ')}`);
    }
    const maxAge = maxAgeValue(v['max-age']);
    const runtimeEgress = resolveRuntimeEgress({ egress: v.egress as never, apifyActor: v.actor });
    const term = positionals.join(' ').trim();
    if (!term) throw new Error('provide a term');
    const filter = resolveFilter({ geo: v.geo, time: v.time, category: 0, property: '' });
    const timeZone = resolveTimeZone(v.tz);
    const baselines = options.baselines ?? await loadBaselinesFromEnv();
    const snapshotDir = v.store?.trim() || process.env.GTFA_SNAPSHOT_DIR?.trim() || undefined;
    const chartDir = v['chart-dir'] !== undefined ? v['chart-dir'].trim() : options.chartDir !== undefined ? options.chartDir : (process.env.GTFA_CHART_DIR?.trim() || undefined);
    if (!options.query && runtimeEgress.egress !== 'local') {
      if (v['max-age'] !== undefined && maxAge !== 360) throw new Error('--max-age is not supported with Actor egress');
      const tool = wrapToolsWithEgress(createTools({
        ...(baselines ? { baselines } : {}),
        ...(snapshotDir ? { snapshotDir } : {}),
        ...(chartDir !== undefined ? { chartDir } : {}),
      }), {
        egress: runtimeEgress.egress,
        apifyToken: runtimeEgress.apifyToken,
        apifyActor: runtimeEgress.apifyActor,
        ...(baselines ? { baselines } : {}),
        ...(snapshotDir ? { snapshotDir } : {}),
        ...(chartDir !== undefined ? { chartDir } : {}),
      }).find(item => item.name === 'trends_snapshot')!;
      const envelope = await tool.execute({
        term,
        geo: filter.geo,
        time: filter.time,
        ...(v.anchor ? { anchor: v.anchor.trim() } : {}),
        fresh: Boolean(v.fresh),
        svg: v.svg === true,
        points: v.points === true,
        ...(v.tz ? { tz: v.tz } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }) as Omit<Awaited<ReturnType<typeof trafficSnapshotEnvelope>>, 'series'> & { series?: unknown; error?: { code?: string; message?: string } };
      const code = !envelope.ok
        ? (['BLOCKED', 'RATE_LIMITED'].includes(envelope.error?.code ?? '') ? 3 : envelope.error?.code === 'INVALID_INPUT' ? 4 : 1)
        : envelope.status === 'partial' ? 2 : 0;
      const stderr = !envelope.ok ? `${envelope.error?.code ?? 'ERROR'}: ${envelope.error?.message ?? envelope.status}` : '';
      if (!json && envelope.ok) return { code, stdout: formatSnapshotText(envelope), stderr };
      return { code, stdout: JSON.stringify(envelope, null, pretty ? 2 : undefined), stderr };
    }
    const query = withTimeout(options.query ?? queryTrends, timeoutMs);
    const store = new SnapshotStore(snapshotDir);
    const result = await fetchTrafficSnapshot(term, {
      filter, store, anchor: v.anchor?.trim(), baselines, maxAgeMin: maxAge, query, timeZone,
      refresh: v.fresh ? 'always' : undefined,
    });
    const baseEnvelope = await trafficSnapshotEnvelope(result.snapshot, {
      cached: result.source === 'cache', ageMin: result.ageMin, baselines,
      week: result.week, timeZone, ...(result.weekError ? { weekError: result.weekError } : {}), ...(v.anchor ? { weekAnchor: v.anchor.trim() } : {}),
      ...(chartDir !== undefined ? { chartDir } : {}), svg: v.svg === true,
    });
    const volFilter = volumeFilter(filter.geo, filter.time);
    const envelope = await applySnapshotMultiTierCalibration(result.snapshot, baseEnvelope, {
      ...(v.anchor ? { anchor: v.anchor.trim() } : {}),
      ...(baselines ? { baselines } : {}),
      svg: v.svg === true,
      points: v.points === true,
      runCompare: keywords => query({
        queries: keywords,
        geo: volFilter.geo,
        timeRange: filter.time,
        category: 0,
        searchType: 'web',
        dataTypes: ['interestOverTime'],
      }),
    });
    const code = !envelope.ok
      ? (['BLOCKED', 'RATE_LIMITED'].includes(envelope.error?.code ?? '') ? 3 : envelope.error?.code === 'INVALID_INPUT' ? 4 : 1)
      : envelope.status === 'partial' ? 2 : 0;
    const stderr = !envelope.ok ? `${envelope.error?.code ?? 'ERROR'}: ${envelope.error?.message ?? envelope.status}` : '';
    if (json || !envelope.ok) return { code, stdout: JSON.stringify(envelope, null, pretty ? 2 : undefined), stderr };
    return { code, stdout: formatSnapshotText(envelope), stderr };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { code: 4, stdout: JSON.stringify(trafficSnapshotError('', message), null, pretty ? 2 : undefined), stderr: `INVALID_INPUT: ${message}` };
  }
}
