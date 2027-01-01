// GW 操作审计：不可篡改 SHA-256 哈希链校验 + 用户全链路轨迹 + 全量操作账本。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, RefreshCw, ShieldAlert, ShieldCheck, SlidersHorizontal, X } from 'lucide-react';
import { getOperationAudits, getStoredTenant } from '@/lib/api';
import {
  formatHashShort,
  getAuditActors,
  getAuditChainIndex,
  getAuditIntegrity,
  getUserAuditTimeline,
  type AuditActorOption,
  type AuditChainIndexItem,
  type AuditChainIntegrityResponse,
  type UserTimelineItem,
  type UserTimelineResponse,
} from '@/lib/platformOpsApi';
import { buildLogRequestHref } from '@/lib/logNavigation';
import type { OperationAuditItem, OperationAuditsData } from '@/lib/types';
import { Button } from '@/components/ui';
import { Dot, Seg, Tag } from '@/components/a3/kit';
import { CardsSkeleton, InlineRefreshBadge, TableSkeleton } from '@/components/a3/PageSkeleton';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { MobileBottomSheet } from '@/components/a3/MobileBottomSheet';
import {
  AuditDetailDrawer,
  auditActionLabel,
  auditTargetTypeLabel,
  formatAuditTime,
  normalizeAuditNote,
} from '@/components/a3/AuditDetailDrawer';
import './AuditsPage.css';
import { TOOLBAR_CONTROL } from '@/lib/typography';

const PAGE_SIZE = 50;
const SINCE_OPTIONS = [
  { label: '全部时间', value: '' },
  { label: '近 1 小时', value: '1' },
  { label: '近 24 小时', value: '24' },
  { label: '近 7 天', value: '168' },
];
const TIMELINE_RANGES = [
  { label: '近 24 小时', hours: 24 },
  { label: '近 7 天', hours: 168 },
  { label: '近 30 天', hours: 720 },
];
const TIMELINE_CATEGORIES = [
  { key: 'all', label: '全部' },
  { key: 'auth', label: '认证' },
  { key: 'config', label: '配置' },
  { key: 'key', label: '密钥' },
  { key: 'mcp', label: 'MCP' },
  { key: 'traffic', label: '调用' },
];

function categoryLabel(cat: string): string {
  if (cat === 'auth') return '认证';
  if (cat === 'key') return '密钥';
  if (cat === 'mcp') return 'MCP';
  if (cat === 'traffic') return '调用';
  return '配置';
}

function renderLedgerChainCell(chain: AuditChainIndexItem | undefined, loading: boolean) {
  if (!chain) {
    if (loading) {
      return (
        <span className="lg-audit-chain-loading" role="status" aria-label="核验中" title="正在核验哈希链">
          <span className="lg-skel-line is-sm" style={{ width: 42 }} />
        </span>
      );
    }
    return <span className="a3-t3 a3-small">待核验</span>;
  }
  const note = normalizeAuditNote(chain.verificationNote) || undefined;
  if (chain.chainStatus === 'tampered') {
    return (
      <span className="a3-st a3-small" title={note || '校验异常'}>
        <Dot tone="err" />
        <span className="a3-err">校验异常</span>
      </span>
    );
  }
  if (chain.chainStatus === 'pending') {
    return (
      <span className="a3-st a3-small" title={note || '待封印'}>
        <Dot tone="warn" />
        <span className="a3-warn">待封印</span>
      </span>
    );
  }
  if (chain.chainStatus === 'sealed') {
    return (
      <span className="a3-t3 a3-mono" title={note || '单条摘要与哈希校验通过'}>
        {chain.chainSequence ? `#${chain.chainSequence}` : '已封印'}
      </span>
    );
  }
  return (
    <span className="a3-t3 a3-small" title={note || '早期记录（哈希链启用前写入）'}>
      早期记录
    </span>
  );
}

function timelineToOperationItem(entry: UserTimelineItem, actor: string): OperationAuditItem {
  return {
    id: entry.id,
    action: entry.action || entry.title,
    targetType: entry.targetType || 'operation',
    targetId: entry.targetId,
    targetName: entry.targetName || entry.title,
    actorUsername: actor,
    success: entry.success,
    reason: entry.reason,
    changesJson: entry.changesJson || '{}',
    remoteIp: entry.remoteIp,
    userAgent: entry.userAgent,
    createdAt: entry.timestamp,
  };
}

