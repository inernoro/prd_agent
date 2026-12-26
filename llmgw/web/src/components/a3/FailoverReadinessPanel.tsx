import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ShieldCheck, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { getFailoverReadiness, runFailoverDrill } from '@/lib/api';
import type { FailoverDrillResult, FailoverReadinessItem, FailoverReadinessResponse } from '@/lib/types';
import { Dot, fmtCalls } from '@/components/a3/kit';
import { InlineAlert, Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';

export function FailoverReadinessPanel() {
  const { tenant } = useAuth();
  const canWrite = canUseCapability(tenant?.role, 'configWrite');

  const [data, setData] = useState<FailoverReadinessResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [drillingCaller, setDrillingCaller] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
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

  async function startDrill(callerCode?: string, fallbackName?: string) {
    if (!canWrite || drillingCaller !== null) return;
    const label = callerCode || data?.items[0]?.callerCode || 'default';
    setDrillingCaller(label);
    setDrawerOpen(true);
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

  return (
    <section id="failover-check" data-testid="failover-readiness-panel" style={{ borderBottom: '1px solid var(--border-subtle)', paddingBottom: 'var(--space-6)' }}>
      <div className="a3-head" style={{ padding: 0 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 'var(--fs-heading)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={17} aria-hidden="true" />
            防中断检查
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
              disabled={drillingCaller !== null || loading}
              onClick={() => void startDrill(data?.items[0]?.callerCode, data?.items[0]?.displayName)}
            >
              {drillingCaller !== null ? <Spinner size={14} /> : null}
              测一下备用方案
            </button>
          ) : null}
        </div>
      </div>

      <div className="a3-notice is-neutral" style={{ margin: '14px 0 0' }}>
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
        <div className="a3-table-wrap" style={{ marginTop: 12 }}>
          <table className="a3-table a3-mini" style={{ minWidth: 640 }}>
            <colgroup>
              <col style={{ width: '28%' }} />
              <col style={{ width: '16%' }} />
              <col />
              <col style={{ width: 132 }} />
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
                return (
                  <tr key={item.callerCode} className="a3-row">
                    <td title={item.callerCode}>
                      <strong style={{ fontWeight: 500 }}>{item.displayName}</strong>
                    </td>
                    <td className="a3-num a3-t2">{item.calls7d > 0 ? `${fmtCalls(item.calls7d)} 次` : '暂无调用'}</td>
                    <td>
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
                            disabled={drillingCaller !== null}
                            onClick={() => void startDrill(item.callerCode, item.displayName)}
                          >
                            测一下
                          </button>
                        ) : (
                          <span className="a3-t3 a3-small">已就绪</span>
                        )
                      ) : (
                        <Link className="a3-link is-accent" to={item.actionTo || '/platforms'}>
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
      ) : null}

      {drawerOpen
        ? createPortal(
            <>
              <div
                className="a3-scrim"
                onClick={() => {
                  if (drillingCaller === null) setDrawerOpen(false);
                }}
              />
              <aside className="a3-drawer" role="dialog" aria-modal="true" aria-label="备用方案测试结果">
                <div className="a3-dr-head">
                  <div className="a3-dr-row1">
                    <h2>{drillResult ? `${drillResult.displayName} · 备用方案测试` : '正在测试备用方案…'}</h2>
                    <button
                      type="button"
                      className="a3-iconbtn"
                      aria-label="关闭抽屉"
                      disabled={drillingCaller !== null}
                      onClick={() => setDrawerOpen(false)}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="a3-idline">
                    <span>{drillResult ? drillResult.summary : '正在逐项轻量探活，不改动任何线上配置…'}</span>
                  </div>
                </div>

                <div className="a3-dr-body">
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
                          <span className={drillResult.allPassed ? 'a3-ok a3-small' : 'a3-warn a3-small'}>
                            {drillResult.allPassed ? '全部可用' : '有待补齐项'}
                          </span>
                        </div>
                        {drillResult.steps.map((step) => (
                          <div className="a3-check" key={step.key}>
                            <span className={`a3-chk-ic ${step.ok ? 'is-ok' : step.skipped ? 'is-skip' : 'is-err'}`}>
                              {step.ok ? <Check size={11} /> : <X size={11} />}
                            </span>
                            <div>
                              <div>{step.title}</div>
                              <div className="a3-t2 a3-small" style={{ marginTop: 2 }}>{step.detail}</div>
                              {!step.ok && step.fixTo ? (
                                <Link
                                  to={step.fixTo}
                                  className="a3-link is-accent"
                                  style={{ marginTop: 4 }}
                                  onClick={() => setDrawerOpen(false)}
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
                          <h3>为什么建议定期测一次</h3>
                        </div>
                        <p className="a3-small a3-t2" style={{ margin: 0 }}>
                          备用密钥和备用线路平时不走流量，时间久了可能过期或余额变动。点一下「测一下备用方案」，几秒就能确认真出事时顶得上，而且全程不碰线上正在跑的配置。
                        </p>
                      </div>
                    </>
                  ) : null}
                </div>

                <div className="a3-dr-foot">
                  <button
                    type="button"
                    className="a3-btn"
                    disabled={drillingCaller !== null}
                    onClick={() => void startDrill(drillResult?.callerCode || data?.items[0]?.callerCode, drillResult?.displayName)}
                  >
                    再测一次
                  </button>
                  <span className="a3-sp" />
                  <button
                    type="button"
                    className="a3-btn"
                    disabled={drillingCaller !== null}
                    onClick={() => setDrawerOpen(false)}
                  >
                    关闭
                  </button>
                </div>
              </aside>
            </>,
            document.body,
          )
        : null}
    </section>
  );
}
