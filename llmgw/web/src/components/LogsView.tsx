// OpenRouter 风格日志主体：同一字号体系、可比较的完整列、3 个真实数据视图和独立详情页。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { History, RefreshCw, ChartNoAxesCombined, Search, SlidersHorizontal, ScanSearch, X } from 'lucide-react';
import { getLogs, getLogsMeta, getLogsSessions, getLogsSummary, getLogsTimeseries, getStoredTenant } from '@/lib/api';
import type { LlmLogListItem, LogsSummaryData, SessionItem, TimeseriesPoint } from '@/lib/types';
import { Button, Card, Chip, SectionLoader, Spinner, TabBar } from './ui';
import { LogTaskRow } from './LogTaskRow';
import { MiniBarChart } from './MiniBarChart';
import { GenerationDetailsDrawer } from './GenerationDetailsDrawer';
import { AppEntityIcon, ModelEntityIcon, ProviderEntityIcon } from './LogEntityIcon';
import { LogEntityHoverCard } from './LogEntityHoverCard';
import { LogTableSettings } from './LogTableSettings';
import { ConsumptionAlertsPanel } from './ConsumptionAlertsPanel';
import './LogsView.css';
import './a3/proactive.css';
import {
  mergeTopLogRows,
  readCachedLogsMeta,
  readLiveLogCache,
  readLogListResume,
  saveCachedLogsMeta,
  saveLiveLogCache,
  saveLogListResume,
} from '@/lib/logListResume';
import {
  buildLogsMetaCacheKey,
  buildLogsSessionsCacheKey,
  readViewCache,
  writeViewCache,
} from '@/lib/viewCache';
import { buildLogTraceHref, withLogTaskContext, type LogTaskContext, LOG_FILTER_KEYS } from '@/lib/logNavigation';
import {
  DASH,
  formatModelFallback,
  LOGS_SUBTABS,
  type LogsSubTab,
  TIME_RANGE_PRESETS,
  rangeFromPreset,
  GENERATIONS_COLUMNS,
  UPSTREAM_COLUMNS,
  SESSIONS_COLUMNS,
  type ColumnDef,
  type LogTablePreferences,
  type LogViewportTier,
  defaultLogTablePreferences,
  normalizeLogTablePreferences,
  resolveLogTableColumns,
  effectiveLogTablePreferences,
  applyResponsiveLogTablePreferenceChange,
  computeLogsFilterPanelPosition,
  LOG_TABLE_DENSITIES,
  fmtShortTime,
  fmtDate,
  fmtMs,
  fmtCompact,
  fmtCost,
  costKindBadgeLabel,
  spendEvidence,
  costKindLabel,
  appDisplayName,
  gatewayRejection,
  statusBadgeStyle,
  shortModelName,
  upstreamModelName,
  requestModelQuery,
  userLabel,
  deriveLifecycle,
  getProtocolMeta,
  requestPurposeLabel,
} from '@/lib/logsHelpers';
import { diagnoseFailure } from '@/lib/failureDiagnosis';

const PAGE_SIZE = 30;
// v5：供应商列与模型图标合并展示（默认省略独立供应商列，齿轮设置仍可恢复）+ 收紧状态列并右对齐消除右侧留白。
const TABLE_PREFERENCES_KEY = 'llmgw.logs.table-preferences.v5';

function readLogViewportTier(): LogViewportTier {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'wide';
  if (window.matchMedia('(max-width: 680px)').matches) return 'narrow';
  if (window.matchMedia('(max-width: 980px)').matches) return 'tight';
  if (window.matchMedia('(max-width: 1240px)').matches) return 'compact';
  return 'wide';
}

function initialTablePreferences(): Record<LogsSubTab, LogTablePreferences> {
  const defaults = {
    generations: defaultLogTablePreferences(GENERATIONS_COLUMNS),
    upstream: defaultLogTablePreferences(UPSTREAM_COLUMNS),
    sessions: defaultLogTablePreferences(SESSIONS_COLUMNS),
  };
  if (typeof window === 'undefined') return defaults;
  try {
    const saved = JSON.parse(window.localStorage.getItem(TABLE_PREFERENCES_KEY) || '{}') as Partial<Record<LogsSubTab, LogTablePreferences>>;
    return {
      generations: normalizeLogTablePreferences(GENERATIONS_COLUMNS, saved.generations),
      upstream: normalizeLogTablePreferences(UPSTREAM_COLUMNS, saved.upstream),
      sessions: normalizeLogTablePreferences(SESSIONS_COLUMNS, saved.sessions),
    };
  } catch {
    return defaults;
  }
}

// 网关传输通道（GatewayTransport）chip：这次调用走跨进程 HTTP / 管理探测 / 直连。
// MAP 已固定经 HTTP 调用 serving；inproc 只会出现在切流前的历史日志里，保留标签便于回看。
// 其它历史取值走下面的兜底，原样显示。历史日志为 null → 不显示 chip。
const TRANSPORT_META: Record<string, { label: string; color: string; bg: string }> = {
  inproc: { label: 'inproc', color: 'var(--text-muted)', bg: 'var(--bg-elevated)' },
  http: { label: 'http', color: 'var(--accent)', bg: 'var(--accent-soft)' },
  'admin-probe': { label: 'admin-probe', color: '#6e7681', bg: 'rgba(110,118,129,0.14)' },
  direct: { label: 'direct', color: '#f85149', bg: 'rgba(248,81,73,0.14)' },
};

const OPERATION_META: Record<string, { label: string; color: string; bg: string }> = {
  invoke: { label: '调用', color: 'var(--accent)', bg: 'var(--accent-soft)' },
  submit: { label: '任务提交', color: 'var(--ok)', bg: 'var(--ok-bg)' },
  status: { label: '状态查询', color: 'var(--text-secondary)', bg: 'var(--bg-elevated)' },
  download: { label: '结果下载', color: 'var(--info)', bg: 'var(--info-bg)' },
  cancel: { label: '取消任务', color: 'var(--err)', bg: 'var(--err-bg)' },
  probe: { label: '健康探测', color: 'var(--text-muted)', bg: 'var(--bg-elevated)' },
};
function getOperationMeta(operation?: string | null) {
  if (!operation) return { label: '调用', color: 'var(--text-secondary)', bg: 'var(--bg-elevated)' };
  return OPERATION_META[operation.toLowerCase()] ?? { label: operation, color: 'var(--text-secondary)', bg: 'var(--bg-elevated)' };
}
function getTransportMeta(t?: string | null) {
  if (!t) return null;
  return TRANSPORT_META[t.toLowerCase()] ?? { label: t, color: 'var(--text-secondary)', bg: 'var(--bg-elevated)' };
}

function isImageGeneration(item: LlmLogListItem) {
  const requestType = item.requestType?.toLowerCase() ?? '';
  const model = item.model?.toLowerCase() ?? '';
  return requestType === 'generation'
    || requestType === 'image'
    || requestType === 'image-gen'
    || /(image|imagen|dall-e|banana|flux|sdxl)/.test(model);
}

function formatInputUsage(item: LlmLogListItem) {
  if (item.inputTokens != null) return `${fmtCompact(item.inputTokens)} tok`;
  return DASH;
}

function formatOutputUsage(item: LlmLogListItem) {
  if (isImageGeneration(item) && item.imageSuccessCount != null)
    return `${item.imageSuccessCount} ${item.imageSuccessCount === 1 ? 'image' : 'images'}`;
  if (item.outputTokens != null) return `${fmtCompact(item.outputTokens)} tok`;
  return DASH;
}

function recordedCostAmount(it: LlmLogListItem) {
  return it.providerReportedCost != null
    ? fmtCost(it.providerReportedCost, it.providerCostCurrency)
    : it.estimatedCost != null
      ? fmtCost(it.estimatedCost, it.estimatedCostCurrency)
      : null;
}

function formatThroughput(item: LlmLogListItem) {
  if (isImageGeneration(item) && item.imageSuccessCount != null && item.imageSuccessCount > 0 && item.durationMs && item.durationMs > 0) {
    const secondsPerImage = Math.round((item.durationMs / item.imageSuccessCount) / 100) / 10;
    return `${secondsPerImage}s/image`;
  }
  if (item.outputTokens != null && item.durationMs && item.durationMs > 0) {
    const tokensPerSecond = Math.round((item.outputTokens / item.durationMs) * 1000 * 10) / 10;
    return `${tokensPerSecond} tok/s`;
  }
  return DASH;
}

function RequestModelCell({ item, context }: { item: LlmLogListItem; context: LogTaskContext }) {
  const model = upstreamModelName(item);
  if (!model) return <span title="未记录上游型号">{DASH}</span>;
  const protocol = getProtocolMeta(item.protocol)?.label || item.protocol;
  const transport = getTransportMeta(item.transport)?.label;
  const isGatewayAuth = item.provider === 'gateway-auth';
  const providerName = isGatewayAuth
    ? '网关拦截'
    : (item.platformName || item.provider || '');
  const exchange = isExchangeProvider(item);
  return (
    <span className="lg-log-model-combo">
      {providerName && !isGatewayAuth ? (
        <LogEntityHoverCard
          href={providerDetailsHref(item, { ...context, selectedLogId: item.id })}
          label={providerName}
          subtitle={[exchange ? 'Exchange' : item.protocol || 'Provider', item.transport].filter(Boolean).join(' · ')}
          description={exchange
            ? '进入详情可查看 adapter、目标接口、认证边界与模型映射。'
            : '进入详情可查看连接方式、托管模型、并发与最近请求。'}
          actionLabel={exchange ? '查看 Exchange' : '查看 Provider'}
          icon={<ProviderEntityIcon provider={providerName} size="lg" />}
        >
          <span className="lg-log-provider-badge" title={`供应商：${providerName}`}>
            <ModelEntityIcon model={model} />
          </span>
        </LogEntityHoverCard>
      ) : (
        <ModelEntityIcon model={model} />
      )}
      <LogEntityHoverCard
        href={withLogTaskContext('/models/view', requestModelQuery(model, item), { ...context, selectedLogId: item.id })}
        label={model}
        subtitle={[providerName || '上游模型', protocol, transport].filter(Boolean).join(' · ')}
        description="查看供应方、价格、路由和最近请求。"
        actionLabel="查看模型"
        icon={<ModelEntityIcon model={model} size="lg" />}
      >
        <span className="lg-log-entity" title={model}>
          <span className="lg-truncate lg-log-model-name">{shortModelName(model)}</span>
          {exchange ? <span className="lg-log-purpose-tag">Exchange</span> : null}
        </span>
      </LogEntityHoverCard>
    </span>
  );
}

function isExchangeProvider(item: Pick<LlmLogListItem, 'platformName' | 'provider'>) {
  return /^exchange\s*:/i.test((item.platformName || item.provider || '').trim());
}

function providerDetailsHref(item: Pick<LlmLogListItem, 'platformId' | 'platformName' | 'provider'>, context: LogTaskContext = {}) {
  const query = new URLSearchParams();
  if (item.platformId?.startsWith('user-key:')) return `/logs?serviceKeyId=${encodeURIComponent(item.platformId)}&clientCode=cds-user-key`;
  if (isExchangeProvider(item)) {
    if (item.platformId) query.set('exchangeId', item.platformId);
    if (item.platformName || item.provider) query.set('name', item.platformName || item.provider);
    return `/exchanges?${query.toString()}`;
  }
  if (item.platformId) query.set('id', item.platformId);
  if (item.platformName || item.provider) query.set('name', item.platformName || item.provider);
  return withLogTaskContext('/platforms/view', query, context);
}

function appDetailsHref(code: string, requestType?: string | null, context: LogTaskContext = {}) {
  const query = new URLSearchParams({ code });
  if (requestType) query.set('requestType', requestType);
  return withLogTaskContext('/app-callers/view', query, context);
}


function LogRowTime({ item, withResult }: { item: LlmLogListItem; withResult: boolean }) {
  const result = deriveLifecycle(item);
  return <span style={{ color: 'var(--log-text-muted)', whiteSpace: 'nowrap' }} title={fmtDate(item.startedAt)}>{fmtShortTime(item.startedAt)}{withResult ? <span className="lg-log-time-result" style={{ color: item.status === 'failed' ? 'var(--err)' : 'var(--text-secondary)' }}>{gatewayRejection(item)?.label ?? (item.status ? result.label : '结果未记录')}{item.statusCode != null ? ` · HTTP ${item.statusCode}` : ''}</span> : null}</span>;
}

