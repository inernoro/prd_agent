import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { buildLogListHref } from '@/lib/logNavigation';
import './GovernancePage.css';
import { Server, Cpu, Tags, Shuffle, KeyRound, RefreshCw } from 'lucide-react';
import { bulkClaimConfigAuthority, getPlatforms, getModels, getGatewayAppCallers, getExchanges, getKeyHealth, getConfigAuthorityReport, getProtocolCoverage } from '@/lib/api';
import type { ApiResponse, PlatformItem, ModelItem, ExchangeItem, KeyHealthSummary, ConfigAuthoritySummary, ProtocolCoverageData } from '@/lib/types';
import { Button, InlineAlert, ReadOnlyNotice } from '@/components/ui';
import { HelpPopover } from '@/components/PageShell';
import { PageHead } from '@/components/a3/kit';
import { CardsSkeleton, InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import { FailoverReadinessPanel } from '@/components/a3/FailoverReadinessPanel';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { readViewCache, writeViewCache } from '@/lib/viewCache';

async function readable<T>(request: Promise<ApiResponse<T>>): Promise<ApiResponse<T>> {
  return request.catch(() => ({ success: false, data: null, error: { code: 'NETWORK_ERROR', message: '状态读取中断，请重试' } }));
}

export function GovernancePage() {
  const { tenant } = useAuth();
  const canWrite = canUseCapability(tenant?.role, 'configWrite');
  const govCacheKey = `governance:${tenant?.id ?? 'default'}`;
  const cachedGov = readViewCache<{
    platforms: PlatformItem[];
    models: ModelItem[];
    exchanges: ExchangeItem[];
    keyHealth: KeyHealthSummary;
    configAuthority: ConfigAuthoritySummary;
    protocolCoverage: ProtocolCoverageData;
    appCallerTotal: number;
  }>(govCacheKey)?.value ?? null;
  const [platforms, setPlatforms] = useState<PlatformItem[] | null>(() => cachedGov?.platforms ?? null);
  const [models, setModels] = useState<ModelItem[] | null>(() => cachedGov?.models ?? null);
  const [exchanges, setExchanges] = useState<ExchangeItem[] | null>(() => cachedGov?.exchanges ?? null);
  const [keyHealth, setKeyHealth] = useState<KeyHealthSummary | null>(() => cachedGov?.keyHealth ?? null);
  const [configAuthority, setConfigAuthority] = useState<ConfigAuthoritySummary | null>(() => cachedGov?.configAuthority ?? null);
  const [protocolCoverage, setProtocolCoverage] = useState<ProtocolCoverageData | null>(() => cachedGov?.protocolCoverage ?? null);
  const [appCallerTotal, setAppCallerTotal] = useState<number | null>(() => cachedGov?.appCallerTotal ?? null);
  const [error, setError] = useState<string | null>(null);
  const [importUncertain, setImportUncertain] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [failoverRefreshing, setFailoverRefreshing] = useState(false);
  const [unavailable, setUnavailable] = useState<Set<string>>(new Set());
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setRefreshing(true); setError(null);
    Promise.all([readable(getPlatforms()), readable(getModels()), readable(getExchanges()), readable(getKeyHealth()), readable(getConfigAuthorityReport()), readable(getProtocolCoverage({ sinceHours: 24 })), readable(getGatewayAppCallers({ page: 1, pageSize: 1 }))]).then(
      ([platformsRes, modelsRes, exchangesRes, keyHealthRes, authorityRes, protocolCoverageRes, appCallersRes]) => {
        if (!alive) return;
        const failed = new Set<string>();
        const unavailableSlice = (key: string, message?: string) => { failed.add(key); setError((current) => current || message || '部分状态响应不完整'); };
        const nextPlatforms = platformsRes.success && Array.isArray(platformsRes.data?.items) ? platformsRes.data.items : [];
        const nextModels = modelsRes.success && Array.isArray(modelsRes.data?.items) ? modelsRes.data.items : [];
        const nextExchanges = exchangesRes.success && Array.isArray(exchangesRes.data?.items) ? exchangesRes.data.items : [];
        const nextKeyHealth = keyHealthRes.success && keyHealthRes.data?.summary ? keyHealthRes.data.summary : emptyKeyHealth();
        const nextAuthority = authorityRes.success && authorityRes.data?.summary ? authorityRes.data.summary : emptyConfigAuthority();
        const nextCoverage = protocolCoverageRes.success && Array.isArray(protocolCoverageRes.data?.items) ? protocolCoverageRes.data : emptyProtocolCoverage();
        const nextCallerTotal = appCallersRes.success && Number.isFinite(appCallersRes.data?.total) ? appCallersRes.data.total : 0;
        if (platformsRes.success && Array.isArray(platformsRes.data?.items)) setPlatforms(nextPlatforms); else { setPlatforms(nextPlatforms); unavailableSlice('platforms', platformsRes.error?.message); }
        if (modelsRes.success && Array.isArray(modelsRes.data?.items)) setModels(nextModels); else { setModels(nextModels); unavailableSlice('models', modelsRes.error?.message); }
        if (exchangesRes.success && Array.isArray(exchangesRes.data?.items)) setExchanges(nextExchanges); else { setExchanges(nextExchanges); unavailableSlice('exchanges', exchangesRes.error?.message); }
        if (keyHealthRes.success && keyHealthRes.data?.summary) setKeyHealth(nextKeyHealth); else { setKeyHealth(nextKeyHealth); unavailableSlice('keys', keyHealthRes.error?.message); }
        if (authorityRes.success && authorityRes.data?.summary) setConfigAuthority(nextAuthority); else { setConfigAuthority(nextAuthority); unavailableSlice('authority', authorityRes.error?.message); }
        if (protocolCoverageRes.success && Array.isArray(protocolCoverageRes.data?.items)) setProtocolCoverage(nextCoverage); else { setProtocolCoverage(nextCoverage); unavailableSlice('protocols', protocolCoverageRes.error?.message); }
        if (appCallersRes.success && Number.isFinite(appCallersRes.data?.total)) setAppCallerTotal(nextCallerTotal); else { setAppCallerTotal(nextCallerTotal); unavailableSlice('callers', appCallersRes.error?.message); }
        if (failed.size === 0) {
          writeViewCache(govCacheKey, {
            platforms: nextPlatforms,
            models: nextModels,
            exchanges: nextExchanges,
            keyHealth: nextKeyHealth,
            configAuthority: nextAuthority,
            protocolCoverage: nextCoverage,
            appCallerTotal: nextCallerTotal,
          });
        }
        setUnavailable(failed);
        if (importUncertain && !['platforms', 'models', 'exchanges', 'authority'].some((key) => failed.has(key))) { setImportUncertain(false); setActionMessage('已重新读取配置，请按当前状态核对导入结果。'); }
      },
    ).catch((err) => {
      if (!alive) return;
      setPlatforms((p) => p ?? []); setModels((p) => p ?? []); setExchanges((p) => p ?? []); setKeyHealth((p) => p ?? emptyKeyHealth()); setConfigAuthority((p) => p ?? emptyConfigAuthority()); setProtocolCoverage((p) => p ?? emptyProtocolCoverage()); setAppCallerTotal((p) => p ?? 0);
      setUnavailable(new Set(['platforms', 'models', 'exchanges', 'keys', 'authority', 'protocols', 'callers']));
      setError((e) => e || (err instanceof Error ? err.message : '加载失败'));
    }).finally(() => { if (alive) setRefreshing(false); });
    return () => { alive = false; };
  }, [refresh, govCacheKey]);

  async function claimMapOnlyConfig() {
    if (!canWrite || busyAction || importUncertain || refreshing) return;
    setBusyAction('bulk-claim-authority'); setActionMessage(null);
    try {
      const res = await bulkClaimConfigAuthority({ overwrite: false });
      if (!res.success) {
        if (['FORBIDDEN', 'UNAUTHORIZED', 'INVALID_INPUT'].includes(res.error.code)) setActionMessage(res.error.message || '导入被拒绝');
        else { setImportUncertain(true); setActionMessage('导入结果未确认，可能已有部分配置生效。请刷新状态核对，勿直接重复导入。'); }
        return;
      }
      setActionMessage(`已导入 ${res.data.claimedTotal} 个配置，跳过 ${res.data.skippedTotal} 个已存在配置`);
      setRefresh((value) => value + 1);
    } catch { setImportUncertain(true); setActionMessage('导入结果未确认，请刷新状态核对，勿直接重复导入。'); }
    finally { setBusyAction(null); }
  }

  const anyRefreshing = refreshing || failoverRefreshing;
  const loading = platforms === null || models === null || exchanges === null || keyHealth === null || configAuthority === null || protocolCoverage === null || appCallerTotal === null;

  if (loading && error) return <Empty text={error} />;
  if (loading) {
    return (
      <div className="a3-page lg-governance-page">
        <PageHead
          title="防中断检查"
          meta={<span>检查备用方案、配置、密钥和协议请求状态。</span>}
          actions={<InlineRefreshBadge label="正在加载防中断检查" />}
        />
        <div className="lg-governance-body">
          <CardsSkeleton count={5} a3 label="正在加载防中断检查" />
        </div>
      </div>
    );
  }

  const enabledPlatforms = platforms!.filter((p) => p.enabled).length;
  const enabledModels = models!.filter((m) => m.enabled).length;
  const enabledExchanges = exchanges!.filter((x) => x.enabled).length;
  const keyHealthTone = keyHealth!.status === 'ok'
    ? undefined
    : keyHealth!.status === 'unreadable'
      ? 'var(--err)'
      : 'var(--warn-text)';
  const mapOnlyTotal = configAuthority!.mapOnlyPlatforms + configAuthority!.mapOnlyModels + configAuthority!.mapOnlyExchanges;

  return (
    <div className="a3-page lg-governance-page" data-a3="governance-page" data-ready="true">
      <PageHead
        title="防中断检查"
        meta={<span>检查备用方案、配置、密钥和协议请求状态。</span>}
        actions={(
          <>
            {anyRefreshing ? <InlineRefreshBadge label="正在后台刷新防中断状态" /> : null}
            <button
              type="button"
              className="a3-btn is-ghost"
              disabled={anyRefreshing || busyAction !== null}
              onClick={() => setRefresh((value) => value + 1)}
            >
              <RefreshCw size={14} className={anyRefreshing ? 'lg-spin' : undefined} aria-hidden="true" />刷新状态
            </button>
          </>
        )}
      />

      <div className="lg-governance-body">
        {error ? <InlineAlert tone="error">部分接口加载失败，计数可能不完整：{error}</InlineAlert> : null}
        {actionMessage ? <InlineAlert tone="info">{actionMessage}</InlineAlert> : null}

        <FailoverReadinessPanel
          embedded
          refreshTrigger={refresh}
          onRefreshingChange={setFailoverRefreshing}
        />

        <ProtocolCoveragePanel coverage={protocolCoverage!} unavailable={unavailable.has('protocols')} />

        <div className="lg-governance-config-facts">
          <StatCard icon={<Server size={14} />} label="上游" value={unavailable.has('platforms') ? '未知' : `${enabledPlatforms}/${platforms!.length}`} sub="启用/总数" to="/platforms" />
          <StatCard icon={<Tags size={14} />} label="调用方" value={unavailable.has('callers') ? '未知' : `${appCallerTotal}`} sub="GW 已发现注册项" to="/app-callers" />
          <StatCard icon={<Cpu size={14} />} label="上游模型" value={unavailable.has('models') ? '未知' : `${enabledModels}/${models!.length}`} sub="启用/总数" to="/models" />
          <StatCard icon={<Shuffle size={14} />} label="转接上游" value={unavailable.has('exchanges') ? '未知' : `${enabledExchanges}/${exchanges!.length}`} sub="启用/总数" to="/exchanges" />
          <StatCard
            icon={<KeyRound size={14} />}
            label="密钥自检"
            value={keyHealthLabel(keyHealth!)}
            sub={unavailable.has('keys') ? '状态未读取，请刷新核实' : `${keyHealth!.ok} 可解 · ${keyHealth!.unreadable} 不可解 · ${keyHealth!.missing} 缺省`}
            to="/platforms"
            color={keyHealthTone}
          />
        </div>

        <section className="lg-governance-route-strip">
          <span className="lg-governance-route-title">调用方路由</span>
          <span className="lg-governance-route-desc">
            {configAuthority!.status === 'unknown'
              ? '调用方默认模型状态暂不可用'
              : configAuthority!.activeMissingGatewayPool > 0
                ? `${configAuthority!.activeMissingGatewayPool} 个已登记为启用的调用方缺少可用默认模型（未指定 model 时无法解析）`
                : configAuthority!.activeAppCallers > 0
                  ? '已登记为启用的调用方默认模型可解析'
                  : '当前没有登记为启用的调用方（不代表没有请求）'}
          </span>
          <Link to="/app-callers?status=active" className="a3-link is-accent a3-small">查看调用方</Link>
          <Link to="/logical-models" className="a3-link is-accent a3-small">{canWrite ? '设置模型与默认项' : '查看模型与默认项'}</Link>
          {mapOnlyTotal > 0 ? (
            <>
              <span className="lg-governance-route-desc">有 {mapOnlyTotal} 项已有 MAP 配置可导入</span>
              <HelpPopover label="导入已有配置">将已有上游、模型与转接配置复制到网关；保留密钥，跳过已存在的配置。</HelpPopover>
              {canWrite ? (
                <Button size="sm" variant="secondary" disabled={refreshing || busyAction !== null || importUncertain} onClick={() => void claimMapOnlyConfig()}>
                  {busyAction ? '导入中…' : '导入已有配置'}
                </Button>
              ) : null}
            </>
          ) : null}
        </section>
        {!canWrite ? <ReadOnlyNotice>当前角色可以查看状态；修改配置需要管理员权限。</ReadOnlyNotice> : null}
      </div>
    </div>
  );
}

