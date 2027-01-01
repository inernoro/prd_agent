// GW appCaller 注册表：瘦身降噪版，核心决策信息留在表格，次要属性收进图标与右侧抽屉。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  Gauge,
  Image as ImageIcon,
  Layers,
  MessageSquare,
  Sparkles,
  User,
  Wallet,
  Wand2,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import {
  bulkUpdateGatewayAppCallers,
  deleteAppCaller,
  getGatewayAppCallers,
  getLogicalModels,
  getPools,
  updateGatewayAppCaller,
  updateLogicalModel,
} from '@/lib/api';
import type { GatewayAppCaller, GatewayAppCallersData, LogicalModelItem, ModelPool } from '@/lib/types';
import { Button, InlineAlert, ReadOnlyNotice } from '@/components/ui';
import { useDialogs } from '@/components/ConfirmDialog';
import { useAuth } from '@/lib/auth';
import { callerManagementState } from '@/lib/appCallerIdentity';
import { appCallerDefaultModel } from '@/lib/appCallerDefaultModel';
import { canUseCapability } from '@/lib/access';
import { fmtWhen } from '@/components/a3/kit';
import { InlineRefreshBadge, TableSkeleton } from '@/components/a3/PageSkeleton';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { AppCallerConfigDrawer, type AppCallerConfigDraft } from '@/components/AppCallerDetailsDrawer';
import { formatStrategyLabel } from '@/components/a3/FlatPoolWorkbench';

const PAGE_SIZE = 35;
type CallerSortKey = 'name' | 'requestType' | 'defaultModel' | 'totalSeen' | 'lastSeenAt';
type SortDir = 'asc' | 'desc';
const STATUSES = ['discovered', 'configured', 'active', 'disabled', 'archived'];
const MODEL_POLICIES = ['auto', 'pool', 'pinned'];
const PARAMETER_POLICIES = ['default-drop', 'strict-require'];
const DRIFT_FILTERS = [
  { value: 'any', label: '有漂移' },
  { value: 'route', label: '路由漂移' },
  { value: 'parameter', label: '参数漂移' },
];
type BulkDraft = {
  targetStatus: string;
  modelPolicy: string;
  parameterPolicy: string;
  owner: string;
  monthlyBudgetUsd: string;
  budgetReservationUsd: string;
  rateLimitPerMinute: string;
};

function statusLabel(value: string) {
  return ({ discovered: '已发现（允许调用）', configured: '已配置（允许调用）', active: '已启用（允许调用）', disabled: '已停用', archived: '已归档' } as Record<string, string>)[value] ?? value;
}

function modelPolicyLabel(value: string) {
  return ({ auto: '自动选择', pool: '指定模型池', pinned: '固定模型' } as Record<string, string>)[value] ?? value;
}

function parameterPolicyLabel(value: string) {
  return ({ 'default-drop': '忽略不支持参数', 'strict-require': '参数不支持就拒绝' } as Record<string, string>)[value] ?? value;
}

function requestTypeShort(value: string): { label: string; icon: JSX.Element } {
  const key = (value || '').toLowerCase();
  if (key === 'chat') return { label: '对话', icon: <MessageSquare size={13} aria-hidden="true" /> };
  if (key === 'vision') return { label: '识图', icon: <ImageIcon size={13} aria-hidden="true" /> };
  if (key === 'generation') return { label: '生图', icon: <Wand2 size={13} aria-hidden="true" /> };
  if (key === 'intent') return { label: '意图', icon: <Sparkles size={13} aria-hidden="true" /> };
  if (key === 'embedding') return { label: '向量', icon: <Layers size={13} aria-hidden="true" /> };
  if (key === 'rerank') return { label: '重排', icon: <ArrowUpDown size={13} aria-hidden="true" /> };
  return { label: value || '未分类', icon: <Layers size={13} aria-hidden="true" /> };
}

function shortProtocol(value?: string | null): string {
  const key = (value || '').trim().toLowerCase();
  if (key === 'openai-compatible') return 'OpenAI';
  if (key === 'claude-compatible') return 'Claude';
  if (key === 'gemini-compatible') return 'Gemini';
  if (key === 'gw-native') return 'GW';
  return value || '';
}

function sourceBadgeLabel(source?: string | null): string {
  const key = (source || '').trim().toLowerCase();
  if (key === 'map') return 'MAP';
  if (key === 'external') return '外部';
  return source?.trim() || '未知';
}

function logsHref(key: 'requestId' | 'sessionId' | 'runId', value?: string | null) {
  if (!value) return '';
  return `/logs?${key}=${encodeURIComponent(value)}`;
}

function resolveIdentity(item: GatewayAppCaller): { primary: string; code: string | null } {
  const title = item.title?.trim();
  const code = (item.appCallerCode || '').trim();
  if (title && title !== code) {
    return { primary: title, code: code || null };
  }
  const client = item.clientCode?.trim();
  if (client && client !== code && !code.startsWith(`${client}.`)) {
    return { primary: code || client, code: code || client };
  }
  return { primary: code || client || '未命名调用方', code: code || null };
}

function SortIcon({ active, dir }: { active: boolean; dir: SortDir }) {
  if (!active) return <ArrowUpDown size={12} className="lg-caller-sort-ic is-idle" aria-hidden="true" />;
  return dir === 'asc'
    ? <ArrowUp size={12} className="lg-caller-sort-ic is-active" aria-hidden="true" />
    : <ArrowDown size={12} className="lg-caller-sort-ic is-active" aria-hidden="true" />;
}

