import type { BatchResult } from './batch-types.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { QueryHistoryStore, HISTORY_LIMIT } from './query-history.js';
import { ActorRunStore } from './actor-run-ledger.js';
import type { GtfaTool } from './tools.js';
import type { EgressMode } from './options.js';
import { VERSION } from './version.js';
import { normalizeTerm } from './dashboard-volume.js';
import type { SavedQuery, VolumeCheck } from './query-history-types.js';
import type { QueryPhase, QueryProgress } from './query-progress.js';
import { anyAbortSignal } from './abort-signal.js';

export const DASHBOARD_PATH = '/api/gtfa.dashboard';
export interface DashboardBoundary {
  settings(): { egress: EgressMode; geo: string; cache: boolean; snapshotDir: string };
  execute(name: GtfaTool['name'], input: unknown, signal?: AbortSignal, progress?: (phase: QueryPhase) => void): Promise<Record<string, unknown>>;
  batch?(saved: SavedQuery, requestId: string, signal: AbortSignal, report: (phase: QueryPhase) => void,
    publish: (batch: BatchResult) => Promise<void>, fresh?: boolean): Promise<unknown>;
  estimate?(saved: SavedQuery, term: string, requestId: string, startedAt: number, egress: EgressMode,
    signal: AbortSignal, progress: (phase: QueryPhase) => void, fresh?: boolean): Promise<VolumeCheck | undefined>;
  restore?(saved: SavedQuery, check: VolumeCheck, signal: AbortSignal): Promise<VolumeCheck | undefined>;
  reconcileRuns?(signal?: AbortSignal): Promise<{ updated: number; remaining: number }>;
}
const query = z.object({ action: z.literal('query'), name: z.enum(['trends_snapshot', 'trends_compare', 'trends_ask']), input: z.record(z.string(), z.unknown()), requestId: z.uuid().optional() }).strict();
const estimate = z.object({ action: z.enum(['estimate', 'restore']), id: z.uuid(), term: z.string().trim().min(1).max(100), fresh: z.boolean().optional(), requestId: z.uuid().optional() }).strict();
const clear = z.object({ action: z.literal('clear'), ids: z.array(z.uuid()).min(1).max(HISTORY_LIMIT) }).strict();
const reconcileRuns = z.object({ action: z.literal('reconcileRuns') }).strict();
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

