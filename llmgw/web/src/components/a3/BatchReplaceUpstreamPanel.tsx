import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, RefreshCw, X } from 'lucide-react';
import { batchReplaceLogicalModelUpstream } from '@/lib/api';
import type {
  BatchReplaceUpstreamRequest,
  BatchReplaceUpstreamResult,
  ExchangeItem,
  LogicalModelItem,
  ModelItem,
  PlatformItem,
} from '@/lib/types';
import { Button, Card, Chip, InlineAlert } from '@/components/ui';
import { FormGrid } from '@/components/PageShell';
import { CARD_BODY, GAP, INSET_BLOCK } from '@/lib/surface';
import { FIELD_INPUT, FIELD_LABEL, HINT_TEXT, MONO_META } from '@/lib/typography';

const BUILTIN_GENERAL_TYPES = new Set(['chat', 'code', 'vision', 'intent']);

function isBuiltinTier(item: LogicalModelItem): boolean {
  if (item.catalogTier === 'builtin_service') return true;
  if (item.catalogTier === 'pinned_model') return false;
  return item.isDefaultForType || item.identityKind === 'stable' || item.publicId.startsWith('default-');
}

function formatModelPriceTag(model: ModelItem): string {
  if (model.pricePerCall != null) {
    const sym = model.priceCurrency === 'CNY' ? '¥' : '$';
    return `${sym}${model.pricePerCall}/次`;
  }
  if (model.inputPricePerMillion != null || model.outputPricePerMillion != null) {
    const sym = model.priceCurrency === 'CNY' ? '¥' : '$';
    return `${sym}${model.inputPricePerMillion ?? '—'}/${sym}${model.outputPricePerMillion ?? '—'}`;
  }
  return '单价未登记';
}

