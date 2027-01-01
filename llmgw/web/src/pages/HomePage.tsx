import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Activity, ArrowRight, BookOpen, KeyRound, MessageSquare, RefreshCw, X } from 'lucide-react';
import { getHealth, getOverviewBucketDetail, getOverviewConsole, getTenantOverview } from '@/lib/api';
import type {
  OverviewBucketDetail,
  OverviewConsoleRange,
  OverviewConsoleResponse,
  OverviewDistDimension,
  OverviewDistItem,
  OverviewRecentItem,
  OverviewTrafficBucket,
} from '@/lib/overviewConsoleTypes';
import type { OverviewRankItem, TenantOverviewData, TenantSession } from '@/lib/types';
import { Dot, HelpLink, LoadState, Seg, Spark, fmtCalls, fmtMs, useQuery } from '@/components/a3/kit';
import { DetailsBlock } from '@/components/PageShell';
import { CalendarSpend } from '@/components/CalendarSpend';
import { OnboardingChecklist } from '@/components/OnboardingChecklist';
import { useAuth } from '@/lib/auth';
import { canAccessPage, canUseCapability } from '@/lib/access';
import { buildLogDetailHref, buildLogListHref, buildLogRequestHref } from '@/lib/logNavigation';
import { appDisplayName, fmtShortTime } from '@/lib/logsHelpers';
import {
  buildBucketDetailCacheKey,
  buildOverviewCacheKey,
  readViewCache,
  writeViewCache,
} from '@/lib/viewCache';
import './HomePage.css';

const ANOMALY_MUTE_STORAGE_KEY = 'llmgw.anomaly-mute.v1';
const ANOMALY_MUTE_MS = 2 * 60 * 60 * 1000;

type SelectedTrafficBucket = {
  index: number;
  label: string;
  ok: number;
  err: number;
  fromIso: string;
  toIso: string;
};

function readMutedAnomalies(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = JSON.parse(window.localStorage.getItem(ANOMALY_MUTE_STORAGE_KEY) || '{}') as Record<string, number>;
    const now = Date.now();
    const cleaned: Record<string, number> = {};
    for (const [k, until] of Object.entries(raw)) {
      if (typeof until === 'number' && until > now) cleaned[k] = until;
    }
    return cleaned;
  } catch {
    return {};
  }
}

function saveMutedAnomaly(clusterKey: string): Record<string, number> {
  const next = { ...readMutedAnomalies(), [clusterKey]: Date.now() + ANOMALY_MUTE_MS };
  try {
    window.localStorage.setItem(ANOMALY_MUTE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage quota */
  }
  return next;
}

function normalizeRange(raw: string | null): OverviewConsoleRange {
  if (raw === '7d') return '7d';
  if (raw === '30d') return '30d';
  return '24h';
}

function normalizeRangeCopy(text?: string | null): string {
  if (!text) return '';
  return text
    .replace(/前\s*24h\b/gi, '前 24 小时')
    .replace(/前\s*7d\b/gi, '前 7 天')
    .replace(/前\s*30d\b/gi, '前 30 天')
    .replace(/(?:近\s*)?24h\b/gi, '近 24 小时')
    .replace(/(?:近\s*)?7d\b/gi, '近 7 天')
    .replace(/(?:近\s*)?30d\b/gi, '近 30 天');
}

function formatRangeMeta(fromIso: string, toIso: string, isFixedWindow: boolean): string {
  const fromMs = Date.parse(fromIso);
  if (!Number.isFinite(fromMs)) return '最近统计区间';
  const from = new Date(fromMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const startText = `${from.getMonth() + 1} 月 ${from.getDate()} 日 ${pad(from.getHours())}:${pad(from.getMinutes())}`;
  if (!isFixedWindow) return `${startText} 至现在`;
  const toMs = Date.parse(toIso);
  if (!Number.isFinite(toMs)) return `${startText} 至现在`;
  const to = new Date(toMs);
  return `${startText} 至 ${to.getMonth() + 1} 月 ${to.getDate()} 日 ${pad(to.getHours())}:${pad(to.getMinutes())}`;
}

function formatBucketWindow(fromIso: string, toIso: string): string {
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return '所选时段';
  const fmtDate = (ms: number) =>
    new Date(ms).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  const fmtTime = (ms: number) =>
    new Date(ms).toLocaleTimeString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });
  const start = fmtDate(fromMs);
  const sameDay = start.slice(0, 5) === fmtDate(toMs).slice(0, 5);
  return `${start} – ${sameDay ? fmtTime(toMs) : fmtDate(toMs)}`;
}

