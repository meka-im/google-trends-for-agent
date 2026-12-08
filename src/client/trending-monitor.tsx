import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './icons.js';
import { regionLabel } from '../options.js';
import { trendingSignedGrowthLabel } from '../trending-growth.js';
import type {
  TrendingMonitorHours as TrendingHours,
  TrendingMonitorItem,
  TrendingMonitorRule,
  TrendingMonitorState,
  TrendingPollInterval,
  TrendingRuleSnapshot,
} from '../trending-monitor-types.js';

type Translate = (key: string) => string;

const TRENDING_URL = 'api/gtfa.trending';

const CATEGORY_ZH: Record<number, string> = {
  1: '汽车', 2: '美妆时尚', 3: '商业金融', 4: '娱乐', 5: '美食饮品',
  6: '游戏', 7: '健康', 8: '休闲爱好', 9: '求职教育', 10: '法律政府',
  11: '其他', 13: '宠物动物', 14: '政治', 15: '科学', 16: '购物',
  17: '体育', 18: '科技', 19: '旅游交通', 20: '气候',
};

const QUICK_GEOS = ['US', 'GB', 'JP', 'DE', 'CA', 'AU', 'SG', 'KR', 'FR', 'IN', 'TW', 'HK'] as const;
const HOUR_OPTIONS: readonly TrendingHours[] = [4, 24, 48, 168];
const VOLUME_OPTIONS = [0, 10_000, 20_000, 50_000, 100_000] as const;
const INTERVAL_OPTIONS: readonly TrendingPollInterval[] = [0, 60, 240, 1440];

async function trendingRequest<T>(body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(TRENDING_URL, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    signal,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json() as T & { ok?: boolean; error?: string };
  if (!response.ok || data.ok !== true) throw new Error(data.error || 'Request failed');
  return data;
}

function relativeTime(raw: string | null | undefined, isZh: boolean): string {
  if (!raw) return isZh ? '尚未刷新' : 'Never';
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return '—';
  const diffMin = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 1) return isZh ? '刚刚' : 'Just now';
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr} 小时前` : `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
}

function formatClock(raw: string): string {
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
}

function hoursLabel(hours: TrendingHours, isZh: boolean): string {
  if (hours === 168) return isZh ? '过去 7 天' : 'Past 7 days';
  return isZh ? `过去 ${hours} 小时` : `Past ${hours}h`;
}

function intervalLabel(minutes: TrendingPollInterval, isZh: boolean): string {
  if (minutes === 0) return isZh ? '仅手动' : 'Manual only';
  if (minutes === 60) return isZh ? '每 1 小时' : 'Every 1h';
  if (minutes === 240) return isZh ? '每 4 小时' : 'Every 4h';
  return isZh ? '每天一次' : 'Daily';
}

function volumeOptionLabel(v: number, isZh: boolean): string {
  if (v === 0) return isZh ? '全部量级' : 'Any volume';
  return `≥ ${v >= 1000 ? `${v / 1000}K+` : v}`;
}

function categoryLabel(id: number, categories: Record<number, string>, isZh: boolean): string {
  return isZh ? (CATEGORY_ZH[id] ?? categories[id] ?? `#${id}`) : (categories[id] ?? `Category ${id}`);
}

