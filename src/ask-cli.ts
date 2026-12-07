import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { MAX_CATEGORY, TIME_RANGES } from './core.js';
import { validateTerms, parseLeadInput, type LeadInput } from './validate.js';
import { resolveFilter } from './filter.js';
import { SnapshotStore, askTerm, snapshotDiff, type TermSnapshot } from './snapshot.js';
import { queryTrends } from './api.js';
import { askEnvelope, blockedVerdict, createTools, SCHEMA_VERSION, verdictEnvelope, schemaRejectionEnvelope } from './tools.js';
import { loadBaselinesFromEnv, type Baselines } from './traffic.js';
import { fetchTrending } from './trending.js';
import { DEFAULT_EXPLORE_TIMEOUT_MS } from './client.js';
import { resolveRuntimeEgress, wrapToolsWithEgress } from './egress.js';
import { resolveEgress } from './options.js';

export const askHelp = `Usage: gtfa ask <term> [options]
  Returns interest, popular (Top) and rising related queries, and regions for one term.
  --validate          Add a calibrated verdict (spiking, rising, steady, flat, no_data, blocked)
  --from FILE|-       With --validate: read JSON from a file or stdin (-), e.g. ["sora",{"term":"nano banana"}]
                      Accepts a string, object (name/term/keyword, in that order), or mixed array;
                      wrappers: {leads|rows|keywords|table: [...]}. Optional metadata:
                      variants (string[]), source, url, firstSeen (strings); preserved, not queried.
                      All rows use CLI filters; per-row geo/time are ignored.
  --anchor TERM       Anchor override; default automatic by region and time window; --no-anchor to skip
  --trending          With --validate: also check Trending Now
  --diff              Fetch fresh and save, then diff vs the previous snapshot; implies JSON, overrides --refresh
  --points            Include the full interest series (omitted by default to keep agent context small)
  --full              Include full regions and diff.regionMoves (default: top 10)
  --fresh             Force live data; --refresh always|never|if-stale
  --max-age MIN       Reuse saved snapshots younger than MIN minutes (default 360)
  --timeout MS        Per-request timeout (integer 1000-60000; Explore default ${DEFAULT_EXPLORE_TIMEOUT_MS})
  --geo US --time "now 7-d" --category N --property ""
  --store DIR         Snapshot storage (default GTFA_SNAPSHOT_DIR, then .gtfa/snapshots)
  --egress MODE       local (default) | actor-public | actor-own (or GTFA_EGRESS)
  --actor ID          Apify Actor id for actor-own (or GTFA_APIFY_ACTOR)
  --json              Agent envelope JSON (ask/validate; --diff implies JSON; --validate without --json prints a table)
  --pretty            Indent JSON output; --validate without --json still prints a table
  Environment: GTFA_BASELINES=/path/baselines.json overrides anchor baselines;
               GTFA_SNAPSHOT_DIR sets default --store`;

/** Map an ask/validation envelope to the documented CLI exit code. */
function envelopeExitCode(e: { ok?: boolean; status?: string; error?: { code?: string } }): number {
  const code = e.error?.code ?? '';
  if (code === 'BLOCKED' || code === 'RATE_LIMITED' || e.status === 'blocked') return 3;
  if (code === 'INVALID_INPUT' || code === 'INVALID_COMBINATION') return 4;
  if (e.status === 'partial') return 2;
  if (e.ok === false || e.status === 'error' || code) return 1;
  return 0;
}

function batchExitCode(envelopes: Array<{ ok?: boolean; status?: string; error?: { code?: string } }>): number {
  const codes = envelopes.map(envelopeExitCode);
  if (codes.includes(3)) return 3;
  if (codes.includes(4)) return 4;
  if (codes.every(c => c === 0)) return 0;
  if (codes.some(c => c === 0 || c === 2)) return 2;
  return 1;
}

function timeoutValue(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1000 || value > 60000) {
    throw new Error('timeout must be an integer between 1000 and 60000');
  }
  return value;
}

