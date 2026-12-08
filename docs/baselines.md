# Regional calibration baselines

Calibration is an estimate of Google web searches across all categories. A baseline applies to its exact region, including the explicit empty geo `""` for Worldwide. It does not restrict which regions can be queried. Regions without a matching baseline still return relative interest and related queries; their numeric traffic fields stay `null`.

## Unified MEKA v1 baselines (API, CLI, MCP, Actor, and dsh)

All surfaces—Library API, CLI (`gtfa`), MCP (`gtfa-mcp`), Apify Actor, and the dsh plugin—share the same bundled **MEKA v1 baseline catalog** (64 single-scale ladder anchors across 7 regions, revision `2026-12-08`, ±50% tolerance). It covers Worldwide (`""`), the US (`US`), Canada (`CA`), the UK (`GB`), Germany (`DE`), France (`FR`), and Japan (`JP`). Queries for other regions return relative interest by default with `null` traffic. [MEKA catalog and method](https://meka.im/datasets/google-trends-anchors)

Both `gtfa-mcp` and the dsh plugin automatically sync once from `https://meka.im/data/google-trends-anchors/baselines/v1/index.json` on initial install/first boot when `.meka-baselines.json` is absent, and reuse the cached disk snapshot on subsequent starts without further automatic network calls. Refresh manually at any time via `gtfa baselines --sync` or the dsh Settings page (`/api/gtfa.baselines-sync`).

| Region | Default anchor | Searches/day baseline | Tolerance | Tiers in catalog |
| --- | --- | ---: | --- | ---: |
| US (`US`) | `sudoku` | 93,000 | ±50% | 1.04× | 1.14× |
| Canada (`CA`) | `sudoku` | 14,000 | ±50% | 1.05× | 1.05× |
| United Kingdom (`GB`) | `solitaire` | 83,000 | ±50% | 1.03× | 1.04× |
| Germany (`DE`) | `Kreuzworträtsel` | 140,000 | ±50% | 1.03× | 1.05× |
| France (`FR`) | `mots fléchés` | 54,000 | ±50% | 1.01× | 1.01× |
| Japan (`JP`) | `タイマー` | 59,000 | ±50% | 1.06× | 1.05× |
| Worldwide (`""`) | `sudoku` | 520,000 | ±50% | 1.04× | 1.06× |

### Multi-tier automatic calibration

- **`trends_snapshot` (MCP, CLI, Actor, dsh):** starts with the region's default anchor (the middle anchor of the region's ladder for the requested window: `sudoku` in US/CA/Worldwide, `solitaire` in GB, `Kreuzworträtsel` in DE, `mots fléchés` in FR, `タイマー` in JP). When no anchor is pinned and round 1 falls out of range, it automatically performs one second-round multi-tier MEKA comparison against closer regional anchors and upgrades `anchor` / `traffic` if rescued, returning full round details under `calibration`.
- **`trends_compare` (`calibrate: true` / `--calibrate`) and dsh dashboard:** selects regional anchors near 10,000 searches/day when comparison slots are available, or runs on-demand batch estimation (`batchVolume`) across multi-tier MEKA references. Anchors marked `30d+` (`dailyOnly`) qualify for 30-day, 90-day, and 12-month comparisons and follow-up estimates. With `calibrate: true` the one-line `summary` ends with each calibrated keyword's estimate and the anchor behind it, for example `…; calibrated (2026-12-08): gemini 4 ≈ 91.2k/d (via sudoku)`; readings capped by a regional floor read `< N/d`, and keywords without a usable calibration are omitted. A `summary` without `calibrate` is unchanged.
- **Overrides & reliability gate:** explicit query anchors, fixed plugin anchors, and version 2 `GTFA_BASELINES` overrides always take priority for matching region + term. These tolerance bands are broad assumptions about model and source uncertainty, **not statistical confidence intervals or accuracy guarantees**. The live reliability gate still applies: an anchor's non-gap mean must be at least 1, at least 25% of its non-gap points must be nonzero, and the term must have usable data; otherwise numeric traffic fields remain `null`.

