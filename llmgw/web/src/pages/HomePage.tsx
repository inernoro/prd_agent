import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Activity, ArrowRight, BookOpen, KeyRound, MessageSquare } from 'lucide-react';
import { getHealth, getOverviewConsole, getTenantOverview } from '@/lib/api';
import type { OverviewConsoleRange, OverviewConsoleResponse, OverviewDistDimension, OverviewDistItem, OverviewRecentItem } from '@/lib/overviewConsoleTypes';
import type { OverviewRankItem, TenantOverviewData, TenantSession } from '@/lib/types';
import { Dot, HelpLink, LoadState, PageHead, Seg, Spark, fmtCalls, fmtMs, useLoad, useQuery } from '@/components/a3/kit';
import { DetailsBlock } from '@/components/PageShell';
import { CalendarSpend } from '@/components/CalendarSpend';
import { OnboardingChecklist } from '@/components/OnboardingChecklist';
import { useAuth } from '@/lib/auth';
import { canAccessPage, canUseCapability } from '@/lib/access';
import { buildLogDetailHref, buildLogRequestHref } from '@/lib/logNavigation';
import { appDisplayName, fmtShortTime } from '@/lib/logsHelpers';
import './HomePage.css';

const ANOMALY_MUTE_STORAGE_KEY = 'llmgw.anomaly-mute.v1';
const ANOMALY_MUTE_MS = 2 * 60 * 60 * 1000;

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
    traffic: [{ label: '区间', ok: Math.round((overview.totalRequests * (overview.successRatePercent ?? 100)) / 100), err: Math.max(0, overview.totalRequests - Math.round((overview.totalRequests * (overview.successRatePercent ?? 100)) / 100)) }],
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

  const { data, error, reload } = useLoad<OverviewConsoleResponse>(async () => {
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
  }, [range, fixedFrom, fixedTo, tenant?.id]);

  const [recent, setRecent] = useState<'all' | 'fail'>('all');
  const [dim, setDim] = useState<OverviewDistDimension>('caller');
  const [mutedAnomalies, setMutedAnomalies] = useState<Record<string, number>>(() => readMutedAnomalies());

  const canReadLogs = canAccessPage(tenant, 'logs');
  const canUseQuickstart = canAccessPage(tenant, 'quickstart');
  const canManageKeys = canUseCapability(tenant?.role, 'serviceKeyWrite');
  const canOpenGovernance = canAccessPage(tenant, 'governance');

  if (!data || error) {
    return (
      <div className="a3-page" data-a3="overview-page">
        <PageHead
          title="概览"
          meta={<span>{tenant?.name || '当前租户'}</span>}
          actions={
            <Seg
              label="统计时间范围"
              value={range}
              onChange={v => q.set({ range: v === '24h' ? null : v, from: null, to: null })}
              items={[
                { key: '24h', label: '24 小时' },
                { key: '7d', label: '7 天' },
                { key: '30d', label: '30 天' },
              ]}
            />
          }
        />
        <LoadState error={error} onRetry={reload} />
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
      <PageHead
        title="概览"
        meta={
          <>
            <span>{tenant?.name || data.tenantName || '当前租户'}</span>
            <span>{formatRangeMeta(data.from ?? '', data.to ?? '', hasCustomWindow)}</span>
            <span className={health.ok ? 'a3-ok' : 'a3-warn'}>{health.statusText}</span>
          </>
        }
        actions={
          <>
            <Seg
              label="统计时间范围"
              value={range}
              onChange={v => q.set({ range: v === '24h' ? null : v, from: null, to: null })}
              items={[
                { key: '24h', label: '24 小时' },
                { key: '7d', label: '7 天' },
                { key: '30d', label: '30 天' },
              ]}
            />
            {canReadLogs ? (
              <Link className="a3-btn" to="/logs?status=failed">
                <Activity className="a3-ic-sm" />排查失败请求
              </Link>
            ) : null}
          </>
        }
      />

      {anomalyBanner ? (
        <div
          className={`a3-notice ${anomalyBanner.ownerTone === 'err' ? 'is-err' : ''}`}
          role="status"
          data-testid="overview-anomaly-banner"
        >
          <Dot tone={anomalyBanner.ownerTone === 'err' ? 'err' : 'warn'} />
          <span className="a3-grow">
            <strong>{anomalyBanner.headline}</strong>
            <span> · {anomalyBanner.detail}</span>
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
            <div className={`a3-delta${k.tone === 'err' ? ' a3-err' : k.tone === 'ok' ? ' a3-ok' : k.tone === 'warn' ? ' a3-warn' : ''}`}>
              {k.delta}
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
          <div className="a3-chart" aria-hidden="true">
            {traffic.map((t, i) => (
              <div key={i} title={`${t.label} · 成功 ${t.ok} / 失败 ${t.err}`}>
                <span className="is-ok" style={{ height: `${(t.ok / maxTraffic) * 100}%` }} />
                {t.err ? <span className="is-err" style={{ height: `${Math.min(100, Math.max(1, (t.err / maxTraffic) * 220))}%` }} /> : null}
              </div>
            ))}
          </div>
          <div className="a3-axis">
            {axisLabels.map((lbl, idx) => <span key={idx}>{lbl}</span>)}
          </div>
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
                      <span className="a3-ttl">{t.title}</span>
                      <span className="a3-desc">{t.desc}</span>
                    </span>
                    <span className="a3-when">{t.when}</span>
                  </Link>
                ) : (
                  <div key={t.title} className="a3-todo-ro">
                    <Dot tone={t.tone} />
                    <span className="a3-body">
                      <span className="a3-ttl">{t.title}</span>
                      <span className="a3-desc">{t.desc}</span>
                    </span>
                    <span className="a3-when">{t.when}</span>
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
            <div className="a3-table-wrap">
              <table className="a3-table a3-mini">
                <colgroup>
                  <col style={{ width: 68 }} />
                  <col />
                  <col />
                  <col style={{ width: 116 }} />
                  <col style={{ width: 88 }} />
                  <col className="a3-col-ov-cost" style={{ width: 84 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th className="a3-keep">时间</th>
                    <th>调用方</th>
                    <th>型号</th>
                    <th className="a3-keep">结果</th>
                    <th className="a3-r a3-keep">耗时</th>
                    <th className="a3-r a3-keep a3-col-ov-cost">费用</th>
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
                      <td className="a3-num a3-t2 a3-keep">{r.time}</td>
                      <td className="a3-mono-main" title={r.caller}>{r.caller}</td>
                      <td className="a3-mono-main a3-t2" title={r.model}>{r.model}</td>
                      <td className="a3-keep">
                        <span className="a3-st">
                          <Dot tone={r.ok ? 'ok' : 'err'} />
                          <span className={r.ok ? '' : 'a3-err'}>{r.result}</span>
                        </span>
                      </td>
                      <td className="a3-r a3-num a3-t2 a3-keep">{r.ms}</td>
                      <td className={`a3-r a3-num a3-keep a3-col-ov-cost ${r.cost === '未知' ? 'a3-warn' : 'a3-t2'}`}>{r.cost}</td>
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
              <div className="a3-dist" key={d.name}>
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
          <dl className="a3-kv" style={{ gridTemplateColumns: 'auto minmax(0,1fr) auto minmax(0,1fr) auto minmax(0,1fr)', columnGap: 10 }}>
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
            <dd><span className="a3-st"><Dot tone="ok" />可连接 · 延迟 {health.latencyMs} ms</span></dd>
            <dt>运行版本</dt>
            <dd className="a3-mono a3-t2">{health.version}</dd>
            <dt>上游</dt>
            <dd>
              {upstreams.length > 0 ? (
                upstreams.map(u => (
                  <span key={u.id} className="a3-st" style={{ marginRight: 12 }}>
                    <Dot tone={u.ok ? 'ok' : 'err'} />{u.name}
                  </span>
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
