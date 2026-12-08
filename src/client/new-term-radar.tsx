import { useEffect, useMemo, useState } from 'react';
import { Icon } from './icons.js';
import { capGrowthInText } from '../trending-growth.js';
import { safeHttpUrl } from '../safe-url.js';
import type {
  RadarAnalysisResult,
  RadarItem,
  RadarScanState,
  RadarSourceId,
  WatchPoolEntry,
} from '../radar-types.js';

type Translate = (key: string) => string;
type ViewMode = 'discover' | 'pool';
type DiscoverFilter = 'high_value' | 'fresh24' | 'resonance' | 'all' | RadarSourceId;

const RADAR_URL = 'api/gtfa.radar';
const DEFAULT_VISIBLE = 8;

function SparkIcon({ size = 14 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
  </svg>;
}

function ArrowRightIcon({ size = 13 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12h14" /><path d="m13 6 6 6-6 6" />
  </svg>;
}

function PlusIcon({ size = 12 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
    <path d="M12 5v14" /><path d="M5 12h14" />
  </svg>;
}

async function radarRequest<T>(body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(RADAR_URL, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    signal,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json() as T & { ok?: boolean; error?: string };
  if (!res.ok || data.ok !== true) throw new Error(data.error || 'Radar request failed');
  return data;
}

function relativeTime(raw: string | null | undefined, isZh: boolean): string {
  if (!raw) return isZh ? '尚未扫描' : 'Not scanned';
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return '—';
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (mins < 1) return isZh ? '刚刚' : 'Just now';
  if (mins < 60) return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return isZh ? `${hrs} 小时前` : `${hrs}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
}

function daysInPool(addedAt: string): string {
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(addedAt)) / 86_400_000));
  return `D${days}`;
}

function normKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function NewTermRadar({
  t,
  isZh,
  onDrillDown,
  onCompareTerms,
  onBadgeChange,
}: {
  t: Translate;
  isZh: boolean;
  onDrillDown: (term: string, geo: string) => void;
  onCompareTerms?: (terms: string[], geo: string) => void;
  onBadgeChange?: (count: number) => void;
}) {
  const [state, setState] = useState<RadarScanState | null>(null);
  const [view, setView] = useState<ViewMode>('discover');
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [analyzing, setAnalyzing] = useState<string | null>(null);
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<DiscoverFilter>('high_value');
  const [search, setSearch] = useState('');
  const [manualTerm, setManualTerm] = useState('');
  const [selectedPoolIds, setSelectedPoolIds] = useState<string[]>([]);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const syncBadge = (next: RadarScanState) => {
    onBadgeChange?.(next.highValueCount || next.resonanceCount || 0);
  };

  useEffect(() => {
    const ac = new AbortController();
    void radarRequest<{ state: RadarScanState }>(undefined, ac.signal)
      .then(res => {
        if (ac.signal.aborted) return;
        setState(res.state);
        syncBadge(res.state);
        if (!res.state.scannedAt) void runScan();
      })
      .catch(err => {
        if (!ac.signal.aborted) setError(err instanceof Error ? err.message : t('dashFailed'));
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, []);

  const runScan = async () => {
    if (scanning) return;
    setScanning(true);
    setError('');
    try {
      const res = await radarRequest<{ state: RadarScanState }>({ action: 'scan' });
      setState(res.state);
      syncBadge(res.state);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dashFailed'));
    } finally {
      setScanning(false);
    }
  };

  const runAnalyze = async (opts: { itemId?: string; scope?: 'all' | 'item' | 'pool' } = {}) => {
    if (analyzing) return;
    setAnalyzing(opts.itemId ?? opts.scope ?? 'all');
    setShowAnalysis(true);
    setError('');
    try {
      const res = await radarRequest<{ state: RadarScanState; analysis: RadarAnalysisResult }>({
        action: 'analyze',
        ...(opts.itemId ? { itemId: opts.itemId } : {}),
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(search.trim() ? { question: search.trim() } : {}),
      });
      setState(res.state);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dashFailed'));
    } finally {
      setAnalyzing(null);
    }
  };

  const addToPool = async (payload: { itemId?: string; term?: string; geo?: string }) => {
    setError('');
    try {
      const res = await radarRequest<{ state: RadarScanState }>({ action: 'watchAdd', ...payload });
      setState(res.state);
      if (payload.term) setManualTerm('');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dashFailed'));
    }
  };

  const removeFromPool = async (entryId: string) => {
    setError('');
    try {
      const res = await radarRequest<{ state: RadarScanState }>({ action: 'watchRemove', entryId });
      setState(res.state);
      setSelectedPoolIds(prev => prev.filter(id => id !== entryId));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dashFailed'));
    }
  };

  const copyPrompt = (text: string) => {
    void navigator.clipboard?.writeText?.(text).then(() => {
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
    }).catch(() => {});
  };

  const items = state?.items ?? [];
  const pool = state?.watchPool ?? [];
  const poolKeys = useMemo(() => new Set(pool.map(e => normKey(e.name))), [pool]);

  const spotlight = useMemo(() => {
    const hv = items.filter(i => i.verdict === 'high_value');
    return (hv.length >= 3 ? hv : items).slice(0, 3);
  }, [items]);

  const fresh24Count = useMemo(() => items.filter(i => (i.metrics?.ageHours ?? 999) <= 24).length, [items]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter(item => {
      if (filter === 'high_value' && item.verdict !== 'high_value') return false;
      if (filter === 'fresh24' && (item.metrics?.ageHours ?? 999) > 24) return false;
      if (filter === 'resonance' && item.resonance < 2) return false;
      if (!['high_value', 'fresh24', 'resonance', 'all'].includes(filter) && !item.sources.includes(filter as RadarSourceId)) return false;
      if (q) {
        const hay = [item.name, item.summary, item.metrics?.velocityLabel ?? '', ...(item.geos ?? []), ...item.signals.map(s => s.label)].join(' ').toLowerCase();
        if (!q.split(/[\s,，]+/).filter(Boolean).every(tok => hay.includes(tok))) return false;
      }
      return true;
    });
  }, [items, filter, search]);

  const spotlightIds = useMemo(() => new Set(spotlight.map(i => i.id)), [spotlight]);
  const listBase = filter === 'high_value' && !search.trim()
    ? filteredItems.filter(i => !spotlightIds.has(i.id))
    : filteredItems;
  const visibleList = expanded ? listBase : listBase.slice(0, DEFAULT_VISIBLE);
  const analysis = state?.lastAnalysis ?? null;

  const selectedPoolEntries = pool.filter(e => selectedPoolIds.includes(e.id));

  if (loading && !state) {
    return <div className="gd-card gd-empty"><Icon name="refresh" size={22} /><h3>{t('dashLoading')}</h3></div>;
  }

  return <div className="gd-rd-wrap">
    {error ? <div className="gd-error" role="alert"><span>{error}</span><button type="button" className="gd-button compact" onClick={() => setError('')}>{isZh ? '关闭' : 'Dismiss'}</button></div> : null}

    {/* Top Switch: Discover vs Watch Pool */}
    <section className="gd-rd-top">
      <div className="gd-rd-title">
        <div className="gd-mode-switch" role="group" aria-label={isZh ? '雷达视图' : 'Radar view'}>
          <button type="button" aria-pressed={view === 'discover'} onClick={() => setView('discover')}>
            {isZh ? '今日有效词' : 'Valid Terms'}<small>{state?.highValueCount ?? 0}</small>
          </button>
          <button type="button" aria-pressed={view === 'pool'} onClick={() => setView('pool')}>
            {isZh ? '观察池' : 'Watch Pool'}<small>{pool.length}</small>
          </button>
        </div>
        <span className="gd-rd-free"><i className="gd-rd-dot" />{isZh ? '新冒头 × 高流量 · $0' : 'Fresh × High Traffic · $0'}</span>
      </div>
      <div className="gd-rd-actions">
        <span className="gd-rd-time">{relativeTime(state?.scannedAt, isZh)}</span>
        <button
          type="button"
          className="gd-button compact gd-rd-ai-btn"
          disabled={analyzing !== null || (view === 'pool' ? !pool.length : !items.length)}
          onClick={() => { void runAnalyze({ scope: view === 'pool' ? 'pool' : 'all' }); }}
        >
          <SparkIcon size={13} />
          {analyzing ? (isZh ? '分析中…' : 'Analyzing…') : (view === 'pool' ? (isZh ? 'AI 复盘观察池' : 'AI Review Pool') : (isZh ? '一键 AI 分析' : 'AI Analyze'))}
        </button>
        <button type="button" className="gd-button primary compact" disabled={scanning} onClick={() => { void runScan(); }}>
          <Icon name="refresh" size={13} />
          {scanning ? (isZh ? '扫描中…' : 'Scanning…') : (isZh ? '刷新信号' : 'Refresh')}
        </button>
      </div>
    </section>

    {/* On-Demand AI Drawer */}
    {showAnalysis && analysis ? <section className="gd-card gd-rd-ai-drawer" aria-live="polite">
      <div className="gd-rd-drawer-head">
        <div className="gd-rd-drawer-title">
          <SparkIcon size={14} />
          <strong>{analysis.headline}</strong>
          <span className="gd-badge cache">{analysis.mode === 'llm' ? 'LLM' : (isZh ? '速评' : 'Brief')}</span>
        </div>
        <div className="gd-actions">
          <button type="button" className="gd-tm-link" onClick={() => copyPrompt(analysis.promptForChat)}>
            {copiedPrompt ? (isZh ? '已复制，去对话粘贴' : 'Copied') : (isZh ? '复制给 dsh 对话深挖' : 'Copy to chat')}
          </button>
          <button type="button" className="gd-button compact ghost" onClick={() => setShowAnalysis(false)}>{isZh ? '收起' : 'Hide'}</button>
        </div>
      </div>
      <div className="gd-rd-drawer-grid">
        {analysis.bullets.map((b, i) => (
          <div key={i} className="gd-rd-brief-item">
            <strong>{b.title}</strong>
            <p>{b.detail}</p>
            {b.action ? <small>{b.action}</small> : null}
          </div>
        ))}
      </div>
    </section> : null}

    {view === 'discover' ? <>
      {/* HERO SPOTLIGHT: Top 3 High-Value Emerging Terms */}
      {scanning && !items.length ? <div className="gd-card gd-empty">
        <Icon name="refresh" size={24} />
        <h3>{isZh ? '正在筛选刚冒头的高流量新词…' : 'Scanning high-velocity emerging terms…'}</h3>
        <p>{isZh ? '自动评估时效、流速、多端共振与 .com 可用性（免费直连）。' : 'Evaluating freshness, velocity, resonance & .com availability ($0).'}</p>
      </div> : spotlight.length > 0 ? <section className="gd-rd-hero-grid" aria-label={isZh ? '当下高有效新词' : 'Spotlight terms'}>
        {spotlight.map((item, idx) => {
          const watched = poolKeys.has(normKey(item.name));
          return <article key={item.id} className={`gd-card gd-rd-hero${idx === 0 ? ' primary' : ''}`}>
            <div className="gd-rd-hero-top">
              <span className="gd-rd-hero-rank">#{idx + 1} · {isZh ? `爆发 ${item.metrics.burstScore}` : `Score ${item.metrics.burstScore}`}</span>
              <div className="gd-rd-hero-badges">
                <span className="gd-rd-tag-age">{item.metrics.ageLabel}</span>
                {item.resonance >= 2 ? <span className="gd-rd-tag-res">{item.resonance} 端</span> : null}
                {item.dotComAvailable === true ? <span className="gd-rd-tag-com">.com</span> : null}
              </div>
            </div>
            <div className="gd-rd-hero-name">
              {safeHttpUrl(item.primaryUrl)
                ? <a href={safeHttpUrl(item.primaryUrl)} target="_blank" rel="noopener noreferrer">{item.name}</a>
                : <span>{item.name}</span>}
            </div>
            <div className="gd-rd-hero-metric">{capGrowthInText(item.metrics.velocityLabel)}</div>
            <p className="gd-rd-hero-desc">{capGrowthInText(item.summary)}</p>
            <div className="gd-rd-hero-foot">
              <button
                type="button"
                className={`gd-button compact${watched ? ' ghost' : ''}`}
                disabled={watched}
                onClick={() => { void addToPool({ itemId: item.id }); }}
              >
                {watched ? (isZh ? '已在观察池' : 'In pool') : <><PlusIcon />{isZh ? '入池观察' : 'Watch'}</>}
              </button>
              <button type="button" className="gd-button compact gd-tm-drill" onClick={() => onDrillDown(item.query, item.geo ?? 'US')}>
                {isZh ? '查搜索量' : 'Volume'}<ArrowRightIcon size={12} />
              </button>
            </div>
          </article>;
        })}
      </section> : null}

      {/* Compact Metric-First List */}
      {items.length > 0 ? <section className="gd-card gd-rd-stream">
        <div className="gd-rd-stream-bar">
          <div className="gd-rd-sources">
            {([
              ['high_value', isZh ? '高有效词' : 'High Value', state?.highValueCount ?? 0],
              ['fresh24', isZh ? '24h 刚冒头' : '24h Fresh', fresh24Count],
              ['resonance', isZh ? '多端共振' : 'Resonance', state?.resonanceCount ?? 0],
              ['github', 'GitHub', state?.sourceCounts.github ?? 0],
              ['huggingface', 'HF', state?.sourceCounts.huggingface ?? 0],
              ['hn', 'HN', state?.sourceCounts.hn ?? 0],
              ['google', isZh ? 'Google 8国' : 'Google', state?.sourceCounts.google ?? 0],
              ['all', isZh ? '全部' : 'All', items.length],
            ] as const).map(([key, label, cnt]) => (
              <button key={key} type="button" className={`gd-rd-tab${filter === key ? ' active' : ''}`} onClick={() => { setFilter(key); setExpanded(false); }}>
                {label} <small>{cnt}</small>
              </button>
            ))}
          </div>
          <input
            className="gd-input gd-rd-mini-search"
            value={search}
            placeholder={isZh ? '筛词或国家…' : 'Filter…'}
            onChange={e => setSearch(e.target.value)}
          />
        </div>

        {visibleList.length === 0 ? <div className="gd-rd-empty-row">{isZh ? '该筛选下暂无更多词，可切换「全部」查看' : 'No more items in this filter'}</div> : (
          <div className="gd-rd-compact-list">
            {visibleList.map(item => {
              const watched = poolKeys.has(normKey(item.name));
              return <div key={item.id} className="gd-rd-compact-row">
                <div className="gd-rd-compact-left">
                  <span className={`gd-rd-burst${item.verdict === 'high_value' ? ' hi' : ''}`}>{item.metrics.burstScore}</span>
                  {safeHttpUrl(item.primaryUrl)
                    ? <a href={safeHttpUrl(item.primaryUrl)} target="_blank" rel="noopener noreferrer" className="gd-rd-compact-name">{item.name}</a>
                    : <strong className="gd-rd-compact-name">{item.name}</strong>}
                  <span className="gd-rd-tag-age">{item.metrics.ageLabel}</span>
                  <span className="gd-rd-compact-vel">{capGrowthInText(item.metrics.velocityLabel)}</span>
                  {item.resonance >= 2 ? <span className="gd-rd-tag-res">{item.resonance} 端</span> : null}
                  {item.dotComAvailable === true ? <span className="gd-rd-tag-com">.com</span> : null}
                </div>
                <div className="gd-rd-row-actions">
                  <button type="button" className="gd-button compact ghost" disabled={watched} onClick={() => { void addToPool({ itemId: item.id }); }}>
                    {watched ? (isZh ? '已入池' : 'Saved') : (isZh ? '+ 入池' : '+ Watch')}
                  </button>
                  <button type="button" className="gd-button compact gd-tm-drill" onClick={() => onDrillDown(item.query, item.geo ?? 'US')}>
                    {isZh ? '查搜索量' : 'Volume'}<ArrowRightIcon size={12} />
                  </button>
                </div>
              </div>;
            })}
          </div>
        )}

        {listBase.length > DEFAULT_VISIBLE ? <div className="gd-rd-more">
          <button type="button" className="gd-tm-link" onClick={() => setExpanded(v => !v)}>
            {expanded ? (isZh ? '收起' : 'Show less') : (isZh ? `展开剩余 ${listBase.length - DEFAULT_VISIBLE} 条` : `Show ${listBase.length - DEFAULT_VISIBLE} more`)}
          </button>
        </div> : null}
      </section> : null}
    </> : (
      /* WATCH POOL VIEW */
      <section className="gd-card gd-rd-stream">
        <div className="gd-rd-stream-bar">
          <form className="gd-rd-pool-add" onSubmit={e => { e.preventDefault(); if (manualTerm.trim()) void addToPool({ term: manualTerm.trim() }); }}>
            <input
              className="gd-input gd-rd-pool-input"
              value={manualTerm}
              placeholder={isZh ? '手动输入任意新词加入观察池（回车添加）…' : 'Add any keyword to Watch Pool…'}
              onChange={e => setManualTerm(e.target.value)}
            />
            <button type="submit" className="gd-button compact" disabled={!manualTerm.trim()}><PlusIcon />{isZh ? '入池' : 'Add'}</button>
          </form>
          {selectedPoolEntries.length >= 2 && selectedPoolEntries.length <= 5 && onCompareTerms ? (
            <button
              type="button"
              className="gd-button primary compact"
              onClick={() => onCompareTerms(selectedPoolEntries.map(e => e.query), 'US')}
            >
              {isZh ? `同屏对比搜索量 (${selectedPoolEntries.length})` : `Compare (${selectedPoolEntries.length})`}
              <ArrowRightIcon size={12} />
            </button>
          ) : (
            <span className="gd-rd-pool-hint">{isZh ? '勾选 2–5 个词可一键同屏对比真实日搜索量' : 'Select 2–5 terms to compare daily volume'}</span>
          )}
        </div>

        {pool.length === 0 ? <div className="gd-empty">
          <h3>{isZh ? '观察池还是空的' : 'Watch Pool is empty'}</h3>
          <p>{isZh ? '在「今日有效词」里看到值得盯的新词，点一下「+ 入池」即可锁定 D0 基线，持续追踪它是走强还是回落。' : 'Click "+ Watch" on any term to lock its D0 baseline and track whether it keeps rising or cools off.'}</p>
          <button type="button" className="gd-button primary compact" onClick={() => setView('discover')}>{isZh ? '去挑今日有效词' : 'Browse Valid Terms'}</button>
        </div> : <div className="gd-rd-compact-list">
          {pool.map((entry: WatchPoolEntry) => {
            const checked = selectedPoolIds.includes(entry.id);
            const statusText = entry.status === 'rising' ? (isZh ? '持续走强' : 'Rising') : entry.status === 'cooling' ? (isZh ? '热度回落' : 'Cooling') : (isZh ? '观察中' : 'Watching');
            return <div key={entry.id} className="gd-rd-compact-row">
              <div className="gd-rd-compact-left">
                <input
                  type="checkbox"
                  checked={checked}
                  aria-label={entry.name}
                  onChange={e => setSelectedPoolIds(prev => e.target.checked ? [...prev.slice(0, 4), entry.id] : prev.filter(id => id !== entry.id))}
                />
                <span className="gd-rd-day-pill">{daysInPool(entry.addedAt)}</span>
                <strong className="gd-rd-compact-name">{entry.name}</strong>
                <span className={`gd-rd-status ${entry.status}`}>{statusText}</span>
                <span className="gd-rd-compact-sig">
                  {entry.baselineMetricLabel === entry.currentMetricLabel
                    ? capGrowthInText(entry.currentMetricLabel)
                    : `${capGrowthInText(entry.baselineMetricLabel)} → ${capGrowthInText(entry.currentMetricLabel)}`}
                </span>
              </div>
              <div className="gd-rd-row-actions">
                <button type="button" className="gd-button compact gd-tm-drill" onClick={() => onDrillDown(entry.query, entry.geo || 'US')}>
                  {isZh ? '查搜索量' : 'Volume'}<ArrowRightIcon size={12} />
                </button>
                <button type="button" className="gd-button compact ghost" onClick={() => { void removeFromPool(entry.id); }}>
                  {isZh ? '移出' : 'Remove'}
                </button>
              </div>
            </div>;
          })}
        </div>}
      </section>
    )}
  </div>;
}