## Single-scale ladder (2026-12-08)

Revision `2026-12-08` rebuilds the catalog as **one consistent scale per region**: 64 anchors = the 59 anchors of `2026-11-19`, all kept, plus 5 new ones (`crossword` in Worldwide, `tic tac toe` and `clock` in US, `speed test` in GB, `脳トレ` in JP). Each region's anchors are listed in strictly increasing `dailySearches`, and the bundled catalog matches the published [`index.json`](https://meka.im/data/google-trends-anchors/baselines/v1/index.json) one to one.

| Region | Anchors | Anchors with `30d+` (`dailyOnly`) | Old KP table spread (max/min) | Full-precision chain spread | CI replay spread (3-decimal `scale90`) |
| --- | ---: | --- | ---: | ---: | ---: |
| Worldwide (`""`) | 11 | – | 5.86× | 1.04× | 1.06× |
| US (`US`) | 11 | `psi to bar` | 8.64× | 1.04× | 1.14× |
| Canada (`CA`) | 7 | `psi to kpa` | 5.97× | 1.05× | 1.05× |
| United Kingdom (`GB`) | 9 | `word search` | 19.27× | 1.03× | 1.04× |
| Germany (`DE`) | 8 | `zoll in mm` | 8.98× | 1.03× | 1.05× |
| France (`FR`) | 9 | `taux de change` | 76.53× | 1.01× | 1.01× |
| Japan (`JP`) | 9 | – | 132.05× | 1.06× | 1.05× |

How the scale is built and what it guarantees:

- **Why the old table disagreed with itself.** Google Ads Keyword Planner counts the exact phrase, while Google Trends matches broadly. Unit-conversion and very short queries therefore sit far above their Keyword Planner volume on Trends (for example JP `時刻`: 4,500 → 380,000). With raw Keyword Planner numbers, two anchors in one region implied daily volumes that differed by 5.9× to 132×, so the same term calibrated against different tiers could differ by more than 3× (Worldwide `gemini 4`: 3.59× between `sudoku`, `stopwatch` and `word search`; US: 2.48×).
- **One Trends scale per region.** Anchors were chained through overlapping pairs and triples on the 90-day daily window (`today 3-m`), fitted by weighted log-least-squares, and cross-checked on the 7-day hourly window. Each region's `dailySearches` is that scale times the anchor's chained relative level, rounded to two significant digits. `dailySearches` is therefore a Trends-equivalent daily search estimate, no longer the raw Keyword Planner median; the Keyword Planner core group only fixes the absolute level of each region's scale.
- **Internal consistency `<= 20%`.** Within a region, the implied searches/day of any two anchors differ by at most 20%. On the full-precision chain this is 1.01×–1.06× per region (anchors are rounded to two significant digits). [`test/baseline-ladder-consistency.test.ts`](../test/baseline-ladder-consistency.test.ts) replays the committed [`test/fixtures/ladder-2026-12-08.json`](../test/fixtures/ladder-2026-12-08.json), whose `scale90` values are quantized to three decimals. That adds quantization error on the smallest anchors (for example US `psi to bar` = 0.005), so the replay spread is slightly wider, 1.01×–1.14× (US 1.14×), and the guard fails CI if any region exceeds `max/min <= 1.20`, if a pre-ladder anchor disappears, or if `dailySearches` stop increasing. In the Worldwide `gemini 4` smoke test, calibrating against `sudoku`, `stopwatch` and `word search` now agrees within 1.08× (US: 1.02×).
- **JP `目覚まし`** is published as 12,800 (three significant digits) because two-digit rounding would have tied it with `囲碁` at 13,000.
- **Reference accuracy is unchanged: ±50%.** Extrapolating a ratio far beyond the nearest anchor, or reading a term at a different time of year than the 90-day window, can still be off by up to ±50%; treat the numbers as an order-of-magnitude estimate, not measured Google volume. Seven-day hourly validation still gates anchors: an anchor with fewer than 80% nonzero hourly points is `dailyOnly` and used only for 30-day and longer windows. The 1,000-searches/day tier stays empty in US, GB, DE, FR, JP and Worldwide because no candidate reached 80% nonzero hourly points.
- **Where it shows up.** `trends_compare(..., calibrate: true)` names each estimate's anchor in `summary`; `trends_snapshot`, `trends_ask` and the dsh dashboard use the same bundled ladder and the synced `index.json`.

