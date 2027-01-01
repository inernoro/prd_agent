import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { applyReferencePrices, getUnpricedModels } from '@/lib/api';
import type { ApplyReferencePriceItem, UnpricedModelCandidate, UnpricedModelsResponse } from '@/lib/types';
import { fmtCalls } from '@/components/a3/kit';
import { InlineRefreshBadge, TableSkeleton } from '@/components/a3/PageSkeleton';
import { Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { invalidateViewCache, readViewCache, writeViewCache } from '@/lib/viewCache';
import { AutoPricingCollectDrawer } from './AutoPricingCollectDrawer';
import './proactive.css';

type DraftPrice = { input: string; output: string; applied?: boolean };

export type QuickPricingFillHandle = {
  applyAll: () => Promise<void>;
};

export type QuickPricingFillMeta = {
  loaded: boolean;
  hasError?: boolean;
  busy: boolean;
  remainingCount: number;
  batchCount: number;
  coveragePercent: number;
};

export type QuickPricingExternalSource = {
  data: UnpricedModelsResponse | null;
  loading: boolean;
  refreshing?: boolean;
  error: string | null;
  reload: () => Promise<void>;
};

export type QuickPricingFillProps = {
  onApplied?: () => void;
  /** 纯平嵌入 /settings?tab=pricing 页签时使用贴边排布 */
  flat?: boolean;
  /** 无缺价模型时是否仍展示完整覆盖率状态（/settings 页签为 true，/usage 默认 false） */
  showWhenComplete?: boolean;
  /** 由外层页头承载唯一主按钮「按参考价一键填好」时隐藏内部页头按钮 */
  hideHeaderAction?: boolean;
  /** 由外层统一获取一次缺价清单并透传，避免页签切换或父子重复发起请求 */
  external?: QuickPricingExternalSource;
  /** 同步覆盖率、待补数量与忙态给外层页签和页头主按钮 */
  onMetaChange?: (meta: QuickPricingFillMeta) => void;
};

function rowKey(item: UnpricedModelCandidate): string {
  return item.modelId || `${item.modelName}:${item.platformId || ''}`;
}

function buildDrafts(items: UnpricedModelCandidate[]): Record<string, DraftPrice> {
  const next: Record<string, DraftPrice> = {};
  for (const item of items) {
    next[rowKey(item)] = {
      input: item.suggestedInputPricePerMillion != null ? String(item.suggestedInputPricePerMillion) : '',
      output: item.suggestedOutputPricePerMillion != null ? String(item.suggestedOutputPricePerMillion) : '',
    };
  }
  return next;
}

export const QuickPricingFillPanel = forwardRef<QuickPricingFillHandle, QuickPricingFillProps>(
  function QuickPricingFillPanel(
    { onApplied, flat = false, showWhenComplete = false, hideHeaderAction = false, external, onMetaChange },
    ref,
  ) {
    let canWrite = true;
    let tenantId: string | undefined;
    try {
      const { tenant } = useAuth();
      canWrite = canUseCapability(tenant?.role, 'configWrite');
      tenantId = tenant?.id;
    } catch {
      canWrite = true;
      tenantId = undefined;
    }

    const cacheKey = `unpriced-models:${tenantId ?? 'default'}`;
    const isControlled = Boolean(external);

    const [ownData, setOwnData] = useState<UnpricedModelsResponse | null>(() =>
      isControlled ? null : readViewCache<UnpricedModelsResponse>(cacheKey)?.value ?? null,
    );
    const [ownLoading, setOwnLoading] = useState<boolean>(() =>
      isControlled ? false : !readViewCache<UnpricedModelsResponse>(cacheKey),
    );
    const [ownRefreshing, setOwnRefreshing] = useState(false);
    const [ownError, setOwnError] = useState<string | null>(null);
    const loadSeq = useRef(0);

    const data = isControlled ? (external?.data ?? null) : ownData;
    const loading = isControlled ? Boolean(external?.loading) : ownLoading;
    const refreshing = isControlled ? Boolean(external?.refreshing) : ownRefreshing;
    const error = isControlled ? (external?.error ?? null) : ownError;

    const [drafts, setDrafts] = useState<Record<string, DraftPrice>>(() =>
      data?.items ? buildDrafts(data.items) : {},
    );
    const [savingKey, setSavingKey] = useState<string | null>(null);
    const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
    const [collectOpen, setCollectOpen] = useState(false);

    useEffect(() => {
      if (!data?.items) return;
      setDrafts(buildDrafts(data.items));
    }, [data]);

    const loadOwn = useCallback(async () => {
      const seq = ++loadSeq.current;
      setOwnRefreshing(true);
      setOwnError(null);
      const res = await getUnpricedModels().catch(() => ({
        success: false as const,
        data: null,
        error: { code: 'NETWORK_ERROR', message: '缺价模型读取中断，请稍后重试' },
      }));
      if (loadSeq.current !== seq) return;
      setOwnLoading(false);
      setOwnRefreshing(false);
      if (!res.success || !res.data) {
        invalidateViewCache(cacheKey);
        setOwnData(null);
        setOwnError(res.error?.message || '缺价模型加载失败');
        return;
      }
      writeViewCache(cacheKey, res.data);
      setOwnData(res.data);
    }, [cacheKey]);

    useEffect(() => {
      if (isControlled) return;
      void loadOwn();
      return () => {
        loadSeq.current += 1;
      };
    }, [isControlled, loadOwn]);

    const reloadData = useCallback(() => {
      if (external) return external.reload();
      return loadOwn();
    }, [external, loadOwn]);

    function parseDraftItem(item: UnpricedModelCandidate): ApplyReferencePriceItem | null {
      const key = rowKey(item);
      const d = drafts[key];
      if (!d || d.applied) return null;
      const inputVal = Number(d.input);
      const outputVal = Number(d.output);
      if (!Number.isFinite(inputVal) || !Number.isFinite(outputVal) || inputVal < 0 || outputVal < 0) return null;
      if (d.input.trim() === '' || d.output.trim() === '') return null;
      if (!item.canApplyDirectly || !item.modelId) return null;
      return {
        modelId: item.modelId,
        modelName: item.modelName,
        platformId: item.platformId ?? undefined,
        inputPricePerMillion: inputVal,
        outputPricePerMillion: outputVal,
      };
    }

    async function applyItems(key: string, payload: ApplyReferencePriceItem[], appliedKeys: string[]) {
      if (!canWrite || payload.length === 0) return;
      setSavingKey(key);
      setFeedback(null);
      const res = await applyReferencePrices(payload).catch(() => ({
        success: false as const,
        data: null,
        error: { code: 'NETWORK_ERROR', message: '保存参考单价中断，请重试' },
      }));
      setSavingKey(null);
      if (!res.success || !res.data) {
        setFeedback({ tone: 'err', text: res.error?.message || '补齐单价失败，请稍后重试' });
        return;
      }
      setDrafts((prev) => {
        const next = { ...prev };
        for (const k of appliedKeys) {
          if (next[k]) next[k] = { ...next[k], applied: true };
        }
        return next;
      });
      setFeedback({ tone: 'ok', text: res.data.message });
      onApplied?.();
      void reloadData();
    }

    const batchItems: { payload: ApplyReferencePriceItem; key: string }[] = (data?.items ?? [])
      .map((item) => {
        const payload = parseDraftItem(item);
        return payload ? { payload, key: rowKey(item) } : null;
      })
      .filter((x): x is { payload: ApplyReferencePriceItem; key: string } => x !== null);

    const remainingCount = (data?.items ?? []).filter((item) => !drafts[rowKey(item)]?.applied).length;
    const coverage = Math.min(100, Math.max(0, data?.coveragePercent ?? 0));

    useEffect(() => {
      onMetaChange?.({
        loaded: !loading && data !== null && !error,
        hasError: Boolean(error),
        busy: savingKey !== null,
        remainingCount,
        batchCount: batchItems.length,
        coveragePercent: coverage,
      });
    }, [batchItems.length, coverage, data, error, loading, onMetaChange, remainingCount, savingKey]);

    useImperativeHandle(ref, () => ({
      applyAll: async () => {
        await applyItems(
          'batch',
          batchItems.map((x) => x.payload),
          batchItems.map((x) => x.key),
        );
      },
    }));

    if (!loading && data && data.items.length === 0 && !showWhenComplete) {
      return null;
    }

    return (
      <section
        id="unpriced-fill"
        data-testid="quick-pricing-fill-panel"
        style={flat ? undefined : { borderBottom: '1px solid var(--border-subtle)', paddingBottom: 'var(--space-6)' }}
      >
        {!hideHeaderAction ? (
          <div className="a3-head" style={{ padding: 0, marginBottom: 14 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 'var(--fs-heading)', fontWeight: 600 }}>补齐模型单价</h2>
              <p className="a3-meta" style={{ marginTop: 4 }}>
                <span>
                  当前近 30 天 <b data-a3="pricing-coverage-pct">{coverage.toFixed(1)}%</b> 的请求已算入估算账单
                  {remainingCount > 0 ? ` · 还有 ${remainingCount} 个常用模型未填单价` : ' · 常用模型单价已全部补齐'}
                </span>
                {refreshing && data ? <InlineRefreshBadge label="正在刷新缺价模型" /> : null}
              </p>
            </div>
            <div className="a3-actions">
              {canWrite ? (
                <button
                  type="button"
                  className="a3-btn"
                  data-a3="auto-pricing-open-btn"
                  onClick={() => setCollectOpen(true)}
                >
                  自动采集补价
                </button>
              ) : null}
              {canWrite ? (
                <button
                  type="button"
                  className="a3-btn is-primary"
                  data-a3="fill-all-prices-btn"
                  disabled={savingKey !== null || Boolean(error) || batchItems.length === 0}
                  onClick={() => void applyItems('batch', batchItems.map((x) => x.payload), batchItems.map((x) => x.key))}
                >
                  {savingKey === 'batch' ? <Spinner size={14} /> : null}
                  按参考价一键填好{batchItems.length > 0 ? ` (${batchItems.length})` : ''}
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="pg-coverage-head">
            <span>
              当前近 30 天 <b data-a3="pricing-coverage-pct">{coverage.toFixed(1)}%</b> 的请求已算入估算账单
              {remainingCount > 0
                ? `，补齐下方 ${remainingCount} 个常用模型后即可提升估算账单覆盖率。`
                : '，常用模型单价已全部补齐。'}
            </span>
            <span className="a3-num a3-t2" style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
              {refreshing && data ? <InlineRefreshBadge label="正在刷新缺价模型" /> : null}
              {canWrite ? (
                <button
                  type="button"
                  className="a3-link is-accent"
                  data-a3="auto-pricing-open-btn"
                  onClick={() => setCollectOpen(true)}
                >
                  自动采集补价
                </button>
              ) : null}
              <span>{coverage.toFixed(1)}%</span>
            </span>
          </div>
        )}

        <div className="a3-meter" style={{ marginBottom: 16 }} aria-hidden="true">
          <i style={{ width: `${coverage}%`, background: 'var(--ok)' }} />
          <i style={{ width: `${Math.max(0, 100 - coverage)}%`, background: 'var(--warn)' }} />
        </div>

        {error ? (
          <div className="a3-notice is-err" role="alert" style={{ marginBottom: 12 }}>
            <span className="a3-grow">{error}</span>
            <button type="button" className="a3-btn is-sm" onClick={() => void reloadData()}>
              重新扫描
            </button>
          </div>
        ) : null}
        {feedback ? (
          <div
            className={`a3-notice ${feedback.tone === 'ok' ? 'is-ok' : 'is-err'}`}
            role={feedback.tone === 'ok' ? 'status' : 'alert'}
            style={{ marginBottom: 12 }}
          >
            <span className="a3-grow">{feedback.text}</span>
          </div>
        ) : null}

        {loading && !data ? (
          <TableSkeleton rows={3} columns={4} a3={false} label="正在扫描近 30 天缺少单价的常用模型" />
        ) : data && data.items.length === 0 ? (
          <p className="a3-t2 a3-small" style={{ marginTop: 10 }}>
            当前没有缺少单价的近 30 天常用模型，估算账单口径已完整。
          </p>
        ) : data ? (
          <>
            <div className={`a3-table-wrap lg-desktop-only-table${flat ? ' pg-table-bleed' : ''}`} style={{ marginTop: 10 }}>
              <table className={flat ? 'a3-table pg-table-price' : 'a3-table a3-mini pg-table-price'}>
                <colgroup>
                  <col style={{ width: '32%' }} />
                  <col style={{ width: '16%' }} />
                  <col />
                  <col style={{ width: 108 }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>缺少单价的常用模型</th>
                    <th>近 30 天调用</th>
                    <th>参考单价（美元 / 百万 Token，输入 / 输出）</th>
                    <th className="a3-r">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => {
                    const key = rowKey(item);
                    const draft = drafts[key] ?? { input: '', output: '' };
                    const parsed = parseDraftItem(item);
                    return (
                      <tr key={key} className="a3-row" data-a3="pricing-row" data-id={key}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{item.displayName || item.modelName}</div>
                          <div className="a3-t3 a3-small">
                            {item.platformName || '上游模型'}
                            {item.referenceSource ? ` · ${item.referenceSource}` : ''}
                          </div>
                        </td>
                        <td className="a3-num a3-t2">{item.calls30d > 0 ? `${fmtCalls(item.calls30d)} 次` : '已启用'}</td>
                        <td>
                          {item.canApplyDirectly && canWrite ? (
                            <span className="pg-price-inputs">
                              <label className="pg-price-box">
                                <span>$</span>
                                <input
                                  type="number"
                                  min="0"
                                  step="any"
                                  aria-label={`${item.modelName} 输入单价`}
                                  value={draft.input}
                                  disabled={Boolean(draft.applied)}
                                  placeholder="输入"
                                  onChange={(e) =>
                                    setDrafts((prev) => ({ ...prev, [key]: { ...draft, input: e.target.value, applied: false } }))
                                  }
                                />
                              </label>
                              <span className="a3-t3">/</span>
                              <label className="pg-price-box">
                                <span>$</span>
                                <input
                                  type="number"
                                  min="0"
                                  step="any"
                                  aria-label={`${item.modelName} 输出单价`}
                                  value={draft.output}
                                  disabled={Boolean(draft.applied)}
                                  placeholder="输出"
                                  onChange={(e) =>
                                    setDrafts((prev) => ({ ...prev, [key]: { ...draft, output: e.target.value, applied: false } }))
                                  }
                                />
                              </label>
                            </span>
                          ) : (
                            <span className="a3-t3 a3-small">
                              {item.suggestedInputPricePerMillion != null
                                ? `参考 $${item.suggestedInputPricePerMillion} / $${item.suggestedOutputPricePerMillion}`
                                : '需手动填价'}
                            </span>
                          )}
                        </td>
                        <td className="a3-r">
                          {draft.applied ? (
                            <span className="a3-ok a3-small" data-a3={`applied-${key}`}>已填好</span>
                          ) : item.canApplyDirectly && canWrite ? (
                            <button
                              type="button"
                              className="a3-link is-accent"
                              data-a3={`apply-${key}`}
                              disabled={savingKey !== null || !parsed}
                              onClick={() => parsed && void applyItems(key, [parsed], [key])}
                            >
                              {savingKey === key ? '保存中…' : '套用'}
                            </button>
                          ) : (
                            <Link className="a3-link is-sub" to={`/models?${new URLSearchParams({ search: item.modelName })}`}>
                              去模型页
                            </Link>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="lg-mobile-only-list is-flush" style={{ marginTop: 10 }} data-a3="pricing-mobile-list">
              {data.items.map((item) => {
                const key = rowKey(item);
                const draft = drafts[key] ?? { input: '', output: '' };
                const parsed = parseDraftItem(item);
                return (
                  <article key={key} className="pg-price-mobile-card" data-a3="pricing-mobile-card">
                    <div className="pg-price-mobile-head">
                      <div className="lg-mcard-title-col">
                        <span className="lg-mcard-title">{item.displayName || item.modelName}</span>
                        <span className="lg-mcard-sub">
                          {item.platformName || '上游模型'}
                          {item.referenceSource ? ` · ${item.referenceSource}` : ''}
                          {' · '}
                          {item.calls30d > 0 ? `30天 ${fmtCalls(item.calls30d)} 次` : '已启用'}
                        </span>
                      </div>
                      {draft.applied ? (
                        <span className="a3-ok a3-small">已填好</span>
                      ) : !item.canApplyDirectly || !canWrite ? (
                        <Link className="pg-gov-mobile-action" to={`/models?${new URLSearchParams({ search: item.modelName })}`}>
                          去模型页
                        </Link>
                      ) : null}
                    </div>
                    {item.canApplyDirectly && canWrite ? (
                      <div className="pg-price-mobile-inputs">
                        <label className="pg-price-box">
                          <span>$</span>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            aria-label={`${item.modelName} 手机端输入单价`}
                            value={draft.input}
                            disabled={Boolean(draft.applied)}
                            placeholder="输入 $/M"
                            onChange={(e) =>
                              setDrafts((prev) => ({ ...prev, [key]: { ...draft, input: e.target.value, applied: false } }))
                            }
                          />
                        </label>
                        <label className="pg-price-box">
                          <span>$</span>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            aria-label={`${item.modelName} 手机端输出单价`}
                            value={draft.output}
                            disabled={Boolean(draft.applied)}
                            placeholder="输出 $/M"
                            onChange={(e) =>
                              setDrafts((prev) => ({ ...prev, [key]: { ...draft, output: e.target.value, applied: false } }))
                            }
                          />
                        </label>
                        <button
                          type="button"
                          className="pg-price-mobile-save"
                          disabled={savingKey !== null || !parsed || Boolean(draft.applied)}
                          onClick={() => parsed && void applyItems(key, [parsed], [key])}
                        >
                          {savingKey === key ? '保存…' : draft.applied ? '已填' : '保存'}
                        </button>
                      </div>
                    ) : (
                      <span className="a3-t3 a3-small">
                        {item.suggestedInputPricePerMillion != null
                          ? `参考 $${item.suggestedInputPricePerMillion} / $${item.suggestedOutputPricePerMillion}（每百万 Token）`
                          : '需在模型详情页手动填价'}
                      </span>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        ) : null}
        {collectOpen ? (
          <AutoPricingCollectDrawer
            onClose={() => setCollectOpen(false)}
            onApplied={() => {
              onApplied?.();
              void reloadData();
            }}
          />
        ) : null}
      </section>
    );
  },
);
