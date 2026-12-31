import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  applyCleanupDisabled,
  applyPinnedModelSync,
  formatRelativeTimeZh,
  previewCleanupDisabled,
  previewDelete,
  previewPinnedModelSync,
  unbindAndDelete,
  type CleanupDisabledPreview,
  type CleanupDisabledResult,
  type CleanupDisabledScope,
  type DeletePreviewResult,
  type LifecycleEntityType,
  type PinnedSyncApplyResult,
  type PinnedSyncPreview,
  type UnbindAndDeleteResult,
} from '@/lib/lifecycleApi';
import { Button } from '@/components/ui';
import './SmartDeleteDialog.css';

// ── 1) 全系统智能删除弹窗（先预检 -> 无阻断直删 / 有阻断一键解绑并删除）──────

export function SmartDeleteDialog({
  entityType,
  entityId,
  fallbackName,
  onClose,
  onDirectDelete,
  onDeleted,
}: {
  entityType: LifecycleEntityType;
  entityId: string;
  fallbackName?: string;
  onClose: () => void;
  /** 无阻断项时可复用页面既有的标准删除 API（保留原有状态更新与契约）。 */
  onDirectDelete?: () => Promise<boolean>;
  onDeleted: (result: UnbindAndDeleteResult) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<DeletePreviewResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [replacementId, setReplacementId] = useState('');
  const [busy, setBusy] = useState(false);

  const loadPreview = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    const res = await previewDelete(entityType, entityId);
    setLoading(false);
    if (!res.success) {
      setLoadError(res.error?.message || '删除阻断检查失败，请稍后重试');
      return;
    }
    setPreview(res.data);
  }, [entityType, entityId]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const needsReplacementOption = useMemo(
    () => Boolean(preview?.blockers.some((b) => b.requiresReplacement) && preview.replacementCandidates.length > 0),
    [preview],
  );

  async function handleConfirm() {
    if (!preview || busy || preview.hardBlocked) return;
    setBusy(true);
    setActionError(null);
    try {
      if (preview.canDirectDelete && onDirectDelete) {
        const ok = await onDirectDelete();
        if (ok) {
          onDeleted({
            deleted: true,
            entityType,
            id: entityId,
            detachedSummary: [],
          });
        }
        return;
      }

      const res = await unbindAndDelete({
        entityType,
        id: entityId,
        replacementLogicalModelId: replacementId || undefined,
        detachAll: true,
        forceDisable: true,
      });
      if (!res.success) {
        setActionError(res.error?.message || '一键解绑并删除失败，请刷新后重试');
        return;
      }
      onDeleted(res.data);
    } finally {
      setBusy(false);
    }
  }

  const title = preview ? `删除「${preview.name}」` : `删除「${fallbackName || entityId}」`;

  return (
    <div
      className="lg-lc-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div className="lg-lc-dialog" data-testid="smart-delete-dialog">
        <div className="lg-lc-handle" aria-hidden />
        <div className="lg-lc-head">
          <div className="lg-lc-title-wrap">
            <h2 className="lg-lc-title">{title}</h2>
            <p className="lg-lc-sub a3-mono">{preview?.subtitle || entityId}</p>
          </div>
          <button type="button" className="lg-lc-close" aria-label="关闭" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="lg-lc-body">
          {loading ? (
            <div className="lg-lc-status">
              <Loader2 size={15} className="lg-lc-spin" />
              <span>正在检查全部引用与在途任务...</span>
            </div>
          ) : loadError ? (
            <div className="lg-lc-status is-err">
              <AlertTriangle size={15} />
              <span>{loadError}</span>
            </div>
          ) : preview ? (
            <>
              {preview.canDirectDelete ? (
                <div className="lg-lc-status is-ok">
                  <CheckCircle2 size={15} />
                  <span>未检测到外部引用或运行中任务，确认后可直接删除（操作不可撤销）。</span>
                </div>
              ) : preview.hardBlocked ? (
                <div className="lg-lc-status is-err">
                  <ShieldAlert size={15} />
                  <span>检测到运行中的在途长任务，暂不允许自动强删，请等待任务结束或取消后再试。</span>
                </div>
              ) : (
                <div className="lg-lc-status is-warn">
                  <AlertTriangle size={15} />
                  <span>存在 {preview.blockers.length} 类关联引用，无需手动跳转，点击下方「一键解绑并删除」即可一次完成。</span>
                </div>
              )}

              {preview.blockers.length > 0 ? (
                <div className="lg-lc-list">
                  {preview.blockers.map((b) => (
                    <div key={b.code} className="lg-lc-item">
                      <div className="lg-lc-item-top">
                        <strong>{b.title}</strong>
                        <span className="a3-tag is-muted a3-num">{b.count} 项</span>
                        <span className={b.hardBlocked ? 'a3-tag is-err' : b.requiresReplacement ? 'a3-tag is-acc' : 'a3-tag is-ok'}>
                          {b.hardBlocked ? '在途任务保护' : b.requiresReplacement ? '可迁移或清空' : '可一键解绑'}
                        </span>
                      </div>
                      {b.items.length > 0 ? (
                        <span className="lg-lc-item-meta">
                          {b.items.slice(0, 8).join('、')}{b.items.length > 8 ? ' 等' : ''}
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}

              {needsReplacementOption && preview && !preview.hardBlocked ? (
                <div className="lg-lc-field">
                  <label htmlFor="lg-smart-delete-replacement">顺便将流量迁移到哪个公开模型（可选）</label>
                  <select
                    id="lg-smart-delete-replacement"
                    className="lg-lc-select"
                    value={replacementId}
                    disabled={busy}
                    onChange={(e) => setReplacementId(e.target.value)}
                  >
                    <option value="">不迁移，直接清空默认身份与调用方认领</option>
                    {preview.replacementCandidates.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}（{c.publicId}）
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              {actionError ? (
                <div className="lg-lc-status is-err">
                  <AlertTriangle size={15} />
                  <span>{actionError}</span>
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="lg-lc-foot">
          <span className="lg-lc-foot-note">全程写入操作审计，删除后不可恢复</span>
          {loadError ? (
            <Button size="sm" onClick={() => void loadPreview()}>
              <RefreshCw size={13} />重试检查
            </Button>
          ) : null}
          <Button size="sm" disabled={busy} onClick={onClose}>取消</Button>
          {preview && !loadError && !loading ? (
            <Button
              size="sm"
              variant="primary"
              disabled={busy || preview.hardBlocked}
              onClick={() => void handleConfirm()}
            >
              {busy ? <Loader2 size={13} className="lg-lc-spin" /> : <Trash2 size={13} />}
              {busy
                ? '正在处理...'
                : preview.canDirectDelete
                  ? '确认删除'
                  : '一键解绑并删除'}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ── 2) 批量清理已停用线路 / 物理型号弹窗 ─────────────────────────────────

export function CleanupDisabledDialog({
  scope,
  onClose,
  onCleaned,
}: {
  scope: CleanupDisabledScope;
  onClose: () => void;
  onCleaned: (result: CleanupDisabledResult) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<CleanupDisabledPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pickedOfferings, setPickedOfferings] = useState<Set<string>>(() => new Set());
  const [pickedModels, setPickedModels] = useState<Set<string>>(() => new Set());
  const [includeAllDisabled, setIncludeAllDisabled] = useState(false);
  const [unbindReferencedModels, setUnbindReferencedModels] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await previewCleanupDisabled(scope);
    setLoading(false);
    if (!res.success) {
      setError(res.error?.message || '读取已停用清单失败');
      return;
    }
    setData(res.data);
    setPickedOfferings(new Set(res.data.offerings.filter((o) => o.safe).map((o) => o.offeringId)));
    setPickedModels(new Set(res.data.models.filter((m) => m.safe).map((m) => m.modelId)));
  }, [scope]);

  useEffect(() => {
    void load();
  }, [load]);

  const totalPicked = pickedOfferings.size + pickedModels.size;

  async function handleCleanup() {
    if (busy || totalPicked === 0) return;
    setBusy(true);
    setError(null);
    const res = await applyCleanupDisabled({
      scope,
      offeringIds: Array.from(pickedOfferings),
      modelIds: Array.from(pickedModels),
      includeAllDisabled,
      unbindReferencedModels,
    });
    setBusy(false);
    if (!res.success) {
      setError(res.error?.message || '清理失败，请重试');
      return;
    }
    onCleaned(res.data);
  }

  return (
    <div
      className="lg-lc-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="清理已停用项"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div className="lg-lc-dialog is-wide" data-testid="cleanup-disabled-dialog">
        <div className="lg-lc-handle" aria-hidden />
        <div className="lg-lc-head">
          <div className="lg-lc-title-wrap">
            <h2 className="lg-lc-title">清理已停用{scope === 'offerings' ? '线路' : scope === 'models' ? '物理型号' : '线路与型号'}</h2>
            <p className="lg-lc-sub">
              {data ? `停用线路 ${data.summary.totalDisabledOfferings} 条（安全 ${data.summary.safeOfferingCount}） · 停用型号 ${data.summary.totalDisabledModels} 个（无引用 ${data.summary.unreferencedModelCount}）` : '正在扫描当前租户停用项'}
            </p>
          </div>
          <button type="button" className="lg-lc-close" aria-label="关闭" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="lg-lc-body">
          {loading ? (
            <div className="lg-lc-status"><Loader2 size={15} className="lg-lc-spin" /><span>正在扫描已停用项与引用关系...</span></div>
          ) : error ? (
            <div className="lg-lc-status is-err"><AlertTriangle size={15} /><span>{error}</span></div>
          ) : data ? (
            <>
              <div className="lg-lc-toggles">
                {scope !== 'models' ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={includeAllDisabled}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setIncludeAllDisabled(checked);
                        setPickedOfferings(new Set(
                          data.offerings
                            .filter((o) => !o.hasInFlightJobs && (checked || o.safe))
                            .map((o) => o.offeringId),
                        ));
                      }}
                    />
                    含全部已停用线路（即使暂无备用）
                  </label>
                ) : null}
                {scope !== 'offerings' ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={unbindReferencedModels}
                      onChange={(e) => setUnbindReferencedModels(e.target.checked)}
                    />
                    自动解绑线路与池成员引用
                  </label>
                ) : null}
              </div>

              {data.offerings.length === 0 && data.models.length === 0 ? (
                <div className="lg-lc-status is-ok"><CheckCircle2 size={15} /><span>当前租户没有需要清理的已停用项。</span></div>
              ) : null}

              {data.offerings.length > 0 ? (
                <>
                  <strong style={{ fontSize: 'var(--fs-secondary)' }}>已停用公开模型线路（{data.offerings.length}）</strong>
                  <div className="lg-lc-list">
                    {data.offerings.map((o) => {
                      const disabled = o.hasInFlightJobs || (!o.safe && !includeAllDisabled);
                      return (
                        <label key={o.offeringId} className="lg-lc-check-row">
                          <input
                            type="checkbox"
                            disabled={disabled}
                            checked={pickedOfferings.has(o.offeringId)}
                            onChange={() => setPickedOfferings((prev) => {
                              const next = new Set(prev);
                              if (next.has(o.offeringId)) next.delete(o.offeringId);
                              else next.add(o.offeringId);
                              return next;
                            })}
                          />
                          <span className="lg-lc-check-main">
                            <span className="lg-lc-check-head">
                              <strong>{o.logicalModelName}</strong>
                              <span className="a3-tag is-muted">已停用</span>
                              <span className={o.hasInFlightJobs ? 'a3-tag is-err' : o.safe ? 'a3-tag is-ok' : 'a3-tag is-warn'}>
                                {o.hasInFlightJobs ? '在途任务' : o.safe ? '安全可清' : '无备用'}
                              </span>
                            </span>
                            <span className="lg-lc-item-meta">{o.providerName ? `${o.providerName} · ` : ''}{o.targetName} · {o.reason}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </>
              ) : null}

              {data.models.length > 0 ? (
                <>
                  <strong style={{ fontSize: 'var(--fs-secondary)' }}>已停用物理型号（{data.models.length}）</strong>
                  <div className="lg-lc-list">
                    {data.models.map((m) => {
                      const disabled = m.hasInFlightJobs || (!m.unreferenced && !unbindReferencedModels);
                      return (
                        <label key={m.modelId} className="lg-lc-check-row">
                          <input
                            type="checkbox"
                            disabled={disabled}
                            checked={pickedModels.has(m.modelId)}
                            onChange={() => setPickedModels((prev) => {
                              const next = new Set(prev);
                              if (next.has(m.modelId)) next.delete(m.modelId);
                              else next.add(m.modelId);
                              return next;
                            })}
                          />
                          <span className="lg-lc-check-main">
                            <span className="lg-lc-check-head">
                              <strong>{m.name}</strong>
                              <span className="a3-tag is-muted">已停用</span>
                              <span className={m.hasInFlightJobs ? 'a3-tag is-err' : m.unreferenced ? 'a3-tag is-ok' : 'a3-tag is-acc'}>
                                {m.hasInFlightJobs ? '在途任务' : m.unreferenced ? '无引用' : `${m.offeringCount} 线路 / ${m.poolCount} 池`}
                              </span>
                            </span>
                            <span className="lg-lc-item-meta">{m.platformName ? `${m.platformName} · ` : ''}{m.modelName} · {m.reason}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="lg-lc-foot">
          <span className="lg-lc-foot-note">已选 {totalPicked} 项，清理记录将写入操作审计</span>
          <Button size="sm" disabled={busy} onClick={onClose}>取消</Button>
          <Button size="sm" variant="primary" disabled={busy || totalPicked === 0 || loading} onClick={() => void handleCleanup()}>
            {busy ? <Loader2 size={13} className="lg-lc-spin" /> : <Trash2 size={13} />}
            {busy ? '正在清理...' : `一键清理所选 (${totalPicked})`}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── 3) 对外原始型号自动发现与一键同步弹窗 ─────────────────────────────────

export function PinnedSyncDialog({
  initialPreview,
  onClose,
  onSynced,
}: {
  initialPreview: PinnedSyncPreview | null;
  onClose: () => void;
  onSynced: (result: PinnedSyncApplyResult) => void;
}) {
  const [loading, setLoading] = useState(!initialPreview);
  const [refreshing, setRefreshing] = useState(false);
  const [preview, setPreview] = useState<PinnedSyncPreview | null>(initialPreview);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set((initialPreview?.candidates ?? []).filter((c) => c.isFlagship).map((c) => c.key)),
  );
  const [busy, setBusy] = useState(false);

  const loadPreview = useCallback(async (refreshUpstream: boolean) => {
    if (refreshUpstream) setRefreshing(true);
    else setLoading(true);
    setError(null);
    const res = await previewPinnedModelSync(refreshUpstream);
    setLoading(false);
    setRefreshing(false);
    if (!res.success) {
      setError(res.error?.message || '拉取最新上游模型候选失败');
      return;
    }
    setPreview(res.data);
    setPicked(new Set(res.data.candidates.filter((c) => c.isFlagship).map((c) => c.key)));
  }, []);

  useEffect(() => {
    if (!initialPreview) void loadPreview(false);
  }, [initialPreview, loadPreview]);

  async function runApply(mode: 'selected' | 'flagship' | 'all') {
    if (busy || !preview) return;
    setBusy(true);
    setError(null);
    const res = await applyPinnedModelSync(
      mode === 'all'
        ? { syncAll: true }
        : mode === 'flagship'
          ? { syncAllFlagship: true }
          : { keys: Array.from(picked) },
    );
    setBusy(false);
    if (!res.success) {
      setError(res.error?.message || '同步对外原始型号失败');
      return;
    }
    onSynced(res.data);
  }

  return (
    <div
      className="lg-lc-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="同步最新上游模型到对外原始型号"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div className="lg-lc-dialog is-wide" data-testid="pinned-sync-dialog">
        <div className="lg-lc-handle" aria-hidden />
        <div className="lg-lc-head">
          <div className="lg-lc-title-wrap">
            <h2 className="lg-lc-title">最新上游模型同步</h2>
            <p className="lg-lc-sub">
              {preview
                ? `已巡检 ${preview.scannedPlatforms} 个启用供应方 · 发现 ${preview.totalCandidates} 个可加入型号（旗舰 ${preview.flagshipCount}） · 上次巡检 ${formatRelativeTimeZh(preview.lastSuccessAt || preview.lastScanAt)}`
                : '正在汇总上游最新模型'}
            </p>
          </div>
          <button type="button" className="lg-lc-close" aria-label="关闭" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="lg-lc-body">
          {loading ? (
            <div className="lg-lc-status"><Loader2 size={15} className="lg-lc-spin" /><span>正在读取上游目录缓存...</span></div>
          ) : error ? (
            <div className="lg-lc-status is-err"><AlertTriangle size={15} /><span>{error}</span></div>
          ) : preview ? (
            <>
              <div className="lg-lc-toggles" style={{ justifyContent: 'space-between' }}>
                <span style={{ fontSize: 'var(--fs-caption)', color: 'var(--text-secondary)' }}>
                  定时巡检：{preview.autoSyncEnabled ? `已开启（每 ${preview.intervalHours} 小时）` : '已关闭'}
                </span>
                <Button size="sm" variant="ghost" disabled={refreshing || busy} onClick={() => void loadPreview(true)}>
                  <RefreshCw size={13} className={refreshing ? 'lg-lc-spin' : undefined} />
                  {refreshing ? '正在联网刷新...' : '立即联网刷新上游'}
                </Button>
              </div>

              {preview.warnings.length > 0 ? (
                <div className="lg-lc-status is-warn">
                  <AlertTriangle size={15} />
                  <span>{preview.warnings.slice(0, 2).join('；')}</span>
                </div>
              ) : null}

              {preview.candidates.length === 0 ? (
                <div className="lg-lc-status is-ok"><CheckCircle2 size={15} /><span>当前全部已发现型号均已加入对外原始型号。</span></div>
              ) : (
                <div className="lg-lc-list">
                  {preview.candidates.map((c) => (
                    <label key={c.key} className="lg-lc-check-row">
                      <input
                        type="checkbox"
                        checked={picked.has(c.key)}
                        onChange={() => setPicked((prev) => {
                          const next = new Set(prev);
                          if (next.has(c.key)) next.delete(c.key);
                          else next.add(c.key);
                          return next;
                        })}
                      />
                      <span className="lg-lc-check-main">
                        <span className="lg-lc-check-head">
                          <strong>{c.modelId}</strong>
                          <span className={c.isFlagship ? 'a3-tag is-acc' : 'a3-tag is-muted'}>
                            {c.isFlagship ? '旗舰推荐' : c.modelType}
                          </span>
                          {c.hasPricing ? <span className="a3-tag is-ok">含定价</span> : null}
                        </span>
                        <span className="lg-lc-item-meta">
                          {c.platformName} · 公开标识 {c.suggestedPublicId} · {c.capabilities.join('/')} · {c.reason}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </>
          ) : null}
        </div>

        <div className="lg-lc-foot">
          <Button size="sm" disabled={busy} onClick={onClose}>关闭</Button>
          {preview && preview.flagshipCount > 0 ? (
            <Button size="sm" disabled={busy} onClick={() => void runApply('flagship')}>
              <Sparkles size={13} />一键同步旗舰 ({preview.flagshipCount})
            </Button>
          ) : null}
          <Button size="sm" variant="primary" disabled={busy || picked.size === 0} onClick={() => void runApply('selected')}>
            {busy ? <Loader2 size={13} className="lg-lc-spin" /> : null}
            {busy ? '同步中...' : `同步所选 (${picked.size})`}
          </Button>
        </div>
      </div>
    </div>
  );
}