function categoryValue(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value > MAX_CATEGORY) {
    throw new Error(`category must be an integer between 0 and ${MAX_CATEGORY}`);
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

function formatValidateTable(envelopes: Array<Record<string, unknown>>): string {
  const row = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const list = (value: unknown): Array<Record<string, unknown>> =>
    Array.isArray(value) ? value.map(row) : [];
  return [
    'term | verdict | conf | est/day | band | latest/peak | top popular | top rising | top region',
    ...envelopes.map(e => {
      const verdict = row(e.verdict);
      const traffic = row(verdict.traffic);
      const anchor = row(verdict.anchor);
      const interest = row(e.interest);
      const tables = row(e.tables);
      const freshSpike = verdict.freshSpike ? row(verdict.freshSpike) : null;
      const popular = list(tables.popular);
      const rising = list(tables.rising);
      const regions = list(e.regions);
      const label = typeof verdict.label === 'string'
        ? verdict.label
        : e.status === 'blocked' ? 'blocked' : e.ok === false ? 'error' : String(e.status ?? 'error');
      const confidence = typeof verdict.confidence === 'string'
        ? verdict.confidence
        : e.status === 'blocked' ? 'low' : '-';
      const estDay = traffic.average === null || traffic.average === undefined ? '无法估' : String(traffic.average);
      const band = typeof anchor.band === 'string' ? anchor.band : '-';
      const spikeText = freshSpike && typeof freshSpike.ratio === 'number' && typeof freshSpike.recheckAfterMin === 'number'
        ? ` ⚡${freshSpike.ratio.toFixed(0)}× recheck ~${freshSpike.recheckAfterMin}m`
        : '';
      const latestPeak = `${interest.settledLatest ?? 0}${spikeText}/${interest.peak ?? 0}`;
      return [
        String(e.term ?? ''),
        label,
        confidence,
        estDay,
        band,
        latestPeak,
        String(popular[0]?.query ?? '-'),
        String(rising[0]?.query ?? '-'),
        String(regions[0]?.name ?? '-'),
      ].join(' | ');
    }),
  ].join('\n');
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

/** `ask` command: snapshot reuse/fetch, optional verdict (--validate) and diff vs previous (--diff). */
export async function runAskCli(args: string[], options: { query?: typeof queryTrends; trendingFetch?: typeof fetchTrending; stdin?: string; baselines?: Baselines } = {}) {
  let pretty = args.includes('--pretty');
  const outputJson = (value: unknown) => JSON.stringify(value, null, pretty ? 2 : undefined);
  try {
    const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
      from: { type: 'string' }, geo: { type: 'string' }, time: { type: 'string' }, category: { type: 'string' }, property: { type: 'string' },
      anchor: { type: 'string' }, 'no-anchor': { type: 'boolean' }, trending: { type: 'boolean' }, 'max-age': { type: 'string' },
      store: { type: 'string' }, egress: { type: 'string' }, actor: { type: 'string' }, json: { type: 'boolean' }, refresh: { type: 'string' }, fresh: { type: 'boolean' },
      validate: { type: 'boolean' }, diff: { type: 'boolean' }, points: { type: 'boolean' }, full: { type: 'boolean' }, timeout: { type: 'string' }, pretty: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    pretty = v.pretty ?? false;
    if (v.help) return { code: 0, stdout: process.stdout.isTTY && !v.json ? askHelp : outputJson({ help: askHelp }), stderr: '' };
    const timeoutMs = timeoutValue(v.timeout);
    if (v.egress !== undefined && !v.egress.trim()) throw new Error('egress must be local, actor-public, or actor-own');
    const rawEgress = v.egress ?? process.env.GTFA_EGRESS;
    if (resolveEgress(rawEgress).notice === 'unknown') {
      throw new Error(`invalid egress "${String(rawEgress).trim()}"; expected local, actor-public, or actor-own`);
    }
    if (v.actor !== undefined && !v.actor.trim()) throw new Error('actor must not be empty');
    if (v.store !== undefined && !v.store.trim()) throw new Error('store must not be empty');
    if (v.anchor !== undefined && !v.anchor.trim()) throw new Error('anchor must not be empty');
    if (v.anchor !== undefined && v['no-anchor']) throw new Error('cannot combine --anchor and --no-anchor');
    if (v.from !== undefined && !v.from.trim()) throw new Error('from must not be empty');
    if (v.from && !v.validate) throw new Error('--from requires --validate');
    if (v.refresh !== undefined && !['always', 'never', 'if-stale'].includes(v.refresh)) throw new Error('invalid refresh');
    if (v.time !== undefined && !(TIME_RANGES as readonly string[]).includes(v.time)) {
      throw new Error(`time must be one of: ${TIME_RANGES.join(', ')}`);
    }
    const category = categoryValue(v.category);
    const maxAgeMin = maxAgeValue(v['max-age']);
    const snapshotDir = v.store?.trim() || process.env.GTFA_SNAPSHOT_DIR?.trim() || undefined;
    const runtimeEgress = resolveRuntimeEgress({ egress: v.egress as never, apifyActor: v.actor });
    const filter = resolveFilter({
      geo: v.geo,
      time: v.time,
      ...(category !== undefined ? { category } : {}),
      property: v.property,
    });
    const rawTerm = positionals.join(' ').trim();
    if (positionals.length && !rawTerm) throw new Error('provide a term');
    const leads: (string | LeadInput)[] = rawTerm ? [rawTerm] : [];
    if (v.validate) {
      if (v.from) leads.push(...parseLeadInput(JSON.parse(v.from === '-' ? options.stdin ?? readFileSync(0, 'utf8') : await readFile(v.from, 'utf8'))));
      if (!leads.length) throw new Error('provide a term or --from');
    } else if (!rawTerm) {
      throw new Error('provide a term');
    }
    const normalizedLeads: LeadInput[] = leads.map(lead =>
      typeof lead === 'string' ? { name: lead.trim() } : { ...lead, name: lead.name.trim() },
    );
    if (v.validate && normalizedLeads.some(lead => !lead.name)) throw new Error('provide a term');

    if (!options.query && runtimeEgress.egress !== 'local') {
      if (filter.category !== 0) throw new Error('--category is not supported with Actor egress (only category 0 is supported)');
      if (filter.property !== '' && filter.property !== 'web') throw new Error('--property is not supported with Actor egress (only web search is supported)');
      if (v['no-anchor']) throw new Error('--no-anchor is not supported with Actor egress');
      if (v.trending) throw new Error('--trending is not supported with Actor egress');
      if (v.refresh === 'never') throw new Error('--refresh never is not supported with Actor egress');
      if (v['max-age'] !== undefined && maxAgeMin !== 360) throw new Error('--max-age is not supported with Actor egress');
      const baselines = options.baselines ?? await loadBaselinesFromEnv();
      const tool = wrapToolsWithEgress(createTools({
        ...(baselines ? { baselines } : {}),
        ...(snapshotDir ? { snapshotDir } : {}),
      }), {
        egress: runtimeEgress.egress,
        apifyToken: runtimeEgress.apifyToken,
        apifyActor: runtimeEgress.apifyActor,
        ...(baselines ? { baselines } : {}),
        ...(v.anchor ? { anchor: v.anchor.trim() } : {}),
        ...(snapshotDir ? { snapshotDir } : {}),
      }).find(item => item.name === 'trends_ask')!;
      const fresh = Boolean(v.fresh || v.diff || v.refresh === 'always');
      const points = Boolean(v.points);
      const full = Boolean(v.full);
      if (v.validate) {
        type AskOut = { ok?: boolean; status?: string; error?: { code?: string; message?: string; retryAfterSec?: number }; [key: string]: unknown };
        const out: AskOut[] = [];
        let blockedError: { code: string; message: string; retryAfterSec?: number } | undefined;
        for (const lead of normalizedLeads) {
          if (blockedError) {
            out.push({
              ok: false,
              schemaVersion: SCHEMA_VERSION,
              status: 'blocked',
              term: lead.name,
              filter: { geo: filter.geo, time: filter.time, category: 0, property: 'web' },
              error: blockedError,
              meta: { cached: false, fetchedAt: new Date().toISOString() },
              input: lead,
            });
            continue;
          }
          const envelope = await tool.execute({
            term: lead.name,
            geo: filter.geo,
            time: filter.time,
            fresh,
            validate: true,
            points,
            full,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          }) as AskOut;
          if (envelopeExitCode(envelope) === 3) {
            const code = envelope.error?.code ?? 'BLOCKED';
            blockedError = {
              code,
              message: envelope.error?.message ?? 'skipped after upstream block',
              ...(envelope.error?.retryAfterSec !== undefined ? { retryAfterSec: envelope.error.retryAfterSec } : {}),
            };
          }
          out.push({ ...envelope, input: lead });
        }
        const code = batchExitCode(out);
        const firstError = out.find(e => !e.ok && e.error)?.error;
        const stderr = blockedError
          ? 'Warning: BLOCKED/RATE_LIMITED; validation stopped. No volumes invented.'
          : firstError
            ? `${firstError.code ?? 'ERROR'}: ${firstError.message ?? 'error'}`
            : '';
        if (!v.json && !v.diff) {
          return { code, stdout: formatValidateTable(out), stderr };
        }
        return { code, stdout: outputJson(!v.from && out.length === 1 ? out[0] : out), stderr };
      }
      const envelope = await tool.execute({
        term: rawTerm,
        geo: filter.geo,
        time: filter.time,
        fresh,
        validate: false,
        points,
        full,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }) as { ok?: boolean; status?: string; error?: { code?: string; message?: string } };
      return {
        code: envelopeExitCode(envelope),
        stdout: outputJson(envelope),
        stderr: envelope.ok ? '' : `${envelope.error?.code ?? 'ERROR'}: ${envelope.error?.message ?? envelope.status ?? 'error'}`,
      };
    }
    const query = withTimeout(options.query ?? queryTrends, timeoutMs);
    const trendingBase = options.trendingFetch ?? fetchTrending;
    const trendingFetch: typeof fetchTrending = timeoutMs === undefined
      ? trendingBase
      : (input, trendingOptions) => trendingBase(input, { ...trendingOptions, timeoutMs });
    const store = new SnapshotStore(snapshotDir);
    const refresh = v.fresh || v.diff ? 'always' : v.refresh as 'always' | 'never' | 'if-stale' | undefined;
    const withDiff = async (snap: TermSnapshot) => snapshotDiff(snap, await store.history(snap.term, snap.filter));
    let stderr = '';
    if (v.validate) {
      const baselines = options.baselines ?? await loadBaselinesFromEnv();
      const rows = await validateTerms(normalizedLeads, { filter, store, maxAgeMin, query, anchor: v['no-anchor'] ? false : v.anchor?.trim(), baselines, trending: v.trending, trendingFetch, refresh });
      if (rows.some(r => r.verdict === 'blocked')) stderr = 'Warning: BLOCKED/RATE_LIMITED; validation stopped. No volumes invented.';
      const histories = await Promise.all(rows.map(r => store.history(r.term, r.filter)));
      const out = await Promise.all(rows.map(async (r, i) => {
        const saved = histories[i].find(snapshot => snapshot.id === r.snapshotId);
        if (!saved) return r;
        const snap = { ...saved, term: r.term };
        const diff = snapshotDiff(snap, histories[i]);
        const warnings = [...new Set([...(r.warnings ?? []), ...(r.anchor.warning ? [r.anchor.warning] : [])])];
        return { ...blockedVerdict(askEnvelope(snap, { cached: r.source === 'cache', ageMin: Math.max(0, (Date.now() - Date.parse(r.fetchedAt)) / 60000), verdict: verdictEnvelope(r), ...diff, includePoints: v.points, full: v.full, ...(warnings.length ? { warnings } : {}) })), input: r.input };
      }));
      const code = rows.some(r => r.verdict === 'blocked') ? 3 : batchExitCode(out as Array<{ ok?: boolean; status?: string; error?: { code?: string } }>);
      if (!v.json && !v.diff) return { code, stdout: ['term | verdict | conf | est/day | band | latest/peak | top popular | top rising | top region', ...rows.map(r => [r.term, r.verdict, r.confidence, r.anchor.traffic.average === null ? '无法估' : String(r.anchor.traffic.average), r.anchor.band ?? '-', String(r.interest.settledLatest) + (r.freshSpike ? ' ⚡' + r.freshSpike.ratio.toFixed(0) + '× recheck ~' + r.freshSpike.recheckAfterMin + 'm' : '') + '/' + r.interest.peak, r.popular[0]?.query ?? '-', r.rising[0]?.query ?? '-', r.regions[0]?.name ?? '-'].join(' | '))].join('\n'), stderr };
      return { code, stdout: outputJson(!v.from && out.length === 1 ? out[0] : out), stderr };
    }
    const a = await askTerm(rawTerm, { filter, store, maxAgeMin, query, refresh });
    const diff = await withDiff(a.snapshot);
    const envelope = blockedVerdict(askEnvelope(a.snapshot, { cached: a.source === 'cache', ageMin: a.ageMin, ...diff, includePoints: v.points, full: v.full }));
    if (a.snapshot.status === 'blocked') stderr = 'Warning: BLOCKED/RATE_LIMITED';
    return { code: envelopeExitCode(envelope), stdout: outputJson(envelope), stderr };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { code: 4, stdout: outputJson(schemaRejectionEnvelope(message)), stderr: `INVALID_INPUT: ${message}` };
  }
}