function StatCard({ icon, label, value, sub, to, color }: { icon: JSX.Element; label: string; value: string; sub: string; to: string; color?: string }) {
  return (
    <Link to={to} className="lg-governance-fact-cell">
      <span className="lg-governance-fact-label">{icon}{label}</span>
      <span className="lg-governance-fact-val" style={color ? { color } : undefined}>{value}</span>
      <span className="lg-governance-fact-sub">{sub}</span>
    </Link>
  );
}

function ProtocolCoveragePanel({ coverage, unavailable }: { coverage: ProtocolCoverageData; unavailable: boolean }) {
  return (
    <section className="lg-governance-protocols">
      <div className="lg-governance-sec-head">
        <h2>
          协议请求
          <HelpPopover label="协议请求">显示最近 24 小时的请求与失败数量。没有请求表示暂无流量，不代表协议不可用；需要排查时打开日志。</HelpPopover>
        </h2>
        <span className="lg-governance-sec-meta">最近 {coverage.sinceHours} 小时</span>
      </div>
      {unavailable ? (
        <div role="status" className="a3-t2 a3-small">协议请求状态暂不可用。请刷新状态核实，或<Link className="a3-link is-accent" to="/logs">查看请求记录</Link>。</div>
      ) : coverage.items.length ? (
        coverage.items.map((item) => (
          <article key={item.ingressProtocol}>
            <div>
              <h3>{item.label}</h3>
              {item.logRequests === 0 ? <span>暂无请求</span> : null}
              {item.requestTypes.length ? <div className="lg-protocol-types">{item.requestTypes.join('、')}</div> : null}
            </div>
            <dl>
              <div><dt>请求</dt><dd>{item.logRequests}</dd></div>
              <div><dt>HTTP</dt><dd>{item.httpRequests}</dd></div>
              <div><dt>失败</dt><dd className={item.failedRequests > 0 ? 'a3-err' : undefined}>{item.failedRequests}</dd></div>
              <div><dt>参数未采用</dt><dd>{item.droppedParameterRequests}</dd></div>
            </dl>
            <div className="lg-protocol-task-links">
              <Link to={item.logsLink}>查看请求</Link>
              {item.failedRequests > 0 ? <Link to={buildLogListHref({ ingressProtocol: item.ingressProtocol, status: 'failed', range: '1d' })}>排查失败</Link> : null}
              <Link to={item.appCallersLink}>调用方</Link>
            </div>
          </article>
        ))
      ) : (
        <div role="status" className="a3-t2 a3-small">当前范围没有协议记录。</div>
      )}
    </section>
  );
}

