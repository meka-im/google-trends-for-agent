export const MEKA_BASELINES_URL = "https://meka.im/data/google-trends-anchors/baselines/v1/index.json";
export const MEKA_BASELINE_VERSION = "2026-12-08";

export interface MekaAnchor {
  geo: string;
  term: string;
  dailySearches: number;
  dailyOnly: boolean;
}

export interface MekaCatalogState {
  source: 'bundled' | 'synced';
  version: string;
  syncedAt: string | null;
  anchors: readonly MekaAnchor[];
}

export interface MekaBaselineStatus extends MekaCatalogState {
  bundledVersion: string;
  regions: readonly string[];
  count: number;
}

// Snapshot of the published v1 catalog. The optional flag marks anchors that
// failed the 7-day hourly quality check and require daily or coarser buckets.
const rows: readonly (readonly [geo: string, term: string, dailySearches: number, dailyOnly?: true])[] = [
  ["", "inches to yards", 5700],
  ["", "psi to bar", 25000],
  ["", "word search", 92000],
  ["", "feet to meters", 110000],
  ["", "stopwatch", 140000],
  ["", "sudoku", 520000],
  ["", "crossword", 1200000],
  ["", "netflix", 7200000],
  ["", "tiktok", 11000000],
  ["", "instagram", 16000000],
  ["", "youtube", 48000000],
  ["US", "psi to bar", 3800, true],
  ["US", "kph to mph", 5100],
  ["US", "tic tac toe", 14000],
  ["US", "word search", 40000],
  ["US", "oz to ml", 41000],
  ["US", "sudoku", 93000],
  ["US", "youtube music", 190000],
  ["US", "clock", 390000],
  ["US", "instagram", 1600000],
  ["US", "gmail", 2400000],
  ["US", "amazon", 5600000],
  ["CA", "psi to kpa", 1600, true],
  ["CA", "inches to mm", 8500],
  ["CA", "km to miles", 11000],
  ["CA", "sudoku", 14000],
  ["CA", "speed test", 33000],
  ["CA", "instagram", 150000],
  ["CA", "amazon", 540000],
  ["GB", "word search", 7800, true],
  ["GB", "inches to feet", 9400],
  ["GB", "crossword solver", 15000],
  ["GB", "miles to km", 22000],
  ["GB", "solitaire", 83000],
  ["GB", "speed test", 140000],
  ["GB", "calculator", 440000],
  ["GB", "facebook", 820000],
  ["GB", "youtube", 1500000],
  ["DE", "zoll in mm", 4500, true],
  ["DE", "fahrenheit in celsius", 6900],
  ["DE", "cm in zoll", 25000],
  ["DE", "Sudoku", 58000],
  ["DE", "Kreuzworträtsel", 140000],
  ["DE", "speedtest", 160000],
  ["DE", "google maps", 430000],
  ["DE", "youtube", 1400000],
  ["FR", "taux de change", 5100, true],
  ["FR", "cm en pouces", 8200],
  ["FR", "synonymes", 9500],
  ["FR", "sudoku", 21000],
  ["FR", "mots fléchés", 54000],
  ["FR", "solitaire", 62000],
  ["FR", "instagram", 160000],
  ["FR", "facebook", 390000],
  ["FR", "youtube", 780000],
  ["JP", "脳トレ", 5400],
  ["JP", "目覚まし", 12800],
  ["JP", "囲碁", 13000],
  ["JP", "テトリス", 20000],
  ["JP", "タイマー", 59000],
  ["JP", "電卓", 100000],
  ["JP", "時刻", 380000],
  ["JP", "翻訳", 640000],
  ["JP", "youtube", 1000000],
];

export const MEKA_BASELINES: readonly MekaAnchor[] = rows.map(([geo, term, dailySearches, dailyOnly]) => ({
  geo, term, dailySearches, dailyOnly: dailyOnly === true,
}));

const BUNDLED_CATALOG: MekaCatalogState = {
  source: 'bundled',
  version: MEKA_BASELINE_VERSION,
  syncedAt: null,
  anchors: MEKA_BASELINES,
};

let activeCatalog: MekaCatalogState = BUNDLED_CATALOG;

export function getActiveMekaBaselines(): MekaCatalogState {
  return activeCatalog;
}

export function currentMekaBaselineVersion(): string {
  return activeCatalog.version;
}

export function setActiveMekaBaselines(next: MekaCatalogState | null): MekaCatalogState {
  activeCatalog = next && next.anchors.length > 0 ? {
    source: next.source,
    version: next.version,
    syncedAt: next.syncedAt,
    anchors: [...next.anchors],
  } : BUNDLED_CATALOG;
  return activeCatalog;
}

