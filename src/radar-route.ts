import { z } from 'zod';
import { safeErrorMessage } from './monitor-util.js';
import { RadarStore, analyzeRadarState, scanMultiSourceRadar } from './radar.js';
import type { Transport } from './transport.js';
import type { RadarAnalysisResult, RadarScanState } from './radar-types.js';
import { anyAbortSignal } from './abort-signal.js';

export const RADAR_PATH = '/api/gtfa.radar';

export interface RadarBoundary {
  getSnapshotDir(): string;
  scan(signal?: AbortSignal): Promise<RadarScanState>;
  analyze(input: { itemId?: string; scope?: 'all' | 'item' | 'pool'; question?: string }, signal?: AbortSignal): Promise<{ state: RadarScanState; analysis: RadarAnalysisResult }>;
}

const actionSchema = z.union([
  z.object({ action: z.literal('scan') }).strict(),
  z.object({
    action: z.literal('analyze'),
    itemId: z.string().trim().min(1).max(64).optional(),
    scope: z.enum(['all', 'item', 'pool']).optional(),
    question: z.string().trim().max(300).optional(),
  }).strict(),
  z.object({
    action: z.literal('watchAdd'),
    itemId: z.string().trim().min(1).max(64).optional(),
    term: z.string().trim().min(1).max(100).optional(),
    geo: z.string().trim().regex(/^[A-Za-z]{2}$/).optional(),
  }).strict().refine(value => Boolean(value.itemId || value.term), { message: 'itemId or term is required' }),
  z.object({
    action: z.literal('watchRemove'),
    entryId: z.string().trim().min(1).max(64),
  }).strict(),
]);

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

export function createRadarBoundary(options: {
  getSnapshotDir: () => string;
  fetch?: typeof globalThis.fetch;
  localTransport?: Transport;
  checkDomains?: boolean;
}): RadarBoundary {
  return {
    getSnapshotDir: options.getSnapshotDir,
    scan: signal => scanMultiSourceRadar({
      store: new RadarStore(options.getSnapshotDir()),
      fetch: options.fetch,
      localTransport: options.localTransport,
      checkDomains: options.checkDomains,
      signal,
    }),
    analyze: (input, signal) => analyzeRadarState({
      store: new RadarStore(options.getSnapshotDir()),
      itemId: input.itemId,
      scope: input.scope,
      question: input.question,
      fetch: options.fetch,
      signal,
    }),
  };
}

/** Owner-only multi-source AI New-Term Radar route. GET never fetches upstream. */
export function radarRoute(
  boundary: RadarBoundary,
  reject: (request: Request) => Response | undefined,
) {
  let scanning = false;
  return {
    path: RADAR_PATH,
    methods: ['GET', 'POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      const denied = reject(request);
      if (denied) return denied;
      const store = new RadarStore(boundary.getSnapshotDir());
      if (request.method === 'GET') {
        try {
          return json({ ok: true, state: await store.load() });
        } catch {
          return json({ ok: false, error: 'Could not read radar state.' }, 500);
        }
      }
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
      let body: unknown;
      try {
        const raw = await request.text();
        if (raw.length > 32 * 1024) return json({ ok: false, error: 'Request too large.' }, 413);
        body = JSON.parse(raw);
      } catch {
        return json({ ok: false, error: 'Invalid JSON.' }, 400);
      }
      const parsed = actionSchema.safeParse(body);
      if (!parsed.success) return json({ ok: false, error: 'Invalid radar request.' }, 400);
      const op = parsed.data;
      try {
        if (op.action === 'watchAdd') {
          const state = await store.addToWatchPool({ itemId: op.itemId, term: op.term, geo: op.geo });
          return json({ ok: true, state });
        }
        if (op.action === 'watchRemove') {
          const state = await store.removeFromWatchPool(op.entryId);
          return json({ ok: true, state });
        }
        const signal = anyAbortSignal([request.signal, AbortSignal.timeout(45_000)]);
        if (op.action === 'scan') {
          if (scanning) return json({ ok: false, error: 'A radar scan is already running.' }, 409);
          scanning = true;
          try {
            const state = await boundary.scan(signal);
            return json({ ok: true, state });
          } finally {
            scanning = false;
          }
        }
        const { state, analysis } = await boundary.analyze({ itemId: op.itemId, scope: op.scope, question: op.question }, signal);
        return json({ ok: true, state, analysis });
      } catch (err) {
        return json({ ok: false, error: safeErrorMessage(err, 'Radar operation failed.') }, 500);
      }
    },
  };
}
