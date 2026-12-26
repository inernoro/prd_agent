import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { applyReferencePrices, getUnpricedModels } from '@/lib/api';
import type { ApplyReferencePriceItem, UnpricedModelCandidate, UnpricedModelsResponse } from '@/lib/types';
import { fmtCalls } from '@/components/a3/kit';
import { InlineAlert, Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';

type DraftPrice = { input: string; output: string; applied?: boolean };

export function QuickPricingFillPanel({ onApplied }: { onApplied?: () => void }) {
  const { tenant } = useAuth();
  const canWrite = canUseCapability(tenant?.role, 'configWrite');

  const [data, setData] = useState<UnpricedModelsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, DraftPrice>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const rowKey = (item: UnpricedModelCandidate) => item.modelId || `${item.modelName}:${item.platformId || ''}`;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await getUnpricedModels().catch(() => ({
      success: false as const,
      data: null,
      error: { code: 'NETWORK_ERROR', message: '缺价模型读取中断，请稍后重试' },
    }));
    setLoading(false);
    if (!res.success || !res.data) {
      setError(res.error?.message || '缺价模型加载失败');
      return;
    }
    setData(res.data);
    const nextDrafts: Record<string, DraftPrice> = {};
    for (const item of res.data.items) {
      nextDrafts[rowKey(item)] = {
        input: item.suggestedInputPricePerMillion != null ? String(item.suggestedInputPricePerMillion) : '',
        output: item.suggestedOutputPricePerMillion != null ? String(item.suggestedOutputPricePerMillion) : '',
      };
    }
    setDrafts(nextDrafts);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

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
      setFeedback({ tone: 'error', text: res.error?.message || '补齐单价失败，请稍后重试' });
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
    void load();
  }

  const batchItems: { payload: ApplyReferencePriceItem; key: string }[] = (data?.items ?? [])
    .map((item) => {
      const payload = parseDraftItem(item);
      return payload ? { payload, key: rowKey(item) } : null;
    })
    .filter((x): x is { payload: ApplyReferencePriceItem; key: string } => x !== null);

  if (!loading && data && data.items.length === 0) {
    return null;
  }

  const coverage = Math.min(100, Math.max(0, data?.coveragePercent ?? 0));

  return (
    <section id="unpriced-fill" data-testid="quick-pricing-fill-panel" style={{ borderBottom: '1px solid var(--border-subtle)', paddingBottom: 'var(--space-6)' }}>
      <div className="a3-head" style={{ padding: 0 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 'var(--fs-heading)', fontWeight: 600 }}>补齐模型单价</h2>
          <p className="a3-meta" style={{ marginTop: 4 }}>
            <span>
              当前近 30 天 <b>{coverage.toFixed(1)}%</b> 的请求已算入估算账单
              {data && data.items.length > 0 ? ` · 还有 ${data.items.length} 个常用模型未填单价` : ''}
            </span>
          </p>
        </div>
        <div className="a3-actions">
          {canWrite ? (
            <button
              type="button"
              className="a3-btn is-primary"
              disabled={savingKey !== null || batchItems.length === 0}
              onClick={() => void applyItems('batch', batchItems.map((x) => x.payload), batchItems.map((x) => x.key))}
            >
              {savingKey === 'batch' ? <Spinner size={14} /> : null}
              按参考价一键填好{batchItems.length > 0 ? ` (${batchItems.length})` : ''}
            </button>
          ) : null}
        </div>
      </div>

      <div className="a3-meter" style={{ marginTop: 14 }} aria-hidden="true">
        <i style={{ width: `${coverage}%`, background: 'var(--ok)' }} />
        <i style={{ width: `${Math.max(0, 100 - coverage)}%`, background: 'var(--warn)' }} />
      </div>

      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {feedback ? <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert> : null}

      {loading && !data ? (
        <p className="a3-t2 a3-small" style={{ marginTop: 10 }}>正在扫描近 30 天缺少单价的常用模型…</p>
      ) : data ? (
        <div className="a3-table-wrap" style={{ marginTop: 10 }}>
          <table className="a3-table a3-mini" style={{ minWidth: 660 }}>
            <colgroup>
              <col style={{ width: '32%' }} />
              <col style={{ width: '16%' }} />
              <col />
              <col style={{ width: 112 }} />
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
                  <tr key={key} className="a3-row">
                    <td>
                      <div style={{ fontWeight: 500 }}>{item.displayName || item.modelName}</div>
                      <div className="a3-t3 a3-small">
                        {item.platformName || '上游模型'}
                        {item.referenceSource ? ` · ${item.referenceSource}` : ''}
                      </div>
                    </td>
                    <td className="a3-num a3-t2">{item.calls30d > 0 ? `${fmtCalls(item.calls30d)} 次` : '已启用'}</td>
                    <td>
                      {item.canApplyDirectly && canWrite ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            aria-label={`${item.modelName} 输入单价`}
                            className="a3-input"
                            style={{ width: 84, minHeight: 28, padding: '0 8px' }}
                            value={draft.input}
                            placeholder="输入 USD"
                            onChange={(e) => setDrafts((prev) => ({ ...prev, [key]: { ...draft, input: e.target.value, applied: false } }))}
                          />
                          <span className="a3-t3">/</span>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            aria-label={`${item.modelName} 输出单价`}
                            className="a3-input"
                            style={{ width: 84, minHeight: 28, padding: '0 8px' }}
                            value={draft.output}
                            placeholder="输出 USD"
                            onChange={(e) => setDrafts((prev) => ({ ...prev, [key]: { ...draft, output: e.target.value, applied: false } }))}
                          />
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
                        <span className="a3-ok a3-small">已填好</span>
                      ) : item.canApplyDirectly && canWrite ? (
                        <button
                          type="button"
                          className="a3-link is-accent"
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
      ) : null}
    </section>
  );
}