function emptyKeyHealth(): KeyHealthSummary {
  return {
    primaryConfigured: false,
    legacySecretCount: 0,
    total: 0,
    ok: 0,
    missing: 0,
    unreadable: 0,
    legacyReadable: 0,
    stubUnreadable: 0,
    status: 'unknown',
  };
}

function emptyConfigAuthority(): ConfigAuthoritySummary {
  return {
    mapPools: 0,
    gatewayPools: 0,
    mapOnlyPools: 0,
    mapPlatforms: 0,
    gatewayPlatforms: 0,
    mapOnlyPlatforms: 0,
    mapModels: 0,
    gatewayModels: 0,
    mapOnlyModels: 0,
    mapExchanges: 0,
    gatewayExchanges: 0,
    mapOnlyExchanges: 0,
    appCallersTotal: 0,
    activeAppCallers: 0,
    activeWithGatewayPool: 0,
    activeWithUsableGatewayPool: 0,
    activeMissingGatewayPool: 0,
    activeBoundPoolWithoutUsableMember: 0,
    discoveredAppCallers: 0,
    configuredAppCallers: 0,
    disabledAppCallers: 0,
    mapFallbackObjectsRemaining: 0,
    activeAppCallerMapFallbackReady: false,
    activeAppCallerMapFallbackPolicy: 'configurable',
    readinessPercent: 0,
    status: 'unknown',
  };
}