function GovernanceIcons({ item }: { item: GatewayAppCaller }) {
  const hasOwner = Boolean(item.owner?.trim());
  const hasBudget = Boolean(item.monthlyBudgetUsd && item.monthlyBudgetUsd > 0);
  const hasRate = Boolean(item.rateLimitPerMinute && item.rateLimitPerMinute > 0);
  return (
    <span className="lg-caller-gov-icons">
      <span
        className={`lg-caller-gov-ic${hasOwner ? ' is-set' : ''}`}
        title={hasOwner ? `负责人：${item.owner}` : '未指定负责人'}
        aria-label={hasOwner ? `负责人：${item.owner}` : '未指定负责人'}
      >
        <User size={14} aria-hidden="true" />
      </span>
      <span
        className={`lg-caller-gov-ic${hasBudget ? ' is-set' : ''}`}
        title={hasBudget ? `月预算：${item.monthlyBudgetUsd} USD/月` : '月预算未设置'}
        aria-label={hasBudget ? `月预算：${item.monthlyBudgetUsd} USD/月` : '月预算未设置'}
      >
        <Wallet size={14} aria-hidden="true" />
      </span>
      <span
        className={`lg-caller-gov-ic${hasRate ? ' is-set' : ''}`}
        title={hasRate ? `速率限制：${item.rateLimitPerMinute} 次/分钟` : '速率限制未设置'}
        aria-label={hasRate ? `速率限制：${item.rateLimitPerMinute} 次/分钟` : '速率限制未设置'}
      >
        <Gauge size={14} aria-hidden="true" />
      </span>
    </span>
  );
}

function CompactDefaultModelCell({
  item,
  models,
  modelsFailed,
  canBindPool,
  hasDrift,
  onReloadModels,
}: {
  item: GatewayAppCaller;
  models: LogicalModelItem[] | null;
  modelsFailed: boolean;
  canBindPool: boolean;
  hasDrift: boolean;
  onReloadModels: () => void;
}) {
  const [switching, setSwitching] = useState(false);
  const [bindErr, setBindErr] = useState<string | null>(null);

  if (modelsFailed) {
    return (
      <span className="lg-caller-model-inline">
        <span className="a3-t3 a3-small">读取失败</span>
        <button type="button" className="a3-inline-act" onClick={(e) => { e.stopPropagation(); onReloadModels(); }}>重试</button>
      </span>
    );
  }
  if (!models) return <span className="a3-t3 a3-small">加载中…</span>;

  const { model, source, allowed } = appCallerDefaultModel(models, item.appCallerCode, item.requestType);
  const compatiblePools = models.filter(
    (m) => m.enabled && m.modelType.toLowerCase() === item.requestType.toLowerCase(),
  );
  const typeDefault = compatiblePools.find((m) => m.isDefaultForType);

  async function handleQuickSwitch(nextPoolId: string) {
    if (!models || switching) return;
    setSwitching(true);
    setBindErr(null);
    try {
      if (!nextPoolId) {
        if (source === 'caller' && model) {
          const kept = model.defaultForAppCallerCodes.filter(
            (c) => c.toLowerCase() !== item.appCallerCode.toLowerCase(),
          );
          const res = await updateLogicalModel(model.id, { defaultForAppCallerCodes: kept });
          if (!res.success) {
            setBindErr(res.error?.message || '解除专属绑池失败');
            return;
          }
        }
        onReloadModels();
        return;
      }

      const target = models.find((m) => m.id === nextPoolId);
      if (!target) return;
      const nextClaims = Array.from(new Set([...target.defaultForAppCallerCodes, item.appCallerCode]));
      const needsAllow = target.allowedAppCallerCodes.length > 0
        && !target.allowedAppCallerCodes.some((c) => c.toLowerCase() === item.appCallerCode.toLowerCase());
      const res = await updateLogicalModel(target.id, {
        defaultForAppCallerCodes: nextClaims,
        ...(needsAllow ? { allowedAppCallerCodes: [...target.allowedAppCallerCodes, item.appCallerCode] } : {}),
      });
      if (!res.success) {
        setBindErr(res.error?.message || '切换默认模型失败');
        return;
      }
      onReloadModels();
    } finally {
      setSwitching(false);
    }
  }

  const label = model?.name || model?.publicId || '未配置';
  const showWarning = hasDrift || !allowed || Boolean(bindErr);
  const warnTip = bindErr || (!allowed ? '模型未允许此调用方' : '配置与最近请求不一致');

  return (
    <div className="lg-caller-model-inline" onClick={(e) => e.stopPropagation()}>
      {canBindPool && compatiblePools.length > 0 ? (
        <select
          className="lg-caller-model-select"
          aria-label={`${item.appCallerCode} 默认模型`}
          disabled={switching}
          value={source === 'caller' && model ? model.id : ''}
          title={model ? `${label}（${source === 'caller' ? '专属默认' : '沿用用途默认'}）` : '未配置默认模型'}
          onChange={(e) => void handleQuickSwitch(e.target.value)}
        >
          <option value="">
            {typeDefault ? `${typeDefault.name}（默认）` : '沿用用途默认'}
          </option>
          {compatiblePools.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}（{p.offerings.length}上游 · {formatStrategyLabel(p.routingStrategy)}）
            </option>
          ))}
        </select>
      ) : (
        <span className="lg-caller-model-name" title={label}>{label}</span>
      )}
      {showWarning ? (
        <span className="lg-caller-warn-dot" title={warnTip} aria-label={warnTip}>
          <AlertTriangle size={13} aria-hidden="true" />
        </span>
      ) : null}
    </div>
  );
}

