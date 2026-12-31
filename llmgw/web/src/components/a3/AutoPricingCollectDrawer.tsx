import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, CloudOff, Database, Globe, RefreshCw, Sparkles } from 'lucide-react';
import { Drawer, Sec, Tag } from './kit';
import { InlineAlert, Spinner } from '@/components/ui';
import {
  applyAutoPricingProposals,
  getPricingCollectorStatus,
  runAutoPricingCollect,
  type AutoPricingCollectResponse,
  type AutoPricingProposal,
  type PricingCollectorStatusResponse,
} from '@/lib/platformOpsApi';

function matchKindLabel(kind: string): string {
  if (kind === 'exact') return '精确匹配';
  if (kind === 'alias') return '别名匹配';
  return '家族前缀';
}

function currencySymbol(currency: string): string {
  return currency.toUpperCase() === 'CNY' ? '¥' : '$';
}

export function AutoPricingCollectDrawer({
  onClose,
  onApplied,
}: {
  onClose: () => void;
  onApplied?: () => void;
}) {
  const [status, setStatus] = useState<PricingCollectorStatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [collecting, setCollecting] = useState(false);
  const [collectResult, setCollectResult] = useState<AutoPricingCollectResponse | null>(null);
  const [collectError, setCollectError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const [applying, setApplying] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const loadStatus = useCallback(async () => {
    setStatusLoading(true);
    setStatusError(null);
    const res = await getPricingCollectorStatus();
    setStatusLoading(false);
    if (!res.success || !res.data) {
      setStatusError(res.error?.message || '采集通道探测失败');
      return;
    }
    setStatus(res.data);
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleCollect = async (preferOffline = false) => {
    setCollecting(true);
    setCollectError(null);
    setFeedback(null);
    const res = await runAutoPricingCollect(preferOffline);
    setCollecting(false);
    if (!res.success || !res.data) {
      setCollectError(res.error?.message || '自动扫描未定价模型失败');
      return;
    }
    setCollectResult(res.data);
    // 默认勾选高置信度（exact / alias）提案，低置信度家族前缀交由人工决定
    const autoChecked = new Set<string>(
      res.data.proposals
        .filter((p) => p.matchKind === 'exact' || p.matchKind === 'alias')
        .map((p) => p.modelId),
    );
    setSelectedIds(autoChecked);
  };

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (!collectResult) return;
    if (selectedIds.size === collectResult.proposals.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(collectResult.proposals.map((p) => p.modelId)));
    }
  };

  const handleApply = async () => {
    if (!collectResult || selectedIds.size === 0 || applying) return;
    const chosen: AutoPricingProposal[] = collectResult.proposals.filter((p) => selectedIds.has(p.modelId));
    setApplying(true);
    setFeedback(null);
    const res = await applyAutoPricingProposals(
      chosen.map((p) => ({
        modelId: p.modelId,
        modelName: p.modelName,
        platformId: p.platformId,
        isMapModel: p.isMapModel,
        inputPricePerMillion: p.inputPricePerMillion,
        outputPricePerMillion: p.outputPricePerMillion,
        currency: p.currency,
        source: p.source,
        matchedKey: p.matchedKey,
      })),
    );
    setApplying(false);
    if (!res.success || !res.data) {
      setFeedback({ tone: 'error', text: res.error?.message || '批量应用补价失败' });
      return;
    }
    setFeedback({ tone: 'ok', text: res.data.message });
    onApplied?.();
    void loadStatus();
  };

  const selectedCount = selectedIds.size;

  return (
    <Drawer
      title="自动采集补价"
      badge={
        status ? (
          <Tag tone={status.unpricedModelCount > 0 ? 'warn' : 'ok'}>
            {status.unpricedModelCount > 0 ? `${status.unpricedModelCount} 个待定价` : '已全部定价'}
          </Tag>
        ) : null
      }
      idline={<span className="a3-t3 a3-small">实时探测 CDS 云端运行时、OpenRouter 公开价目与内置官方价目表</span>}
      onClose={onClose}
      wide
      testid="auto-pricing-collect-drawer"
      footer={
        <>
          <button type="button" className="a3-btn" onClick={onClose}>关闭</button>
          <span className="a3-sp" />
          <button
            type="button"
            className="a3-btn"
            disabled={collecting || applying}
            onClick={() => void handleCollect(true)}
          >
            仅用内置表扫描
          </button>
          {collectResult && collectResult.proposals.length > 0 ? (
            <button
              type="button"
              className="a3-btn is-primary"
              data-a3="auto-pricing-apply-btn"
              disabled={selectedCount === 0 || applying}
              onClick={() => void handleApply()}
            >
              {applying ? <Spinner size={14} /> : <CheckCircle2 size={14} />}
              确认应用已选 ({selectedCount})
            </button>
          ) : (
            <button
              type="button"
              className="a3-btn is-primary"
              data-a3="auto-pricing-scan-btn"
              disabled={collecting}
              onClick={() => void handleCollect(false)}
            >
              {collecting ? <Spinner size={14} /> : <Sparkles size={14} />}
              {collecting ? '正在扫描…' : '扫描未定价模型'}
            </button>
          )}
        </>
      }
    >
      <Sec
        title="采集通道探测状态"
        action={
          <button type="button" className="a3-link is-sub a3-small" onClick={() => void loadStatus()}>
            <RefreshCw size={13} /> 重新探测
          </button>
        }
      >
        {statusError ? <InlineAlert tone="error">{statusError}</InlineAlert> : null}
        {statusLoading && !status ? (
          <p className="a3-t2 a3-small">正在探测 CDS 云端 Codex/Agent 运行时与公开价目源…</p>
        ) : status ? (
          <div style={{ display: 'grid', gap: 10 }}>
            {status.channels.map((ch) => (
              <div
                key={ch.id}
                className="a3-line-item"
                style={{
                  alignItems: 'flex-start',
                  padding: '10px 12px',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius)',
                  background: 'var(--bg-page)',
                }}
              >
                <span style={{ marginTop: 2, color: ch.available ? 'var(--ok)' : 'var(--warn-text)' }}>
                  {ch.id === 'cds_codex_agent' ? (
                    <CloudOff size={15} />
                  ) : ch.id === 'openrouter_public_catalog' ? (
                    <Globe size={15} />
                  ) : (
                    <Database size={15} />
                  )}
                </span>
                <div style={{ flex: 1, minWidth: 0, display: 'grid', gap: 3 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 'var(--fs-secondary)' }}>{ch.name}</strong>
                    <Tag tone={ch.available ? 'ok' : 'warn'}>
                      {ch.available ? '可用' : ch.status === 'degraded' ? '已降级' : '未就绪'}
                    </Tag>
                    {ch.updatedAt ? <span className="a3-t3 a3-mono">{ch.updatedAt.slice(0, 10)}</span> : null}
                  </div>
                  <span className="a3-t2 a3-small">{ch.summary}</span>
                  {ch.detail ? <span className="a3-t3 a3-mono">{ch.detail}</span> : null}
                </div>
              </div>
            ))}

            {status.cdsRuntime.providers.length > 0 ? (
              <details style={{ marginTop: 2 }}>
                <summary className="a3-small a3-t2" style={{ cursor: 'pointer' }}>
                  展开 CDS 云端运行时探测明细（{status.cdsRuntime.providers.length} 项）
                </summary>
                <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                  {status.cdsRuntime.providers.map((p) => (
                    <div key={p.id} className="a3-mono a3-t2" style={{ padding: '6px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-page)' }}>
                      {p.id} · status={p.implementationStatus || 'unknown'} · selectable={String(p.selectable)}
                      {p.reason ? ` · ${p.reason}` : ''}
                    </div>
                  ))}
                </div>
              </details>
            ) : null}

            <div className="a3-small a3-t3">
              已覆盖主流厂商：{status.coveredVendors.join(' / ')}
            </div>
          </div>
        ) : null}
      </Sec>

      {collectError ? <InlineAlert tone="error">{collectError}</InlineAlert> : null}
      {feedback ? <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert> : null}

      {collectResult ? (
        <Sec
          title={`补价提案预览（命中 ${collectResult.matchedCount} / 扫描 ${collectResult.scannedCount}）`}
          action={
            collectResult.proposals.length > 0 ? (
              <button type="button" className="a3-link is-accent a3-small" onClick={toggleAll}>
                {selectedIds.size === collectResult.proposals.length ? '取消全选' : '全选提案'}
              </button>
            ) : null
          }
        >
          {collectResult.fallbackUsed && collectResult.fallbackReason ? (
            <div className="a3-notice is-neutral" style={{ margin: '0 0 12px' }}>
              <span className="a3-grow a3-small">
                OpenRouter 实时源已降级，当前由内置官方价目表兜底（{collectResult.fallbackReason}）。
              </span>
            </div>
          ) : null}

          {collectResult.proposals.length === 0 ? (
            <p className="a3-t2 a3-small">当前未定价模型未命中可自动填充的提案，可前往模型页手动填写。</p>
          ) : (
            <div style={{ display: 'grid', gap: 8 }} data-a3="auto-pricing-proposal-list">
              {collectResult.proposals.map((p) => {
                const checked = selectedIds.has(p.modelId);
                const sym = currencySymbol(p.currency);
                return (
                  <label
                    key={p.modelId}
                    className="a3-line-item"
                    style={{
                      cursor: 'pointer',
                      alignItems: 'flex-start',
                      padding: '10px 12px',
                      borderRadius: 'var(--radius)',
                      border: `1px solid ${checked ? 'var(--accent)' : 'var(--border-subtle)'}`,
                      background: checked ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    }}
                  >
                    <input
                      type="checkbox"
                      className="a3-cb"
                      style={{ marginTop: 3 }}
                      checked={checked}
                      onChange={() => toggleItem(p.modelId)}
                    />
                    <div style={{ flex: 1, minWidth: 0, display: 'grid', gap: 3 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 'var(--fs-secondary)', overflowWrap: 'anywhere' }}>
                          {p.displayName || p.modelName}
                        </strong>
                        <span className="a3-mono a3-num" style={{ fontWeight: 600 }}>
                          {sym}{p.inputPricePerMillion} / {sym}{p.outputPricePerMillion}
                          <span className="a3-t3"> {p.currency}/M</span>
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <Tag tone={p.matchKind === 'exact' ? 'ok' : p.matchKind === 'alias' ? 'acc' : 'warn'}>
                          {matchKindLabel(p.matchKind)} {Math.round(p.confidence * 100)}%
                        </Tag>
                        <Tag>{p.sourceLabel}</Tag>
                        <span className="a3-t3 a3-mono">
                          {p.platformName || '上游'} · 匹配 {p.matchedKey}
                        </span>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}

          {collectResult.unmatched.length > 0 ? (
            <details style={{ marginTop: 14 }}>
              <summary className="a3-small a3-t2" style={{ cursor: 'pointer' }}>
                查看未命中的模型（{collectResult.unmatched.length} 个，需人工填价）
              </summary>
              <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                {collectResult.unmatched.map((u) => (
                  <div
                    key={u.modelId}
                    className="a3-line-item"
                    style={{ padding: '6px 0', justifyContent: 'space-between', flexWrap: 'wrap' }}
                  >
                    <span className="a3-mono" style={{ overflowWrap: 'anywhere' }}>{u.modelName}</span>
                    <span className="a3-t3 a3-small">{u.platformName || '未关联平台'}</span>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </Sec>
      ) : null}
    </Drawer>
  );
}
