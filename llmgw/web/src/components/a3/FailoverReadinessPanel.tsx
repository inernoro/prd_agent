import { useCallback, useEffect, useState } from 'react';
import { Check, ShieldCheck, X } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { getFailoverReadiness, runFailoverDrill } from '@/lib/api';
import type { FailoverDrillResult, FailoverReadinessItem, FailoverReadinessResponse } from '@/lib/types';
import { Dot, fmtCalls } from '@/components/a3/kit';
import { InlineAlert, Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import './proactive.css';

function normalizeTarget(to?: string | null, fallback = '/platforms'): string {
  if (!to) return fallback;
  if (to === '/gateway-settings#bark-alerts') return '/settings';
  return to;
}

export function FailoverReadinessPanel({ embedded = false }: { embedded?: boolean }) {
  let canWrite = true;
  try {
    const { tenant } = useAuth();
    canWrite = canUseCapability(tenant?.role, 'configWrite');
  } catch {
    canWrite = true;
  }

  const navigate = useNavigate();
  const [data, setData] = useState<FailoverReadinessResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeCaller, setActiveCaller] = useState<string | null>(null);
  const [drillingCaller, setDrillingCaller] = useState<string | null>(null);
  const [paneOpen, setPaneOpen] = useState(false);
  const [drillResult, setDrillResult] = useState<FailoverDrillResult | null>(null);
  const [drillError, setDrillError] = useState<string | null>(null);

  const loadReadiness = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await getFailoverReadiness().catch(() => ({
      success: false as const,
      data: null,
      error: { code: 'NETWORK_ERROR', message: '防中断检查读取中断，请稍后重试' },
    }));
    setLoading(false);
    if (res.success && res.data) {
      setData(res.data);
    } else {
      setError(res.error?.message || '防中断检查加载失败');
    }
  }, []);

  useEffect(() => {
    void loadReadiness();
  }, [loadReadiness]);

  useEffect(() => {
    if (!paneOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drillingCaller === null) {
        setPaneOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paneOpen, drillingCaller]);

  async function startDrill(callerCode?: string, fallbackName?: string) {
    if (!canWrite || drillingCaller !== null) return;
    const label = callerCode || data?.items[0]?.callerCode || 'default';
    setActiveCaller(label);
    setDrillingCaller(label);
    setPaneOpen(true);
    setDrillError(null);
    setDrillResult(null);

    const res = await runFailoverDrill(callerCode ? { callerCode } : {}).catch(() => ({
      success: false as const,
      data: null,
      error: { code: 'NETWORK_ERROR', message: '备用方案连通测试中断，请重试' },
    }));
    setDrillingCaller(null);
    if (res.success && res.data) {
      setDrillResult(res.data);
      void loadReadiness();
    } else {
      setDrillError(res.error?.message || `${fallbackName || '备用方案'}测试失败，请稍后重试`);
    }
  }

  function statusTone(item: FailoverReadinessItem): 'ok' | 'warn' | 'err' {
    if (item.status === 'ready') return 'ok';
    if (item.status === 'unbound') return 'err';
    return 'warn';
  }

  const activeCallerCode = drillResult?.callerCode || activeCaller;

  return (
    <section
      id="failover-check"
      className="pg-failover-section"
      data-testid="failover-readiness-panel"
      data-a3="failover-page"
      data-ready={!loading ? 'true' : undefined}
    >
      <div className={`pg-split${paneOpen ? ' has-pane' : ''}`}>
        <div className="pg-split-main">
          <div className="a3-head" style={{ padding: 0 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 'var(--fs-heading)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <ShieldCheck size={17} aria-hidden="true" />
                {embedded ? '常用业务备用就绪' : '防中断检查'}
              </h2>
              <p className="a3-meta" style={{ marginTop: 4 }}>
                <span>检查主账号余额用完或上游故障时，常用业务会不会停摆</span>
                {data ? <span>{data.readyCount}/{data.totalChecked} 个常用业务已就绪</span> : null}
              </p>
            </div>
            <div className="a3-actions">
              {canWrite ? (
                <button
                  type="button"
                  className="a3-btn is-primary"
                  data-a3="run-drill-btn"
                  disabled={drillingCaller !== null || loading}
                  onClick={() => void startDrill(data?.items[0]?.callerCode, data?.items[0]?.displayName)}
                >
                  {drillingCaller !== null ? <Spinner size={14} /> : null}
                  测一下备用方案
                </button>
              ) : null}
            </div>
          </div>

          <div className="a3-notice is-neutral" role="note" style={{ margin: '14px 0 0' }}>
            <span className="a3-grow">
              点击「测一下备用方案」只会发轻量连通测试，<strong>不会改动正在运行的配置，也不会影响线上业务</strong>。
            </span>
          </div>

          {error ? (
            <div style={{ marginTop: 12 }}>
              <InlineAlert tone="error">{error}</InlineAlert>
            </div>
          ) : null}

          {loading && !data ? (
            <p className="a3-t2 a3-small" style={{ marginTop: 14 }}>正在扫描近 7 天常用业务的备用密钥与备用线路…</p>
          ) : data && data.items.length === 0 ? (
            <p className="a3-t2 a3-small" style={{ marginTop: 14 }}>当前还没有近 7 天活跃调用方或已登记业务，接入后会自动出现在这里。</p>
          ) : data ? (
            <>
              <div className="a3-table-wrap lg-desktop-only-table" style={{ marginTop: 14 }}>
                <table className="a3-table a3-mini pg-table-gov">
                  <colgroup>
                    <col style={{ width: '28%' }} />
                    <col style={{ width: '16%' }} />
                    <col />
                    <col style={{ width: 124 }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>常用业务（按近 7 天使用排序）</th>
                      <th>近 7 天调用</th>
                      <th>防中断状态</th>
                      <th className="a3-r">下一步</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((item) => {
                      const tone = statusTone(item);
                      const isOpen = paneOpen && activeCallerCode === item.callerCode;
                      const fixHref = normalizeTarget(item.actionTo, '/platforms');
                      return (
                        <tr
                          key={item.callerCode}
                          className={`a3-row${isOpen ? ' is-open' : ''}`}
                          data-a3="readiness-row"
                          data-id={item.callerCode}
                          onClick={() => {
                            if (item.status === 'ready') {
                              if (canWrite) void startDrill(item.callerCode, item.displayName);
                            } else {
                              navigate(fixHref);
                            }
                          }}
                        >
                          <td title={item.callerCode}>
                            <strong style={{ fontWeight: 600 }}>{item.displayName}</strong>
                          </td>
                          <td className="a3-num a3-t2">{item.calls7d > 0 ? `${fmtCalls(item.calls7d)} 次` : '暂无调用'}</td>
                          <td title={item.statusText}>
                            <span className="a3-st">
                              <Dot tone={tone} />
                              <span className={tone === 'ok' ? 'a3-t2' : tone === 'warn' ? 'a3-warn' : 'a3-err'}>
                                {item.statusText}
                              </span>
                            </span>
                          </td>
                          <td className="a3-r">
                            {item.status === 'ready' ? (
                              canWrite ? (
                                <button
                                  type="button"
                                  className="a3-link is-sub"
                                  data-a3={`drill-row-${item.callerCode}`}
                                  disabled={drillingCaller !== null}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    void startDrill(item.callerCode, item.displayName);
                                  }}
                                >
                                  测一下
                                </button>
                              ) : (
                                <span className="a3-t3 a3-small">已就绪</span>
                              )
                            ) : (
                              <Link
                                className="a3-link is-accent"
                                to={fixHref}
                                onClick={(event) => event.stopPropagation()}
                              >
                                {item.actionLabel || '去补上'}
                              </Link>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="lg-mobile-only-list is-flush" style={{ marginTop: 14 }} data-a3="readiness-mobile-list">
                {data.items.map((item) => {
                  const tone = statusTone(item);
                  const fixHref = normalizeTarget(item.actionTo, '/platforms');
                  return (
                    <article key={item.callerCode} className="pg-gov-mobile-card" data-a3="readiness-mobile-card">
                      <div className="pg-gov-mobile-main">
                        <div className="pg-gov-mobile-top">
                          <span className="pg-gov-mobile-name" title={item.callerCode}>{item.displayName}</span>
                          <span className="pg-gov-mobile-calls">{item.calls7d > 0 ? `7天 ${fmtCalls(item.calls7d)} 次` : '暂无调用'}</span>
                        </div>
                        <span className="a3-st a3-small">
                          <Dot tone={tone} />
                          <span className={tone === 'ok' ? 'a3-t2' : tone === 'warn' ? 'a3-warn' : 'a3-err'}>
                            {item.statusText}
                          </span>
                        </span>
                      </div>
                      {item.status === 'ready' ? (
                        canWrite ? (
                          <button
                            type="button"
                            className="pg-gov-mobile-action"
                            disabled={drillingCaller !== null}
                            onClick={() => void startDrill(item.callerCode, item.displayName)}
                          >
                            测一下
                          </button>
                        ) : (
                          <span className="a3-t3 a3-small">已就绪</span>
                        )
                      ) : (
                        <Link className="pg-gov-mobile-action" to={fixHref}>
                          {item.actionLabel || '去补上'}
                        </Link>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          ) : null}
        </div>

        {paneOpen ? (
          <aside
            className="pg-pane"
            role="region"
            aria-label="备用方案连通测试结果"
            data-a3="drill-drawer"
            data-testid="failover-drill-pane"
          >
            <div className="pg-pane-head">
              <div className="pg-pane-row1">
                <h2>{drillResult ? `${drillResult.displayName} · 备用方案测试` : '正在测试备用方案…'}</h2>
                <div className="pg-pane-head-end">
                  {drillResult ? (
                    <span className={drillResult.allPassed ? 'a3-ok a3-small' : 'a3-warn a3-small'}>
                      {drillResult.allPassed ? '全部可用' : '有待补齐项'}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="pg-pane-close"
                    aria-label="关闭演练面板"
                    data-a3="drawer-close"
                    disabled={drillingCaller !== null}
                    onClick={() => setPaneOpen(false)}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
              <div className="a3-idline">
                <span>{drillResult ? drillResult.summary : '正在逐项轻量探活，不改动任何线上配置…'}</span>
              </div>
            </div>

            <div className="pg-pane-body">
              {drillError ? (
                <div className="a3-sec">
                  <InlineAlert tone="error">{drillError}</InlineAlert>
                </div>
              ) : null}

              {drillingCaller !== null && !drillResult ? (
                <div className="a3-sec" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <Spinner size={16} />
                  <span className="a3-small a3-t2">正在检查备用密钥、备用线路与手机提醒通道…</span>
                </div>
              ) : null}

              {drillResult ? (
                <>
                  <div className="a3-sec">
                    <div className="a3-sec-h">
                      <h3>3 项关键检查</h3>
                      <button
                        type="button"
                        className="a3-link is-sub a3-small"
                        data-a3="drill-rerun"
                        disabled={drillingCaller !== null}
                        onClick={() =>
                          void startDrill(
                            drillResult.callerCode || data?.items[0]?.callerCode,
                            drillResult.displayName || data?.items[0]?.displayName,
                          )
                        }
                      >
                        再测一次
                      </button>
                    </div>
                    {drillResult.steps.map((step) => (
                      <div className="a3-check" key={step.key} data-a3={`drill-step-${step.key}`}>
                        <span className={`a3-chk-ic ${step.ok ? 'is-ok' : step.skipped ? 'is-skip' : 'is-err'}`}>
                          {step.ok ? <Check size={11} /> : <X size={11} />}
                        </span>
                        <div>
                          <div>{step.title}</div>
                          <div className="a3-t3 a3-small" style={{ marginTop: 2 }}>{step.detail}</div>
                          {!step.ok && step.fixTo ? (
                            <Link
                              to={normalizeTarget(step.fixTo, '/settings')}
                              className="a3-link is-accent a3-small"
                              style={{ marginTop: 4 }}
                              onClick={() => setPaneOpen(false)}
                            >
                              去补齐这一项
                            </Link>
                          ) : null}
                        </div>
                        <span className={`a3-res ${step.ok ? '' : 'a3-warn'}`}>{step.resultText}</span>
                      </div>
                    ))}
                  </div>

                  <div className="a3-sec">
                    <div className="a3-sec-h">
                      <h3>为什么建议每月测一次</h3>
                    </div>
                    <p className="a3-small a3-t2" style={{ margin: 0, lineHeight: 1.65 }}>
                      备用密钥和备用线路平时不走流量，时间久了可能过期或欠费。点一下「测一下备用方案」，几秒就能确认真出事时顶得上，而且全程不碰线上正在跑的配置。
                    </p>
                  </div>
                </>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>
    </section>
  );
}
