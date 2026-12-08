// @vitest-environment jsdom
import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dashboard, resultSeries } from '../src/client/dashboard.js';
import { TrendChart } from '../src/client/trend-chart.js';
import { NewTermRadar } from '../src/client/new-term-radar.js';
import { DashboardController } from '../src/client/dashboard-state.js';
import { DASHBOARD_EN, DASHBOARD_ZH } from '../src/client/dashboard-locale.js';
import { DASHBOARD_CSS } from '../src/client/dashboard-theme.js';
import type { ActorRunRecord, QueryRecord, SavedQuery } from '../src/query-history-types.js';

const t = (key: string) => DASHBOARD_EN[key] ?? key;
const times = ['now 1-H', 'now 4-H', 'now 1-d', 'now 7-d', 'today 1-m', 'today 3-m', 'today 12-m', 'today 5-y', 'all'];
const controllers: DashboardController[] = [];
beforeEach(() => {
  sessionStorage.clear();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { cleanup(); controllers.splice(0).forEach(controller => controller.dispose()); vi.restoreAllMocks(); });
function radarFixture() {
  const now = new Date().toISOString();
  return {
    version: 1, scannedAt: now, previousScannedAt: null, durationMs: 900,
    sourceCounts: { github: 1, huggingface: 0, hn: 0, google: 1 }, sourceErrors: {},
    items: [{
      id: 'radar-item-1', name: 'Grok Build', query: 'grok build', summary: 'US 24h Google 搜索量 50K+ (+2,500%)', category: 'trend', verdict: 'high_value',
      metrics: { ageHours: 6, ageLabel: '起涨 6h 前', velocityLabel: '50K+ · +2,500%', burstScore: 88, trafficValue: 50_000, growthPct: 2500 },
      sources: ['google', 'github'], resonance: 2, score: 150, isNew: true, firstSeenAt: now, geo: 'US', geos: ['US'],
      signals: [{ source: 'google', label: 'Google US · 50K+' }], discoveredAt: now,
    }],
    watchPool: [], highValueCount: 1, newCount: 1, resonanceCount: 1, lastAnalysis: null,
  };
}
function monitorFixture() {
  const now = new Date().toISOString();
  return {
    version: 1,
    rules: [{ id: 'rule-1', name: 'US Tech 4h', geos: ['US'], hours: 4, categories: [18], minVolume: 0, includeKeywords: [], excludeKeywords: [], intervalMinutes: 0, allowActorFallback: false, dailyCap: 12, createdAt: now, updatedAt: now }],
    snapshots: { 'rule-1': {
      ruleId: 'rule-1', fetchedAt: now, previousFetchedAt: null, egressUsed: 'local', durationMs: 1200, costUsd: 0, status: 'ok', newCount: 2, surgingCount: 0, unreadCount: 2,
      items: [{ rank: 1, title: 'DeepSeek V4', query: 'deepseek v4', geo: 'US', volume: 100_000, volumeLabel: '100K+', growthPct: 2500, categoryIds: [18], categories: ['Technology'], startedAt: now, endedAt: null, active: true, relatedQueries: [], newsCount: 3, diffStatus: 'new' }],
    } },
    events: [], dailyRuns: { date: now.slice(0, 10), count: 1 }, pausedUntil: null, pausedReason: null,
  };
}
function api(delay?: Promise<void>, customRuns?: ActorRunRecord[]) {
  let rows: QueryRecord[] = []; const results = new Map<string, SavedQuery>();
  let ledger: ActorRunRecord[] = [...(customRuns ?? [])];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.includes('gtfa.radar')) return Response.json({ ok: true, state: radarFixture() });
    if (url.includes('gtfa.trending')) return Response.json({ ok: true, state: monitorFixture(), categories: { 18: 'Technology' } });
    if (url.includes('?progress=')) return Response.json({ ok: true, progress: { requestId: url.split('?progress=')[1], phase: 'running', startedAt: Date.now() - 3000 } });
    if (body?.action === 'clear') { rows = rows.filter(row => !body.ids.includes(row.id)); return Response.json({ ok: true }); }
    if (body?.action === 'reconcileRuns') {
      ledger = ledger.map(run => run.costUsd === null ? { ...run, costUsd: 0.00015 } : run);
      return Response.json({ ok: true, updated: 1, remaining: 0, actorRuns: ledger });
    }
    if (body?.action === 'batch') {
      const saved = results.get(body.id)!;
      const batchVolume = {
        complete: true,
        rounds: [{ round: 1, anchor: 'sudoku', daily: 88000, targets: saved.record.terms }],
        runs: [],
        series: saved.record.terms.map(keyword => ({
          keyword,
          anchor: { term: 'sudoku', dailySearches: 88000 },
          traffic: { average: 12000, latest: 11000, settledLatest: 11000, peak: 15000 },
          points: [{ t: '2026-01-01', value: 10000 }, { t: '2026-11-01', value: 14000 }],
        })),
      };
      const updated: SavedQuery = { record: { ...saved.record, dailyVolume: 12000 }, result: { ...saved.result, batchVolume } };
      rows = rows.map(row => row.id === body.id ? updated.record : row);
      results.set(body.id, updated);
      return Response.json({ ok: true, saved: updated });
    }
    if (body?.action === 'query') {
      await delay;
      const id = `00000000-0000-4000-8000-${String(rows.length + 1).padStart(12, '0')}`;
      const record: QueryRecord = { id, tool: body.name, terms: body.input.keywords ?? [body.input.term], geo: body.input.geo, time: body.input.time, source: 'manual', egress: 'actor-public', status: 'ok', cached: false,
        createdAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), durationMs: 3100, actorRunId: `run-${id}`, costUsd: 0.00025, errorCode: null };
      const series = record.terms.map(term => ({ keyword: term, average: 25, latest: 30, peak: 30, points: [{ t: '2026-01-01', value: 20 }, { t: '2026-11-01', value: 30 }] }));
      const result = { ok: true, status: 'ok', onDemand: true, series, filter: { geo: record.geo, time: record.time }, meta: { queryRecordId: id } };
      ledger.unshift({
        runId: `run-${id}`, actorId: 'meka.im~google-trends-for-agent', egress: 'actor-public', purpose: 'query',
        source: 'manual', tool: body.name, terms: record.terms, geo: record.geo, time: record.time,
        status: 'SUCCEEDED', toolStatus: 'ok', startedAt: record.createdAt, finishedAt: record.createdAt,
        durationMs: 3100, costUsd: 0.00025, queryRecordId: id,
      });
      rows.unshift(record); results.set(id, { record, result, actorRuns: ledger.filter(r => r.queryRecordId === id) }); return Response.json({ ok: true, result });
    }
    if (url.includes('?id=')) return Response.json({ ok: true, ...results.get(decodeURIComponent(url.split('?id=')[1]!)) });
    return Response.json({ ok: true, version: '0.2.40', records: rows, ...(customRuns ? { actorRuns: ledger } : {}), settings: { egress: 'actor-public', geo: 'US', cache: true } });
  });
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, queries: () => fetcher.mock.calls.filter(([, init]) => init?.body && JSON.parse(String(init.body)).action === 'query'), rows: () => rows };
}