function filterItemsLocally(
  items: readonly TrendingMonitorItem[],
  opts: { category: number; minVolume: number; search: string; onlyChanges: boolean; includeKeywords: string[]; excludeKeywords: string[] },
): TrendingMonitorItem[] {
  const tokens = opts.search.split(/[\s,，]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const pos = tokens.filter(t => !t.startsWith('-'));
  const neg = tokens.filter(t => t.startsWith('-') && t.length > 1).map(t => t.slice(1));
  const inc = opts.includeKeywords.map(k => k.trim().toLowerCase()).filter(Boolean);
  const exc = opts.excludeKeywords.map(k => k.trim().toLowerCase()).filter(Boolean);
  return items.filter(item => {
    if (opts.onlyChanges && item.diffStatus === 'steady') return false;
    if (item.volume < opts.minVolume) return false;
    if (opts.category > 0 && !item.categoryIds.includes(opts.category)) return false;
    const hay = [item.title, item.query, ...item.relatedQueries, ...item.categories].join(' ').toLowerCase();
    if (inc.length && !inc.some(k => hay.includes(k))) return false;
    if (exc.some(k => hay.includes(k))) return false;
    if (pos.length && !pos.every(k => hay.includes(k))) return false;
    if (neg.some(k => hay.includes(k))) return false;
    return true;
  });
}

interface RuleDraft {
  id?: string;
  name: string;
  geos: string[];
  hours: TrendingHours;
  categories: number[];
  minVolume: number;
  includeText: string;
  excludeText: string;
  intervalMinutes: TrendingPollInterval;
  allowActorFallback: boolean;
  dailyCap: number;
}

function toDraft(rule?: TrendingMonitorRule): RuleDraft {
  if (!rule) {
    return {
      name: '',
      geos: ['US'],
      hours: 4,
      categories: [18],
      minVolume: 0,
      includeText: '',
      excludeText: '',
      intervalMinutes: 0,
      allowActorFallback: false,
      dailyCap: 12,
    };
  }
  return {
    id: rule.id,
    name: rule.name,
    geos: [...rule.geos],
    hours: rule.hours,
    categories: [...rule.categories],
    minVolume: rule.minVolume,
    includeText: rule.includeKeywords.join(', '),
    excludeText: rule.excludeKeywords.join(', '),
    intervalMinutes: rule.intervalMinutes,
    allowActorFallback: rule.allowActorFallback,
    dailyCap: rule.dailyCap,
  };
}

export function TrendingMonitor({
  t,
  isZh,
  onDrillDown,
  onUnreadChange,
}: {
  t: Translate;
  isZh: boolean;
  onDrillDown: (term: string, geo: string) => void;
  onUnreadChange?: (count: number) => void;
}) {
  const [state, setState] = useState<TrendingMonitorState | null>(null);
  const [categories, setCategories] = useState<Record<number, string>>({});
  const [activeRuleId, setActiveRuleId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [error, setError] = useState<string>('');
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<number>(0);
  const [minVolumeFilter, setMinVolumeFilter] = useState<number>(0);
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [editing, setEditing] = useState<RuleDraft | null>(null);
  const [savingRule, setSavingRule] = useState(false);

  const syncUnread = (next: TrendingMonitorState) => {
    const total = Object.values(next.snapshots).reduce((sum, s) => sum + (s.unreadCount ?? 0), 0);
    onUnreadChange?.(total);
  };

  const load = async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const reply = await trendingRequest<{ state: TrendingMonitorState; categories: Record<number, string> }>(undefined, signal);
      if (signal?.aborted) return;
      setState(reply.state);
      setCategories(reply.categories);
      syncUnread(reply.state);
      setActiveRuleId(prev => prev && reply.state.rules.some(r => r.id === prev) ? prev : (reply.state.rules[0]?.id ?? ''));
      setError('');
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : t('dashFailed'));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, []);

  const activeRule = useMemo(
    () => state?.rules.find(r => r.id === activeRuleId) ?? state?.rules[0] ?? null,
    [state, activeRuleId],
  );
  const activeSnapshot: TrendingRuleSnapshot | null = activeRule ? (state?.snapshots[activeRule.id] ?? null) : null;

  // Reset quick filters when switching rules
  useEffect(() => {
    if (!activeRule) return;
    setCategoryFilter(activeRule.categories.length === 1 ? activeRule.categories[0]! : 0);
    setMinVolumeFilter(activeRule.minVolume);
    setOnlyChanges(false);
  }, [activeRule?.id]);

  const selectRule = (id: string) => {
    setActiveRuleId(id);
    if (state?.snapshots[id]?.unreadCount) {
      void trendingRequest<{ state: TrendingMonitorState }>({ action: 'markRead', ruleId: id })
        .then(res => { setState(res.state); syncUnread(res.state); })
        .catch(() => {});
    }
  };

  const refreshRule = async (ruleId: string) => {
    if (refreshingId) return;
    setRefreshingId(ruleId);
    setError('');
    try {
      const res = await trendingRequest<{ state: TrendingMonitorState; snapshot: TrendingRuleSnapshot }>({ action: 'refresh', ruleId });
      setState(res.state);
      syncUnread(res.state);
      if (res.snapshot.status === 'error' && res.snapshot.errorMessage) {
        setError(res.snapshot.errorMessage);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dashFailed'));
    } finally {
      setRefreshingId(null);
    }
  };

  const saveRule = async (draft: RuleDraft) => {
    if (savingRule || !draft.geos.length) return;
    setSavingRule(true);
    setError('');
    try {
      const payload = {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim() || `${draft.geos.join(', ')} (${draft.hours}h)`,
        geos: draft.geos,
        hours: draft.hours,
        categories: draft.categories,
        minVolume: draft.minVolume,
        includeKeywords: draft.includeText.split(/[,，]/).map(s => s.trim()).filter(Boolean),
        excludeKeywords: draft.excludeText.split(/[,，]/).map(s => s.trim()).filter(Boolean),
        intervalMinutes: draft.intervalMinutes,
        allowActorFallback: draft.allowActorFallback,
        dailyCap: draft.dailyCap,
      };
      const res = await trendingRequest<{ state: TrendingMonitorState }>({ action: 'saveRule', rule: payload });
      setState(res.state);
      syncUnread(res.state);
      const created = draft.id ? res.state.rules.find(r => r.id === draft.id) : res.state.rules.at(-1);
      if (created) setActiveRuleId(created.id);
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dashFailed'));
    } finally {
      setSavingRule(false);
    }
  };

  // Quick toggles run strictly one at a time against the latest server-confirmed rule, so two rapid edits
  // (e.g. interval then fallback) each merge into the previous result instead of the stale rendered rule.
  const latestStateRef = useRef<TrendingMonitorState | null>(state);
  latestStateRef.current = state;
  const quickQueueRef = useRef<Promise<void>>(Promise.resolve());
  const updateActiveRuleQuick = (patch: Partial<TrendingMonitorRule>): Promise<void> => {
    const ruleId = activeRule?.id;
    if (!ruleId) return Promise.resolve();
    const run = async () => {
      const rule = latestStateRef.current?.rules.find(r => r.id === ruleId);
      if (!rule) return;
      try {
        const res = await trendingRequest<{ state: TrendingMonitorState }>({
          action: 'saveRule',
          rule: {
            id: rule.id,
            name: rule.name,
            geos: rule.geos,
            hours: rule.hours,
            categories: rule.categories,
            minVolume: rule.minVolume,
            includeKeywords: rule.includeKeywords,
            excludeKeywords: rule.excludeKeywords,
            intervalMinutes: patch.intervalMinutes ?? rule.intervalMinutes,
            allowActorFallback: patch.allowActorFallback ?? rule.allowActorFallback,
            dailyCap: patch.dailyCap ?? rule.dailyCap,
          },
        });
        latestStateRef.current = res.state;
        setError('');
        setState(res.state);
        syncUnread(res.state);
      } catch (err) {
        setError(err instanceof Error ? err.message : t('dashFailed'));
      }
    };
    const next = quickQueueRef.current.then(run);
    quickQueueRef.current = next;
    return next;
  };

  const deleteRule = async (ruleId: string) => {
    try {
      const res = await trendingRequest<{ state: TrendingMonitorState }>({ action: 'deleteRule', ruleId });
      setState(res.state);
      syncUnread(res.state);
      setActiveRuleId(res.state.rules[0]?.id ?? '');
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('dashFailed'));
    }
  };

  const visibleItems = useMemo(() => {
    if (!activeSnapshot || !activeRule) return [];
    const effectiveCategory = categoryFilter > 0 ? categoryFilter : 0;
    const base = activeRule.categories.length > 1 && effectiveCategory === 0
      ? activeSnapshot.items.filter(item => item.categoryIds.some(id => activeRule.categories.includes(id)))
      : activeSnapshot.items;
    return filterItemsLocally(base, {
      category: effectiveCategory,
      minVolume: minVolumeFilter,
      search,
      onlyChanges,
      includeKeywords: activeRule.includeKeywords,
      excludeKeywords: activeRule.excludeKeywords,
    });
  }, [activeSnapshot, activeRule, categoryFilter, minVolumeFilter, search, onlyChanges]);

  const changesCount = useMemo(
    () => visibleItems.filter(i => i.diffStatus !== 'steady').length,
    [visibleItems],
  );

  const ruleEvents = useMemo(
    () => (state?.events ?? []).filter(e => !activeRule || e.ruleId === activeRule.id).slice(0, 8),
    [state, activeRule],
  );

  if (loading && !state) {
    return <div className="gd-card gd-empty"><Icon name="refresh" size={24} /><h3>{t('dashLoading')}</h3></div>;
  }

  return <div className="gd-tm-wrap">
    {error ? <div className="gd-error" role="alert"><span>{error}</span><button type="button" className="gd-button compact" onClick={() => setError('')}>✕</button></div> : null}

    {/* Watchlist Rule Strip */}
    <section className="gd-tm-rules" aria-label={isZh ? '监控规则' : 'Watchlist rules'}>
      {(state?.rules ?? []).map(rule => {
        const snap = state?.snapshots[rule.id];
        const active = rule.id === activeRule?.id;
        const delta = (snap?.newCount ?? 0) + (snap?.surgingCount ?? 0);
        return <button key={rule.id} type="button" className={`gd-tm-rule${active ? ' active' : ''}`} onClick={() => selectRule(rule.id)}>
          <div className="gd-tm-rule-top">
            <strong>{rule.name}</strong>
            {snap ? <span className={`gd-tm-pill${delta > 0 ? ' accent' : ''}`}>
              {delta > 0 ? (isZh ? `+${delta} 变化` : `+${delta} new`) : (isZh ? `${snap.items.length} 条` : `${snap.items.length}`)}
            </span> : <span className="gd-tm-pill">{isZh ? '未抓取' : 'Idle'}</span>}
          </div>
          <div className="gd-tm-rule-meta">
            {rule.geos.join(', ')} · {hoursLabel(rule.hours, isZh)}
            {rule.categories.length ? ` · ${rule.categories.map(id => categoryLabel(id, categories, isZh)).slice(0, 2).join('/')}` : ''}
            {rule.minVolume > 0 ? ` · ${volumeOptionLabel(rule.minVolume, isZh)}` : ''}
          </div>
          <div className="gd-tm-rule-foot">
            <span className={rule.intervalMinutes > 0 ? 'gd-tm-auto on' : 'gd-tm-auto'}>
              {rule.intervalMinutes > 0 ? <i /> : null}
              {intervalLabel(rule.intervalMinutes, isZh)}
            </span>
            <span>{relativeTime(snap?.fetchedAt, isZh)}</span>
          </div>
        </button>;
      })}
      <button type="button" className="gd-tm-add" onClick={() => setEditing(toDraft())}>
        <span>＋</span>
        <span>{isZh ? '新建监控规则' : 'New monitor'}</span>
      </button>
    </section>

    {/* Inline Rule Editor */}
    {editing ? <section className="gd-card gd-tm-editor" aria-label={isZh ? '编辑监控规则' : 'Edit monitor rule'}>
      <div className="gd-tm-editor-head">
        <h3>{editing.id ? (isZh ? '编辑监控规则' : 'Edit monitor rule') : (isZh ? '新建监控规则' : 'New monitor rule')}</h3>
        <button type="button" className="gd-button compact ghost" onClick={() => setEditing(null)}>✕</button>
      </div>
      <div className="gd-tm-editor-grid">
        <label className="gd-tm-field">
          <span>{isZh ? '规则名称' : 'Rule name'}</span>
          <input className="gd-input" value={editing.name} maxLength={60} placeholder={isZh ? '例如：美国科技新词' : 'e.g. US Tech Radar'} onChange={e => setEditing({ ...editing, name: e.target.value })} />
        </label>
        <label className="gd-tm-field">
          <span>{isZh ? '时间窗口' : 'Window'}</span>
          <select className="gd-input" value={editing.hours} onChange={e => setEditing({ ...editing, hours: Number(e.target.value) as TrendingHours })}>
            {HOUR_OPTIONS.map(h => <option key={h} value={h}>{hoursLabel(h, isZh)}</option>)}
          </select>
        </label>
        <label className="gd-tm-field">
          <span>{isZh ? '最低搜索量' : 'Min volume'}</span>
          <select className="gd-input" value={editing.minVolume} onChange={e => setEditing({ ...editing, minVolume: Number(e.target.value) })}>
            {VOLUME_OPTIONS.map(v => <option key={v} value={v}>{volumeOptionLabel(v, isZh)}</option>)}
          </select>
        </label>
        <label className="gd-tm-field">
          <span>{isZh ? '自动巡检频率' : 'Auto-poll schedule'}</span>
          <select className="gd-input" value={editing.intervalMinutes} onChange={e => setEditing({ ...editing, intervalMinutes: Number(e.target.value) as TrendingPollInterval })}>
            {INTERVAL_OPTIONS.map(m => <option key={m} value={m}>{intervalLabel(m, isZh)}</option>)}
          </select>
        </label>
      </div>
      <div className="gd-tm-field">
        <span>{isZh ? '监控地区（最多选 5 个）' : 'Regions (up to 5)'}</span>
        <div className="gd-tm-chip-row">
          {QUICK_GEOS.map(code => {
            const on = editing.geos.includes(code);
            return <button key={code} type="button" className={`gd-tm-sel-chip${on ? ' on' : ''}`} onClick={() => {
              const next = on ? editing.geos.filter(g => g !== code) : (editing.geos.length < 5 ? [...editing.geos, code] : editing.geos);
              if (next.length) setEditing({ ...editing, geos: next });
            }}>{regionLabel(code, isZh ? 'zh' : 'en')}</button>;
          })}
        </div>
      </div>
      <div className="gd-tm-field">
        <span>{isZh ? '关注类目（不选则看全类目）' : 'Categories (empty = all)'}</span>
        <div className="gd-tm-chip-row">
          {Object.keys(categories).map(Number).sort((a, b) => a - b).map(id => {
            const on = editing.categories.includes(id);
            return <button key={id} type="button" className={`gd-tm-sel-chip${on ? ' on' : ''}`} onClick={() => {
              setEditing({ ...editing, categories: on ? editing.categories.filter(c => c !== id) : [...editing.categories, id] });
            }}>{categoryLabel(id, categories, isZh)}</button>;
          })}
        </div>
      </div>
      <div className="gd-tm-editor-grid two">
        <label className="gd-tm-field">
          <span>{isZh ? '包含关键词（逗号分隔，留空不限）' : 'Include keywords (comma-separated)'}</span>
          <input className="gd-input" value={editing.includeText} placeholder="ai, agent, grok, cursor" onChange={e => setEditing({ ...editing, includeText: e.target.value })} />
        </label>
        <label className="gd-tm-field">
          <span>{isZh ? '排除关键词（逗号分隔）' : 'Exclude keywords (comma-separated)'}</span>
          <input className="gd-input" value={editing.excludeText} placeholder={isZh ? 'nba, nfl, lottery' : 'nba, nfl, lottery'} onChange={e => setEditing({ ...editing, excludeText: e.target.value })} />
        </label>
      </div>
      <div className="gd-tm-editor-foot">
        <label className="gd-tm-inline-check">
          <input type="checkbox" checked={editing.allowActorFallback} onChange={e => setEditing({ ...editing, allowActorFallback: e.target.checked })} />
          <span>{isZh ? '本机直连失败时允许回退到 Actor（默认关闭，保持 $0 免费）' : 'Allow Actor fallback if local fails (off by default, stays $0 free)'}</span>
        </label>
        <div className="gd-actions">
          {editing.id && (state?.rules.length ?? 0) > 1 ? <button type="button" className="gd-button compact" onClick={() => { void deleteRule(editing.id!); }}>{isZh ? '删除规则' : 'Delete'}</button> : null}
          <button type="button" className="gd-button compact" onClick={() => setEditing(null)}>{isZh ? '取消' : 'Cancel'}</button>
          <button type="button" className="gd-button primary compact" disabled={savingRule} onClick={() => { void saveRule(editing); }}>{savingRule ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存规则' : 'Save rule')}</button>
        </div>
      </div>
    </section> : null}

    {/* Filter Toolbar */}
    {activeRule ? <section className="gd-tm-toolbar">
      <select className="gd-tm-select" aria-label={isZh ? '类目筛选' : 'Category filter'} value={categoryFilter} onChange={e => setCategoryFilter(Number(e.target.value))}>
        <option value={0}>{isZh ? '全部类目' : 'All categories'}</option>
        {Object.keys(categories).map(Number).sort((a, b) => a - b).map(id => (
          <option key={id} value={id}>{categoryLabel(id, categories, isZh)}</option>
        ))}
      </select>
      <select className="gd-tm-select" aria-label={isZh ? '量级筛选' : 'Min volume filter'} value={minVolumeFilter} onChange={e => setMinVolumeFilter(Number(e.target.value))}>
        {VOLUME_OPTIONS.map(v => <option key={v} value={v}>{volumeOptionLabel(v, isZh)}</option>)}
      </select>
      <input
        className="gd-input gd-tm-search"
        value={search}
        placeholder={isZh ? '本地即时过滤：包含词 / -排除词' : 'Instant local filter: include / -exclude'}
        onChange={e => setSearch(e.target.value)}
      />
      <button type="button" className={`gd-tm-diff-btn${onlyChanges ? ' on' : ''}`} onClick={() => setOnlyChanges(v => !v)}>
        {isZh ? `只看新增/飙升 (${changesCount})` : `Changes only (${changesCount})`}
      </button>
      <button type="button" className="gd-button primary compact" disabled={refreshingId !== null} onClick={() => { void refreshRule(activeRule.id); }}>
        <Icon name="refresh" size={13} />
        {refreshingId === activeRule.id ? (isZh ? '抓取中…' : 'Refreshing…') : (isZh ? '立即刷新' : 'Refresh now')}
      </button>
    </section> : null}

    {/* Main 2-Column Layout */}
    {activeRule ? <section className="gd-tm-grid">
      <div className="gd-card gd-tm-feed">
        <div className="gd-tm-feed-head">
          <div>
            <div className="gd-tm-feed-title">
              <h3>{activeRule.name}</h3>
              {activeSnapshot ? <span className={`gd-badge ${activeSnapshot.status === 'ok' ? 'ok' : activeSnapshot.status === 'partial' ? 'warn' : 'error'}`}>
                {activeSnapshot.status === 'ok' ? (isZh ? '已更新' : 'Updated') : activeSnapshot.status === 'partial' ? (isZh ? '部分成功' : 'Partial') : (isZh ? '拉取失败' : 'Error')}
              </span> : null}
            </div>
            <p className="gd-tm-feed-sub">
              {activeRule.geos.map(code => regionLabel(code, isZh ? 'zh' : 'en')).join(' · ')} · {hoursLabel(activeRule.hours, isZh)}
              {activeSnapshot ? <>
                {' · '}
                {activeSnapshot.egressUsed === 'local' ? (isZh ? '本机直连 · $0' : 'Local · $0') : `Actor · ${activeSnapshot.costUsd != null ? `$${activeSnapshot.costUsd.toFixed(4)}` : '—'}`}
                {' · '}
                {(activeSnapshot.durationMs / 1000).toFixed(1)} s
              </> : null}
            </p>
          </div>
          {activeSnapshot ? <div className="gd-tm-diff-pills">
            {activeSnapshot.newCount > 0 ? <span className="gd-tm-chip-new">{isZh ? `${activeSnapshot.newCount} 条新上榜` : `${activeSnapshot.newCount} new`}</span> : null}
            {activeSnapshot.surgingCount > 0 ? <span className="gd-tm-chip-surge">{isZh ? `${activeSnapshot.surgingCount} 条飙升` : `${activeSnapshot.surgingCount} surging`}</span> : null}
          </div> : null}
        </div>

        {!activeSnapshot ? <div className="gd-empty">
          <Icon name="chart" size={28} />
          <h3>{isZh ? '点击「立即刷新」获取最新 Google Trends 热榜' : 'Click "Refresh now" to fetch Google Trends Now'}</h3>
          <p>{isZh ? '默认走本机直连（$0 免费），首次抓取将作为基准快照，后续刷新自动对比标出新上榜与飙升话题。' : 'Fetches free via local direct connection ($0). The first fetch creates a baseline; subsequent refreshes highlight NEW and SURGING topics.'}</p>
          <button type="button" className="gd-button primary" disabled={refreshingId !== null} onClick={() => { void refreshRule(activeRule.id); }}>
            <Icon name="refresh" size={14} />{isZh ? '立即刷新（免费 $0）' : 'Refresh now ($0)'}
          </button>
        </div> : visibleItems.length === 0 ? <div className="gd-empty">
          <h3>{isZh ? '当前筛选条件下没有匹配的热点' : 'No trending topics match current filters'}</h3>
          <p>{isZh ? '可以清空筛选关键词、放宽类目或关闭「只看新增/飙升」。' : 'Try clearing the keyword filter, widening categories, or turning off "Changes only".'}</p>
        </div> : <div className="gd-tm-list">
          {visibleItems.map((item, idx) => (
            <div key={`${item.geo}-${item.query}-${idx}`} className={`gd-tm-row${item.diffStatus === 'new' ? ' is-new' : ''}`}>
              <span className={`gd-tm-rank${idx < 3 ? ' top' : ''}`}>{idx + 1}</span>
              <div className="gd-tm-item-main">
                <div className="gd-tm-item-head">
                  <strong>{item.title}</strong>
                  {item.diffStatus === 'new' ? <span className="gd-tm-tag-new">{isZh ? 'NEW 新上榜' : 'NEW'}</span> : null}
                  {item.diffStatus === 'surging' ? <span className="gd-tm-tag-surge">{isZh ? '↑ 量级飙升' : '↑ SURGING'}</span> : null}
                  {activeRule.geos.length > 1 ? <span className="gd-tm-cat">{item.geo}</span> : null}
                  {item.categoryIds.slice(0, 2).map(id => <span key={id} className="gd-tm-cat">{categoryLabel(id, categories, isZh)}</span>)}
                </div>
                <div className="gd-tm-item-meta">
                  <span>{relativeTime(item.startedAt, isZh)}{isZh ? '起涨' : ' started'}</span>
                  {item.newsCount > 0 ? <span>· {item.newsCount} {isZh ? '篇新闻' : 'news'}</span> : null}
                  <span>· {item.active ? (isZh ? '持续上升中' : 'Active') : (isZh ? '已回落' : 'Ended')}</span>
                </div>
                {item.relatedQueries.length > 0 ? <div className="gd-tm-related">
                  {item.relatedQueries.slice(0, 5).map(rq => (
                    <button key={rq} type="button" className="gd-tm-rchip" onClick={() => onDrillDown(rq, item.geo)}>{rq}</button>
                  ))}
                </div> : null}
              </div>
              <div className="gd-tm-vol">
                <strong>{item.volumeLabel}</strong>
                {item.diffStatus === 'surging' && item.previousVolumeLabel
                  ? <span className="delta">{item.previousVolumeLabel} → {item.volumeLabel}</span>
                  : item.growthPct > 0
                    ? <span className="growth">▲ {trendingSignedGrowthLabel(item.growthPct)}</span>
                    : null}
              </div>
              <button type="button" className="gd-button compact gd-tm-drill" onClick={() => onDrillDown(item.title, item.geo)}>
                {isZh ? '查趋势 →' : 'Explore →'}
              </button>
            </div>
          ))}
        </div>}
      </div>

      {/* Right Sidebar */}
      <aside className="gd-tm-side">
        <div className="gd-card gd-tm-side-card">
          <div className="gd-tm-side-head">
            <h4>{isZh ? '监控与费用保护' : 'Schedule & cost guard'}</h4>
            <button type="button" className="gd-tm-link" onClick={() => setEditing(toDraft(activeRule))}>{isZh ? '编辑规则' : 'Edit'}</button>
          </div>
          <div className="gd-tm-kv">
            <span>{isZh ? '巡检频率' : 'Auto-poll'}</span>
            <select
              className="gd-tm-mini-select"
              value={activeRule.intervalMinutes}
              onChange={e => { void updateActiveRuleQuick({ intervalMinutes: Number(e.target.value) as TrendingPollInterval }); }}
            >
              {INTERVAL_OPTIONS.map(m => <option key={m} value={m}>{intervalLabel(m, isZh)}</option>)}
            </select>
          </div>
          <div className="gd-tm-kv">
            <span>{isZh ? '默认取数通道' : 'Primary route'}</span>
            <strong className="free">{isZh ? '本机直连 · $0 免费' : 'Local direct · $0'}</strong>
          </div>
          <label className="gd-tm-inline-check">
            <input
              type="checkbox"
              checked={activeRule.allowActorFallback}
              onChange={e => { void updateActiveRuleQuick({ allowActorFallback: e.target.checked }); }}
            />
            <span>{isZh ? '失败时回退 Actor' : 'Actor fallback on failure'}</span>
          </label>
          <div className="gd-tm-cost-box">
            <div className="gd-tm-cost-row">
              <span>{isZh ? '预计 Apify 费用' : 'Estimated Apify cost'}</span>
              <strong>{activeRule.allowActorFallback ? (isZh ? '仅失败时按量' : 'Fallback only') : '$0 / 月'}</strong>
            </div>
            <small>
              {isZh
                ? `今日已刷新 ${state?.dailyRuns.byRule?.[activeRule.id] ?? 0} / ${activeRule.dailyCap} 次上限 · 遇 429 自动暂停 30 分钟`
                : `Today ${state?.dailyRuns.byRule?.[activeRule.id] ?? 0} / ${activeRule.dailyCap} cap · Auto-pauses 30m on 429`}
            </small>
          </div>
          {state?.pausedReason ? <p className="gd-tm-paused">{state.pausedReason}</p> : null}
        </div>

        <div className="gd-card gd-tm-side-card">
          <div className="gd-tm-side-head">
            <h4>{isZh ? '最近变化动态' : 'Recent diff events'}</h4>
            <small>{activeSnapshot?.previousFetchedAt ? `${isZh ? '对比' : 'vs'} ${formatClock(activeSnapshot.previousFetchedAt)}` : (isZh ? '首次基准' : 'Baseline')}</small>
          </div>
          {ruleEvents.length === 0 ? <p className="gd-tm-empty-side">
            {isZh ? '暂无新上榜或量级飙升记录。刷新两次后会自动记录每次增量变化。' : 'No NEW or SURGING changes yet. Refresh again later to track incremental changes.'}
          </p> : <div className="gd-tm-timeline">
            {ruleEvents.map(ev => (
              <button key={ev.id} type="button" className="gd-tm-tl-item" onClick={() => onDrillDown(ev.title, ev.geo)}>
                <i className={ev.type === 'new' ? 'new' : 'surge'} />
                <div>
                  <div className="gd-tm-tl-top">
                    <strong>{ev.title}</strong>
                    <span>{formatClock(ev.detectedAt)}</span>
                  </div>
                  <small>
                    {ev.type === 'new'
                      ? (isZh ? `新上榜 · ${ev.volumeLabel} (${trendingSignedGrowthLabel(ev.growthPct)})` : `New · ${ev.volumeLabel} (${trendingSignedGrowthLabel(ev.growthPct)})`)
                      : (isZh ? `量级跃升 ${ev.previousVolumeLabel ?? ''} → ${ev.volumeLabel}` : `Surged ${ev.previousVolumeLabel ?? ''} → ${ev.volumeLabel}`)}
                  </small>
                </div>
              </button>
            ))}
          </div>}
        </div>
      </aside>
    </section> : null}
  </div>;
}
