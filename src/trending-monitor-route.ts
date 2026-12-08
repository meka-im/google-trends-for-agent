import { z } from 'zod';
import { safeErrorMessage } from './monitor-util.js';
import { TRENDING_CATEGORIES } from './trending.js';
import {
  TrendingMonitorStore,
  refreshMonitorRule,
  type RefreshRuleOptions,
} from './trending-monitor.js';
import type { TrendingMonitorState, TrendingRuleSnapshot } from './trending-monitor-types.js';
import { anyAbortSignal } from './abort-signal.js';

export const TRENDING_MONITOR_PATH = '/api/gtfa.trending';

export interface TrendingMonitorBoundary {
  getSnapshotDir(): string;
  refreshRule(ruleId: string, signal?: AbortSignal): Promise<{ state: TrendingMonitorState; snapshot: TrendingRuleSnapshot }>;
}

const ruleSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().max(60),
  geos: z.array(z.string().trim().regex(/^[A-Za-z]{2}$/)).min(1).max(5),
  hours: z.union([z.literal(4), z.literal(24), z.literal(48), z.literal(168)]),
  categories: z.array(z.number().int().positive()).max(20).default([]),
  minVolume: z.number().int().min(0).max(10_000_000).default(0),
  includeKeywords: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  excludeKeywords: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  intervalMinutes: z.union([z.literal(0), z.literal(60), z.literal(240), z.literal(1440)]).default(0),
  allowActorFallback: z.boolean().default(false),
  dailyCap: z.number().int().min(1).max(48).default(12),
}).strict();

const actionSchema = z.union([
  z.object({ action: z.literal('refresh'), ruleId: z.string().trim().min(1).max(64) }).strict(),
  z.object({ action: z.literal('saveRule'), rule: ruleSchema }).strict(),
  z.object({ action: z.literal('deleteRule'), ruleId: z.string().trim().min(1).max(64) }).strict(),
  z.object({ action: z.literal('markRead'), ruleId: z.string().trim().min(1).max(64).optional() }).strict(),
]);

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

export function createTrendingMonitorBoundary(options: {
  getSnapshotDir: () => string;
  localTransport?: RefreshRuleOptions['localTransport'];
  actorFallback?: RefreshRuleOptions['actorFallback'];
}): TrendingMonitorBoundary {
  return {
    getSnapshotDir: options.getSnapshotDir,
    refreshRule: (ruleId, signal) => refreshMonitorRule({
      store: new TrendingMonitorStore(options.getSnapshotDir()),
      ruleId,
      localTransport: options.localTransport,
      actorFallback: options.actorFallback,
      signal,
    }),
  };
}

/** Owner-only Trending Now monitor HTTP route. GET never starts upstream requests. */
export function trendingMonitorRoute(
  boundary: TrendingMonitorBoundary,
  reject: (request: Request) => Response | undefined,
) {
  let refreshing = false;
  return {
    path: TRENDING_MONITOR_PATH,
    methods: ['GET', 'POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      const denied = reject(request);
      if (denied) return denied;
      const store = new TrendingMonitorStore(boundary.getSnapshotDir());
      if (request.method === 'GET') {
        try {
          const state = await store.load();
          return json({ ok: true, state, categories: TRENDING_CATEGORIES });
        } catch {
          return json({ ok: false, error: 'Could not read Trending Now monitor state.' }, 500);
        }
      }
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405);
      let body: unknown;
      try {
        const raw = await request.text();
        if (raw.length > 64 * 1024) return json({ ok: false, error: 'Request too large.' }, 413);
        body = JSON.parse(raw);
      } catch {
        return json({ ok: false, error: 'Invalid JSON.' }, 400);
      }
      const parsed = actionSchema.safeParse(body);
      if (!parsed.success) return json({ ok: false, error: 'Invalid trending monitor request.' }, 400);
      const op = parsed.data;
      try {
        if (op.action === 'saveRule') {
          const state = await store.saveRule(op.rule);
          return json({ ok: true, state });
        }
        if (op.action === 'deleteRule') {
          const state = await store.deleteRule(op.ruleId);
          return json({ ok: true, state });
        }
        if (op.action === 'markRead') {
          const state = await store.markRead(op.ruleId);
          return json({ ok: true, state });
        }
        if (refreshing) return json({ ok: false, error: 'A Trending Now refresh is already running.' }, 409);
        refreshing = true;
        try {
          const signal = anyAbortSignal([request.signal, AbortSignal.timeout(45_000)]);
          const { state, snapshot } = await boundary.refreshRule(op.ruleId, signal);
          return json({ ok: true, state, snapshot });
        } finally {
          refreshing = false;
        }
      } catch (err) {
        const message = safeErrorMessage(err, 'Trending Now monitor operation failed.');
        return json({ ok: false, error: message }, message.includes('not found') ? 404 : message.startsWith('Maximum ') || message.startsWith('Unsupported geo') || message.includes('geos must') ? 400 : 500);
      }
    },
  };
}
