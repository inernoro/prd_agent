import { DurationRuler } from '@/components/llm-logs/DurationRuler';
import { filterDuration } from '@/components/llm-logs/durationScale';
import LogArchivePanel from './LogArchivePanel';
import { Badge } from '@/components/design/Badge';
import { Button } from '@/components/design/Button';
import { GlassCard } from '@/components/design/GlassCard';
import { SearchableSelect } from '@/components/design/SearchableSelect';
import { Dialog } from '@/components/ui/Dialog';
import { UserSearchSelect } from '@/components/UserSearchSelect';
import { getApiLogDetail, getApiLogs, getApiLogsMeta, getLlmLogs } from '@/services';
import type { ApiLogsListItem, ApiLogsListParams, ApiLogsMetaApp, ApiRequestLog } from '@/services/contracts/apiLogs';
import type { LlmRequestLogListItem } from '@/types/admin';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Filter,
  Hash,
  Monitor,
  Server,
  Sparkles,
  XCircle,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useSearchParams } from 'react-router-dom';

function codeBoxStyle(): React.CSSProperties {
  return {
    background: 'var(--nested-block-bg)',
    border: '1px solid var(--border-subtle)',
    borderRadius: 'var(--radius-card)',
    padding: 12,
    overflow: 'auto',
    maxHeight: '30vh',  // 限制最大高度，超出滚动
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif',
    fontSize: 12,
    lineHeight: 1.5,
    color: 'var(--text-secondary)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  };
}

function methodColor(m: string): string {
  switch (m.toUpperCase()) {
    case 'GET': return '#22c55e';
    case 'POST': return '#3b82f6';
    case 'PUT': return '#f59e0b';
    case 'PATCH': return '#a855f7';
    case 'DELETE': return '#ef4444';
    default: return '#6b7280';
  }
}

function statusCodeColor(code: number): string {
  if (code < 300) return '#22c55e';
  if (code < 400) return '#3b82f6';
  if (code < 500) return '#eab308';
  return '#ef4444';
}

function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString();
}

function fmtNum(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '—';
}

function buildMetaLabel(args: {
  clientType: string | null;
  clientId: string | null;
  appId: string | null;
  appName: string | null;
}): string {
  const clientType = (args.clientType ?? '').trim();
  const showClientType = clientType.length > 0 && clientType.toLowerCase() !== 'unknown';
  const parts: string[] = [];
  if (showClientType) {
    parts.push(args.clientId ? `${clientType}(${args.clientId})` : clientType);
  } else if (args.clientId) {
    parts.push(args.clientId);
  }
  if (args.appId || args.appName) {
    const appName = (args.appName ?? '').trim();
    parts.push(appName.length > 0 ? `app=${appName}` : 'app=unknown');
  }
  if (parts.length === 0) return '';
  return ` · ${parts.join(' · ')}`;
}

function statusBadge(statusCode: number, status?: string | null) {
  // 请求状态优先（running/timeout）
  if (status === 'running') return <Badge variant="featured" size="sm" icon={<MapSpinner size={10} />}>进行中</Badge>;
  if (status === 'timeout') return <Badge variant="warning" size="sm" icon={<AlertTriangle size={10} />}>超时</Badge>;
  // HTTP 状态码
  if (statusCode >= 200 && statusCode < 300) return <Badge variant="success" size="sm" icon={<CheckCircle size={10} />}>{statusCode} 成功</Badge>;
  if (statusCode >= 400 && statusCode < 500) return <Badge variant="danger" size="sm" icon={<XCircle size={10} />}>{statusCode} 失败</Badge>;
  if (statusCode >= 500) return <Badge variant="danger" size="sm" icon={<AlertTriangle size={10} />}>{statusCode} 异常</Badge>;
  return <Badge variant="subtle" size="sm">{statusCode || '?'}</Badge>;
}

async function copyToClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // ignore
  }
}

