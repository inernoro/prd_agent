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
import { Headphones, AlertTriangle, ArrowRight, BookOpen, ChevronRight, Copy, Plug, Plus, RefreshCw, Search, ShieldCheck, Settings2, Activity, SlidersHorizontal, Image, PenLine, Clock3, History, Unplug } from 'lucide-react';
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
import { pairingCodeNotice } from './clientRegistry';
import { McpCallsPanel } from './McpCallsPanel';
import { MapAgentSkillPanel, useMapAgentSkillManifest } from './MapAgentSkillPanel';
import { QuotaEditorDialog } from './QuotaEditorDialog';
import { BatchRevokeClientDialog, RevokeClientDialog } from './RevokeClientDialog';
import { copyToClipboard } from './clipboard';
import { capabilityVisual } from './capabilityRegistry';
import { grantableToolCount } from './scopePlan';
import { clientSignal } from './signalEncoding';
import { clientVisual } from './clientVisualRegistry';
import { McpSummaryRail } from './McpSummaryRail';
import { secureSameSiteEndpoint } from './endpointUrl';
import './mcp-console.css';
import { SpeechPanel } from './SpeechPanel';
import { ClientRelief, currentLimit } from './McpRelief';
import { accessLabel } from './editAuthorization';

const McpCallTrendChart = lazy(() => import('./McpCallTrendChart').then(module => ({ default: module.McpCallTrendChart })));