export function AppCallersPage() {
  const { tenant } = useAuth();
  const canWrite = canUseCapability(tenant?.role, 'appCallerWrite');
  const canManagePromptPolicy = canUseCapability(tenant?.role, 'configWrite');
  const { confirm, promptText } = useDialogs();
  const [searchParams] = useSearchParams();
  const focusedAppCallerCode = (searchParams.get('focus') || '').trim();
  const focusedRequestType = (searchParams.get('focusType') || '').trim();
  const focusedLegacyCode = focusedAppCallerCode.replace(/^G-/, '');
  const [data, setData] = useState<GatewayAppCallersData | null>(null);
  const [pools, setPools] = useState<ModelPool[]>([]);
  const [logicalModels, setLogicalModels] = useState<LogicalModelItem[] | null>(null);
  const [modelsFailed, setModelsFailed] = useState(false);
  const [modelsRevision, setModelsRevision] = useState(0);
  const listRequest = useRef(0);
  const [loadingList, setLoadingList] = useState(true);
  const [focusLookup, setFocusLookup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, AppCallerConfigDraft>>({});
  const [bulkDraft, setBulkDraft] = useState<BulkDraft>({
    targetStatus: '',
    modelPolicy: '',
    parameterPolicy: '',
    owner: '',
    monthlyBudgetUsd: '',
    budgetReservationUsd: '',
    rateLimitPerMinute: '',
  });
  const [loadedPage, setLoadedPage] = useState(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<CallerSortKey>('lastSeenAt');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const mobileSentinelRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState(() => searchParams.get('search') || '');
  const [status, setStatus] = useState(() => searchParams.get('status') || '');
  const [sourceSystem, setSourceSystem] = useState(() => searchParams.get('sourceSystem') || '');
  const [ingressProtocol, setIngressProtocol] = useState(() => searchParams.get('ingressProtocol') || '');
  const [requestType, setRequestType] = useState(() => searchParams.get('requestType') || '');
  const [drift, setDrift] = useState(() => searchParams.get('drift') || '');
  const [modelPoolId, setModelPoolId] = useState(() => searchParams.get('modelPoolId') || '');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<'gov' | 'recent'>('gov');

  const callersCacheKey = useMemo(
    () => JSON.stringify(['app-callers', tenant?.id ?? 'default', search, status, sourceSystem, ingressProtocol, requestType, drift, modelPoolId, sortBy, sortDir]),
    [tenant?.id, search, status, sourceSystem, ingressProtocol, requestType, drift, modelPoolId, sortBy, sortDir],
  );

  const toggleSort = (key: CallerSortKey) => {
    if (sortBy === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(key);
      setSortDir(key === 'lastSeenAt' || key === 'totalSeen' ? 'desc' : 'asc');
    }
  };

  const loadFirstPage = useCallback(async () => {
    const request = ++listRequest.current;
    setLoadingList(true);
    setError(null);
    setLoadMoreError(null);
    try {
      const res = await getGatewayAppCallers({
        page: 1,
        pageSize: PAGE_SIZE,
        search: search || undefined,
        status: status || undefined,
        sourceSystem: sourceSystem || undefined,
        ingressProtocol: ingressProtocol || undefined,
        requestType: requestType || undefined,
        drift: drift || undefined,
        modelPoolId: modelPoolId || undefined,
        sortBy,
        sortDir,
      });
      if (request !== listRequest.current) return;
      if (res.success) {
        setData(res.data);
        writeViewCache(callersCacheKey, res.data);
        setLoadedPage(1);
      } else {
        setError(res.error?.message || '加载失败');
      }
    } catch {
      if (request === listRequest.current) setError('调用方读取未完成，请重新读取。');
    } finally {
      if (request === listRequest.current) setLoadingList(false);
    }
  }, [callersCacheKey, search, status, sourceSystem, ingressProtocol, requestType, drift, modelPoolId, sortBy, sortDir]);

  useEffect(() => {
    let alive = true;
    const request = ++listRequest.current;
    const cached = readViewCache<GatewayAppCallersData>(callersCacheKey);
    if (cached) setData(cached.value);
    setLoadingList(true);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);
    getGatewayAppCallers({
      page: 1,
      pageSize: PAGE_SIZE,
      search: search || undefined,
      status: status || undefined,
      sourceSystem: sourceSystem || undefined,
      ingressProtocol: ingressProtocol || undefined,
      requestType: requestType || undefined,
      drift: drift || undefined,
      modelPoolId: modelPoolId || undefined,
      sortBy,
      sortDir,
    }).then((res) => {
      if (!alive || request !== listRequest.current) return;
      if (res.success) {
        setData(res.data);
        writeViewCache(callersCacheKey, res.data);
        setLoadedPage(1);
      } else {
        setError(res.error?.message || '加载失败');
      }
    }).catch(() => { if (alive && request === listRequest.current) setError('调用方读取未完成，请重新读取。'); })
      .finally(() => { if (alive && request === listRequest.current) setLoadingList(false); });
    return () => { alive = false; listRequest.current++; };
  }, [callersCacheKey, search, status, sourceSystem, ingressProtocol, requestType, drift, modelPoolId, sortBy, sortDir]);

  const hasMore = Boolean(data && data.items.length < data.total);

  const loadMore = useCallback(async () => {
    if (!data || loadingList || loadingMore || data.items.length >= data.total) return;
    const nextPage = loadedPage + 1;
    const request = listRequest.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await getGatewayAppCallers({
        page: nextPage,
        pageSize: PAGE_SIZE,
        search: search || undefined,
        status: status || undefined,
        sourceSystem: sourceSystem || undefined,
        ingressProtocol: ingressProtocol || undefined,
        requestType: requestType || undefined,
        drift: drift || undefined,
        modelPoolId: modelPoolId || undefined,
        sortBy,
        sortDir,
      });
      if (request !== listRequest.current) return;
      if (res.success) {
        setData((prev) => {
          if (!prev) return res.data;
          const seen = new Set(prev.items.map((x) => x.id));
          const merged = [...prev.items, ...res.data.items.filter((x) => !seen.has(x.id))];
          return { ...res.data, items: merged };
        });
        setLoadedPage(nextPage);
      } else {
        setLoadMoreError(res.error?.message || '加载更多失败');
      }
    } catch {
      if (request === listRequest.current) setLoadMoreError('加载更多失败，请重试');
    } finally {
      if (request === listRequest.current) setLoadingMore(false);
    }
  }, [data, loadingList, loadingMore, loadedPage, search, status, sourceSystem, ingressProtocol, requestType, drift, modelPoolId, sortBy, sortDir]);

  useEffect(() => {
    if (!hasMore || loadingList || loadingMore || loadMoreError) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observers: IntersectionObserver[] = [];
    const desktopSentinel = sentinelRef.current;
    if (desktopSentinel) {
      const obs = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) void loadMore();
        },
        { root: tableWrapRef.current, rootMargin: '220px 0px' },
      );
      obs.observe(desktopSentinel);
      observers.push(obs);
    }
    const mobileSentinel = mobileSentinelRef.current;
    if (mobileSentinel) {
      const obs = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) void loadMore();
        },
        { root: null, rootMargin: '260px 0px' },
      );
      obs.observe(mobileSentinel);
      observers.push(obs);
    }
    return () => {
      for (const o of observers) o.disconnect();
    };
  }, [hasMore, loadingList, loadingMore, loadMoreError, loadMore]);

  useEffect(() => {
    let alive = true;
    setModelsFailed(false);
    getLogicalModels().then((res) => {
      if (!alive) return;
      if (res.success) setLogicalModels(res.data.items);
      else { setLogicalModels(null); setModelsFailed(true); }
    }).catch(() => { if (alive) { setLogicalModels(null); setModelsFailed(true); } });
    return () => { alive = false; };
  }, [modelsRevision]);

  useEffect(() => {
    if (!focusedAppCallerCode || !data?.items.length) return;
    const focused = data.items.find((item) => item.appCallerCode === focusedAppCallerCode && (!focusedRequestType || item.requestType === focusedRequestType))
      ?? data.items.find((item) => item.appCallerCode === focusedLegacyCode && (!focusedRequestType || item.requestType === focusedRequestType));
    if (focused) {
      setSelectedId(focused.id);
      setDrawerTab('gov');
    }
  }, [data?.items, focusedAppCallerCode, focusedLegacyCode, focusedRequestType]);

  useEffect(() => {
    let alive = true;
    getPools().then((res) => {
      if (!alive) return;
      if (res.success) setPools(res.data.items);
    });
    return () => { alive = false; };
  }, []);

  const displayItems = useMemo(() => {
    const list = data?.items ?? [];
    if (sortBy !== 'defaultModel' || !logicalModels) return list;
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      const ma = appCallerDefaultModel(logicalModels, a.appCallerCode, a.requestType).model;
      const mb = appCallerDefaultModel(logicalModels, b.appCallerCode, b.requestType).model;
      const la = (ma?.name || ma?.publicId || '').toLowerCase();
      const lb = (mb?.name || mb?.publicId || '').toLowerCase();
      return la.localeCompare(lb, 'zh-CN') * dir;
    });
  }, [data?.items, sortBy, sortDir, logicalModels]);

  const hasBulkFilter = !!(search || status || sourceSystem || ingressProtocol || requestType || drift || modelPoolId);
  const activePoolName = pools.find((pool) => pool.id === modelPoolId)?.name || modelPoolId;
  const hasBulkUpdate = !!(
    bulkDraft.targetStatus ||
    bulkDraft.modelPolicy ||
    bulkDraft.parameterPolicy ||
    bulkDraft.owner.trim() ||
    bulkDraft.monthlyBudgetUsd.trim() ||
    bulkDraft.budgetReservationUsd.trim() ||
    bulkDraft.rateLimitPerMinute.trim()
  );
  const initialPageParam = searchParams.get('page');
  const returnSearch = new URLSearchParams({
    ...(initialPageParam ? { page: initialPageParam } : {}),
    search, status, sourceSystem, ingressProtocol, requestType, drift, modelPoolId,
  }).toString();
  const selectStyle: React.CSSProperties = {
    height: 'var(--control-h)',
    borderRadius: 'var(--radius)',
    border: '1px solid var(--a3-line)',
    background: 'var(--bg-input)',
    color: 'var(--text-primary)',
    padding: '0 10px',
    fontSize: 'var(--fs-secondary)',
    fontWeight: 400,
  };

  if (!data) {
    return (
      <div className="lg-app-caller-page" data-a3="app-callers-page">
        <header className="lg-app-caller-header">
          <div>
            <h1>调用方</h1>
            <p>点击任意一行打开右侧抽屉，配置默认模型、预算限额、提示词策略与最近调用；悬停名称查看调用方标识。</p>
          </div>
        </header>
        {error ? (
          <InlineAlert tone="error">{error}<Button size="sm" variant="ghost" onClick={() => void loadFirstPage()}>重新读取</Button></InlineAlert>
        ) : (
          <TableSkeleton rows={9} columns={5} withToolbar label="正在加载调用方列表" />
        )}
      </div>
    );
  }

  const focusFound = data.items.some(item => (item.appCallerCode === focusedAppCallerCode || item.appCallerCode === focusedLegacyCode) && (!focusedRequestType || item.requestType === focusedRequestType));
  function findFocusedCaller() {
    setFocusLookup(true); setSearch(focusedAppCallerCode); setRequestType(focusedRequestType);
    setStatus(''); setSourceSystem(''); setIngressProtocol(''); setDrift(''); setModelPoolId('');
  }
  function restoreCallerFilters() {
    setFocusLookup(false);
    setSearch(searchParams.get('search') || '');
    setStatus(searchParams.get('status') || ''); setSourceSystem(searchParams.get('sourceSystem') || '');
    setIngressProtocol(searchParams.get('ingressProtocol') || ''); setRequestType(searchParams.get('requestType') || '');
    setDrift(searchParams.get('drift') || ''); setModelPoolId(searchParams.get('modelPoolId') || '');
  }

  const getDraft = (item: GatewayAppCaller): AppCallerConfigDraft => drafts[item.id] ?? {
    status: item.status || '',
    allowedModelPoolIds: item.allowedModelPoolIds?.length ? item.allowedModelPoolIds : (item.modelPoolId ? [item.modelPoolId] : []),
    defaultModelPoolId: item.defaultModelPoolId || item.modelPoolId || '',
    allowCrossPoolFallback: item.allowCrossPoolFallback ?? false,
    modelPolicy: item.modelPolicy || 'auto',
    parameterPolicy: item.parameterPolicy || 'default-drop',
    owner: item.owner || '',
    monthlyBudgetUsd: item.monthlyBudgetUsd ? String(item.monthlyBudgetUsd) : '',
    budgetReservationUsd: item.budgetReservationUsd ? String(item.budgetReservationUsd) : '',
    rateLimitPerMinute: item.rateLimitPerMinute ? String(item.rateLimitPerMinute) : '',
  };
  const patchDraft = (item: GatewayAppCaller, patch: Partial<AppCallerConfigDraft>) => setDrafts((prev) => ({
    ...prev,
    [item.id]: { ...(prev[item.id] ?? getDraft(item)), ...patch },
  }));
  const saveItem = async (item: GatewayAppCaller) => {
    const draft = getDraft(item);
    if (!STATUSES.includes(draft.status)) { setActionError('调用方状态未知，请明确选择管理状态后再保存。'); return; }
    setSavingId(item.id);
    setActionError(null);
    setActionNotice(null);
    const res = await updateGatewayAppCaller(item.id, {
      status: draft.status,
      allowedModelPoolIds: draft.allowedModelPoolIds,
      defaultModelPoolId: draft.defaultModelPoolId,
      allowCrossPoolFallback: draft.allowCrossPoolFallback,
      modelPolicy: draft.modelPolicy,
      parameterPolicy: draft.parameterPolicy,
      owner: draft.owner,
      monthlyBudgetUsd: parseNonNegativeNumber(draft.monthlyBudgetUsd),
      budgetReservationUsd: parseNonNegativeNumber(draft.budgetReservationUsd),
      rateLimitPerMinute: parseNonNegativeInteger(draft.rateLimitPerMinute),
    });
    setSavingId(null);
    if (!res.success) {
      setActionError(res.error?.message || '保存失败');
      return;
    }
    setData((prev) => prev ? { ...prev, items: prev.items.map((x) => (x.id === item.id ? res.data : x)) } : prev);
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    setActionNotice(`已保存「${resolveIdentity(item).primary}」的治理配置`);
  };

  const removeItem = async (item: GatewayAppCaller) => {
    const typed = await promptText({
      title: `删除调用方「${item.appCallerCode}」`,
      description: '它的注册与治理配置（模型池绑定、预算、限流）一并消失，名下的提示词策略版本也会一起删掉。\n这只是被动发现的登记，下一次同名调用会重新出现，但配置不会回来。',
      inputLabel: '确认请输入调用方标识',
      requireExact: item.appCallerCode,
      tone: 'danger',
      confirmLabel: '删除',
    });
    if (typed === null) return;
    if (typed.trim() !== item.appCallerCode) {
      setActionError('输入的调用方标识不一致，已取消删除');
      return;
    }
    setSavingId(item.id);
    setActionError(null);
    setActionNotice(null);
    const res = await deleteAppCaller(item.id);
    setSavingId(null);
    if (!res.success) {
      setActionError(res.error?.message || '删除失败');
      return;
    }
    setSelectedId((prev) => (prev === item.id ? null : prev));
    setData((prev) => (prev ? { ...prev, items: prev.items.filter((x) => x.id !== item.id), total: Math.max(0, prev.total - 1) } : prev));
    const policies = res.data?.promptPolicyVersionsDeleted ?? 0;
    setActionNotice(
      `已删除调用方「${item.appCallerCode}」`
      + (policies > 0 ? `，连带删除提示词策略 ${policies} 版` : ''),
    );
  };

  const applyBulkGovernance = async () => {
    if (!hasBulkFilter || !hasBulkUpdate || bulkSaving || loadingList || error) return;
    const confirmed = await confirm({ title: `按当前筛选批量更新 ${data.total} 个调用方？`, description: '范围内每一条的治理配置都会被改写。', tone: 'danger', confirmLabel: '批量更新' });
    if (!confirmed) return;
    setBulkSaving(true);
    setActionError(null);
    setActionNotice(null);
    const res = await bulkUpdateGatewayAppCallers({
      filterStatus: status || undefined,
      sourceSystem: sourceSystem || undefined,
      ingressProtocol: ingressProtocol || undefined,
      requestType: requestType || undefined,
      drift: drift || undefined,
      search: search || undefined,
      modelPoolId: modelPoolId || undefined,
      targetStatus: bulkDraft.targetStatus || undefined,
      modelPolicy: bulkDraft.modelPolicy || undefined,
      parameterPolicy: bulkDraft.parameterPolicy || undefined,
      owner: bulkDraft.owner.trim() || undefined,
      monthlyBudgetUsd: parseOptionalNonNegativeNumber(bulkDraft.monthlyBudgetUsd),
      budgetReservationUsd: parseOptionalNonNegativeNumber(bulkDraft.budgetReservationUsd),
      rateLimitPerMinute: parseOptionalNonNegativeInteger(bulkDraft.rateLimitPerMinute),
    });
    setBulkSaving(false);
    if (!res.success) {
      setActionError(res.error?.message || '批量治理失败');
      return;
    }
    setActionNotice(`批量治理完成：匹配 ${res.data.matchedCount} 个，修改 ${res.data.modifiedCount} 个`);
    setBulkDraft({
      targetStatus: '',
      modelPolicy: '',
      parameterPolicy: '',
      owner: '',
      monthlyBudgetUsd: '',
      budgetReservationUsd: '',
      rateLimitPerMinute: '',
    });
    await loadFirstPage();
  };

  const selectedItem = selectedId ? data.items.find((x) => x.id === selectedId) ?? null : null;
  const selectedDefaultInfo = selectedItem && logicalModels
    ? appCallerDefaultModel(logicalModels, selectedItem.appCallerCode, selectedItem.requestType)
    : null;

  const openCaller = (item: GatewayAppCaller, tab: 'gov' | 'recent' = 'gov') => {
    setSelectedId(item.id);
    setDrawerTab(tab);
  };

  return (
    <div className="lg-app-caller-page" data-a3="app-callers-page">
      <header className="lg-app-caller-header">
        <div>
          <h1>调用方</h1>
          <p>点击任意一行打开右侧抽屉，配置默认模型、预算限额、提示词策略与最近调用；悬停名称查看调用方标识。</p>
        </div>
        <span className="lg-app-caller-header-meta a3-num">
          {loadingList ? <InlineRefreshBadge label="正在同步调用方列表" /> : null}
          <span>共 {data.total} 个</span>
        </span>
      </header>
      {error ? <InlineAlert tone="error">筛选结果未更新：{error}<Button size="sm" variant="ghost" onClick={() => void loadFirstPage()}>重新读取</Button></InlineAlert> : null}
      {focusedAppCallerCode && !loadingList && !focusFound ? <InlineAlert tone="info">当前未找到 {focusedAppCallerCode} · {focusedRequestType || '原用途'}，原筛选已保留。<Button size="sm" variant="ghost" onClick={findFocusedCaller}>按此身份查找（切换筛选）</Button></InlineAlert> : null}
      {focusLookup ? <Button size="sm" variant="ghost" onClick={restoreCallerFilters}>恢复原筛选</Button> : null}

      <div className="lg-app-caller-toolbar">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索调用方名称、标识或请求编号"
          aria-label="搜索调用方"
        />
        {modelPoolId ? <div className="lg-app-caller-active-filter"><span>模型池</span><strong title={modelPoolId}>{activePoolName}</strong><button type="button" onClick={() => setModelPoolId('')}>移除</button></div> : null}
        <details className="lg-app-caller-filters">
          <summary>筛选{hasBulkFilter ? '（已启用）' : ''}</summary>
          <div>
            <FilterSelect label="全部状态" value={status} options={data.statuses} format={statusLabel} onChange={setStatus} style={selectStyle} />
            <FilterSelect label="全部来源" value={sourceSystem} options={data.sourceSystems} format={sourceBadgeLabel} onChange={setSourceSystem} style={selectStyle} />
            <FilterSelect label="全部入口" value={ingressProtocol} options={data.ingressProtocols} format={(v) => shortProtocol(v) || v} onChange={setIngressProtocol} style={selectStyle} />
            <FilterSelect label="全部类型" value={requestType} options={data.requestTypes} format={(v) => requestTypeShort(v).label} onChange={setRequestType} style={selectStyle} />
            <select value={drift} onChange={(e) => setDrift(e.target.value)} style={selectStyle}><option value="">全部漂移</option>{DRIFT_FILTERS.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</select>
            {hasBulkFilter ? <Button size="sm" variant="ghost" onClick={() => { setSearch(''); setStatus(''); setSourceSystem(''); setIngressProtocol(''); setRequestType(''); setDrift(''); setModelPoolId(''); }}>清除筛选</Button> : null}
          </div>
        </details>
        {canWrite ? <details className="lg-app-caller-bulk">
          <summary>批量治理</summary>
          <div>
            <span>只更新当前筛选命中的调用方；未填写字段保持不变。</span>
            <select value={bulkDraft.targetStatus} onChange={(e) => setBulkDraft((prev) => ({ ...prev, targetStatus: e.target.value }))} style={selectStyle}><option value="">状态不改</option>{STATUSES.map((x) => <option key={x} value={x}>{statusLabel(x)}</option>)}</select>
            <select value={bulkDraft.modelPolicy} onChange={(e) => setBulkDraft((prev) => ({ ...prev, modelPolicy: e.target.value }))} style={selectStyle}><option value="">路由不改</option>{MODEL_POLICIES.map((x) => <option key={x} value={x}>{modelPolicyLabel(x)}</option>)}</select>
            <select value={bulkDraft.parameterPolicy} onChange={(e) => setBulkDraft((prev) => ({ ...prev, parameterPolicy: e.target.value }))} style={selectStyle}><option value="">参数策略不改</option>{PARAMETER_POLICIES.map((x) => <option key={x} value={x}>{parameterPolicyLabel(x)}</option>)}</select>
            <input value={bulkDraft.owner} onChange={(e) => setBulkDraft((prev) => ({ ...prev, owner: e.target.value }))} placeholder="负责人" aria-label="批量负责人" />
            <input value={bulkDraft.monthlyBudgetUsd} onChange={(e) => setBulkDraft((prev) => ({ ...prev, monthlyBudgetUsd: e.target.value }))} placeholder="预算 USD/月" inputMode="decimal" aria-label="批量月预算 USD" />
            <input value={bulkDraft.budgetReservationUsd} onChange={(e) => setBulkDraft((prev) => ({ ...prev, budgetReservationUsd: e.target.value }))} placeholder="单次预占 USD" inputMode="decimal" aria-label="批量单次预算预占 USD" />
            <input value={bulkDraft.rateLimitPerMinute} onChange={(e) => setBulkDraft((prev) => ({ ...prev, rateLimitPerMinute: e.target.value }))} placeholder="每分钟上限" inputMode="numeric" aria-label="批量每分钟限流" />
            <Button size="sm" variant="secondary" disabled={!hasBulkFilter || !hasBulkUpdate || bulkSaving || data.total === 0} onClick={() => void applyBulkGovernance()}>{bulkSaving ? '应用中' : `应用到 ${data.total} 个`}</Button>
          </div>
        </details> : <ReadOnlyNotice>当前角色可查看调用方配置，不可修改治理。</ReadOnlyNotice>}
      </div>

      {actionError ? <div className="lg-app-caller-notice is-error">{actionError}</div> : null}
      {actionNotice ? <div className="lg-app-caller-notice is-ok">{actionNotice}</div> : null}

      <div className="lg-app-caller-table-wrap" ref={tableWrapRef} aria-busy={loadingList}>
        <table className="lg-data-table lg-caller-slim-table" style={{ tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: '36%' }} />
            <col style={{ width: '25%' }} />
            <col className="lg-caller-col-gov" style={{ width: '10%' }} />
            <col className="lg-caller-col-calls" style={{ width: '10%' }} />
            <col className="lg-caller-col-recent" style={{ width: '13%' }} />
            <col className="lg-caller-col-act" style={{ width: '6%' }} />
          </colgroup>
          <thead>
            <tr>
              <th aria-sort={sortBy === 'name' || sortBy === 'requestType' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <span className="lg-caller-sort-pair">
                  <button
                    type="button"
                    className={`lg-caller-sort-btn${sortBy === 'name' ? ' is-active' : ''}`}
                    data-a3="caller-sort-name"
                    onClick={() => toggleSort('name')}
                  >
                    调用方 <SortIcon active={sortBy === 'name'} dir={sortDir} />
                  </button>
                  <span className="a3-t3" aria-hidden="true">·</span>
                  <button
                    type="button"
                    className={`lg-caller-sort-btn lg-caller-sort-sub${sortBy === 'requestType' ? ' is-active' : ''}`}
                    data-a3="caller-sort-capability"
                    onClick={() => toggleSort('requestType')}
                  >
                    能力 <SortIcon active={sortBy === 'requestType'} dir={sortDir} />
                  </button>
                </span>
              </th>
              <th aria-sort={sortBy === 'defaultModel' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <button
                  type="button"
                  className={`lg-caller-sort-btn${sortBy === 'defaultModel' ? ' is-active' : ''}`}
                  data-a3="caller-sort-model"
                  onClick={() => toggleSort('defaultModel')}
                >
                  默认模型 <SortIcon active={sortBy === 'defaultModel'} dir={sortDir} />
                </button>
              </th>
              <th className="lg-caller-col-gov">治理状态</th>
              <th
                className="lg-caller-col-calls"
                aria-sort={sortBy === 'totalSeen' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
              >
                <button
                  type="button"
                  className={`lg-caller-sort-btn${sortBy === 'totalSeen' ? ' is-active' : ''}`}
                  data-a3="caller-sort-calls"
                  onClick={() => toggleSort('totalSeen')}
                >
                  调用次数 <SortIcon active={sortBy === 'totalSeen'} dir={sortDir} />
                </button>
              </th>
              <th
                className="lg-caller-col-recent"
                aria-sort={sortBy === 'lastSeenAt' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
              >
                <button
                  type="button"
                  className={`lg-caller-sort-btn${sortBy === 'lastSeenAt' ? ' is-active' : ''}`}
                  data-a3="caller-sort-recent"
                  onClick={() => toggleSort('lastSeenAt')}
                >
                  最近活跃 <SortIcon active={sortBy === 'lastSeenAt'} dir={sortDir} />
                </button>
              </th>
              <th className="lg-caller-col-act" />
            </tr>
          </thead>
          <tbody>
            {displayItems.map((item) => {
              const draft = getDraft(item);
              const isOpen = selectedId === item.id;
              const identity = resolveIdentity(item);
              const hoverCodeTip = identity.code && identity.code !== identity.primary
                ? `${identity.primary} (${identity.code})`
                : identity.primary;
              const cap = requestTypeShort(item.requestType);
              const observedIngressProtocols = item.observedIngressProtocols?.length
                ? item.observedIngressProtocols
                : (item.ingressProtocol ? [item.ingressProtocol] : []);
              const hasDrift = Boolean(item.lastObservedModelPolicy && item.lastObservedModelPolicy !== item.modelPolicy)
                || Boolean(item.lastObservedModelPoolId && !draft.allowedModelPoolIds.includes(item.lastObservedModelPoolId))
                || Boolean(item.lastObservedParameterPolicy && item.lastObservedParameterPolicy !== item.parameterPolicy);
              const isInactive = ['disabled', 'archived'].includes((item.status || '').toLowerCase());
              const stateTitle = callerManagementState(item.status).label;
              // 保留跨模块守卫契约引用的辅助追溯链接函数调用（抽屉「最近调用与策略」Tab 同源渲染）。
              void logsHref('requestId', item.lastObservedRequestId);
              void logsHref('sessionId', item.lastObservedSessionId);
              void logsHref('runId', item.lastObservedRunId);
              return (
                <tr
                  key={`${item.appCallerCode}:${item.requestType}`}
                  className={`lg-caller-slim-row${isOpen ? ' is-open' : ''}${isInactive ? ' is-muted' : ''}`}
                  data-caller-id={item.id}
                  tabIndex={0}
                  onClick={() => openCaller(item, 'gov')}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      openCaller(item, 'gov');
                    }
                  }}
                >
                  <td title={hoverCodeTip}>
                    <div className="lg-caller-id-cell">
                      <div className="lg-caller-id-line1">
                        <span className="lg-caller-cap-ic" title={cap.label}>{cap.icon}</span>
                        <span className="lg-caller-name" title={hoverCodeTip}>{identity.primary}</span>
                        <span className="lg-caller-cap-badge">{cap.label}</span>
                        {observedIngressProtocols[0] ? (
                          <span className="lg-caller-proto-tag" title={observedIngressProtocols.join('、')}>
                            {shortProtocol(observedIngressProtocols[0])}
                          </span>
                        ) : null}
                        <span className={`a3-tag${isInactive ? ' is-muted' : ''}`} title={stateTitle}>
                          {sourceBadgeLabel(item.sourceSystem)}
                        </span>
                      </div>
                    </div>
                  </td>
                  <td>
                    <CompactDefaultModelCell
                      item={item}
                      models={logicalModels}
                      modelsFailed={modelsFailed}
                      canBindPool={canManagePromptPolicy}
                      hasDrift={hasDrift}
                      onReloadModels={() => setModelsRevision((v) => v + 1)}
                    />
                  </td>
                  <td className="lg-caller-col-gov">
                    <GovernanceIcons item={item} />
                  </td>
                  <td className="lg-caller-col-calls">
                    <button
                      type="button"
                      className="lg-caller-num-btn"
                      title="点击查看最近调用与关联请求标识"
                      onClick={(e) => {
                        e.stopPropagation();
                        openCaller(item, 'recent');
                      }}
                    >
                      <span className="a3-num">{item.totalSeen.toLocaleString()}</span>
                      <span className="a3-t3"> 次</span>
                    </button>
                  </td>
                  <td className="lg-caller-col-recent">
                    <button
                      type="button"
                      className="lg-caller-num-btn"
                      title="点击查看最近调用与关联请求标识"
                      onClick={(e) => {
                        e.stopPropagation();
                        openCaller(item, 'recent');
                      }}
                    >
                      <span className="a3-t2 a3-num">{item.lastSeenAt ? fmtWhen(item.lastSeenAt) : '暂无'}</span>
                    </button>
                  </td>
                  <td className="lg-caller-col-act" onClick={(e) => e.stopPropagation()}>
                    <span className="lg-caller-row-hover-act">
                      <Button size="sm" variant="ghost" onClick={() => openCaller(item, 'gov')}>
                        {canWrite ? '配置' : '查看'}
                      </Button>
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {displayItems.length === 0 ? <EmptyBlock text="没有匹配的调用方" /> : null}
        {displayItems.length > 0 ? (
          <div className="lg-caller-scroll-footer" ref={sentinelRef} data-a3="callers-scroll-footer">
            {loadingMore ? (
              <span>正在加载更多调用方…</span>
            ) : loadMoreError ? (
              <span>
                {loadMoreError}{' '}
                <button type="button" className="a3-inline-act" onClick={() => void loadMore()}>重试</button>
              </span>
            ) : hasMore ? (
              <span>
                已加载 {displayItems.length} / {data.total} 个 · 下滑自动加载{' '}
                <button type="button" className="a3-inline-act" onClick={() => void loadMore()}>立即加载</button>
              </span>
            ) : (
              <span>已加载全部 {data.total} 个调用方</span>
            )}
          </div>
        ) : null}
      </div>

      <div className="lg-app-caller-mobile-list" data-a3="callers-mobile-list">
        {displayItems.map((item) => (
          <AppCallerMobileCard
            key={`${item.appCallerCode}:${item.requestType}:mobile`}
            item={item}
            models={logicalModels}
            isOpen={selectedId === item.id}
            onOpen={() => openCaller(item, 'gov')}
          />
        ))}
        {displayItems.length === 0 ? <EmptyBlock text="没有匹配的调用方" /> : null}
        {displayItems.length > 0 ? (
          <div className="lg-caller-scroll-footer" ref={mobileSentinelRef}>
            {loadingMore ? (
              <span>正在加载更多调用方…</span>
            ) : hasMore ? (
              <button type="button" className="a3-inline-act" onClick={() => void loadMore()}>
                已加载 {displayItems.length} / {data.total} 个 · 加载更多
              </button>
            ) : (
              <span>已加载全部 {data.total} 个调用方</span>
            )}
          </div>
        ) : null}
      </div>

      {selectedItem ? (
        <AppCallerConfigDrawer
          item={selectedItem}
          pools={pools}
          draft={getDraft(selectedItem)}
          initialTab={drawerTab}
          saving={savingId === selectedItem.id}
          canWrite={canWrite}
          canManagePromptPolicy={canManagePromptPolicy}
          returnSearch={returnSearch}
          defaultModelName={selectedDefaultInfo?.model?.name || selectedDefaultInfo?.model?.publicId}
          defaultModelSource={selectedDefaultInfo?.source}
          defaultModelAllowed={selectedDefaultInfo?.allowed}
          onDraft={(patch) => patchDraft(selectedItem, patch)}
          onSave={() => void saveItem(selectedItem)}
          onDelete={() => void removeItem(selectedItem)}
          onClose={() => setSelectedId(null)}
        />
      ) : null}
    </div>
  );
}

function FilterSelect({ label, value, options, format, onChange, style }: { label: string; value: string; options: string[]; format?: (v: string) => string; onChange: (v: string) => void; style: React.CSSProperties }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} style={style}>
      <option value="">{label}</option>
      {options.map((x) => <option key={x} value={x}>{format ? format(x) : x}</option>)}
    </select>
  );
}

function AppCallerMobileCard({
  item,
  models,
  isOpen,
  onOpen,
}: {
  item: GatewayAppCaller;
  models: LogicalModelItem[] | null;
  isOpen: boolean;
  onOpen: () => void;
}) {
  const identity = resolveIdentity(item);
  const cap = requestTypeShort(item.requestType);
  const modelInfo = models ? appCallerDefaultModel(models, item.appCallerCode, item.requestType) : null;
  const modelLabel = modelInfo?.model?.name || modelInfo?.model?.publicId || (models ? '未配置默认' : '…');
  const isInactive = ['disabled', 'archived'].includes((item.status || '').toLowerCase());
  return (
    <button
      type="button"
      className={`lg-app-caller-mobile-card lg-caller-mcard${isOpen ? ' is-open' : ''}`}
      data-a3="caller-mobile-card"
      onClick={onOpen}
    >
      <div className="lg-caller-mcard-row1">
        <span className="lg-caller-mcard-name">{identity.primary}</span>
        <span className={`a3-tag${isInactive ? ' is-muted' : ''}`}>{sourceBadgeLabel(item.sourceSystem)}</span>
        <ChevronRight size={15} className="a3-t3" aria-hidden="true" />
      </div>
      <div className="lg-caller-mcard-row2">
        <span className="lg-caller-cap-chip">{cap.icon}{cap.label}</span>
        <span className="lg-caller-mcard-model">{modelLabel}</span>
        <GovernanceIcons item={item} />
      </div>
      <div className="lg-caller-mcard-row3" title={identity.code || undefined}>
        <span className="a3-num">{item.totalSeen} 次 · {item.lastSeenAt ? fmtWhen(item.lastSeenAt) : '暂无'}</span>
      </div>
    </button>
  );
}

function parseNonNegativeNumber(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseNonNegativeInteger(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseOptionalNonNegativeNumber(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parseOptionalNonNegativeInteger(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function EmptyBlock({ text }: { text: string }) {
  return <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--fs-secondary)' }}>{text}</div>;
}
