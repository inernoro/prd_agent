import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, CheckCircle2, Layers, Plus, ShieldCheck, Sliders, Trash2 } from 'lucide-react';
import {
  createModelOffering,
  deleteModelOffering,
  getGatewayAppCallers,
  getPocketGroups,
  updateLogicalModel,
  updateModelOffering,
} from '@/lib/api';
import type {
  GatewayAppCaller,
  LogicalModelItem,
  ModelItem,
  ModelOfferingItem,
  PlatformItem,
  PocketGroupItem,
  PoolRoutingStrategy,
} from '@/lib/types';
import { Button, Chip } from '@/components/ui';
import { resolveRouteBadgeClass } from '@/lib/lifecycleApi';
import { SmartDeleteDialog } from '@/components/a3/SmartDeleteDialog';
import './SmartDeleteDialog.css';
import { GAP, INSET_BLOCK } from '@/lib/surface';
import { FIELD_INPUT } from '@/lib/typography';

export const POOL_STRATEGY_CARDS: Array<{
  id: PoolRoutingStrategy;
  title: string;
  shortLabel: string;
  desc: string;
}> = [
  {
    id: 'weighted',
    title: '权重负载均衡',
    shortLabel: '权重负载均衡',
    desc: '实时滑块分流多上游；滑到 0% 即设为池内宕机兜底位（平时 0 流量，正权重全挂自动 100% 接管）',
  },
  {
    id: 'priority',
    title: '主备顺位容灾',
    shortLabel: '主备切换',
    desc: '平时固定走第 1 顺位保缓存；一键上下移调序，故障或全口袋耗尽自动顺延第 2、3 顺位',
  },
  {
    id: 'round_robin',
    title: '均匀轮询 (1:1)',
    shortLabel: '均匀轮询',
    desc: '池内所有健康上游 1:1 均匀轮转分摊并发额度，免填任何权重或顺位数字',
  },
  {
    id: 'least_latency',
    title: '最低延迟优先',
    shortLabel: '最低延迟优先',
    desc: '按近期实测平均响应耗时自动优选最快上游，慢节点降级后自动切走',
  },
];

export function formatStrategyLabel(strategy?: string | null): string {
  const found = POOL_STRATEGY_CARDS.find((c) => c.id === strategy);
  return found ? found.shortLabel : '主备切换';
}