describe('dashboard interactions', () => {
  it('opens Query by default with a 7-day window, switches to History without querying, and opens Host settings', async () => {
    const h = api(), openSettings = vi.fn(), user = userEvent.setup();
    render(<Dashboard t={t} openSettings={openSettings} />);
    await screen.findByText('v0.2.40');
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    expect(screen.getByRole('tab', { name: 'Query' }).getAttribute('aria-selected')).toBe('true');
    expect((screen.getByRole('combobox', { name: 'Time range' }) as HTMLInputElement).value).toBe('Past week');
    // Empty-state example chips fill the input without sending a query.
    await user.click(screen.getByRole('button', { name: 'ChatGPT, Gemini' }));
    expect((screen.getByRole('textbox', { name: /Keywords/ }) as HTMLInputElement).value).toBe('ChatGPT, Gemini');
    await user.click(screen.getByRole('tab', { name: /History/ }));
    await user.click(screen.getByRole('button', { name: 'Plugin settings' }));
    expect(openSettings).toHaveBeenCalledOnce(); expect(h.queries()).toHaveLength(0);
  });
  it('opens the Radar tab with new-term discovery, caps growth at 1000%+, and drills a term into Query', async () => {
    const h = api(), user = userEvent.setup(); const { container } = render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    await user.click(screen.getByRole('tab', { name: /Radar/ }));
    expect(screen.getByRole('tab', { name: /Radar/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: /New-term radar/ }).getAttribute('aria-pressed')).toBe('true');
    await screen.findAllByText('Grok Build');
    expect(container.querySelector('.gd-rd-hero-metric')!.textContent).toBe('50K+ · 1000%+');
    expect(container.textContent).not.toMatch(/2,500%/);
    await user.click(screen.getAllByRole('button', { name: /Volume/ })[0]!);
    await waitFor(() => expect(h.queries()).toHaveLength(1));
    expect(JSON.parse(String(h.queries()[0]![1]!.body)).input).toMatchObject({ term: 'grok build', geo: 'US', time: 'today 1-m' });
    expect(screen.getByRole('tab', { name: 'Query' }).getAttribute('aria-selected')).toBe('true');
    expect((screen.getByRole('textbox', { name: /Keywords/ }) as HTMLInputElement).value).toBe('grok build');
  });
  it('switches Radar to the multi-region monitor, syncs the unread badge and drills a trending topic into Query', async () => {
    const h = api(), user = userEvent.setup(); const { container } = render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    await user.click(screen.getByRole('tab', { name: /Radar/ }));
    await screen.findAllByText('Grok Build');
    await user.click(screen.getByRole('button', { name: /Region monitor/ }));
    expect(screen.getByRole('button', { name: /Region monitor/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('Grok Build')).toBeNull();
    await screen.findByText('DeepSeek V4');
    expect(container.querySelector('.gd-tm-vol .growth')!.textContent).toBe('▲ 1000%+');
    // Radar high-value count (1) + monitor unread (2) feed the single top-bar badge.
    await waitFor(() => expect(container.querySelector('.gd-tabs .gd-tab-dot')!.textContent).toBe('3'));
    await user.click(screen.getByRole('button', { name: /Explore/ }));
    await waitFor(() => expect(h.queries()).toHaveLength(1));
    expect(JSON.parse(String(h.queries()[0]![1]!.body)).input).toMatchObject({ term: 'DeepSeek V4', geo: 'US', time: 'today 1-m' });
    expect(screen.getByRole('tab', { name: 'Query' }).getAttribute('aria-selected')).toBe('true');
  });
  it('seeds the Radar tab badge from cached monitor and radar state on load without scanning or refreshing upstream', async () => {
    const h = api(); const { container } = render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    await waitFor(() => expect(container.querySelector('.gd-tabs .gd-tab-dot')?.textContent).toBe('3'));
    const calls = h.fetcher.mock.calls.filter(([url]) => String(url).includes('gtfa.radar') || String(url).includes('gtfa.trending'));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    // Only read-only GETs: no scan, refresh or any other upstream-triggering POST on mount.
    expect(calls.every(([, init]) => (init?.method ?? 'GET') === 'GET' && !init?.body)).toBe(true);
  });
  it('serializes rapid quick-rule toggles so the second save keeps the first change', async () => {
    const h = api(), user = userEvent.setup();
    const base = h.fetcher.getMockImplementation()!;
    let serverRule: Record<string, unknown> = monitorFixture().rules[0]!;
    const saves: Array<Record<string, unknown>> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const stateWith = (rule: Record<string, unknown>) => ({ ...monitorFixture(), rules: [rule] });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (String(url).includes('gtfa.trending') && body?.action === 'saveRule') {
        saves.push(body.rule);
        if (saves.length === 1) await firstGate;
        serverRule = { ...serverRule, ...body.rule };
        return Response.json({ ok: true, state: stateWith(serverRule) });
      }
      return base(url, init);
    }));
    render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    await user.click(screen.getByRole('tab', { name: /Radar/ }));
    await user.click(await screen.findByRole('button', { name: /Region monitor/ }));
    await screen.findByText('DeepSeek V4');
    fireEvent.change(document.querySelector('.gd-tm-mini-select')!, { target: { value: '60' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Actor fallback on failure/ }));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toMatchObject({ intervalMinutes: 60, allowActorFallback: false });
    releaseFirst();
    await waitFor(() => expect(saves).toHaveLength(2));
    // The second save is built from the first save's confirmed rule, not the stale render.
    expect(saves[1]).toMatchObject({ intervalMinutes: 60, allowActorFallback: true });
    await waitFor(() => expect((screen.getByRole('checkbox', { name: /Actor fallback on failure/ }) as HTMLInputElement).checked).toBe(true));
    expect((document.querySelector('.gd-tm-mini-select') as HTMLSelectElement).value).toBe('60');
  });
  it('reports a failed quick-rule save in the page error banner without an unhandled rejection', async () => {
    const h = api(), user = userEvent.setup();
    const base = h.fetcher.getMockImplementation()!;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (String(url).includes('gtfa.trending') && body?.action === 'saveRule') return Response.json({ ok: false, error: 'Disk is full' }, { status: 500 });
        return base(url, init);
      }));
      render(<Dashboard t={t} />);
      await screen.findByText('v0.2.40');
      await user.click(screen.getByRole('tab', { name: /Radar/ }));
      await user.click(await screen.findByRole('button', { name: /Region monitor/ }));
      await screen.findByText('DeepSeek V4');
      fireEvent.click(screen.getByRole('checkbox', { name: /Actor fallback on failure/ }));
      expect((await screen.findByRole('alert')).textContent).toContain('Disk is full');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off('unhandledRejection', unhandled); }
  });
  it('never renders a non-http(s) radar primaryUrl as a link', async () => {
    const fixture = radarFixture();
    const first = fixture.items[0] as typeof fixture.items[0] & { primaryUrl?: string };
    first.primaryUrl = 'javascript:alert(1)';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, state: fixture })));
    const { container } = render(<NewTermRadar t={t} isZh={false} onDrillDown={() => {}} />);
    await screen.findAllByText('Grok Build');
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('.gd-rd-hero-name a')).toBeNull();
    first.primaryUrl = 'https://github.com/a/b';
    cleanup();
    const safe = render(<NewTermRadar t={t} isZh={false} onDrillDown={() => {}} />);
    await screen.findAllByText('Grok Build');
    expect(safe.container.querySelector('.gd-rd-hero-name a')?.getAttribute('href')).toBe('https://github.com/a/b');
  });
  it('restores the Radar tab from session storage and cycles all three tabs with the arrow keys', async () => {
    api(); const user = userEvent.setup();
    sessionStorage.setItem('gtfa.dashboard.view.1', JSON.stringify({ tab: 'trending' }));
    render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    const radarTab = screen.getByRole('tab', { name: /Radar/ });
    expect(radarTab.getAttribute('aria-selected')).toBe('true');
    radarTab.focus(); await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: /History/ }).getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Query' }).getAttribute('aria-selected')).toBe('true');
  });
  it.each(['single', 'compare'].flatMap(mode => times.map((time, index) => ({ mode, time, index }))))('preserves $time in $mode queries, records and row replay', async ({ mode, time, index }) => {
    const h = api(), user = userEvent.setup(); const { container } = render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    const input = screen.getByRole('textbox', { name: /Keywords/ });
    await user.clear(input); await user.type(input, mode === 'single' ? 'ChatGPT' : 'ChatGPT, Gemini');
    await user.click(screen.getByRole('combobox', { name: 'Time range' }));
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(9); await user.click(options[index]!);
    const selectedLabel = (screen.getByRole('combobox', { name: 'Time range' }) as HTMLInputElement).value;
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    await waitFor(() => expect(h.rows()[0]?.time).toBe(time));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Query trends' }) as HTMLButtonElement).disabled).toBe(false));
    expect(h.queries()).toHaveLength(1);
    await user.click(screen.getByRole('tab', { name: /History/ }));
    expect(container.querySelector('.gd-summary-stat strong')!.textContent).toBe('1');
    const before = h.queries().length;
    await user.click(container.querySelector('tbody tr.gd-record-row')!);
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Time range' }) as HTMLInputElement).value).toBe(selectedLabel));
    expect(h.queries()).toHaveLength(before);
  });
  it('switches automatically to Estimated searches after a successful batch volume calibration', async () => {
    const h = api(), user = userEvent.setup(); render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    await user.type(screen.getByRole('textbox', { name: /Keywords/ }), 'ChatGPT');
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    await waitFor(() => expect(h.rows()).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Estimate daily searches' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Estimated searches' }).getAttribute('aria-pressed')).toBe('true'));
    const sourceLink = screen.getByRole('link', { name: DASHBOARD_EN.dashAnchorSourceLink });
    expect(sourceLink.getAttribute('href')).toBe('https://meka.im/datasets/google-trends-anchors');
    expect(sourceLink.getAttribute('target')).toBe('_blank');
    expect(sourceLink.getAttribute('rel')).toBe('noopener noreferrer');
  });
  it('cancels deletion, then clears a selected result and updates totals without a query', async () => {
    const h = api(), user = userEvent.setup(), { container } = render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    await user.type(screen.getByRole('textbox', { name: /Keywords/ }), 'ChatGPT');
    await user.click(screen.getByRole('button', { name: 'Query trends' })); await waitFor(() => expect(h.rows()).toHaveLength(1));
    await user.click(screen.getByRole('tab', { name: /History/ }));
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' })); expect(h.rows()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm clear' }));
    await screen.findByText('No query history yet');
    expect(container.querySelector('.gd-summary-stat strong')!.textContent).toBe('0'); expect(h.queries()).toHaveLength(1);
  });
  it('rejects duplicate comparison terms before issuing a request', async () => {
    const h = api(), user = userEvent.setup(); render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    fireEvent.change(screen.getByRole('textbox', { name: /Keywords/ }), { target: { value: 'ChatGPT, chatgpt' } });
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    expect(screen.getByRole('alert').textContent).toContain('distinct'); expect(h.queries()).toHaveLength(0);
  });
  it('retains null traffic and gap points when adapting a real snapshot envelope', () => {
    const saved = { record: { terms: ['ChatGPT'] }, result: { series: { points: [{ t: '2026-01-01', score: 80, traffic: null }, { t: '2026-01-02', score: 0, traffic: null, gap: true }] }, traffic: { average: null, latest: null, peak: null } } } as unknown as SavedQuery;
    expect(resultSeries(saved, true)[0]).toMatchObject({ average: null, latest: null, peak: null, points: [{ value: null }, { value: null }] });
    expect(resultSeries(saved)[0]!.points.map(point => point.value)).toEqual([80, null]);
  });
  it('keeps an updated follow-up window off the original chart', () => {
    const saved = { record: { terms: ['Alpha'], tool: 'trends_compare' }, result: { series: [] },
      volumeChecks: [{ keyword: 'Alpha', sameWindow: false, estimate: { traffic: { average: 1000 }, points: [{ t: '2026-11-19', value: 1000 }] } }],
    } as unknown as SavedQuery;
    expect(resultSeries(saved, true)[0]).toMatchObject({ average: null, points: [] });
    saved.volumeChecks![0]!.sameWindow = true;
    expect(resultSeries(saved, true)[0]).toMatchObject({ average: 1000, points: [{ t: '2026-11-19', value: 1000 }] });
  });
  it('renders a saved per-day band with its large comparison on a readable scale', () => {
    const dates = Array.from({ length: 5 }, (_, i) => new Date(Date.UTC(2026, 10, i + 1)).toISOString());
    const band = dates.map((t, i) => ({ t, low: i === 2 ? null : 700, high: i === 2 ? null : 1600 }));
    const saved = { record: { tool: 'trends_compare', terms: ['Alpha', 'Beta'] }, result: { series: [], calibration: { series: [
      { keyword: 'Beta', traffic: { average: 500000 }, points: dates.map(t => ({ t, value: 500000 })) },
    ] } }, volumeChecks: [{ keyword: 'Alpha', sameWindow: true, estimate: { traffic: { average: null }, points: [],
      range: { low: 700, high: 1600, points: band } } }],
    } as unknown as SavedQuery;
    const series = resultSeries(saved, true).map((term, index) => ({ ...term, color: index === 0 ? 'blue' : 'purple' }));
    const { container } = render(<TrendChart series={series} traffic label="Volume" empty="No curve" logLabel="Log scale" />);
    expect(screen.getByRole('img', { name: 'Volume · Log scale' })).toBeDefined();
    expect(container.querySelectorAll('path[fill="blue"]')).toHaveLength(2);
    const purplePaths = container.querySelectorAll('path[stroke="purple"]');
    expect(purplePaths).toHaveLength(2);
    expect(purplePaths[0]?.getAttribute('d')).toContain('C');
    expect(purplePaths[1]?.getAttribute('stroke-dasharray')).toBeTruthy();
  });
  it('keeps one in-flight query alive across leaving and reopening the panel, including real progress', async () => {
    let finish!: () => void;
    const h = api(new Promise<void>(resolve => { finish = resolve; })), user = userEvent.setup();
    const controller = new DashboardController(); controllers.push(controller);
    const initial = render(<Dashboard t={t} controller={controller} />);
    await screen.findByText('v0.2.40');
    await user.type(screen.getByRole('textbox', { name: /Keywords/ }), 'ChatGPT, Gemini');
    expect(screen.queryByRole('button', { name: 'Single term' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Compare terms' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    const signal = h.queries()[0]![1]!.signal!;
    initial.unmount();
    expect(signal.aborted).toBe(false);
    await waitFor(() => expect(controller.getSnapshot().operation?.phase).toBe('running'), { timeout: 3000 });
    render(<Dashboard t={t} controller={controller} />);
    expect((screen.getByRole('textbox', { name: /Keywords/ }) as HTMLInputElement).value).toBe('ChatGPT, Gemini');
    const progress = screen.getByRole('progressbar', { name: 'Actor is fetching data' });
    expect(progress.getAttribute('aria-valuenow')).toBeNull();
    expect(progress.getAttribute('aria-valuetext')).toContain('Elapsed');
    finish();
    await waitFor(() => expect(controller.getSnapshot().operation).toBeNull());
    expect(controller.getSnapshot().result?.record.terms).toEqual(['ChatGPT', 'Gemini']);
    expect(h.queries()).toHaveLength(1);
  });
  it('restores a completed result and unsent draft after creating a fresh page controller', async () => {
    const h = api(), controller = new DashboardController(); controllers.push(controller);
    await controller.refresh(); controller.set('tab', 'query'); controller.set('text', 'ChatGPT'); controller.set('time', 'today 5-y');
    await controller.run(); controller.set('text', 'unsent draft');
    controller.dispose();
    const restored = new DashboardController(); controllers.push(restored); await restored.refresh();
    expect(restored.getSnapshot()).toMatchObject({ tab: 'query', text: 'unsent draft', time: 'today 5-y' });
    expect(restored.getSnapshot().result?.record.terms).toEqual(['ChatGPT']);
    expect(h.queries()).toHaveLength(1);
  });
  it('keeps select text padding separate from the arrow button and validates six keywords inline', async () => {
    const h = api(), user = userEvent.setup(), { container } = render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    const control = container.querySelector('.gtfa-choice-control')!;
    expect(getComputedStyle(control).paddingLeft).toBe('0px');
    expect(getComputedStyle(control).height).toBe('40px');
    const input = screen.getByRole('textbox', { name: /Keywords/ });
    fireEvent.change(input, { target: { value: 'A, B, C, D, E, F' } });
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    expect(screen.getByRole('alert').closest('form')).not.toBeNull();
    fireEvent.change(input, { target: { value: 'A, B' } });
    expect(screen.queryByRole('alert')).toBeNull(); expect(h.queries()).toHaveLength(0);
  });
  it('submits five comma-separated terms together and restores their result without a second query', async () => {
    const h = api(), user = userEvent.setup(); render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');
    const keywords = ['ChatGPT', 'Gemini', 'Claude', 'DeepSeek', 'sudoku'];
    fireEvent.change(screen.getByRole('textbox', { name: /Keywords/ }), { target: { value: keywords.join('，') } });
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    await waitFor(() => expect(h.rows()).toHaveLength(1));
    expect(JSON.parse(String(h.queries()[0]![1]!.body)).input.keywords).toEqual(keywords);
    await user.click(screen.getByRole('tab', { name: /History/ }));
    await user.click(screen.getByRole('tab', { name: 'Query' }));
    expect(screen.getByRole('heading', { name: new RegExp(keywords.join(' vs ')) })).toBeDefined();
    expect(h.queries()).toHaveLength(1);
  });

  it('switches between By query and By Actor run views, formats sub-cent costs, syncs pending billing, and shows linked runs in Query details', async () => {
    const nowIso = new Date().toISOString();
    const h = api(undefined, [
      {
        runId: 'run-calib-pending', actorId: 'owner~gtfa', egress: 'actor-own', purpose: 'batch-round', round: 1, anchor: 'sudoku',
        source: 'manual', tool: 'trends_compare', terms: ['ChatGPT'], geo: 'US', time: 'today 1-m',
        status: 'SUCCEEDED', toolStatus: 'ok', startedAt: nowIso, finishedAt: nowIso, durationMs: 4200, costUsd: null, queryRecordId: '00000000-0000-4000-8000-999999999999',
      },
      {
        runId: 'run-probe-micro', actorId: 'owner~gtfa', egress: 'actor-own', purpose: 'connection-test',
        source: 'settings', tool: 'trends_compare', terms: ['ChatGPT', 'Gemini', 'weather'], geo: 'US', time: 'now 1-d',
        status: 'SUCCEEDED', toolStatus: 'ok', startedAt: nowIso, finishedAt: nowIso, durationMs: 2800, costUsd: 0.00006, queryRecordId: null,
      },
    ]);
    const user = userEvent.setup();
    render(<Dashboard t={t} />);
    await screen.findByText('v0.2.40');

    // Run a query so a linked query record exists alongside the connection test and cleared-query pending run.
    await user.type(screen.getByRole('textbox', { name: /Keywords/ }), 'ChatGPT');
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    await waitFor(() => expect(h.rows()).toHaveLength(1));

    // Query details shows Actor cost summary and linked Actor run cost.
    await user.click(screen.getByText('Query details'));
    expect(screen.getByText('Actor cost')).toBeTruthy();
    expect(screen.getByText('Linked Actor runs (1)')).toBeTruthy();
    expect(screen.getAllByText('1 Actor run · $0.0003')).toHaveLength(2);

    // Switch to History and check per-row Cost column in By query view (3 top-level tabs: Query, Trending Now, History).
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    await user.click(screen.getByRole('tab', { name: /History/ }));
    expect(screen.getByRole('columnheader', { name: 'Cost' })).toBeTruthy();
    expect(within(document.querySelector('.gd-queries-table')!).getByText('$0.0003')).toBeTruthy();

    // Switch to By Actor run view.
    await user.click(screen.getByRole('button', { name: /By Actor run/ }));
    expect(screen.getByText('Calibration R1')).toBeTruthy();
    expect(screen.getByText('Connection test')).toBeTruthy();
    expect(screen.getByText('<$0.0001')).toBeTruthy();
    expect(screen.getByText('Pending')).toBeTruthy();
    expect(screen.getByText('Probe')).toBeTruthy();
    expect(screen.getByText('Cleared')).toBeTruthy();

    // Sync pending resolves costUsd: null into $0.0002 via reconcileRuns without issuing a query.
    const beforeQueries = h.queries().length;
    await user.click(screen.getByRole('button', { name: /Sync pending/ }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Sync pending/ })).toBeNull());
    expect(screen.getByText('$0.0002')).toBeTruthy();
    expect(within(document.querySelector('.gd-summary-strip')!).getByText('$0.0005')).toBeTruthy();
    expect(h.queries()).toHaveLength(beforeQueries);

    // Clicking View on the primary Actor run switches back to Query result without running a new query.
    await user.click(screen.getByRole('button', { name: 'View' }));
    expect(screen.getByRole('tab', { name: 'Query' }).getAttribute('aria-selected')).toBe('true');
    expect(h.queries()).toHaveLength(beforeQueries);
  });

  it('shows a concise local rate-limit banner with Actor switch CTA and clean failed-state details', async () => {
    const id = '00000000-0000-4000-8000-000000000429';
    const createdAt = new Date().toISOString();
    const failedRecord: QueryRecord = {
      id, tool: 'trends_compare', terms: ['Cursor', 'Claude', 'DeepSeek'], geo: 'US', time: 'now 7-d',
      source: 'manual', egress: 'local', status: 'blocked', cached: false, createdAt, fetchedAt: createdAt,
      durationMs: 6600, actorRunId: null, costUsd: 0, errorCode: 'RATE_LIMITED',
    };
    const failedResult = {
      ok: false, status: 'blocked', onDemand: true, series: [],
      error: { code: 'RATE_LIMITED', message: 'Google Trends rate limit (HTTP 429). Wait a few seconds before retrying; lower request rate or set HTTPS_PROXY/HTTP_PROXY.' },
      filter: { geo: 'US', time: 'now 7-d' }, meta: { queryRecordId: id },
    };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (body?.action === 'query') return Response.json({ ok: true, result: failedResult });
      if (url.includes(`?id=${id}`)) return Response.json({ ok: true, record: failedRecord, result: failedResult, actorRuns: [] });
      return Response.json({ ok: true, version: '0.2.44', records: [failedRecord], actorRuns: [], settings: { egress: 'local', geo: 'US', cache: true } });
    });
    vi.stubGlobal('fetch', fetcher);

    const openSettings = vi.fn();
    const user = userEvent.setup();
    const { container } = render(<Dashboard t={t} openSettings={openSettings} renderSettings={() => <div data-testid="embedded-settings">Embedded Settings Form</div>} />);
    await screen.findByText('v0.2.44');

    const alert = await screen.findByRole('alert');
    expect(alert.className).toContain('gd-local-alert');
    expect(alert.textContent).toContain(DASHBOARD_EN.dashLocalFailRateLimited);
    expect(alert.textContent).toContain(DASHBOARD_EN.dashLocalFailBody);
    // Raw technical detail lives inside expanded Query details rather than bloating the top banner.
    expect(alert.textContent).not.toContain('HTTP 429');

    // No redundant bottom .gd-error bar, no misleading "Insufficient comparison data" pills, and no empty volume cards.
    expect(container.querySelector('.gd-error')).toBeNull();
    expect(screen.queryByText(DASHBOARD_EN.dashNoSharedSeries)).toBeNull();
    expect(screen.queryByText(DASHBOARD_EN.dashDailyVolume)).toBeNull();

    // Query details is expanded automatically and holds the raw error detail cleanly.
    const details = container.querySelector('.gd-query-details') as HTMLDetailsElement;
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('HTTP 429');

    // 1-click CTA opens the clean embedded settings view directly without calling navigation.openBundle.
    await user.click(screen.getByRole('button', { name: DASHBOARD_EN.dashLocalFailCta }));
    expect(screen.getByTestId('embedded-settings')).toBeDefined();
    expect(openSettings).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: DASHBOARD_EN.dashBackToQuery }));
    expect(screen.queryByTestId('embedded-settings')).toBeNull();
  });

  it('hides the switch-to-Actor banner on an older local failure once current egress is already an Actor', async () => {
    const id = '00000000-0000-4000-8000-000000000430';
    const createdAt = new Date().toISOString();
    const failedRecord: QueryRecord = {
      id, tool: 'trends_compare', terms: ['Cursor', 'Claude', 'DeepSeek'], geo: 'US', time: 'now 7-d',
      source: 'manual', egress: 'local', status: 'blocked', cached: false, createdAt, fetchedAt: createdAt,
      durationMs: 6600, actorRunId: null, costUsd: 0, errorCode: 'RATE_LIMITED',
    };
    const failedResult = {
      ok: false, status: 'blocked', onDemand: true, series: [],
      error: { code: 'RATE_LIMITED', message: 'Google Trends rate limit (HTTP 429).' },
      filter: { geo: 'US', time: 'now 7-d' }, meta: { queryRecordId: id },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes(`?id=${id}`)) return Response.json({ ok: true, record: failedRecord, result: failedResult, actorRuns: [] });
      return Response.json({ ok: true, version: '0.2.44', records: [failedRecord], actorRuns: [], settings: { egress: 'actor-public', geo: 'US', cache: true } });
    }));

    const { container } = render(<Dashboard t={t} renderSettings={() => <div />} />);
    await screen.findByText(DASHBOARD_EN.dashFailedEmptyHintSwitched);
    expect(container.querySelector('.gd-local-alert')).toBeNull();
    expect(container.querySelector('.gd-error')).toBeNull();
    expect(screen.queryByRole('button', { name: DASHBOARD_EN.dashLocalFailCta })).toBeNull();
  });

  it('keeps dashboard English/Chinese dictionaries in sync and removes the !important error margin override', () => {
    expect(Object.keys(DASHBOARD_ZH).sort()).toEqual(Object.keys(DASHBOARD_EN).sort());
    expect(DASHBOARD_CSS).not.toContain('margin:0 0 16px!important');
  });

  it('clears the previous query result immediately while a new query is in flight', async () => {
    let finishSecond!: () => void;
    const secondDelay = new Promise<void>(resolve => { finishSecond = resolve; });
    let queryCount = 0;
    const rows: QueryRecord[] = [];
    const results = new Map<string, SavedQuery>();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url.includes('?progress=')) return Response.json({ ok: true, progress: { requestId: url.split('?progress=')[1], phase: 'starting', startedAt: Date.now() } });
      if (body?.action === 'query') {
        queryCount += 1;
        if (queryCount === 2) await secondDelay;
        const term = body.input.term as string;
        const id = `00000000-0000-4000-8000-${String(queryCount).padStart(12, '0')}`;
        const record: QueryRecord = { id, tool: body.name, terms: [term], geo: body.input.geo, time: body.input.time, source: 'manual', egress: 'actor-public', status: 'ok', cached: false,
          createdAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), durationMs: 1000, actorRunId: `run-${id}`, costUsd: 0.0002, errorCode: null };
        const result = { ok: true, status: 'ok', onDemand: true, series: [{ keyword: term, average: 50, latest: 50, peak: 50, points: [{ t: '2026-11-25', value: 50 }, { t: '2026-11-26', value: 50 }] }], filter: { geo: record.geo, time: record.time }, meta: { queryRecordId: id } };
        rows.unshift(record); results.set(id, { record, result, actorRuns: [] });
        return Response.json({ ok: true, result });
      }
      if (url.includes('?id=')) return Response.json({ ok: true, ...results.get(decodeURIComponent(url.split('?id=')[1]!)) });
      return Response.json({ ok: true, version: '0.2.44', records: rows, actorRuns: [], settings: { egress: 'actor-public', geo: 'US', cache: true } });
    }));

    const user = userEvent.setup();
    render(<Dashboard t={t} />);
    await screen.findByText('v0.2.44');

    const input = screen.getByRole('textbox', { name: /Keywords/ });
    await user.type(input, 'duo');
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    await screen.findByRole('heading', { name: 'duo' });

    await user.clear(input);
    await user.type(input, 'poke');
    await user.click(screen.getByRole('button', { name: 'Query trends' }));

    // Previous result ("duo") clears immediately instead of staying on screen during loading.
    expect(screen.queryByRole('heading', { name: 'duo' })).toBeNull();
    expect(screen.queryByText(DASHBOARD_EN.dashEmptyResult)).toBeNull();
    expect(screen.getByRole('progressbar')).toBeDefined();

    finishSecond();
    await screen.findByRole('heading', { name: 'poke' });
  });

  it('shows a 1-click Open settings banner when an Actor query fails due to missing Apify auth', async () => {
    const id = '00000000-0000-4000-8000-000000000401';
    const createdAt = new Date().toISOString();
    const failedRecord: QueryRecord = {
      id, tool: 'trends_compare', terms: ['ChatGPT', 'Claude'], geo: 'US', time: 'now 7-d',
      source: 'manual', egress: 'actor-public', status: 'error', cached: false, createdAt, fetchedAt: createdAt,
      durationMs: 400, actorRunId: null, costUsd: 0, errorCode: 'INVALID_INPUT',
    };
    const failedResult = {
      ok: false, status: 'error', onDemand: true, series: [],
      error: { code: 'INVALID_INPUT', message: 'Apify rejected the token or OAuth session. Sign in again.' },
      filter: { geo: 'US', time: 'now 7-d' }, meta: { queryRecordId: id },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes(`?id=${id}`)) return Response.json({ ok: true, record: failedRecord, result: failedResult, actorRuns: [] });
      return Response.json({ ok: true, version: '0.2.44', records: [failedRecord], actorRuns: [], settings: { egress: 'actor-public', geo: 'US', cache: true } });
    }));

    const user = userEvent.setup();
    const { container } = render(<Dashboard t={t} renderSettings={() => <div data-testid="embedded-settings">Settings</div>} />);
    await screen.findByText(DASHBOARD_EN.dashActorSetupTitle);
    expect(container.querySelector('.gd-error')).toBeNull();
    await user.click(screen.getByRole('button', { name: DASHBOARD_EN.dashActorSetupCta }));
    expect(screen.getByTestId('embedded-settings')).toBeDefined();
  });

  it('renders table, TrendChart, and daily volume card without error when batchVolume.series timestamps roll forward', async () => {
    const id = '00000000-0000-4000-8000-000000000501';
    const savedDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 3 + i)).toISOString());
    const rolledDates = Array.from({ length: 92 }, (_, i) => new Date(Date.UTC(2026, 8, 4 + i)).toISOString());
    const createdAt = new Date().toISOString();
    const record: QueryRecord = {
      id, tool: 'trends_compare', terms: ['GPT', 'claude', 'gemini'], geo: 'US', time: 'today 3-m',
      source: 'manual', egress: 'actor-own', status: 'ok', cached: false, createdAt, fetchedAt: createdAt,
      durationMs: 3200, actorRunId: 'run-orig', costUsd: 0.0003, errorCode: null,
    };
    const batchVolume = {
      requestId: 'req-rolled',
      complete: true,
      rounds: [
        { round: 1, anchor: 'word search', daily: 15000, targets: ['GPT', 'claude', 'gemini'], completed: 0 },
        { round: 2, anchor: 'instagram', daily: 990000, targets: ['GPT', 'claude', 'gemini'], completed: 0 },
      ],
      runs: [],
      series: [
        { keyword: 'GPT', anchor: { term: 'instagram', dailySearches: 990000, tolerance: 0.5 }, traffic: { unit: 'searches/day', average: 660000, latest: 660000, settledLatest: 660000, peak: 660000, low: 330000, high: 990000, gapCount: 0 }, points: rolledDates.map(t => ({ t, value: 660000 })) },
        { keyword: 'claude', anchor: { term: 'instagram', dailySearches: 990000, tolerance: 0.5 }, traffic: { unit: 'searches/day', average: 412500, latest: 412500, settledLatest: 412500, peak: 412500, low: 206250, high: 618750, gapCount: 0 }, points: rolledDates.map(t => ({ t, value: 412500 })) },
        { keyword: 'gemini', anchor: { term: 'instagram', dailySearches: 990000, tolerance: 0.5 }, traffic: { unit: 'searches/day', average: 636429, latest: 636429, settledLatest: 636429, peak: 636429, low: 318215, high: 954644, gapCount: 0 }, points: rolledDates.map(t => ({ t, value: 636429 })) },
      ],
    };
    const result = {
      ok: true, status: 'ok', onDemand: true,
      filter: { geo: 'US', time: 'today 3-m' },
      series: [
        { keyword: 'GPT', average: 77, latest: 77, peak: 77, points: savedDates.map(t => ({ t, value: 77 })) },
        { keyword: 'claude', average: 48, latest: 48, peak: 48, points: savedDates.map(t => ({ t, value: 48 })) },
        { keyword: 'gemini', average: 73, latest: 73, peak: 73, points: savedDates.map(t => ({ t, value: 73 })) },
      ],
      batchVolume,
      meta: { queryRecordId: id },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes(`?id=${id}`)) return Response.json({ ok: true, record, result, actorRuns: [] });
      return Response.json({ ok: true, version: '0.2.60', records: [record], actorRuns: [], settings: { egress: 'actor-own', geo: 'US', cache: true } });
    }));

    const user = userEvent.setup();
    const { container } = render(<Dashboard t={t} />);
    await screen.findByRole('heading', { name: 'GPT vs claude vs gemini' });
    // Daily volume card renders all 3 calibrated terms without falling back to "samples".
    expect(screen.getByText(/660,000/)).toBeDefined();
    expect(screen.getByText(/412,500/)).toBeDefined();
    expect(screen.getByText(/636,429/)).toBeDefined();
    expect(screen.queryByText(DASHBOARD_EN.dashEstimateMissing)).toBeNull();

    // Switch trend chart and stats table to Estimated searches (using rolled batchVolume.series timestamps).
    await user.click(screen.getByRole('button', { name: DASHBOARD_EN.dashTraffic }));
    expect(screen.getByRole('button', { name: DASHBOARD_EN.dashTraffic }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('img', { name: DASHBOARD_EN.dashTraffic })).toBeDefined();
    expect(container.querySelectorAll('table.gd-result-stats tbody tr')).toHaveLength(3);
  });

  it('refreshes versionStatus when closing embedded Settings in Dashboard', async () => {
    const user = userEvent.setup();
    let actorUpdated = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).startsWith('api/gtfa.version')) {
        return Response.json({
          pluginVersion: '0.2.40',
          baselineCatalogRevision: '2026-11-19',
          egress: 'actor-own',
          actorId: 'own-actor',
          latestRelease: null,
          pluginUpdateAvailable: false,
          observedActor: {
            actorId: 'own-actor',
            version: actorUpdated ? '0.2.40' : '0.2.24',
            baselineCatalogRevision: '2026-11-19',
            observedAt: '2026-11-22T00:00:00.000Z',
          },
          actorUpdateAvailable: !actorUpdated,
          checkedAt: '2026-11-22T00:00:00.000Z',
          checkError: null,
        });
      }
      return Response.json({ ok: true, version: '0.2.40', records: [], actorRuns: [], settings: { egress: 'actor-own', geo: 'US', cache: true } });
    }));

    const { container } = render(
      <Dashboard
        t={t}
        renderSettings={() => (
          <button type="button" onClick={() => { actorUpdated = true; }}>Mark Updated</button>
        )}
      />,
    );
    expect(await screen.findByText('updateActorOldTitle')).toBeTruthy();
    expect(container.querySelector('.gd-route-dot.warn')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: DASHBOARD_EN.dashSettings }));
    await user.click(screen.getByRole('button', { name: 'Mark Updated' }));
    await user.click(screen.getByRole('button', { name: DASHBOARD_EN.dashBackToQuery }));

    await waitFor(() => expect(screen.queryByText('updateActorOldTitle')).toBeNull());
    expect(container.querySelector('.gd-route-dot.warn')).toBeNull();
  });

  it('recovers self-owned DashboardController under React StrictMode remount', async () => {
    const h = api(), user = userEvent.setup();
    render(
      <StrictMode>
        <Dashboard t={t} />
      </StrictMode>,
    );
    await screen.findByText('v0.2.40');
    const input = screen.getByRole('textbox', { name: /Keywords/ }) as HTMLInputElement;
    expect(input.disabled).toBe(false);
    await user.type(input, 'ChatGPT');
    await user.click(screen.getByRole('button', { name: 'Query trends' }));
    await waitFor(() => expect(h.rows()).toHaveLength(1));
  });

  it('clears firstVisit when initial refresh fails so later focus refresh never yanks user back to Query tab', async () => {
    const id = '00000000-0000-4000-8000-000000000601';
    const createdAt = new Date().toISOString();
    const record: QueryRecord = {
      id, tool: 'trends_ask', terms: ['ChatGPT'], geo: 'GB', time: 'today 5-y',
      source: 'manual', egress: 'local', status: 'ok', cached: false, createdAt, fetchedAt: createdAt,
      durationMs: 500, actorRunId: null, costUsd: 0, errorCode: null,
    };
    let failInitial = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (failInitial) return new Response(null, { status: 500 });
      if (String(url).includes(`?id=${id}`)) return Response.json({ ok: true, record, result: { ok: true, status: 'ok', interest: { points: [] } }, actorRuns: [] });
      return Response.json({ ok: true, version: '0.2.40', records: [record], actorRuns: [], settings: { egress: 'local', geo: 'US', cache: true } });
    }));

    const controller = new DashboardController();
    controllers.push(controller);
    expect(await controller.refresh()).toBeNull();
    expect(controller.getSnapshot().error).toBe('dashFailed');

    controller.set('tab', 'records');
    failInitial = false;
    await controller.refresh();
    expect(controller.getSnapshot().tab).toBe('records');
    expect(controller.getSnapshot().result).toBeNull();
  });

  it('matches interestSeries and trafficSeries by keyword name in stats table and copySummary', async () => {
    const id = '00000000-0000-4000-8000-000000000701';
    const createdAt = new Date().toISOString();
    const record: QueryRecord = {
      id, tool: 'trends_compare', terms: ['Alpha', 'Beta'], geo: 'US', time: 'today 1-m',
      source: 'manual', egress: 'actor-own', status: 'ok', cached: false, createdAt, fetchedAt: createdAt,
      durationMs: 2000, actorRunId: 'run-1', costUsd: 0.0002, errorCode: null,
    };
    // data.series order is reversed ['Beta', 'Alpha'] relative to record.terms ['Alpha', 'Beta']!
    const result = {
      ok: true, status: 'ok', onDemand: true, filter: { geo: 'US', time: 'today 1-m' }, meta: { queryRecordId: id },
      series: [
        { keyword: 'Beta', average: 80, latest: 80, peak: 90, points: [{ t: '2026-11-01', value: 80 }, { t: '2026-11-02', value: 80 }] },
        { keyword: 'Alpha', average: 20, latest: 20, peak: 30, points: [{ t: '2026-11-01', value: 20 }, { t: '2026-11-02', value: 20 }] },
      ],
      batchVolume: {
        complete: true,
        rounds: [{ round: 1, anchor: 'sudoku', daily: 88000, targets: ['Alpha', 'Beta'] }],
        runs: [],
        series: [
          { keyword: 'Alpha', traffic: { average: 1100, latest: 1100, settledLatest: 1100, peak: 1200 }, points: [{ t: '2026-11-01', value: 1100 }] },
          { keyword: 'Beta', traffic: { average: 99000, latest: 99000, settledLatest: 99000, peak: 100000 }, points: [{ t: '2026-11-01', value: 99000 }] },
        ],
      },
    };
    const user = userEvent.setup();
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes(`?id=${id}`)) return Response.json({ ok: true, record, result, actorRuns: [] });
      return Response.json({ ok: true, version: '0.2.40', records: [record], actorRuns: [], settings: { egress: 'actor-own', geo: 'US', cache: true } });
    }));

    const { container } = render(<Dashboard t={t} />);
    await screen.findByRole('heading', { name: 'Alpha vs Beta' });

    const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumSignificantDigits: 2 });
    const tableRows = Array.from(container.querySelectorAll('table.gd-result-stats tbody tr'));
    const betaRow = tableRows.find(tr => tr.textContent?.includes('Beta'))!;
    const alphaRow = tableRows.find(tr => tr.textContent?.includes('Alpha'))!;
    expect(betaRow.textContent).toContain(compact.format(99000));
    expect(alphaRow.textContent).toContain(compact.format(1100));

    await user.click(screen.getByRole('button', { name: DASHBOARD_EN.dashCopySummary }));
    expect(writeText).toHaveBeenCalledOnce();
    const copied = String(writeText.mock.calls[0]![0]);
    expect(copied).toContain('- Beta: Average 80');
    expect(copied).toContain(`${Math.round(99000).toLocaleString()} searches/day`);
    expect(copied).toContain('- Alpha: Average 20');
    expect(copied).toContain(`${Math.round(1100).toLocaleString()} searches/day`);
  });

  it('ignores pointermove when SVG bounding rect has zero width so tooltip coordinates never become NaN', () => {
    const { container } = render(
      <TrendChart
        series={[{ term: 'ChatGPT', color: '#2563eb', points: [{ t: '2026-11-01', value: 40 }, { t: '2026-11-02', value: 60 }] }]}
        traffic={false}
        label="Trend"
        empty="Empty"
        logLabel="Log"
      />,
    );
    const hitRect = container.querySelector('rect[cursor="crosshair"]')!;
    fireEvent.pointerMove(hitRect, { clientX: 100 });
    expect(container.querySelector('.gd-chart-tooltip')).toBeNull();
  });

  it('reloads active SavedQuery after failed batch calibration so partial saved rounds stay visible, and maps 504 TIMED_OUT to dashTimedOut', async () => {
    const id = '00000000-0000-4000-8000-000000000801';
    const createdAt = new Date().toISOString();
    const record: QueryRecord = {
      id, tool: 'trends_ask', terms: ['ChatGPT'], geo: 'US', time: 'today 1-m',
      source: 'manual', egress: 'actor-own', status: 'ok', cached: false, createdAt, fetchedAt: createdAt,
      durationMs: 1200, actorRunId: 'run-1', costUsd: 0.0002, errorCode: null,
    };
    const initialResult = { ok: true, status: 'ok', onDemand: true, series: [{ keyword: 'ChatGPT', average: 50, latest: 50, peak: 50, points: [{ t: '2026-11-01', value: 50 }] }], filter: { geo: 'US', time: 'today 1-m' }, meta: { queryRecordId: id } };
    const partialSaved = {
      record,
      result: {
        ...initialResult,
        batchVolume: {
          complete: false,
          rounds: [{ round: 1, anchor: 'sudoku', daily: 88000, targets: ['ChatGPT'] }],
          runs: [],
          series: [],
        },
      },
      actorRuns: [],
    };
    let batchFailed = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url.includes('?progress=')) return Response.json({ ok: true, progress: null });
      if (body?.action === 'batch') {
        batchFailed = true;
        return Response.json({ ok: false, code: 'TIMED_OUT', error: 'Query timed out.' }, { status: 504 });
      }
      if (String(url).includes(`?id=${id}`)) {
        return Response.json({ ok: true, ...(batchFailed ? partialSaved : { record, result: initialResult, actorRuns: [] }) });
      }
      return Response.json({ ok: true, version: '0.2.40', records: [record], actorRuns: [], settings: { egress: 'actor-own', geo: 'US', cache: true } });
    }));

    const controller = new DashboardController();
    controllers.push(controller);
    await controller.refresh();
    expect(controller.getSnapshot().result?.record.id).toBe(id);

    await controller.estimate('', 'batch');
    expect(controller.getSnapshot().operation).toBeNull();
    expect(controller.getSnapshot().error).toBe('dashTimedOut');
    expect((controller.getSnapshot().result?.result.batchVolume as { rounds: unknown[] })?.rounds).toHaveLength(1);
  });
});
