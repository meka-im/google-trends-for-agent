export type RadarSourceId = 'github' | 'huggingface' | 'hn' | 'google';
export type RadarVerdict = 'high_value' | 'early' | 'broad';
export type WatchStatus = 'rising' | 'watching' | 'cooling';

export interface RadarSignalBadge {
  source: RadarSourceId;
  label: string;
  url?: string;
  metric?: number;
}

export interface RadarMetrics {
  /** Age in hours since repo creation / trend start / first seen. */
  ageHours: number;
  ageLabel: string;
  /** Primary traffic or velocity headline (e.g. "+820★/天", "50K+ · +1,000%", "全球 3 国"). */
  velocityLabel: string;
  /** Normalized 0-100 burst score combining freshness + traffic/velocity + resonance. */
  burstScore: number;
  /** Estimated daily traffic/stars numeric proxy for sorting & delta tracking. */
  trafficValue: number;
  /** Growth percentage if available (e.g. Google Trends growthPct). */
  growthPct?: number;
}

export interface RadarItem {
  id: string;
  name: string;
  query: string;
  summary: string;
  category: 'tool' | 'model' | 'product' | 'trend';
  verdict: RadarVerdict;
  metrics: RadarMetrics;
  sources: RadarSourceId[];
  resonance: number;
  score: number;
  isNew: boolean;
  firstSeenAt: string;
  /** Primary geo for Google Trends drill-down (empty string means Worldwide). */
  geo?: string;
  geos?: string[];
  dotComAvailable?: boolean | null;
  dotComDomain?: string;
  signals: RadarSignalBadge[];
  primaryUrl?: string;
  discoveredAt: string;
}

export interface WatchPoolEntry {
  id: string;
  name: string;
  query: string;
  geo: string;
  addedAt: string;
  lastCheckedAt: string;
  status: WatchStatus;
  baselineMetricLabel: string;
  baselineTrafficValue: number;
  baselineResonance: number;
  currentMetricLabel: string;
  currentTrafficValue: number;
  currentResonance: number;
  sources: RadarSourceId[];
  dotComDomain?: string;
  dotComAvailable?: boolean | null;
  primaryUrl?: string;
  note?: string;
}

export interface RadarAnalysisResult {
  generatedAt: string;
  mode: 'llm' | 'structured';
  scope: 'all' | 'item' | 'pool';
  targetName?: string;
  headline: string;
  bullets: Array<{ title: string; detail: string; action?: string }>;
  promptForChat: string;
}

export interface RadarScanState {
  version: 1;
  scannedAt: string | null;
  previousScannedAt: string | null;
  durationMs: number;
  sourceCounts: Record<RadarSourceId, number>;
  sourceErrors: Partial<Record<RadarSourceId, string>>;
  items: RadarItem[];
  watchPool: WatchPoolEntry[];
  highValueCount: number;
  newCount: number;
  resonanceCount: number;
  lastAnalysis?: RadarAnalysisResult | null;
}
