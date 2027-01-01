import { DurationRuler } from './DurationRuler';
import { filterDuration } from './durationScale';
// OpenRouter 风格大模型日志页主体：顶部柱状图 + 时间范围 + 4 子 tab + 表格 + 详情抽屉。
// 自包含（自己拉数据），挂在「大模型日志」tab 下。视觉走本系统 token，数据缺失项「—」。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { EChartsOption } from 'echarts';
import { EChart } from '@/components/charts/EChart';
import { Button } from '@/components/design/Button';
import { GlassCard } from '@/components/design/GlassCard';
import { SegmentPills } from '@/components/design/SegmentPills';
import { TabBar } from '@/components/design/TabBar';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { getLlmLogs, getLlmLogsMeta, getLlmLogsTimeseries, getLlmLogsSessions, getLlmLogsAppSummary } from '@/services';
import type { LlmRequestLogListItem } from '@/types/admin';
import type { LlmLogsSessionItem, LlmLogsTimeseriesPoint, LlmLogsAppSummaryItem } from '@/services/contracts/llmLogs';
import { RefreshCw, ChevronLeft, ChevronRight, SlidersHorizontal } from 'lucide-react';
import { getProtocolMeta } from '@/lib/protocolRegistry';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { MobileLogList } from './MobileLogList';
import { GenerationDetailsDrawer } from './GenerationDetailsDrawer';
import {
  DASH, LOGS_SUBTABS, type LogsSubTab, TIME_RANGE_PRESETS, rangeFromPreset,
  GENERATIONS_COLUMNS, UPSTREAM_COLUMNS, SESSIONS_COLUMNS, APP_SUMMARY_COLUMNS, type ColumnDef,
  fmtShortTime, fmtDate, fmtMs, fmtCompact, fmtRate, computeTokPerSec, statusBadgeStyle, successRateStyle, userLabel,
  deriveLifecycle,
} from './llmLogsView.helpers';

const PAGE_SIZE = 30;
const DESKTOP_NOTIFICATION_SAFE_INSET = 80;

function Chip({ label, color, bg, title }: { label: string; color: string; bg: string; title?: string }) {
  return <span title={title} className="inline-flex items-center rounded-full px-1.5 h-[18px] text-[10px] font-semibold shrink-0" style={{ color, background: bg }}>{label}</span>;
}