/** Owner-only dsh HTTP routes; opening/refreshing the panel never starts an Actor. */
export function dashboardRoute(boundary: DashboardBoundary, reject: (request: Request) => Response | undefined) {
  let querying = false;
  let progress: QueryProgress | null = null;
  return {
    path: DASHBOARD_PATH, methods: ['GET', 'POST'] as const, requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      const denied = reject(request);
      if (denied) return denied;
      const settings = boundary.settings(), history = new QueryHistoryStore(settings.snapshotDir);
      const ledger = new ActorRunStore(settings.snapshotDir);
      if (request.method === 'GET') {
        const requestId = new URL(request.url).searchParams.get('progress');
        if (requestId !== null) return json({ ok: true, progress: progress?.requestId === requestId ? progress : null });
        const id = new URL(request.url).searchParams.get('id');
        if (id !== null) {
          try {
            const saved = await history.get(id);
            if (!saved) return json({ ok: false, error: 'Record not found.' }, 404);
            const actorRuns = await ledger.forQuery(id, saved.record);
            return json({ ok: true, ...saved, actorRuns });
          } catch { return json({ ok: false, error: 'Could not read this local result.' }, 500); }
        }
        try {
          const records = await history.list();
          const actorRuns = await ledger.listMerged(records);
          return json({ ok: true, version: VERSION, settings: { egress: settings.egress, geo: settings.geo, cache: settings.cache }, limit: HISTORY_LIMIT, records, actorRuns });
        } catch { return json({ ok: false, error: 'Could not read local query history.' }, 500); }
      }
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
      let body: unknown;
      try {
        const raw = await request.text();
        if (raw.length > 64 * 1024) return json({ ok: false, error: 'Request too large.' }, 413);
        body = JSON.parse(raw);
      } catch { return json({ ok: false, error: 'Invalid JSON.' }, 400); }
      const clearing = clear.safeParse(body);
      if (clearing.success) {
        try { return json({ ok: true, deleted: await history.clear(clearing.data.ids) }); }
        catch { return json({ ok: false, error: 'Could not clear local query history.' }, 500); }
      }
      if (reconcileRuns.safeParse(body).success) {
        try {
          const signal = anyAbortSignal([request.signal, AbortSignal.timeout(30_000)]);
          const summary = await boundary.reconcileRuns?.(signal) ?? { updated: 0, remaining: 0 };
          const records = await history.list();
          const actorRuns = await ledger.listMerged(records);
          return json({ ok: true, ...summary, actorRuns });
        } catch { return json({ ok: false, error: 'Could not refresh pending Actor billing.' }, 500); }
      }
      const parsed = z.union([query, estimate, z.object({action:z.literal('batch'), id:z.uuid(), fresh:z.boolean().optional(), requestId:z.uuid()}).strict()]).safeParse(body);
      if (!parsed.success) return json({ ok: false, error: 'Invalid dashboard request.' }, 400);
      const operation = parsed.data;
      if (querying) return json({ ok: false, error: 'A query is already running.' }, 409);
      querying = true;
      const startedAt = Date.now(), requestId = operation.requestId ?? randomUUID();
      progress = { requestId, phase: 'requesting', startedAt };
      const report = (phase: QueryPhase) => { if (progress) progress = { ...progress, phase }; };
      const timeout = new AbortController();
      const deadline = timeout.signal;
      const timer = setTimeout(() => timeout.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 120_000);
      try {
        const signal = anyAbortSignal([request.signal, deadline]);
        if (operation.action === 'query') {
          const queryInput = operation.name === 'trends_snapshot'
            ? { ...operation.input, points: operation.input.points ?? true }
            : operation.name === 'trends_ask'
              ? { ...operation.input, points: operation.input.points ?? true, full: operation.input.full ?? true }
              : operation.input;
          const result = await boundary.execute(operation.name, queryInput, signal, report);
          return json({ ok: true, result });
        }
        const saved = await history.get(operation.id);
        if (!saved) return json({ ok: false, error: 'Record not found.' }, 404);
        if (operation.action === 'batch') {
          if (!boundary.batch || !saved.result.onDemand || !saved.result.ok) return json({ok:false, code:'ESTIMATE_UNAVAILABLE'},422);
          const previous = saved.result.batchVolume as BatchResult | undefined;
          if (previous?.complete || previous?.requestId === requestId) return json({ok:true, saved});
          let updated = saved;
          await boundary.batch(saved, requestId, signal, report, async batch => {
            const persisted = await history.saveBatch(operation.id,batch);
            if (!persisted) throw new Error('Record removed');
            updated = persisted;
            if (progress) progress = {...progress, batch, recordId:operation.id};
          }, operation.fresh);
          const actorRuns = await ledger.forQuery(operation.id, updated.record);
          return json({ok:true,saved:{...updated,actorRuns}});
        }
        const term = normalizeTerm(operation.term);
        const checks = (saved.volumeChecks ?? []).filter(check => normalizeTerm(check.keyword) === term);
        const last = checks.at(-1), oldRange = last?.estimate?.range;
        let check: VolumeCheck | undefined;
        if (operation.action === 'restore') {
          if (oldRange?.points) return json({ ok: true, saved });
          report('reading');
          if (last?.actorRunId && oldRange) {
            try { check = await boundary.restore?.(saved, last, signal); }
            catch { if (signal.aborted) throw signal.reason; }
          }
          if (!check) return json({ ok: false, code: 'CURVE_UNAVAILABLE' }, 422);
        } else {
          // Local legacy bands have no archive and can be rebuilt by an explicit query.
          const rebuild = oldRange && !oldRange.points && last?.egress === 'local';
          if (checks.some(previous => previous.requestId === requestId) || (last && !last.errorCode && !rebuild)) {
            return json({ ok: true, saved });
          }
          check = await boundary.estimate?.(saved, operation.term, requestId, startedAt, settings.egress, signal, report, operation.fresh);
          if (!check) return json({ ok: false, error: 'Search-volume estimate unavailable for this record.', code: 'ESTIMATE_UNAVAILABLE' }, 422);
        }
        report('saving');
        const updated = await history.saveVolumeCheck(operation.id, check);
        if (!updated) return json({ ok: false, error: 'Record not found.' }, 404);
        const actorRuns = await ledger.forQuery(operation.id, updated.record);
        return json({ ok: true, saved: { ...updated, actorRuns } });
      } catch (error) {
        if ((deadline.aborted && !request.signal.aborted) || (error && typeof error === 'object' && (error as { code?: unknown }).code === 'TRENDS_TIMEOUT')) {
          return json({ ok: false, code: 'TIMED_OUT', error: 'Query timed out.' }, 504);
        }
        return json({ ok: false, error: request.signal.aborted ? 'Query cancelled.' : 'Query did not complete.' }, 502);
      } finally { clearTimeout(timer); querying = false; progress = null; }
    },
  };
}