## Historical baselines (2026-11-16 and 2026-11-19)

Revision `2026-11-19` was the previous 59-anchor MEKA v1 catalog, built from raw Google Ads Keyword Planner volumes; revision `2026-12-08` keeps all 59 of its anchors but replaces their numbers with the single-scale ladder above. Before that unification, the package shipped a 10-entry regional table reviewed on **2026-11-16** (US `sudoku` 63,000 / `gpts` 3,500, plus single-anchor estimates for CA, GB, AU, DE, FR, JP, IN, and Worldwide). The dated evidence directory below is preserved as historical validation evidence.

### Reading search-volume estimates in dsh

A dashboard comparison starts one batch of up to five terms, including any
available reference slots. If an estimate is missing, **Estimate separately**
uses the saved region and time preset with a smaller group of regional anchors.
Each click starts one comparison through the current connection. Actor runs are
metered and their returned usage is included in the local cost card. History
shows the saved follow-up. A shifted rolling window appears with its own dates.

Dashboard estimates multiply a regional reference's historical daily baseline
by the target-to-reference mean interest ratio from matched, settled samples.
Sparse series and weak anchors leave the estimate blank. When usable anchors
give estimates more than 2× apart, the dashboard displays their spread. Short
intervals are expressed as daily equivalents. The year-long baseline is applied
to windows up to a year.

## Validation evidence

[The dated evidence directory](https://github.com/meka-im/google-trends-for-agent/tree/main/validation/2026-11-16-regional-baselines/) contains the API responses, source observations and Google Trends comparisons used for this review. Each new region was compared against ChatGPT in 24h and 7d windows, using one shared 0–100 scale per query. All sixteen final comparisons returned `ok`; their selected anchors passed the current reliability gate. There was no `BLOCKED` or `RATE_LIMITED` result. The benchmark demonstrates data access and numerical eligibility; it does not establish the accuracy of absolute search-volume estimates.

The evidence also retains rejected candidates. Canadian `gpts` had only 4 nonzero points out of 169 in the initial 7d probe. Indian 24h `sudoku` had only 3 nonzero points out of 180 against ChatGPT, so India's automatic anchor is `calculator`. Japanese validation used the literal `ナンプレ`, not an English spelling or a translated topic. Automated tests replay the saved comparisons through the snapshot conversion path without calling Google.

## Configuration and deployment

Version 2 baseline files keep the same shape: `anchors[{term, geo, dailySearches, tolerance?}]` and optional `windowAnchors.short` / `.long`. An explicit empty anchor `geo` now means Worldwide; an omitted geo in a file is invalid. The dsh schema continues to default an omitted geo to US and preserves an explicit empty value. User entries win over built-ins for the same normalized term and geo. A per-window override applies across query regions, so the selected term still needs a matching regional baseline.

The SDK exports `BASELINE_CATALOG`, including source URLs, measurement periods and source-check dates. The dsh page shows the complete built-in list by default, with a region filter for browsing. Browsing does not change query defaults or save any baseline. Custom overrides appear separately and retain existing edits; new custom rows start from the selected default region. Baselines and automatic selection come from the same shared catalog in CLI, MCP, the Actor and dsh.

For calibrated country requests, dsh includes the regional baseline and window choices in the bounded Actor request, so an existing Actor can use the supplied calibration. Worldwide calibrated requests require a current Actor build that accepts an empty anchor geo; rebuild an own Actor from `main` when updating the plugin. Relative-interest tools do not acquire a calibration requirement. Updating a package does not redeploy an own Actor or save a user's plugin configuration.

When reviewing a new source, preserve its actual measurement period, add a new dated evidence directory, verify both windows, and review source disagreement before changing a published estimate. Keep unsupported or unverifiable calibrations unavailable rather than filling them from another region.