type Tab = 'clients' | 'calls' | 'settings' | 'speech';
const TABS: Array<{ key: Tab; label: string; icon: typeof Plug }> = [{ key: 'clients', label: '客户端', icon: Plug }, { key: 'calls', label: '调用记录', icon: Activity }, { key: 'speech', label: '语音创作', icon: Headphones }, { key: 'settings', label: '接入配置', icon: Settings2 }];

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
  const [revokeTarget, setRevokeTarget] = useState<McpClientDto | null>(null);
  const [speechTools, setSpeechTools] = useState<HTMLDivElement | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [callsKeyId, setCallsKeyId] = useState('');
  const [callsStatus, setCallsStatus] = useState('');
  const [callsToday, setCallsToday] = useState(false);
  const [callsView, setCallsView] = useState(0);
  const [trendOpen, setTrendOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [batchTargets, setBatchTargets] = useState<McpClientDto[] | null>(null);
  const [filter, setFilter] = useState('all');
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
  // 离开额度视图时会撤销到期计时器。重新进入时始终向服务端确认，覆盖浏览器前进和后退。
  useEffect(() => { void load(); }, [load, tab]);
  const clients = useMemo(() => [...(overview?.clients ?? []), ...(overview?.revokedClients ?? [])], [overview]);
  const capabilities = useMemo(() => overview?.capabilities ?? [], [overview]);
  useEffect(() => {
    if (!overview || (tab !== 'calls' && tab !== 'clients')) return;
    const deadlines = clients.flatMap(c => (c.limits ?? []).flatMap(l => l.expiresAt ? [Date.parse(l.expiresAt)] : []));
    for (const c of clients) if (c.rateBlockedUntil) deadlines.push(Date.parse(c.rateBlockedUntil));
    const now = Date.now();
    const until = Math.min(...[Date.parse(overview.today.sinceUtc) + 86400000, ...deadlines].filter(t => t > now));
    // 切回窗口或额度到期同时更新授权、任务和额度。调用列表会原位更新同一查询。
    const timer = Number.isFinite(until) ? window.setTimeout(() => void refresh(), until - now + 500) : undefined;
    const focus = () => { if (!document.hidden) void refresh(); };
    window.addEventListener('focus', focus);
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', focus); };
  }, [clients, overview, refresh, tab]);
  const activeCount = clients.filter(client => client.isActive).length;
  const historyCount = clients.length - activeCount;
  const cleanupCandidates = clients.filter(client => client.cleanupReason);
  const visibleClients = clients.filter(client => {
    if (client.isActive === showHistory) return false;
    const matches = `${client.name} ${client.keyPrefix}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
    return matches && (showHistory || filter === 'all' || (filter === 'manual' && client.scopeMode === 'manual')
      || (filter.startsWith('cap:') && clientSignal(client, capabilities).dots.some(cap => cap.key === filter.slice(4) && cap.tier !== 'none')));
  });
  if (showHistory) {
    visibleClients.sort((a, b) => (Date.parse(b.historyAt ?? '') || 0) - (Date.parse(a.historyAt ?? '') || 0));
  }
  const viewCalls = (status = '', keyId = '', todayOnly = false) => { if (tab === 'calls') void load(); setCallsToday(todayOnly); setCallsKeyId(keyId); setCallsStatus(status); setCallsView(n => n + 1); setTab('calls'); };

  if (loading) return <div className="flex h-full items-center justify-center"><PrdLoader size={44} /></div>;
  if (!overview) return <div className="mcp-load-error"><ShieldCheck size={26} aria-hidden /><h1>接入数据暂时不可用</h1><p>{loadError} 已有授权和调用记录不会因此丢失。</p><button className="mcp-button mcp-primary" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? '正在重试…' : '重新加载'}</button></div>;
  const today = overview.today;


  const summaryRail = <McpSummaryRail overview={overview} onCalls={status => viewCalls(status, '', true)} onChanged={loadError ? undefined : refresh} onCapability={key => { setShowHistory(false); setSearch(''); setFilter(`cap:${key}`); }} onSettings={() => setTab('settings')} />;
  const clientActions = (
    <>
        {!showHistory && <select aria-label="筛选客户端" value={filter} onChange={event => { setFilter(event.target.value); setFiltersOpen(false); }}>
          <option value="all">全部可用客户端</option><option value="manual">自定义授权</option>
          <optgroup label="按能力筛选">{capabilities.map(cap => <option key={cap.key} value={`cap:${cap.key}`}>{cap.title}授权</option>)}</optgroup>
        </select>}
        <div className="mcp-list-actions">
          <Button size="sm" aria-pressed={showHistory} onClick={() => { setFiltersOpen(false); setShowHistory(value => !value); setSearch(''); setFilter('all'); }}>
            <History size={14} aria-hidden />{showHistory ? '返回可用客户端' : `查看历史（${historyCount}）`}
          </Button>
          <Button size="sm" disabled={cleanupCandidates.length === 0 || refreshing || Boolean(loadError)} onClick={() => { setFiltersOpen(false); setBatchTargets(cleanupCandidates); }}>
            <Unplug size={14} aria-hidden />批量断开{cleanupCandidates.length > 0 && `（${cleanupCandidates.length}）`}
          </Button>
        </div>
    </>
  );

  return <div className="mcp-console flex min-h-full flex-col lg:h-full lg:min-h-0">
    {mobile && slot && createPortal(
      <button type="button" className="mobile-create-trigger" aria-label="智能体接入台快捷操作" aria-haspopup="dialog"
        aria-expanded={createMenu} onClick={() => setCreateMenu(true)}><span><Plus size={21} /></span></button>, slot,
    )}
    {mobile && <MobileCreateSheet title="智能体接入台" open={createMenu} onClose={() => setCreateMenu(false)} items={[
      { key: 'connect', label: '接入客户端', icon: <Plug size={17} />, onClick: () => setConnectOpen(true) },
      { key: 'guide', label: '接入指南', icon: <BookOpen size={17} />, onClick: () => setGuideOpen(true) },
      ...(tab === 'speech' ? [] : [{ key: 'refresh', label: refreshing ? '正在刷新' : '刷新', icon: <RefreshCw size={17} />, disabled: refreshing, onClick: () => void refresh() }]),
      { key: 'settings', label: '接入配置', icon: <Settings2 size={17} />, onClick: () => setTab('settings') },
    ]} />}
    <div className="mcp-header">
      <PageHeader title="智能体接入台" onBack={speechBack?.run} backLabel={speechBack?.label} meta={
        <SegmentPills<Tab> semantics="tabs" ariaLabel="接入管理视图" className="mcp-tabs min-w-0"
          options={TABS.map(item => ({
            value: item.key, label: item.label, icon: !mobile && <item.icon size={14} className="hidden xl:block" aria-hidden />,
            badge: !mobile && item.key === 'clients' ? <span className="text-xs">{activeCount}</span> : undefined,
          }))}
          value={tab} onChange={key => key === 'calls' ? viewCalls() : setTab(key)} />
      } actions={tab === 'speech' ? <div ref={setSpeechTools} className="flex items-center gap-2" /> : !mobile && <>
        <Button size="sm" aria-label={refreshing ? '正在刷新' : '刷新'} disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={14} aria-hidden className={refreshing ? 'animate-spin' : undefined} /><span className="hidden lg:inline">刷新</span></Button>
        <Button size="sm" aria-label="接入指南" className="mcp-guide-button" onClick={() => setGuideOpen(true)}><BookOpen size={14} aria-hidden />接入指南</Button>
        <Button size="sm" variant="primary" aria-label="接入客户端" onClick={() => setConnectOpen(true)}><Plus size={14} aria-hidden /><span>接入<span className="hidden sm:inline">客户端</span></span></Button>
      </>} />
    </div>
    {loadError && <div className="mcp-alert" role="alert"><AlertTriangle size={16} aria-hidden /><span>刷新失败：{loadError} 当前保留上次加载的数据。</span><button onClick={() => void refresh()} disabled={refreshing}>重试</button></div>}
    {tab === 'calls' && (today.failed > 0 || today.denied > 0) && <div className="mcp-alert"><AlertTriangle size={17} aria-hidden /><span>{today.failed > 0 && <>今日有 <b>{today.failed} 次</b>调用失败</>}{today.failed > 0 && today.denied > 0 && ' · '}{today.denied > 0 && <>今日曾拦截 {today.denied} 次调用</>}</span>{today.failed > 0 && <button onClick={() => viewCalls('error', '', true)}>查看今日失败<ArrowRight size={14} aria-hidden /></button>}{today.denied > 0 && <button onClick={() => viewCalls('denied', '', true)}>查看今日拦截<ChevronRight size={14} aria-hidden /></button>}</div>}
    {tab === 'speech' ? <SpeechPanel refreshToken={refreshToken} toolsHost={speechTools} onMobileBackChange={setSpeechBack} /> : tab === 'calls' ? <div className="mcp-tab-content lg:min-h-0 lg:flex-1">
      <details className="mcp-trend-disclosure" open={trendOpen} onToggle={event => setTrendOpen(event.currentTarget.open)}>
        <summary>查看调用趋势</summary>
        {trendOpen && <Suspense fallback={<p className="mcp-trend-loading">正在加载趋势图…</p>}><McpCallTrendChart trend={overview.callTrend} /></Suspense>}
      </details>
      <McpCallsPanel key={callsView} clients={clients} capabilities={capabilities} refreshToken={refreshToken} initialStatus={callsStatus} initialKeyId={callsKeyId} initialToday={callsToday} overviewStale={!!loadError} onManage={setQuotaTarget} onAuthorized={load} />
    </div> : tab === 'settings' ? <div className="mcp-settings lg:min-h-0 lg:flex-1 lg:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
      <section className="mcp-settings-section"><h2 className="shrink-0">连接地址</h2><p>每个客户端使用独立凭证。默认授权随账号权限更新，接入一次即可调用全部已授权工具。</p><code>{overview.endpointUrl}</code><div className="mcp-inline-actions"><button className="mcp-button" onClick={async () => { if (await copyToClipboard(overview.endpointUrl)) toast.success('连接地址已复制'); else toast.error('复制失败，请手动复制连接地址'); }}><Copy size={14} aria-hidden />复制地址</button><button className="mcp-button" onClick={() => setCredentialsOpen(true)}>凭证管理与续期</button><button className="mcp-button mcp-primary" onClick={() => setConnectOpen(true)}><Plus size={14} aria-hidden />接入客户端</button></div><p>配置中的凭证仅在创建时显示一次。已有客户端无需重新配置。</p></section>
      <section className="mcp-settings-section"><h2 className="shrink-0">平台能力</h2><p>能力和可授权范围由你的系统权限决定。未拥有的权限无法授予客户端。</p><div className="mcp-capability-catalog">{capabilities.map(cap => { const Icon = capabilityVisual(cap.key).icon; return <details key={cap.key}><summary><Icon size={17} aria-hidden /><strong>{cap.title}</strong><span>{cap.availableToMe ? `${grantableToolCount(cap)} 个可授权工具` : '当前账号无权授权'}</span><ChevronRight size={14} aria-hidden /></summary><p>{cap.summary}</p>{cap.tools.map(tool => <div className="mcp-tool" key={tool.name}><code>{tool.name}</code><span>{tool.description}</span></div>)}</details>; })}</div></section>
      <MapAgentSkillPanel state={skillState} endpointUrl={overview.endpointUrl} />
      <section className="mcp-settings-section"><h2 className="shrink-0">配置说明</h2><p>点击“接入客户端”，选择客户端后复制一条 MAP 技能接入口令。默认跟随你的权限，也可在高级设置中自定义授权。</p><p>在 AI 客户端发起任务后，可通过“调用记录”查看执行结果和产物。停止授权请在客户端的“管理”中撤销接入，历史记录会保留。</p><button className="mcp-button" onClick={() => setGuideOpen(true)}><BookOpen size={14} aria-hidden />查看接入指南</button></section>
    </div> : <div className="mcp-client-workspace lg:min-h-0 lg:flex-1"><div className="mcp-client-area lg:min-h-0 lg:overflow-y-auto"><div className="mcp-client-content lg:min-h-0">
      <div className="mcp-list-toolbar">
        <label className="mcp-search"><Search size={15} aria-hidden /><input aria-label="搜索客户端名称或凭证前缀" placeholder={mobile ? '搜索客户端' : '搜索名称或凭证前缀'} value={search} onChange={event => setSearch(event.target.value)} /></label>
        {mobile ? <>
          <button type="button" aria-label="筛选与管理" aria-haspopup="dialog" aria-expanded={filtersOpen}
            className="flex size-11 items-center justify-center text-token-secondary active:opacity-60" onClick={() => setFiltersOpen(true)}><SlidersHorizontal size={18} /></button>
          <button type="button" className="flex min-h-11 items-center gap-1 text-[14px] font-semibold text-token-accent active:opacity-60"
            onClick={() => setConnectOpen(true)}><Plus size={16} />接入客户端</button>
          {(filter !== 'all' || showHistory) && (
            <button type="button" className="flex min-h-11 w-full items-center justify-between text-[14px]" onClick={() => { setShowHistory(false); setFilter('all'); setSearch(''); }}>
              <span>{showHistory ? '历史客户端' : filter === 'manual' ? '自定义授权' : capabilities.find(cap => filter === `cap:${cap.key}`)?.title}</span>
              <span className="text-token-secondary">查看全部可用</span>
            </button>
          )}
          <MobileBottomSheet open={filtersOpen} title="筛选与管理" onClose={() => setFiltersOpen(false)}>
            <div className="mcp-mobile-filters">{clientActions}</div>
          </MobileBottomSheet>
        </> : clientActions}
      </div>
      <div className="mcp-client-list" role="list" aria-label={showHistory ? '历史客户端' : '可用客户端'}>
        {visibleClients.length > 0 ? visibleClients.map(client => <ClientRow onChanged={loadError ? undefined : refresh} mobile={mobile} key={client.keyId} client={client} capabilities={capabilities} onEditQuota={() => setQuotaTarget(client)} onHistory={() => viewCalls('', client.keyId)} />)
          : <div className="mcp-empty">
            <Plug size={30} aria-hidden />
            <h2>{search || filter !== 'all' ? '没有匹配的客户端' : showHistory ? '暂无失效客户端' : clients.length ? '没有可用的客户端' : '当前没有已接入的客户端'}</h2>
            {(search || filter !== 'all')
              ? <button className="mcp-button" onClick={() => { setSearch(''); setFilter('all'); }}>清除筛选</button>
              : !showHistory && <button className="mcp-button mcp-primary" onClick={() => setConnectOpen(true)}>接入客户端</button>}
          </div>}
      </div>
      <footer className="mcp-list-footer">共 {visibleClients.length} 个{showHistory ? '历史' : '可用'}客户端</footer>
      </div>
    </div>{mobile ? <details className="mcp-mobile-overview"><summary>接入概览</summary>{summaryRail}</details> : summaryRail}</div>}
    {batchTargets && <BatchRevokeClientDialog clients={batchTargets} onClose={() => setBatchTargets(null)} onRevoked={refresh} />}
    <QuotaEditorDialog client={quotaTarget} open={quotaTarget !== null} capabilities={capabilities} onOpenChange={next => { if (!next) setQuotaTarget(null); }} onSaved={refresh} onRevoke={() => { setRevokeTarget(quotaTarget); setQuotaTarget(null); }} />
    <RevokeClientDialog client={revokeTarget} open={revokeTarget !== null} onOpenChange={next => { if (!next) setRevokeTarget(null); }} onRevoked={() => void load()} />
    {credentialsOpen && <CredentialDialog onChanged={() => void load()} onClose={() => setCredentialsOpen(false)} />}
    <ConnectAgentDialog shareUrl={shareUrl} open={connectOpen || !!shareUrl} onOpenChange={open => {
      if (!open && shareRequest) closeShare();
      setConnectOpen(open);
    }} capabilities={capabilities} endpointUrl={overview.endpointUrl}
      pairingCodeLifetimeMinutes={overview.pairingCodeLifetimeMinutes} onCreated={() => void load()} />
    <Dialog open={guideOpen} onOpenChange={setGuideOpen} title="接入 AI 客户端" maxWidth={520} content={<div className="mcp-guide"><p>让 Codex、Claude Code 等 AI 客户端通过 MCP 使用你在平台上的能力。</p>{[{ title: '选择客户端，复制接入口令', text: '选择客户端并填写名称。默认授权账号可用的全部操作，高级设置可缩小范围。' }, { title: '粘贴到对应的智能体', text: `口令中的${pairingCodeNotice(overview.pairingCodeLifetimeMinutes)}智能体读取 MAP 技能后完成连接和自检。请勿公开口令。` }, { title: '发起任务，查看执行结果', text: '在客户端中发起任务，返回“调用记录”检查结果。失败或被拦截的调用会显示原因和后续操作。' }].map((step, index) => <div className="mcp-guide-step" key={step.title}><span>{index + 1}</span><div><h3>{step.title}</h3><p>{step.text}</p></div></div>)}<button className="mcp-button mcp-primary" onClick={() => { setGuideOpen(false); setConnectOpen(true); }}>接入客户端<ArrowRight size={14} aria-hidden /></button></div>} />
  </div>;
}

export function ClientRow({ mobile, client, capabilities, onEditQuota, onHistory, onChanged }: { onChanged?: () => Promise<void>; mobile?: boolean; client: McpClientDto; capabilities: McpCapabilityDto[]; onEditQuota: () => void; onHistory?: () => void }) {
  const signal = clientSignal(client, capabilities);
  const missing = client.missingCapabilities ?? [];
  const unavailable = !client.isActive ? client.unusableReason === 'revoked' ? '已断开' : client.unusableReason === 'expired' ? '已过期' : '已停用' : null;
  const identity = clientVisual(client.name);
  const IdentityIcon = identity.icon;
  const ModeIcon = signal.pinned ? SlidersHorizontal : ShieldCheck;
  const capabilityLabels = client.isActive && <div className="mcp-client-capabilities" aria-label="授权范围">{signal.dots.map(cap => {
      const visual = capabilityVisual(cap.key);
      const Icon = visual.icon;
      const granted = cap.tier !== 'none';
      const definition = capabilities.find(item => item.key === cap.key);
      const label = cap.tier === 'full' ? '已开放' : accessLabel({ key: cap.key, writeScope: definition?.writeScope }, cap.tier);
      return <span className="mcp-capability-label" data-tier={cap.tier} key={cap.key} style={granted ? { color: visual.text, background: visual.soft, borderColor: visual.border } : undefined}><Icon size={12} aria-hidden />{cap.title}<span>{label}</span></span>;
    })}{signal.extraScopes.length > 0 && <span className="mcp-extra-scopes">另有 {signal.extraScopes.length} 项独立接口</span>}</div>;
  return <div className="mcp-client-row" data-manual={signal.pinned} data-unavailable={!client.isActive} role="listitem" style={{ flexShrink: 0 }}>
    <div className="mcp-client-top">
      <div className="mcp-client-identity"><span className="mcp-client-avatar" style={{ color: identity.text, background: identity.soft }} title="按客户端名称匹配的图标"><IdentityIcon size={20} aria-hidden /></span><div className="mcp-client-heading"><strong>{client.name}</strong><span className="mcp-client-mode" data-manual={signal.pinned}><ModeIcon size={11} aria-hidden />{signal.pinned ? '自定义授权' : '跟随我的权限'}</span>{unavailable && <span className="mcp-unavailable">{unavailable}</span>}</div></div>
      <code className="mcp-key-prefix" title="凭证前缀：用于区分同名客户端">{client.keyPrefix}…</code>
      {client.unusableReason !== 'revoked' && <Button size="sm" onClick={onEditQuota} aria-label={`管理 ${client.name} ${client.keyPrefix}`}><Settings2 size={13} aria-hidden />管理</Button>}
    </div>
    {!mobile && capabilityLabels}
    <div className="mcp-client-bottom">{client.isActive && <div className="mcp-client-usage"><span><Image size={12} aria-hidden />生图 <b>{client.todayImages}</b> / {currentLimit(client, 'image')} 张</span><span><PenLine size={12} aria-hidden />写入 <b>{client.todayWrites}</b> / {currentLimit(client, 'write')} 次</span></div>}<div className="mcp-client-last">{onHistory && <button className="mcp-client-history" onClick={onHistory} aria-label={`查看 ${client.name} ${client.keyPrefix} 的历史`}><History size={13} aria-hidden />历史</button>}<Clock3 size={11} aria-hidden />今日 {client.todayCalls} 次 · {client.lastUsedAt ? <>凭证最近使用 <RelativeTime value={client.lastUsedAt} refreshIntervalMs={0} /></> : '凭证尚未使用'}</div></div>
    <ClientRelief client={client} onChanged={onChanged} />
    {mobile && client.isActive && <details className="mcp-mobile-scopes">
      <summary>授权范围 · 已开放 {signal.dots.filter(cap => cap.tier !== 'none').length} 项能力</summary>
      {capabilityLabels}
      {missing.length > 0 && <p className="mcp-missing">另有 {missing.length} 项能力可在“管理”中开放。</p>}
    </details>}
    {!mobile && missing.length > 0 && <p className="mcp-missing">另有 {missing.length} 项能力可在“管理”中开放。</p>}
  </div>;
}
