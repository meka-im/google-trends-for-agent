#!/usr/bin/env node
import { runAskCli } from './ask-cli.js';
import { runSnapshotCli } from './snapshot-cli.js';
import { runTrendingCli } from './trending-cli.js';
import { parseArgs } from 'node:util';
import { queryTrends, batchTrends, errorResponse, type TrendsResponse } from './api.js';
import { formatGTrendsExport } from './export.js';
import { planTrendsRequest } from './input.js';
import { publicInput } from './core.js';
import { filterInput, resolveFilter } from './filter.js';
import { compareEnvelope, createTools, findDuplicateKeyword, schemaRejectionEnvelope } from './tools.js';
import { runDoctorCli } from './doctor-cli.js';
import { runBaselinesCli } from './baselines-cli.js';
import { resolveRuntimeEgress, wrapToolsWithEgress } from './egress.js';
import { resolveEgress } from './options.js';
import { loadBaselinesFromEnv } from './traffic.js';
import { VERSION } from './version.js';

const help = `gtfa — Search-interest signals for AI agents — an unofficial Google Trends client

Usage:
  gtfa ask <term> [--validate] [--diff] [--fresh] [--points]   One term: interest, Popular + Rising, regions (ask --help)
  gtfa snapshot <term> [--json] [--svg] [--tz IANA]        Calibrated searches/day + chart path (snapshot --help)
  gtfa compare <kw> [<kw> ...] [--calibrate]        Relative interest for 1-5 distinct keywords (add --calibrate for searches/day)
  gtfa --query coffee [--query tea] [options]       Same as compare (default mode)
  gtfa now --geo SG [--json]                        Trending Now (now --help); --hours = trending window 4|24|48|168
  gtfa baselines [--sync] [--json]                  Inspect or manually sync MEKA calibration baselines
  gtfa doctor [--json]                              Check Node, Google Trends reachability, proxy, and one fetch
Ask batch input (--validate --from FILE|-):
  JSON string, object (name/term/keyword, in that order), or mixed array;
  wrappers: {leads|rows|keywords|table: [...]}. Example: ["sora",{"term":"nano banana"}]
  Optional metadata: variants (string[]), source, url, firstSeen (strings); preserved, not queried.
  All rows use CLI filters; per-row geo/time are ignored. See ask --help.
Options for compare / default mode:
  --url URL           Explore URL (repeatable; multiple URLs run sequentially)
  --geo US            Country or region
  --time "today 1-m"   Relative time range
  --start YYYY-MM-DD --end YYYY-MM-DD
  --types LIST        Comma-separated data types:
                      interestOverTime,interestByCity,interestByMetro,
                      interestBySubregion,relatedQueries,relatedTopics
  --format json|csv   Output format (default json)
  --json              Agent envelope JSON (compare/default mode)
  --calibrate         With compare: run multi-tier MEKA batch volume calibration
  --egress MODE       local (default) | actor-public | actor-own (or GTFA_EGRESS)
  --actor ID          Apify Actor id for actor-own (or GTFA_APIFY_ACTOR)
  --timeout MS        Request timeout
  --retries N         Retry count
  --min-interval MS   Request spacing (default 1000)
  --pretty            Indent JSON
  --help              Show help
  --version           Show version

Examples:
  gtfa ask "nano banana" --validate --diff
  gtfa snapshot Astra --json
  gtfa compare coffee tea --geo US
  gtfa --query coffee --query tea --geo US
  gtfa now --geo SG --hours 24
  gtfa doctor --json
  gtfa help now

  GTFA_BASELINES=/path/baselines.json overrides anchor baselines for ask --validate and snapshot.

Exit codes: 0 success, 1 upstream failure, 2 partial, 3 blocked/rate limited, 4 invalid input`;
function exitCode(results: TrendsResponse[]): number {
  if (results.some(r => ['BLOCKED', 'RATE_LIMITED'].includes(r.error?.code ?? ''))) return 3;
  if (results.some(r => ['INVALID_INPUT', 'INVALID_COMBINATION'].includes(r.error?.code ?? ''))) return 4;
  if (results.every(r => r.status === 'ok')) return 0;
  if (results.some(r => r.status === 'partial' || r.status === 'ok')) return 2;
  return 1;
}
async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  let format: 'json' | 'csv' = 'json';
  let pretty = false;
  let json = rawArgs.includes('--json');
  let result: unknown;
  let results: TrendsResponse[];
  try {
    const { values } = parseArgs({ options: {
      query: { type: 'string', multiple: true }, url: { type: 'string', multiple: true },
      geo: { type: 'string' }, time: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' },
      types: { type: 'string' }, format: { type: 'string', default: 'json' }, json: { type: 'boolean' },
      calibrate: { type: 'boolean' }, egress: { type: 'string' }, actor: { type: 'string' },
      timeout: { type: 'string' }, retries: { type: 'string' }, 'min-interval': { type: 'string' },
      pretty: { type: 'boolean' }, help: { type: 'boolean' }, version: { type: 'boolean' },
    } });
    if (values.help) { console.log(process.stdout.isTTY && !values.json ? help : JSON.stringify({ help })); return; }
    if (values.version) { console.log(JSON.stringify({ name: 'google-trends-for-agent', version: VERSION })); return; }
    if (values.format !== 'json' && values.format !== 'csv') throw new Error('format must be json or csv');
    json = values.json ?? false;
    format = json ? 'json' : values.format;
    pretty = values.pretty ?? false;
    const numeric = (value: string): number => { if (!/^\d+$/.test(value)) throw new Error('numeric flags require non-negative integers'); return Number(value); };
    // Local queries inherit configured filters; Explore URLs keep their own missing-value defaults.
    const defaults = resolveFilter({ ...(values.geo !== undefined ? { geo: values.geo } : {}), ...(values.time !== undefined ? { time: values.time } : {}) });
    const defaultInput = filterInput(defaults);
    const { timeRange: defaultTimeRange, ...defaultsWithoutTime } = defaultInput;
    const requestDefaults = values.url
      ? {}
      : values.time !== undefined || values.start !== undefined || values.end !== undefined
        ? defaultsWithoutTime
        : { ...defaultsWithoutTime, timeRange: defaultTimeRange };
    if (values.query) {
      const dup = findDuplicateKeyword(values.query);
      if (dup !== undefined) throw new Error(`duplicate keyword: "${dup.trim()}"; each keyword must be unique`);
    }
    const plan = await planTrendsRequest({
      ...requestDefaults,
      ...(values.query ? { queries: values.query } : {}), ...(values.url ? { urls: values.url } : {}),
      ...(values.geo !== undefined ? { geo: values.geo } : {}), ...(values.time !== undefined ? { timeRange: values.time } : {}),
      ...(values.start !== undefined ? { startDate: values.start } : {}), ...(values.end !== undefined ? { endDate: values.end } : {}),
      ...(values.types !== undefined ? { dataTypes: values.types.split(',') } : {}),
      ...(values.timeout !== undefined ? { timeoutMs: numeric(values.timeout) } : {}),
      ...(values.retries !== undefined ? { maxRetries: numeric(values.retries) } : {}),
    });
    const options = values['min-interval'] !== undefined ? { minIntervalMs: numeric(values['min-interval']) } : {};
    if (values.egress !== undefined && !values.egress.trim()) {
      throw new Error('egress must be local, actor-public, or actor-own');
    }
    const rawEgress = values.egress ?? process.env.GTFA_EGRESS;
    if (resolveEgress(rawEgress).notice === 'unknown') {
      throw new Error(`invalid egress "${String(rawEgress).trim()}"; expected local, actor-public, or actor-own`);
    }
    if (values.actor !== undefined && !values.actor.trim()) {
      throw new Error('actor must not be empty');
    }
    const runtimeEgress = resolveRuntimeEgress({ egress: values.egress as never, apifyActor: values.actor });
    if (values.calibrate || runtimeEgress.egress !== 'local') {
      if (plan.inputs.length > 1) {
        throw new Error('multi-URL batches are not supported with --calibrate or Actor egress');
      }
      const input = plan.inputs[0];
      if (input.timeRange === null || values.start !== undefined || values.end !== undefined) {
        throw new Error('custom --start/--end date ranges are not supported with --calibrate or Actor egress');
      }
      if (input.dataTypes.length !== 1 || input.dataTypes[0] !== 'interestOverTime') {
        throw new Error('--types other than interestOverTime is not supported with --calibrate or Actor egress');
      }
      if (input.category !== 0 || input.searchType !== 'web' || input.locale !== 'en-US' || input.timezoneOffsetMinutes !== 0) {
        throw new Error('non-default category, searchType, locale, or timezone filters are not supported with --calibrate or Actor egress');
      }
      if (values.retries !== undefined) {
        throw new Error('--retries is not supported with --calibrate or Actor egress');
      }
      const baselines = await loadBaselinesFromEnv();
      const baseTools = createTools({ ...options, ...(baselines ? { baselines } : {}) });
      const tool = wrapToolsWithEgress(baseTools, {
        egress: runtimeEgress.egress,
        apifyToken: runtimeEgress.apifyToken,
        apifyActor: runtimeEgress.apifyActor,
        ...(baselines ? { baselines } : {}),
      }).find(item => item.name === 'trends_compare')!;
      const toolResult = await tool.execute({
        keywords: input.queries,
        geo: input.geo,
        time: input.timeRange,
        ...(values.calibrate ? { calibrate: true } : {}),
        ...(values.timeout !== undefined ? { timeoutMs: numeric(values.timeout) } : {}),
      });
      const errObj = toolResult.error && typeof toolResult.error === 'object' ? toolResult.error as TrendsResponse['error'] : undefined;
      const status = toolResult.ok ? (toolResult.status === 'partial' ? 'partial' : 'ok') : 'error';
      results = [{ status, input, ...(errObj ? { error: errObj } : {}), meta: { fetchedAt: new Date().toISOString(), upstreamRequests: 0, durationMs: 0, warnings: [] } }];
      if (format === 'csv') {
        const series = Array.isArray(toolResult.series)
          ? toolResult.series as Array<{ points?: Array<{ t: string; value: number }>; average?: number | null }>
          : [];
        const timeline = (series[0]?.points ?? []).map((p, idx) => ({
          time: p.t,
          values: series.map(s => s.points?.[idx]?.value ?? 0),
        }));
        const averages = series.map(s => s.average ?? 0);
        result = {
          status,
          input,
          ...(toolResult.ok ? { data: { interestOverTime: { timeline, averages } } } : {}),
          ...(errObj ? { error: errObj } : {}),
          meta: toolResult.meta ?? results[0].meta,
          ...(toolResult.batchVolume !== undefined ? { batchVolume: toolResult.batchVolume } : {}),
        };
      } else {
        result = toolResult;
      }
    } else if (plan.batch) {
      const batch = await batchTrends(plan.inputs.map(publicInput), options);
      result = json ? batch.results.map((r, i) => { const inp = plan.inputs[i]; return compareEnvelope(inp.queries, r, { geo: inp.geo, time: inp.timeRange ?? `${inp.startDate} ${inp.endDate}` }); }) : batch; results = batch.results;
    } else {
      const input = plan.inputs[0], response = await queryTrends(publicInput(input), options);
      result = json ? compareEnvelope(input.queries, response, { geo: input.geo, time: input.timeRange ?? `${input.startDate} ${input.endDate}` }) : response;
      results = [response];
    }
  } catch (error) {
    const response = errorResponse(null, error instanceof Error && 'code' in error && error.code === 'INVALID_COMBINATION' ? 'INVALID_COMBINATION' : 'INVALID_INPUT', error instanceof Error ? error.message : 'invalid input');
    result = json ? schemaRejectionEnvelope(error instanceof Error ? error.message : 'invalid input') : response; results = [response];
  }
  console.log(format === 'json' ? JSON.stringify(result, null, pretty ? 2 : undefined) : (await formatGTrendsExport(result, format)).body);
  process.exitCode = exitCode(results);
  for (const response of results) if (response.error) console.error(`${response.error.code}: ${response.error.message}`);
}
if (process.argv[2] === 'help') {
  const topic = process.argv[3];
  const rest = process.argv.slice(4);
  process.argv.splice(
    2,
    process.argv.length - 2,
    ...(['now', 'ask', 'snapshot', 'doctor', 'baselines'].includes(topic)
      ? [topic, '--help', ...rest]
      : topic === 'compare'
        ? ['--help', ...rest]
        : process.argv.length === 3
          ? ['--help']
          : ['--invalid-help-topic']),
  );
}
if (process.argv[2] === 'compare') {
  const rest = process.argv.slice(3), keywords: string[] = [], flags: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--') {
      keywords.push(...rest.slice(i + 1));
      break;
    }
    if (rest[i].startsWith('--')) {
      flags.push(rest[i]);
      if (!['--pretty', '--json', '--help', '--version', '--calibrate'].includes(rest[i]) && !rest[i].includes('=') && i + 1 < rest.length) {
        flags.push(rest[++i]);
      }
    } else {
      keywords.push(rest[i]);
    }
  }
  process.argv.splice(2, process.argv.length - 2, ...keywords.map(k => `--query=${k}`), ...flags);
}
if (process.argv[2] === 'ask') {
  const result = await runAskCli(process.argv.slice(3));
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exitCode = result.code;
} else if (process.argv[2] === 'now') {
  const result = await runTrendingCli(process.argv.slice(3));
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exitCode = result.code;
} else if (process.argv[2] === 'snapshot') {
  const result = await runSnapshotCli(process.argv.slice(3));
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exitCode = result.code;
} else if (process.argv[2] === 'baselines') {
  const result = await runBaselinesCli(process.argv.slice(3));
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exitCode = result.code;
} else if (process.argv[2] === 'doctor') {
  const result = await runDoctorCli(process.argv.slice(3));
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exitCode = result.code;
} else void main();