const alignOf = (a?: ColumnDef['align']): CSSProperties['textAlign'] => (a === 'right' ? 'right' : a === 'center' ? 'center' : 'left');

/** 列宽下限：minmax(Npx, …) 取 N，纯 px 取本身，fr/auto 给一个保守值。 */
function columnMinWidth(width: string): number {
  const minmax = /minmax\(\s*([\d.]+)px/.exec(width);
  if (minmax) return Number(minmax[1]);
  const px = /^([\d.]+)px$/.exec(width.trim());
  if (px) return Number(px[1]);
  return 96;
}

function ColumnHelpButton({
  label,
  tip,
  icon = '?',
}: {
  label: string;
  tip: string;
  icon?: 'i' | '?';
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 12 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const updatePos = useCallback(() => {
    const el = btnRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = Math.min(312, Math.max(200, vw - 24));
    const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, vw - width - 12));
    const estimatedHeight = 128;
    const top = rect.bottom + 8 + estimatedHeight > vh && rect.top > estimatedHeight + 16
      ? Math.max(12, rect.top - estimatedHeight - 8)
      : rect.bottom + 8;
    setPos({ top, left });
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePos();
    const onPointerDown = (e: PointerEvent | MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    const onViewportChange = () => updatePos();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, updatePos]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`lg-log-column-info is-clickable${open ? ' is-open' : ''}`}
        data-tip-icon={icon}
        data-a3="column-help-trigger"
        aria-label={`${label}说明`}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={tip}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
      >
        {icon}
      </button>
      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popRef}
              role="dialog"
              aria-label={`${label}口径说明`}
              className="lg-log-column-popover"
              data-a3="column-help-popover"
              style={{ top: pos.top, left: pos.left }}
              onClick={(e) => e.stopPropagation()}
            >
              <strong>{label}口径说明</strong>
              <p>{tip}</p>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/**
 * 日志表格。
 *
 * **必须定义在模块作用域**，不能像原来那样写在 LogsView 函数体里：
 * 内联声明会让组件类型每次渲染都变，React 认成另一个组件，整棵子树卸载重挂。
 * 实测后果是 `.lg-log-table-body` 的 DOM 节点被换掉、scrollTop 从 200 归零——
 * 也就是说滚到一半时任何一次状态变化都会把用户弹回顶部（分页时代不明显，
 * 因为一页只有 30 行；改成瀑布加载后这会直接变成「越滚越回弹 + 反复触底加载」）。
 *
 * 瀑布加载的接线：底部放一个哨兵，用 IntersectionObserver 以滚动容器为 root 观察它，
 * 进入视野就 onLoadMore。哨兵之外**另有一个常驻的「加载更多」按钮**（见 LogTableFooter）,
 * 因为 observer 在键盘操作、reduce-motion、极短列表等场景下不一定会触发——
 * 自动加载是快捷方式，不是唯一入口。
 */
export function LogTable<T>({
  tableKey, columns, items, rowKey, onRow, render, renderGroup, rowTone, empty,
  preferences, onPreferencesChange, settingsOpen, onSettingsOpenChange, settingsTab, onSettingsTabChange,
  isNarrowViewport, viewportTier = 'wide', hasMore, loadingMore, onLoadMore, paused, autoLoad = true,
}: {
  tableKey: LogsSubTab;
  columns: ColumnDef[];
  items: T[];
  rowKey: (t: T, idx: number) => string;
  renderGroup?: (t: T, height: number, columns: ColumnDef[], gridCols: string) => ReactNode;
  onRow?: (t: T) => void;
  render: (col: ColumnDef, t: T) => ReactNode;
  rowTone?: (t: T) => 'error' | 'running' | null;
  empty: ReactNode;
  preferences: LogTablePreferences;
  onPreferencesChange: (value: LogTablePreferences) => void;
  settingsOpen: boolean;
  onSettingsOpenChange: (open: boolean) => void;
  settingsTab: 'columns' | 'density';
  onSettingsTabChange: (tab: 'columns' | 'density') => void;
  isNarrowViewport: boolean;
  viewportTier?: LogViewportTier;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  /** 上一次续取失败：暂停哨兵自动加载，改由用户点「重试」。 */
  paused: boolean;
  /**
   * 是否允许触底自动续取。默认允许；会话视图显式关掉——
   * `/logs/sessions` 是先把时间窗内**全部**日志物化再在内存里按 SessionId 分组、
   * 最后才 Skip/Take（console-api/Program.cs 的会话聚合），每翻一页都要重跑一遍全扫描。
   * 自动续取会把「用户偶尔翻一页」变成「滚一下就连打好几页」，开销近似二次放大。
   * 该端点改成聚合层分页之前，这一档保持手动：按钮还在，只是不自动打。
   */
  autoLoad?: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // onLoadMore 每次渲染都是新函数；放进 ref 就不必因为它重建 observer，
  // 否则每次 setState 都会断开重连，触底那一刻正好可能观察不到。
  const loadMoreRef = useRef(onLoadMore);
  loadMoreRef.current = onLoadMore;

  useEffect(() => {
    const body = bodyRef.current;
    const target = sentinelRef.current;
    // paused 时不装 observer：续取失败后哨兵通常还压在视野里，
    // 继续观察就是对着一个正在报错的接口无限重打。
    if (!body || !target || !hasMore || loadingMore || paused || !autoLoad) return;
    // root 必须是**真的在裁剪**的那个盒子。
    // 桌面态表体自己是滚动容器；但 ≤680px 的断点把它改成了
    // `overflow: visible !important`（表格整体交给页面滚），此时再拿它当 root，
    // 哨兵永远落在 root 的盒子里 —— 实测「只打开页面什么都不做，6 秒内发了 23 个请求、
    // 拉了 690 行」，大租户等于一进 Logs 就把整个结果集拖下来。
    // 拿不到裁剪盒就退回视口（root: null），那才是移动端真正决定「看没看到底」的东西。
    const clips = (el: HTMLElement) => {
      const overflowY = getComputedStyle(el).overflowY;
      return overflowY === 'auto' || overflowY === 'scroll';
    };
    const root = clips(body) ? body : null;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMoreRef.current();
    }, { root, rootMargin: '240px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
    // isNarrowViewport 进依赖：跨过 680px 断点时表体的 overflow 会翻转，
    // observer 必须按新的 root 重建，否则会一直用旧断点算出来的那个。
  }, [hasMore, loadingMore, paused, autoLoad, isNarrowViewport]);

  // 按实际视口档位默认收起低优先次级列（输入/输出、中宽档下的供应商/速度），
  // 同时允许用户在齿轮设置中显式重新勾选；表头与设置面板共用同一份 effectivePreferences。
  const effectiveTier: LogViewportTier = isNarrowViewport ? 'narrow' : viewportTier;
  const [tierRevealedKeys, setTierRevealedKeys] = useState<string[]>([]);
  useEffect(() => {
    setTierRevealedKeys([]);
  }, [tableKey]);

  const effectivePreferences = useMemo(
    () => effectiveLogTablePreferences(preferences, tableKey, effectiveTier, tierRevealedKeys),
    [preferences, tableKey, effectiveTier, tierRevealedKeys],
  );

  const handleSettingsChange = useCallback((nextFromSettings: LogTablePreferences) => {
    const applied = applyResponsiveLogTablePreferenceChange(
      columns,
      preferences,
      effectivePreferences,
      nextFromSettings,
      tableKey,
      effectiveTier,
      tierRevealedKeys,
    );
    setTierRevealedKeys(applied.tierRevealedKeys);
    onPreferencesChange(applied.persisted);
  }, [columns, preferences, effectivePreferences, tableKey, effectiveTier, tierRevealedKeys, onPreferencesChange]);

  const handleSettingsReset = useCallback(() => {
    setTierRevealedKeys([]);
    onPreferencesChange(defaultLogTablePreferences(columns));
  }, [columns, onPreferencesChange]);

  const visibleColumns = resolveLogTableColumns(columns, effectivePreferences)
    .map(column => {
      if (effectiveTier === 'narrow' && tableKey !== 'sessions' && column.key === 'date') {
        return { ...column, label: '时间与结果', width: 'minmax(112px, 1.25fr)' };
      }
      if (effectiveTier === 'narrow' && tableKey === 'generations') {
        if (column.key === 'app') return { ...column, width: 'minmax(110px, 1.6fr)' };
        if (column.key === 'model') return { ...column, width: 'minmax(98px, 1.4fr)' };
        if (column.key === 'cost') return { ...column, width: 'minmax(84px, 0.95fr)' };
      }
      if (effectiveTier === 'tight' && tableKey === 'generations') {
        if (column.key === 'app') return { ...column, width: 'minmax(118px, 1.8fr)' };
        if (column.key === 'model') return { ...column, width: 'minmax(108px, 1.5fr)' };
        if (column.key === 'status') return { ...column, width: 'minmax(96px, 1.1fr)' };
      }
      if (effectiveTier === 'compact' && tableKey === 'generations') {
        if (column.key === 'app') return { ...column, width: 'minmax(136px, 1.9fr)' };
        if (column.key === 'model') return { ...column, width: 'minmax(118px, 1.5fr)' };
      }
      return column;
    });
  const gridCols = `${visibleColumns.map((column) => column.width).join(' ')} 42px`;
  // 下限始终严格等于当前可见列下限之和 + 列间隙 + 末尾 42px 齿轮槽位 + 左右内边距，
  // 绝不人为压低至轨道总宽以下，确保窄屏与手动加回列时网格轨道与 sticky 齿轮都不互相压盖。
  const dataColumnCount = visibleColumns.length;
  const tableMinWidth = visibleColumns.reduce((sum, column) => sum + columnMinWidth(column.width), 0)
    + dataColumnCount * 12 // 数据列及末尾齿轮之间的 column-gap
    + 42 // 末尾列设置齿轮独占槽位
    + 32; // 左右内边距
  const selectedAnchor = new URLSearchParams(useLocation().search).get('anchor');
  const rowHeight = LOG_TABLE_DENSITIES.find((density) => density.key === preferences.density)?.rowHeight ?? 46;

  return (
    <div className="lg-log-table-scroll" data-empty={items.length === 0 || undefined}>
      <div className="lg-log-table" data-density={preferences.density} style={{ height: '100%', display: 'flex', flexDirection: 'column', minWidth: tableMinWidth || undefined }}>
        <div
          className="lg-log-table-head"
          style={{
            display: 'grid',
            minHeight: 42,
            flexShrink: 0,
            gridTemplateColumns: gridCols,
          }}
        >
          {visibleColumns.map((c) => (
            <div
              key={c.key}
              title={c.tipIcon === '?' ? undefined : c.tip}
              style={{ textAlign: alignOf(c.align), cursor: c.tip && c.tipIcon !== '?' ? 'help' : undefined }}
            >
              {c.label}
              {c.tip ? (
                c.tipIcon === '?' ? (
                  <ColumnHelpButton label={c.label} tip={c.tip} icon={c.tipIcon} />
                ) : (
                  <span className="lg-log-column-info" data-tip-icon={c.tipIcon ?? 'i'} aria-hidden="true">
                    {c.tipIcon ?? 'i'}
                  </span>
                )
              ) : null}
            </div>
          ))}
          <LogTableSettings
            columns={columns}
            preferences={effectivePreferences}
            onChange={handleSettingsChange}
            onReset={handleSettingsReset}
            open={settingsOpen}
            onOpenChange={onSettingsOpenChange}
            tab={settingsTab}
            onTabChange={onSettingsTabChange}
          />
        </div>
        <div ref={bodyRef} className="lg-log-table-body" style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
          {items.length === 0
            ? empty
            : items.map((t, idx) => renderGroup?.(t, rowHeight, visibleColumns, gridCols) ?? (
                <div
                  key={rowKey(t, idx)}
                  data-log-row-id={rowKey(t, idx)}
                  aria-current={selectedAnchor === rowKey(t, idx) ? 'true' : undefined}
                  onClick={onRow ? () => onRow(t) : undefined}
                  onKeyDown={onRow ? (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onRow(t);
                    }
                  } : undefined}
                  role={onRow ? 'button' : undefined}
                  tabIndex={onRow ? 0 : undefined}
                  className={[
                    'lg-log-table-row',
                    onRow ? 'lg-row-clickable' : '',
                    rowTone?.(t) ? `is-${rowTone(t)}` : '',
                  ].filter(Boolean).join(' ')}
                  style={{
                    display: 'grid',
                    minHeight: rowHeight,
                    alignItems: 'center',
                    cursor: onRow ? 'pointer' : 'default',
                    gridTemplateColumns: gridCols,
                  }}
                >
                  {visibleColumns.map((c) => (
                    <div key={c.key} data-column={c.key} style={{ minWidth: 0, textAlign: alignOf(c.align) }}>
                      {render(c, t)}
                    </div>
                  ))}
                  <span aria-hidden="true" />
                </div>
              ))}
          {/* 触底提示条。禁止只放一个静止的「加载中…」——这里给的是三行骨架，
              让「还在往下取」这件事在屏幕上持续有形（CLAUDE.md 规则 6）。 */}
          {loadingMore ? (
            <div className="lg-log-loading-more" role="status" aria-live="polite">
              <span className="lg-log-skeleton-row" />
              <span className="lg-log-skeleton-row" />
              <span className="lg-log-skeleton-row" />
              <span className="lg-log-loading-more-text">正在加载更多…</span>
            </div>
          ) : null}
          {hasMore && !paused && autoLoad ? <div ref={sentinelRef} style={{ height: 1 }} aria-hidden="true" /> : null}
        </div>
      </div>
    </div>
  );
}

/**
 * 表尾：加载进度 + 手动「加载更多」。
 * 常驻在滚动区之外，所以它同时承担两件事——告诉用户「已加载多少 / 还有没有」，
 * 以及给键盘用户和 observer 没触发时留一条确定能用的路。
 */
function LogTableFooter({ loaded, total, hasMore, busy, error, onLoadMore, onRetry }: {
  loaded: number; total: number; hasMore: boolean; busy: boolean;
  error: string | null; onLoadMore: () => void; onRetry: () => void;
}) {
  return (
    <div className="lg-log-table-footer">
      {error ? (
        // 续取失败必须说清「失败了 + 下一步」。不能只是停住不动——
        // 用户看到的会是「滚到底就再也没有了」，把一次可重试的失败误读成数据到头了。
        <span className="lg-log-footer-error" role="alert">已加载 {loaded} 条，继续加载失败：{error}</span>
      ) : (
        <span>
          {total > 0 ? `已加载 ${loaded} / 共 ${total} 条` : `共 ${loaded} 条`}
          {!hasMore && loaded > 0 ? ' · 已全部加载' : ''}
        </span>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        {error ? (
          <Button variant="ghost" size="sm" disabled={busy} onClick={onRetry}>
            {busy ? <Spinner size={14} /> : null}
            {busy ? '重试中' : '重试'}
          </Button>
        ) : hasMore ? (
          <Button variant="ghost" size="sm" disabled={busy} onClick={onLoadMore}>
            {busy ? <Spinner size={14} /> : null}
            {busy ? '加载中' : '加载更多'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function LogsView() {
  const location = useLocation();
  const navigate = useNavigate();
  const query = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const updateQuery = (key: string, value: string) => {
    const next = new URLSearchParams(location.search);
    if (value) next.set(key, value); else next.delete(key);
    if (key === 'requestId' || key === 'view') next.delete('alertId');
    next.delete('transaction'); next.delete('anchor'); next.delete('openRequest');
    if (next.get('liveList') === '1') {
      for (const key of ['from', 'to', 'liveList']) next.delete(key);
    }
    navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
  };
  const subtab: LogsSubTab = query.get('view') === 'physical' ? 'upstream' : query.get('view') === 'sessions' ? 'sessions' : 'generations';
  const setSubtab = (value: LogsSubTab) => {
    if (value !== subtab) updateQuery('view', value === 'upstream' ? 'physical' : value === 'sessions' ? 'sessions' : '');
  };
  const [trendOpen, setTrendOpen] = useState(false);
  const presetKey = ['1d', '7d', '30d'].includes(query.get('range') || '') ? query.get('range')! : '30d';
  const [refreshToken, setRefreshToken] = useState(0);
  const setPresetKey = (value: string) => {
    const next = new URLSearchParams(location.search);
    next.set('range', value);
    for (const key of ['from', 'to', 'liveList', 'transaction', 'anchor', 'openRequest']) next.delete(key);
    setRefreshToken(Date.now());
    navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
  };
  const filterModel = query.get('model') || '';
  const setFilterModel = (value: string) => updateQuery('model', value);
  const filterStatus = query.get('status') || '';
  const setFilterStatus = (value: string) => updateQuery('status', value);
  const filterProvider = query.get('provider') || '';
  const setFilterProvider = (value: string) => updateQuery('provider', value);
  const filterAppCaller = query.get('appCallerCode') || '';
  const setFilterAppCaller = (value: string) => updateQuery('appCallerCode', value);
  const filterTransport = query.get('transport') || '';
  const setFilterTransport = (value: string) => updateQuery('transport', value);
  const filterRequestType = query.get('requestType') || '';
  const setFilterRequestType = (value: string) => updateQuery('requestType', value);
  const filterOperation = query.get('operation') || '';
  const setFilterOperation = (value: string) => updateQuery('operation', value);
  const filterSourceSystem = query.get('sourceSystem') || '';
  const setFilterSourceSystem = (value: string) => updateQuery('sourceSystem', value);
  const filterIngressProtocol = query.get('ingressProtocol') || '';
  const setFilterIngressProtocol = (value: string) => updateQuery('ingressProtocol', value);
  const filterModelPolicy = query.get('modelPolicy') || '';
  const setFilterModelPolicy = (value: string) => updateQuery('modelPolicy', value);
  const filterReleaseCommit = query.get('releaseCommit') || '';
  const setFilterReleaseCommit = (value: string) => updateQuery('releaseCommit', value);
  const filterRunId = query.get('runId') || '';
  const setFilterRunId = (value: string) => updateQuery('runId', value);
  const filterRequestId = query.get('requestId') || '';
  const setFilterRequestId = (value: string) => updateQuery('requestId', value);
  const filterSessionId = query.get('sessionId') || '';
  const setFilterSessionId = (value: string) => updateQuery('sessionId', value);
  const filterModelPoolId = query.get('modelPoolId') || '';
  const setFilterModelPoolId = (value: string) => updateQuery('modelPoolId', value);
  const filterServiceKeyId = query.get('serviceKeyId') || '';
  const setFilterServiceKeyId = (value: string) => updateQuery('serviceKeyId', value);
  const filterClientCode = query.get('clientCode') || '';
  const setFilterClientCode = (value: string) => updateQuery('clientCode', value);
  const filterEnvironment = query.get('environment') || '';
  const setFilterEnvironment = (value: string) => updateQuery('environment', value);
  const filterPlatformId = query.get('platformId') || '';
  const setFilterPlatformId = (value: string) => updateQuery('platformId', value);
  const filterPurpose = query.get('purpose') || '';
  const setFilterPurpose = (value: string) => updateQuery('purpose', value);
  const [requestIdDraft, setRequestIdDraft] = useState(filterRequestId);
  useEffect(() => setRequestIdDraft(filterRequestId), [filterRequestId]);
  const groupTasks = query.get('group') !== 'none';
  const setGroupTasks = (value: boolean) => updateQuery('group', value ? '' : 'none');
  const [taskNavigation, setTaskNavigation] = useState<string[]>([]);

  const rawStoredTenant = typeof getStoredTenant === 'function' ? (getStoredTenant() as unknown) : null;
  const tenantScope = rawStoredTenant && typeof (rawStoredTenant as { id?: unknown }).id === 'string'
    ? (rawStoredTenant as { id: string }).id
    : 'default';

  const [meta, setMeta] = useState<{
    models: string[];
    statuses: string[];
    providers: string[];
    appCallers: string[];
    transports: string[];
    requestTypes: string[];
    operations: string[];
    sourceSystems: string[];
    ingressProtocols: string[];
    modelPolicies: string[];
    serviceKeyIds: string[];
    clientCodes: string[];
    environments: string[];
  }>(() => {
    const cached = readCachedLogsMeta(tenantScope);
    return {
      models: cached?.models ?? [],
      statuses: cached?.statuses ?? [],
      providers: cached?.providers ?? [],
      appCallers: cached?.appCallers ?? [],
      transports: cached?.transports ?? [],
      requestTypes: cached?.requestTypes ?? [],
      operations: cached?.operations ?? [],
      sourceSystems: cached?.sourceSystems ?? [],
      ingressProtocols: cached?.ingressProtocols ?? [],
      modelPolicies: cached?.modelPolicies ?? [],
      serviceKeyIds: cached?.serviceKeyIds ?? [],
      clientCodes: cached?.clientCodes ?? [],
      environments: cached?.environments ?? [],
    };
  });
  const [metaError, setMetaError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  const selectedLogId = query.get('transaction');
  const anchorId = query.get('anchor');
  const fixedFrom = query.get('from');
  const fixedTo = query.get('to');
  const fixedRange = useMemo(() => (
    fixedFrom && fixedTo && Number.isFinite(Date.parse(fixedFrom)) && Number.isFinite(Date.parse(fixedTo))
      ? { from: fixedFrom, to: fixedTo }
      : null
  ), [fixedFrom, fixedTo]);
  const openedFromLiveList = query.get('liveList') === '1';
  const isHistorical = Boolean(fixedRange && !openedFromLiveList);
  const grouping = subtab === 'generations' && groupTasks && !filterRequestId.trim();

  const liveFilterKey = useMemo(() => (
    isHistorical || subtab === 'sessions'
      ? null
      : JSON.stringify({
          tenantScope,
          subtab,
          presetKey,
          grouping,
          model: filterModel || undefined,
          status: filterStatus || undefined,
          provider: filterProvider || undefined,
          appCallerCode: filterAppCaller || undefined,
          transport: filterTransport || undefined,
          requestType: filterRequestType || undefined,
          operation: subtab === 'upstream' ? filterOperation || undefined : undefined,
          sourceSystem: filterSourceSystem || undefined,
          ingressProtocol: filterIngressProtocol || undefined,
          modelPolicy: filterModelPolicy || undefined,
          releaseCommit: filterReleaseCommit.trim() || undefined,
          runId: filterRunId.trim() || undefined,
          requestId: filterRequestId.trim() || undefined,
          sessionId: filterSessionId.trim() || undefined,
          modelPoolId: filterModelPoolId.trim() || undefined,
          serviceKeyId: filterServiceKeyId || undefined,
          clientCode: filterClientCode || undefined,
          environment: filterEnvironment || undefined,
          platformId: filterPlatformId.trim() || undefined,
          purpose: filterPurpose.trim() || undefined,
        })
  ), [
    isHistorical, tenantScope, subtab, presetKey, grouping,
    filterModel, filterStatus, filterProvider, filterAppCaller, filterTransport,
    filterRequestType, filterOperation, filterSourceSystem, filterIngressProtocol,
    filterModelPolicy, filterReleaseCommit, filterRunId, filterRequestId,
    filterSessionId, filterModelPoolId, filterServiceKeyId, filterClientCode,
    filterEnvironment, filterPlatformId, filterPurpose,
  ]);

  const initialLiveCache = useMemo(() => (!anchorId && liveFilterKey ? readLiveLogCache(liveFilterKey) : null), []);

  const [rows, setRows] = useState<LlmLogListItem[]>(() => initialLiveCache?.rows ?? []);
  const [total, setTotal] = useState(() => initialLiveCache?.total ?? 0);
  const [loading, setLoading] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 续取失败的提示。有值时哨兵停止自动取，改由用户点「重试」——
  // 否则哨兵还压在视野里，会对着一个正在报错的接口无限重打。
  const [moreError, setMoreError] = useState<string | null>(null);

  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [sessTotal, setSessTotal] = useState(0);
  const [sessLoading, setSessLoading] = useState(false);
  const [sessRevalidating, setSessRevalidating] = useState(false);
  const [sessLoadingMore, setSessLoadingMore] = useState(false);
  const [sessMoreError, setSessMoreError] = useState<string | null>(null);
  const [summary, setSummary] = useState<LogsSummaryData | null>(() => initialLiveCache?.summary ?? null);
  const [series, setSeries] = useState<TimeseriesPoint[]>(() => initialLiveCache?.series ?? []);
  const [tablePreferences, setTablePreferences] = useState(initialTablePreferences);
  const [settingsOpen, setSettingsOpen] = useState<LogsSubTab | null>(null);
  const [settingsTab, setSettingsTab] = useState<'columns' | 'density'>('columns');
  const [showExampleGuide, setShowExampleGuide] = useState(false);
  const [viewportTier, setViewportTier] = useState<LogViewportTier>(readLogViewportTier);
  const isNarrowViewport = viewportTier === 'narrow';
  const [isDesktopSplit, setIsDesktopSplit] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 960px)').matches
  ));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const queries = [
      window.matchMedia('(max-width: 680px)'),
      window.matchMedia('(max-width: 980px)'),
      window.matchMedia('(max-width: 1240px)'),
    ];
    const splitMedia = window.matchMedia('(min-width: 960px)');
    const update = () => setViewportTier(readLogViewportTier());
    const updateSplit = () => setIsDesktopSplit(splitMedia.matches);
    update();
    updateSplit();
    for (const mq of queries) mq.addEventListener?.('change', update);
    splitMedia.addEventListener?.('change', updateSplit);
    return () => {
      for (const mq of queries) mq.removeEventListener?.('change', update);
      splitMedia.removeEventListener?.('change', updateSplit);
    };
  }, []);

  useEffect(() => {
    window.localStorage.setItem(TABLE_PREFERENCES_KEY, JSON.stringify(tablePreferences));
  }, [tablePreferences]);

  const [wasHistorical, setWasHistorical] = useState(isHistorical);
  // 离开历史链接时推进窗口。实时列表的详情往返沿用已加载窗口。
  if (wasHistorical !== isHistorical) {
    setWasHistorical(isHistorical);
    if (wasHistorical) setRefreshToken(Date.now());
  }
  const [initialRangeAt] = useState(Date.now);
  const [returnRange] = useState(() => openedFromLiveList && anchorId ? fixedRange : null);
  const range = useMemo(() => {
    if (fixedRange) return fixedRange;
    if (!refreshToken && anchorId && returnRange) return returnRange;
    const preset = TIME_RANGE_PRESETS.find((item) => item.key === presetKey) ?? TIME_RANGE_PRESETS[2];
    return rangeFromPreset(preset.days, refreshToken || initialRangeAt);
  }, [presetKey, fixedRange, refreshToken, initialRangeAt, anchorId, returnRange]);

  const baseParams = useMemo(
    () => ({
      from: range.from,
      to: range.to,
      model: filterModel || undefined,
      status: filterStatus || undefined,
      provider: filterProvider || undefined,
      appCallerCode: filterAppCaller || undefined,
      transport: filterTransport || undefined,
      requestType: filterRequestType || undefined,
      operation: subtab === 'upstream' ? filterOperation || undefined : undefined,
      view: subtab === 'upstream' ? 'physical' as const : 'logical' as const,
      sourceSystem: filterSourceSystem || undefined,
      ingressProtocol: filterIngressProtocol || undefined,
      modelPolicy: filterModelPolicy || undefined,
      releaseCommit: filterReleaseCommit.trim() || undefined,
      runId: filterRunId.trim() || undefined,
      requestId: filterRequestId.trim() || undefined,
      sessionId: filterSessionId.trim() || undefined,
      modelPoolId: filterModelPoolId.trim() || undefined,
      serviceKeyId: filterServiceKeyId || undefined,
      clientCode: filterClientCode || undefined,
      environment: filterEnvironment || undefined,
      platformId: filterPlatformId.trim() || undefined,
      purpose: filterPurpose.trim() || undefined,
    }),
    [range.from, range.to, subtab, filterModel, filterStatus, filterProvider, filterAppCaller, filterTransport, filterRequestType, filterOperation, filterSourceSystem, filterIngressProtocol, filterModelPolicy, filterReleaseCommit, filterRunId, filterRequestId, filterSessionId, filterModelPoolId, filterServiceKeyId, filterClientCode, filterEnvironment, filterPlatformId, filterPurpose],
  );
  const listContext: LogTaskContext = {
    source: 'logs',
    ...Object.fromEntries(query),
    ...range,
    liveList: !fixedRange || openedFromLiveList ? '1' : undefined,
  };
  const openLogDetail = useCallback((id: string, replace = false) => {
    const query = new URLSearchParams(location.search);
    query.set('from', range.from); query.set('to', range.to);
    if (!fixedRange) query.set('liveList', '1');
    query.set('transaction', id); query.set('anchor', id); query.delete('openRequest');
    navigate({ pathname: location.pathname, search: `?${query.toString()}` }, { replace });
  }, [location.pathname, location.search, navigate, range.from, range.to, fixedRange]);

  const closeLogDetail = useCallback(() => {
    const query = new URLSearchParams(location.search);
    query.delete('transaction');
    if (openedFromLiveList) {
      for (const key of ['from', 'to', 'liveList']) query.delete(key);
    }
    navigate({ pathname: location.pathname, search: query.size ? `?${query.toString()}` : '' }, { replace: true });
  }, [location.pathname, location.search, navigate, openedFromLiveList]);

  const refresh = useCallback(() => {
    if (fixedRange && !selectedLogId) {
      const next = new URLSearchParams(location.search);
      for (const key of ['from', 'to', 'liveList', 'anchor']) next.delete(key);
      navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
    }
    setRefreshToken(Date.now());
  }, [fixedRange, selectedLogId, location.pathname, location.search, navigate]);

  useEffect(() => {
    if (readCachedLogsMeta(tenantScope)) return;
    let cancelled = false;
    getLogsMeta().then((res) => {
      if (cancelled) return;
      if (res.success && res.data) {
        const nextMeta = {
          models: res.data.models ?? [],
          statuses: res.data.statuses ?? [],
          providers: res.data.providers ?? [],
          appCallers: res.data.appCallers ?? [],
          transports: res.data.transports ?? [],
          requestTypes: res.data.requestTypes ?? [],
          operations: res.data.operations ?? [],
          sourceSystems: res.data.sourceSystems ?? [],
          ingressProtocols: res.data.ingressProtocols ?? [],
          modelPolicies: res.data.modelPolicies ?? [],
          serviceKeyIds: res.data.serviceKeyIds ?? [],
          clientCodes: res.data.clientCodes ?? [],
          environments: res.data.environments ?? [],
        };
        saveCachedLogsMeta(tenantScope, nextMeta);
        writeViewCache(buildLogsMetaCacheKey(tenantScope), nextMeta, { freshMs: 60_000, staleMs: 5 * 60_000 });
        setMeta(nextMeta);
        setMetaError(null);
      } else {
        setMetaError(res.error?.message || '加载筛选项失败');
      }
    });
    return () => { cancelled = true; };
  }, [tenantScope]);

  // 请求序号守卫：切筛选/翻页/tab 时丢弃过期响应，避免乱序覆盖（竞态）。
  // 「已成功加载到第几页」。刻意用 ref 而不是 state，且**只在成功时前进**：
  //   - 写成 state + 触底就 setPage(p+1)，失败时页码已经跨过去了，而哨兵通常还在视野里，
  //     下一次触发直接请求再下一页 —— 失败那一页从此永久缺失（Codex P1 抓到的就是这个）。
  //   - 写成 state 还会让「刷新」很难做对：refresh 调 loadList(page)，page>1 时按累加语义
  //     把同一页又追加了一遍，60 行刷成 90 行（另一条 P1）。
  // 现在页码只是取数的入参，刷新一律回第 1 页做替换。
  const loadedPage = useRef(initialLiveCache?.page ?? 0);
  const rowsKey = useRef<string | null>(null);
  const loadedLiveKeyRef = useRef<string | null>(initialLiveCache?.liveKey ?? null);
  const loadedSessPage = useRef(0);
  // 追加时按 id 去重。
  // 服务端分页只要排序不稳定（并列 StartedAt 跨页边界），前后两页就可能重叠；
  // 累加语义下重复行会把 rows.length 顶高，而 hasMore 判据是 `rows.length < total`,
  // 于是「还没取完」被提前判成「已全部加载」——实测重叠 5 条时表尾显示
  // 「已加载 100 / 共 95 条 · 已全部加载」，多出来的是重复行，真实记录反而缺。
  // 这里只治「重复」；「被跳过的记录取不回来」得靠服务端排序稳定（见同批的 _id tiebreaker）。
  // key 由调用方给：日志按 id，会话按 sessionId（SessionItem 没有 id）。
  // 取不到 key 的条目一律保留——宁可留一条重复，也不要因为 key 缺失把真实记录吞掉。
  const appendUnique = <T,>(current: T[], incoming: T[], keyOf: (item: T) => string | null | undefined): T[] => {
    const seen = new Set(current.map(keyOf).filter((key): key is string => !!key));
    return [...current, ...incoming.filter((item) => {
      const key = keyOf(item);
      return !key || !seen.has(key);
    })];
  };

  const rowsRef = useRef<LlmLogListItem[]>(rows);
  rowsRef.current = rows;
  const totalRef = useRef(total);
  totalRef.current = total;
  const summaryRef = useRef<LogsSummaryData | null>(summary);
  summaryRef.current = summary;
  const seriesRef = useRef<TimeseriesPoint[]>(series);
  seriesRef.current = series;
  const sessionsRef = useRef<SessionItem[]>([]);
  sessionsRef.current = sessions;

  const listSeq = useRef(0);
  const sessSeq = useRef(0);
  const insightSeq = useRef(0);
  const openedRequestIdRef = useRef('');
  const openedExternalIntentRef = useRef('');

  const resumeKey = JSON.stringify({ ...baseParams, grouping });

  const loadInsights = useCallback(async () => {
    const seq = ++insightSeq.current;
    setInsightsLoading(true);
    try {
      const [summaryResult, seriesResult] = await Promise.all([
        getLogsSummary(baseParams),
        getLogsTimeseries(baseParams),
      ]);
      if (seq !== insightSeq.current) return;
      const nextSummary = summaryResult.success && summaryResult.data ? summaryResult.data : null;
      const nextSeries = seriesResult.success && seriesResult.data ? seriesResult.data.items ?? [] : [];
      setSummary(nextSummary);
      setSeries(nextSeries);
      if (liveFilterKey && rowsRef.current.length > 0 && loadedLiveKeyRef.current === liveFilterKey) {
        saveLiveLogCache({
          liveKey: liveFilterKey,
          rows: rowsRef.current,
          total: totalRef.current,
          page: Math.max(1, loadedPage.current),
          summary: nextSummary,
          series: nextSeries,
          scrollTop: resumeScroll.current,
        });
      }
    } finally {
      if (seq === insightSeq.current) setInsightsLoading(false);
    }
  }, [baseParams, liveFilterKey]);

  const loadList = useCallback(
    async (p: number, options?: { revalidate?: boolean }) => {
      const seq = ++listSeq.current;
      const isRevalidate = Boolean(p === 1 && options?.revalidate);
      if (p === 1) {
        if (isRevalidate) setRevalidating(true);
        else setLoading(true);
      } else {
        setLoadingMore(true);
      }
      const res = await getLogs({ ...baseParams, groupTasks: grouping ? 'true' : undefined, page: p, pageSize: PAGE_SIZE });
      if (seq !== listSeq.current) return;
      if (res.success && res.data) {
        const incoming = res.data.items ?? [];
        rowsKey.current = resumeKey;
        loadedLiveKeyRef.current = liveFilterKey;
        let nextRows: LlmLogListItem[];
        let nextTotal = res.data.total ?? 0;
        if (p === 1 && isRevalidate) {
          const prevLoadedPages = Math.max(1, loadedPage.current);
          const coveredPages = Math.max(prevLoadedPages, Math.ceil(rowsRef.current.length / PAGE_SIZE));
          const merged = mergeTopLogRows(rowsRef.current, incoming, PAGE_SIZE, {
            from: baseParams.from,
            total: res.data.total,
            prevTotal: totalRef.current,
          });
          if (merged.needsTailRevalidate && coveredPages > 1) {
            const TAIL_BATCH_CONCURRENCY = 4;
            let rebuilt = incoming;
            let actualPages = 1;
            let failedAtPage: number | null = null;
            for (let startPage = 2; startPage <= coveredPages && failedAtPage === null; startPage += TAIL_BATCH_CONCURRENCY) {
              const endPage = Math.min(coveredPages, startPage + TAIL_BATCH_CONCURRENCY - 1);
              const batchPages = Array.from({ length: endPage - startPage + 1 }, (_, idx) => startPage + idx);
              const batchResponses = await Promise.all(
                batchPages.map((pageNum) =>
                  getLogs({ ...baseParams, groupTasks: grouping ? 'true' : undefined, page: pageNum, pageSize: PAGE_SIZE }),
                ),
              );
              if (seq !== listSeq.current) return;
              for (let i = 0; i < batchResponses.length; i++) {
                const tailRes = batchResponses[i]!;
                if (!tailRes.success || !tailRes.data) {
                  failedAtPage = batchPages[i]!;
                  break;
                }
                const pageData = tailRes.data;
                nextTotal = pageData.total ?? nextTotal;
                const pageItems = pageData.items ?? [];
                if (pageItems.length === 0) {
                  startPage = coveredPages + 1;
                  break;
                }
                rebuilt = appendUnique(rebuilt, pageItems, (item) => item.id);
                actualPages = batchPages[i]!;
              }
            }
            if (failedAtPage !== null) {
              // 若某一页重拉瞬时失败：保留已成功刷新的前缀页，并用已合并的旧尾部补齐未重拉区段，不折叠或丢弃用户已滚动加载的记录
              const unrefreshedOffset = Math.max(0, (failedAtPage - 1) * PAGE_SIZE);
              const fallbackSuffix = merged.rows.slice(unrefreshedOffset);
              nextRows = appendUnique(rebuilt, fallbackSuffix, (item) => item.id);
              loadedPage.current = Math.max(actualPages, Math.floor(nextRows.length / PAGE_SIZE));
            } else {
              nextRows = rebuilt;
              loadedPage.current = Math.max(1, Math.min(actualPages, Math.max(1, Math.floor(nextRows.length / PAGE_SIZE))));
            }
          } else {
            nextRows = merged.rows;
            loadedPage.current = merged.resetToFirstPage
              ? 1
              : Math.max(1, Math.floor(nextRows.length / PAGE_SIZE));
          }
        } else if (p === 1) {
          nextRows = incoming;
          loadedPage.current = 1;
        } else {
          nextRows = appendUnique(rowsRef.current, incoming, (item) => item.id);
          loadedPage.current = p;
        }
        if (incoming.length === 0 && p > 1) {
          nextTotal = Math.min(nextTotal, nextRows.length);
        }
        rowsRef.current = nextRows;
        totalRef.current = nextTotal;
        setRows(nextRows);
        setTotal(nextTotal);
        setListError(null);
        setMoreError(null);
        if (nextRows.length > 0) {
          saveLogListResume({
            key: resumeKey,
            rows: nextRows,
            total: nextTotal,
            page: loadedPage.current,
            scrollTop: resumeScroll.current,
          });
        }
        if (liveFilterKey) {
          saveLiveLogCache({
            liveKey: liveFilterKey,
            rows: nextRows,
            total: nextTotal,
            page: loadedPage.current,
            summary: summaryRef.current,
            series: seriesRef.current,
            scrollTop: resumeScroll.current,
          });
        }
        if (p === 1) {
          void loadInsights();
        }
      } else {
        const message = res.error?.message || '加载日志失败';
        // 后台无感刷新失败时保留已展示的记录，仅在无记录时展示整屏错误
        if (p === 1) {
          if (!isRevalidate || rowsRef.current.length === 0) setListError(message);
        } else {
          setMoreError(message);
        }
      }
      setLoading(false);
      setRevalidating(false);
      setLoadingMore(false);
    },
    [baseParams, grouping, resumeKey, liveFilterKey, loadInsights],
  );

  const resumeRef = useRef({ key: rowsKey.current, liveKey: liveFilterKey, rows, total, page: loadedPage.current, summary, series, ready: false });
  resumeRef.current = {
    key: rowsKey.current,
    liveKey: liveFilterKey,
    rows,
    total,
    page: loadedPage.current,
    summary,
    series,
    ready: rowsKey.current === resumeKey && !loading && !loadingMore && !listError,
  };
  const resumeScroll = useRef(0);
  useEffect(() => {
    const capture = (event: Event) => { if (event.target instanceof HTMLElement && event.target.classList.contains('lg-log-table-body')) resumeScroll.current = event.target.scrollTop; };
    document.addEventListener('scroll', capture, true);
    return () => {
      document.removeEventListener('scroll', capture, true);
      const value = resumeRef.current;
      if (value.ready && value.key && value.rows.length) {
        saveLogListResume({ key: value.key, rows: value.rows, total: value.total, page: value.page, scrollTop: resumeScroll.current });
      }
      if (value.liveKey && value.rows.length && loadedLiveKeyRef.current === value.liveKey) {
        saveLiveLogCache({
          liveKey: value.liveKey,
          rows: value.rows,
          total: value.total,
          page: Math.max(1, value.page),
          summary: value.summary,
          series: value.series,
          scrollTop: resumeScroll.current,
        });
      }
    };
  }, []);

  const sessCacheKey = useMemo(
    () => (subtab === 'sessions' ? buildLogsSessionsCacheKey(tenantScope, JSON.stringify({ ...baseParams })) : null),
    [subtab, tenantScope, baseParams],
  );

  const loadSessions = useCallback(
    async (p: number, options?: { revalidate?: boolean }) => {
      const seq = ++sessSeq.current;
      const isRevalidate = Boolean(p === 1 && options?.revalidate);
      if (p === 1) {
        if (isRevalidate) setSessRevalidating(true);
        else setSessLoading(true);
      } else {
        setSessLoadingMore(true);
      }
      const res = await getLogsSessions({ ...baseParams, page: p, pageSize: PAGE_SIZE });
      if (seq !== sessSeq.current) return;
      if (res.success && res.data) {
        const incoming = res.data.items ?? [];
        const nextItems = p === 1 ? incoming : appendUnique(sessionsRef.current, incoming, (item) => item.sessionId);
        const nextTotal = incoming.length === 0 && p > 1
          ? Math.min(res.data.total ?? 0, sessionsRef.current.length)
          : (res.data.total ?? 0);
        setSessions(nextItems);
        setSessTotal(nextTotal);
        setListError(null);
        setSessMoreError(null);
        loadedSessPage.current = p;
        if (sessCacheKey) {
          writeViewCache(sessCacheKey, { items: nextItems, total: nextTotal, page: p }, { freshMs: 25_000, staleMs: 5 * 60_000 });
        }
      } else {
        const message = res.error?.message || '加载会话失败';
        if (p === 1) {
          if (!isRevalidate || sessionsRef.current.length === 0) setListError(message);
        } else {
          setSessMoreError(message);
        }
      }
      setSessLoading(false);
      setSessRevalidating(false);
      setSessLoadingMore(false);
    },
    [baseParams, sessCacheKey],
  );

  // 首页取数与无感增量同步：
  // 1) 带 anchor 返回且精确快照命中时：直接恢复快照与滚动位置，不重复拉第 1 页；
  // 2) 同一套实时筛选（切页面返回、点刷新、切回标签页）或目标筛选已有内存快照时：保留/直出已有行，不闪全局加载器，后台拉第 1 页将新记录动态插到顶部；
  // 3) 切换到从未加载过的新筛选或历史固定时间窗时：清空旧行并加载第 1 页，防止新旧筛选串行。
  useEffect(() => {
    if (subtab === 'sessions') {
      loadedPage.current = 0;
      rowsKey.current = null;
      loadedLiveKeyRef.current = null;
      setRows([]);
      setTotal(0);
      setRevalidating(false);
      setMoreError(null);
      setSessMoreError(null);
      const cachedSessions = readViewCache<{ items: SessionItem[]; total: number; page: number }>(sessCacheKey);
      if (cachedSessions && cachedSessions.value.items.length > 0) {
        sessionsRef.current = cachedSessions.value.items;
        loadedSessPage.current = cachedSessions.value.page;
        setSessions(cachedSessions.value.items);
        setSessTotal(cachedSessions.value.total);
        setSessLoading(false);
        void loadSessions(1, { revalidate: true });
      } else {
        void loadSessions(1);
      }
      void loadInsights();
      return;
    }

    loadedSessPage.current = 0;
    setSessions([]);
    setSessTotal(0);
    setSessMoreError(null);

    if (rowsKey.current === resumeKey) {
      return;
    }

    const savedExact = refreshToken === 0 && anchorId ? readLogListResume(resumeKey) : null;
    if (savedExact) {
      ++listSeq.current;
      setLoading(false);
      setRevalidating(false);
      setLoadingMore(false);
      setListError(null);
      setMoreError(null);
      rowsKey.current = savedExact.key;
      loadedLiveKeyRef.current = liveFilterKey;
      rowsRef.current = savedExact.rows;
      totalRef.current = savedExact.total;
      setRows(savedExact.rows);
      setTotal(savedExact.total);
      loadedPage.current = savedExact.page;
      requestAnimationFrame(() => {
        const body = document.querySelector('.lg-log-table-body');
        if (body) {
          body.scrollTop = savedExact.scrollTop;
          resumeScroll.current = savedExact.scrollTop;
        }
      });
      if (!summaryRef.current) void loadInsights();
      return;
    }

    const sameLiveFilter = Boolean(
      liveFilterKey
      && loadedLiveKeyRef.current === liveFilterKey
      && rowsRef.current.length > 0,
    );
    if (sameLiveFilter) {
      setMoreError(null);
      void loadList(1, { revalidate: true });
      return;
    }

    const cachedLive = liveFilterKey ? readLiveLogCache(liveFilterKey) : null;
    if (cachedLive && cachedLive.rows.length > 0) {
      setLoading(false);
      setListError(null);
      setMoreError(null);
      rowsKey.current = resumeKey;
      loadedLiveKeyRef.current = liveFilterKey;
      loadedPage.current = cachedLive.page;
      rowsRef.current = cachedLive.rows;
      totalRef.current = cachedLive.total;
      summaryRef.current = cachedLive.summary;
      seriesRef.current = cachedLive.series;
      setRows(cachedLive.rows);
      setTotal(cachedLive.total);
      setSummary(cachedLive.summary);
      setSeries(cachedLive.series);
      void loadList(1, { revalidate: true });
      return;
    }

    loadedPage.current = 0;
    rowsKey.current = null;
    loadedLiveKeyRef.current = null;
    rowsRef.current = [];
    totalRef.current = 0;
    setTaskNavigation([]);
    setRows([]);
    setTotal(0);
    setRevalidating(false);
    setMoreError(null);
    void loadList(1, { revalidate: false });
  }, [subtab, resumeKey, liveFilterKey, sessCacheKey, refreshToken, loadList, loadSessions, loadInsights]);

  useEffect(() => {
    if (selectedLogId || isHistorical) return;
    const refreshOnReturn = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => document.removeEventListener('visibilitychange', refreshOnReturn);
  }, [isHistorical, selectedLogId, refresh]);

  const requestMatches = useMemo(() => {
    const requestId = filterRequestId.trim();
    return requestId ? rows.filter(item => item.requestId === requestId || item.id === requestId) : [];
  }, [filterRequestId, rows]);
  const requestLookupReady = subtab !== 'sessions' && rowsKey.current === resumeKey && !loading && !revalidating && !loadingMore && !listError;
  const ambiguousRequestLookup = requestLookupReady && !selectedLogId && !!filterRequestId.trim() && (requestMatches.length > 1 || total > 1);

  useEffect(() => {
    const requestId = filterRequestId.trim();
    if (!requestId || (query.get('alertId') && !query.has('openRequest'))) {
      openedRequestIdRef.current = '';
      return;
    }
    const externalIntent = query.get('openRequest') === '1' ? `${location.key}:${requestId}` : '';
    if (selectedLogId) { openedRequestIdRef.current = requestId; if (externalIntent && openedExternalIntentRef.current !== externalIntent) { openedExternalIntentRef.current = externalIntent; openLogDetail(selectedLogId, true); } return; }
    if (externalIntent ? openedExternalIntentRef.current === externalIntent : openedRequestIdRef.current === requestId) return;
    // A weak requestId can cover retries/fallbacks. Only the full filtered result,
    // not the first loaded match or a previous query's rows, establishes uniqueness.
    if (!requestLookupReady || total !== 1 || requestMatches.length !== 1) return;
    const matched = requestMatches[0];
    openedRequestIdRef.current = requestId;
    if (externalIntent) openedExternalIntentRef.current = externalIntent;
    openLogDetail(matched.id, query.get('openRequest') === '1');
  }, [filterRequestId, selectedLogId, query, openLogDetail, requestLookupReady, requestMatches, total, location.key]);
  const navigation = selectedLogId && taskNavigation.includes(selectedLogId)
    ? taskNavigation : rows.filter(row => !row.taskSummary).map(row => row.id);

  // ── 单元格渲染 ──
  const renderGenerationCell = (col: ColumnDef, it: LlmLogListItem): ReactNode => {
    switch (col.key) {
      case 'date':
        return <LogRowTime item={it} withResult={isNarrowViewport} />;
      case 'generation':
        return (
          <span
            className="lg-truncate"
            style={{ fontSize: 'var(--fs-secondary)', color: 'var(--log-text-muted)', fontFamily: 'var(--font-mono)' }}
            title={it.requestId || it.id}
          >
            {it.requestId || it.id || DASH}
          </span>
        );
      case 'model': return <RequestModelCell item={it} context={listContext} />;
      case 'provider': {
        if (it.provider === 'gateway-auth') return <span title="gateway-auth">网关拦截</span>;
        const providerName = it.platformName || it.provider || DASH;
        const exchangeProvider = isExchangeProvider(it);
        return (
          <LogEntityHoverCard
            href={providerDetailsHref(it, { ...listContext, selectedLogId: it.id })}
            label={providerName}
            subtitle={[exchangeProvider ? 'Exchange' : it.protocol || 'Provider', it.transport].filter(Boolean).join(' · ')}
            description={exchangeProvider
              ? '进入详情可查看 adapter、目标接口、认证边界与模型映射；不会显示密钥明文，也不会试连上游。'
              : '进入详情可查看连接方式、托管模型、并发与最近请求；不会显示密钥明文。'}
            actionLabel={exchangeProvider ? '查看 Exchange' : '查看 Provider'}
            icon={<ProviderEntityIcon provider={providerName} size="lg" />}
          >
            <span className="lg-log-entity" title={providerName}>
              <ProviderEntityIcon provider={providerName} />
              <span className="lg-truncate">{providerName}</span>
            </span>
          </LogEntityHoverCard>
        );
      }
      case 'app': {
        const code = it.appCallerCode?.trim();
        const name = appDisplayName(it);
        const purposeText = requestPurposeLabel(it.requestPurpose);
        const purposeNode = purposeText ? <span className="lg-log-purpose-tag" data-purpose={it.requestPurpose || undefined}>{purposeText}</span> : null;
        const title = [name, purposeText, name !== code && code, it.clientCode && `调用身份：${it.clientCode}`, it.environment].filter(Boolean).join(' · ');
        if (!code) {
          return <span className="lg-log-entity" title={title}><AppEntityIcon app={name} sourceSystem={it.sourceSystem} /><span className="lg-truncate">{name}</span>{purposeNode}</span>;
        }
        return (
          <LogEntityHoverCard
            href={appDetailsHref(code, it.requestType, { ...listContext, selectedLogId: it.id })}
            label={name}
            subtitle={[code, it.sourceSystem || 'App', it.environment].filter(Boolean).join(' · ')}
            description={it.clientCode
              ? `调用身份 ${it.clientCode}。进入详情可查看模型路由、预算、速率治理与最近请求。`
              : '进入详情可查看调用身份、模型路由、预算、速率治理与最近请求。'}
            actionLabel="查看 App"
            icon={<AppEntityIcon app={name} sourceSystem={it.sourceSystem} size="lg" />}
          >
            <span className="lg-log-entity" title={title}>
              <AppEntityIcon app={name} sourceSystem={it.sourceSystem} />
              <span className="lg-truncate">{name}</span>
              {purposeNode}
            </span>
          </LogEntityHoverCard>
        );
      }
      case 'input':
        return <span className="tabular" style={{ color: 'var(--log-text-muted)' }}>{formatInputUsage(it)}</span>;
      case 'output':
        return <span className="tabular" style={{ color: 'var(--log-text-muted)' }}>{formatOutputUsage(it)}</span>;
      case 'tokens':
        return (
          <span className="tabular" style={{ color: 'var(--log-text-muted)' }}>
            {it.inputTokens == null && it.outputTokens == null ? DASH : fmtCompact((it.inputTokens ?? 0) + (it.outputTokens ?? 0))}
          </span>
        );
      case 'cost': {
        const spend = spendEvidence(it.spend);
        const amount = spend && it.spend?.source !== 'currency' ? spend.amount : recordedCostAmount(it);
        const fullLabel = spend?.title ?? costKindLabel(it.costKind, it.platformName || it.provider);
        const badgeLabel = spend?.label ?? costKindBadgeLabel(it.costKind, it.platformName || it.provider);
        const hoverTitle = [badgeLabel, fullLabel && fullLabel !== badgeLabel ? fullLabel : null].filter(Boolean).join(' · ');
        // 正常已计价行不必每行重复写「公开价估算」；口径由表头「金额 ?」统一说明，
        // 仅未计价/无用量/原币/待核对等异常或非默认情况保留短说明，悬停与详情抽屉仍保留完整依据。
        const showSubLabel = amount == null
          || it.spend?.source === 'currency'
          || it.spend?.source === 'usage_conflict';
        return (
          <span className="lg-task-cost" title={hoverTitle}>
            <strong className="tabular">{amount ?? DASH}</strong>
            {showSubLabel ? <small>{badgeLabel}</small> : null}
          </span>
        );
      }
      case 'latency':
        return <span className="tabular" style={{ color: 'var(--log-text-muted)' }}>{fmtMs(it.durationMs)}</span>;
      case 'status': {
        const s = statusBadgeStyle(it.status, it.statusCode);
        // quiet = 成功。渲染成普通小字而不是 chip，把 chip 这种「亮起来」的
        // 表达留给真正需要人看一眼的失败与进行中（风格调性原则 4）。
        if (s.quiet) return <span className="tabular" style={{ color: 'var(--text-muted)' }}>{s.label}</span>;
        const rejection = gatewayRejection(it);
        const diag = it.status === 'failed' ? diagnoseFailure(it) : null;
        const label = rejection?.label ?? diag?.shortLabel ?? s.label;
        const tip = rejection
          ? 'HTTP 429 · ' + rejection.hint
          : diag
            ? `${diag.whatHappened}（${diag.ownerLabel}）`
            : s.label;
        if (diag && !rejection) {
          const dotColor = diag.ownerTone === 'neutral'
            ? 'var(--text-muted)'
            : diag.ownerTone === 'warn'
              ? 'var(--warn)'
              : 'var(--err)';
          const textColor = diag.ownerTone === 'neutral'
            ? 'var(--text-secondary)'
            : diag.ownerTone === 'warn'
              ? 'var(--warn-text, var(--warn))'
              : 'var(--err)';
          return (
            <span
              title={tip}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                whiteSpace: 'nowrap',
                color: textColor,
                fontSize: 'var(--fs-secondary)',
              }}
            >
              <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: dotColor, flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
            </span>
          );
        }
        return <Chip label={label} title={tip} color={s.color} bg={s.bg} />;
      }
      case 'usage':
        return <span style={{ color: 'var(--log-text-muted)' }}>{it.requestType || DASH}</span>;
      case 'speed': {
        return <span className="tabular" style={{ color: 'var(--log-text-muted)' }}>{formatThroughput(it)}</span>;
      }
      case 'finish':
        return <span style={{ color: 'var(--log-text-muted)' }}>{it.finishReason || DASH}</span>;
      case 'user':
        return (
          <span className="lg-truncate" style={{ color: 'var(--log-text-muted)' }} title={userLabel(it)}>
            {userLabel(it)}
          </span>
        );
      case 'stream':
        return (
          <span style={{ color: 'var(--log-text-muted)' }}>
            {it.isStreaming == null ? DASH : it.isStreaming ? '流式' : '非流'}
          </span>
        );
      default:
        return null;
    }
  };

  const renderUpstreamCell = (col: ColumnDef, it: LlmLogListItem): ReactNode => {
    switch (col.key) {
      case 'date':
        return <LogRowTime item={it} withResult={isNarrowViewport} />;
      case 'operation': {
        const operation = getOperationMeta(it.operation);
        const purposeText = requestPurposeLabel(it.requestPurpose);
        return (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Chip label={operation.label} color={operation.color} bg={operation.bg} />
            {purposeText ? <span className="lg-log-purpose-tag" data-purpose={it.requestPurpose || undefined}>{purposeText}</span> : null}
          </span>
        );
      }
      case 'model': return <RequestModelCell item={it} context={listContext} />;
      case 'provider': {
        const providerName = it.platformName || it.provider || DASH;
        const exchangeProvider = isExchangeProvider(it);
        return (
          <LogEntityHoverCard
            href={providerDetailsHref(it, { ...listContext, selectedLogId: it.id })}
            label={providerName}
            subtitle={[exchangeProvider ? 'Exchange' : it.protocol || 'Provider', it.transport].filter(Boolean).join(' · ')}
            description={exchangeProvider
              ? '进入详情可查看 adapter、目标接口、认证边界与模型映射。'
              : '进入详情可查看连接方式、托管模型、并发与最近请求。'}
            actionLabel={exchangeProvider ? '查看 Exchange' : '查看 Provider'}
            icon={<ProviderEntityIcon provider={providerName} size="lg" />}
          >
            <span className="lg-log-entity"><ProviderEntityIcon provider={providerName} /><span className="lg-truncate">{providerName}</span></span>
          </LogEntityHoverCard>
        );
      }
      case 'genId':
        return (
          <span className="lg-truncate" style={{ fontSize: 'var(--fs-secondary)', color: 'var(--log-text-muted)', fontFamily: 'var(--font-mono)' }} title={it.requestId}>
            {it.requestId || DASH}
          </span>
        );
      case 'status': {
        const s = statusBadgeStyle(it.status, it.statusCode);
        // quiet = 成功。渲染成普通小字而不是 chip，把 chip 这种「亮起来」的
        // 表达留给真正需要人看一眼的失败与进行中（风格调性原则 4）。
        if (s.quiet) return <span className="tabular" style={{ color: 'var(--text-muted)' }}>{s.label}</span>;
        return <Chip label={s.label} color={s.color} bg={s.bg} />;
      }
      case 'attempts':
        return <span style={{ fontSize: 'var(--fs-body)', color: 'var(--log-text-muted)' }}>{DASH}</span>;
      case 'fallback':
        return it.isFallback === true ? (
          <Chip label={formatModelFallback(it.isFallback)} color="#fbbf24" bg="rgba(251,191,36,0.16)" title="可在请求详情的「路由」中核对请求指定值" />
        ) : (
          <span style={{ fontSize: 'var(--fs-body)', color: 'var(--log-text-muted)' }}>{formatModelFallback(it.isFallback)}</span>
        );
      case 'latency':
        return <span className="tabular" style={{ fontSize: 'var(--fs-body)', color: 'var(--log-text-muted)' }}>{fmtMs(it.durationMs)}</span>;
      default:
        return null;
    }
  };

  const renderSessionCell = (col: ColumnDef, it: SessionItem): ReactNode => {
    switch (col.key) {
      case 'date':
        return (
          <span style={{ fontSize: 'var(--fs-body)', color: 'var(--log-text-muted)' }}>
            {fmtDate(it.start)}
            {it.end && it.end !== it.start ? ` ~ ${fmtShortTime(it.end)}` : ''}
          </span>
        );
      case 'sessionId':
        return (
          <span className="lg-truncate" style={{ fontSize: 'var(--fs-secondary)', color: 'var(--log-text-muted)', fontFamily: 'var(--font-mono)' }} title={it.sessionId || ''}>
            {it.sessionId || DASH}
          </span>
        );
      case 'app': {
        const name = appDisplayName(it);
        return it.appCallerCode ? (
          <LogEntityHoverCard
            href={appDetailsHref(it.appCallerCode, undefined, listContext)}
            label={name}
            subtitle={it.appCallerCode}
            description="进入详情可查看调用身份、路由、治理和该 App 的最近请求。"
            actionLabel="查看 App"
            icon={<AppEntityIcon app={name} size="lg" />}
          >
            <span className="lg-log-entity" title={it.appCallerCode}><AppEntityIcon app={name} /><span className="lg-truncate">{name}</span></span>
          </LogEntityHoverCard>
        ) : <span className="lg-log-app-label">{DASH}</span>;
      }
      case 'primaryModel':
        return it.primaryModel ? (
          <LogEntityHoverCard
            href={withLogTaskContext('/models/view', requestModelQuery(it.primaryModel), listContext)}
            label={it.primaryModel}
            subtitle="会话主要模型"
            description="进入详情可查看该模型的能力、Provider、路由和最近请求。"
            actionLabel="查看模型"
            icon={<ModelEntityIcon model={it.primaryModel} size="lg" />}
          >
            <span className="lg-log-entity"><ModelEntityIcon model={it.primaryModel} /><span className="lg-truncate lg-log-model-name">{it.primaryModel}</span></span>
          </LogEntityHoverCard>
        ) : <span className="lg-log-app-label">{DASH}</span>;
      case 'primaryProvider':
        return it.primaryProvider ? (
          <LogEntityHoverCard
            href={`/platforms/view?name=${encodeURIComponent(it.primaryProvider)}`}
            label={it.primaryProvider}
            subtitle="会话主要 Provider"
            description="进入详情可查看连接方式、托管模型、并发与最近请求。"
            actionLabel="查看 Provider"
            icon={<ProviderEntityIcon provider={it.primaryProvider} size="lg" />}
          >
            <span className="lg-log-entity"><ProviderEntityIcon provider={it.primaryProvider} /><span className="lg-truncate">{it.primaryProvider}</span></span>
          </LogEntityHoverCard>
        ) : <span className="lg-log-app-label">{DASH}</span>;
      case 'supporting':
        return it.supportingModels.length ? (
          <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {it.supportingModels.slice(0, 3).map((m) => (
              <Chip key={m} label={m} color="var(--text-secondary)" bg="rgba(148,163,184,0.14)" />
            ))}
            {it.supportingModels.length > 3 ? (
              <Chip label={`+${it.supportingModels.length - 3}`} color="var(--text-muted)" bg="rgba(148,163,184,0.1)" />
            ) : null}
          </span>
        ) : (
          <span style={{ fontSize: 'var(--fs-body)', color: 'var(--log-text-muted)' }}>{DASH}</span>
        );
      case 'requests':
        return <span className="tabular" style={{ fontSize: 'var(--fs-body)', color: 'var(--log-text-muted)' }}>{it.requestCount}</span>;
      default:
        return null;
    }
  };

  // ── 表格渲染器 ──
  const emptyCell = (text: string, showActions = false) => (
    <div className="lg-log-empty">
      <strong>{text}</strong>
      <span>{activeFilterCount > 0 ? '当前筛选条件没有匹配记录，可清除筛选后重试。' : '当当前租户使用接入密钥或平台内部身份调用 Gateway 后，请求会记录在这里。'}</span>
      {showActions ? <div><Link className="lg-primary-link" to="/quickstart">去快速接入</Link><button className="lg-secondary-action" type="button" onClick={() => setShowExampleGuide(true)}>查看示例说明</button>{activeFilterCount > 0 ? <button className="lg-secondary-action" type="button" onClick={clearFilters}>清除筛选</button> : null}</div> : null}
    </div>
  );

  const activeFilterCount = [
    filterModel,
    filterStatus,
    filterProvider,
    filterAppCaller,
    filterTransport,
    filterRequestType,
    subtab === 'upstream' ? filterOperation : '',
    filterSourceSystem,
    filterIngressProtocol,
    filterModelPolicy,
    filterReleaseCommit.trim(),
    filterRunId.trim(),
    filterRequestId.trim(),
    filterSessionId.trim(),
    filterModelPoolId.trim(),
    filterServiceKeyId,
    filterClientCode,
    filterEnvironment,
    filterPlatformId.trim(),
    filterPurpose.trim(),
  ].filter(Boolean).length;
  const filterMenuRef = useRef<HTMLDetailsElement>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterPanelStyle, setFilterPanelStyle] = useState<CSSProperties | undefined>(undefined);
  const positionFilterPanel = useCallback(() => {
    const details = filterMenuRef.current;
    if (!details?.open) return;
    const summary = details.querySelector('summary')?.getBoundingClientRect();
    if (!summary) return;
    const actionsRect = details.closest('.lg-log-page-actions')?.getBoundingClientRect();
    const contentRect = details.closest('.lg-console-content')?.getBoundingClientRect();
    const pos = computeLogsFilterPanelPosition({
      triggerBottom: summary.bottom,
      anchorRight: actionsRect ? actionsRect.right : summary.right,
      viewportWidth: window.innerWidth || 1024,
      viewportHeight: window.innerHeight || 768,
      contentLeft: contentRect?.left,
      contentRight: contentRect?.right,
    });
    setFilterPanelStyle({
      position: 'fixed',
      top: pos.top,
      left: pos.left,
      right: 'auto',
      width: pos.width,
      maxHeight: pos.maxHeight,
    });
  }, []);

  useEffect(() => {
    if (!filterOpen) return undefined;
    const raf = window.requestAnimationFrame(positionFilterPanel);
    const onPointerDown = (event: PointerEvent) => {
      const details = filterMenuRef.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) {
        details.removeAttribute('open');
        setFilterOpen(false);
      }
    };
    window.addEventListener('resize', positionFilterPanel);
    window.addEventListener('scroll', positionFilterPanel, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', positionFilterPanel);
      window.removeEventListener('scroll', positionFilterPanel, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [filterOpen, positionFilterPanel]);

  const closeFilters = (panel: HTMLDetailsElement | null) => {
    setRequestIdDraft(filterRequestId);
    panel?.removeAttribute('open');
    setFilterOpen(false);
    panel?.querySelector('summary')?.focus();
  };
  const clearFilters = () => {
    const next = new URLSearchParams(location.search);
    for (const key of LOG_FILTER_KEYS) next.delete(key);
    next.delete('transaction'); next.delete('anchor'); next.delete('openRequest');
    if (next.get('liveList') === '1') {
      for (const key of ['from', 'to', 'liveList']) next.delete(key);
    }
    navigate({ pathname: location.pathname, search: next.toString() }, { replace: true });
  };
  const hasMoreRows = rows.length < total;
  const hasMoreSessions = sessions.length < sessTotal;
  // 取「已成功加载到的页 + 1」。失败时 loadedPage 不动，所以重试打的还是同一页。
  const loadMoreRows = useCallback(() => {
    if (loading || loadingMore || !hasMoreRows || moreError) return;
    void loadList(loadedPage.current + 1);
  }, [hasMoreRows, loadList, loading, loadingMore, moreError]);
  const retryMoreRows = useCallback(() => {
    setMoreError(null);
    void loadList(loadedPage.current + 1);
  }, [loadList]);
  const loadMoreSessions = useCallback(() => {
    if (sessLoading || sessLoadingMore || !hasMoreSessions || sessMoreError) return;
    void loadSessions(loadedSessPage.current + 1);
  }, [hasMoreSessions, loadSessions, sessLoading, sessLoadingMore, sessMoreError]);
  const retryMoreSessions = useCallback(() => {
    setSessMoreError(null);
    void loadSessions(loadedSessPage.current + 1);
  }, [loadSessions]);

  const successRate = summary?.total
    ? `${Math.round((summary.succeeded / summary.total) * 1000) / 10}%`
    : DASH;
  // 汇总条只列拿得到的事实。fmtCompact / fmtCost 在无值时返回 DASH，
  // 这里据此过滤掉整项——「没有」不该占着一个位置显示成「—」。
  const summaryFacts = [
    { label: '业务请求', value: fmtCompact(summary?.total) },
    { label: '上游调用', value: fmtCompact(summary?.upstreamCalls) },
    { label: '状态查询', value: fmtCompact(summary?.statusQueries) },
    { label: '成功率', value: successRate },
    { label: 'Token', value: fmtCompact(summary?.totalTokens) },
  ].filter((fact) => fact.value !== DASH);

  const detailDrawer = selectedLogId ? (
    <GenerationDetailsDrawer
      logId={selectedLogId}
      presentation={isDesktopSplit ? 'split' : 'drawer'}
      navigationContext={{ ...listContext, selectedLogId }}
      onClose={closeLogDetail}
      onPrevious={(() => {
        const index = navigation.indexOf(selectedLogId);
        return index > 0 ? () => openLogDetail(navigation[index - 1]) : undefined;
      })()}
      onNext={(() => {
        const index = navigation.indexOf(selectedLogId);
        return index >= 0 && index < navigation.length - 1 ? () => openLogDetail(navigation[index + 1]) : undefined;
      })()}
    />
  ) : null;

  const mainLogsView = (
    <div className="lg-logs-view" data-a3="logs-page" data-ready="true" style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <header className="lg-logs-heading">
        <div className="lg-logs-title-line">
          <h1>请求记录</h1>
          <span className="tabular">{(subtab === 'sessions' ? sessTotal : total).toLocaleString()} 条</span>
          <Link className="lg-secondary-link" to={buildLogTraceHref('', listContext)} title="按业务操作或请求编号排查">
            <ScanSearch size={15} /> 请求排查
          </Link>
          {anchorId && !selectedLogId && !loading && !taskNavigation.includes(anchorId) && !rows.some(item => item.id === anchorId) && (
            <Button variant="ghost" size="sm" aria-label="重新打开上次查看的请求" title="重新打开上次查看的请求"
              onClick={() => openLogDetail(anchorId)}>
              <History size={15} aria-hidden="true" />
            </Button>
          )}
        </div>
        <ConsumptionAlertsPanel showSpeech={query.get('speechRate') === '1'} key={query.get('alertId')} alertId={query.get('alertId') || undefined} refreshToken={refreshToken} />
      </header>
      <div className="lg-log-views">
        <div className="lg-logs-tabs">
          <TabBar items={LOGS_SUBTABS} activeKey={subtab} onChange={(k) => setSubtab(k)} />
        </div>

        {subtab === 'generations' && !filterRequestId.trim() && (
          <div className="lg-task-switch" role="group" aria-label="业务请求展示方式">
            {[true, false].map(value => (
              <Button key={String(value)} size="sm" variant="ghost" aria-pressed={groupTasks === value}
                title={value ? '按当前筛选范围内的 MAP 执行 ID 折叠，其他请求单独显示' : '逐条查看业务请求'}
                onClick={() => setGroupTasks(value)}>{value ? '按任务' : '逐条'}</Button>
            ))}
          </div>
        )}
        {filterPurpose ? (
          <button
            type="button"
            className="lg-log-purpose-clear"
            aria-label={`清除用途筛选：${requestPurposeLabel(filterPurpose) ?? filterPurpose}`}
            onClick={() => setFilterPurpose('')}
          >
            <span>用途：{requestPurposeLabel(filterPurpose) ?? filterPurpose}</span>
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
        <div className="lg-log-page-actions">
          <Button variant="ghost" size="sm" aria-label="刷新日志" title="刷新日志" onClick={refresh} disabled={loading || revalidating || sessLoading}>
            {loading || sessLoading ? <Spinner size={15} /> : <RefreshCw size={15} className={revalidating ? 'lg-log-spin' : undefined} />}
          </Button>
          <details className="lg-log-filters lg-log-filter-menu"
            ref={filterMenuRef}
            onToggle={(event) => {
              const isOpen = event.currentTarget.open;
              setFilterOpen(isOpen);
              if (isOpen) positionFilterPanel();
              else setFilterPanelStyle(undefined);
            }}
            onKeyDownCapture={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFilters(event.currentTarget); } }}
          >
            <summary aria-label="筛选日志" title="筛选日志">
              <SlidersHorizontal size={16} aria-hidden="true" /><span className="lg-filter-label">筛选</span>
              {activeFilterCount > 0 ? <span className="lg-log-filter-count">{activeFilterCount}</span> : null}
            </summary>
            <div style={filterPanelStyle}>
              <div className="lg-log-filter-header"><strong>筛选请求</strong><button type="button" onClick={event => closeFilters(event.currentTarget.closest('details'))}>关闭筛选</button></div>
              <form
                className="lg-log-search"
                onSubmit={(event) => {
                  event.preventDefault();
                  setFilterRequestId(requestIdDraft.trim());
                }}
              >
                <Search size={15} aria-hidden="true" />
                <input
                  aria-label="按请求 ID 查找"
                  value={requestIdDraft}
                  onChange={(event) => setRequestIdDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      setRequestIdDraft('');
                      setFilterRequestId('');
                    }
                  }}
                  placeholder="查找 requestId"
                  spellCheck={false}
                />
                <button type="submit">查找</button>
              </form>
              <select aria-label="状态" value={filterStatus} onChange={(event) => setFilterStatus(event.target.value)}>
                <option value="">全部状态</option>
                {meta.statuses.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="模型" value={filterModel} onChange={(event) => setFilterModel(event.target.value)}>
                <option value="">全部模型</option>
                {meta.models.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="Provider" value={filterProvider} onChange={(event) => setFilterProvider(event.target.value)}>
                <option value="">全部 Provider</option>
                <option value="gateway-auth">网关拦截</option>
                {meta.providers.filter(value => value !== 'gateway-auth').map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="调用方" value={filterClientCode} onChange={(event) => setFilterClientCode(event.target.value)}>
                <option value="">全部调用方</option>
                {meta.clientCodes.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="环境" value={filterEnvironment} onChange={(event) => setFilterEnvironment(event.target.value)}>
                <option value="">全部环境</option>
                {meta.environments.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="接入密钥" value={filterServiceKeyId} onChange={(event) => setFilterServiceKeyId(event.target.value)}>
                <option value="">全部接入密钥</option>
                {meta.serviceKeyIds.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="来源系统" value={filterSourceSystem} onChange={(event) => setFilterSourceSystem(event.target.value)}>
                <option value="">全部来源系统</option>
                {meta.sourceSystems.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="入口协议" value={filterIngressProtocol} onChange={(event) => setFilterIngressProtocol(event.target.value)}>
                <option value="">全部入口协议</option>
                {meta.ingressProtocols.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="路由策略" value={filterModelPolicy} onChange={(event) => setFilterModelPolicy(event.target.value)}>
                <option value="">全部路由策略</option>
                {meta.modelPolicies.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <input aria-label="发布提交" value={filterReleaseCommit} onChange={(event) => setFilterReleaseCommit(event.target.value)} placeholder="发布提交" spellCheck={false} />
              <input aria-label="运行 ID" value={filterRunId} onChange={(event) => setFilterRunId(event.target.value)} placeholder="运行 ID" spellCheck={false} />
              <input aria-label="会话 ID" value={filterSessionId} onChange={(event) => setFilterSessionId(event.target.value)} placeholder="会话 ID" spellCheck={false} />
              <input aria-label="模型池 ID" value={filterModelPoolId} onChange={(event) => setFilterModelPoolId(event.target.value)} placeholder="模型池 ID" spellCheck={false} />
              {/* 平台页「查看日志」深链会填上它。必须可见可清，否则用户看到一份被过滤的列表却不知道为什么少了记录 */}
              <input aria-label="上游平台 ID" value={filterPlatformId} onChange={(event) => setFilterPlatformId(event.target.value)} placeholder="上游平台 ID" spellCheck={false} />
              <select aria-label="应用" value={filterAppCaller} onChange={(event) => setFilterAppCaller(event.target.value)}>
                <option value="">全部应用</option>
                {meta.appCallers.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="传输方式" value={filterTransport} onChange={(event) => setFilterTransport(event.target.value)}>
                <option value="">全部传输方式</option>
                {meta.transports.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="请求类型" value={filterRequestType} onChange={(event) => setFilterRequestType(event.target.value)}>
                <option value="">全部请求类型</option>
                {meta.requestTypes.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select aria-label="请求用途" value={filterPurpose} onChange={(event) => setFilterPurpose(event.target.value)}>
                {[['', '全部用途'], ['key-verification', '密钥验证'], ['model-test', '型号测试']].map(([val, label]) => (
                  <option key={val} value={val}>{label}</option>
                ))}
              </select>
              {subtab === 'upstream' ? (
                <select aria-label="操作类型" value={filterOperation} onChange={(event) => setFilterOperation(event.target.value)}>
                  <option value="">全部操作类型</option>
                  {meta.operations.map((value) => <option key={value} value={value}>{getOperationMeta(value).label}</option>)}
                </select>
              ) : null}
              {activeFilterCount > 0 ? <button className="lg-log-clear" type="button" onClick={clearFilters}>清除 {activeFilterCount} 个筛选</button> : null}
            </div>
          </details>
          <select className="lg-log-range" aria-label="时间范围" value={presetKey} onChange={(event) => setPresetKey(event.target.value)}>
            {TIME_RANGE_PRESETS.map((preset) => <option key={preset.key} value={preset.key}>{preset.label}</option>)}
          </select>
        </div>
      </div>
      {requestLookupReady && subtab === 'generations' && !selectedLogId && !!filterRequestId.trim() && total === 0 && rows.length === 0 ? <div role="status" style={{ flexShrink: 0, padding: '0 12px', fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>当前时间与权限范围无 <code style={{ overflowWrap: 'anywhere' }}>{filterRequestId}</code> 的业务请求。<Button variant="ghost" size="sm" onClick={() => setSubtab('upstream')}>查看其他调用记录</Button></div> : null}
      {ambiguousRequestLookup ? <p role="status" style={{ margin: 0, padding: '0 12px', flexShrink: 0, fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>编号 <code style={{ overflowWrap: 'anywhere' }}>{filterRequestId}</code> 对应多条记录，请选择具体记录。</p> : null}

      {metaError || listError ? (
        <div
          style={{
            flexShrink: 0,
            fontSize: 'var(--fs-secondary)',
            color: 'var(--err)',
            padding: '8px 12px',
            borderRadius: 'var(--radius-sm)',
            border: '1px solid rgba(248,113,113,0.35)',
            background: 'var(--err-bg)',
          }}
        >
          {metaError || listError}
        </div>
      ) : null}

      <Card className="lg-log-table-card" style={{ flex: '0 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden' }}>
        {subtab === 'generations' && (
          <>
            <div className="lg-log-summary-strip">
              {summaryFacts.map(fact => (
                <span key={fact.label}>{fact.label} <strong className="tabular">{fact.value}</strong></span>
              ))}
              <div className="lg-log-summary-tail">
                {(revalidating || (insightsLoading && rows.length > 0)) && (
                  <span
                    className="lg-log-updating-icon"
                    data-testid="logs-updating-icon"
                    role="status"
                    aria-label="正在更新请求记录"
                    title="正在后台增量同步最新记录"
                  >
                    <RefreshCw size={14} className="lg-log-spin" aria-hidden="true" />
                  </span>
                )}
                {(series.length > 0 || summary || rows.length > 0) && (
                  <button
                    type="button"
                    className="lg-log-trend-toggle"
                    aria-expanded={trendOpen}
                    onClick={() => setTrendOpen(v => !v)}
                    aria-label={trendOpen ? '收起趋势' : '展开趋势'}
                  >
                    <ChartNoAxesCombined size={15} />{trendOpen ? '收起' : '趋势与估算'}
                  </button>
                )}
              </div>
            </div>
            {trendOpen && (
              <div className="lg-trend-details">
                {series.length > 0 && <MiniBarChart data={series} height={78} />}
                {summary && <span className="tabular">
                  上游金额与 Gateway 估算合计 {summary.estimatedCosts?.length
                    ? summary.estimatedCosts.map(c => fmtCost(c.amount, c.currency)).join(' · ')
                    : fmtCost(summary.estimatedCostUsd, 'USD')}
                  {summary.unknownCostRequests ? ' · ' + summary.unknownCostRequests + ' 条未计入' : ''}
                  {' · 列表金额优先采用供应商实际费用'}
                </span>}
              </div>
            )}
            {loading && rows.length === 0 ? (
              <SectionLoader text="正在加载…" />
            ) : (
              <LogTable
                tableKey="generations"
                preferences={normalizeLogTablePreferences(GENERATIONS_COLUMNS, tablePreferences['generations'])}
                onPreferencesChange={(value) => setTablePreferences((current) => ({ ...current, generations: value }))}
                settingsOpen={settingsOpen === 'generations'}
                onSettingsOpenChange={(open) => setSettingsOpen(open ? 'generations' : null)}
                settingsTab={settingsTab}
                onSettingsTabChange={setSettingsTab}
                isNarrowViewport={isNarrowViewport}
                viewportTier={viewportTier}
                hasMore={hasMoreRows}
                loadingMore={loadingMore}
                onLoadMore={loadMoreRows}
                paused={moreError != null}
                renderGroup={(item, height, columns, gridCols) => item.taskSummary && (
                  <LogTaskRow key={item.id} anchor={item} summary={item.taskSummary}
                    height={height} columns={columns} gridCols={gridCols} params={baseParams} onOpen={(id, ids) => {
                      setTaskNavigation(ids);
                      openLogDetail(id);
                    }} />
                )}
                columns={GENERATIONS_COLUMNS}
                items={rows}
                rowKey={(it) => it.id}
                onRow={(it) => openLogDetail(it.id)}
                render={renderGenerationCell}
                rowTone={(it) => {
                  const lc = deriveLifecycle(it);
                  if (lc.pulse) return 'running';
                  return lc.key === 'failed' || lc.key === 'blackhole' ? 'error' : null;
                }}
                empty={emptyCell('该时间范围内还没有请求记录', true)}
              />
            )}
            <LogTableFooter loaded={rows.length} total={total} hasMore={hasMoreRows} busy={loadingMore} error={moreError} onLoadMore={loadMoreRows} onRetry={retryMoreRows} />
          </>
        )}
        {subtab === 'upstream' && (
          <>
            {loading && rows.length === 0 ? (
              <SectionLoader text="正在加载…" />
            ) : (
              <LogTable
                tableKey="upstream"
                preferences={normalizeLogTablePreferences(UPSTREAM_COLUMNS, tablePreferences['upstream'])}
                onPreferencesChange={(value) => setTablePreferences((current) => ({ ...current, upstream: value }))}
                settingsOpen={settingsOpen === 'upstream'}
                onSettingsOpenChange={(open) => setSettingsOpen(open ? 'upstream' : null)}
                settingsTab={settingsTab}
                onSettingsTabChange={setSettingsTab}
                isNarrowViewport={isNarrowViewport}
                viewportTier={viewportTier}
                hasMore={hasMoreRows}
                loadingMore={loadingMore}
                onLoadMore={loadMoreRows}
                paused={moreError != null}
                columns={UPSTREAM_COLUMNS}
                items={rows}
                rowKey={(it) => it.id}
                onRow={(it) => openLogDetail(it.id)}
                render={renderUpstreamCell}
                empty={emptyCell('该时间范围内还没有上游调用记录', true)}
              />
            )}
            <LogTableFooter loaded={rows.length} total={total} hasMore={hasMoreRows} busy={loadingMore} error={moreError} onLoadMore={loadMoreRows} onRetry={retryMoreRows} />
          </>
        )}
        {subtab === 'sessions' && (
          <>
            {sessRevalidating && sessions.length > 0 ? (
              <div className="lg-log-sess-bar" role="status" aria-label="正在更新会话聚合">
                <RefreshCw size={13} className="lg-log-spin" aria-hidden="true" />
                <span>正在后台刷新会话统计</span>
              </div>
            ) : null}
            {sessLoading && sessions.length === 0 ? (
              <SectionLoader text="正在聚合会话…" />
            ) : (
              <LogTable
                tableKey="sessions"
                preferences={normalizeLogTablePreferences(SESSIONS_COLUMNS, tablePreferences['sessions'])}
                onPreferencesChange={(value) => setTablePreferences((current) => ({ ...current, sessions: value }))}
                settingsOpen={settingsOpen === 'sessions'}
                onSettingsOpenChange={(open) => setSettingsOpen(open ? 'sessions' : null)}
                settingsTab={settingsTab}
                onSettingsTabChange={setSettingsTab}
                isNarrowViewport={isNarrowViewport}
                viewportTier={viewportTier}
                hasMore={hasMoreSessions}
                loadingMore={sessLoadingMore}
                onLoadMore={loadMoreSessions}
                paused={sessMoreError != null}
                autoLoad={false}
                columns={SESSIONS_COLUMNS}
                items={sessions}
                rowKey={(it, idx) => it.sessionId || String(idx)}
                render={renderSessionCell}
                empty={emptyCell('该时间范围内暂无带会话 ID 的请求')}
              />
            )}
            <LogTableFooter loaded={sessions.length} total={sessTotal} hasMore={hasMoreSessions} busy={sessLoadingMore} error={sessMoreError} onLoadMore={loadMoreSessions} onRetry={retryMoreSessions} />
          </>
        )}
      </Card>

      {showExampleGuide ? <div className="lg-example-guide" role="dialog" aria-modal="true" aria-label="请求记录示例说明"><button className="lg-example-backdrop" type="button" aria-label="关闭示例说明" onClick={() => setShowExampleGuide(false)} /><Card><div className="lg-section-heading"><div><div className="lg-card-kicker">示例说明</div><h2>一条请求记录能回答什么</h2></div><button className="lg-secondary-action" type="button" onClick={() => setShowExampleGuide(false)}>关闭</button></div><div className="lg-example-fields"><div><strong>请求 ID</strong><span>用于从客户端错误定位到这一条调用。</span></div><div><strong>应用与模型</strong><span>说明谁发起请求，以及平台最终选择了哪个模型。</span></div><div><strong>状态与耗时</strong><span>判断调用是否成功、失败发生在哪里、响应用了多久。</span></div><div><strong>Token 与金额口径</strong><span>明确区分实际、估算、未计价和无用量，未知不显示为 0。</span></div></div><p>这只是字段说明，不会在当前租户中写入或伪造示例数据。</p></Card></div> : null}

      {!isDesktopSplit ? detailDrawer : null}
    </div>
  );

  if (isDesktopSplit && detailDrawer) {
    return (
      <div className="pg-logs-shell">
        {mainLogsView}
        {detailDrawer}
      </div>
    );
  }

  return mainLogsView;
}