function emptyProtocolCoverage(): ProtocolCoverageData {
  return {
    releaseCommit: null,
    sinceHours: 24,
    generatedAt: '',
    totalLogRequests: 0,
    totalRegisteredAppCallers: 0,
    totalActiveAppCallers: 0,
    coveredProtocols: 0,
    missingRuntimeProtocols: 4,
    items: ['gw-native', 'openai-compatible', 'claude-compatible', 'gemini-compatible'].map((protocol) => ({
      ingressProtocol: protocol,
      label: protocolCoverageTitle(protocol),
      status: 'no-evidence',
      registeredAppCallers: 0,
      activeAppCallers: 0,
      coveredActiveAppCallers: 0,
      missingActiveAppCallers: 0,
      logRequests: 0,
      httpRequests: 0,
      failedRequests: 0,
      droppedParameterRequests: 0,
      requestTypes: [],
      missingActiveAppCallerCodes: [],
      lastSeenAt: null,
      logsLink: `/logs?ingressProtocol=${encodeURIComponent(protocol)}`,
      appCallersLink: `/app-callers?ingressProtocol=${encodeURIComponent(protocol)}`,
    })),
  };
}

function keyHealthLabel(summary: KeyHealthSummary) {
  if (summary.status === 'ok') return 'OK';
  if (summary.status === 'legacy') return 'Legacy';
  if (summary.status === 'config-missing') return '缺配置';
  if (summary.status === 'unreadable') return '不可解';
  return '未知';
}

function protocolCoverageTitle(protocol: string) {
  if (protocol === 'gw-native') return 'GW Native';
  if (protocol === 'openai-compatible') return 'OpenAI-compatible';
  if (protocol === 'claude-compatible') return 'Claude-compatible';
  if (protocol === 'gemini-compatible') return 'Gemini-compatible';
  return protocol;
}

function Empty({ text }: { text: string }) {
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 'var(--fs-secondary)' }}>
      {text}
    </div>
  );
}