export function FlatPoolWorkbench({
  logical,
  models,
  platforms,
  canWrite,
  busy,
  onChangeStrategy,
  onRefreshRoutes,
  onLogicalUpdated,
  onOkNotice,
  onFailNotice,
}: {
  logical: LogicalModelItem;
  models: ModelItem[];
  platforms: PlatformItem[];
  canWrite: boolean;
  busy: string | null;
  onChangeStrategy: (strategy: PoolRoutingStrategy) => Promise<void> | void;
  onRefreshRoutes: () => Promise<boolean>;
  onLogicalUpdated: (updated: LogicalModelItem, claimedCodes?: string[]) => void;
  onOkNotice: (msg: string) => void;
  onFailNotice: (msg: string) => void;
}) {
  const [deleteTarget, setDeleteTarget] = useState<ModelOfferingItem | null>(null);
  const [pocketGroups, setPocketGroups] = useState<PocketGroupItem[]>([]);
  const [callers, setCallers] = useState<GatewayAppCaller[]>([]);
  const [weightDrafts, setWeightDrafts] = useState<Record<string, number>>({});
  const [localBusy, setLocalBusy] = useState<string | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchQuery, setBatchQuery] = useState('');
  const [batchPicked, setBatchPicked] = useState<Set<string>>(() => new Set());
  const [callerPickerOpen, setCallerPickerOpen] = useState(false);
  const [callerPicked, setCallerPicked] = useState<Set<string>>(() => new Set(logical.defaultForAppCallerCodes));

  useEffect(() => {
    const next: Record<string, number> = {};
    for (const off of logical.offerings) next[off.id] = off.weight ?? 100;
    setWeightDrafts(next);
    setCallerPicked(new Set(logical.defaultForAppCallerCodes));
  }, [logical]);

  useEffect(() => {
    let alive = true;
    getPocketGroups().then((res) => {
      if (alive && res.success && Array.isArray(res.data?.items)) setPocketGroups(res.data.items);
    }).catch(() => {});
    getGatewayAppCallers({ page: 1, pageSize: 100, requestType: logical.modelType }).then((res) => {
      if (alive && res.success && Array.isArray(res.data?.items)) setCallers(res.data.items);
    }).catch(() => {});
    return () => { alive = false; };
  }, [logical.modelType]);

  const modelById = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const platformById = useMemo(() => new Map(platforms.map((p) => [p.id, p])), [platforms]);

  const orderedOfferings = useMemo(
    () => [...logical.offerings].sort(
      (a, b) => logical.routingStrategy === 'priority'
        ? a.priority - b.priority || a.id.localeCompare(b.id)
        : (a.queuePosition || 999) - (b.queuePosition || 999) || a.priority - b.priority || a.id.localeCompare(b.id),
    ),
    [logical.offerings, logical.routingStrategy],
  );

  // 计算实时权重百分比（与 GatewayRouteSelection.WeightShare 一致：存在正权重时 0 为 0% 宕机兜底位）
  const weightPercentages = useMemo(() => {
    const active = orderedOfferings.filter((o) => o.enabled && o.targetUsable !== false && o.healthStatus !== 2);
    if (active.length === 0) return new Map<string, number>();
    const bestTier = Math.min(...active.map((o) => (o.healthStatus === 0 ? 0 : 1)));
    const head = active.filter((o) => (o.healthStatus === 0 ? 0 : 1) === bestTier);
    const hasPos = head.some((o) => (weightDrafts[o.id] ?? o.weight) > 0);
    const hasZero = head.some((o) => (weightDrafts[o.id] ?? o.weight) === 0);
    const shareGroup = hasPos && hasZero
      ? head.filter((o) => (weightDrafts[o.id] ?? o.weight) > 0)
      : head;
    const total = shareGroup.reduce((sum, o) => sum + Math.max(1, weightDrafts[o.id] ?? o.weight), 0);
    const pct = new Map<string, number>();
    for (const o of head) {
      const w = weightDrafts[o.id] ?? o.weight;
      if (hasPos && hasZero && w === 0) pct.set(o.id, 0);
      else pct.set(o.id, total > 0 ? Math.round((Math.max(1, w) * 1000) / total) / 10 : 0);
    }
    return pct;
  }, [orderedOfferings, weightDrafts]);

  function resolvePocketLabel(offering: ModelOfferingItem): string | null {
    if (offering.targetKind !== 'model') return null;
    const m = modelById.get(offering.targetId);
    if (!m) return null;
    if (m.pocketGroupId) {
      const g = pocketGroups.find((x) => x.id === m.pocketGroupId);
      if (g) return `${g.name}（${g.pockets.length}口袋·当前#${g.activePocketSlot ?? '空'}）`;
    }
    if (m.hasKey) return '模型专属密钥';
    const def = pocketGroups.find((x) => x.platformId === m.platformId && x.isDefault);
    if (def) return `${def.name}（${def.pockets.length}口袋·当前#${def.activePocketSlot ?? '空'}）`;
    return '供应方单密钥';
  }

  async function saveRouteWeight(offering: ModelOfferingItem, nextWeight: number) {
    setLocalBusy(`weight:${offering.id}`);
    const res = await updateModelOffering(logical.id, offering.id, {
      priority: offering.priority,
      weight: nextWeight,
      upstreamModelId: offering.upstreamModelId || undefined,
      protocol: offering.protocol || undefined,
      endpointPath: offering.endpointPath || undefined,
      maxConcurrency: offering.maxConcurrency ?? 0,
      rateLimitPerMinute: offering.rateLimitPerMinute ?? 0,
      notes: offering.notes || undefined,
    });
    if (!res.success) {
      setLocalBusy(null);
      onFailNotice(res.error?.message || '更新权重失败');
      return;
    }
    await onRefreshRoutes();
    setLocalBusy(null);
    onOkNotice(nextWeight === 0
      ? `已将「${offering.providerName || offering.targetName}」设为 0% 池内宕机兜底位（平时 0 流量，主力全挂自动接管）`
      : `已更新「${offering.providerName || offering.targetName}」权重为 ${nextWeight}`);
  }

  async function movePriority(index: number, delta: -1 | 1) {
    const prioritySorted = [...logical.offerings].sort(
      (a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
    );
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= prioritySorted.length) return;
    setLocalBusy('reorder');
    const reordered = [...prioritySorted];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIdx, 0, moved);
    for (let i = 0; i < reordered.length; i++) {
      const off = reordered[i];
      const desiredPriority = (i + 1) * 10;
      if (off.priority !== desiredPriority) {
        const res = await updateModelOffering(logical.id, off.id, {
          priority: desiredPriority,
          weight: off.weight,
          upstreamModelId: off.upstreamModelId || undefined,
          protocol: off.protocol || undefined,
          endpointPath: off.endpointPath || undefined,
          maxConcurrency: off.maxConcurrency ?? 0,
          rateLimitPerMinute: off.rateLimitPerMinute ?? 0,
          notes: off.notes || undefined,
        });
        if (!res.success) {
          setLocalBusy(null);
          onFailNotice(res.error?.message || '调整顺位失败');
          return;
        }
      }
    }
    await onRefreshRoutes();
    setLocalBusy(null);
    onOkNotice(`已调整「${moved.providerName || moved.targetName}」顺位至第 ${targetIdx + 1} 位`);
  }

  function quickRemoveRoute(offering: ModelOfferingItem) {
    setDeleteTarget(offering);
  }

  const existingModelTargetIds = useMemo(
    () => new Set(logical.offerings.filter((o) => o.targetKind === 'model').map((o) => o.targetId)),
    [logical.offerings],
  );

  const addableModels = useMemo(() => {
    const kw = batchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (existingModelTargetIds.has(m.id)) return false;
      const pName = platformById.get(m.platformId || '')?.name || '';
      if (!kw) return true;
      return `${pName} ${m.modelName} ${m.name}`.toLowerCase().includes(kw);
    });
  }, [models, existingModelTargetIds, batchQuery, platformById]);

  async function handleBatchBindModels() {
    if (batchPicked.size === 0) return;
    setLocalBusy('batch-bind');
    let added = 0;
    let basePriority = orderedOfferings.length * 10 + 10;
    for (const modelId of batchPicked) {
      const m = modelById.get(modelId);
      if (!m) continue;
      const res = await createModelOffering(logical.id, {
        targetKind: 'model',
        targetId: m.id,
        upstreamModelId: m.modelName,
        priority: basePriority,
        weight: 50,
      });
      if (res.success) {
        added++;
        basePriority += 10;
      }
    }
    await onRefreshRoutes();
    setLocalBusy(null);
    setBatchPicked(new Set());
    setBatchOpen(false);
    if (added > 0) onOkNotice(`已批量将 ${added} 个上游模型加入「${logical.name}」`);
    else onFailNotice('批量入池未成功，请核对所选模型能力与用途是否兼容');
  }

  async function handleSaveCallers() {
    const codes = Array.from(callerPicked);
    setLocalBusy('save-callers');
    const mergedAllow = logical.allowedAppCallerCodes.length > 0
      ? Array.from(new Set([...logical.allowedAppCallerCodes, ...codes]))
      : [];
    const res = await updateLogicalModel(logical.id, {
      defaultForAppCallerCodes: codes,
      ...(mergedAllow.length > 0 ? { allowedAppCallerCodes: mergedAllow } : {}),
    });
    setLocalBusy(null);
    if (!res.success) {
      onFailNotice(res.error?.message || '绑定业务调用方失败');
      return;
    }
    setCallerPickerOpen(false);
    onLogicalUpdated(res.data, codes);
    onOkNotice(codes.length > 0
      ? `已将 ${codes.length} 个业务调用方直接对接至模型池「${logical.name}」（调用端零改代码）`
      : `已清空「${logical.name}」认领的专属调用方`);
  }

  const anyBusy = Boolean(busy) || Boolean(localBusy);

  return (
    <div
      data-testid="flat-pool-workbench"
      style={{
        ...INSET_BLOCK,
        display: 'flex',
        flexDirection: 'column',
        gap: GAP.section,
        border: '1px solid var(--border-subtle)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: GAP.normal, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <ShieldCheck size={16} style={{ color: 'var(--ok)' }} />
          <strong style={{ fontSize: 'var(--fs-body)' }}>扁平模型池控制台 · 对调用方完全无感</strong>
          <Chip label={`model="${logical.publicId}"`} color="var(--accent)" bg="var(--accent-soft)" />
        </div>
        {canWrite ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button size="sm" variant="ghost" onClick={() => setCallerPickerOpen((v) => !v)}>
              对接调用方 ({logical.defaultForAppCallerCodes.length})
            </Button>
            <Button size="sm" variant="primary" onClick={() => setBatchOpen((v) => !v)}>
              <Plus size={13} />
              {batchOpen ? '收起批量入池' : '批量勾选模型入池'}
            </Button>
          </div>
        ) : null}
      </div>

      {/* 四种调度策略一键切换卡片 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: 8 }}>
        {POOL_STRATEGY_CARDS.map((card) => {
          const active = logical.routingStrategy === card.id;
          return (
            <button
              key={card.id}
              type="button"
              disabled={!canWrite || anyBusy}
              aria-pressed={active}
              data-testid={`pool-strategy-${card.id}`}
              onClick={() => { if (!active) void onChangeStrategy(card.id); }}
              style={{
                textAlign: 'left',
                padding: '10px 12px',
                borderRadius: 'var(--radius-sm)',
                border: active ? '1px solid var(--accent)' : '1px solid var(--border-subtle)',
                background: active ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
                cursor: canWrite && !anyBusy ? 'pointer' : 'default',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <strong style={{ fontSize: 'var(--fs-secondary)' }}>{card.title}</strong>
                {active ? <CheckCircle2 size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} /> : null}
              </span>
              <span style={{ fontSize: 'var(--fs-secondary)', color: 'var(--text-secondary)' }}>{card.desc}</span>
            </button>
          );
        })}
      </div>

      {/* 可视化勾选业务调用方 1:1 绑池 */}
      {callerPickerOpen && canWrite ? (
        <div style={{ ...INSET_BLOCK, background: 'var(--bg-base)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <strong style={{ fontSize: 'var(--fs-secondary)' }}>
            勾选要直接对接此模型池的业务调用方（同用途 {logical.modelType} · 无需手敲代码串）
          </strong>
          {callers.length === 0 ? (
            <span style={{ fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>
              当前用途下暂无已发现的业务调用方，也可在「模型配置 → 指定调用方」手动输入。
            </span>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 6, maxHeight: 180, overflowY: 'auto' }}>
              {callers.map((c) => {
                const checked = callerPicked.has(c.appCallerCode);
                return (
                  <label
                    key={`${c.appCallerCode}:${c.requestType}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 8px',
                      borderRadius: 'var(--radius-sm)',
                      background: checked ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                      fontSize: 'var(--fs-secondary)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => setCallerPicked((prev) => {
                        const next = new Set(prev);
                        if (next.has(c.appCallerCode)) next.delete(c.appCallerCode);
                        else next.add(c.appCallerCode);
                        return next;
                      })}
                    />
                    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      <strong>{c.title || c.clientCode || c.appCallerCode}</strong>
                      <code style={{ display: 'block', fontSize: 'var(--fs-caption)', color: 'var(--text-muted)' }}>{c.appCallerCode}</code>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <Button size="sm" variant="primary" disabled={anyBusy} onClick={() => void handleSaveCallers()}>
              保存调用方对接
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCallerPickerOpen(false)}>取消</Button>
          </div>
        </div>
      ) : null}

      {/* 批量多选上游模型入池 */}
      {batchOpen && canWrite ? (
        <div style={{ ...INSET_BLOCK, background: 'var(--bg-base)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 'var(--fs-secondary)' }}>多选不同上游的模型一次拉入本池</strong>
            <input
              type="search"
              value={batchQuery}
              onChange={(e) => setBatchQuery(e.target.value)}
              placeholder="筛选上游或模型名"
              style={{ ...FIELD_INPUT, width: 220, height: 32 }}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
            {addableModels.length === 0 ? (
              <span style={{ fontSize: 'var(--fs-secondary)', color: 'var(--text-muted)' }}>没有更多可加入的已登记上游模型</span>
            ) : (
              addableModels.slice(0, 60).map((m) => {
                const pName = platformById.get(m.platformId || '')?.name || '上游';
                const checked = batchPicked.has(m.id);
                return (
                  <label
                    key={m.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 8px',
                      borderRadius: 'var(--radius-sm)',
                      background: checked ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                      fontSize: 'var(--fs-secondary)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => setBatchPicked((prev) => {
                        const next = new Set(prev);
                        if (next.has(m.id)) next.delete(m.id);
                        else next.add(m.id);
                        return next;
                      })}
                    />
                    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      <strong>{pName}</strong> · <code>{m.modelName}</code>
                    </span>
                  </label>
                );
              })
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Button size="sm" variant="primary" disabled={anyBusy || batchPicked.size === 0} onClick={() => void handleBatchBindModels()}>
              加入所选 {batchPicked.size} 个模型
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setBatchOpen(false)}>取消</Button>
          </div>
        </div>
      ) : null}

      {/* 池内线路快捷调权 / 一键上下移 / 一键移除 */}
      {orderedOfferings.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {orderedOfferings.map((off, idx) => {
            const w = weightDrafts[off.id] ?? off.weight;
            const pct = weightPercentages.get(off.id);
            const isZeroStandby = logical.routingStrategy === 'weighted' && w === 0 && pct === 0;
            const pocketText = resolvePocketLabel(off);
            return (
              <div
                key={`quick-${off.id}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '8px 10px',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--bg-base)',
                  border: '1px solid var(--border-subtle)',
                  flexWrap: 'wrap',
                  fontSize: 'var(--fs-secondary)',
                }}
              >
                <span
                  className={resolveRouteBadgeClass(
                    !off.enabled
                      ? 'disabled'
                      : off.targetUsable === false
                        ? 'blocked'
                        : off.healthStatus === 2
                          ? 'down'
                          : idx === 0
                            ? 'live'
                            : 'standby',
                    isZeroStandby,
                  )}
                >
                  {!off.enabled
                    ? '已停用'
                    : isZeroStandby
                      ? '0% 兜底待命'
                      : logical.routingStrategy === 'weighted' && pct != null
                        ? `${pct}% 流量`
                        : logical.routingStrategy === 'round_robin'
                          ? '均分轮询'
                          : logical.routingStrategy === 'least_latency'
                            ? (off.avgLatencyMs ? `${off.avgLatencyMs}ms` : '待测速')
                            : `顺位 #${idx + 1}`}
                </span>
                <span style={{ minWidth: 160, flex: '1 1 180px' }}>
                  <strong>{off.providerName || off.targetName}</strong> · <code>{off.upstreamModelId || off.targetName}</code>
                  {pocketText ? (
                    <span style={{ display: 'block', color: 'var(--text-muted)', fontSize: 'var(--fs-secondary)' }}>
                      <Layers size={12} style={{ verticalAlign: -1, marginRight: 4 }} />
                      接力源：{pocketText}
                    </span>
                  ) : null}
                </span>

                {logical.routingStrategy === 'weighted' && canWrite ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <Sliders size={13} style={{ color: 'var(--text-muted)' }} />
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      aria-label={`${off.providerName || off.targetName} 权重滑块`}
                      value={Math.min(100, Math.max(0, w))}
                      disabled={anyBusy}
                      onChange={(e) => setWeightDrafts((prev) => ({ ...prev, [off.id]: Number(e.target.value) }))}
                    />
                    <span style={{ minWidth: 42, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                      {w === 0 ? '0(兜底)' : w}
                    </span>
                    {w !== off.weight ? (
                      <Button size="sm" variant="primary" disabled={anyBusy} onClick={() => void saveRouteWeight(off, w)}>
                        应用
                      </Button>
                    ) : null}
                  </span>
                ) : null}

                {logical.routingStrategy === 'priority' && canWrite && orderedOfferings.length > 1 ? (
                  <span style={{ display: 'inline-flex', gap: 4 }}>
                    <Button size="sm" variant="ghost" disabled={anyBusy || idx === 0} title="上移顺位" onClick={() => void movePriority(idx, -1)}>
                      <ArrowUp size={13} />上移
                    </Button>
                    <Button size="sm" variant="ghost" disabled={anyBusy || idx === orderedOfferings.length - 1} title="下移顺位" onClick={() => void movePriority(idx, 1)}>
                      <ArrowDown size={13} />下移
                    </Button>
                  </span>
                ) : null}

                {canWrite ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={anyBusy}
                    title="免输 32 位 ID，自动停用并从本池移除"
                    onClick={() => void quickRemoveRoute(off)}
                  >
                    <Trash2 size={13} />快速移除
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {deleteTarget ? (
        <SmartDeleteDialog
          entityType="offering"
          entityId={deleteTarget.id}
          fallbackName={deleteTarget.upstreamModelId || deleteTarget.targetName}
          onClose={() => setDeleteTarget(null)}
          onDirectDelete={async () => {
            const del = await deleteModelOffering(logical.id, deleteTarget.id);
            if (!del.success) {
              onFailNotice(del.error?.message || '移除线路失败');
              return false;
            }
            return true;
          }}
          onDeleted={async () => {
            const name = deleteTarget.upstreamModelId || deleteTarget.targetName;
            setDeleteTarget(null);
            await onRefreshRoutes();
            onOkNotice(`已从「${logical.name}」一键移除线路 ${name}`);
          }}
        />
      ) : null}
    </div>
  );
}
