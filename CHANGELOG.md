# Changelog

## 0.2.73 — 2026-12-26

### Node.js MCP SDK guide, Windows CI & security lockfile bump
- **Node.js MCP SDK client guide (#94)**: added `docs/clients/node-sdk.md` and linked it from `docs/clients.md` for local stdio and optional `actor-public` egress on Node.js 20.6+, including selective `HTTPS_PROXY`/`GTFA_*` env forwarding guidance.
- **Windows CI, MCP stdio smoke check & security lockfile bump (#95)**: added `Checks (Windows, Node 24)` (`windows-latest`) and `scripts/check-mcp-stdio-smoke.mjs` (`check:mcp-stdio`) to CI, fixed 5 Windows test portability issues (`actor-store`, `cli`, `dashboard`, `dsh`, `short-window-repro`), and updated transitive `axios` (`1.21.0` → `1.23.0`, resolving `GHSA-26pv-57r2-4g6r`).

## 0.2.72 — 2026-12-23

### Chart rendering & dependency audit hygiene
- **Isolated chart samples between gaps (#91)**: `renderTrafficChart()` now renders isolated non-gap, non-null term and anchor samples as `<circle r="2">` markers instead of dropping single-point segments, while preserving line breaks across missing buckets and supporting anchor-only single-point charts.
- **Security dependency & audit update (#92)**: updated transitive `hono` to `4.13.28` (`GHSA-fchq-xxfc-3c5m`) and allowlisted unused `apify -> @crawlee/utils -> cheerio@1.0.0-rc.12 -> domutils@3.2.2` advisories in `scripts/check-audit.mjs`.

## 0.2.71 — 2026-12-22

### Apify referral attribution
- **Apify referral links (`?fpr=meka`) (#89)**: added `APIFY_REFERRAL_ID` (`'meka'`) and `apifyReferralUrl()` in `src/options.ts`, updated `GTFA_STORE_URL`, `APIFY_SIGNUP_URL`, and `APIFY_PRICING_URL`, and appended `?fpr=meka` to user-facing Apify browser links across `README.md`, `README.zh-CN.md`, `README.ja.md`, `docs/reference.md`, `docs/releasing.md`, `docs/clients/cursor-vscode.md`, and `docs/clients/muse.md`. Protocol, API, OAuth device verification (`console.apify.com/authorize/device`), and docs URLs remain unchanged.

## 0.2.70 — 2026-12-20

### Storage hardening, signed Actor `chartUrl` & security dependency update
- **Signed Actor `chartUrl` (#83)**: Actor dataset rows use signed `KeyValueStore.getPublicUrl` links so charts open cleanly from Apify storage.
- **Snapshot validation & cache identity (#85, #87)**: `SnapshotStore.history()` validates nested `points`, `anchor`, `popular`, `rising`, `regions`, `warnings`, `status`, `fetchedAt`, optional `validation` (preventing `src/validate.ts:152` crashes), `error`, and `stopError`, and filters disk entries by cache key before sorting/limiting; `diffSnapshots()` and `snapshotDiff()` guard against corrupt in-memory snapshot objects while keeping non-UUID `id` fixtures compatible.
- **Query history reconciliation & corrupt-file tolerance (#86, #87)**: `reconcileDailyVolume()` keeps `<id>.meta.json` `dailyVolume` aligned across both `saveBatch()` and `saveVolumeCheck()` (including retries, updates, and failed checks), `get()` aligns with `entries(true)` for legacy `volumeChecks`, and corrupt `.volume.json` / `.meta.json` / `.json` entries are filtered or return `null` instead of dropping history or throwing.
- **Security dependency bump (#84)**: updated dev dependency `vite` from `8.3.5` to `8.4.4` (resolves `GHSA-p4f5-76q4-ffq7`).

### Round-5 hardening: snapshot stopError, Actor `now` empty list
- **`trends_snapshot` honors `stopError`**: a partial primary snapshot whose optional related-queries call hit `RATE_LIMITED`/`BLOCKED` now surfaces that stop as the envelope `status: 'blocked'` / `error` (with `retryAfterSec`) while keeping the primary series, matching `validate`. Multi-tier calibration skips the round-2 `runCompare` instead of sending another upstream request right after a 429.
- **Actor `tool: "now"`**: a country whose Trending Now list is upstream-OK but empty is pushed as a `no_data` row and the run completes (same semantics as `ask`/`compare`), instead of failing with `No usable data.`; an errored country still fails/partials the run.

### Round-4 hardening: geo error severity, errored-geo diffs, quick-rule races, Node 20.0 abort signals, orphan eviction
- **Trending monitor multi-region errors**: the most severe geo failure wins (`RATE_LIMITED`/`BLOCKED` over `NETWORK_ERROR`/others, keeping the longest `Retry-After`), so `[US: NETWORK_ERROR, GB: RATE_LIMITED]` now activates the auto-poll pause instead of reporting the first error.
- **`diffTrendsNow`**: a geo whose previous or current snapshot errored is returned with empty diffs and `skipped: 'error'` instead of being diffed as empty (no false `removed`/`added` spikes).
- **Dashboard quick rule controls**: interval / Actor-fallback toggles are serialized against the latest confirmed rule, so two rapid toggles keep both changes, and a failed save shows in the page error banner instead of an unhandled rejection.
- **Node >= 20.0**: all `AbortSignal.any` uses go through `anyAbortSignal` (`src/abort-signal.ts`), which falls back to a listener-based controller on Node 20.0-20.2 where `AbortSignal.any` is undefined.
- **Query history**: saving also sweeps orphaned `<id>.json` / `<id>.volume.json` / corrupt `<id>.meta.json` files older than 60 s (fresh files of a concurrent writer are never touched) so crashes cannot grow the journal directory unbounded.

### Round-3 hardening: state preservation, partial geo refresh, Retry-After, update-check throttling
- **Corrupt state is never silently overwritten** (`trending-monitor.json`, `radar-state.json`): only a missing file (`ENOENT`) is a clean fresh state. `load()` stays read-only (defaults in memory, file untouched); the first mutation on a file that is invalid JSON or the wrong shape moves it aside as `<file>.corrupt-<timestamp>` before resetting, and an unreadable file (e.g. `EACCES`, `EISDIR`) makes the mutation fail instead of replacing it.
- **Multi-region partial refresh**: when one region fails, its previous items are carried forward instead of being dropped, so a recovered region is no longer reported as brand-new unread items.
- **Monitor 429/block pause honours `Retry-After`**: cooldown is `max(30 min, Retry-After)` capped at 24 h; a later hit never shortens a longer live pause.
- **Version check**: a failed GitHub release check (403/429/network/http) starts a persisted 15 min cooldown for automatic `/status` checks (an explicit refresh may still retry, except after a rate limit); the release body is read through the shared 512 KB capped reader; an actor-own history lookup that found no runtime is cached (5 min TTL, cleared when a runtime is recorded/cleared).
- **MEKA baselines sync**: callers sharing one in-flight sync are ref-counted; one caller aborting no longer fails the others, and the upstream fetch is cancelled only when the last caller leaves.

### Round-2 hardening: snapshot history, drift warning placement, baselines size cap
- **`SnapshotStore.history()`**: reads snapshot files through a bounded pool (8 at a time) and skips truncated/corrupt/wrongly-shaped or unreadable files instead of throwing, so one bad file no longer fails `trends_ask`/`trends_snapshot` or surfaces as `NETWORK_ERROR` in dsh.
- **Actor runtime-drift warning**: now appended to `meta.warnings` (no undocumented top-level `warnings`) after the cache write, so version-drift text is never persisted in the 360-minute cache and cannot be replayed after an Actor upgrade.
- **MEKA baselines sync**: rejects oversized responses by `Content-Length` and stops streaming once the 2 MB cap is exceeded.

### Round-1 hardening: safe URLs, Unicode radar keys, monitor concurrency, badges, catalog attribution
- **Safe external URLs** (`src/safe-url.ts`): `safeHttpUrl` keeps only `http:`/`https:`; applied to HN/GitHub/Hugging Face radar URLs (per-segment `encodeURIComponent` for Hugging Face ids), to persisted `radar-state.json` on load, and again at render in `src/client/new-term-radar.tsx`.
- **Unicode-aware `normalizeRadarKey`**: keeps letters, marks and numbers (`\p{L}\p{M}\p{N}`), so kana, Hangul, Cyrillic and accented Latin no longer collapse to an empty key in scans, Watch Pool add and reconcile.
- **Trending monitor**: one shared in-flight refresh per rule with its own abort controller (scheduler and manual refresh join instead of overlapping; the upstream fetch is cancelled only when every caller aborts), Actor fallback errors pass through `safeErrorMessage`, `dailyCap` is counted per rule (`dailyRuns.byRule`), a rate-limit pause is only lifted by a successful refresh of the rule that caused it (or on expiry), same-day legacy counts seed every rule's cap on upgrade, and manual refresh no longer wipes unread alerts until `markRead`.
- **Dashboard badge** is seeded from cached Radar/monitor state on load and when leaving the Radar tab (GET only, no upstream scan).
- **Catalog attribution**: `calibratedCompareSummary` and batch results report the active (possibly synced) catalog revision via `currentMekaBaselineVersion()`.

### Dashboard Radar tab: new-term radar + multi-region Trending Now monitor
- **Third top-bar tab `Radar` / `新词雷达`** (`src/client/dashboard.tsx`, `dashboard-state.ts`, `dashboard-locale.ts`, `dashboard-theme.ts`) with a sub-mode switch between **New-term radar** (`src/radar.ts`, `src/client/new-term-radar.tsx`: GitHub / Hugging Face / Hacker News / Google Trends Now discovery, resonance scoring, Watch Pool `watching → rising → cooling`) and **Region monitor** (`src/trending-monitor.ts`, `src/client/trending-monitor.tsx`: up to 5 regions per rule, NEW / SURGING diff, local-first `$0` fetch, opt-in Actor fallback via `callActorTool`). Terms drill into Query, and an unread badge on the tab sums both modes.
- **Owner-only routes** `/api/gtfa.radar` and `/api/gtfa.trending` (`src/radar-route.ts`, `src/trending-monitor-route.ts`): strict `zod` bodies, size caps, cross-site rejection, one in-flight scan/refresh, redacted errors (`src/monitor-util.ts`), and a `startTrendingScheduler` registered through `ctx.effect` so teardown aborts in-flight refreshes and clears the timer.
- **R3 growth cap everywhere**: shared `src/trending-growth.ts` (re-exported by `src/trending.ts`) renders `>= 1000%` as `1000%+` in the radar, monitor items/events and legacy persisted labels.
- **State safety**: atomic temp-file writes plus per-file serialized read-modify-write, so scans, scheduled refreshes and Watch Pool / rule edits no longer overwrite each other.

### Single-scale ladder baselines `2026-12-08` & calibrated `trends_compare` summary
- **Bundled catalog rebuilt as one scale per region** (`src/dsh-baselines.ts`, `MEKA_BASELINE_VERSION = "2026-12-08"`): 64 anchors = all 59 `2026-11-19` anchors kept + 5 new (`crossword`, `tic tac toe`, `clock`, `speed test` in GB, `脳トレ`), strictly increasing `dailySearches` per region, `dailyOnly` from the 7-day hourly nonzero ratio (`< 80%`: US `psi to bar`, CA `psi to kpa`, GB `word search`, DE `zoll in mm`, FR `taux de change`). Implied searches/day of any two anchors in one region now agree within 20% (full-precision chain 1.01×–1.06×; CI replay of the 3-decimal `scale90` fixture 1.01×–1.14×; was 5.9×–132× on raw Keyword Planner volumes); extrapolation beyond the nearest anchor stays a ±50% reference. Regional middle-anchor defaults change (Worldwide `sudoku`, GB `solitaire`, FR `mots fléchés`, JP `タイマー`, DE `Kreuzworträtsel`); JP `目覚まし` is 12,800 so the ladder stays strictly increasing. `.actor/input_schema.json` anchor choices now list all 47 distinct anchor terms.
- **`trends_compare(..., calibrate: true)` `summary` names the anchor and calibrated volume** (`calibratedCompareSummary` in `src/tools.ts`): appends `; calibrated (<revision>): <keyword> ≈ 91.2k/d (via <anchor>)` per keyword (`< N/d` for floor readings, `through <keyword>` when inferred from a calibrated peer); `summary` is unchanged when `calibrate` is false or nothing is calibrated. `COMPARE_DOC` and the calibration guidance in `src/baseline-catalog.ts` describe it.
- **CI consistency guard** (`test/baseline-ladder-consistency.test.ts` + `test/fixtures/ladder-2026-12-08.json`): bundled catalog equals the measured index 1:1, keeps 100% of the 59 earlier anchors, requires strictly increasing `dailySearches`, and fails if any region's measured 90-day chained implied volumes differ by more than `max/min <= 1.20`; also covers the `summary` attribution.
- **Docs**: `docs/baselines.md`, `docs/reference.md`, `docs/mcp-api.md`, READMEs and `AGENTS.md` describe the ladder; the `2026-11-16` and `2026-11-19` tables are kept as dated history.

## 0.2.69 — 2026-12-08

### Unified Round-1/Round-2 snapshot calibration & `trends_now` 1000% cap clarity
- **Unify `trends_snapshot` top-level `traffic` with `calibration.series[0].traffic` & `compare.batchVolume` (R2)**: In `applySnapshotMultiTierCalibration` (`src/snapshot-calibration.ts`), unify Round-1 and Round-2 calibration whenever `!unreliableVerdict && estimate.traffic.average !== null && Boolean(estimate.anchor)`—syncing top-level `traffic`, `traffic7d` (on `now 7-d`), `anchor.level`/`ratio` (from settled-paired points while preserving Round-1 `env.anchor.note`), `series.points[i].traffic`, `summary`, and `verdict.basis`, while keeping chart file re-rendering scoped to `rescuedWithRound2`.
- **`trends_now` `growthPct` 1000% cap clarity (R3)**: Export `TRENDING_GROWTH_CAP_PCT = 1000` and `trendingGrowthLabel()` (`"1000%+"` when `>= 1000`, otherwise `"<N>%"`), add `growthLabel` and `growthCapped` to `TrendingItem` (`src/trending.ts`), emit `growthLabel` and optional `growthCapped: true` in `nowEnvelope` / `projectNowEnvelope` and explain the upstream 1000% cap in `trendingDoc()` (`src/tools.ts`), add `growthLabel` after `growthPct` in `gtfa now --format csv` (`src/trending-cli.ts`), and update `docs/mcp-api.md`, `docs/reference.md`, and `dsh/skill.md`.
- **Actor cache schema v5**: Bump `ACTOR_CACHE_SCHEMA_VERSION = 5` (`src/actor-on-demand.ts`) to cleanly invalidate cached v4 `trends_snapshot` and `trends_now` envelopes.

## 0.2.68 — 2026-12-07

### Unified verdict, multi-tier calibration & compact output contracts
- **Unified `trends_ask` verdict onto `verdictFor` (PR #72, P1)**: Return `no_data` (`low` confidence) when related queries are empty and `gapRatio >= 0.5`; expose `ruleVersion = 2` and `basis` on `TermVerdict` / `verdictEnvelope`, enforce calibration status/confidence caps and invariant nulling of `anchor.traffic` / `anchor.ratio`, and avoid duplicating `verdict.warnings` into `meta.warnings` (`src/trends-snapshot.ts`, `src/snapshot-calibration.ts`, `src/validate.ts`, `src/tools.ts`, `src/ask-cli.ts`).
- **Multi-tier batch calibration & completion accuracy (PR #72, P2/P3)**: Expose `baselineCatalogRevision` on `BatchResult`, isolate dominant mega-terms and retry lower-tier anchors across rounds, tighten `state.complete` to require every term to reach a terminal calibrated/unavailable state, and surface `Calibration incomplete (...)` warnings in `trends_compare` `meta.warnings` (`src/batch-types.ts`, `src/dashboard-batch.ts`, `src/tools.ts`).
- **Compact `trends_now` & Actor cache projection (PR #72, P4)**: Add `relatedLimit` (default `5`, `0..100`) and `full` (default `false`) to `trends_now` with `relatedQueriesTotal` on truncation, fetch `full: true` upstream in the Apify client, and project compact envelopes locally (`src/tools.ts`, `src/actor-on-demand.ts`, `docs/mcp-api.md`).
- **Scale-compression warning in `trends_compare` (PR #72, P5)**: Flag peers with `peak <= 5` alongside `maxPeak >= 50` as `<5% of peak (scale compressed)` in `summary` and emit a `Scale compression` warning in `meta.warnings` (`src/tools.ts`).
- **Actor cache schema v4 & drift hint fix (PR #72, P6)**: Bump `ACTOR_CACHE_SCHEMA_VERSION = 4` and clarify the `plugin-behind` in-memory vs disk restart hint in `describeActorRuntimeDrift` (`src/actor-on-demand.ts`, `src/version-check.ts`).

## 0.2.67 — 2026-12-07

### Pre-launch zero preservation, cache freshness & verdict contract hardening
- **Pre-launch `hasData: false` preservation on non-hourly windows (PR #70)**: Scope `hasData: false` gap marking strictly to intraday/hourly windows (`now \d+-H`), preserving legitimate pre-launch zero buckets on `now 7-d` and longer timeframes across `src/gaps.ts`, `src/calibration.ts`, `src/dashboard-batch.ts`, `src/dashboard-volume.ts`, and `src/snapshot-calibration.ts`.
- **Cache freshness in `summary` & upfront short-window caveats (PR #70)**: Surface `, cached <N>m ago` / `, cached <N>h ago` inside `summary` whenever `meta.cached` is true and `ageMin >= 5` across `trends_snapshot`, `trends_ask`, and cached Apify Actor runs (`src/trends-snapshot.ts`, `src/tools.ts`, `src/actor-on-demand.ts`), and emit `windowNote` on `now 1-H` / `now 4-H` envelopes alongside `tables.note` pointing to `trends_compare(..., calibrate: true)` when related tables are non-empty (`src/trends-snapshot.ts`, `src/tools.ts`, `docs/mcp-api.md`).
- **Verdict contract v2 & deduplicated warnings (PR #70)**: Add `verdict.ruleVersion = 2` (`VERDICT_RULE_VERSION`) and `verdict.basis` (`source`, `settledPoints`, `gapPoints`, `gapRatio`, `calibrationStatus?`), force `flat` with `low` confidence when `gapRatio >= 0.5`, cap uncalibrated interest-only confidence at `mid`, and keep `verdict.warnings` on `verdict` without duplicating them into `meta.warnings` (`src/trends-snapshot.ts`, `src/tools.ts`).

## 0.2.66 — 2026-12-07

### Short-window sampling, calibration gating, read-only store, version cache & Apify 5xx hardening
- **Short-window `hasData: false` & spike/verdict/confidence hardening (PR #68)**: Preserve `hasData: false` in `pointsOf()`, suppress false `spiking` calls on sparse short windows (`isSparseShortWindow` + `detectFreshSpike`), suppress misleading `steady` verdicts when `latest === 0` / `settledLatest === 0`, and cap sparse hourly confidence at `'low'` (`src/snapshot.ts`, `src/trends-snapshot.ts`, `src/gaps.ts`).
- **Unified unavailable calibration & explicit `chart7d.reason` (PR #68)**: Set `calibration.status = 'unavailable'` for both `reasonCode: 'samples'` and `reasonCode: 'anchor'` (eliminating bogus minute-level `peak` while syncing `traffic7d` / `anchor7d`), and always populate `chart7d.reason` when `chart7d.path === null` (`src/snapshot-calibration.ts`, `src/calibration.ts`, `src/dashboard-volume.ts`, `src/trends-snapshot.ts`).
- **Deterministic `snapshotId` caching & read-only `SnapshotStore.save()` fallback (PR #68)**: Stabilize `snapshotId` lookup/caching in `trends_ask(validate: true)` and gracefully fall back to in-memory storage on `EPERM` / `EACCES` / `EROFS` (`src/validate.ts`, `src/snapshot.ts`, `src/tools.ts`, `src/ask-cli.ts`).
- **Stale `.version-status.json` auto-refresh & idempotent Apify 5xx retry (PR #68)**: Auto-refresh stale `.version-status.json` when `pluginVersion > cached latestRelease` and suppress stale older release banners (`src/dsh-version.ts`); retry idempotent Apify `GET` / `abort` requests on transient `502`/`503`/`504` via `fetchWithRetry` while keeping billable `POST /runs` non-retriable (`src/actor-on-demand.ts`, `src/actor-request.ts`, `docs/mcp-api.md`).

## 0.2.65 — 2026-12-07

### Compact default Agent envelopes & clearer tool schemas
- **Compact `trends_snapshot` default & 3x deduplication (PR #66)**: Add `points` flag (`default: false`, CLI `--points`) and `projectSnapshotPoints()` (`src/snapshot-calibration.ts`, `src/tools.ts`, `src/snapshot-cli.ts`). Default Agent responses omit redundant `series.points`, `series.anchorPoints`, and `calibration.series[*].points` / `range.points` (keeping `series: { pointCount, anchorPointCount }` and full calibration/chart outputs), cutting default payload size by >75% while preserving full points for Dashboard UI (`src/dashboard-single.ts`, `src/dashboard-routes.ts`, `src/dsh.ts`) and Apify Dataset v1 (`src/actor-run.ts`).
- **Compact `trends_ask` default regions & diff moves (PR #66)**: Add `full` flag (`default: false`, CLI `--full`, `src/tools.ts`, `src/ask-cli.ts`) capping `regions` and `diff.regionMoves` (sorted by largest rank delta) to top 10 with `meta.regionsTotal` / `meta.regionMovesTotal` when truncated, while keeping full lists for Dashboard UI and opt-in callers.
- **On-demand Actor cache projection (PR #66)**: Bump `ACTOR_CACHE_SCHEMA_VERSION = 3` in `src/actor-on-demand.ts`, fetch full payloads from Apify Actor (`points: true`, `full: true`, `svg: true`), strip `points`/`full` from cache keys, and project compact envelopes locally without redundant Actor runs.
- **Schema & documentation clarity (PR #66)**: Clearly document `rising[].value` (raw percent-growth number; `>= 5000` displays as `"Breakout"`, not search volume), `tables.*.estDaily: null` (pointing to `trends_compare(..., calibrate: true)`), `points`/`full` defaults, and `svg: true` vs `chart.path` across `src/tools.ts`, `src/mcp.ts`, `docs/mcp-api.md`, `docs/reference.md`, `README*.md`, `dsh/skill.md`, and `.actor/README.md`.

## 0.2.64 — 2026-12-07

### Transport, doctor, calibration, MCP, Actor, CLI, and dsh hardening
- **Audit Hardening (PR #64)**: Resolved 17 correctness, reliability, and contract findings across transport, doctor, calibration, MCP, Actor, CLI, and dsh:
  - Preserve upstream rate-limit cooldowns in `fetchWithRetry` (`src/transport.ts`, `src/client.ts`) and eliminate stale cooldown classifications in `gtfa doctor` (`src/doctor.ts`).
  - Harden `trends_snapshot` and `estimateBatch` calibration against partial/round-2 edge cases (`src/snapshot-calibration.ts`, `src/snapshot.ts`, `src/trends-snapshot.ts`, `src/dashboard-batch.ts`, `src/batch-types.ts`, `src/tools.ts`).
  - Fix `/mcp` POST abort-race & tool lifecycle handling (`src/http.ts`, `src/mcp.ts`, `src/mcp-bin.ts`), Actor request & egress forwarding edge cases (`src/actor.ts`, `src/actor-request.ts`, `src/api.ts`, `src/egress.ts`), CLI validation/output contracts (`src/baselines-cli.ts`, `src/trending-cli.ts`, `src/validate.ts`), and dsh bridge/route/UI edge cases (`src/dsh.ts`, `src/dsh-routes.ts`, `src/dsh-baselines-sync.ts`, `src/client/index.tsx`), plus 16 new regression tests and ambient proxy-env isolation in `test/setup.ts`.
- **Doctor Diagnostics (PR #48)**: Stop diagnostic retries and preserve active rate-limit cooldown windows during `gtfa doctor` runs (`src/doctor.ts`).
- **Dashboard Advanced Toggle (PR #63)**: Toggle Advanced `<details>` synchronously on summary click so repeated interactions stay in sync (`src/client/dashboard.tsx`).

## 0.2.63 — 2026-12-05

### Multi-tier snapshot calibration, runtime/egress hardening, CLI/version fixes & Dashboard UI reliability
- **Issue #56 / PR #57**: Shared multi-tier MEKA anchor calibration for `gtfa snapshot` (`src/snapshot-calibration.ts`, `src/snapshot-cli.ts`, `src/tools.ts`), `GTFA_SNAPSHOT_DIR` / `GTFA_CHART_DIR` environment overrides across `snapshot`, `ask`, and `baselines`, `gtfa now --categories` alias (`src/trending-cli.ts`), and `@crawlee/core` `minimatch` `11.0.10` override (`GHSA-3924-r96c-gp9w`).
- **Core, Transport, OAuth & Egress Hardening (PR #58)**: `POST /mcp` transport lifecycle cleanup and 504 deadline handling (`src/http.ts`), OAuth `resolveToken` queue generation safety (`src/apify-oauth.ts`), local pre-validation in `wrapToolsWithEgress` (`src/egress.ts`), `compareTrends` retry/origin forwarding (`src/api.ts`), body-read abort safety in `ApifyAccountClient` (`src/apify-account.ts`), `actorsCache` invalidation on Actor deploy (`src/apify-actor.ts`), and partial secondary-widget preservation for non-timeline primary queries (`src/client.ts`).
- **Calibration & Snapshot Consistency (PR #59)**: Reject sub-0.5 fractional `dailySearches` (`src/calibration.ts`), `settledLatest: null` on empty settled series (`src/traffic.ts`, `src/dashboard-volume.ts`), `dailyOnly` baseline filtering & `autoWindowAnchors` multi-tier rescue compatibility (`src/dsh-baselines.ts`, `src/dsh-baselines-sync.ts`, `src/snapshot-calibration.ts`), Round-2 snapshot chart SVG re-rendering + stale warning cleanup (`src/trends-snapshot.ts`), and malformed `gtfa.config.json` guard (`src/tools.ts`).
- **CLI, Version Cache & Health Scripts (PR #60)**: `ask --validate --from` Actor egress routing + `partial` (exit `2`) batch codes (`src/ask-cli.ts`), strict `--egress` / `--calibrate` / empty-flag validation (exit `4`) and CSV export fixes (`src/cli.ts`, `src/snapshot-cli.ts`, `src/trending-cli.ts`), `gtfa help compare` / `--` separator, serialized `createVersionStatusMonitor` load/persist + `actorId`-matched history bootstrap (`src/dsh-version.ts`), and hardened `apify-health`, docs, and package checks (`scripts/apify-health.mjs`, `scripts/check-docs.mjs`, `scripts/check-package.mjs`, `scripts/test-dsh-compat.mjs`).
- **Dashboard & Settings UI Reliability (PR #61)**: Await `TEST_CONNECTION_PATH` runtime persistence (`src/dsh-routes.ts`), accurate unsaved/own Actor update badge & banner resolution (`src/dsh.ts`, `src/client/update-banner.tsx`), `closeSettings` version refresh, StrictMode-safe `DashboardController` mount lifecycle (`src/client/index.tsx`), term-matched series alignment (`src/client/trend-chart.tsx`), synced MEKA anchor config saving (`src/client/dashboard.tsx`), `TIMED_OUT` (504) status differentiation (`src/client/dashboard-state.ts`), and starvation-free `reconcileRuns` (`src/dashboard-routes.ts`).

## 0.2.62 — 2026-12-04

### Sticky per-attempt proxy IP/NID coherence, full 429 retry refresh & fast failover timeouts
- Keep one sticky Apify Proxy session across bootstrap `HEAD /trends/`, `GET /explore`, and widget fetches (`rotatePerRequest: false`), rotating proxy IP and clearing/re-exploring on every `RATE_LIMITED` retry instead of skipping odd retries (`attempt % 2 === 0`), preventing IP/cookie/token mismatches that caused HTTP 429 loops (`PR #53`, `src/actor-proxy.ts`, `src/client.ts`, `src/actor.ts`).
- Prioritize non-Anglophone regional Google Trends origins first before Anglophone regional domains and `trends.google.com`, log origin host + path on proxy rotations and failovers, and lower Actor `minIntervalMs` under proxy to `300ms` (`PR #53`, `src/actor-proxy.ts`, `src/actor.ts`).
- Trim 0%-yield non-US residential fallback pools from default Apify Proxy tiers (`auto-global (5)` -> `auto-<country> (3)` -> `residential-<country> (2)`), preserve IP+NID coherence on bootstrap `/trends/` 429s with `Set-Cookie`, isolate optional `/widgetdata/relatedsearches` 429s from triggering tier failover, cap proxy request socket timeout at `10s`, and set Undici `ProxyAgent` connect timeout to `6s` (`PR #54`, `src/actor-proxy.ts`, `src/transport.ts`).

## 0.2.61 — 2026-12-04

### Allow rolling-window timestamp shifts across batch and retry calibration
- Relax cross-run timestamp equality checks in `estimateBatch()` so valid same-batch anchor comparisons survive relative-window hour/day rollovers instead of failing with `reason: 'samples'`, applying `projectToDisplayCurve()` only when display curves share timestamps (`PR #51`, `src/dashboard-batch.ts`).
- Guard 5-term `via` inference with display/round alignment and track `attempted` terms so skipped 5th terms still calibrate directly in round 2 under both automatic and pinned anchor modes (`PR #51`, `src/dashboard-batch.ts`).
- Allow `singleVolume()` and `trends_snapshot` multi-tier retries to calibrate whenever fresh round-2 curves contain settled points, avoiding spurious `WINDOW_MISMATCH` errors across rolling boundaries (`PR #51`, `src/dashboard-single.ts`, `src/tools.ts`).

## 0.2.60 — 2026-12-04

### 13-origin Google Trends regional domain rotation to eliminate HTTP 429 saturation
- Add the static 13-origin Google Trends whitelist (`TRENDS_ORIGINS`) and `resolveTrendsOrigin()` validation, rotate across regional domains on `RATE_LIMITED` in `TrendsClient` while persisting the working `originCursor` across queries, and parameterize `bootstrapUrl`, `bootstrapExploreUrl`, `exploreUrl`, `widgetUrl`, and `refererUrl` with a validated `origin` (`PR #49`, `src/core.ts`, `src/client.ts`).
- Normalize `safeRelatedLink()` results across whitelisted regional domains back to `https://trends.google.com/trends/explore?...` while rejecting untrusted origins or credentials (`PR #49`, `src/core.ts`).
- Export `buildActorOrigins()` in `src/actor-proxy.ts` and pass `origins` into `createTools()` in `src/actor.ts` so Apify Actor runs start from a randomized regional domain and place congested `trends.google.com` last, eliminating shared-proxy 16/16 HTTP 429 saturation (`PR #49`, `src/actor-proxy.ts`, `src/actor.ts`).

## 0.2.59 — 2026-12-03

### Tiered proxy failover thresholds, clean country pools & 2-step NID/token refresh
- Add per-tier `failoverThreshold` on `ProxyTier` (`auto-global`: `6`, `auto-<country>`: `2`, clean-country `residential-*` pools: `1`) and remove unpinned `residential-global` from default Apify Proxy tiers (`auto-global -> residential-us -> auto-us -> residential-ca -> residential-gb -> residential-au`) (`PR #43`, `PR #44`, `src/actor-proxy.ts`).
- Reuse valid `(NID, widget token)` for one rotated IP hop on widget HTTP 429 and refresh the session (`session.reset()` + `reExplore()`) every 2 retries (`attempt % 2 === 0`), on HTTP `401`, or on non-rotated errors (`PR #43`, `PR #45`, `src/client.ts`).
- Restore `300..1500ms` rotated `RATE_LIMITED` retry backoff (`min(maxWaitMs, 1500, 300 * (attempt + 1))`) and raise the Actor `rotatedMaxRetries` budget to `15` (`PR #43`, `PR #45`, `src/transport.ts`, `src/actor.ts`).

## 0.2.58 — 2026-12-03

### Hybrid Apify Proxy failover, per-request undici rotation, retry budget & partial degradation
- Switch Apify Actor default proxy back to `{ useApifyProxy: true }` with hybrid datacenter/residential alternating failover (`auto-global -> residential-<preferred> -> auto-<preferred> -> residential-ca -> residential-gb -> residential-global`, inserting `auto-global` rescue for explicit `RESIDENTIAL` callers), immediate `failoverThreshold: 1` tier advancement, per-request IP rotation (`rotatePerRequest: true`), and `isDataEndpointPath` outcome gating so `HEAD`/`explore` 200s never reset consecutive failure counts (`PR #37`, `PR #38`, `PR #39`, `PR #40`, `PR #41`, `src/actor-proxy.ts`, `src/actor.ts`, `.actor/input_schema.json`, `.actor/README.md`).
- Keep clean `undici` transport (`createDefaultTransport`) with graceful `ProxyAgent.close()` cleanup, set Actor `minIntervalMs: 500` and `rotatedMaxRetries: 12` (preserving `defaultMaxRetries: 0` for `Test connection` and `0..4` public input validation), tighten rotated `RATE_LIMITED` backoff to `min(maxWaitMs, 800, 200 * (attempt + 1))`, and always reset session + re-explore on widget `429`/`401` retries (`PR #37`, `PR #38`, `PR #40`, `src/actor.ts`, `src/client.ts`, `src/transport.ts`).
- Query `interestOverTime` first in `TrendsClient` and degrade gracefully to `status: 'partial'` when secondary widgets (`interestBy*`, `relatedQueries`, `relatedTopics`, capped at 2 retries) hit HTTP 429 after timeline data succeeds (`PR #37`, `PR #38`, `src/client.ts`).

## 0.2.57 — 2026-12-03

### Apify automatic proxy default, hardened cookie/retry transport & docs/security updates
- Switch Apify Actor default proxy to automatic (`{ useApifyProxy: true }`), rotate IP per request (`rotatePerRequest`), close previous `ProxyAgent` sessions cleanly (`ProxyAgent.close()`), and add 2-failure runtime multi-tier proxy failover including fallback to `auto-global` for legacy `RESIDENTIAL` callers (`PR #35`, `src/actor-proxy.ts`, `src/actor.ts`, `.actor/input_schema.json`).
- Harden cookie bootstrap to retain `NID` minted alongside HTTP 429 (while still stopping immediately on `/sorry` CAPTCHA), send Chrome 131 `User-Agent` and `sec-fetch-*` headers, reuse valid `NID + token` on rotated widget 429 Retry #1/#3, recover from retryable widget HTTP `401`, fix `word search` batch calibration starting anchor, and set `dsh` `defaultMaxRetries: 2` while keeping `Test connection` at `0` (`PR #34`, `PR #35`, `src/transport.ts`, `src/client.ts`, `src/dashboard-batch.ts`, `src/dsh.ts`).
- Add Japanese translation of the README (`README.ja.md`), link it in language switchers and package `files`, and update `ws` in `package-lock.json` for advisory `GHSA-37g9-w4hg-h9qr` (`PR #31`, `PR #32`, `PR #33`).

## 0.2.56 — 2026-12-01

### Re-project cached batch volume curves & honor Reuse saved result on estimation
- Re-project reused `batchVolume` entries onto the current **Interest** display curve (`projectToDisplayCurve`) and verify timestamp alignment before reusing, preventing pre-`0.2.55` history entries (with truncated trailing days or unprojected curves) from overriding **Estimated searches** (`src/dashboard-batch.ts`).
- Forward the Dashboard **Reuse saved result** checkbox (`fresh: !reuse`) through `action: 'batch'` and `action: 'estimate'` so unchecking it bypasses both saved history calibration reuse and Actor cache (`src/client/dashboard-state.ts`, `src/dashboard-routes.ts`, `src/dsh.ts`).

## 0.2.55 — 2026-12-01

### Reliable cache reuse, aligned volume curves, real zeroes & version polish
- Stabilize on-demand Actor cache keys by decoupling them from patch `VERSION`, volatile OAuth tokens, and irrelevant settings; extend local cache reuse to `trends_compare` and `partial` results so checking **Reuse saved result** avoids redundant Actor runs (`src/actor-on-demand.ts`, `src/tools.ts`, `src/client/dashboard-state.ts`, `src/client/dashboard.tsx`).
- Project calibrated batch daily volumes onto the displayed **Interest** curve (`projectToDisplayCurve`) so **Estimated searches** and **Interest** share identical curve shapes and peaks, and preserve real non-gap zero points instead of turning zeroes into `null` (`src/dashboard-batch.ts`, `src/dashboard-volume.ts`).
- Prevent cached Actor responses from overwriting newer observed Actor runtime versions, fall back cleanly when legacy calibration `points` is empty, ensure log-scale Y-axis ticks include the top bound, and fix SemVer prerelease numeric comparison (`rc.2 < rc.10`) (`src/dsh.ts`, `src/client/dashboard.tsx`, `src/client/trend-chart.tsx`, `src/version-check.ts`).

## 0.2.54 — 2026-12-01

### Preserve trailing breakout days in Estimated Searches chart & clean Y-axis ticks
- Keep trailing unsettled days (e.g., the latest 1–2 breakout days on `today 1-m`) in Dashboard calibrated volume `points`, `latest`, and `peak` using the settled calibration factor, so switching from **Interest** to **Estimated searches** no longer truncates recent spikes while keeping `average` and `settledLatest` strictly settled (`src/dashboard-volume.ts`).
- Display `stats.latest` (instead of `settledLatest`) in the **Latest** column of the **Interest** table so it matches the rightmost point on the curve (`src/client/dashboard.tsx`).
- Snap linear **Estimated searches** Y-axis ceilings to clean round ticks (`0 / 250 / 500 / 750 / 1K` instead of decimals like `246.4 / 985.6`) via `niceCeiling()` (`src/client/trend-chart.tsx`).

## 0.2.53 — 2026-12-01

### Official MCP Registry metadata & 400×400 Marketplace icon
- Add `mcpName` (`io.github.meka-im/google-trends-for-agent`) to `package.json` and `server.json` conforming to the Official MCP Registry schema (`2025-12-11`) for publishing to `registry.modelcontextprotocol.io`.
- Add a 400×400 PNG icon (`docs/assets/icon-400.png`) rendered from `icon.svg` for MCP marketplaces.

## 0.2.52 — 2026-11-30

### Smooth Google Trends-style curves in Dashboard TrendChart
- Upgrade `TrendChart` from jagged segmented polylines to continuous Fritsch–Carlson monotone cubic Hermite splines (zero overshoot) across internal low-sample gaps, with a dashed tail segment for the latest unsettled point matching Google Trends' official chart style (`src/client/trend-chart.tsx`).

## 0.2.51 — 2026-11-30

### Show observed Actor versions on Settings egress cards
- Expose `observedPublicActor` and `observedOwnActor` in `/api/gtfa.version` so Settings displays observed version badges directly on the **Public Actor** and **My Actor** cards, highlighting outdated personal Actors with a `vX.Y.Z · Update` badge (`src/version-check.ts`, `src/dsh-version.ts`, `src/client/index.tsx`).

## 0.2.50 — 2026-11-30

### Reduce HTTP 429 rate limits on Apify Actor runs
- Reset `Session` `CookieJar` on HTTP 429 / challenge responses so retries over newly rotated Apify residential proxy IPs start with a clean Google session instead of re-sending tainted `NID` cookies (`src/transport.ts`).
- Remove the rigid `apifyProxyCountry: "US"` default pin in `ACTOR_PROXY_DEFAULTS` and `.actor/input_schema.json` so Apify rotates across the global residential proxy pool instead of the most contested US pool while preserving explicit country overrides (`src/actor-proxy.ts`, `.actor/input_schema.json`).

## 0.2.49 — 2026-11-30

### Host-managed upgrade guidance (remove fragile self-upgrade)
- Remove the plugin's shell-based self-upgrade endpoint (`POST /api/gtfa.plugin-upgrade`) and `--config.minimum-release-age=0` bypass so package installation, lockfiles, and supply-chain cooldown policies remain cleanly owned by the dsh host (`src/dsh-version.ts`, `src/dsh-routes.ts`, `src/version-check.ts`).
- Tailor upgrade guidance by runtime profile: Desktop (`profile === 'desktop'`) directs users to the sidebar **Plugins** page without showing a CLI command box, while Web/CLI profiles show the matching `dsh plugin --profile <name> add google-trends-for-agent@latest` command (`src/client/update-banner.tsx`, `src/client/index.tsx`).
- Fix clipboard copy feedback so **Copied** is only shown when `navigator.clipboard.writeText` actually succeeds (`src/client/update-banner.tsx`).

## 0.2.48 — 2026-11-30

### OS-aware restart shortcut in upgrade banner
- Show the platform-appropriate quit shortcut (`⌘Q` on macOS, `Alt+F4` on Windows, `Ctrl+Q` on Linux, with a neutral fallback when unknown) in the post-upgrade restart instruction banner (`src/client/update-banner.tsx`, `src/client/index.tsx`).

## 0.2.47 — 2026-11-30

### Reliable one-click upgrade under pnpm minimumReleaseAge & Electron runtime
- Pass `--config.minimum-release-age=0` in both one-click upgrades (`POST /api/gtfa.plugin-upgrade`) and fallback upgrade commands so newly published releases are never silently downgraded by `dsh`'s `pnpm 11` supply-chain cooldown policy (`src/version-check.ts`, `src/dsh-version.ts`).
- Set `ELECTRON_RUN_AS_NODE=1` when invoking Electron's `process.execPath` to run DeepSeek Harness's bundled `pnpm.mjs`, preventing Electron Desktop from spawning a second app window, and use cross-platform `path.delimiter` for `PATH` augmentation (`src/dsh-version.ts`).
- Verify `installedVersion > pluginVersion` after running the upgrade command so npm indexing delays or policy rollbacks report an actionable error instead of falsely claiming success (`src/dsh-version.ts`).

## 0.2.46 — 2026-11-30

### One-click dsh plugin upgrade & cloud Actor 429 UX polish
- Add a one-click **Upgrade now** action (`POST /api/gtfa.plugin-upgrade`) in the dsh update banner with automatic profile detection (`desktop` vs `web`/`tui`), using DeepSeek Harness's bundled `pnpm` runtime for the Electron-managed `desktop` profile and `dsh plugin --profile <name>` for CLI profiles, plus matching fallback commands (`src/version-check.ts`, `src/dsh-version.ts`, `src/dsh-routes.ts`, `src/client/update-banner.tsx`).
- Downgrade Dashboard display from red **Blocked** to **Partial** with a calm hint whenever primary trend chart data already loaded and only secondary related queries or companion windows hit HTTP 429 (`src/client/dashboard.tsx`, `src/client/dashboard-locale.ts`).
- Replace local-only `HTTPS_PROXY/HTTP_PROXY` hints on cloud Actor 429/challenge errors with accurate Apify Actor guidance, and raise the Actor's proxy-rotation retry budget from `2` to `4` (`src/actor-on-demand.ts`, `src/actor.ts`, `src/core.ts`, `src/trending.ts`, `src/client.ts`).

## 0.2.45 — 2026-11-30

### npm package metadata & migration guide links
- Point `package.json` `homepage` to `https://meka.im/google-trends-for-agent` so npm and downstream registries link directly to the official product page while `repository` stays on GitHub.
- Add a **Migration guides & resources** section to `README.md` and `README.zh-CN.md` linking to the interactive demo, the 59 open Google Ads calibration anchors dataset, and both `pytrends` migration & real daily search volume guides.

## 0.2.44 — 2026-11-26

### dsh UI polish, local-failure Actor CTA & 1-click settings
- Keep the plugin details README separated from the settings form (`plugins.row.config`) while adding a 1-click in-panel Settings view (`renderSettings` with a back button) accessible from **Plugin settings**, the topbar route pill, and failure CTAs (`src/client/index.tsx`, `src/client/dashboard.tsx`, docs aligned).
- Restore the blue gradient `$5` monthly free-credit card with trend-curve artwork in Apify Actor settings (`src/client/theme.ts`, `src/client/index.tsx`).
- Add a compact **Local direct request** failure alert banner (`RATE_LIMITED`, `BLOCKED`, and generic local failures) with a 1-click **Switch Actor** CTA that automatically hides once current egress is switched away from `local`, plus a dedicated Actor auth/config setup banner (`INVALID_INPUT`) with a **Go to settings** CTA (`src/client/dashboard.tsx`, `src/client/dashboard-locale.ts`, `src/client/dashboard-theme.ts`).
- Add the MEKA baseline dataset source link (`https://meka.im/datasets/google-trends-anchors`) to calibration anchor cards, and immediately clear prior query results and reset `metric` to `interest` with a 2-column loading skeleton on new query submission (`src/client/dashboard-state.ts`, `src/client/dashboard.tsx`).
- Polish failed-query and dark-mode details: remove the `.gd-error` `!important` margin override, keep **Query details** labels single-line with raw error tucked inside expanded details, scope ChoicePicker overrides to dashboard toolbars, and update `GTFA_UPGRADE_COMMAND` to `dsh plugin --profile web add google-trends-for-agent@latest` (`src/client/dashboard-theme.ts`, `src/version-check.ts`).

## 0.2.43 — 2026-11-26

### dsh install walkthrough & docs alignment
- Add animated bilingual DeepSeek Harness (macOS) installation walkthrough SVGs (`docs/assets/demo-dsh-install-en.svg`, `docs/assets/demo-dsh-install-zh.svg`) embedded in `README.md`, `README.zh-CN.md`, and `docs/clients/dsh.md`.
- Simplify primary dsh install docs (`README.md`, `README.zh-CN.md`, `AGENTS.md`, `docs/reference.md`, `docs/clients/dsh.md`) to direct npm package installation (`google-trends-for-agent`), keeping GitHub `main` + `allowBuilds` as an optional development alternative.

## 0.2.42 — 2026-11-26

### npm release & documentation alignment
- Publish [`google-trends-for-agent`](https://www.npmjs.com/package/google-trends-for-agent) on npm with GitHub Actions provenance (`--provenance --access public` via `.github/workflows/publish-npm.yml`) and add the npm version badge to `README.md` / `README.zh-CN.md`.
- Update `README.md`, `README.zh-CN.md`, `AGENTS.md`, `docs/reference.md`, and client setup guides (`openclaw.md`, `codex.md`, `claude.md`, `cursor-vscode.md`, `dots.md`) to use `npm install -g google-trends-for-agent` and `npx -y -p google-trends-for-agent`, replacing stale pre-npm instructions.
- Document the standard `GitHub Release → npm publish → Apify Actor rebuild & health probe` release workflow in `docs/releasing.md`.

### Apify Actor resilience (included since 0.2.41)
- Add automatic Apify proxy session fallback (`RESIDENTIAL` → default Apify Proxy → direct) and bounded transient retries on rotating proxy runs (`src/actor-proxy.ts`, `src/actor.ts`, `src/client.ts`).
- Add twice-daily and on-demand Apify Actor health check & `UNDER_MAINTENANCE` auto-recovery workflow (`scripts/apify-health.mjs`, `.github/workflows/apify-health.yml`).

## 0.2.41 — 2026-11-22

### Per-Actor-run billing ledger & dual-view history (dsh)
- Persist an independent local Actor Run ledger (`.query-history/.actor-runs.json`, capped at 2,000 entries) capturing every on-demand Apify Actor run across primary queries, batch calibration rounds (`round` & `anchor`), single-keyword calibration retries, follow-up estimates, and Settings connection tests—including `FAILED`, `TIMED-OUT`, and caller `ABORTED` runs—without being erased when query history is cleared.
- Upgrade Dashboard **History** with a **By query｜By Actor run** switcher, per-query & per-run cost columns (`<$0.0001` sub-cent formatting), copyable Run ID pills, linked Actor run breakdown in Result **Query details**, read-only `reconcileRuns` pending cost sync, and **Test cost** in Settings diagnostics.

### Version upgrade system & UI polish (dsh + calibration)
- Add plugin and personal Actor version upgrade checks (`/api/gtfa.version`, `UpdateBanner` on Settings and Dashboard), directional runtime drift detection, explicit target latest version badges, and confirmed-build acknowledgement.
- Unify the dsh Settings and Dashboard palette system (`#2563eb` accent, semantic pills, clean `UsageDetails` rounding, and localized labels).
- Add per-client setup router/guides and allow hint-guided 3rd batch calibration rounds.

## 0.2.40 — 2026-11-21

### Cross-surface alignment (API, CLI, MCP, Actor, and dsh)
- Unify all surfaces on the **MEKA v1 calibration baseline catalog** (59 Google Ads Keyword Planner anchors across 7 regions: Worldwide, US, CA, GB, DE, FR, JP; revision `2026-11-19`), with first-boot automatic sync and manual sync via `gtfa baselines --sync` or dsh Settings (`/api/gtfa.baselines`, `/api/gtfa.baselines-sync`).
- Unify the default time window to **`now 7-d`** across Library API, CLI (`gtfa`), MCP (`gtfa-mcp`), Apify Actor, and the dsh plugin.
- Add multi-tier MEKA automatic calibration with second-round tier retry to shared `trends_snapshot` (`calibration` block, upgrading `anchor` / `traffic` when rescued) and optional `calibrate: true` / `--calibrate` (`batchVolume`) to `trends_compare`.
- Add Apify on-demand cloud egress (`--egress local|actor-public|actor-own`, `--actor`, `GTFA_EGRESS`, `GTFA_APIFY_ACTOR` with `APIFY_TOKEN`) to CLI (`gtfa`) and MCP (`gtfa-mcp`).

### dsh plugin UX & brand refresh
- Streamline the dsh panel to **Query** and **History** tabs, refine dashboard cards and settings page aesthetics, and replace the plugin and Actor logos with the blue-cyan folded ribbon mark.
- Consolidate the test suite (`48 → 35` files, `~2x` faster local test runs) and align all user/agent documentation (`README.md`, `README.zh-CN.md`, `AGENTS.md`, `docs/clients.md`, `docs/baselines.md`, `docs/reference.md`, `docs/mcp-api.md`).

## 0.2.39 — 2026-11-20

- Automatically calibrate single-keyword dashboard queries in up to two rounds.
- Use weak comparison signals to pick closer anchors for a manual follow-up. Keep estimates from sustained low keyword scores when the reference is strong.
- Sync 59 published MEKA anchors. Use nearby tiers for the first dsh comparison and include daily-only anchors in eligible follow-up estimates.
- Plot anchor disagreement as a per-sample range in the dsh search-volume chart. Restore missing samples from retained Actor results.
- Estimate missing search volume on demand from a saved dsh result. One explicit follow-up uses the selected connection and records the result and any Actor cost.
- Use matched, settled samples for dashboard estimates. Show an anchor range when eligible anchors disagree and display estimates at two significant digits.
- Unify the dsh query form for 1–5 terms, retain its draft/result across panel navigation, and show actual Actor progress with elapsed time.
- Add a native Google Trends sidebar panel and retain up to 1,000 local manual and Agent calls, including failures.
- Accept valid dsh browser requests forwarded through its internal HTTP bridge; preserve exact origin/Host and cross-site checks for account and Actor actions.
- Update an owned Actor from official main directly in dsh, with build progress and a bounded status wait, and verify the Actor's actual package version separately from keyword data checks (`GTFA_RUNTIME`).