export function LlmGenerationsView() {
  const isMobile = useIsMobile();
  const [subtab, setSubtab] = useState<LogsSubTab>('generations');
  const [presetKey, setPresetKey] = useState('30d');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterModel, setFilterModel] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  const [meta, setMeta] = useState<{ models: string[]; statuses: string[] }>({ models: [], statuses: [] });

  // generations / upstream 共用列表数据
  const [rows, setRows] = useState<LlmRequestLogListItem[]>([]);
  const [minimum, setMinimum] = useState(0);
  const visibleRows = filterDuration(rows, minimum);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);

  // sessions
  const [sessions, setSessions] = useState<LlmLogsSessionItem[]>([]);
  const [sessTotal, setSessTotal] = useState(0);
  const [sessPage, setSessPage] = useState(1);
  const [sessLoading, setSessLoading] = useState(false);

  // 应用聚合矩阵
  const [appRows, setAppRows] = useState<LlmLogsAppSummaryItem[]>([]);
  const [appLoading, setAppLoading] = useState(false);

  // 柱状图
  const [series, setSeries] = useState<LlmLogsTimeseriesPoint[]>([]);

  const [selectedId, setSelectedId] = useState<string | null>(null);

  const range = useMemo(() => {
    const p = TIME_RANGE_PRESETS.find((x) => x.key === presetKey) ?? TIME_RANGE_PRESETS[2];
    return rangeFromPreset(p.days);
  }, [presetKey]);

  const baseParams = useMemo(() => ({
    from: range.from, to: range.to,
    model: filterModel || undefined,
    status: filterStatus || undefined,
  }), [range, filterModel, filterStatus]);

  useEffect(() => {
    getLlmLogsMeta().then((res) => {
      if (res.success && res.data) setMeta({ models: res.data.models ?? [], statuses: res.data.statuses ?? [] });
    });
  }, []);

  // 请求序号守卫：快速切筛选/翻页/tab 时丢弃过期响应，避免乱序覆盖（竞态）
  const listSeq = useRef(0);
  const sessSeq = useRef(0);
  const appSeq = useRef(0);
  const seriesSeq = useRef(0);

  const loadList = useCallback(async (p: number) => {
    const seq = ++listSeq.current;
    setLoading(true);
    const res = await getLlmLogs({ ...baseParams, page: p, pageSize: PAGE_SIZE });
    if (seq !== listSeq.current) return; // 已有更新的请求，丢弃本次
    if (res.success && res.data) { setRows(res.data.items ?? []); setTotal(res.data.total ?? 0); }
    setLoading(false);
  }, [baseParams]);

  const loadSessions = useCallback(async (p: number) => {
    const seq = ++sessSeq.current;
    setSessLoading(true);
    const res = await getLlmLogsSessions({ from: range.from, to: range.to, page: p, pageSize: PAGE_SIZE });
    if (seq !== sessSeq.current) return;
    if (res.success && res.data) { setSessions(res.data.items ?? []); setSessTotal(res.data.total ?? 0); }
    setSessLoading(false);
  }, [range]);

  const loadApps = useCallback(async () => {
    const seq = ++appSeq.current;
    setAppLoading(true);
    const res = await getLlmLogsAppSummary({ from: range.from, to: range.to });
    if (seq !== appSeq.current) return;
    if (res.success && res.data) setAppRows(res.data.items ?? []);
    setAppLoading(false);
  }, [range]);

  const loadSeries = useCallback(async () => {
    const seq = ++seriesSeq.current;
    const res = await getLlmLogsTimeseries(baseParams);
    if (seq !== seriesSeq.current) return;
    if (res.success && res.data) setSeries(res.data.items ?? []);
  }, [baseParams]);

  // 切 tab / 改筛选 / 改范围 → 重载对应数据 + 柱状图
  useEffect(() => { setPage(1); }, [baseParams]);
  useEffect(() => { loadSeries(); }, [loadSeries]);
  useEffect(() => {
    if (subtab === 'generations' || subtab === 'upstream') loadList(page);
  }, [subtab, page, loadList]);
  useEffect(() => {
    if (subtab === 'sessions') loadSessions(sessPage);
  }, [subtab, sessPage, loadSessions]);
  useEffect(() => {
    if (subtab === 'apps') loadApps();
  }, [subtab, loadApps]);

  const refresh = () => {
    loadSeries();
    if (subtab === 'sessions') loadSessions(sessPage);
    else if (subtab === 'apps') loadApps();
    else loadList(page);
  };

  // ── 柱状图 option ──
  const chartOption = useMemo(() => {
    const dates = series.map((s) => s.date.slice(5)); // MM-DD
    const counts = series.map((s) => s.count);
    const axis = 'rgba(130,130,130,0.8)';
    const grid = 'rgba(130,130,130,0.12)';
    return {
      grid: { left: 38, right: 10, top: 14, bottom: 22 },
      tooltip: { trigger: 'axis' as const, axisPointer: { type: 'shadow' as const } },
      xAxis: { type: 'category' as const, data: dates, axisLabel: { color: axis, fontSize: 10 }, axisLine: { lineStyle: { color: grid } }, axisTick: { show: false } },
      yAxis: { type: 'value' as const, axisLabel: { color: axis, fontSize: 10 }, splitLine: { lineStyle: { color: grid } } },
      series: [{ type: 'bar' as const, data: counts, itemStyle: { color: 'rgba(130,130,130,0.42)', borderRadius: [3, 3, 0, 0] as [number, number, number, number] }, barMaxWidth: 18 }],
    };
  }, [series]);

  const totalReq = useMemo(() => series.reduce((a, s) => a + s.count, 0), [series]);

  // ── 单元格渲染 ──
  const renderGenerationCell = (col: ColumnDef, it: LlmRequestLogListItem) => {
    switch (col.key) {
      case 'date': {
        const lc = deriveLifecycle(it);
        return (
          <span className="inline-flex items-center gap-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            <span title={`生命周期：${lc.label}`} className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${lc.pulse ? 'animate-pulse' : ''}`} style={{ background: lc.color }} />
            {fmtShortTime(it.startedAt)}
          </span>
        );
      }
      case 'latency': return <span className="text-xs tabular-nums text-token-secondary">{fmtMs(it.durationMs)}</span>;
      case 'model': {
        const proto = getProtocolMeta(it.protocol);
        return <span className="inline-flex items-center gap-1 min-w-0"><span className="truncate text-[11px] font-medium" style={{ color: 'var(--text-primary)' }} title={it.model}>{it.model || DASH}</span>{proto ? <Chip label={proto.label} color={proto.color} bg={proto.bg} /> : null}</span>;
      }
      case 'provider': return <span className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }} title={it.platformName || it.provider}>{it.platformName || it.provider || DASH}</span>;
      case 'app': return <span className="truncate text-[11px] font-mono" style={{ color: 'var(--text-muted)' }} title={it.appCallerCode || ''}>{it.appCallerCodeDisplayName || it.appCallerCode || DASH}</span>;
      case 'input': return <span className="tabular-nums text-[12px]" style={{ color: 'var(--text-secondary)' }}>{fmtCompact(it.inputTokens)}</span>;
      case 'output': return <span className="tabular-nums text-[12px]" style={{ color: 'var(--text-secondary)' }}>{fmtCompact(it.outputTokens)}</span>;
      case 'usage': return <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{it.requestType || DASH}</span>;
      case 'speed': { const t = computeTokPerSec(it.outputTokens, it.durationMs); return <span className="tabular-nums text-[12px]" style={{ color: 'var(--text-secondary)' }}>{t == null ? DASH : `${t}`}</span>; }
      case 'finish': return <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{it.finishReason || DASH}</span>;
      case 'user': return <span className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }} title={userLabel(it)}>{userLabel(it)}</span>;
      case 'stream': return <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{it.isStreaming == null ? DASH : (it.isStreaming ? '流式' : '非流')}</span>;
      default: return null;
    }
  };

  const renderUpstreamCell = (col: ColumnDef, it: LlmRequestLogListItem) => {
    switch (col.key) {
      case 'date': return <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>{fmtShortTime(it.startedAt)}</span>;
      case 'model': return <span className="truncate text-[11px] font-medium" style={{ color: 'var(--text-primary)' }} title={it.model}>{it.model || DASH}</span>;
      case 'provider': return <span className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>{it.platformName || it.provider || DASH}</span>;
      case 'genId': return <span className="truncate text-[11px] font-mono" style={{ color: 'var(--text-muted)' }} title={it.requestId}>{it.requestId || DASH}</span>;
      case 'status': { const s = statusBadgeStyle(it.status, it.statusCode); return <Chip label={s.label} color={s.color} bg={s.bg} />; }
      case 'fallback': return it.isFallback ? <Chip label="已降级" color="var(--accent-fg-amber)" bg="rgba(251,191,36,0.16)" title={it.expectedModel ? `期望 ${it.expectedModel}` : undefined} /> : <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>否</span>;
      case 'latency': return <span className="tabular-nums text-[12px]" style={{ color: 'var(--text-secondary)' }}>{fmtMs(it.durationMs)}</span>;
      default: return null;
    }
  };

  const renderSessionCell = (col: ColumnDef, it: LlmLogsSessionItem) => {
    switch (col.key) {
      case 'date': return <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>{fmtDate(it.start)}{it.end && it.end !== it.start ? ` ~ ${fmtShortTime(it.end)}` : ''}</span>;
      case 'sessionId': return <span className="truncate text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }} title={it.sessionId || ''}>{it.sessionId || DASH}</span>;
      case 'app': return <span className="truncate text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>{it.appCallerCode || DASH}</span>;
      case 'primaryModel': return <span className="truncate text-[11px] font-medium" style={{ color: 'var(--text-primary)' }}>{it.primaryModel || DASH}</span>;
      case 'primaryProvider': return <span className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>{it.primaryProvider || DASH}</span>;
      case 'supporting': return it.supportingModels.length ? <span className="flex flex-wrap gap-1">{it.supportingModels.slice(0, 3).map((m) => <Chip key={m} label={m} color="var(--text-secondary)" bg="rgba(148,163,184,0.14)" />)}{it.supportingModels.length > 3 ? <Chip label={`+${it.supportingModels.length - 3}`} color="var(--text-muted)" bg="rgba(148,163,184,0.1)" /> : null}</span> : <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{DASH}</span>;
      case 'requests': return <span className="tabular-nums text-[12px]" style={{ color: 'var(--text-secondary)' }}>{it.requestCount}</span>;
      default: return null;
    }
  };

  const renderAppCell = (col: ColumnDef, it: LlmLogsAppSummaryItem) => {
    switch (col.key) {
      case 'app': return <span className="truncate text-[11px] font-mono font-medium" style={{ color: 'var(--text-primary)' }} title={it.appPrefix}>{it.appPrefix || DASH}</span>;
      case 'type': return <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>{it.requestType || DASH}</span>;
      case 'requests': return <span className="tabular-nums text-[12px]" style={{ color: 'var(--text-secondary)' }}>{fmtCompact(it.requestCount)}</span>;
      case 'successRate': { const s = successRateStyle(it.successRate); return <span className="inline-flex justify-end"><Chip label={fmtRate(it.successRate)} color={s.color} bg={s.bg} title={`成功 ${it.successCount} / 共 ${it.requestCount}`} /></span>; }
      case 'failCount': return <span className="tabular-nums text-[11px]" style={{ color: it.failCount > 0 ? 'var(--semantic-danger-text)' : 'var(--text-muted)' }}>{it.failCount}</span>;
      case 'median': return <span className="tabular-nums text-[12px]" style={{ color: 'var(--text-secondary)' }}>{fmtMs(it.medianDurationMs)}</span>;
      default: return null;
    }
  };

  // ── 表格渲染器 ──
  // 桌面窄屏不挤压：外层横向滚动 + 内层 min-width，列保持可读；body 仍纵向滚动。
  function Table<T>({ columns, items, rowKey, onRow, render, empty }: {
    columns: ColumnDef[]; items: T[]; rowKey: (t: T, idx: number) => string; onRow?: (t: T) => void;
    render: (col: ColumnDef, t: T) => ReactNode; empty: ReactNode;
  }) {
    const gridCols = columns.map((c) => c.width).join(' ');
    return (
      <div className="flex-1 min-h-0 overflow-x-auto" style={{ overscrollBehavior: 'contain' }}>
        <div className="h-full flex flex-col" style={{ minWidth: Math.max(880, columns.length * 90) }}>
          <div className="grid gap-2 px-3 py-2 shrink-0" style={{ gridTemplateColumns: gridCols, borderBottom: '1px solid var(--border-subtle)' }}>
            {columns.map((c) => (
              <div key={c.key} title={c.tip} className={`text-[11px] font-medium ${c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : ''}`} style={{ color: 'var(--text-muted)' }}>
                {c.label}
              </div>
            ))}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
            {items.length === 0 ? empty : items.map((t, idx) => (
              <div
                key={rowKey(t, idx)}
                onClick={onRow ? () => onRow(t) : undefined}
                className={`grid gap-2 px-3 py-2 items-center ${onRow ? 'cursor-pointer hover-bg-soft' : ''}`}
                style={{ gridTemplateColumns: gridCols, borderBottom: '1px solid var(--border-faint)' }}
              >
                {columns.map((c) => (
                  <div key={c.key} className={`min-w-0 truncate ${c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : ''}`}>
                    {render(c, t)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const Pager = ({ p, setP, tot, busy }: { p: number; setP: (n: number) => void; tot: number; busy: boolean }) => {
    const pages = Math.max(1, Math.ceil(tot / PAGE_SIZE));
    return (
      <div
        className="shrink-0 flex items-center justify-between py-2 pl-3 text-xs md:text-[11px]"
        style={{
          color: 'var(--text-muted)',
          borderTop: '1px solid var(--border-subtle)',
          paddingRight: isMobile ? 12 : DESKTOP_NOTIFICATION_SAFE_INSET,
        }}
      >
        <span>共 {tot} 条 · 第 {p}/{pages} 页</span>
        <div className="flex items-center gap-1">
          <Button aria-label="上一页" variant="ghost" size="sm" disabled={busy || p <= 1} onClick={() => setP(p - 1)}><ChevronLeft size={14} /></Button>
          <Button aria-label="下一页" variant="ghost" size="sm" disabled={busy || p >= pages} onClick={() => setP(p + 1)}><ChevronRight size={14} /></Button>
        </div>
      </div>
    );
  };

  const busy = subtab === 'sessions' ? sessLoading : subtab === 'apps' ? appLoading : loading;
  const showRequestFilters = subtab === 'generations' || subtab === 'upstream';
  const filterCount = showRequestFilters ? [filterModel, filterStatus].filter(Boolean).length : 0;
  const selectClass = isMobile ? 'toolbar-fill h-11 w-full px-3 text-sm text-token-primary' : 'toolbar-fill h-[34px] max-w-[160px] shrink-0 px-3 text-[13px] text-token-secondary';

  const filters = (
    <>
          {(!isMobile || showRequestFilters) && <>
          <select aria-label="模型" value={filterModel} onChange={(e) => setFilterModel(e.target.value)} className={selectClass}>
            <option value="">全部模型</option>
            {meta.models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <select aria-label="状态" value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className={selectClass}>
            <option value="">全部状态</option>
            {meta.statuses.map((s) => <option key={s} value={s}>{statusBadgeStyle(s).label}</option>)}
          </select>
          </>}
          <SegmentPills ariaLabel="时间范围" options={TIME_RANGE_PRESETS.map((p) => ({ value: p.key, label: p.label }))} value={presetKey} onChange={(key) => { setPresetKey(key); setSessPage(1); }} />
    </>
  );

  if (isMobile) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center gap-2 px-1">
          <select aria-label="日志视图" className="toolbar-fill h-9 min-w-0 flex-1 px-2 text-sm font-medium text-token-primary" value={subtab} onChange={(e) => setSubtab(e.target.value as LogsSubTab)}>
            {LOGS_SUBTABS.map((tab) => <option key={tab.key} value={tab.key}>{tab.label}</option>)}
          </select>
          <button type="button" aria-label="筛选日志" onClick={() => setFiltersOpen(true)} className="mobile-tap-target inline-flex h-10 items-center gap-1.5 px-2 text-[13px] text-token-secondary">
            <SlidersHorizontal size={15} />
            {TIME_RANGE_PRESETS.find((p) => p.key === presetKey)?.label}
            {filterCount > 0 && <span className="font-semibold text-token-primary">+{filterCount}</span>}
          </button>
          <button type="button" aria-label="刷新" onClick={refresh} disabled={busy} className="mobile-tap-target grid h-10 w-10 place-items-center rounded-lg text-token-secondary active:bg-token-nested">
            <RefreshCw size={16} className={busy ? 'animate-spin motion-reduce:animate-none' : ''} />
          </button>
        </div>
        <MobileBottomSheet open={filtersOpen} onClose={() => setFiltersOpen(false)} title="筛选日志">
          <div className="flex flex-col gap-3 px-4 pb-4">
            {filters}
            <div className="flex justify-between gap-3">
              <Button variant="ghost" onClick={() => { if (showRequestFilters) { setFilterModel(''); setFilterStatus(''); setMinimum(0); } setPresetKey('30d'); setSessPage(1); }}>重置</Button>
              <Button variant="primary" onClick={() => setFiltersOpen(false)}>查看结果</Button>
            </div>
          </div>
        </MobileBottomSheet>
        {showRequestFilters && <DurationRuler compact rows={rows} minimum={minimum} onChange={setMinimum} />}
        {busy ? <MapSectionLoader text="正在加载日志…" /> : (
          <MobileLogList view={subtab} rows={visibleRows} sessions={sessions} apps={appRows} onOpen={setSelectedId} />
        )}
        {subtab === 'sessions' ? <Pager p={sessPage} setP={setSessPage} tot={sessTotal} busy={busy} />
          : subtab !== 'apps' && <Pager p={page} setP={setPage} tot={total} busy={busy} />}
        {selectedId && <GenerationDetailsDrawer logId={selectedId} onClose={() => setSelectedId(null)} />}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <TabBar
        items={LOGS_SUBTABS}
        activeKey={subtab}
        onChange={(k) => setSubtab(k as LogsSubTab)}
        actions={<>
          {filters}
          <Button variant="secondary" size="sm" aria-label="刷新" title="刷新" onClick={refresh} disabled={busy}>
            {busy ? <MapSpinner size={14} /> : <RefreshCw size={14} />}
          </Button>
        </>}
      />

      <div className="flex shrink-0 items-center gap-5">
        <div className="min-w-0 flex-1">
          <div className="px-1 text-[12px] text-token-muted">这段时间共 {totalReq} 次调用</div>
          <EChart option={chartOption as EChartsOption} height={120} />
        </div>
        {showRequestFilters && <DurationRuler rows={rows} minimum={minimum} onChange={setMinimum} />}
      </div>

      {/* 内容 */}
      <GlassCard padding="none" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {subtab === 'generations' && (
          <>
            {loading && rows.length === 0 ? <MapSectionLoader text="正在加载…" /> : (
              <Table
                columns={GENERATIONS_COLUMNS} items={visibleRows} rowKey={(it) => it.id} onRow={(it) => setSelectedId(it.id)}
                render={renderGenerationCell}
                empty={<div className="py-16 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>该时间范围内暂无请求</div>}
              />
            )}
            <Pager p={page} setP={setPage} tot={total} busy={loading} />
          </>
        )}
        {subtab === 'upstream' && (
          <>
            {loading && rows.length === 0 ? <MapSectionLoader text="正在加载…" /> : (
              <Table
                columns={UPSTREAM_COLUMNS} items={visibleRows} rowKey={(it) => it.id} onRow={(it) => setSelectedId(it.id)}
                render={renderUpstreamCell}
                empty={<div className="py-16 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>该时间范围内暂无请求</div>}
              />
            )}
            <Pager p={page} setP={setPage} tot={total} busy={loading} />
          </>
        )}
        {subtab === 'sessions' && (
          <>
            {sessLoading && sessions.length === 0 ? <MapSectionLoader text="正在聚合会话…" /> : (
              <Table
                columns={SESSIONS_COLUMNS} items={sessions} rowKey={(it, idx) => it.sessionId || String(idx)}
                render={renderSessionCell as (col: ColumnDef, t: LlmLogsSessionItem) => ReactNode}
                empty={<div className="py-16 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>该时间范围内暂无带会话 ID 的请求</div>}
              />
            )}
            <Pager p={sessPage} setP={setSessPage} tot={sessTotal} busy={sessLoading} />
          </>
        )}
        {subtab === 'apps' && (
          <>
            {appLoading && appRows.length === 0 ? <MapSectionLoader text="正在聚合应用…" /> : (
              <Table
                columns={APP_SUMMARY_COLUMNS} items={appRows} rowKey={(it, idx) => `${it.appPrefix}:${it.requestType}:${idx}`}
                render={renderAppCell as (col: ColumnDef, t: LlmLogsAppSummaryItem) => ReactNode}
                empty={<div className="py-16 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>该时间范围内暂无应用请求</div>}
              />
            )}
            <div className="shrink-0 flex items-center px-3 py-2 text-[11px]" style={{ color: 'var(--text-muted)', borderTop: '1px solid var(--border-subtle)' }}>
              <span>按应用前缀 + 类型聚合 · 共 {appRows.length} 组</span>
            </div>
          </>
        )}
      </GlassCard>

      {selectedId ? <GenerationDetailsDrawer logId={selectedId} onClose={() => setSelectedId(null)} /> : null}
    </div>
  );
}