export function summarizeMekaCatalog(state: MekaCatalogState = activeCatalog): MekaBaselineStatus {
  const seen = new Set<string>();
  const regions: string[] = [];
  for (const anchor of state.anchors) {
    if (!seen.has(anchor.geo)) {
      seen.add(anchor.geo);
      regions.push(anchor.geo);
    }
  }
  return {
    source: state.source,
    version: state.version,
    bundledVersion: MEKA_BASELINE_VERSION,
    syncedAt: state.syncedAt,
    anchors: state.anchors,
    regions,
    count: state.anchors.length,
  };
}

/** Validate and flatten the published MEKA v1 baselines index JSON. */
export function parseMekaBaselinesJson(raw: unknown): { version: string; anchors: MekaAnchor[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('MEKA baselines payload must be a JSON object.');
  }
  const doc = raw as Record<string, unknown>;
  if (doc.schemaVersion !== 1) {
    throw new Error(`Unsupported MEKA baselines schemaVersion: ${String(doc.schemaVersion)}`);
  }
  const version = typeof doc.version === 'string' ? doc.version.trim() : '';
  if (!version || version.length > 64) {
    throw new Error('MEKA baselines version must be a non-empty string.');
  }
  if (!Array.isArray(doc.regions) || doc.regions.length === 0) {
    throw new Error('MEKA baselines regions must be a non-empty array.');
  }
  const anchors: MekaAnchor[] = [];
  const seen = new Set<string>();
  for (const regionValue of doc.regions) {
    if (!regionValue || typeof regionValue !== 'object' || Array.isArray(regionValue)) {
      throw new Error('MEKA baselines region entry must be an object.');
    }
    const region = regionValue as Record<string, unknown>;
    if (typeof region.geo !== 'string') {
      throw new Error('MEKA baselines region geo must be a string.');
    }
    const geo = region.geo.trim().toUpperCase();
    if (geo !== '' && !/^[A-Z]{2}$/.test(geo)) {
      throw new Error(`Invalid MEKA baselines region geo: ${geo}`);
    }
    if (!Array.isArray(region.anchors)) {
      throw new Error(`MEKA baselines anchors for "${geo || 'Worldwide'}" must be an array.`);
    }
    for (const itemValue of region.anchors) {
      if (!itemValue || typeof itemValue !== 'object' || Array.isArray(itemValue)) continue;
      const item = itemValue as Record<string, unknown>;
      const term = typeof item.term === 'string' ? item.term.trim() : '';
      const dailySearches = typeof item.dailySearches === 'number' && Number.isFinite(item.dailySearches)
        ? Math.round(item.dailySearches) : 0;
      if (!term || term.length > 160 || dailySearches <= 0) continue;
      const key = `${geo}\u0000${term.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const validation = item.validation && typeof item.validation === 'object' && !Array.isArray(item.validation)
        ? (item.validation as Record<string, unknown>)['7d'] : undefined;
      const v7 = validation && typeof validation === 'object' && !Array.isArray(validation)
        ? validation as Record<string, unknown> : undefined;
      const points = typeof v7?.pointCount === 'number' ? v7.pointCount : 0;
      const nonzero = typeof v7?.nonzeroPoints === 'number' ? v7.nonzeroPoints : 0;
      const dailyOnly = item.dailyOnly === true || !(points > 0) || (nonzero / points) < 0.8;
      anchors.push({ geo, term, dailySearches, dailyOnly });
      if (anchors.length > 2000) {
        throw new Error('MEKA baselines payload exceeds maximum anchor limit.');
      }
    }
  }
  if (anchors.length === 0) {
    throw new Error('MEKA baselines payload contained no valid anchors.');
  }
  return { version, anchors };
}

export function mekaAnchorsFor(geo: string, time?: string, catalog: readonly MekaAnchor[] = activeCatalog.anchors) {
  const region = geo.trim().toUpperCase();
  const daily = time === 'today 1-m' || time === 'today 3-m' || time === 'today 12-m';
  return catalog.filter(anchor => anchor.geo === region && (time === undefined || daily || !anchor.dailyOnly));
}

export function mekaDefaultAnchor(geo: string, time = 'now 7-d', catalog: readonly MekaAnchor[] = activeCatalog.anchors) {
  const anchors = mekaAnchorsFor(geo, time, catalog);
  return anchors.at(Math.floor((anchors.length - 1) / 2));
}