export function AuditsPage() {
  const rawStoredTenant = typeof getStoredTenant === 'function' ? (getStoredTenant() as unknown) : null;
  const tenantScope = rawStoredTenant && typeof (rawStoredTenant as { id?: unknown }).id === 'string'
    ? (rawStoredTenant as { id: string }).id
    : 'default';
  const [searchParams] = useSearchParams();
  const hasExplicitLedgerFilter = Boolean(
    searchParams.get('targetType')
    || searchParams.get('action')
    || searchParams.get('search')
    || searchParams.get('view') === 'ledger',
  );
  const [viewMode, setViewMode] = useState<'timeline' | 'ledger'>(hasExplicitLedgerFilter ? 'ledger' : 'timeline');

  // 不可篡改哈希链完整性
  const [integrity, setIntegrity] = useState<AuditChainIntegrityResponse | null>(
    () => readViewCache<AuditChainIntegrityResponse>(`audits-integrity:${tenantScope}`)?.value ?? null,
  );
  const [integrityLoading, setIntegrityLoading] = useState(true);
  const [integrityError, setIntegrityError] = useState<string | null>(null);

  // 用户全链路轨迹状态
  const [actors, setActors] = useState<AuditActorOption[]>(
    () => readViewCache<AuditActorOption[]>(`audits-actors:${tenantScope}`)?.value ?? [],
  );
  const [timelineActor, setTimelineActor] = useState(() => searchParams.get('actor') || '');
  const [timelineHours, setTimelineHours] = useState(168);
  const [timelineCategory, setTimelineCategory] = useState('all');
  const [timeline, setTimeline] = useState<UserTimelineResponse | null>(
    () => readViewCache<UserTimelineResponse>(`audits-timeline:${tenantScope}:${searchParams.get('actor') || ''}:168:all`)?.value ?? null,
  );
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);

  // 全量操作账本状态（平滑下滑自动加载，无翻页栏；筛选切换保留现有数据 + 局部刷新，不白屏）
  const [includeSystem, setIncludeSystem] = useState(() => searchParams.get('includeSystem') === 'true');
  const [action, setAction] = useState(() => searchParams.get('action') || '');
  const [targetType, setTargetType] = useState(() => searchParams.get('targetType') || '');
  const [actor, setActor] = useState(() => searchParams.get('actor') || '');
  const [success, setSuccess] = useState(() => searchParams.get('success') || '');
  const [search, setSearch] = useState(() => searchParams.get('search') || '');
  const [sinceHours, setSinceHours] = useState(() => searchParams.get('sinceHours') || '');
  const ledgerCacheKey = useMemo(
    () => JSON.stringify(['audits-ledger', tenantScope, includeSystem, action, targetType, actor, success, search, sinceHours]),
    [tenantScope, includeSystem, action, targetType, actor, success, search, sinceHours],
  );
  const chainCacheKey = useMemo(() => `audits-chain:${ledgerCacheKey}`, [ledgerCacheKey]);
  const [data, setData] = useState<OperationAuditsData | null>(
    () => readViewCache<OperationAuditsData>(ledgerCacheKey)?.value ?? null,
  );
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [chainMap, setChainMap] = useState<Record<string, AuditChainIndexItem>>(
    () => readViewCache<Record<string, AuditChainIndexItem>>(chainCacheKey)?.value ?? {},
  );
  const [chainLoading, setChainLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedPage, setLoadedPage] = useState(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const ledgerSeqRef = useRef(0);
  const ledgerListRef = useRef<HTMLDivElement>(null);
  const ledgerSentinelRef = useRef<HTMLDivElement>(null);
  const [refresh, setRefresh] = useState(0);
  const [selectedItem, setSelectedItem] = useState<OperationAuditItem | null>(null);
  const [selectedChain, setSelectedChain] = useState<AuditChainIndexItem | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [desktopFiltersOpen, setDesktopFiltersOpen] = useState(false);

  const loadIntegrity = useCallback(async () => {
    setIntegrityLoading(true);
    setIntegrityError(null);
    const res = await getAuditIntegrity(500);
    setIntegrityLoading(false);
    if (!res.success || !res.data) {
      setIntegrityError(res.error?.message || '完整性校验不可用');
      return;
    }
    setIntegrity(res.data);
    writeViewCache(`audits-integrity:${tenantScope}`, res.data);
  }, [tenantScope]);

  useEffect(() => {
    void loadIntegrity();
  }, [loadIntegrity, refresh]);

  useEffect(() => {
    let alive = true;
    void getAuditActors().then((res) => {
      if (!alive || !res.success || !res.data) return;
      setActors(res.data);
      writeViewCache(`audits-actors:${tenantScope}`, res.data);
      setTimelineActor((curr) => curr || res.data![0]?.actor || '');
    });
    return () => { alive = false; };
  }, [refresh, tenantScope]);

  useEffect(() => {
    if (viewMode !== 'timeline') return;
    let alive = true;
    const tlKey = `audits-timeline:${tenantScope}:${timelineActor}:${timelineHours}:${timelineCategory}`;
    const cached = readViewCache<UserTimelineResponse>(tlKey);
    if (cached) setTimeline(cached.value);
    setTimelineLoading(true);
    setTimelineError(null);
    const toIso = new Date().toISOString();
    const fromIso = new Date(Date.now() - timelineHours * 3_600_000).toISOString();
    getUserAuditTimeline({
      actor: timelineActor || undefined,
      from: fromIso,
      to: toIso,
      category: timelineCategory,
    }).then((res) => {
      if (!alive) return;
      setTimelineLoading(false);
      if (res.success && res.data) {
        setTimeline(res.data);
        writeViewCache(tlKey, res.data);
        if (!timelineActor && res.data.actor) setTimelineActor(res.data.actor);
      } else {
        setTimelineError(res.error?.message || '加载用户轨迹失败');
      }
    }).catch(() => {
      if (alive) {
        setTimelineLoading(false);
        setTimelineError('连接失败，请重试。');
      }
    });
    return () => { alive = false; };
  }, [viewMode, tenantScope, timelineActor, timelineHours, timelineCategory, refresh]);

  const activeFilters = useMemo(() => {
    const list: Array<{ key: string; label: string; valueText: string; clear: () => void }> = [];
    if (action) list.push({ key: 'action', label: '动作', valueText: auditActionLabel(action), clear: () => setAction('') });
    if (targetType) list.push({ key: 'targetType', label: '对象', valueText: auditTargetTypeLabel(targetType), clear: () => setTargetType('') });
    if (actor) list.push({ key: 'actor', label: '操作者', valueText: actor, clear: () => setActor('') });
    if (success) list.push({ key: 'success', label: '结果', valueText: success === 'true' ? '通过' : '失败', clear: () => setSuccess('') });
    if (sinceHours) {
      const label = SINCE_OPTIONS.find((x) => x.value === sinceHours)?.label || `最近 ${sinceHours} 小时`;
      list.push({ key: 'sinceHours', label: '时间', valueText: label, clear: () => setSinceHours('') });
    }
    return list;
  }, [action, targetType, actor, success, sinceHours]);

  const activeFilterCount = activeFilters.length;

  useEffect(() => {
    if (viewMode !== 'ledger') return;
    let alive = true;
    const seq = ++ledgerSeqRef.current;
    const cached = readViewCache<OperationAuditsData>(ledgerCacheKey);
    const cachedChain = readViewCache<Record<string, AuditChainIndexItem>>(chainCacheKey);
    if (cached) setData(cached.value);
    if (cachedChain) {
      setChainMap(cachedChain.value);
    }
    const hasUnverifiedCachedItems = Boolean(
      cached?.value.items.some((x) => x.id && !cachedChain?.value[x.id]),
    );
    setLedgerLoading(true);
    setChainLoading(!cachedChain || hasUnverifiedCachedItems);
    setError(null);
    setLoadingMore(false);
    setLoadMoreError(null);
    getOperationAudits({
      page: 1,
      pageSize: PAGE_SIZE,
      action: action || undefined,
      targetType: targetType || undefined,
      actor: actor || undefined,
      success: success === '' ? undefined : success === 'true',
      search: search || undefined,
      sinceHours: sinceHours ? Number(sinceHours) : undefined,
      includeSystem,
    }).then((res) => {
      if (!alive || seq !== ledgerSeqRef.current) return;
      setLedgerLoading(false);
      if (res.success) {
        setData(res.data);
        writeViewCache(ledgerCacheKey, res.data);
        setLoadedPage(1);
        const ids = res.data.items.map((x) => x.id).filter(Boolean);
        if (ids.length > 0) {
          setChainLoading(true);
          void getAuditChainIndex(ids)
            .then((cRes) => {
              if (!alive || seq !== ledgerSeqRef.current) return;
              if (cRes.success && cRes.data) {
                const map: Record<string, AuditChainIndexItem> = {};
                for (const c of cRes.data) map[c.id] = c;
                setChainMap(map);
                writeViewCache(chainCacheKey, map);
              }
              setChainLoading(false);
            })
            .catch(() => {
              if (alive && seq === ledgerSeqRef.current) setChainLoading(false);
            });
        } else {
          setChainMap({});
          writeViewCache(chainCacheKey, {});
          setChainLoading(false);
        }
      } else {
        setChainLoading(false);
        setError(res.error?.message || '加载失败');
      }
    }).catch(() => {
      if (alive && seq === ledgerSeqRef.current) {
        setLedgerLoading(false);
        setChainLoading(false);
        setError('连接失败，请重试。');
      }
    });
    return () => { alive = false; ledgerSeqRef.current++; };
  }, [viewMode, ledgerCacheKey, chainCacheKey, action, targetType, actor, success, search, sinceHours, includeSystem, refresh]);

  const hasMoreLedger = Boolean(data && data.items.length < data.total);

  const loadMoreLedger = useCallback(async () => {
    if (viewMode !== 'ledger' || !data || loadingMore || data.items.length >= data.total) return;
    const nextPage = loadedPage + 1;
    const seq = ledgerSeqRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await getOperationAudits({
        page: nextPage,
        pageSize: PAGE_SIZE,
        action: action || undefined,
        targetType: targetType || undefined,
        actor: actor || undefined,
        success: success === '' ? undefined : success === 'true',
        search: search || undefined,
        sinceHours: sinceHours ? Number(sinceHours) : undefined,
        includeSystem,
      });
      if (seq !== ledgerSeqRef.current) return;
      if (res.success) {
        setData((prev) => {
          if (!prev) return res.data;
          const seen = new Set(prev.items.map((x) => x.id));
          return { ...res.data, items: [...prev.items, ...res.data.items.filter((x) => !seen.has(x.id))] };
        });
        setLoadedPage(nextPage);
        const newIds = res.data.items.map((x) => x.id).filter(Boolean);
        if (newIds.length > 0) {
          setChainLoading(true);
          void getAuditChainIndex(newIds)
            .then((cRes) => {
              if (seq !== ledgerSeqRef.current) return;
              if (cRes.success && cRes.data) {
                setChainMap((prev) => {
                  const next = { ...prev };
                  for (const c of cRes.data!) next[c.id] = c;
                  writeViewCache(chainCacheKey, next);
                  return next;
                });
              }
              setChainLoading(false);
            })
            .catch(() => {
              if (seq === ledgerSeqRef.current) setChainLoading(false);
            });
        }
      } else {
        setLoadMoreError(res.error?.message || '加载更多失败');
      }
    } catch {
      if (seq === ledgerSeqRef.current) setLoadMoreError('加载更多失败，请重试');
    } finally {
      if (seq === ledgerSeqRef.current) setLoadingMore(false);
    }
  }, [viewMode, data, loadingMore, loadedPage, chainCacheKey, action, targetType, actor, success, search, sinceHours, includeSystem]);

  useEffect(() => {
    if (viewMode !== 'ledger' || !hasMoreLedger || loadingMore || loadMoreError) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const sentinel = ledgerSentinelRef.current;
    if (!sentinel) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMoreLedger();
      },
      { root: ledgerListRef.current, rootMargin: '220px 0px' },
    );
    obs.observe(sentinel);
    return () => obs.disconnect();
  }, [viewMode, hasMoreLedger, loadingMore, loadMoreError, loadMoreLedger]);

  const configTotal = data?.configTotal ?? (includeSystem ? undefined : data?.total);
  const allTotal = data && data.configTotal != null && data.systemTotal != null
    ? data.configTotal + data.systemTotal
    : (includeSystem ? data?.total : undefined);

  const clearAllFilters = () => {
    setAction('');
    setTargetType('');
    setActor('');
    setSuccess('');
    setSinceHours('');
    setSearch('');
  };

  return (
    <div className="lg-audits-shell" data-a3="audits-page">
      <header className="lg-page-heading">
        <div>
          <h1>操作审计</h1>
          <p>按用户回溯完整操作与调用链路，并以哈希链查验账本完整性。</p>
          <details><summary>记录与隐私范围</summary><p>请求内容和提示词正文不会出现在这里；提示词策略只记录策略 id、版本和 hash，其他配置只展示排查所需的状态差异。</p></details>
        </div>
      </header>

      {/* 不可篡改账本完整性横条 */}
      <div
        className={`lg-chain-bar${integrity && !integrity.verified ? ' is-err' : ''}`}
        data-a3="audit-chain-bar"
        role="status"
      >
        {integrity && !integrity.verified ? (
          <ShieldAlert size={16} className="a3-err" aria-hidden="true" />
        ) : (
          <ShieldCheck size={16} className={integrity ? 'a3-ok' : 'a3-t3'} aria-hidden="true" />
        )}
        <div className="lg-chain-bar-text">
          {integrityLoading && !integrity ? (
            <span>正在校验 SHA-256 哈希链…</span>
          ) : integrityError ? (
            <span className="a3-warn">{integrityError}</span>
          ) : integrity ? (
            integrity.verified ? (
              <span>
                SHA-256 追加式哈希链 · 已校验 <b>{integrity.checkedCount}</b> 条完整
                {integrity.legacyUnchainedCount > 0 ? ` / 历史未上链 ${integrity.legacyUnchainedCount} 条` : ''}
                {integrity.pendingCount > 0 ? ` / 待封印 ${integrity.pendingCount} 条` : ''}
                {' · '}最新指纹 <span className="a3-mono">{formatHashShort(integrity.latestHash)}</span>
              </span>
            ) : (
              <span className="a3-err">
                检测到 <b>{integrity.tamperedIds.length}</b> 处异常记录：{integrity.tamperedIds.slice(0, 4).join('、')}
              </span>
            )
          ) : null}
        </div>
        <button
          type="button"
          className="a3-btn is-sm"
          data-a3="audit-reverify-btn"
          disabled={integrityLoading}
          onClick={() => void loadIntegrity()}
        >
          <RefreshCw size={13} />
          立即重新校验
        </button>
      </div>

      {/* 主视图切换 */}
      <div className="lg-audits-toolbar">
        <Seg
          label="审计视图"
          testid="audits-view-seg"
          value={viewMode}
          onChange={setViewMode}
          items={[
            { key: 'timeline', label: '用户全链路轨迹' },
            { key: 'ledger', label: '全量操作账本', n: allTotal },
          ]}
        />
        {viewMode === 'timeline' ? (
          <>
            <select
              aria-label="选择成员"
              data-a3="timeline-actor-select"
              value={timelineActor}
              onChange={(e) => setTimelineActor(e.target.value)}
              style={selectStyle}
            >
              {actors.length === 0 ? <option value={timelineActor}>{timelineActor || '全部成员'}</option> : null}
              {actors.map((a) => (
                <option key={a.actor} value={a.actor}>
                  {a.displayName && a.displayName !== a.actor ? `${a.displayName} (${a.actor})` : a.actor}
                </option>
              ))}
            </select>
            <div className="lg-timeline-ranges" role="group" aria-label="时间范围">
              {TIMELINE_RANGES.map((r) => (
                <button
                  key={r.label}
                  type="button"
                  className={`a3-chip${timelineHours === r.hours ? ' is-selected' : ''}`}
                  aria-pressed={timelineHours === r.hours}
                  onClick={() => setTimelineHours(r.hours)}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <div className="lg-timeline-ranges" role="group" aria-label="事件分类">
              {TIMELINE_CATEGORIES.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  className="a3-chip"
                  aria-pressed={timelineCategory === c.key}
                  onClick={() => setTimelineCategory(c.key)}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <Seg
              label="审计范围"
              testid="audits-scope-seg"
              value={includeSystem ? 'all' : 'config'}
              onChange={(v) => setIncludeSystem(v === 'all')}
              items={[
                { key: 'config', label: '配置与人工', n: configTotal },
                { key: 'all', label: '含系统巡检', n: allTotal },
              ]}
            />
            <input
              aria-label="搜索审计记录"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索动作、对象或操作者"
              className="lg-audits-search"
              style={selectStyle}
            />
            <button
              type="button"
              className="lg-mobile-filter-trigger"
              data-a3="audits-mobile-filter"
              onClick={() => setMobileFiltersOpen(true)}
            >
              <SlidersHorizontal size={15} aria-hidden="true" />
              <span>筛选</span>
              {activeFilterCount > 0 ? <span className="lg-mobile-filter-badge">{activeFilterCount}</span> : null}
            </button>
            <div className="lg-audits-desktop-filters">
              <select aria-label="审计时间范围" value={sinceHours} onChange={(e) => setSinceHours(e.target.value)} style={selectStyle}>
                {SINCE_OPTIONS.map((x) => <option key={x.value || 'all'} value={x.value}>{x.label}</option>)}
              </select>
              <button
                type="button"
                className={`lg-audits-desktop-filter-btn${desktopFiltersOpen || activeFilterCount > 0 ? ' is-active' : ''}`}
                data-a3="audits-desktop-filter"
                aria-expanded={desktopFiltersOpen}
                onClick={() => setDesktopFiltersOpen((v) => !v)}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                <span>筛选</span>
                {activeFilterCount > 0 ? <span className="lg-mobile-filter-badge">{activeFilterCount}</span> : null}
              </button>
            </div>
            <span className="lg-audits-count">
              {ledgerLoading && data ? <InlineRefreshBadge label="正在更新审计记录" /> : null}
              {data ? `共 ${data.total} 条` : error ? '读取失败' : '加载中'}
            </span>
          </>
        )}
      </div>

      {viewMode === 'timeline' ? (
        <section className="lg-timeline-wrap" data-a3="audit-timeline">
          {timeline ? (
            <div className="lg-timeline-summary">
              <span>轨迹事件 <b>{timeline.summary.totalEvents}</b></span>
              <span>认证 <b>{timeline.summary.authCount}</b></span>
              <span>配置 <b>{timeline.summary.configCount}</b></span>
              <span>密钥 <b>{timeline.summary.keyCount}</b></span>
              <span>MCP <b>{timeline.summary.mcpCount}</b></span>
              <span>
                模型调用 <b>{timeline.summary.trafficRequests}</b> 次
                （失败 {timeline.summary.trafficFailed} · ${timeline.summary.trafficCostUsd.toFixed(4)}
                {timeline.summary.trafficCostCny > 0 ? ` / ¥${timeline.summary.trafficCostCny.toFixed(4)}` : ''}）
              </span>
            </div>
          ) : null}

          {timelineError ? (
            <div role="alert" className="lg-audits-empty">
              <span>{timelineError}</span>
              <Button size="sm" variant="ghost" onClick={() => setRefresh((v) => v + 1)}>重试</Button>
            </div>
          ) : timelineLoading && !timeline ? (
            <CardsSkeleton count={4} label="正在聚合用户全链路轨迹" />
          ) : timeline && timeline.items.length === 0 ? (
            <div className="lg-audits-empty">
              <span>选定时间范围内暂无行为记录</span>
            </div>
          ) : timeline ? (
            <ol className="lg-timeline-list">
              {timeline.items.map((entry) => (
                <li
                  key={entry.id}
                  className={`lg-timeline-item is-${entry.category}`}
                  data-a3="timeline-item"
                >
                  <span className={`lg-timeline-node is-${entry.success ? 'ok' : 'err'}`} aria-hidden="true" />
                  <div className="lg-timeline-card">
                    <div className="lg-timeline-head">
                      <div className="lg-timeline-title-row">
                        <Tag tone={entry.category === 'mcp' ? 'acc' : entry.category === 'key' ? 'warn' : undefined}>
                          {categoryLabel(entry.category)}
                        </Tag>
                        <strong>{entry.source === 'operation_audit' ? auditActionLabel(entry.action) : entry.title}</strong>
                        {entry.success ? (
                          <span className="a3-t3 a3-small">通过</span>
                        ) : (
                          <span className="a3-st a3-small">
                            <Dot tone="err" />
                            <span className="a3-err">失败</span>
                          </span>
                        )}
                        {entry.source === 'operation_audit' ? (
                          entry.chainStatus === 'tampered' ? (
                            <span className="a3-st a3-small" title={entry.entryHash || '校验异常'}>
                              <Dot tone="err" />
                              <span className="a3-err">校验异常</span>
                            </span>
                          ) : entry.chainStatus === 'pending' ? (
                            <span className="a3-st a3-small" title="待封印">
                              <Dot tone="warn" />
                              <span className="a3-warn">待封印</span>
                            </span>
                          ) : entry.chainSequence ? (
                            <span className="a3-mono a3-t3" title={entry.entryHash || '已封印'}>
                              #{entry.chainSequence} {formatHashShort(entry.entryHash)}
                            </span>
                          ) : (
                            <span className="a3-t3 a3-small">早期记录</span>
                          )
                        ) : null}
                      </div>
                      <time className="a3-mono a3-t3" dateTime={entry.timestamp}>{formatAuditTime(entry.timestamp)}</time>
                    </div>
                    <div className="lg-timeline-meta">
                      {entry.category === 'traffic' ? (
                        <>
                          <span>模型 {entry.model || '—'} · 供应方 {entry.platformName || '—'}</span>
                          <span>Token {entry.totalTokens ?? 0}</span>
                          {entry.representativeRequestId ? (
                            <Link className="a3-link is-accent" to={buildLogRequestHref(entry.representativeRequestId)}>
                              直达代表日志 <ArrowRight size={12} />
                            </Link>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <span>对象：{entry.targetName || entry.targetId || '—'}</span>
                          {entry.remoteIp ? <span className="a3-mono">来源地址 {entry.remoteIp}</span> : null}
                          {entry.reason ? <span className="a3-t2">{normalizeAuditNote(entry.reason)}</span> : null}
                          {entry.source === 'operation_audit' ? (
                            <button
                              type="button"
                              className="a3-link is-accent"
                              onClick={() => {
                                setSelectedItem(timelineToOperationItem(entry, timeline.actor));
                                setSelectedChain({
                                  id: entry.id,
                                  chainStatus: entry.chainStatus || 'legacy',
                                  chainVersion: entry.chainVersion,
                                  chainSequence: entry.chainSequence,
                                  prevEntryHash: entry.prevEntryHash,
                                  payloadDigest: entry.payloadDigest,
                                  entryHash: entry.entryHash,
                                  verified: entry.chainVerified,
                                  verificationNote: entry.chainStatus === 'sealed'
                                    ? '哈希链校验通过'
                                    : entry.chainStatus === 'tampered'
                                      ? '检测到篡改'
                                      : entry.chainStatus === 'pending'
                                        ? '待封印上链'
                                        : '早期记录（哈希链启用前写入）',
                                });
                              }}
                            >
                              查看详情与指纹
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          ) : null}
        </section>
      ) : (
        <>
          {desktopFiltersOpen ? (
            <div className="lg-audits-desktop-panel" data-a3="audits-desktop-filter-panel">
              <FilterSelect label="全部动作" value={action} options={data?.actions ?? []} format={auditActionLabel} onChange={setAction} />
              <FilterSelect label="全部对象" value={targetType} options={data?.targetTypes ?? []} format={auditTargetTypeLabel} onChange={setTargetType} />
              <FilterSelect label="全部操作者" value={actor} options={data?.actors ?? []} onChange={setActor} />
              <select aria-label="执行结果" value={success} onChange={(e) => setSuccess(e.target.value)} style={selectStyle}>
                <option value="">全部结果</option>
                <option value="true">通过</option>
                <option value="false">失败</option>
              </select>
              {activeFilterCount > 0 ? (
                <button type="button" className="a3-link a3-small" onClick={clearAllFilters}>
                  重置筛选
                </button>
              ) : null}
            </div>
          ) : null}

          {activeFilterCount > 0 ? (
            <div className="lg-audit-chips" data-a3="audits-active-chips">
              {activeFilters.map((f) => (
                <span key={f.key} className="lg-audit-chip">
                  <span>{f.label}：{f.valueText}</span>
                  <button type="button" aria-label={`移除${f.label}筛选`} onClick={f.clear}>
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              ))}
              <button type="button" className="a3-link a3-small" onClick={clearAllFilters}>
                清除全部
              </button>
            </div>
          ) : null}

          <MobileBottomSheet
            open={mobileFiltersOpen}
            onClose={() => setMobileFiltersOpen(false)}
            title="筛选操作审计"
            testid="audits-filter-sheet"
          >
            <div style={{ display: 'grid', gap: 10 }}>
              <FilterSelect label="全部动作" value={action} options={data?.actions ?? []} format={auditActionLabel} onChange={setAction} />
              <FilterSelect label="全部对象" value={targetType} options={data?.targetTypes ?? []} format={auditTargetTypeLabel} onChange={setTargetType} />
              <FilterSelect label="全部操作者" value={actor} options={data?.actors ?? []} onChange={setActor} />
              <select aria-label="手机端执行结果" value={success} onChange={(e) => setSuccess(e.target.value)} style={selectStyle}>
                <option value="">全部结果</option>
                <option value="true">通过</option>
                <option value="false">失败</option>
              </select>
              <select aria-label="手机端审计时间范围" value={sinceHours} onChange={(e) => setSinceHours(e.target.value)} style={selectStyle}>
                {SINCE_OPTIONS.map((x) => <option key={x.value || 'all'} value={x.value}>{x.label}</option>)}
              </select>
              <div style={{ display: 'flex', gap: 8, paddingTop: 4 }}>
                {activeFilterCount > 0 ? <Button variant="ghost" onClick={clearAllFilters}>清除筛选</Button> : null}
                <Button variant="primary" style={{ flex: 1 }} onClick={() => setMobileFiltersOpen(false)}>完成</Button>
              </div>
            </div>
          </MobileBottomSheet>

          {error ? (
            <div role="alert">{error} <Button variant="ghost" onClick={() => setRefresh((value) => value + 1)}>重新读取</Button></div>
          ) : !data ? (
            <TableSkeleton rows={8} columns={6} label="正在加载操作审计" />
          ) : data.items.length === 0 ? (
            <div className="lg-audits-empty">
              <span>
                {activeFilterCount > 0 || search.trim().length > 0
                  ? '当前筛选条件下暂无匹配的操作审计记录'
                  : includeSystem
                    ? '暂无匹配的操作审计记录'
                    : '当前范围内暂无人工与配置变更'}
              </span>
              {activeFilterCount > 0 || search.trim().length > 0 ? (
                <button type="button" className="a3-link is-accent" onClick={clearAllFilters}>清除筛选条件</button>
              ) : !includeSystem ? (
                <button type="button" className="a3-link is-accent" onClick={() => setIncludeSystem(true)}>
                  查看含系统巡检的全部记录
                </button>
              ) : null}
            </div>
          ) : (
            <div className="lg-audits-list-wrap" ref={ledgerListRef}>
              <table className="a3-table lg-audits-desktop">
                <colgroup>
                  <col style={{ width: '16%' }} />
                  <col style={{ width: '22%' }} />
                  <col style={{ width: '24%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '8%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>动作</th>
                    <th>影响对象</th>
                    <th>操作者</th>
                    <th>结果</th>
                    <th>哈希链</th>
                    <th className="a3-r">详情</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => {
                    const selected = selectedItem?.id === item.id;
                    const chain = chainMap[item.id];
                    const openRow = () => {
                      setSelectedItem(item);
                      setSelectedChain(chain ?? null);
                    };
                    return (
                      <tr
                        key={item.id}
                        className={`a3-row${selected ? ' is-open' : ''}`}
                        data-a3="audit-row"
                        tabIndex={0}
                        aria-expanded={selected}
                        onClick={openRow}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            openRow();
                          }
                        }}
                      >
                        <td className="a3-mono a3-t3" style={{ whiteSpace: 'nowrap' }}>{formatAuditTime(item.createdAt)}</td>
                        <td title={item.action || undefined}>
                          <div className="lg-audit-cell">
                            <strong>{auditActionLabel(item.action)}</strong>
                          </div>
                        </td>
                        <td title={item.targetName || item.targetId || undefined}>
                          <div className="lg-audit-cell">
                            <span>{item.targetName || item.targetId || '未记录对象'}</span>
                            <small>{auditTargetTypeLabel(item.targetType)}</small>
                          </div>
                        </td>
                        <td className="a3-t2" title={item.actorUsername || item.actorUserId || undefined}>
                          {item.actorUsername || item.actorUserId || '—'}
                        </td>
                        <td>
                          {item.success ? (
                            <span className="a3-t2">通过</span>
                          ) : (
                            <span className="a3-st">
                              <Dot tone="err" />
                              <span className="a3-err">失败</span>
                            </span>
                          )}
                        </td>
                        <td>
                          {renderLedgerChainCell(chain, chainLoading)}
                        </td>
                        <td className="a3-r" style={{ whiteSpace: 'nowrap' }}>
                          <button
                            type="button"
                            className={`a3-link${selected ? ' is-accent' : ''}`}
                            data-a3="audit-open-detail"
                            onClick={(e) => {
                              e.stopPropagation();
                              openRow();
                            }}
                          >
                            详情
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              <div className="lg-audits-mobile">
                {data.items.map((item) => {
                  const chain = chainMap[item.id];
                  return (
                    <article key={item.id} onClick={() => { setSelectedItem(item); setSelectedChain(chain ?? null); }}>
                      <div className="lg-audit-mobile-heading">
                        <strong>{auditActionLabel(item.action)}</strong>
                        {item.success ? (
                          <span className="a3-t2 a3-small">通过</span>
                        ) : (
                          <span className="a3-st a3-small">
                            <Dot tone="err" />
                            <span className="a3-err">失败</span>
                          </span>
                        )}
                      </div>
                      <div>{item.targetName || item.targetId || auditTargetTypeLabel(item.targetType)}</div>
                      <div className="lg-audit-mobile-meta">
                        {renderLedgerChainCell(chain, chainLoading)}
                        <span> · {item.actorUsername || item.actorUserId || '系统'} · {formatAuditTime(item.createdAt)}</span>
                      </div>
                      <button type="button" onClick={(e) => { e.stopPropagation(); setSelectedItem(item); setSelectedChain(chain ?? null); }}>
                        查看变更详情
                      </button>
                    </article>
                  );
                })}
              </div>
              <div className="lg-audits-scroll-footer" ref={ledgerSentinelRef} data-a3="audits-scroll-footer">
                {loadingMore ? (
                  <span>正在加载更多审计记录…</span>
                ) : loadMoreError ? (
                  <span>
                    {loadMoreError}{' '}
                    <button type="button" className="a3-inline-act" onClick={() => void loadMoreLedger()}>重试</button>
                  </span>
                ) : hasMoreLedger ? (
                  <span>
                    已加载 {data.items.length} / {data.total} 条 · 下滑自动加载{' '}
                    <button type="button" className="a3-inline-act" onClick={() => void loadMoreLedger()}>立即加载</button>
                  </span>
                ) : (
                  <span>已加载全部 {data.total} 条审计记录</span>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {selectedItem ? (
        <AuditDetailDrawer
          item={selectedItem}
          chainInfo={selectedChain ?? chainMap[selectedItem.id] ?? null}
          chainLoading={!selectedChain && !chainMap[selectedItem.id] && chainLoading}
          onClose={() => { setSelectedItem(null); setSelectedChain(null); }}
          onFilterAction={(v) => { setViewMode('ledger'); setAction(v); }}
          onFilterTargetType={(v) => { setViewMode('ledger'); setTargetType(v); }}
          onFilterActor={(v) => { setViewMode('ledger'); setActor(v); }}
          onFilterSuccess={(v) => { setViewMode('ledger'); setSuccess(v); }}
        />
      ) : null}
    </div>
  );
}

function FilterSelect({
  label,
  value,
  options,
  format,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  format?: (v: string) => string;
  onChange: (value: string) => void;
}) {
  const mergedOptions = value && !options.includes(value) ? [value, ...options] : options;
  const labelCounts = new Map<string, number>();
  if (format) {
    for (const x of mergedOptions) {
      const text = format(x);
      labelCounts.set(text, (labelCounts.get(text) ?? 0) + 1);
    }
  }
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} style={selectStyle}>
      <option value="">{label}</option>
      {mergedOptions.map((x) => {
        const text = format ? format(x) : x;
        const display = format && (labelCounts.get(text) ?? 0) > 1 && text !== x ? `${text} (${x})` : text;
        return <option key={x} value={x}>{display}</option>;
      })}
    </select>
  );
}

const selectStyle: React.CSSProperties = TOOLBAR_CONTROL;
