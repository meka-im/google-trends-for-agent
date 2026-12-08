import type { EgressMode } from './options.js';

export type TrendingMonitorHours = 4 | 24 | 48 | 168;
export type TrendingDiffStatus = 'new' | 'surging' | 'steady';
export type TrendingPollInterval = 0 | 60 | 240 | 1440;

export interface TrendingMonitorRule {
  id: string;
  name: string;
  geos: string[];
  hours: TrendingMonitorHours;
  categories: number[];
  minVolume: number;
  includeKeywords: string[];
  excludeKeywords: string[];
  intervalMinutes: TrendingPollInterval;
  /** Default false: always fetch free via local direct transport unless explicitly enabled. */
  allowActorFallback: boolean;
  dailyCap: number;
  createdAt: string;
  updatedAt: string;
}

export interface TrendingMonitorItem {
  rank: number;
  title: string;
  query: string;
  geo: string;
  volume: number;
  volumeLabel: string;
  growthPct: number;
  /** R3 display label (`1000%+` when capped); older persisted snapshots may omit it. */
  growthLabel?: string;
  growthCapped?: boolean;
  categoryIds: number[];
  categories: string[];
  startedAt: string;
  endedAt: string | null;
  active: boolean;
  relatedQueries: string[];
  newsCount: number;
  diffStatus: TrendingDiffStatus;
  previousVolume?: number;
  previousVolumeLabel?: string;
}

export interface TrendingDiffEvent {
  id: string;
  ruleId: string;
  ruleName: string;
  geo: string;
  title: string;
  query: string;
  type: 'new' | 'surging';
  volume: number;
  volumeLabel: string;
  previousVolumeLabel?: string;
  growthPct: number;
  growthLabel?: string;
  detectedAt: string;
}

export interface TrendingRuleSnapshot {
  ruleId: string;
  fetchedAt: string;
  previousFetchedAt: string | null;
  egressUsed: EgressMode;
  durationMs: number;
  costUsd: number | null;
  status: 'ok' | 'partial' | 'error';
  errorCode?: string;
  errorMessage?: string;
  items: TrendingMonitorItem[];
  newCount: number;
  surgingCount: number;
  unreadCount: number;
}

export interface TrendingMonitorState {
  version: 1;
  rules: TrendingMonitorRule[];
  snapshots: Record<string, TrendingRuleSnapshot>;
  events: TrendingDiffEvent[];
  /** `count` is the global total for the day; `byRule` tracks per-rule runs so each rule's `dailyCap` is independent. */
  dailyRuns: { date: string; count: number; byRule?: Record<string, number> };
  pausedUntil?: string | null;
  pausedReason?: string | null;
  /** Rule whose RATE_LIMITED/BLOCKED result set the pause; only that rule's success (or expiry) lifts it early. */
  pausedRuleId?: string | null;
}