export default function SystemLogsTab() {
  const isMobile = useIsMobile();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchParams] = useSearchParams();
  const [loading, setLoading] = useState(true);
  const [queryError, setQueryError] = useState('');
  const runningRequest = useRef<AbortController | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const countRequest = useRef<AbortController | null>(null);
  const confirmedPreview = useRef<{ preview: string; verified: string } | null>(null);
  const upperBound = useRef<{ to: string; key: string } | null>(null);
  const [reusedRange, setReusedRange] = useState(false);
  const [orderChanged, setOrderChanged] = useState(false);
  const [items, setItems] = useState<ApiLogsListItem[]>([]);  // 非进行中的列表
  const [total, setTotal] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [countQuery, setCountQuery] = useState<{
    params: ApiLogsListParams; failed: boolean;
  } | null>(null);
  const [page, setPage] = useState(1);
  const [historyKey, setHistoryKey] = useState<string>();
  const [historyExpired, setHistoryExpired] = useState(false);
  const [pageSize] = useState(30);

  // 进行中任务（独立管理）
  const [runningItems, setRunningItems] = useState<ApiLogsListItem[]>([]);
  const [runningLoading, setRunningLoading] = useState(false);
  const [fadingOutIds, setFadingOutIds] = useState<Set<string>>(new Set());
  const prevRunningIdsRef = useRef<Set<string>>(new Set());

  const [qUserId, setQUserId] = useState(() => searchParams.get('userId') ?? '');
  const [qPath, setQPath] = useState('');
  const [qRequestId, setQRequestId] = useState('');
  const [qStatusCode, setQStatusCode] = useState('');
  const [qFrom, setQFrom] = useState('');
  const [qTo, setQTo] = useState('');

  const [metaClientTypes, setMetaClientTypes] = useState<string[]>([]);
  const [metaMethods, setMetaMethods] = useState<string[]>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  const [metaAppNames, setMetaAppNames] = useState<ApiLogsMetaApp[]>([]);
  const [metaState, setMetaState] = useState<'waiting' | 'loading' | 'ready' | 'failed'>('waiting');
  const [qClientType, setQClientType] = useState('');
  const [qMethod, setQMethod] = useState('');
  const [qAppName, setQAppName] = useState('');
  const [qDirection, setQDirection] = useState('');
  const [qStatus, setQStatus] = useState('');
  const commonStatusCodes = [200, 201, 204, 301, 302, 304, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504];
  const [excludeNoise, setExcludeNoise] = useState(true);
  const [showMore, setShowMore] = useState(false);

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ApiRequestLog | null>(null);
  const [copiedHint, setCopiedHint] = useState('');
  const [relatedLlmLogs, setRelatedLlmLogs] = useState<LlmRequestLogListItem[]>([]);
  const [relatedLlmLoading, setRelatedLlmLoading] = useState(false);

  const totalPages = total == null ? null : Math.max(1, Math.ceil(total / pageSize));
  // 新版服务给预览分配独立的分页标识。旧服务只提供首页摘要时仍等核对完成。
  const canNext = !loading && !historyExpired && (totalPages == null
    ? hasMore && (!!historyKey || !countQuery?.params.previewKey) : page < totalPages);
  const canPrevious = !loading && !historyExpired && page > 1;

  // 加载进行中任务（独立请求，用于自动刷新）
  const loadRunning = useCallback(async () => {
    // 如果用户筛选了非 running 状态，则不显示进行中区域
    if (qStatus && qStatus !== 'running') {
      setRunningItems([]);
      return;
    }
    if (runningRequest.current) return;
    const controller = new AbortController();
    runningRequest.current = controller;
    setRunningLoading(true);
    try {
      const statusCodeValue = qStatusCode.trim() ? Number(qStatusCode) : undefined;
      const statusCode = Number.isFinite(statusCodeValue ?? NaN) ? statusCodeValue : undefined;
      const res = await getApiLogs({
        page: 1,
        pageSize: 100, // 进行中任务通常不会太多
        userId: qUserId || undefined,
        path: qPath || undefined,
        requestId: qRequestId || undefined,
        statusCode,
        clientType: qClientType || undefined,
        method: qMethod || undefined,
        appName: qAppName || undefined,
        direction: qDirection || undefined,
        status: 'running', // 固定筛选进行中
        from: qFrom || undefined,
        to: qTo || undefined,
        excludeNoise: excludeNoise || undefined,
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (res.success) {
        const newItems = res.data.items;
        const newIds = new Set(newItems.map((it) => it.id));
        const prevIds = prevRunningIdsRef.current;

        // 检测完成的任务（之前存在，现在不存在）
        const completedIds = [...prevIds].filter((id) => !newIds.has(id));
        if (completedIds.length > 0) {
          // 触发消失动画
          setFadingOutIds((prev) => new Set([...prev, ...completedIds]));
          // 动画结束后移除
          setTimeout(() => {
            setFadingOutIds((prev) => {
              const next = new Set(prev);
              completedIds.forEach((id) => next.delete(id));
              return next;
            });
          }, 500);
        }

        prevRunningIdsRef.current = newIds;
        setRunningItems(newItems);
      } else {
        setQueryError(res.error?.message || '日志暂时无法读取，请缩小日期范围后重试。');
      }
    } finally {
      if (runningRequest.current === controller) runningRequest.current = null;
      if (!controller.signal.aborted) setRunningLoading(false);
    }
  }, [qUserId, qPath, qRequestId, qStatusCode, qClientType, qMethod, qAppName, qDirection, qStatus, qFrom, qTo, excludeNoise]);

  // 加载非进行中任务（分页）
  const load = useCallback(async (targetPage = 1, continueKey?: string, refining = false) => {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    let awaitingTotal = false;
    // 只有自动补入开始时间时才提示服务端核对上次结果。主动刷新不带旧标识。
    const previous = refining && qFrom && upperBound.current?.to === qTo ? upperBound.current.key : undefined;
    if (!continueKey) {
      upperBound.current = null;
      confirmedPreview.current = null;
      countRequest.current?.abort();
      countRequest.current = null;
    }
    setLoading(true);
    setQueryError('');
    const fail = (message: string) => {
      if (controller.signal.aborted) return;
      setQueryError(message);
      if (!continueKey) setCountQuery((previous) => previous && { ...previous, failed: true });
    };
    try {
      const statusCodeValue = qStatusCode.trim() ? Number(qStatusCode) : undefined;
      const statusCode = Number.isFinite(statusCodeValue ?? NaN) ? statusCodeValue : undefined;
      // 如果用户筛选了 running，则下栏不显示
      const effectiveStatus = qStatus === 'running' ? '__none__' : (qStatus || undefined);
      const params: ApiLogsListParams = {
        phase: !continueKey && targetPage === 1 && qStatus !== 'running' ? 'page' : undefined,
        historyKey: continueKey,
        previewKey: previous,
        page: targetPage,
        pageSize,
        userId: qUserId || undefined,
        path: qPath || undefined,
        requestId: qRequestId || undefined,
        statusCode,
        clientType: qClientType || undefined,
        method: qMethod || undefined,
        appName: qAppName || undefined,
        direction: qDirection || undefined,
        status: effectiveStatus,
        excludeRunning: !qStatus || qStatus !== 'running', // 排除 running
        from: qFrom || undefined,
        to: qTo || undefined,
        excludeNoise: excludeNoise || undefined,
      };
      let res = await getApiLogs(params, controller.signal);
      if (controller.signal.aborted) return;
      // 迟到的预览过期响应不能使已核对的窗口失效。仅用新标识再取用户点击的那一页。
      let requestedKey = continueKey;
      const confirmed = confirmedPreview.current;
      if (confirmed && requestedKey === confirmed.preview && !res.success && res.error?.code === 'LOG_HISTORY_EXPIRED') {
        requestedKey = confirmed.verified;
        res = await getApiLogs({ ...params, historyKey: requestedKey }, controller.signal);
        if (controller.signal.aborted) return;
      }
      // 滚动更新时旧服务可能忽略查询标识，不把它的实时页接到已有结果上。
      if (requestedKey && (res.success ? res.data.historyKey !== requestedKey : res.error?.code === 'LOG_HISTORY_EXPIRED')) {
        countRequest.current?.abort();
        countRequest.current = null;
        setCountQuery(null);
        setHistoryExpired(true);
      } else if (res.success) {
        setHistoryExpired(false);
        setPage(targetPage);
        setItems(res.data.items);
        setHasMore(res.data.hasMore === true);
        setOrderChanged(false);
        if (!continueKey) setReusedRange(!!previous && previous === res.data.previewKey && res.data.total != null);
        // 迟到的预览页只更新记录和页码，不能覆盖已核对的总数和分页标识。
        if (!continueKey || res.data.total != null) {
          setHistoryKey(res.data.historyKey);
          setTotal(res.data.total ?? null);
          if (params.phase === 'page' && res.data.total == null) {
            awaitingTotal = true;
            setCountQuery({
              params: { ...params, phase: 'total', previewKey: res.data.previewKey },
              failed: false,
            });
          } else {
            setCountQuery(null);
          }
        }
        setQueryError('');
      } else {
        fail(res.error?.message || '日志暂时无法读取，请缩小日期范围后重试。');
      }
    } catch {
      fail('日志暂时无法读取，请稍后重试。');
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        if (!awaitingTotal && !countRequest.current) setMetaState((state) => state === 'waiting' ? 'loading' : state);
      }
    }
  }, [pageSize, qUserId, qPath, qRequestId, qStatusCode, qClientType, qMethod, qAppName, qDirection, qStatus, qFrom, qTo, excludeNoise]);

  const loadDetail = async (id: string) => {
    setSelectedId(id);
    setDetailOpen(true);
    setDetailLoading(true);
    setDetail(null);
    setCopiedHint('');
    setRelatedLlmLogs([]);
    setRelatedLlmLoading(false);
    try {
      const res = await getApiLogDetail(id);
      if (res.success) {
        setDetail(res.data);
        // 如果有 requestId，则加载关联 LLM 日志
        if (res.data.requestId) {
          setRelatedLlmLoading(true);
          const llmRes = await getLlmLogs({ requestId: res.data.requestId, pageSize: 50 });
          if (llmRes.success) {
            setRelatedLlmLogs(llmRes.data.items);
          }
          setRelatedLlmLoading(false);
        }
      }
    } finally {
      setDetailLoading(false);
    }
  };

  // 翻预览页不打断同一次统计。切换筛选或离开页面时才取消两条请求。
  useEffect(() => {
    if (!countQuery || countQuery.failed) return;
    const controller = new AbortController();
    countRequest.current = controller;
    const { signal } = controller;
    const { params } = countQuery;
    // 选项与统计在服务端串行。在清理本轮统计之前启动选项加载。
    const startOptions = () => setMetaState((state) => state === 'waiting' ? 'loading' : state);
    void getApiLogs(params, signal).then(res => {
      if (signal.aborted) return;
      startOptions();
      if (!res.success && res.error?.code === 'LOG_HISTORY_EXPIRED') {
        setCountQuery(null);
        setHistoryExpired(true);
        listRequest.current?.abort();
        setLoading(false);
        return;
      }
      if (!res.success || res.data.total == null) {
        setCountQuery({ ...countQuery, failed: true });
        return;
      }
      if (!params.from && params.to && res.data.historyKey) {
        upperBound.current = { to: params.to, key: res.data.historyKey };
      }
      confirmedPreview.current = params.previewKey && res.data.historyKey && !res.data.replacePage
        ? { preview: params.previewKey, verified: res.data.historyKey } : null;
      if (res.data.replacePage) {
        // 补写造成页序变化时整体切换，不能把新首页插在旧预览页前面。
        listRequest.current?.abort();
        setLoading(false);
        setItems(res.data.items);
        setPage(1);
        setOrderChanged(true);
      }
      setHistoryKey(res.data.historyKey);
      setTotal(res.data.total);
      setCountQuery(null);
    }).catch(() => {
      if (signal.aborted) return;
      startOptions();
      setCountQuery({ ...countQuery, failed: true });
    });
    return () => {
      controller.abort();
      if (countRequest.current === controller) countRequest.current = null;
    };
  }, [countQuery]);

  // 先显示首批日志，再加载应用和客户端选项。筛选失败可独立重试，不重查列表。
  useEffect(() => {
    if (metaState !== 'loading') return;
    const controller = new AbortController();
    const { signal } = controller;
    void getApiLogsMeta(signal, { filtersOnly: true }).then((res) => {
      if (signal.aborted) return;
      if (!res.success) {
        setMetaState('failed');
        return;
      }
      setMetaClientTypes(res.data.clientTypes ?? []);
      setMetaMethods(res.data.methods ?? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
      setMetaAppNames(res.data.appNames ?? []);
      setMetaState('ready');
    }).catch(() => {
      if (!signal.aborted) setMetaState('failed');
    });
    return () => controller.abort();
  }, [metaState]);

  // 只有筛选变化才清空旧结果，翻页和刷新均等成功后再一并更新页码与记录。
  useEffect(() => {
    setPage(1);
    setHistoryKey(undefined);
    setOrderChanged(false);
    setReusedRange(false);
    setHistoryExpired(false);
    setItems([]);
    setTotal(null);
    setHasMore(false);
    setCountQuery(null);
    void load(1, undefined, true);
    return () => {
      listRequest.current?.abort();
      countRequest.current?.abort();
      listRequest.current = null;
      countRequest.current = null;
    };
  }, [load]);

  useEffect(() => {
    void loadRunning();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void loadRunning();
    }, 3000);
    return () => {
      clearInterval(interval);
      runningRequest.current?.abort();
      runningRequest.current = null;
    };
  }, [loadRunning]);

  const [minimum, setMinimum] = useState(0);
  const visibleItems = filterDuration(items, minimum);
  const mobileItems = isMobile ? [
    ...(!['completed', 'failed', 'timeout'].includes(qStatus) ? runningItems : []),
    ...(qStatus !== 'running' ? visibleItems : []),
  ] : [];

  const inputStyle: React.CSSProperties = {
    background: 'var(--bg-secondary)',
    border: '1px solid transparent',
    color: 'var(--text-primary)',
  };

  const counting = !loading && countQuery && (
    <span role="status" className="inline-flex items-center gap-1">
      {!isMobile && countQuery.params.previewKey && (countQuery.params.to ? '历史预览 · ' : '最近写入 · ')}
      {historyKey && `第 ${page} 页 · `}
      {countQuery.failed ? (
        <Button variant="ghost" size="sm" onClick={() => setCountQuery({ ...countQuery, failed: false })}>重试统计</Button>
      ) : <><MapSpinner size={12} />正在统计总数</>}
    </span>
  );

  return (
    <div className="h-full min-h-0 flex flex-col gap-4 max-md:gap-2 max-md:overflow-y-auto max-md:overscroll-contain">
      {isMobile && (
        <div className="flex shrink-0 items-center gap-2 pl-1">
          <button type="button" className="mobile-tap-target inline-flex h-10 items-center gap-1.5 text-sm font-medium text-token-primary" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((open) => !open)}>
            <Filter size={15} />{filtersOpen ? '收起筛选' : '筛选日志'}
          </button>
          <span className="ml-auto text-xs tabular-nums text-token-secondary">
            {totalPages == null ? counting : `${page} / ${totalPages} 页`}
          </span>
          <Button variant="ghost" size="sm" aria-label="上一页" disabled={!canPrevious} onClick={() => void load(page - 1, historyKey)}><ChevronRight size={16} className="rotate-180" /></Button>
          <Button variant="ghost" size="sm" aria-label="下一页" disabled={!canNext} onClick={() => void load(page + 1, historyKey)}><ChevronRight size={16} /></Button>
        </div>
      )}
      <LogArchivePanel />
      {reusedRange && !historyExpired && <p role="status" className="text-sm text-token-muted">开始时间覆盖了上次查询的全部记录，已沿用该结果。点击刷新可查看更新。</p>}
      {orderChanged && !historyExpired && <p role="status" className="text-sm text-token-muted">日志顺序已更新，已从第一页重新显示。</p>}
      {historyExpired && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-token-secondary">
          本次查询已失效，已保留当前页。请重新查询，从第一页继续查看。
          <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load()}>重新查询</Button>
        </div>
      )}
      {queryError && <p role="status" className="text-sm text-token-muted">{queryError}</p>}
      {metaState === 'failed' && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-token-secondary">
          应用和客户端筛选项未加载。
          <Button variant="secondary" size="sm" onClick={() => setMetaState('loading')}>重试筛选项</Button>
        </div>
      )}
      {(!isMobile || filtersOpen) && <GlassCard className="p-4 max-md:shrink-0">
        <div className="grid gap-3 grid-cols-2 sm:grid-cols-4 md:grid-cols-8 max-md:[&>*]:min-w-0 max-md:[&>input]:col-span-full">
          <UserSearchSelect
            value={qUserId}
            onChange={setQUserId}
            showAllOption
            allOptionLabel="用户"
            uiSize="sm"
          />
          <SearchableSelect
            value={qAppName}
            disabled={metaState !== 'ready'}
            onValueChange={setQAppName}
            options={[
              { value: '', label: metaState === 'loading' ? '应用加载中…' : '应用' },
              ...metaAppNames.map((app) => ({
                value: app.value,
                label: app.displayName !== app.value ? `${app.displayName}` : app.value,
                displayLabel: app.displayName !== app.value ? app.displayName : app.value,
                icon: <Zap size={14} style={{ color: 'var(--text-muted)', opacity: 0.7 }} />,
              })),
            ]}
            placeholder="应用"
            leftIcon={<Sparkles size={16} />}
            uiSize="sm"
            style={inputStyle}
          />
          <SearchableSelect
            value={qMethod}
            onValueChange={setQMethod}
            options={[
              { value: '', label: '方法' },
              ...metaMethods.map((m) => ({
                value: m,
                label: m,
                icon: <span className="inline-block w-2 h-2 rounded-full" style={{ background: methodColor(m) }} />,
              })),
            ]}
            placeholder="方法"
            leftIcon={<Server size={16} />}
            uiSize="sm"
            style={inputStyle}
          />
          <SearchableSelect
            value={qStatusCode}
            onValueChange={setQStatusCode}
            options={[
              { value: '', label: '状态码' },
              ...commonStatusCodes.map((code) => ({
                value: String(code),
                label: String(code),
                icon: <span className="inline-block w-2 h-2 rounded-full" style={{ background: statusCodeColor(code) }} />,
              })),
            ]}
            placeholder="状态码"
            leftIcon={<Hash size={16} />}
            uiSize="sm"
            style={inputStyle}
          />
          <SearchableSelect
            value={qStatus}
            onValueChange={setQStatus}
            options={[
              { value: '', label: '请求状态' },
              { value: 'running', label: '进行中', icon: <span className="inline-block w-2 h-2 rounded-full" style={{ background: '#3b82f6' }} /> },
              { value: 'completed', label: '完成', icon: <span className="inline-block w-2 h-2 rounded-full" style={{ background: '#22c55e' }} /> },
              { value: 'failed', label: '失败', icon: <span className="inline-block w-2 h-2 rounded-full" style={{ background: '#ef4444' }} /> },
              { value: 'timeout', label: '超时', icon: <span className="inline-block w-2 h-2 rounded-full" style={{ background: '#eab308' }} /> },
            ]}
            placeholder="请求状态"
            leftIcon={<CheckCircle size={16} />}
            uiSize="sm"
            style={inputStyle}
          />
          <div className="relative">
            <Server size={16} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
            <input
              value={qPath}
              onChange={(e) => setQPath(e.target.value)}
              className="h-9 w-full rounded-lg pl-9 pr-3 text-sm outline-none"
              style={inputStyle}
              placeholder="path"
            />
          </div>
          <div className="relative">
            <Hash size={16} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
            <input
              value={qRequestId}
              onChange={(e) => setQRequestId(e.target.value)}
              className="h-9 w-full rounded-lg pl-9 pr-3 text-sm outline-none"
              style={inputStyle}
              placeholder="requestId"
            />
          </div>
          <button
            type="button"
            onClick={() => setShowMore((v) => !v)}
            className="h-9 flex items-center justify-center gap-1 rounded-lg text-sm cursor-pointer transition-colors hover:brightness-110"
            style={{ ...inputStyle, color: 'var(--text-secondary)' }}
          >
            更多
            <ChevronDown size={14} className={`transition-transform ${showMore ? 'rotate-180' : ''}`} />
          </button>
          {showMore && (
            <>
              <SearchableSelect
                value={qClientType}
                disabled={metaState !== 'ready'}
                onValueChange={setQClientType}
                options={[
                  { value: '', label: metaState === 'loading' ? '客户端加载中…' : '客户端' },
                  ...metaClientTypes.map((t) => ({
                    value: t,
                    label: t,
                    icon: <Monitor size={14} style={{ color: 'var(--text-muted)', opacity: 0.7 }} />,
                  })),
                ]}
                placeholder="客户端"
                leftIcon={<Monitor size={16} />}
                uiSize="sm"
                style={inputStyle}
              />
              <SearchableSelect
                value={qDirection}
                onValueChange={setQDirection}
                options={[
                  { value: '', label: '方向' },
                  { value: 'inbound', label: '入站', icon: <ArrowDownLeft size={14} style={{ color: '#3b82f6' }} /> },
                  { value: 'outbound', label: '出站', icon: <ArrowUpRight size={14} style={{ color: '#f59e0b' }} /> },
                ]}
                placeholder="方向"
                leftIcon={<ArrowDownLeft size={16} />}
                uiSize="sm"
                style={inputStyle}
              />
              <input
                type="datetime-local"
                value={qFrom}
                onChange={(e) => setQFrom(e.target.value)}
                className="h-9 w-full rounded-lg px-3 text-sm outline-none"
                style={inputStyle}
                placeholder="开始时间"
              />
              <input
                type="datetime-local"
                value={qTo}
                onChange={(e) => setQTo(e.target.value)}
                className="h-9 w-full rounded-lg px-3 text-sm outline-none"
                style={inputStyle}
                placeholder="结束时间"
              />
            </>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {totalPages == null ? (!isMobile && counting) : `共 ${total} 条 · 第 ${page}/${totalPages} 页`}
            </div>
            <label className="flex items-center gap-1.5 text-xs cursor-pointer select-none" style={{ color: 'var(--text-secondary)' }}>
              <input
                type="checkbox"
                checked={excludeNoise}
                onChange={(e) => setExcludeNoise(e.target.checked)}
                className="w-3.5 h-3.5 rounded accent-[var(--color-primary)]"
              />
              过滤噪声日志
            </label>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => {
              // 输入改变时已经自动查询。再次应用沿用当前结果，显式刷新才读取新增记录。
              if (!historyKey || historyExpired) void load();
              else if (page !== 1 || queryError) void load(1, historyKey);
              setFiltersOpen(false);
            }} disabled={loading}>
              <Filter size={16} />
              应用过滤
            </Button>
            {historyKey && !countQuery && !historyExpired && (
              <Button variant="ghost" size="sm" disabled={loading} onClick={() => { void load(); setFiltersOpen(false); }}>
                刷新
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setMinimum(0);
                setQUserId('');
                setQPath('');
                setQRequestId('');
                setQClientType('');
                setQMethod('');
                setQStatusCode('');
                setQAppName('');
                setQDirection('');
                setQStatus('');
                setQFrom('');
                setQTo('');
              }}
              disabled={loading}
            >
              清空
            </Button>
            {!isMobile && <>
            <Button variant="secondary" size="sm" onClick={() => void load(page - 1, historyKey)} disabled={!canPrevious}>
              上一页
            </Button>
            <Button variant="secondary" size="sm" onClick={() => void load(page + 1, historyKey)} disabled={!canNext}>
              下一页
            </Button>
            </>}
          </div>
        </div>
      </GlassCard>}

      {qStatus !== 'running' && (items.length > 0 || minimum > 0) && (
        <div className="w-full max-w-[410px] shrink-0">
          <DurationRuler compact rows={items} minimum={minimum} onChange={setMinimum} />
        </div>
      )}
      {isMobile ? (
        <div key={page} className="min-h-[240px] flex-1 divide-y divide-token-subtle overflow-y-auto">
          {loading && <div className="flex items-center justify-center gap-2 py-6 text-sm text-token-muted"><MapSpinner size={16} />加载中…</div>}
          {!loading && mobileItems.length === 0 && !queryError && <p className="py-6 text-center text-sm text-token-muted">当前条件下暂无日志</p>}
          {mobileItems.map((it) => (
            <button type="button" key={it.id} onClick={() => void loadDetail(it.id)} className="block w-full space-y-1.5 px-2 py-3 text-left active:bg-token-nested">
              <span className="flex items-center gap-2">
                {statusBadge(it.statusCode, it.status)}
                <span className="ml-auto text-xs tabular-nums text-token-secondary">{formatLocalTime(it.startedAt)}</span>
              </span>
              <span className="line-clamp-2 break-all text-sm font-semibold text-token-primary">{it.method} {it.path}</span>
              <span className="flex items-center gap-3 text-[13px] text-token-secondary">
                <span className="flex-1 truncate">{it.apiSummary || buildMetaLabel(it) || it.username}</span>
                {it.durationMs != null && <span>{fmtNum(it.durationMs)} ms</span>}
              </span>
            </button>
          ))}
        </div>
      ) : <GlassCard className="p-4 flex-1 min-h-0 flex flex-col overflow-hidden">
        {/* 进行中任务区域（上栏） */}
        {(runningItems.length > 0 || fadingOutIds.size > 0) && qStatus !== 'completed' && qStatus !== 'failed' && qStatus !== 'timeout' && (
          <div
            className="mb-3 rounded-xl p-3"
            style={{
              background: 'linear-gradient(135deg, rgba(59, 130, 246, 0.1) 0%, rgba(147, 51, 234, 0.08) 100%)',
              border: '1px solid rgba(59, 130, 246, 0.3)',
              maxHeight: '50%',
              overflow: 'auto',
            }}
          >
            <div className="flex items-center gap-2 mb-3">
              <Zap size={14} style={{ color: 'rgba(59, 130, 246, 0.9)' }} />
              <span className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                进行中 ({runningItems.length})
              </span>
              {runningLoading && <MapSpinner size={12} color="var(--text-muted)" />}
            </div>
            <div className="grid gap-2">
              {runningItems.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  onClick={() => void loadDetail(it.id)}
                  className={`text-left rounded-lg px-3 py-2 transition-all hover-bg-soft ${
                    fadingOutIds.has(it.id) ? 'animate-fade-out' : ''
                  }`}
                  style={{
                    background: 'var(--bg-card-hover)',
                    border: '1px solid rgba(59, 130, 246, 0.2)',
                    animation: fadingOutIds.has(it.id) ? 'fadeOut 0.5s ease-out forwards' : undefined,
                  }}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex items-center gap-2">
                      {statusBadge(it.statusCode, it.status)}
                      <span className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {it.method} {it.path}
                      </span>
                      <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {buildMetaLabel(it)}
                      </span>
                    </div>
                    <div className="text-[11px] flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
                      <Clock size={12} className="animate-pulse" />
                      {formatLocalTime(it.startedAt)}
                    </div>
                  </div>
                  <div className="mt-1 text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                    {it.username ?? it.userId}{it.clientIp ? ` · IP=${it.clientIp}` : ''}{it.groupId ? ` · groupId=${it.groupId}` : ''}{it.sessionId ? ` · sessionId=${it.sessionId}` : ''}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 已完成任务区域（下栏） */}
        {qStatus !== 'running' && (
          <div className="flex-1 min-h-0 overflow-auto grid gap-2 content-start">
            {loading && (
              <div className="text-sm flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
                <MapSpinner size={16} />
                加载中…
              </div>
            )}
            {!loading && !queryError && visibleItems.length === 0 && (
              <div className="text-sm" style={{ color: 'var(--text-muted)' }}>暂无数据</div>
            )}
            {visibleItems.map((it) => (
              <button
                key={it.id}
                type="button"
                onClick={() => void loadDetail(it.id)}
                className="text-left rounded-xl px-3 py-2 transition-colors hover-bg-soft"
                style={{ border: '1px solid var(--border-subtle)' }}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex items-center gap-2">
                    {statusBadge(it.statusCode, it.status)}
                    <span className="text-[12px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {it.method} {it.path}
                    </span>
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {buildMetaLabel(it)}
                    </span>
                  </div>
                  <div className="text-[11px] flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
                    <Clock size={12} />
                    {formatLocalTime(it.startedAt)}{it.durationMs != null ? ` · ${fmtNum(it.durationMs)}ms` : ''}
                  </div>
                </div>
                <div className="mt-1 text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                  {it.username ?? it.userId}{it.clientIp ? ` · IP=${it.clientIp}` : ''}{it.groupId ? ` · groupId=${it.groupId}` : ''}{it.sessionId ? ` · sessionId=${it.sessionId}` : ''}{it.apiSummary ? ` · ${it.apiSummary}` : ''}
                </div>
                {(it.requestBodyPreview || it.curlPreview) && (
                  <div className="mt-2 text-[11px] grid gap-1">
                    {it.requestBodyPreview && (
                      <div className="truncate" style={{ color: 'rgba(165,180,252,0.85)' }}>
                        req：{it.requestBodyPreview}{it.requestBodyTruncated ? '（截断）' : ''}
                      </div>
                    )}
                    {it.curlPreview && (
                      <div className="truncate" style={{ color: 'rgba(165,180,252,0.65)' }}>
                        curl：{it.curlPreview}
                      </div>
                    )}
                  </div>
                )}
              </button>
            ))}
          </div>
        )}

        {/* 淡出动画样式 */}
        <style>{`
          @keyframes fadeOut {
            0% { opacity: 1; transform: translateX(0); }
            100% { opacity: 0; transform: translateX(20px); }
          }
        `}</style>
      </GlassCard>}

      <Dialog
        open={detailOpen}
        onOpenChange={(open) => setDetailOpen(open)}
        title="API 请求日志详情"
        maxWidth={980}
        content={
          <div className="space-y-3 max-md:[overflow-wrap:anywhere]">
          <div className="flex items-center justify-between gap-3 max-md:flex-wrap">
            <div className="min-w-0">
              <div className="text-sm font-semibold md:truncate" style={{ color: 'var(--text-primary)' }}>
                {detail?.method || '-'} {detail?.path || '-'}
              </div>
              <div className="text-xs md:truncate" style={{ color: 'var(--text-muted)' }}>
                id={selectedId || '-'} · requestId={detail?.requestId || '-'} · {detail?.username ? `${detail.username} (${detail.userId})` : `userId=${detail?.userId || '-'}`}{detail?.clientIp ? ` · IP=${detail.clientIp}` : ''}
              </div>
            </div>
            {detail?.curl && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  void copyToClipboard(detail.curl || '');
                  setCopiedHint('已复制 curl');
                  setTimeout(() => setCopiedHint(''), 1200);
                }}
              >
                <Copy size={16} />
                复制 curl
              </Button>
            )}
          </div>

          {copiedHint && (
            <div className="text-xs" style={{ color: 'rgba(34,197,94,0.95)' }}>{copiedHint}</div>
          )}

          {detailLoading && (
            <div className="text-sm flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
              <MapSpinner size={16} />
              加载详情中…
            </div>
          )}

          {!detailLoading && detail && (
            <>
              <div className="grid gap-2 md:grid-cols-3">
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  status：{detail.statusCode} · durationMs：{fmtNum(detail.durationMs)}
                </div>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  startedAt：{formatLocalTime(detail.startedAt)}
                </div>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  client：{detail.clientType || '—'}{detail.clientId ? `(${detail.clientId})` : ''} · app：{detail.appId || detail.appName ? (detail.appName || 'unknown') : '—'}{detail.appId ? `(${detail.appId})` : ''}
                </div>
              </div>

              <div className="grid gap-2 md:grid-cols-2">
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  IP：{detail.clientIp || '—'}
                </div>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  UserAgent：{detail.userAgent || '—'}
                </div>
              </div>

              {detail.requestBody && (
                <div>
                  <div className="text-xs font-semibold mb-2" style={{ color: 'var(--text-primary)' }}>
                    Request Body{detail.requestBodyTruncated ? '（已截断）' : ''}
                  </div>
                  <div style={codeBoxStyle()}>{detail.requestBody}</div>
                </div>
              )}

              {detail.responseBody && (
                <div>
                  <div className="text-xs font-semibold mb-2" style={{ color: 'var(--text-primary)' }}>
                    Response Body{detail.responseBodyTruncated ? '（已截断）' : ''}{detail.responseBodyBytes ? ` · ${detail.responseBodyBytes} bytes` : ''}
                  </div>
                  <div style={codeBoxStyle()}>{detail.responseBody}</div>
                </div>
              )}

              {detail.curl && (
                <div>
                  <div className="text-xs font-semibold mb-2" style={{ color: 'var(--text-primary)' }}>cURL</div>
                  <div style={codeBoxStyle()}>{detail.curl}</div>
                </div>
              )}

              {/* 关联 LLM 日志 */}
              {detail.requestId && (
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <div className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                      关联 LLM 日志（通过 requestId 查询）
                    </div>
                    <a
                      href={`/llm-logs?requestId=${encodeURIComponent(detail.requestId)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1 text-xs hover:underline"
                      style={{ color: 'var(--text-link)' }}
                    >
                      查看关联日志
                      <ChevronRight size={12} />
                    </a>
                  </div>
                  <div
                    style={{
                      background: 'var(--nested-block-bg)',
                      border: '1px solid transparent',
                      borderRadius: 'var(--radius-control)',
                      padding: 12,
                      maxHeight: '20vh',
                      overflow: 'auto',
                    }}
                  >
                    {relatedLlmLoading ? (
                      <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                        <MapSpinner size={14} />
                        加载中...
                      </div>
                    ) : relatedLlmLogs.length === 0 ? (
                      <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        未找到关联的 LLM 请求日志
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                          找到 {relatedLlmLogs.length} 条关联的 LLM 请求日志
                        </div>
                        {relatedLlmLogs.map((llm) => (
                          <div
                            key={llm.id}
                            className="flex items-center gap-3 text-xs p-2 rounded-lg"
                            style={{ background: 'var(--bg-card-hover)' }}
                          >
                            <Badge
                              variant={llm.status === 'succeeded' ? 'success' : llm.status === 'failed' ? 'subtle' : 'new'}
                              size="sm"
                            >
                              {llm.status === 'succeeded' ? '成功' : llm.status === 'failed' ? '失败' : llm.status === 'running' ? '运行中' : llm.status}
                            </Badge>
                            <span style={{ color: 'var(--text-primary)' }}>{llm.model || '—'}</span>
                            <span style={{ color: 'var(--text-muted)' }}>
                              {(llm.inputTokens ?? 0) + (llm.outputTokens ?? 0)} tokens
                            </span>
                            <span style={{ color: 'var(--text-muted)' }}>
                              {llm.durationMs != null ? `${(llm.durationMs / 1000).toFixed(1)}s` : '—'}
                            </span>
                            {llm.appCallerCode && (
                              <span style={{ color: 'var(--text-muted)' }}>{llm.appCallerCode}</span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
          </div>
        }
      />
    </div>
  );
}
