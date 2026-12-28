import { lazy, Suspense, useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { MobileCreateSlot } from '@/components/mobile/createSlot';
import { MobileCreateSheet } from '@/components/mobile/MobileCreateSheet';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import type { MobileHeader } from '@/components/mobile/pageTitle';
import { CredentialDialog } from './CredentialDialog';
import { isDefectShareUrl } from '@/lib/agentAccessPrompts';
import { useLocation, useSearchParams } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Ban,
  BookOpen,
  Check,
  ChevronRight,
  Clock3,
  Copy,
  Eye,
  Headphones,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { PageHeader } from '@/components/design/PageHeader';
import { SegmentPills } from '@/components/design/SegmentPills';
import { Button } from '@/components/design/Button';
import { PrdLoader } from '@/components/ui/PrdLoader';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { getMcpConsoleOverview } from '@/services';
import type { McpCapabilityDto, McpClientDto, McpConsoleOverviewDto } from '@/services/contracts/mcpConsole';
import { toast } from '@/lib/toast';
import { ConnectAgentDialog } from './ConnectAgentDialog';
import { McpCallsPanel } from './McpCallsPanel';
import { MapAgentSkillPanel, useMapAgentSkillManifest } from './MapAgentSkillPanel';
import { QuotaEditorDialog } from './QuotaEditorDialog';
import { BatchDeleteClientsDialog, RevokeClientDialog } from './RevokeClientDialog';
import { copyToClipboard } from './clipboard';
import { capabilityVisual } from './capabilityRegistry';
import { grantableToolCount } from './scopePlan';
import { clientSignal } from './signalEncoding';
import { clientVisual } from './clientVisualRegistry';
import { secureSameSiteEndpoint } from './endpointUrl';
import './mcp-console.css';
import { SpeechPanel } from './SpeechPanel';
import { ClientRelief, currentLimit } from './McpRelief';

const McpCallTrendChart = lazy(() => import('./McpCallTrendChart').then(module => ({ default: module.McpCallTrendChart })));

type Tab = 'clients' | 'calls' | 'settings' | 'speech';
type ClientFilter = 'all' | 'active' | 'unused' | 'inactive';

const TABS: Array<{ key: Tab; label: string; icon: typeof Plug }> = [
  { key: 'clients', label: '客户端', icon: Plug },
  { key: 'calls', label: '调用记录', icon: Activity },
  { key: 'speech', label: '语音创作', icon: Headphones },
  { key: 'settings', label: '接入配置', icon: Settings2 },
];

const READONLY_SCOPES = new Set([
  'document-store:read',
  'web-pages:read',
  'mcp-speech:read',
  'marketplace.skills:read',
  'defect-agent:share',
]);

function remainingHours(iso?: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.max(1, Math.ceil(ms / 3_600_000));
}

function isReadOnlyClient(client: McpClientDto): boolean {
  if (client.readOnly) return true;
  return client.scopeMode === 'manual'
    && client.scopes.length > 0
    && client.scopes.every(scope => READONLY_SCOPES.has(scope));
}

/** Reuses the authenticated app shell, backend capability catalog and key lifecycle. */
export default function McpConsolePage() {
  const mobile = useIsMobile();
  const slot = useContext(MobileCreateSlot);
  const [createMenu, setCreateMenu] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [overview, setOverview] = useState<McpConsoleOverviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const location = useLocation();
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const shareRequest = searchParams.get('connect') === 'share';
  const shareUrl = shareRequest && isDefectShareUrl(location.state?.shareUrl) ? location.state.shareUrl : undefined;
  const closeShare = () => setSearchParams(current => {
    const next = new URLSearchParams(current);
    next.delete('connect');
    return next;
  }, { replace: true });

  useEffect(() => {
    if (!overview || searchParams.get('create') !== '1') return;
    setConnectOpen(true);
    const next = new URLSearchParams(searchParams);
    next.delete('create');
    setSearchParams(next, { replace: true });
  }, [overview, searchParams, setSearchParams]);

  const requestedTab = searchParams.get('tab');
  const tab: Tab = requestedTab === 'speech' || requestedTab === 'calls' || requestedTab === 'settings' ? requestedTab : 'clients';
  const setTab = (value: Tab) => setSearchParams(current => {
    const next = new URLSearchParams(current);
    if (value === 'clients') next.delete('tab'); else next.set('tab', value);
    return next;
  }, { replace: true });

  const [speechBack, setSpeechBack] = useState<MobileHeader['back']>();
  const [quotaTarget, setQuotaTarget] = useState<McpClientDto | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<{ client: McpClientDto; mode: 'delete' | 'disable' } | null>(null);
  const [speechTools, setSpeechTools] = useState<HTMLDivElement | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [callsKeyId, setCallsKeyId] = useState('');
  const [callsStatus, setCallsStatus] = useState('');
  const [callsToday, setCallsToday] = useState(false);
  const [callsView, setCallsView] = useState(0);
  const [trendOpen, setTrendOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [clientFilter, setClientFilter] = useState<ClientFilter>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchDialog, setBatchDialog] = useState<{ clients: McpClientDto[]; mode: 'unused' | 'delete' | 'disable' } | null>(null);
  const loadGenRef = useRef(0);
  const skillState = useMapAgentSkillManifest();

  const load = useCallback(async () => {
    const gen = ++loadGenRef.current;
    try {
      const res = await getMcpConsoleOverview();
      if (gen !== loadGenRef.current) return;
      if (!res.success || !res.data) {
        setLoadError(res.error?.message || '未能加载接入数据，请稍后重试。');
        return;
      }
      setLoadError(null);
      setOverview({ ...res.data, endpointUrl: secureSameSiteEndpoint(res.data.endpointUrl, window.location.origin) });
    } catch {
      if (gen === loadGenRef.current) setLoadError('连接中断，请检查网络后重试。');
    } finally {
      if (gen === loadGenRef.current) setLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try { await load(); setRefreshToken(n => n + 1); } finally { setRefreshing(false); }
  }, [load]);

  useEffect(() => { void load(); }, [load, tab]);

  const clients = useMemo(() => [...(overview?.clients ?? []), ...(overview?.revokedClients ?? [])], [overview]);
  const activeQuotaTarget = useMemo(() => {
    if (!quotaTarget) return null;
    return clients.find(c => c.keyId === quotaTarget.keyId) ?? quotaTarget;
  }, [clients, quotaTarget]);
  const capabilities = useMemo(() => overview?.capabilities ?? [], [overview]);

  // 清除列表里已经消失的勾选 ID，避免删除后残留计数
  useEffect(() => {
    const existing = new Set(clients.map(c => c.keyId));
    setSelectedIds(prev => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      prev.forEach(id => {
        if (existing.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [clients]);

  useEffect(() => {
    if (!overview || (tab !== 'calls' && tab !== 'clients')) return;
    const deadlines = clients.flatMap(c => (c.limits ?? []).flatMap(l => l.expiresAt ? [Date.parse(l.expiresAt)] : []));
    for (const c of clients) if (c.rateBlockedUntil) deadlines.push(Date.parse(c.rateBlockedUntil));
    const now = Date.now();
    const until = Math.min(...[Date.parse(overview.today.sinceUtc) + 86400000, ...deadlines].filter(t => t > now));
    const timer = Number.isFinite(until) ? window.setTimeout(() => void refresh(), until - now + 500) : undefined;
    const focus = () => { if (!document.hidden) void refresh(); };
    window.addEventListener('focus', focus);
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', focus); };
  }, [clients, overview, refresh, tab]);

  const activeClients = useMemo(() => clients.filter(c => c.isActive), [clients]);
  const unusedClients = useMemo(() => clients.filter(c => c.cleanupReason === 'unused'), [clients]);
  const connectedClients = useMemo(() => clients.filter(c => c.isActive && c.cleanupReason !== 'unused'), [clients]);
  const inactiveClients = useMemo(() => clients.filter(c => !c.isActive), [clients]);

  const visibleClients = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    const filtered = clients.filter(client => {
      if (clientFilter === 'active' && (!client.isActive || client.cleanupReason === 'unused')) return false;
      if (clientFilter === 'unused' && client.cleanupReason !== 'unused') return false;
      if (clientFilter === 'inactive' && client.isActive) return false;
      if (!q) return true;
      return `${client.name} ${client.keyPrefix}`.toLocaleLowerCase().includes(q);
    });
    if (clientFilter === 'inactive') {
      return [...filtered].sort((a, b) => (Date.parse(b.historyAt ?? '') || 0) - (Date.parse(a.historyAt ?? '') || 0));
    }
    return filtered;
  }, [clients, clientFilter, search]);

  const selectedVisibleCount = useMemo(
    () => visibleClients.filter(c => selectedIds.has(c.keyId)).length,
    [visibleClients, selectedIds],
  );
  const allVisibleSelected = visibleClients.length > 0 && selectedVisibleCount === visibleClients.length;
  const selectedClients = useMemo(
    () => clients.filter(c => selectedIds.has(c.keyId)),
    [clients, selectedIds],
  );

  const toggleSelect = (keyId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(keyId)) next.delete(keyId);
      else next.add(keyId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedIds(prev => {
        const next = new Set(prev);
        visibleClients.forEach(c => next.delete(c.keyId));
        return next;
      });
    } else {
      setSelectedIds(prev => {
        const next = new Set(prev);
        visibleClients.forEach(c => next.add(c.keyId));
        return next;
      });
    }
  };

  const viewCalls = (status = '', keyId = '', todayOnly = false) => {
    if (tab === 'calls') void load();
    setCallsToday(todayOnly);
    setCallsKeyId(keyId);
    setCallsStatus(status);
    setCallsView(n => n + 1);
    setTab('calls');
  };

  const copyEndpoint = async () => {
    if (!overview) return;
    if (await copyToClipboard(overview.endpointUrl)) {
      setCopiedEndpoint(true);
      toast.success('服务地址已复制');
      window.setTimeout(() => setCopiedEndpoint(false), 1800);
    } else {
      toast.error('复制失败，请手动复制服务地址');
    }
  };

  if (loading) return <div className="flex h-full items-center justify-center"><PrdLoader size={44} /></div>;
  if (!overview) {
    return (
      <div className="mcp-load-error">
        <ShieldCheck size={26} aria-hidden />
        <h1>接入数据暂时不可用</h1>
        <p>{loadError} 已有授权和调用记录不会因此丢失。</p>
        <button className="mcp-button mcp-primary" disabled={refreshing} onClick={() => void refresh()}>
          {refreshing ? '正在重试…' : '重新加载'}
        </button>
      </div>
    );
  }

  const today = overview.today;

  const filterOptions: Array<{ value: ClientFilter; label: string; count: number }> = [
    { value: 'all', label: '全部', count: clients.length },
    { value: 'active', label: '已接入', count: connectedClients.length },
    { value: 'unused', label: '未使用', count: unusedClients.length },
    { value: 'inactive', label: '已停用', count: inactiveClients.length },
  ];

  const filterBar = (
    <div className="mcp-filter-pills" role="tablist" aria-label="客户端状态筛选">
      {filterOptions.map(opt => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={clientFilter === opt.value}
          className="mcp-filter-pill"
          data-active={clientFilter === opt.value}
          onClick={() => { setClientFilter(opt.value); setFiltersOpen(false); }}
        >
          <span>{opt.label}</span>
          <span className="tabular-nums">{opt.count}</span>
        </button>
      ))}
    </div>
  );

  return (
    <div className="mcp-console flex min-h-full flex-col lg:h-full lg:min-h-0">
      {mobile && slot && createPortal(
        <button
          type="button"
          className="mobile-create-trigger"
          aria-label="智能体接入台快捷操作"
          aria-haspopup="dialog"
          aria-expanded={createMenu}
          onClick={() => setCreateMenu(true)}
        >
          <span><Plus size={21} /></span>
        </button>,
        slot,
      )}
      {mobile && (
        <MobileCreateSheet
          title="智能体接入台"
          open={createMenu}
          onClose={() => setCreateMenu(false)}
          items={[
            { key: 'connect', label: '接入客户端', icon: <Plug size={17} />, onClick: () => setConnectOpen(true) },
            { key: 'guide', label: '接入指南', icon: <BookOpen size={17} />, onClick: () => setGuideOpen(true) },
            ...(tab === 'speech' ? [] : [{ key: 'refresh', label: refreshing ? '正在刷新' : '刷新', icon: <RefreshCw size={17} />, disabled: refreshing, onClick: () => void refresh() }]),
            { key: 'settings', label: '接入配置', icon: <Settings2 size={17} />, onClick: () => setTab('settings') },
          ]}
        />
      )}

      <div className="mcp-header">
        <PageHeader
          title="智能体接入台"
          onBack={speechBack?.run}
          backLabel={speechBack?.label}
          meta={
            <SegmentPills<Tab>
              semantics="tabs"
              ariaLabel="接入管理视图"
              className="mcp-tabs min-w-0"
              options={TABS.map(item => ({
                value: item.key,
                label: item.label,
                icon: !mobile && <item.icon size={14} className="hidden xl:block" aria-hidden />,
                badge: !mobile && item.key === 'clients' ? <span className="text-xs">{activeClients.length}</span> : undefined,
              }))}
              value={tab}
              onChange={key => key === 'calls' ? viewCalls() : setTab(key)}
            />
          }
          actions={
            tab === 'speech' ? (
              <div ref={setSpeechTools} className="flex items-center gap-2" />
            ) : !mobile && (
              <>
                <Button size="sm" variant="ghost" aria-label={refreshing ? '正在刷新' : '刷新'} title="刷新" disabled={refreshing} onClick={() => void refresh()}>
                  <RefreshCw size={14} aria-hidden className={refreshing ? 'animate-spin' : undefined} />
                </Button>
                <Button size="sm" variant="primary" aria-label="接入客户端" onClick={() => setConnectOpen(true)}>
                  <Plus size={14} aria-hidden /><span>接入客户端</span>
                </Button>
              </>
            )
          }
        />
      </div>

      {loadError && (
        <div className="mcp-alert" role="alert">
          <AlertTriangle size={16} aria-hidden />
          <span>刷新失败：{loadError} 当前保留上次加载的数据。</span>
          <button onClick={() => void refresh()} disabled={refreshing}>重试</button>
        </div>
      )}

      {tab === 'calls' && (today.failed > 0 || today.denied > 0) && (
        <div className="mcp-alert">
          <AlertTriangle size={17} aria-hidden />
          <span>
            {today.failed > 0 && <>今日有 <b>{today.failed} 次</b>调用失败</>}
            {today.failed > 0 && today.denied > 0 && ' · '}
            {today.denied > 0 && <>今日曾拦截 {today.denied} 次调用</>}
          </span>
          {today.failed > 0 && <button onClick={() => viewCalls('error', '', true)}>查看今日失败<ArrowRight size={14} aria-hidden /></button>}
          {today.denied > 0 && <button onClick={() => viewCalls('denied', '', true)}>查看今日拦截<ChevronRight size={14} aria-hidden /></button>}
        </div>
      )}

      {tab === 'speech' ? (
        <SpeechPanel
          refreshToken={refreshToken}
          toolsHost={speechTools}
          endpointUrl={overview.endpointUrl}
          onMobileBackChange={setSpeechBack}
        />
      ) : tab === 'calls' ? (
        <div className="mcp-tab-content lg:min-h-0 lg:flex-1">
          <details className="mcp-trend-disclosure" open={trendOpen} onToggle={event => setTrendOpen(event.currentTarget.open)}>
            <summary>查看调用趋势</summary>
            {trendOpen && <Suspense fallback={<p className="mcp-trend-loading">正在加载趋势图…</p>}><McpCallTrendChart trend={overview.callTrend} /></Suspense>}
          </details>
          <McpCallsPanel
            key={callsView}
            clients={clients}
            capabilities={capabilities}
            refreshToken={refreshToken}
            initialStatus={callsStatus}
            initialKeyId={callsKeyId}
            initialToday={callsToday}
            overviewStale={!!loadError}
            onManage={setQuotaTarget}
            onAuthorized={load}
          />
        </div>
      ) : tab === 'settings' ? (
        <div className="mcp-settings lg:min-h-0 lg:flex-1 lg:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
          <section className="mcp-settings-section">
            <h2 className="shrink-0">连接地址</h2>
            <p>每个客户端使用独立凭证。默认开启防破坏保护并随账号权限同步，接入一次即可调用全部已授权工具。</p>
            <code>{overview.endpointUrl}</code>
            <div className="mcp-inline-actions">
              <button className="mcp-button" onClick={() => void copyEndpoint()}>
                {copiedEndpoint ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                {copiedEndpoint ? '已复制' : '复制地址'}
              </button>
              <button className="mcp-button" onClick={() => setCredentialsOpen(true)}>凭证管理与续期</button>
              <button className="mcp-button mcp-primary" onClick={() => setConnectOpen(true)}>
                <Plus size={14} aria-hidden />接入客户端
              </button>
            </div>
            <p>配置中的凭证仅在创建时显示一次。已有客户端无需重新配置。</p>
          </section>
          <section className="mcp-settings-section">
            <h2 className="shrink-0">平台能力</h2>
            <p>能力和可授权范围由你的系统权限决定。未拥有的权限无法授予客户端。</p>
            <div className="mcp-capability-catalog">
              {capabilities.map(cap => {
                const Icon = capabilityVisual(cap.key).icon;
                return (
                  <details key={cap.key}>
                    <summary>
                      <Icon size={17} aria-hidden />
                      <strong>{cap.title}</strong>
                      <span>{cap.availableToMe ? `${grantableToolCount(cap)} 个可授权工具` : '当前账号无权授权'}</span>
                      <ChevronRight size={14} aria-hidden />
                    </summary>
                    <p>{cap.summary}</p>
                    {cap.tools.map(tool => (
                      <div className="mcp-tool" key={tool.name}>
                        <code>{tool.name}</code>
                        <span>{tool.description}</span>
                      </div>
                    ))}
                  </details>
                );
              })}
            </div>
          </section>
          <MapAgentSkillPanel state={skillState} endpointUrl={overview.endpointUrl} />
          <section className="mcp-settings-section">
            <h2 className="shrink-0">配置说明</h2>
            <p>点击「接入客户端」，选择权限保护档位后直接复制接入指令发给任意智能体即可自动识别并完成配置。</p>
            <p>一次性配对码 48 小时内有效；超时未接入的条目会自动清理，也可在客户端列表勾选批量删除。</p>
            <button className="mcp-button" onClick={() => setGuideOpen(true)}>
              <BookOpen size={14} aria-hidden />查看接入指南
            </button>
          </section>
        </div>
      ) : (
        <div className="mcp-client-single lg:min-h-0 lg:flex-1 lg:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
          <div className="mcp-client-content lg:min-h-0">
            {/* 单行极简状态条：取代冗余的四卡信息栏 */}
            <div className="mcp-status-strip">
              <div className="mcp-status-endpoint">
                <span className="mcp-status-label">MCP 地址</span>
                <code title={overview.endpointUrl}>{overview.endpointUrl}</code>
                <button type="button" className="mcp-strip-copy" onClick={() => void copyEndpoint()}>
                  {copiedEndpoint ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                  {copiedEndpoint ? '已复制' : '复制'}
                </button>
              </div>
              <div className="mcp-status-metrics">
                <button type="button" onClick={() => viewCalls('', '', true)}>
                  今日调用 <b>{today.calls}</b> 次
                </button>
                <span>生图 <b>{today.images}</b> 张</span>
                <span>写入 <b>{today.writes}</b> 次</span>
                <button type="button" data-alert={today.denied > 0 || undefined} onClick={() => viewCalls('denied', '', true)}>
                  {today.denied > 0 ? <><b>{today.denied}</b> 次被拦截 · 查看</> : <>拦截 <b>0</b></>}
                </button>
              </div>
            </div>

            {/* 工具栏：全选、搜索、状态筛选、一键清理未使用 */}
            <div className="mcp-list-toolbar">
              {visibleClients.length > 0 && (
                <label className="mcp-select-all">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    aria-label="全选当前列表客户端"
                    onChange={toggleSelectAll}
                  />
                  <span>全选</span>
                </label>
              )}
              <label className="mcp-search">
                <Search size={15} aria-hidden />
                <input
                  aria-label="搜索客户端名称或凭证前缀"
                  placeholder={mobile ? '搜索客户端' : '搜索名称或凭证前缀'}
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                />
              </label>

              {mobile ? (
                <>
                  <button
                    type="button"
                    aria-label="筛选与清理"
                    aria-haspopup="dialog"
                    aria-expanded={filtersOpen}
                    className="flex size-11 items-center justify-center text-token-secondary active:opacity-60"
                    onClick={() => setFiltersOpen(true)}
                  >
                    <SlidersHorizontal size={18} />
                  </button>
                  <button
                    type="button"
                    className="flex min-h-11 items-center gap-1 text-[14px] font-semibold text-token-accent active:opacity-60"
                    onClick={() => setConnectOpen(true)}
                  >
                    <Plus size={16} />接入客户端
                  </button>
                  <MobileBottomSheet open={filtersOpen} title="筛选与清理" onClose={() => setFiltersOpen(false)}>
                    <div className="mcp-mobile-filters">
                      {filterBar}
                      <Button
                        size="sm"
                        disabled={unusedClients.length === 0 || refreshing || Boolean(loadError)}
                        onClick={() => {
                          setFiltersOpen(false);
                          setBatchDialog({ clients: unusedClients, mode: 'unused' });
                        }}
                      >
                        <Trash2 size={14} aria-hidden />清理未使用（{unusedClients.length}）
                      </Button>
                    </div>
                  </MobileBottomSheet>
                </>
              ) : (
                <>
                  {filterBar}
                  <div className="mcp-list-actions">
                    <Button
                      size="sm"
                      disabled={unusedClients.length === 0 || refreshing || Boolean(loadError)}
                      onClick={() => setBatchDialog({ clients: unusedClients, mode: 'unused' })}
                    >
                      <Trash2 size={14} aria-hidden />
                      清理未使用{unusedClients.length > 0 && `（${unusedClients.length}）`}
                    </Button>
                  </div>
                </>
              )}
            </div>

            {/* 勾选操作条：明确区分删除条目与仅停用凭证 */}
            {selectedClients.length > 0 && (
              <div className="mcp-bulk-bar" role="region" aria-label="批量操作">
                <span>已勾选 <b>{selectedClients.length}</b> 个客户端</span>
                <button type="button" className="mcp-bulk-clear" onClick={() => setSelectedIds(new Set())}>取消选择</button>
                <div className="mcp-bulk-actions">
                  <Button
                    size="sm"
                    disabled={refreshing || Boolean(loadError)}
                    onClick={() => setBatchDialog({ clients: selectedClients, mode: 'disable' })}
                  >
                    <Ban size={13} aria-hidden />仅停用凭证
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={refreshing || Boolean(loadError)}
                    onClick={() => setBatchDialog({ clients: selectedClients, mode: 'delete' })}
                  >
                    <Trash2 size={13} aria-hidden />删除所选（{selectedClients.length}）
                  </Button>
                </div>
              </div>
            )}

            <div className="mcp-client-list" role="list" aria-label="客户端列表">
              {visibleClients.length > 0 ? (
                visibleClients.map(client => (
                  <ClientRow
                    key={client.keyId}
                    mobile={mobile}
                    client={client}
                    capabilities={capabilities}
                    selected={selectedIds.has(client.keyId)}
                    onToggleSelect={() => toggleSelect(client.keyId)}
                    onChanged={loadError ? undefined : refresh}
                    onEditQuota={() => setQuotaTarget(client)}
                    onDelete={() => setRevokeTarget({ client, mode: 'delete' })}
                    onHistory={() => viewCalls('', client.keyId)}
                  />
                ))
              ) : (
                <div className="mcp-empty">
                  <Plug size={30} aria-hidden />
                  <h2>
                    {search || clientFilter !== 'all'
                      ? '没有匹配的客户端'
                      : '当前没有已接入的客户端'}
                  </h2>
                  {(search || clientFilter !== 'all') ? (
                    <button className="mcp-button" onClick={() => { setSearch(''); setClientFilter('all'); }}>清除筛选</button>
                  ) : (
                    <button className="mcp-button mcp-primary" onClick={() => setConnectOpen(true)}>接入客户端</button>
                  )}
                </div>
              )}
            </div>

            <footer className="mcp-list-footer">
              <span>共 {visibleClients.length} 个客户端（活跃 {activeClients.length} · 未使用 {unusedClients.length}）</span>
              <span>未接入的待配对条目在 48 小时后自动清理</span>
            </footer>
          </div>
        </div>
      )}

      {batchDialog && (
        <BatchDeleteClientsDialog
          clients={batchDialog.clients}
          mode={batchDialog.mode}
          onClose={() => setBatchDialog(null)}
          onDone={() => {
            setSelectedIds(new Set());
            void refresh();
          }}
        />
      )}

      <QuotaEditorDialog
        client={activeQuotaTarget}
        open={activeQuotaTarget !== null}
        capabilities={capabilities}
        onOpenChange={next => { if (!next) setQuotaTarget(null); }}
        onSaved={refresh}
        onRevoke={() => {
          if (activeQuotaTarget) setRevokeTarget({ client: activeQuotaTarget, mode: 'disable' });
          setQuotaTarget(null);
        }}
      />

      <RevokeClientDialog
        client={revokeTarget?.client ?? null}
        defaultMode={revokeTarget?.mode ?? 'delete'}
        open={revokeTarget !== null}
        onOpenChange={next => { if (!next) setRevokeTarget(null); }}
        onRevoked={() => void refresh()}
      />

      {credentialsOpen && <CredentialDialog onChanged={() => void load()} onClose={() => setCredentialsOpen(false)} />}

      <ConnectAgentDialog
        shareUrl={shareUrl}
        open={connectOpen || !!shareUrl}
        onOpenChange={open => {
          if (!open && shareRequest) closeShare();
          setConnectOpen(open);
        }}
        capabilities={capabilities}
        endpointUrl={overview.endpointUrl}
        onCreated={() => void load()}
      />

      <Dialog
        open={guideOpen}
        onOpenChange={setGuideOpen}
        title="接入 AI 客户端"
        maxWidth={520}
        content={
          <div className="mcp-guide">
            <p>让 Antigravity、Cursor、Codex、Claude Code、WorkBuddy 等智能体安全调用你的 MAP 能力。</p>
            {[
              { title: '选择安全权限并复制指令', text: '默认开启「禁删除」防破坏保护，也可切换为仅只读或自选模块，一键复制接入指令。' },
              { title: '发给任意智能体自动接入', text: '智能体会自动识别自身宿主并一步完成配置与自检。一次性配对码 48 小时内有效，超期未接入自动清理。' },
              { title: '随时查看记录或勾选清理', text: '所有调用都可在「调用记录」追溯；不再使用的客户端可直接勾选彻底删除或一键清理未使用条目。' },
            ].map((step, index) => (
              <div className="mcp-guide-step" key={step.title}>
                <span>{index + 1}</span>
                <div><h3>{step.title}</h3><p>{step.text}</p></div>
              </div>
            ))}
            <button className="mcp-button mcp-primary" onClick={() => { setGuideOpen(false); setConnectOpen(true); }}>
              接入客户端<ArrowRight size={14} aria-hidden />
            </button>
          </div>
        }
      />
    </div>
  );
}

export function ClientRow({
  client,
  capabilities,
  selected = false,
  onToggleSelect,
  onEditQuota,
  onDelete,
  onHistory,
  onChanged,
}: {
  onChanged?: () => Promise<void>;
  mobile?: boolean;
  client: McpClientDto;
  capabilities: McpCapabilityDto[];
  selected?: boolean;
  onToggleSelect?: () => void;
  onEditQuota: () => void;
  onDelete?: () => void;
  onHistory?: () => void;
}) {
  const signal = clientSignal(client, capabilities);
  const missing = client.missingCapabilities ?? [];
  const readOnly = isReadOnlyClient(client);
  const grantedCount = signal.dots.filter(cap => cap.tier !== 'none').length;
  const unavailable = !client.isActive
    ? client.unusableReason === 'revoked' ? '已停用' : client.unusableReason === 'expired' ? '已过期' : '已停用'
    : null;
  const effectivePendingDeadline = (() => {
    if (!client.pendingPairExpiresAt) return null;
    const pairMs = Date.parse(client.pendingPairExpiresAt);
    if (!Number.isFinite(pairMs)) return null;
    const expMs = client.expiresAt ? Date.parse(client.expiresAt) : Number.POSITIVE_INFINITY;
    const minMs = Number.isFinite(expMs) ? Math.min(pairMs, expMs) : pairMs;
    return new Date(minMs).toISOString();
  })();
  const pendingHours = client.isActive && !client.lastUsedAt ? remainingHours(effectivePendingDeadline) : null;
  const identity = clientVisual(client.name);
  const IdentityIcon = identity.icon;

  const permSummary = readOnly
    ? '仅只读权限'
    : client.blockDestructive
      ? (signal.pinned ? `自定义授权（${grantedCount} 项 · 禁删除）` : '跟随账号权限 · 禁删除')
      : (signal.pinned ? `自定义授权（${grantedCount} 项）` : '跟随账号全部权限');

  const permBadge = readOnly
    ? { label: '仅只读', icon: Eye, tone: 'neutral' as const }
    : client.blockDestructive
      ? { label: '禁删除', icon: ShieldCheck, tone: 'safe' as const }
      : signal.pinned
        ? { label: '自定义授权', icon: SlidersHorizontal, tone: 'neutral' as const }
        : null;
  const PermIcon = permBadge?.icon;

  return (
    <div
      className="mcp-client-row"
      data-manual={signal.pinned}
      data-unavailable={!client.isActive}
      data-selected={selected || undefined}
      role="listitem"
      style={{ flexShrink: 0 }}
    >
      <div className="mcp-client-grid">
        <div className="mcp-client-col-main">
          {onToggleSelect && (
            <input
              type="checkbox"
              className="mcp-row-checkbox"
              checked={selected}
              aria-label={`选择 ${client.name}`}
              onChange={onToggleSelect}
            />
          )}
          <span className="mcp-client-avatar" style={{ color: identity.text, background: identity.soft }} title="客户端图标">
            <IdentityIcon size={16} aria-hidden />
          </span>
          <div className="mcp-client-text">
            <div className="mcp-client-heading">
              <strong>{client.name}</strong>
              {client.isActive && permBadge && PermIcon && (
                <span className="mcp-perm-badge" data-tone={permBadge.tone}>
                  <PermIcon size={11} aria-hidden />
                  {permBadge.label}
                </span>
              )}
              {pendingHours !== null && (
                <span className="mcp-pending-tag" data-tone="pending">
                  <Clock3 size={11} aria-hidden />待接入 · 剩余 {pendingHours} 小时自动清理
                </span>
              )}
              {pendingHours === null && client.cleanupReason === 'unused' && client.isActive && (
                <span className="mcp-pending-tag" data-tone="unused">从未使用</span>
              )}
              {unavailable && <span className="mcp-unavailable">{unavailable}凭证</span>}
            </div>
            <div className="mcp-client-sub">
              <code title="凭证前缀">{client.keyPrefix}…</code>
              {!client.isActive
                ? <span>已停用</span>
                : pendingHours !== null
                  ? <span>等待智能体连接</span>
                  : client.cleanupReason === 'unused'
                    ? <span>尚无调用记录</span>
                    : null}
            </div>
          </div>
        </div>

        <div className="mcp-client-col-scope">
          {client.isActive ? (
            <span className="mcp-client-usage">
              <span>{permSummary}</span>
              <span className="mcp-usage-dot" aria-hidden>·</span>
              <span>生图 <b>{client.todayImages}</b> / {currentLimit(client, 'image')} 张</span>
              <span className="mcp-usage-dot" aria-hidden>·</span>
              <span>写入 <b>{client.todayWrites}</b> / {currentLimit(client, 'write')} 次</span>
              {missing.length > 0 && (
                <>
                  <span className="mcp-usage-dot" aria-hidden>·</span>
                  <span className="mcp-missing-inline">另有 {missing.length} 项可开放</span>
                </>
              )}
            </span>
          ) : (
            <span className="mcp-client-usage">凭证已失效 · 历史调用日志已保留</span>
          )}
        </div>

        <div className="mcp-client-col-right">
          {onHistory ? (
            <button
              type="button"
              className="mcp-client-activity"
              onClick={onHistory}
              aria-label={`查看 ${client.name} ${client.keyPrefix} 的历史`}
            >
              {client.lastUsedAt
                ? <>今日 {client.todayCalls} 次 · <RelativeTime value={client.lastUsedAt} refreshIntervalMs={0} /></>
                : client.isActive ? '尚未使用' : '查看记录'}
            </button>
          ) : (
            <span className="mcp-client-activity">
              {client.lastUsedAt
                ? <>今日 {client.todayCalls} 次 · <RelativeTime value={client.lastUsedAt} refreshIntervalMs={0} /></>
                : '尚未使用'}
            </span>
          )}
          <div className="mcp-row-actions">
            {client.unusableReason !== 'revoked' && (
              <Button size="sm" onClick={onEditQuota} aria-label={`管理 ${client.name} ${client.keyPrefix}`}>
                管理
              </Button>
            )}
            {onDelete && (
              <Button
                size="sm"
                variant="ghost"
                onClick={onDelete}
                aria-label={`删除 ${client.name} ${client.keyPrefix}`}
                title="删除条目"
              >
                {client.unusableReason === 'revoked' ? '删除条目' : <Trash2 size={13} aria-hidden />}
              </Button>
            )}
          </div>
        </div>
      </div>

      <ClientRelief client={client} onChanged={onChanged} urgentOnly />
    </div>
  );
}
