/** Client-safe R3 growth formatting shared by Trending Now, the monitor and the radar (no Node imports). */
export const TRENDING_GROWTH_CAP_PCT = 1000;

export function trendingGrowthLabel(growthPct: number): string {
  return growthPct >= TRENDING_GROWTH_CAP_PCT ? '1000%+' : `${growthPct}%`;
}

/** Display form with a leading plus for uncapped values: `+320%`, `1000%+`. */
export function trendingSignedGrowthLabel(growthPct: number): string {
  return growthPct >= TRENDING_GROWTH_CAP_PCT ? trendingGrowthLabel(growthPct) : `+${growthPct.toLocaleString('en-US')}%`;
}

/** Rewrite persisted free-text such as `50K+ · +2,500%` so legacy labels also respect the R3 cap. */
export function capGrowthInText(text: string): string {
  return text.replace(/\+?(\d[\d,]*)%(?!\+)/g, (match, digits: string) => {
    const value = Number(digits.replace(/,/g, ''));
    return Number.isFinite(value) && value >= TRENDING_GROWTH_CAP_PCT ? trendingGrowthLabel(value) : match;
  });
}