export function BatchReplaceUpstreamPanel({
  items,
  selectedIds,
  onSelectIds,
  models,
  exchanges,
  platforms,
  onClose,
  onApplied,
}: {
  items: LogicalModelItem[];
  selectedIds: Set<string>;
  onSelectIds: (next: Set<string>) => void;
  models: ModelItem[];
  exchanges: ExchangeItem[];
  platforms: PlatformItem[];
  onClose: () => void;
  onApplied: (result: BatchReplaceUpstreamResult) => Promise<void> | void;
}) {
  const [targetKind, setTargetKind] = useState<'model' | 'exchange'>('model');
  const [targetId, setTargetId] = useState('');
  const [upstreamModelId, setUpstreamModelId] = useState('');
  const [disablePreviousOfferings, setDisablePreviousOfferings] = useState(true);
  const [busy, setBusy] = useState<'preview' | 'apply' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewSnapshot, setPreviewSnapshot] = useState<{
    fingerprint: string;
    request: BatchReplaceUpstreamRequest;
    result: BatchReplaceUpstreamResult;
  } | null>(null);
  const [appliedResult, setAppliedResult] = useState<BatchReplaceUpstreamResult | null>(null);

  const selectedItems = useMemo(
    () => items.filter((item) => selectedIds.has(item.id)),
    [items, selectedIds],
  );

  const currentFingerprint = useMemo(() => {
    const ids = selectedItems.map((item) => item.id).sort().join(',');
    return JSON.stringify({
      ids,
      targetKind,
      targetId,
      upstreamModelId: upstreamModelId.trim(),
      disablePreviousOfferings,
    });
  }, [selectedItems, targetKind, targetId, upstreamModelId, disablePreviousOfferings]);

  const latestFingerprintRef = useRef(currentFingerprint);
  latestFingerprintRef.current = currentFingerprint;

  // 任何选择或参数变动（含父列表复选框、选择已停用等）立即作废旧预览，避免未预览模型被带入确认提交。
  useEffect(() => {
    setPreviewSnapshot((current) => (current && current.fingerprint !== currentFingerprint ? null : current));
    setAppliedResult(null);
  }, [currentFingerprint]);

  const preview = previewSnapshot && previewSnapshot.fingerprint === currentFingerprint
    ? previewSnapshot.result
    : null;
  const displayedOutcome = appliedResult ?? preview;

  const platformNameById = useMemo(
    () => new Map(platforms.map((platform) => [platform.id, platform.name])),
    [platforms],
  );

  const targetOptions = useMemo(() => {
    if (targetKind === 'model') {
      return models.map((model) => {
        const provider = (model.platformId ? platformNameById.get(model.platformId) : undefined) || '上游';
        const price = formatModelPriceTag(model);
        return {
          id: model.id,
          label: `${provider} · ${model.modelName} · ${price}`,
        };
      });
    }
    return exchanges.map((exchange) => ({
      id: exchange.id,
      label: `${exchange.name} · ${exchange.transformerType}`,
    }));
  }, [targetKind, models, exchanges, platformNameById]);

  const builtinGeneralIds = useMemo(
    () => items.filter((item) => item.enabled && isBuiltinTier(item) && BUILTIN_GENERAL_TYPES.has(item.modelType)).map((item) => item.id),
    [items],
  );

  const allBuiltinIds = useMemo(
    () => items.filter((item) => item.enabled && isBuiltinTier(item)).map((item) => item.id),
    [items],
  );

  function resetPreview() {
    setPreviewSnapshot(null);
    setAppliedResult(null);
    setError(null);
  }

  async function runPreview() {
    if (selectedItems.length === 0) {
      setError('请先勾选至少一个公开模型，或点上方快捷勾选内置服务池。');
      return;
    }
    if (!targetId) {
      setError('请选择要切换到的目标上游模型。');
      return;
    }
    const requestSnapshot: BatchReplaceUpstreamRequest = {
      logicalModelIds: selectedItems.map((item) => item.id),
      targetKind,
      targetId,
      upstreamModelId: upstreamModelId.trim() || undefined,
      disablePreviousOfferings,
      dryRun: true,
    };
    const sentFingerprint = currentFingerprint;
    setBusy('preview');
    setError(null);
    setAppliedResult(null);
    try {
      const res = await batchReplaceLogicalModelUpstream(requestSnapshot);
      // 预览在途期间若勾选或参数已变化，丢弃过期预览并要求重新预览。
      if (latestFingerprintRef.current !== sentFingerprint) {
        setPreviewSnapshot(null);
        return;
      }
      if (!res.success) {
        setError(res.error?.message || '预览替换影响失败');
        setPreviewSnapshot(null);
      } else {
        setPreviewSnapshot({
          fingerprint: sentFingerprint,
          request: requestSnapshot,
          result: res.data,
        });
      }
    } catch {
      setError('预览请求中断，请重试。');
      setPreviewSnapshot(null);
    } finally {
      setBusy(null);
    }
  }

  async function runApply() {
    if (!previewSnapshot || previewSnapshot.fingerprint !== currentFingerprint || previewSnapshot.result.plannedCount === 0) return;
    setBusy('apply');
    setError(null);
    try {
      const res = await batchReplaceLogicalModelUpstream({
        ...previewSnapshot.request,
        dryRun: false,
      });
      if (!res.success) {
        setError(res.error?.message || '批量替换未完成');
        return;
      }
      await onApplied(res.data);
      if (res.data.failedCount > 0) {
        setPreviewSnapshot(null);
        setAppliedResult(res.data);
        setError(`部分模型替换失败：已替换 ${res.data.replacedCount} 项，失败 ${res.data.failedCount} 项，跳过 ${res.data.skippedCount} 项，请查看下方逐项原因。`);
        return;
      }
      onClose();
    } catch {
      setError('替换请求未确认，请刷新列表核对。');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card style={CARD_BODY} data-testid="batch-replace-upstream-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: GAP.normal, marginBottom: GAP.normal }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: GAP.tight, minWidth: 0 }}>
          <RefreshCw size={15} aria-hidden />
          <strong style={{ fontSize: 'var(--fs-heading)' }}>一键替换对照模型</strong>
          <Chip label={`已选 ${selectedItems.length} 项`} color="var(--accent)" bg="var(--accent-soft)" />
        </div>
        <Button size="sm" variant="ghost" aria-label="关闭一键替换" onClick={onClose}>
          <X size={15} aria-hidden />
        </Button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: GAP.tight, flexWrap: 'wrap', marginBottom: GAP.normal }}>
        <span style={HINT_TEXT}>快捷勾选：</span>
        <Button
          size="sm"
          variant="ghost"
          disabled={builtinGeneralIds.length === 0}
          onClick={() => {
            onSelectIds(new Set(builtinGeneralIds));
            resetPreview();
          }}
        >
          内置对话/代码/视觉/意图（{builtinGeneralIds.length}）
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={allBuiltinIds.length === 0}
          onClick={() => {
            onSelectIds(new Set(allBuiltinIds));
            resetPreview();
          }}
        >
          全部内置服务（{allBuiltinIds.length}）
        </Button>
        {selectedItems.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onSelectIds(new Set());
              resetPreview();
            }}
          >
            清空勾选
          </Button>
        ) : null}
      </div>

      {selectedItems.length > 0 ? (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: GAP.normal }}>
          {selectedItems.slice(0, 8).map((item) => (
            <Chip key={item.id} label={item.publicId} color="var(--text-secondary)" bg="var(--bg-elevated)" />
          ))}
          {selectedItems.length > 8 ? (
            <Chip label={`+${selectedItems.length - 8} 项`} color="var(--text-muted)" bg="var(--bg-elevated)" />
          ) : null}
        </div>
      ) : null}

      <FormGrid>
        <label style={FIELD_LABEL}>
          <span>上游类型</span>
          <select
            aria-label="替换目标上游类型"
            value={targetKind}
            onChange={(event) => {
              setTargetKind(event.target.value as 'model' | 'exchange');
              setTargetId('');
              resetPreview();
            }}
            style={FIELD_INPUT}
          >
            <option value="model">Provider 模型</option>
            <option value="exchange">转接上游（Exchange）</option>
          </select>
        </label>
        <label style={FIELD_LABEL}>
          <span>新对照上游模型</span>
          <select
            aria-label="新对照上游模型"
            value={targetId}
            onChange={(event) => {
              setTargetId(event.target.value);
              resetPreview();
            }}
            style={FIELD_INPUT}
          >
            <option value="">请选择目标型号</option>
            {targetOptions.map((option) => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
          </select>
        </label>
        <label style={FIELD_LABEL}>
          <span>覆盖上游标识（可选）</span>
          <input
            aria-label="覆盖上游标识"
            value={upstreamModelId}
            placeholder="留空沿用所选型号原名"
            onChange={(event) => {
              setUpstreamModelId(event.target.value);
              resetPreview();
            }}
            style={FIELD_INPUT}
          />
        </label>
      </FormGrid>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: GAP.normal, flexWrap: 'wrap', marginTop: GAP.normal }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={disablePreviousOfferings}
            onChange={(event) => {
              setDisablePreviousOfferings(event.target.checked);
              resetPreview();
            }}
          />
          <span>停用旧线路（新型号成为唯一主力；取消勾选仅在 priority 策略下保留旧线路作备）</span>
        </label>
        <div style={{ display: 'flex', alignItems: 'center', gap: GAP.tight }}>
          <Button size="sm" disabled={busy !== null || selectedItems.length === 0 || !targetId} onClick={() => void runPreview()}>
            {busy === 'preview' ? '预览中…' : '预览替换影响'}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy !== null || !preview || preview.plannedCount === 0}
            onClick={() => void runApply()}
          >
            {busy === 'apply' ? '替换中…' : `确认一键替换（${preview?.plannedCount ?? 0}）`}
          </Button>
        </div>
      </div>

      {error ? <div style={{ marginTop: GAP.normal }}><InlineAlert tone="error">{error}</InlineAlert></div> : null}

      {displayedOutcome ? (
        <div style={{ ...INSET_BLOCK, marginTop: GAP.normal, display: 'flex', flexDirection: 'column', gap: GAP.tight }} data-testid="batch-replace-preview">
          <div style={{ display: 'flex', alignItems: 'center', gap: GAP.normal, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 'var(--fs-secondary)' }}>
              {displayedOutcome.dryRun
                ? `预览结果：${displayedOutcome.plannedCount} 项待替换，${displayedOutcome.unchangedCount} 项已是目标，${displayedOutcome.skippedCount} 项跳过`
                : `执行结果：已替换 ${displayedOutcome.replacedCount} 项，失败 ${displayedOutcome.failedCount} 项，跳过 ${displayedOutcome.skippedCount} 项`}
            </strong>
            <span style={HINT_TEXT}>
              目标：{displayedOutcome.targetProviderName ? `${displayedOutcome.targetProviderName} · ` : ''}{displayedOutcome.targetUpstreamModel || displayedOutcome.targetLabel}
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {displayedOutcome.items.map((item) => {
              const unchangedOrSkipped = item.status === 'skipped' || item.status === 'failed' || item.status === 'unchanged';
              const statusLabel = item.status === 'skipped'
                ? '已跳过'
                : item.status === 'failed'
                  ? '失败'
                  : item.status === 'unchanged'
                    ? '已是目标'
                    : item.status === 'replaced'
                      ? '已替换'
                      : '待替换';
              const statusColor = item.status === 'failed'
                ? 'var(--err)'
                : item.status === 'skipped'
                  ? 'var(--warn)'
                  : item.status === 'unchanged'
                    ? 'var(--text-secondary)'
                    : 'var(--ok)';
              const statusBg = item.status === 'failed'
                ? 'var(--err-bg)'
                : item.status === 'skipped'
                  ? 'var(--warn-bg)'
                  : item.status === 'unchanged'
                    ? 'var(--bg-elevated)'
                    : 'var(--ok-bg)';
              return (
                <div
                  key={item.logicalModelId}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(160px, 1.4fr) minmax(200px, 2fr) auto',
                    gap: GAP.normal,
                    alignItems: 'center',
                    padding: '6px 8px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 'var(--fs-caption)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.name}</div>
                    <div style={{ ...MONO_META, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.publicId}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                    <span style={{ ...MONO_META, color: 'var(--text-secondary)' }}>{item.previousUpstreamModel || '未绑定'}</span>
                    <ArrowRight size={13} aria-hidden />
                    <span style={{ ...MONO_META, color: unchangedOrSkipped ? 'var(--text-muted)' : 'var(--accent)' }}>
                      {item.status === 'skipped' || item.status === 'failed'
                        ? '保持不变'
                        : (item.targetUpstreamModel || displayedOutcome.targetUpstreamModel)}
                    </span>
                    {item.boundCallerCount > 0 ? (
                      <span style={HINT_TEXT}>· {item.boundCallerCount} 个指定调用方</span>
                    ) : null}
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <Chip label={statusLabel} color={statusColor} bg={statusBg} title={item.reason || undefined} />
                    {item.reason && (item.status === 'skipped' || item.status === 'failed' || item.status === 'unchanged') ? (
                      <div style={{ color: item.status === 'failed' ? 'var(--err)' : item.status === 'unchanged' ? 'var(--text-muted)' : 'var(--warn)', marginTop: 2 }}>{item.reason}</div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </Card>
  );
}