function formatBucketMoney(amount: number, currency: string): string {
  const symbol = currency === 'CNY' ? '¥' : '$';
  if (amount > 0 && amount < 0.01) return `${symbol}${amount.toFixed(4)}`;
  return `${symbol}${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatRankCosts(usd?: number | null, cny?: number | null): string {
  const parts: string[] = [];
  if (usd != null) parts.push(formatBucketMoney(usd, 'USD'));
  if (cny != null) parts.push(formatBucketMoney(cny, 'CNY'));
  return parts.length ? parts.join(' · ') : '未计价';
}

function canOpenTodoTarget(tenant: TenantSession | null | undefined, to: string): boolean {
  if (to.startsWith('/platforms') || to.startsWith('/models')) return canAccessPage(tenant, 'routeConfig');
  if (to.startsWith('/logs')) return canAccessPage(tenant, 'logs');
  if (to.startsWith('/service-keys')) return canAccessPage(tenant, 'serviceKeys');
  return true;
}

function rankToDistribution(items: OverviewRankItem[], total: number): OverviewDistItem[] {
  if (!items.length || total <= 0) return [];
  const top = items.slice(0, 3);
  const mapped = top.map(item => ({
    name: item.label || item.key,
    pct: Math.max(0, Math.round((item.count * 100) / total)),
  }));
  const topSum = top.reduce((sum, item) => sum + item.count, 0);
  if (total > topSum && items.length > 3) {
    mapped.push({ name: `其他 ${items.length - 3} 个`, pct: Math.max(0, 100 - mapped.reduce((s, x) => s + x.pct, 0)) });
  }
  return mapped;
}

/** 自定义 ?from=&to= 回跳窗口兼容：复用租户聚合端点并投影为同一套 A3 视图。 */
function adaptCustomWindowOverview(
  overview: TenantOverviewData,
  health: { status: string; commit?: string | null } | null,
  range: OverviewConsoleRange,
  tenantName: string,
): OverviewConsoleResponse {
  const usdBucket = overview.estimatedCosts.find(c => c.currency === 'USD');
  const succValue = !overview.totalRequests ? '—' : overview.successRatePercent == null ? '—' : overview.successRatePercent.toFixed(1);
  const succDelta = !overview.totalRequests ? '暂无请求' : '自定义时间窗';
  const coverage = overview.priceCoveragePercent == null ? 0 : Math.round(overview.priceCoveragePercent);
  const flatSeries = [overview.totalRequests, overview.totalRequests];
  const recent: OverviewRecentItem[] = (overview.recentRequests ?? []).map(item => {
    const ok = item.status === 'succeeded';
    return {
      id: item.id,
      requestId: item.requestId,
      startedAt: item.startedAt ?? '',
      time: fmtShortTime(item.startedAt),
      caller: appDisplayName(item),
      model: item.model || '未知型号',
      ok,
      result: ok ? String(item.statusCode ?? 200) : `${item.statusCode ?? ''} 调用失败`.trim(),
      ms: fmtMs(item.durationMs),
      cost: item.estimatedCostUsd != null ? `$${item.estimatedCostUsd.toFixed(3)}` : ok ? '未知' : '—',
    };
  });
  const okCount = Math.round((overview.totalRequests * (overview.successRatePercent ?? 100)) / 100);

  return {
    range,
    tenantName,
    from: overview.from,
    to: overview.to,
    axisLabels: ['起点', '', '', '', '终点'],
    canReadRecentRequests: overview.canReadRecentRequests,
    kpis: [
      { key: 'req', label: '请求量', value: overview.totalRequests.toLocaleString('en-US'), delta: '自定义时间窗', series: flatSeries },
      { key: 'succ', label: '成功率', value: succValue, unit: overview.totalRequests && overview.successRatePercent != null ? '%' : null, delta: succDelta, series: [100, 100] },
      { key: 'p95', label: 'P95 耗时', value: overview.p95DurationMs == null ? '—' : fmtMs(overview.p95DurationMs), delta: '自定义时间窗', series: [0, 0] },
      { key: 'ids', label: '活跃调用身份', value: String(overview.activeUsers), delta: `${overview.topAppCallers.length} 个调用方`, series: [overview.activeUsers, overview.activeUsers] },
      { key: 'tok', label: 'Token', value: fmtCalls(overview.totalTokens), delta: '输入 + 输出', series: [overview.totalTokens, overview.totalTokens] },
      {
        key: 'cost',
        label: '估算费用',
        value: !overview.totalRequests ? '$0.00' : usdBucket ? `$${usdBucket.amount.toFixed(2)}` : '未知',
        delta: !overview.totalRequests ? '暂无请求' : `${coverage}% 调用可计价`,
        tone: overview.totalRequests > 0 && coverage < 100 ? 'warn' : null,
        series: [0, 0],
      },
    ],
    traffic: [{
      label: '区间',
      ok: okCount,
      err: Math.max(0, overview.totalRequests - okCount),
      fromIso: overview.from,
      toIso: overview.to,
    }],
    todos: [],
    recent,
    distribution: {
      caller: rankToDistribution(overview.topAppCallers, overview.totalRequests),
      model: rankToDistribution(overview.topModels, overview.totalRequests),
      identity: [],
      key: [],
    },
    trust: {
      priced: overview.pricedRequests,
      unpriced: overview.unknownCostRequests,
      unreconciled: overview.totalRequests,
    },
    health: {
      statusText: health?.status === 'ok' ? '网关运行正常' : '状态待确认',
      ok: health?.status === 'ok',
      latencyMs: 1,
      version: health?.commit ? health.commit.slice(0, 7) : 'dev',
      upstreams: [],
    },
  };
}

export function OverviewPage() {
  const { tenant, user } = useAuth();
  const navigate = useNavigate();
  const q = useQuery();
  const range = normalizeRange(q.get('range'));
  const fixedFrom = q.get('from');
  const fixedTo = q.get('to');
  const hasCustomWindow = Boolean(
    fixedFrom && fixedTo && Number.isFinite(Date.parse(fixedFrom)) && Number.isFinite(Date.parse(fixedTo)),
  );

  const cacheKey = buildOverviewCacheKey(
    tenant?.id,
    tenant?.role,
    user?.username,
    range,
    hasCustomWindow ? fixedFrom : null,
    hasCustomWindow ? fixedTo : null,
  );

  const [tick, setTick] = useState(0);
  const [resolved, setResolved] = useState<{ key: string; data: OverviewConsoleResponse | null }>(() => {
    const hit = readViewCache<OverviewConsoleResponse>(cacheKey);
    return { key: cacheKey, data: hit?.value ?? null };
  });
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<boolean>(() => Boolean(readViewCache<OverviewConsoleResponse>(cacheKey)));
  const fetchSeqRef = useRef(0);

  // 切换范围/租户时同步读取内存 SWR 缓存，避免一帧闪烁成「正在读取…」。
  const cachedHit = resolved.key === cacheKey ? null : readViewCache<OverviewConsoleResponse>(cacheKey);
  const data = resolved.key === cacheKey ? resolved.data : (cachedHit?.value ?? null);

  const fetchOverview = useCallback(async () => {
    if (hasCustomWindow && fixedFrom && fixedTo) {
      const from = new Date(fixedFrom);
      const to = new Date(fixedTo);
      const [healthRes, overviewRes] = await Promise.all([
        getHealth(),
        getTenantOverview({ from: from.toISOString(), to: to.toISOString() }),
      ]);
      if (!overviewRes.success) throw new Error(overviewRes.error.message);
      return adaptCustomWindowOverview(
        overviewRes.data,
        healthRes.success ? healthRes.data : null,
        range,
        tenant?.name ?? '当前租户',
      );
    }
    const res = await getOverviewConsole(range);
    if (!res.success) throw new Error(res.error.message);
    return res.data;
  }, [hasCustomWindow, fixedFrom, fixedTo, range, tenant?.name]);

  useEffect(() => {
    const seq = ++fetchSeqRef.current;
    const hit = readViewCache<OverviewConsoleResponse>(cacheKey);
    if (hit) {
      setResolved({ key: cacheKey, data: hit.value });
      setRefreshing(true);
    } else {
      setResolved(prev => (prev.key === cacheKey ? prev : { key: cacheKey, data: null }));
      setRefreshing(false);
    }
    setError(null);

    fetchOverview()
      .then(next => {
        if (seq !== fetchSeqRef.current) return;
        writeViewCache(cacheKey, next, { freshMs: 25_000, staleMs: 5 * 60_000 });
        setResolved({ key: cacheKey, data: next });
        setError(null);
        setRefreshing(false);
      })
      .catch(e => {
        if (seq !== fetchSeqRef.current) return;
        const message = e instanceof Error ? e.message : '读取失败，请刷新重试';
        setError(message);
        setRefreshing(false);
      });
  }, [cacheKey, tick, fetchOverview]);

  const reload = useCallback(() => setTick(t => t + 1), []);

  const [recent, setRecent] = useState<'all' | 'fail'>('all');
  const [dim, setDim] = useState<OverviewDistDimension>('caller');
  const [mutedAnomalies, setMutedAnomalies] = useState<Record<string, number>>(() => readMutedAnomalies());

  const [selectedBucket, setSelectedBucket] = useState<SelectedTrafficBucket | null>(null);
  const [bucketDetail, setBucketDetail] = useState<OverviewBucketDetail | null>(null);
  const [bucketLoading, setBucketLoading] = useState(false);
  const [bucketError, setBucketError] = useState<string | null>(null);
  const bucketSeqRef = useRef(0);

  useEffect(() => {
    bucketSeqRef.current += 1;
    setSelectedBucket(null);
    setBucketDetail(null);
    setBucketLoading(false);
    setBucketError(null);
  }, [cacheKey]);

  const loadBucketDetail = useCallback((bucket: SelectedTrafficBucket) => {
    const seq = ++bucketSeqRef.current;
    const detailKey = buildBucketDetailCacheKey(tenant?.id, tenant?.role, user?.username, bucket.fromIso, bucket.toIso);
    const hit = readViewCache<OverviewBucketDetail>(detailKey);
    if (hit) {
      setBucketDetail(hit.value);
      setBucketError(null);
      if (hit.fresh) {
        setBucketLoading(false);
        return;
      }
      setBucketLoading(true);
    } else {
      setBucketDetail(null);
      setBucketError(null);
      setBucketLoading(true);
    }

    getOverviewBucketDetail(bucket.fromIso, bucket.toIso)
      .then(res => {
        if (seq !== bucketSeqRef.current) return;
        if (!res.success) {
          setBucketError(res.error.message || '读取时段明细失败');
          setBucketLoading(false);
          return;
        }
        writeViewCache(detailKey, res.data, { freshMs: 25_000, staleMs: 2 * 60_000 });
        setBucketDetail(res.data);
        setBucketError(null);
        setBucketLoading(false);
      })
      .catch(e => {
        if (seq !== bucketSeqRef.current) return;
        setBucketError(e instanceof Error ? e.message : '读取时段明细失败');
        setBucketLoading(false);
      });
  }, [tenant?.id, tenant?.role, user?.username]);

  const handleSelectBucket = useCallback((index: number, bucket: OverviewTrafficBucket) => {
    if (!bucket.fromIso || !bucket.toIso) return;
    if (selectedBucket && selectedBucket.fromIso === bucket.fromIso && selectedBucket.toIso === bucket.toIso) {
      bucketSeqRef.current += 1;
      setSelectedBucket(null);
      setBucketDetail(null);
      setBucketLoading(false);
      setBucketError(null);
      return;
    }
    const next: SelectedTrafficBucket = {
      index,
      label: bucket.label,
      ok: bucket.ok,
      err: bucket.err,
      fromIso: bucket.fromIso,
      toIso: bucket.toIso,
    };
    setSelectedBucket(next);
    loadBucketDetail(next);
  }, [selectedBucket, loadBucketDetail]);

  const canReadLogs = canAccessPage(tenant, 'logs');
  const canUseQuickstart = canAccessPage(tenant, 'quickstart');
  const canManageKeys = canUseCapability(tenant?.role, 'serviceKeyWrite');
  const canOpenGovernance = canAccessPage(tenant, 'governance');

  const rangeSeg = (
    <Seg
      label="统计时间范围"
      value={range}
      onChange={v => q.set({ range: v === '24h' ? null : v, from: null, to: null })}
      items={[
        { key: '24h', label: '近 24 小时' },
        { key: '7d', label: '近 7 天' },
        { key: '30d', label: '近 30 天' },
      ]}
    />
  );

  if (!data) {
    return (
      <div className="a3-page" data-a3="overview-page">
        <header className="a3-head">
          <div>
            <h1>概览</h1>
            <p className="a3-meta"><span>{tenant?.name || '当前租户'}</span></p>
          </div>
          <div className="a3-actions">{rangeSeg}</div>
        </header>
        <LoadState error={error} onRetry={reload} variant="overview" />
      </div>
    );
  }

  const kpis = Array.isArray(data.kpis) ? data.kpis : [];
  const traffic = Array.isArray(data.traffic) ? data.traffic : [];
  const trust = data.trust ?? { priced: 0, unpriced: 0, unreconciled: 0 };
  const health = data.health ?? { statusText: '状态待确认', ok: true, latencyMs: 1, version: 'dev', upstreams: [] };
  const upstreams = Array.isArray(health.upstreams) ? health.upstreams : [];
  const maxTraffic = Math.max(1, ...traffic.map(t => t.ok + t.err));
  const totalTrust = trust.priced + trust.unpriced + trust.unreconciled;
  const pricedWidth = totalTrust > 0 ? (trust.priced / totalTrust) * 100 : 0;
  const unpricedWidth = totalTrust > 0 ? (trust.unpriced / totalTrust) * 100 : 0;
  const todos = (Array.isArray(data.todos) ? data.todos : []).slice(0, 3);
  const recentList = Array.isArray(data.recent) ? data.recent : [];
  const filteredRecent = recentList.filter(r => recent === 'all' || !r.ok);
  const distItems = data.distribution?.[dim] ?? [];
  const axisLabels = data.axisLabels?.length ? data.axisLabels : ['00:00', '06:00', '12:00', '18:00', '现在'];
  const canReadRecentRequests = data.canReadRecentRequests !== false;

  const openRecentDetail = (item: OverviewRecentItem) => {
    if (!canReadLogs) return;
    const logRange = range === '24h' ? '1d' : range;
    if (item.id) {
      navigate(buildLogDetailHref(item.id, { source: 'overview', range: logRange, selectedLogId: item.id }));
    } else if (item.requestId) {
      navigate(buildLogRequestHref(item.requestId, { context: { source: 'overview', range: logRange } }));
    }
  };

  const anomalyBanner = data.anomalyBanner && !(mutedAnomalies[data.anomalyBanner.clusterKey] > Date.now())
    ? data.anomalyBanner
    : null;

  return (
    <div className="a3-page" data-a3="overview-page" data-ready="true">
      <header className="a3-head">
        <div>
          <div className="a3-ov-title-row">
            <h1>概览</h1>
            {refreshing ? (
              <span
                className="a3-ov-refreshing"
                role="status"
                aria-label="正在更新概览数据"
                title="正在后台刷新最新统计"
                data-testid="overview-refreshing-icon"
              >
                <RefreshCw className="a3-ic-sm a3-ov-spin" aria-hidden="true" />
              </span>
            ) : null}
          </div>
          <p className="a3-meta">
            <span>{tenant?.name || data.tenantName || '当前租户'}</span>
            <span>{formatRangeMeta(data.from ?? '', data.to ?? '', hasCustomWindow)}</span>
            <span className={health.ok ? 'a3-t2' : 'a3-warn'}>{health.statusText}</span>
            {error ? (
              <span className="a3-warn" data-testid="overview-stale-error">
                更新失败，展示上次结果
                <button type="button" className="a3-inline-act" onClick={reload}>重试</button>
              </span>
            ) : null}
          </p>
        </div>
        <div className="a3-actions">
          {rangeSeg}
          {canReadLogs ? (
            <Link className="a3-btn" to="/logs?status=failed">
              <Activity className="a3-ic-sm" />排查失败请求
            </Link>
          ) : null}
        </div>
      </header>

      {anomalyBanner ? (
        <div
          className={`a3-notice ${anomalyBanner.ownerTone === 'err' ? 'is-err' : ''}`}
          role="status"
          data-testid="overview-anomaly-banner"
        >
          <Dot tone={anomalyBanner.ownerTone === 'err' ? 'err' : 'warn'} />
          <span className="a3-grow">
            <strong>{normalizeRangeCopy(anomalyBanner.headline)}</strong>
            <span> · {normalizeRangeCopy(anomalyBanner.detail)}</span>
          </span>
          {canReadLogs ? (
            <Link className="a3-link" to={anomalyBanner.logsHref}>查看原因</Link>
          ) : null}
          {anomalyBanner.actionLabel && anomalyBanner.actionTo ? (
            <Link className="a3-link is-accent" to={anomalyBanner.actionTo}>{anomalyBanner.actionLabel}</Link>
          ) : null}
          <button
            type="button"
            className="a3-link is-sub"
            onClick={() => setMutedAnomalies(saveMutedAnomaly(anomalyBanner.clusterKey))}
          >
            2 小时不再提醒
          </button>
        </div>
      ) : null}

      <CalendarSpend key={JSON.stringify([tenant?.id, tenant?.role, user?.username])} canReadLogs={canReadLogs} />

      <section className="a3-kpis" aria-label="调用概况">
        {kpis.map(k => (
          <div className="a3-kpi" key={k.key}>
            <div className="a3-label">{k.label}</div>
            <div className="a3-val">
              <strong>{k.value}</strong>
              {k.unit ? <span>{k.unit}</span> : null}
            </div>
            <div className={`a3-delta${k.tone === 'err' ? ' a3-err' : k.tone === 'warn' ? ' a3-warn' : ''}`}>
              {normalizeRangeCopy(k.delta)}
            </div>
            <Spark values={k.series} />
          </div>
        ))}
      </section>

      <div className="a3-ov">
        <section>
          <div className="a3-blk-h">
            <h2>请求量</h2>
            <span className="a3-legend">
              <span><i style={{ background: 'color-mix(in srgb, var(--text-primary) 14%, transparent)' }} />成功</span>
              <span><i style={{ background: 'var(--err)' }} />失败</span>
            </span>
          </div>
          <div className="a3-chart" role="group" aria-label="请求量分时段柱状图，点击柱子查看归因明细">
            {traffic.map((t, i) => {
              const interactive = Boolean(t.fromIso && t.toIso);
              const isSelected = Boolean(
                selectedBucket && t.fromIso && t.toIso
                && selectedBucket.fromIso === t.fromIso
                && selectedBucket.toIso === t.toIso,
              );
              return (
                <button
                  key={t.fromIso || i}
                  type="button"
                  data-a3="traffic-bar"
                  data-bucket-index={i}
                  className={`a3-chart-bar${isSelected ? ' is-active' : ''}`}
                  disabled={!interactive}
                  aria-pressed={isSelected}
                  aria-label={`${t.label}，成功 ${t.ok} 次，失败 ${t.err} 次${interactive ? '，点击查看时段归因' : ''}`}
                  title={`${t.label} · 成功 ${t.ok} / 失败 ${t.err}${interactive ? '（点击查看归因）' : ''}`}
                  onClick={() => handleSelectBucket(i, t)}
                >
                  <span className="is-ok" style={{ height: `${(t.ok / maxTraffic) * 100}%` }} />
                  {t.err ? <span className="is-err" style={{ height: `${Math.min(100, Math.max(1, (t.err / maxTraffic) * 220))}%` }} /> : null}
                </button>
              );
            })}
          </div>
          <div className="a3-axis">
            {axisLabels.map((lbl, idx) => <span key={idx}>{lbl}</span>)}
          </div>
          {selectedBucket ? (
            <div className="a3-bucket-panel" data-testid="bucket-detail-panel" aria-live="polite">
              <div className="a3-bucket-head">
                <div className="a3-bucket-title">
                  <strong>{formatBucketWindow(selectedBucket.fromIso, selectedBucket.toIso)}</strong>
                  <span className="a3-t3">时段归因明细</span>
                  {bucketLoading && bucketDetail ? (
                    <RefreshCw className="a3-ic-sm a3-ov-spin a3-t2" aria-hidden="true" />
                  ) : null}
                </div>
                <button
                  type="button"
                  className="a3-iconbtn is-sm a3-bucket-close"
                  aria-label="收起时段明细"
                  onClick={() => {
                    bucketSeqRef.current += 1;
                    setSelectedBucket(null);
                    setBucketDetail(null);
                    setBucketLoading(false);
                    setBucketError(null);
                  }}
                >
                  <X className="a3-ic-sm" aria-hidden="true" />
                </button>
              </div>

              {bucketLoading && !bucketDetail ? (
                <div className="a3-bucket-loading" data-testid="bucket-detail-loading" role="status">
                  <RefreshCw className="a3-ic-sm a3-ov-spin" aria-hidden="true" />
                  <span>正在汇总该时段消费与调用分布…</span>
                </div>
              ) : bucketError && !bucketDetail ? (
                <div className="a3-bucket-error" role="alert">
                  <span>读取失败：{bucketError}</span>
                  <button type="button" className="a3-link" onClick={() => loadBucketDetail(selectedBucket)}>重试</button>
                </div>
              ) : bucketDetail ? (
                <>
                  <div className="a3-bucket-stats">
                    <span>请求 <b className="a3-num">{bucketDetail.totalRequests.toLocaleString('en-US')}</b></span>
                    <span>成功 <b className="a3-num">{bucketDetail.succeededRequests.toLocaleString('en-US')}</b></span>
                    <span>失败 <b className={`a3-num${bucketDetail.failedRequests > 0 ? ' a3-err' : ''}`}>{bucketDetail.failedRequests.toLocaleString('en-US')}</b></span>
                    <span>
                      估算消费{' '}
                      <b className="a3-num">
                        {bucketDetail.costs.length > 0
                          ? bucketDetail.costs.map(c => formatBucketMoney(c.amount, c.currency)).join(' · ')
                          : '暂无已计价金额'}
                      </b>
                    </span>
                  </div>

                  {bucketDetail.totalRequests === 0 ? (
                    <p className="a3-ov-empty">该时段没有业务请求。</p>
                  ) : (
                    <div className="a3-bucket-grid">
                      <div>
                        <h3>Top 调用方</h3>
                        {bucketDetail.topCallers.length === 0 ? (
                          <p className="a3-bucket-none">暂无调用方数据</p>
                        ) : (
                          <ul className="a3-bucket-list">
                            {bucketDetail.topCallers.map(item => (
                              <li key={item.key}>
                                <span
                                  className="a3-mono-main a3-bucket-name"
                                  title={item.key && item.key !== item.label ? `${item.label} (${item.key})` : item.label}
                                >
                                  {item.label}
                                </span>
                                <span className="a3-num a3-t2">{item.requests} 次</span>
                                <span className="a3-num a3-t2 a3-bucket-cost">{formatRankCosts(item.costUsd, item.costCny)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <h3>Top 模型</h3>
                        {bucketDetail.topModels.length === 0 ? (
                          <p className="a3-bucket-none">暂无模型数据</p>
                        ) : (
                          <ul className="a3-bucket-list">
                            {bucketDetail.topModels.map(item => (
                              <li key={item.key}>
                                <span className="a3-mono-main a3-bucket-name" title={item.label}>{item.label}</span>
                                <span className="a3-num a3-t2">{item.requests} 次</span>
                                <span className="a3-num a3-t2 a3-bucket-cost">{formatRankCosts(item.costUsd, item.costCny)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}

                  {bucketDetail.failureReasons.length > 0 ? (
                    <div className="a3-bucket-fails">
                      <span className="a3-t2">失败状态：</span>
                      {bucketDetail.failureReasons.map(f => (
                        <span key={f.code} className="a3-tag is-err a3-num">
                          {f.label} · {f.count}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {canReadLogs ? (
                    <div className="a3-bucket-foot">
                      <Link
                        className="a3-btn"
                        to={buildLogListHref({
                          source: 'overview',
                          from: selectedBucket.fromIso,
                          to: selectedBucket.toIso,
                          group: 'none',
                        })}
                      >
                        在请求记录中查看该时段明细<ArrowRight className="a3-ic-sm" aria-hidden="true" />
                      </Link>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
        </section>

        <section>
          <div className="a3-blk-h">
            <h2>需要处理</h2>
            <span className="a3-t3 a3-num">{todos.length}</span>
          </div>
          {todos.length > 0 ? (
            <div className="a3-todo">
              {todos.map(t =>
                canOpenTodoTarget(tenant, t.to) ? (
                  <Link key={t.title} to={t.to}>
                    <Dot tone={t.tone} />
                    <span className="a3-body">
                      <span className="a3-ttl">{normalizeRangeCopy(t.title)}</span>
                      <span className="a3-desc">{normalizeRangeCopy(t.desc)}</span>
                    </span>
                    <span className="a3-when">{normalizeRangeCopy(t.when)}</span>
                  </Link>
                ) : (
                  <div key={t.title} className="a3-todo-ro">
                    <Dot tone={t.tone} />
                    <span className="a3-body">
                      <span className="a3-ttl">{normalizeRangeCopy(t.title)}</span>
                      <span className="a3-desc">{normalizeRangeCopy(t.desc)}</span>
                    </span>
                    <span className="a3-when">{normalizeRangeCopy(t.when)}</span>
                  </div>
                ),
              )}
            </div>
          ) : (
            <p className="a3-ov-empty">当前没有待处理的密钥、定价或调用告警。</p>
          )}
        </section>
      </div>

      <div className="a3-ov">
        <section>
          <div className="a3-blk-h">
            <h2>最近请求</h2>
            <Seg
              label="筛选"
              testid="recent-seg"
              value={recent}
              onChange={setRecent}
              items={[
                { key: 'all', label: '全部' },
                { key: 'fail', label: '失败' },
              ]}
            />
            {canReadLogs ? (
              <Link className="a3-link is-sub" to="/logs">
                打开请求记录<ArrowRight className="a3-ic-sm" />
              </Link>
            ) : null}
          </div>

          {!canReadRecentRequests ? (
            <div className="a3-notice is-neutral" style={{ margin: '8px 0 0' }}>
              <span className="a3-grow">当前角色仅显示聚合用量，查看单笔记录需请求记录权限。</span>
              <Link className="a3-link is-sub" to="/learn#request-log">了解权限</Link>
            </div>
          ) : filteredRecent.length === 0 ? (
            <p className="a3-ov-empty">
              {recent === 'fail' ? '最近请求中没有失败记录。' : '当前时间范围暂无业务请求。'}
            </p>
          ) : (
            <div className="a3-table-wrap a3-ov-recent-wrap">
              <table className="a3-table a3-mini a3-ov-recent-table">
                <colgroup>
                  <col className="a3-ov-col-time" style={{ width: 108 }} />
                  <col className="a3-ov-col-caller" />
                  <col className="a3-ov-col-model" />
                  <col className="a3-ov-col-result" style={{ width: 118 }} />
                  <col className="a3-ov-col-ms" style={{ width: 78 }} />
                  <col className="a3-col-ov-cost a3-ov-col-cost" style={{ width: 78 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th className="a3-ov-th-time">时间</th>
                    <th className="a3-ov-th-caller">调用方</th>
                    <th className="a3-ov-th-model">型号</th>
                    <th className="a3-ov-th-result">结果</th>
                    <th className="a3-r a3-ov-th-ms">耗时</th>
                    <th className="a3-r a3-col-ov-cost a3-ov-th-cost">费用</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRecent.map((r, idx) => (
                    <tr
                      className="a3-row"
                      key={r.id || `${r.requestId}-${r.time}-${idx}`}
                      data-a3="recent-row"
                      data-ok={r.ok}
                      data-request-id={r.requestId || undefined}
                      title={r.requestId ? `请求 ID: ${r.requestId}` : undefined}
                      tabIndex={canReadLogs ? 0 : undefined}
                      onClick={() => openRecentDetail(r)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openRecentDetail(r);
                        }
                      }}
                    >
                      <td className="a3-num a3-t2 a3-ov-td-time" title={r.time}>{r.time}</td>
                      <td
                        className="a3-mono-main a3-ov-td-caller"
                        title={r.callerCode && r.callerCode !== r.caller ? `${r.caller} (${r.callerCode})` : r.caller}
                      >
                        <span className="a3-ov-m-dot" aria-hidden="true">
                          <Dot tone={r.ok ? undefined : 'err'} />
                        </span>
                        <span className="a3-ov-caller-txt">{r.caller}</span>
                      </td>
                      <td className="a3-mono-main a3-t2 a3-ov-td-model" title={r.model}>{r.model}</td>
                      <td className="a3-ov-td-result" title={r.result}>
                        <span className="a3-st">
                          {r.ok ? null : <Dot tone="err" />}
                          <span className={r.ok ? 'a3-t2 a3-ov-res-txt' : 'a3-err a3-ov-res-txt'}>{r.result}</span>
                        </span>
                      </td>
                      <td className="a3-r a3-num a3-t2 a3-ov-td-ms">{r.ms}</td>
                      <td className={`a3-r a3-num a3-col-ov-cost a3-ov-td-cost ${r.cost === '未知' ? 'a3-warn' : 'a3-t2'}`}>{r.cost}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section>
          <div className="a3-blk-h">
            <h2>调用分布</h2>
            <Seg
              label="维度"
              value={dim}
              onChange={setDim}
              items={[
                { key: 'caller', label: '调用方' },
                { key: 'model', label: '模型' },
                { key: 'identity', label: '身份' },
                { key: 'key', label: '密钥' },
              ]}
            />
          </div>
          {distItems.length === 0 ? (
            <p className="a3-ov-empty">当前范围暂无分布数据。</p>
          ) : (
            distItems.map(d => (
              <div
                className="a3-dist"
                key={d.code || d.name}
                title={dim === 'caller' && d.code && d.code !== d.name ? `${d.name} (${d.code})` : d.name}
              >
                <span className={/个|把/.test(d.name) || dim === 'key' ? 'a3-t2' : 'a3-mono-main'}>{d.name}</span>
                <span className="a3-bar">
                  <i style={{ width: `${Math.min(100, d.pct * 2.4)}%` }} />
                </span>
                <span className="a3-t2 a3-num" style={{ textAlign: 'right' }}>{d.pct}%</span>
              </div>
            ))
          )}
        </section>
      </div>

      <div className="a3-ov">
        <section>
          <div className="a3-blk-h">
            <h2>费用可信度</h2>
            {trust.unpriced > 0 ? (
              <Link className="a3-link is-accent" to="/settings?tab=pricing">
                一键补齐单价<ArrowRight className="a3-ic-sm" />
              </Link>
            ) : null}
            <Link className="a3-link is-sub" to="/learn#cost">
              了解口径<ArrowRight className="a3-ic-sm" />
            </Link>
          </div>
          <div className="a3-meter" aria-hidden="true">
            <i style={{ width: `${pricedWidth}%`, background: 'var(--ok)' }} />
            <i style={{ width: `${unpricedWidth}%`, background: 'var(--warn)' }} />
          </div>
          <dl className="a3-kv a3-kv-inline">
            <dt><span className="a3-st"><Dot tone="ok" />可计价</span></dt>
            <dd className="a3-num">{fmtCalls(trust.priced)} 次</dd>
            <dt><span className="a3-st"><Dot tone="warn" />型号未定价</span></dt>
            <dd className="a3-num">{fmtCalls(trust.unpriced)} 次</dd>
            <dt><span className="a3-st"><Dot />未对账</span></dt>
            <dd className="a3-num">{fmtCalls(trust.unreconciled)} 条</dd>
          </dl>
        </section>

        <section>
          <div className="a3-blk-h">
            <h2>网关健康状态</h2>
            {canOpenGovernance ? (
              <Link className="a3-link is-sub" to="/governance#failover-check">
                防中断检查<ArrowRight className="a3-ic-sm" />
              </Link>
            ) : null}
          </div>
          <dl className="a3-kv">
            <dt>服务连通</dt>
            <dd>
              {health.ok ? (
                <span className="a3-t2 a3-num">可连接 · 延迟 {health.latencyMs} ms</span>
              ) : (
                <span className="a3-st"><Dot tone="warn" /><span className="a3-warn a3-num">状态待确认 · 延迟 {health.latencyMs} ms</span></span>
              )}
            </dd>
            <dt>运行版本</dt>
            <dd className="a3-code a3-t2">{health.version}</dd>
            <dt>上游</dt>
            <dd>
              {upstreams.length > 0 ? (
                upstreams.map(u => (
                  u.ok ? (
                    <span key={u.id} className="a3-t2" style={{ marginRight: 12 }}>
                      {u.name}
                    </span>
                  ) : (
                    <span key={u.id} className="a3-st" style={{ marginRight: 12 }}>
                      <Dot tone="err" /><span className="a3-err">{u.name}</span>
                    </span>
                  )
                ))
              ) : (
                <span className="a3-t3">暂无启用供应方</span>
              )}
            </dd>
          </dl>
        </section>
      </div>

      <div className="a3-help">
        <HelpLink
          to={canUseQuickstart ? '/quickstart' : '/learn'}
          icon={<MessageSquare className="a3-ic a3-t2" />}
          title="快速接入"
          desc="三步拿到 Base URL 与密钥"
        />
        <HelpLink
          to={canManageKeys ? '/service-keys?open=create' : '/learn'}
          icon={<KeyRound className="a3-ic a3-t2" />}
          title="创建接入密钥"
          desc="给新系统发一把限定范围的密钥"
        />
        <HelpLink
          to="/learn"
          icon={<BookOpen className="a3-ic a3-t2" />}
          title="学习中心"
          desc="路由、计价与排障的完整说明"
        />
      </div>

      <div className="a3-ov-details">
        <DetailsBlock title="接入与使用帮助">
          <OnboardingChecklist />
          <div className="a3-ov-help-foot">
            <span>接口协议：GW Native、OpenAI、Claude、Gemini · 估算按请求时价格快照计算；CNY 与 USD 不做无汇率相加。</span>
            {canUseQuickstart ? <Link className="a3-link is-sub" to="/quickstart">前往快速接入</Link> : null}
          </div>
        </DetailsBlock>
      </div>
    </div>
  );
}
