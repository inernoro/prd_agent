// 逻辑模型目录：应用只认一个稳定的模型标识，具体接哪个上游由它下面的 Offering 决定。
//
// 「控制台风格调性 v1.2」迁移要点（详见
// doc/rule.platform.llm-gateway.console-design-tonality.md 原则 6 / 7）：
//   - 走 PageShell / PageHeader / PageBody 骨架；页头里那句 maxWidth:760 一并删掉，
//     副标题宽度已由 .lg-page-heading p 的 --measure 统一约束，页面不再自己拍数。
//   - 创建卡此前是 padding:16，是全站第三种卡片内边距（另两种是 CARD_PADDING 14 与
//     INSET_PADDING 10）。漂移检测按「卡片内边距种类不超过基准页」判定，故归一到 CARD_BODY。
//     两处表单栅格从 repeat(auto-fit, minmax(N, 1fr)) 换成 FormGrid，宽屏下输入框不再被拉长。
//   - 提示条此前手写 var(--danger) / var(--success)：这两个 token 在 theme.css 里**从未定义**，
//     整条 color 声明因此作废，报错文字根本没变红。语义色只有 --ok / --warn / --err / --info，
//     页面级提示统一改走 ui.tsx 的 InlineAlert，chip 的启用色改 --ok。
//   - 文字预算：Provider/Endpoint/协议/密钥归属、模型池兜底、两种路由策略的算法收进
//     默认收起的 DetailsBlock 并深链教程第 18 章；字段口径收进字段旁的 HelpPopover。
//   - 元信息（publicId）走 MONO_META，不再用 --fs-micro 排成句解释。
//
// 本路由被 e2e/llmgw-layout-drift.mjs 监测：新增上游与新建模型都必须留在页面内联表单里，
// 不要改成抽屉或对话框——被测的扁平 DOM 一旦变成浮层，量到的就不是这一页的版式了。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createModelOffering,
  checkLogicalModelDeletion,
  deleteLogicalModel,
  deleteModelOffering,
  getExchangeMeta,
  getExchanges,
  getLogicalModels,
  getLogicalModelUsage,
  getModels,
  getPlatforms,
  setLogicalModelEnabled,
  setModelOfferingEnabled,
  recoverModelOffering,
  updateLogicalModel,
  updateModelOffering,
} from '@/lib/api';
import type {
  CreateModelOfferingRequest,
  ExchangeItem,
  ExchangeOptionItem,
  LogicalModelCatalogTier,
  LogicalModelItem,
  LogicalModelUsageItem,
  ModelItem,
  PlatformItem,
  ModelOfferingItem,
  PoolRoutingStrategy,
} from '@/lib/types';
import { Button, Card, Chip, InlineAlert, ReadOnlyNotice } from '@/components/ui';
import { FormGrid, HelpPopover, PageBody, PageHeader, PageShell, Prose } from '@/components/PageShell';
import { InlineRefreshBadge, TableSkeleton } from '@/components/a3/PageSkeleton';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { useDialogs } from '@/components/ConfirmDialog';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { FIELD_INPUT, FIELD_LABEL, HINT_TEXT, METRIC_CAPTION, MONO_META } from '@/lib/typography';
import { CARD_BODY, CARD_PADDING, GAP, INSET_BLOCK } from '@/lib/surface';
import { RouteDot, UpstreamMark, UsageSparkline, type RouteHealth } from '@/components/ModelRouteVisuals';
import { CallTracePanel } from '@/components/CallTracePanel';
import { ModelUpgradePanel } from '@/components/ModelUpgradePanel';
import './LogicalModelsPage.css';
import { Link, useSearchParams } from 'react-router-dom';
import { appCallerDefaultModel, callerWorkspaceReturnHref } from '@/lib/appCallerDefaultModel';
import { ModelOfferingTestPanel } from '@/components/ModelOfferingTestPanel';
import { ModelCreationPanel } from '@/components/ModelCreationPanel';
import { CollectionView, CollectionDetailPane, CollectionPaneTab } from '@/components/CollectionView';
import { FlatPoolWorkbench, formatStrategyLabel } from '@/components/a3/FlatPoolWorkbench';
import { BatchReplaceUpstreamPanel } from '@/components/a3/BatchReplaceUpstreamPanel';
import { ModelContractSnippetPanel } from '@/components/a3/ModelContractSnippetPanel';
import { CleanupDisabledDialog, PinnedSyncDialog, SmartDeleteDialog } from '@/components/a3/SmartDeleteDialog';
import { Menu } from '@/components/a3/kit';
import { formatRelativeTimeZh, previewCleanupDisabled, previewPinnedModelSync, resolveRouteBadgeClass, type PinnedSyncPreview } from '@/lib/lifecycleApi';
import { Eye, Link2, Loader2, MoreHorizontal, Play, Sparkles, Trash2 } from 'lucide-react';

const inputStyle: React.CSSProperties = {
  ...FIELD_INPUT,
};
const labelStyle: React.CSSProperties = FIELD_LABEL;
export function LogicalModelsPage() {
  const [taskParams, setTaskParams] = useSearchParams();
  const taskCaller = (taskParams.get('caller') || '').trim();
  const taskType = (taskParams.get('requestType') || '').trim();
  const requestedPublicId = (taskParams.get('publicId') || '').trim();
  const requestedOpen = (taskParams.get('open') || taskParams.get('model') || '').trim();
  const requestedTab = (taskParams.get('tab') || '').trim();
  const taskOpened = useRef('');
  const reloadSerial = useRef(0);
  const { tenant } = useAuth();
  const canWrite = canUseCapability(tenant?.role, 'configWrite');
  const { promptText } = useDialogs();
  const lmCacheKey = `logical-models:${tenant?.id ?? 'default'}`;
  const cachedLm = useMemo(() => readViewCache<{
    items: LogicalModelItem[];
    platforms: PlatformItem[];
    models: ModelItem[];
    exchanges: ExchangeItem[];
    modelTypes: ExchangeOptionItem[];
    usage: Array<[string, LogicalModelUsageItem]>;
  }>(lmCacheKey)?.value ?? null, [lmCacheKey]);
  const [items, setItems] = useState<LogicalModelItem[] | null>(() => cachedLm?.items ?? null);
  const [platforms, setPlatforms] = useState<PlatformItem[]>(() => cachedLm?.platforms ?? []);
  const [models, setModels] = useState<ModelItem[]>(() => cachedLm?.models ?? []);
  const [exchanges, setExchanges] = useState<ExchangeItem[]>(() => cachedLm?.exchanges ?? []);
  const [modelTypes, setModelTypes] = useState<ExchangeOptionItem[]>(() => cachedLm?.modelTypes ?? []);
  const [modelTypesError, setModelTypesError] = useState<string | null>(null);
  const [revalidating, setRevalidating] = useState(false);
  const [rowMenu, setRowMenu] = useState<{ el: HTMLElement; item: LogicalModelItem } | null>(null);
  // 近 30 天用量：列表那条趋势线与花费列的唯一数据源。拉不到就整列不渲染，
  // 不画一条假的平滑曲线——「没数据」和「用量平稳」是两件事，画成一样会误导。
  const [usage, setUsage] = useState<Map<string, LogicalModelUsageItem> | null>(
    () => (cachedLm?.usage ? new Map(cachedLm.usage) : null),
  );
  const [expanded, setExpanded] = useState<string | null>(null);
  const [configurationOpen, setConfigurationOpen] = useState(false);
  /** 正在看调用全貌的那个模型。和「展开」分开：一个给配置，一个给推演。 */
  const [traceFor, setTraceFor] = useState<string | null>(null);
  const [upgradeFor, setUpgradeFor] = useState<string | null>(null);
  const [contractFor, setContractFor] = useState<string | null>(null);
  const [tierFilter, setTierFilter] = useState<'all' | LogicalModelCatalogTier>('all');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [disabledOfferingCount, setDisabledOfferingCount] = useState(0);
  const [pinnedSyncPreview, setPinnedSyncPreview] = useState<PinnedSyncPreview | null>(null);
  const [pinnedSyncOpen, setPinnedSyncOpen] = useState(false);
  const [smartDeleteTarget, setSmartDeleteTarget] = useState<{
    entityType: 'logical_model' | 'offering';
    id: string;
    name: string;
    logical?: LogicalModelItem;
    offering?: ModelOfferingItem;
  } | null>(null);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  // 带 tone 的提示：此前是裸字符串 + 固定 tone="ok"，10 个写入点里有 6 个是失败路径，
  // 于是「更新路由策略失败」会渲染成一条绿色成功条 —— 运维会以为改动生效了（Codex P2）。
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const okNotice = (text: string) => setNotice({ tone: 'ok', text });
  const failNotice = (text: string) => setNotice({ tone: 'error', text });
  const [createOpen, setCreateOpen] = useState(false);
  const [aliasDraft, setAliasDraft] = useState<{ id: string; value: string } | null>(null);
  const [offeringFor, setOfferingFor] = useState<string | null>(null);
  const [testingOfferingId, setTestingOfferingId] = useState<string | null>(null);
  const [editingOfferingId, setEditingOfferingId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [routingRefreshFailed, setRoutingRefreshFailed] = useState(false);
  const [claimDraft, setClaimDraft] = useState<{ id: string; value: string } | null>(null);
  const [allowlistDraft, setAllowlistDraft] = useState<{ id: string; value: string } | null>(null);
  const [offeringDraft, setOfferingDraft] = useState<CreateModelOfferingRequest>({
    targetKind: 'model', targetId: '', priority: 100, weight: 100,
  });

  async function reload() {
    const serial = ++reloadSerial.current;
    setError(null);
    setRevalidating(true);
    try {
    const [logicalRes, modelsRes, exchangesRes, usageRes, metaRes, platformsRes] = await Promise.all([
      getLogicalModels(), getModels({ enabled: true }), getExchanges({ enabled: true }), getLogicalModelUsage(30), getExchangeMeta(), getPlatforms(),
    ]);
    if (serial !== reloadSerial.current) return;
    const nextPlatforms = platformsRes.success ? platformsRes.data.items.filter(item => item.authority === 'llm_gateway') : [];
    setPlatforms(nextPlatforms);
    const nextModelTypes = metaRes.success ? metaRes.data.modelTypes : [];
    setModelTypes(nextModelTypes);
    setModelTypesError(metaRes.success && metaRes.data.modelTypes.length > 0 ? null : '模型用途目录暂不可用，请刷新后再创建。');
    if (!logicalRes.success) {
      setError(logicalRes.error?.message || '加载公开模型失败');
      return;
    }
    setItems(logicalRes.data.items);
    setRoutingRefreshFailed(false);
    const nextModels = modelsRes.success ? modelsRes.data.items.filter((x) => x.authority === 'llm_gateway') : models;
    if (modelsRes.success) setModels(nextModels);
    const nextExchanges = exchangesRes.success ? exchangesRes.data.items.filter((x) => x.authority === 'llm_gateway') : exchanges;
    if (exchangesRes.success) setExchanges(nextExchanges);
    // 用量只是锦上添花，取不到不该让整页报错——列表照常渲染，那一列留空。
    const nextUsage = usageRes.success ? new Map(usageRes.data.items.map((x) => [x.publicId, x])) : null;
    setUsage(nextUsage);
    writeViewCache(lmCacheKey, {
      items: logicalRes.data.items,
      platforms: nextPlatforms,
      models: nextModels,
      exchanges: nextExchanges,
      modelTypes: nextModelTypes,
      usage: nextUsage ? Array.from(nextUsage.entries()) : [],
    });
    if (canWrite) {
      previewCleanupDisabled('offerings').then((r) => {
        if (serial === reloadSerial.current && r.success) setDisabledOfferingCount(r.data.summary.totalDisabledOfferings);
      }).catch(() => {});
    }
    previewPinnedModelSync(false).then((r) => {
      if (serial === reloadSerial.current && r.success) setPinnedSyncPreview(r.data);
    }).catch(() => {});
    } catch { if (serial === reloadSerial.current) setError('模型目录读取未完成，请重新读取。'); }
    finally { if (serial === reloadSerial.current) setRevalidating(false); }
  }

  // 一条线路的变更会影响所有兄弟线路的排队位置，只读服务端完整队列，不在客户端拼接。
  async function refreshRoutes(): Promise<boolean> {
    try {
      const res = await getLogicalModels();
      if (res.success) {
        setItems(res.data.items);
        setRoutingRefreshFailed(false);
        setNotice(null);
        return true;
      }
    } catch { /* 写入已成功，读取失败需要单独呈现，不能让用户重复提交写入。 */ }
    setRoutingRefreshFailed(true);
    failNotice('上游变更已保存，但最新线路状态未读取成功。请刷新线路状态后再确认主备与可用性。');
    return false;
  }

  useEffect(() => { void reload(); }, []);

  type DetailTab = 'routes' | 'config' | 'contract' | 'trace' | 'upgrade';
  function syncDrawerUrl(nextId: string | null, nextTab: DetailTab = 'routes') {
    setTaskParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextId) {
        next.set('open', nextId);
        next.delete('model');
        if (nextTab === 'routes') next.delete('tab');
        else next.set('tab', nextTab);
      } else {
        next.delete('open');
        next.delete('model');
        next.delete('publicId');
        next.delete('tab');
      }
      return next;
    }, { replace: true });
  }

  function openDetail(itemId: string, nextTab: DetailTab = 'routes') {
    setExpanded(nextTab === 'routes' || nextTab === 'config' ? itemId : null);
    setConfigurationOpen(nextTab === 'config');
    setContractFor(nextTab === 'contract' ? itemId : null);
    setTraceFor(nextTab === 'trace' ? itemId : null);
    setUpgradeFor(nextTab === 'upgrade' ? itemId : null);
    syncDrawerUrl(itemId, nextTab);
  }

  function closeDetail() {
    setExpanded(null);
    setConfigurationOpen(false);
    setTraceFor(null);
    setUpgradeFor(null);
    setContractFor(null);
    setOfferingFor(null);
    setEditingOfferingId(null);
    setTestingOfferingId(null);
    syncDrawerUrl(null);
  }

  useEffect(() => {
    if (!items || (!requestedOpen && !requestedPublicId && (!taskCaller || !taskType))) return;
    const taskKey = requestedOpen
      ? `open:${requestedOpen}:${requestedTab}`
      : requestedPublicId
        ? `public:${requestedPublicId}:${requestedTab}`
        : `${taskCaller}:${taskType}`;
    if (taskOpened.current === taskKey) return;
    taskOpened.current = taskKey;
    const current = requestedOpen
      ? items.find((item) => item.id === requestedOpen || item.publicId === requestedOpen)
      : requestedPublicId
        ? items.find((item) => item.publicId === requestedPublicId)
        : appCallerDefaultModel(items, taskCaller, taskType).model;
    if (!current) return;
    if (requestedTab === 'config' || (!requestedOpen && !requestedPublicId && Boolean(taskCaller && taskType))) {
      setExpanded(current.id);
      setConfigurationOpen(true);
      setTraceFor(null);
      setUpgradeFor(null);
      setContractFor(null);
    } else if (requestedTab === 'contract') {
      setExpanded(null);
      setConfigurationOpen(false);
      setTraceFor(null);
      setUpgradeFor(null);
      setContractFor(current.id);
    } else if (requestedTab === 'trace') {
      setExpanded(null);
      setConfigurationOpen(false);
      setTraceFor(current.id);
      setUpgradeFor(null);
      setContractFor(null);
    } else if (requestedTab === 'upgrade' && current.identityKind === 'stable') {
      setExpanded(null);
      setConfigurationOpen(false);
      setTraceFor(null);
      setUpgradeFor(current.id);
      setContractFor(null);
    } else {
      setExpanded(current.id);
      setConfigurationOpen(false);
      setTraceFor(null);
      setUpgradeFor(null);
      setContractFor(null);
    }
  }, [items, taskCaller, taskType, requestedPublicId, requestedOpen, requestedTab]);

  useEffect(() => { setSelectedIds(new Set()); }, [taskCaller, taskType]);

  const targets = useMemo(() => offeringDraft.targetKind === 'model'
    ? models.map((x) => ({ id: x.id, label: `${platforms.find(platform => platform.id === x.platformId)?.name || (x.platformId ? `上游 ${x.platformId.slice(0, 8)}` : '未识别上游')} · ${x.modelName}${x.name && x.name !== x.modelName ? ` · ${x.name}` : ''}` }))
    : exchanges.map((x) => ({ id: x.id, label: `${x.name} · ${x.transformerType}` })), [models, exchanges, platforms, offeringDraft.targetKind]);

  async function submitOffering(event: React.FormEvent, logical: LogicalModelItem) {
    event.preventDefault();
    if (!offeringDraft.targetId) { failNotice('请选择上游目标'); return; }
    setBusy(`offering:${logical.id}`);
    const res = editingOfferingId
      ? await updateModelOffering(logical.id, editingOfferingId, {
          ...offeringDraft,
          maxConcurrency: offeringDraft.maxConcurrency ?? 0,
          rateLimitPerMinute: offeringDraft.rateLimitPerMinute ?? 0,
        })
      : await createModelOffering(logical.id, offeringDraft);
    if (!res.success) { setBusy(null); failNotice(res.error?.message || '添加上游线路失败'); return; }
    const refreshed = await refreshRoutes();
    setBusy(null);
    setOfferingFor(null);
    setEditingOfferingId(null);
    setOfferingDraft({ targetKind: 'model', targetId: '', priority: 100, weight: 100 });
    if (!refreshed) return;
    okNotice(editingOfferingId ? `已更新「${logical.name}」的上游 ${res.data.targetName}` : `已为「${logical.name}」添加上游 ${res.data.targetName}`);
  }

  async function changeStrategy(item: LogicalModelItem, routingStrategy: PoolRoutingStrategy) {
    setBusy(`strategy:${item.id}`);
    const res = await updateLogicalModel(item.id, { routingStrategy });
    setBusy(null);
    if (!res.success) { failNotice(res.error?.message || '更新路由策略失败'); return; }
    setItems((prev) => prev?.map((x) => x.id === item.id ? res.data : x) || null);
    okNotice(`「${item.name}」已切换为${formatStrategyLabel(routingStrategy)}`);
  }

  async function updateCatalogMeta(
    item: LogicalModelItem,
    patch: { catalogTier?: LogicalModelCatalogTier; fallbackTargetPublicId?: string; deprecated?: boolean },
    label: string,
  ) {
    setBusy(`meta:${item.id}`);
    const res = await updateLogicalModel(item.id, patch);
    setBusy(null);
    if (!res.success) { failNotice(res.error?.message || `更新${label}失败`); return; }
    setItems((prev) => prev?.map((x) => x.id === item.id ? res.data : x) || null);
    okNotice(`「${item.name}」已更新${label}`);
  }

  async function saveAliases(item: LogicalModelItem, value: string) {
    setBusy(`aliases:${item.id}`);
    try {
      const res = await updateLogicalModel(item.id, { aliases: value.split(/\r?\n/).map(x => x.trim()).filter(Boolean) });
      if (!res.success) { failNotice(res.error?.message || '兼容标识未保存，请刷新后重试'); return; }
      setItems(prev => prev?.map(x => x.id === item.id ? res.data : x) || null);
      setAliasDraft(null);
      okNotice(`「${item.name}」的兼容标识已保存`);
    } catch { failNotice('兼容标识保存结果未确认，请刷新核对后再试'); }
    finally { setBusy(null); }
  }

  function openNewOffering(logicalId: string) {
    setOfferingFor((current) => current === logicalId && editingOfferingId === null ? null : logicalId);
    setEditingOfferingId(null);
    setOfferingDraft({ targetKind: 'model', targetId: '', priority: 100, weight: 100 });
  }

  function openOfferingEditor(logicalId: string, offering: LogicalModelItem['offerings'][number]) {
    setOfferingFor(logicalId);
    setEditingOfferingId(offering.id);
    setOfferingDraft({
      targetKind: offering.targetKind,
      targetId: offering.targetId,
      upstreamModelId: offering.upstreamModelId || undefined,
      protocol: offering.protocol || undefined,
      endpointPath: offering.endpointPath || undefined,
      priority: offering.priority,
      weight: offering.weight,
      maxConcurrency: offering.maxConcurrency || undefined,
      rateLimitPerMinute: offering.rateLimitPerMinute || undefined,
      notes: offering.notes || undefined,
    });
  }

  /**
   * 设为 / 取消「这个用途的默认」。
   *
   * 换兜底模型会改变线上行为：从此以后所有不点名模型的请求都走它。所以顶掉了谁必须
   * 当场说清楚，不能让人点完一个开关、几天后才发现默认悄悄换了人。
   */
  /**
   * 改「对这些调用方而言我是默认」。
   *
   * 与「设为默认」是两件事：那个管「这个用途所有人不点名时用谁」，这个管「某几个
   * 调用方不点名时用谁」，后者优先。模型池能做而对外模型此前做不到的就是后一件——
   * 少了它，把最后一个走池的调用方切过来时它会掉到全局默认上，换了模型。
   *
   * 同用途下一个调用方最多被一个模型认领，服务端会把别人手上的同名调用方摘掉并
   * 如实回给我们；本地列表也要跟着改，否则会同时显示两个模型认领同一个人。
   */
  async function saveClaims(item: LogicalModelItem, raw: string) {
    const codes = raw.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    setBusy(`claims:${item.id}`);
    const res = await updateLogicalModel(item.id, { defaultForAppCallerCodes: codes });
    setBusy(null);
    if (!res.success) { failNotice(res.error?.message || '保存认领失败'); return; }
    setItems((prev) => prev?.map((x) => {
      if (x.id === item.id) return res.data;
      if (x.modelType !== item.modelType) return x;
      const kept = x.defaultForAppCallerCodes.filter((c) => !codes.includes(c));
      return kept.length === x.defaultForAppCallerCodes.length ? x : { ...x, defaultForAppCallerCodes: kept };
    }) || null);
    setClaimDraft(null);
    okNotice(codes.length === 0
      ? `已取消「${item.name}」的全部认领；这些调用方不点名时会回落到 ${item.modelType} 用途的默认`
      : `${codes.length} 个调用方不点名时，从现在起走「${item.name}」`);
  }

  async function saveAllowlist(item: LogicalModelItem, raw: string) {
    const codes = raw.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    setBusy(`allowlist:${item.id}`);
    const res = await updateLogicalModel(item.id, { allowedAppCallerCodes: codes });
    setBusy(null);
    if (!res.success) { failNotice(res.error?.message || '保存允许调用方失败'); return; }
    setItems((prev) => prev?.map((x) => x.id === item.id ? res.data : x) || null);
    setAllowlistDraft(null);
    okNotice(`${item.name} 允许调用方已更新：${describeScope(res.data.allowedAppCallerCodes)}`);
  }

  async function toggleDefault(item: LogicalModelItem) {
    const next = !item.isDefaultForType;
    setBusy(`default:${item.id}`);
    const res = await updateLogicalModel(item.id, { isDefaultForType: next });
    setBusy(null);
    if (!res.success) { failNotice(res.error?.message || '设置默认失败'); return; }
    setItems((prev) => prev?.map((x) => {
      if (x.id === item.id) return res.data;
      // 同用途的旧默认被服务端清掉了，本地列表也要跟着改，否则会同时显示两个「没点名时用它」
      if (next && x.modelType === item.modelType && x.isDefaultForType) return { ...x, isDefaultForType: false };
      return x;
    }) || null);
    okNotice(next
      ? `${item.modelType} 用途没点名模型时，从现在起走「${item.name}」`
      : `已取消「${item.name}」的默认；${item.modelType} 用途没点名的请求会失败，直到你给它设一个新的默认`);
  }

  async function toggleLogical(item: LogicalModelItem) {
    setBusy(item.id);
    const res = await setLogicalModelEnabled(item.id, !item.enabled);
    setBusy(null);
    if (!res.success) { failNotice(res.error?.message || '操作失败'); return; }
    setItems((prev) => prev?.map((x) => x.id === item.id ? { ...x, enabled: res.data.enabled } : x) || null);
  }

  // 打开智能删除弹窗：先预检阻断项，无阻断可直接删（复用 deleteLogicalModel），有阻断可一键迁移/解绑并删除。
  function removeLogical(item: LogicalModelItem) {
    if (!canWrite || busy !== null) return;
    setSmartDeleteTarget({ entityType: 'logical_model', id: item.id, name: item.name, logical: item });
  }

  async function removeSelected() {
    const selected = (items ?? []).filter(item => selectedIds.has(item.id));
    if (!canWrite || busy !== null || !selected.length) return;
    const active = selected.filter(item => item.enabled || item.isDefaultForType || item.defaultForAppCallerCodes.length);
    if (active.length) { failNotice(`先停用并转移默认或调用方认领：${active.map(item => item.name).join('、')}`); return; }
    setBusy('batch-check'); setBatchProgress(`正在检查 0/${selected.length} 项`);
    const eligible: LogicalModelItem[] = []; const blocked: string[] = [];
    const offeringCounts = new Map<string, number>();
    try {
      for (const item of selected) {
        setBatchProgress(`正在检查 ${eligible.length + blocked.length + 1}/${selected.length} 项：${item.name}`);
        const result = await checkLogicalModelDeletion(item.id);
        if (!result.success) { failNotice('部分模型删除检查未完成，本次未删除，请刷新后重试。'); return; }
        if (result.data.canDelete) { eligible.push(item); offeringCounts.set(item.id, result.data.offerings); }
        else blocked.push(`${item.name}：${result.data.reasons.join('；')}`);
      }
    } catch { failNotice('删除检查连接中断，本次未删除，请重试。'); return; }
    finally { setBusy(null); setBatchProgress(null); }
    if (!eligible.length) { failNotice(`所选模型均已保留：${blocked.join('；')}`); return; }
    const phrase = `删除 ${eligible.length} 个模型`;
    const typed = await promptText({ title: '批量删除预检完成', description: eligible.map(item => `${item.name}（${item.publicId}）· 全部 ${offeringCounts.get(item.id)} 条线路（含被替换的旧版）`).join('\n') + '\n以上删除无法撤销。' + (blocked.length ? '\n以下项目被保护并保留：\n' + blocked.join('\n') : '') + '\n确认后仍会逐项重新检查依赖。', inputLabel: `请输入「${phrase}」`, requireExact: phrase, confirmLabel: '删除检查通过项', tone: 'danger' });
    if (typed !== phrase) return;
    setBusy('batch-delete'); setNotice(null); setBatchProgress(`正在删除检查通过的 ${eligible.length} 项`);
    const removed: string[] = []; const failures: string[] = [];
    try {
      for (const item of eligible) {
        setBatchProgress(`正在删除 ${removed.length + failures.length + 1}/${eligible.length} 项：${item.name}`);
        const result = await deleteLogicalModel(item.id);
        if (result.success) removed.push(item.id);
        else failures.push(`${item.name}：${result.error?.message || '未删除'}`);
      }
      setItems(previous => previous?.filter(item => !removed.includes(item.id)) ?? null);
      setSelectedIds(new Set(selected.filter(item => !removed.includes(item.id)).map(item => item.id)));
      setNotice({ tone: failures.length || blocked.length ? 'error' : 'ok', text: `已删除 ${removed.length}/${selected.length} 项。${[...blocked, ...failures].join('；')}` });
    } catch { failNotice(`已确认删除 ${removed.length} 项，其余结果未确认，请刷新核对后操作。`); await reload(); }
    finally { setBusy(null); setBatchProgress(null); }
  }

  function removeOffering(logical: LogicalModelItem, offering: ModelOfferingItem) {
    if (!canWrite || busy !== null) return;
    setSmartDeleteTarget({
      entityType: 'offering',
      id: offering.id,
      name: offering.upstreamModelId || offering.targetName || offering.id,
      logical,
      offering,
    });
  }

  async function toggleOffering(logical: LogicalModelItem, offeringId: string, enabled: boolean) {
    setBusy(offeringId);
    const res = await setModelOfferingEnabled(logical.id, offeringId, !enabled);
    if (!res.success) { setBusy(null); failNotice(res.error?.message || '操作失败'); return; }
    await refreshRoutes();
    setBusy(null);
  }


  /**
   * 手动恢复一条被熔断摘掉的线路：立刻给它进半开的资格，省掉冷却期的等待。
   *
   * 这个按钮存在的理由是一句话的兑现：所有线路都摘掉时那条提示写着「或在展开里手动恢复一条」，
   * 而在它之前页面上根本没有这个动作——提示指向一个做不到的下一步（第 79 轮 review）。
   * 端点回的不是线路对象（只有 offeringId 与 halfOpenPending），所以这里重拉一次列表，
   * 而不是拿返回值就地改那一行：就地改会把健康状态写成一个我们没拿到的值。
   */
  async function recoverOffering(logical: LogicalModelItem, offeringId: string) {
    setBusy(offeringId);
    const res = await recoverModelOffering(logical.id, offeringId);
    if (!res.success) { setBusy(null); failNotice(res.error?.message || '恢复失败'); return; }
    await refreshRoutes();
    setBusy(null);
  }

  const selectedItem = items?.find((item) => item.id === (expanded || traceFor || upgradeFor || contractFor));
  const scopedItems = useMemo(
    () => (items ?? []).filter((item) => (!taskCaller || !taskType ? true : item.modelType === taskType)),
    [items, taskCaller, taskType],
  );
  const tierCounts = useMemo(() => {
    let builtin = 0;
    let pinned = 0;
    for (const item of scopedItems) {
      if (resolveCatalogTier(item) === 'builtin_service') builtin += 1;
      else pinned += 1;
    }
    return { all: scopedItems.length, builtin, pinned };
  }, [scopedItems]);
  const availableTypes = useMemo(
    () => Array.from(new Set(scopedItems.map((item) => item.modelType))).sort(),
    [scopedItems],
  );
  const visibleCatalogItems = useMemo(
    () => scopedItems.filter((item) => {
      if (tierFilter !== 'all' && resolveCatalogTier(item) !== tierFilter) return false;
      if (typeFilter !== 'all' && item.modelType !== typeFilter) return false;
      return true;
    }),
    [scopedItems, tierFilter, typeFilter],
  );

  function renderSelectedDetails() {
    if (!selectedItem) return null;
    const item = selectedItem;
    if (upgradeFor === item.id) return <ModelUpgradePanel key={item.id} logicalModelId={item.id} onRoutingChanged={() => void reload()} />;
    if (contractFor === item.id) {
      return (
        <div className="lg-logical-model-detail" style={{ padding: `0 ${CARD_PADDING}px ${CARD_PADDING}px` }}>
          <ModelContractSnippetPanel item={item} />
        </div>
      );
    }
    const routes = describeRoutes(item, models);
    const health = summarizeHealth(item, routes);
    const tracing = traceFor === item.id;
    const open = expanded === item.id;
    const sameTypeFallbackCandidates = (items ?? []).filter(
      (candidate) => candidate.id !== item.id && candidate.modelType === item.modelType,
    );
    return <>
                  {tracing ? (
                    <div className="lg-logical-model-detail" style={{ padding: `0 ${CARD_PADDING}px ${CARD_PADDING}px var(--logical-detail-indent, 46px)` }}>
                      <CallTracePanel logicalModelId={item.id} />
                    </div>
                  ) : null}

                  {open ? (
                    <div className="lg-logical-model-detail" style={{ padding: `0 ${CARD_PADDING}px ${CARD_PADDING}px var(--logical-detail-indent, 46px)`, display: 'flex', flexDirection: 'column', gap: GAP.section }}>
                      {health.tone === 'warn' && health.advice ? <InlineAlert tone="info">{health.advice}</InlineAlert> : null}

                      <div className={configurationOpen ? "lg-collection-model-config" : "lg-collection-hidden"}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: GAP.normal, flexWrap: 'wrap' }}>
                        <Chip label={item.modelType} color="var(--text-secondary)" bg="var(--bg-elevated)" />
                        <Chip label={item.enabled ? '已启用' : '已停用'} color={item.enabled ? 'var(--ok)' : 'var(--text-muted)'} bg={item.enabled ? 'var(--ok-bg)' : 'var(--bg-elevated)'} />
                        <span style={HINT_TEXT}>{item.capabilities.join(' · ') || '未声明能力'}</span>
                        {canWrite ? (
                          <>
                            <span style={{ flex: 1 }} />
                            <select aria-label={`${item.name} 路由策略`} value={item.routingStrategy} disabled={busy === `strategy:${item.id}`} onChange={(e) => void changeStrategy(item, e.target.value as PoolRoutingStrategy)} style={{ ...inputStyle, width: 168 }}>
                              <option value="priority">优先级与故障切换</option>
                              <option value="weighted">权重负载均衡</option>
                              <option value="round_robin">均匀轮询 (1:1)</option>
                              <option value="least_latency">最低延迟优先</option>
                            </select>
                            <Button size="sm" disabled={busy === `default:${item.id}`} onClick={() => void toggleDefault(item)}>
                              {item.isDefaultForType ? '取消默认' : '设为默认'}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-expanded={claimDraft?.id === item.id}
                              onClick={() => setClaimDraft((x) => (x?.id === item.id
                                ? null
                                : { id: item.id, value: item.defaultForAppCallerCodes.join(', ') }))}
                            >
                              指定调用方
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-expanded={allowlistDraft?.id === item.id}
                              onClick={() => setAllowlistDraft((x) => (x?.id === item.id
                                ? null
                                : { id: item.id, value: item.allowedAppCallerCodes.join(', ') }))}
                            >
                              允许调用方
                            </Button>
                            <Button size="sm" onClick={() => openNewOffering(item.id)}>添加上游</Button>
                            {item.identityKind === 'stable' ? <Button size="sm" variant="ghost" onClick={() => setAliasDraft({ id: item.id, value: (item.aliases ?? []).join('\n') })}>兼容旧标识</Button> : null}
                            <Button size="sm" variant="ghost" disabled={busy === item.id} onClick={() => void toggleLogical(item)}>{item.enabled ? '停用' : '启用'}</Button>
                            <Button size="sm" variant="ghost" disabled={busy === item.id} onClick={() => void removeLogical(item)}>删除</Button>
                          </>
                        ) : null}
                      </div>

                      {canWrite ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: GAP.normal, flexWrap: 'wrap' }}>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-caption)', color: 'var(--text-secondary)' }}>
                            <span>目录分层</span>
                            <select
                              aria-label={`${item.name} 目录分层`}
                              value={resolveCatalogTier(item)}
                              disabled={busy === `meta:${item.id}`}
                              onChange={(event) => void updateCatalogMeta(item, { catalogTier: event.target.value as LogicalModelCatalogTier }, '目录分层')}
                              style={{ ...inputStyle, width: 152 }}
                            >
                              <option value="builtin_service">系统内置标准服务</option>
                              <option value="pinned_model">对外原始型号</option>
                            </select>
                          </label>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-caption)', color: 'var(--text-secondary)' }}>
                            <span>同用途回退</span>
                            <select
                              aria-label={`${item.name} 同用途回退目标`}
                              value={item.fallbackTargetPublicId || ''}
                              disabled={busy === `meta:${item.id}`}
                              onChange={(event) => void updateCatalogMeta(item, { fallbackTargetPublicId: event.target.value }, '同用途回退目标')}
                              style={{ ...inputStyle, width: 184 }}
                            >
                              <option value="">不指定（严格模式）</option>
                              {item.fallbackTargetPublicId && !sameTypeFallbackCandidates.some((c) => c.publicId === item.fallbackTargetPublicId) ? (
                                <option value={item.fallbackTargetPublicId}>
                                  {item.fallbackTargetPublicId}（已失效/不存在）
                                </option>
                              ) : null}
                              {sameTypeFallbackCandidates.map((candidate) => (
                                <option key={candidate.id} value={candidate.publicId}>
                                  {candidate.publicId} · {candidate.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy === `meta:${item.id}`}
                            onClick={() => void updateCatalogMeta(item, { deprecated: !item.deprecated }, item.deprecated ? '取消旧版标记' : '旧版标记')}
                          >
                            {item.deprecated ? '取消旧版标记' : '标为旧版'}
                          </Button>
                        </div>
                      ) : null}

                      {aliasDraft?.id === item.id && canWrite ? <div style={{ ...INSET_BLOCK, display: 'flex', flexDirection: 'column', gap: GAP.tight }}>
                        <span style={HINT_TEXT}>兼容旧标识，一行一个</span>
                        <textarea aria-label={`${item.name} 兼容旧标识`} value={aliasDraft.value} rows={3} onChange={e => setAliasDraft({ id: item.id, value: e.target.value })} style={{ ...inputStyle, height: 'auto' }} />
                        <div><Button size="sm" disabled={busy === `aliases:${item.id}`} onClick={() => void saveAliases(item, aliasDraft.value)}>保存兼容标识</Button><Button size="sm" variant="ghost" disabled={busy === `aliases:${item.id}`} onClick={() => setAliasDraft(null)}>取消</Button></div>
                      </div> : null}

                      {claimDraft?.id === item.id && canWrite ? (
                        <div data-testid="logical-model-claims" style={{ ...INSET_BLOCK, display: 'flex', flexDirection: 'column', gap: GAP.tight }}>
                          <span style={{ ...HINT_TEXT, fontSize: 'var(--fs-caption)' }}>
                            这些调用方不点名模型时走它，优先于「{item.modelType} 用途的默认」。逗号或空格分隔；留空表示取消认领。
                          </span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: GAP.normal, flexWrap: 'wrap' }}>
                            <input
                              aria-label={`${item.name} 指定的调用方`}
                              value={claimDraft.value}
                              placeholder="document-store.transcribe-summary::chat"
                              onChange={(e) => setClaimDraft({ id: item.id, value: e.target.value })}
                              style={{ flex: '1 1 200px', minWidth: 0, width: '100%' }}
                            />
                            <Button
                              size="sm"
                              disabled={busy === `claims:${item.id}`}
                              onClick={() => void saveClaims(item, claimDraft.value)}
                            >
                              保存
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setClaimDraft(null)}>取消</Button>
                          </div>
                        </div>
                      ) : null}

                      {allowlistDraft?.id === item.id && canWrite ? (
                        <div data-testid="logical-model-allowlist" style={{ ...INSET_BLOCK, display: 'flex', flexDirection: 'column', gap: GAP.tight }}>
                          <span style={{ ...HINT_TEXT, fontSize: 'var(--fs-caption)' }}>
                            这些调用方可以使用此模型，不改变默认调用方。逗号或空格分隔；留空表示当前租户全部调用方可用。
                          </span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: GAP.normal, flexWrap: 'wrap' }}>
                            <input
                              aria-label={`${item.name} 允许的调用方`}
                              value={allowlistDraft.value}
                              onChange={(e) => setAllowlistDraft({ id: item.id, value: e.target.value })}
                              style={{ ...inputStyle, flex: '1 1 200px', minWidth: 0, width: '100%' }}
                            />
                            <Button size="sm" disabled={busy === `allowlist:${item.id}`} onClick={() => void saveAllowlist(item, allowlistDraft.value)}>保存</Button>
                            <Button size="sm" variant="ghost" onClick={() => setAllowlistDraft(null)}>取消</Button>
                          </div>
                        </div>
                      ) : null}

                      </div>
                      <FlatPoolWorkbench
                        logical={item}
                        models={models}
                        platforms={platforms}
                        canWrite={canWrite}
                        busy={busy}
                        hideControls={configurationOpen}
                        onChangeStrategy={(st) => changeStrategy(item, st)}
                        onRefreshRoutes={refreshRoutes}
                        onLogicalUpdated={(updated, claimedCodes) => {
                          setItems((prev) => prev?.map((x) => {
                            if (x.id === item.id) return updated;
                            if (!claimedCodes || x.modelType.toLowerCase() !== item.modelType.toLowerCase()) return x;
                            const claimedLower = new Set(claimedCodes.map((c) => c.toLowerCase()));
                            const kept = x.defaultForAppCallerCodes.filter((c) => !claimedLower.has(c.toLowerCase()));
                            return kept.length === x.defaultForAppCallerCodes.length ? x : { ...x, defaultForAppCallerCodes: kept };
                          }) || null);
                        }}
                        onOkNotice={okNotice}
                        onFailNotice={failNotice}
                      >
                        {(poolControls) => (
                          <>
                            {!configurationOpen ? (
                              <div className="lg-collection-subhead">
                                <Chip label={`${routes.length} 条线路`} color="var(--accent)" bg="var(--accent-soft)" />
                                <span style={HINT_TEXT}>{formatStrategyLabel(item.routingStrategy)}</span>
                                <span style={{ flex: 1 }} />
                                {canWrite ? <Button size="sm" variant="ghost" onClick={() => openNewOffering(item.id)}>添加上游</Button> : null}
                              </div>
                            ) : null}
                            {offeringFor === item.id && canWrite ? (
                              <form onSubmit={(e) => submitOffering(e, item)} style={INSET_BLOCK}>
                                <FormGrid>
                                  <label style={labelStyle}>
                                    <span>上游类型</span>
                                    <select disabled={editingOfferingId !== null} value={offeringDraft.targetKind} onChange={(e) => setOfferingDraft((x) => ({ ...x, targetKind: e.target.value as 'model' | 'exchange', targetId: '' }))} style={inputStyle}>
                                      <option value="model">供应方模型</option>
                                      <option value="exchange">转接上游（协议适配器）</option>
                                    </select>
                                  </label>
                                  <label style={labelStyle}>
                                    <span>上游及实际型号</span>
                                    <select disabled={editingOfferingId !== null} required value={offeringDraft.targetId} onChange={(e) => setOfferingDraft((x) => ({ ...x, targetId: e.target.value }))} style={inputStyle}>
                                      <option value="">请选择</option>
                                      {targets.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                                    </select>
                                  </label>
                                  <label style={labelStyle}>
                                    <span>
                                      上游模型标识
                                      <HelpPopover label="上游模型标识">
                                        留空就沿用上面所选目标自己登记的模型名；只有同一个上游要用另一个模型名时才在这里覆盖。
                                        协议与请求路径两栏同理，填了才覆盖。
                                      </HelpPopover>
                                    </span>
                                    <input value={offeringDraft.upstreamModelId || ''} onChange={(e) => setOfferingDraft((x) => ({ ...x, upstreamModelId: e.target.value }))} style={inputStyle} />
                                  </label>
                                  <label style={labelStyle}>
                                    <span>调用协议<HelpPopover label="调用协议">留空继承上游；OpenRouter 的兼容接口使用 OpenAI 协议。fal 等使用已配置的协议适配器，不能仅换模型名称代替格式转换。保存后按实际线路核对。</HelpPopover></span>
                                    <select aria-label="调用协议" value={offeringDraft.protocol || ''} onChange={event => setOfferingDraft(value => ({...value, protocol:event.target.value || undefined}))} style={inputStyle}>
                                      <option value="">继承上游协议</option><option value="openai">OpenAI 兼容（含 OpenRouter）</option><option value="claude">Anthropic Messages</option>{offeringDraft.targetKind === 'exchange' ? <option value="exchange">已配置的协议适配器</option> : null}{offeringDraft.protocol && !['openai','claude','exchange'].includes(offeringDraft.protocol) ? <option value={offeringDraft.protocol}>当前：{offeringDraft.protocol}</option> : null}
                                    </select>
                                  </label>
                                  <label style={labelStyle}>
                                    <span>请求路径<HelpPopover label="请求路径">留空沿用上游与用途的标准路径；只有上游要求其他路径时才覆盖。修改协议和路径不会自动改变请求体格式，特殊格式请选用已配置适配器。</HelpPopover></span>
                                    <input value={offeringDraft.endpointPath || ''} onChange={(e) => setOfferingDraft((x) => ({ ...x, endpointPath: e.target.value }))} placeholder="留空使用标准路径" style={inputStyle} />
                                  </label>
                                  <label style={labelStyle}>
                                    <span>优先级</span>
                                    <input type="number" min={0} value={offeringDraft.priority ?? 100} onChange={(e) => setOfferingDraft((x) => ({ ...x, priority: Number(e.target.value) }))} style={inputStyle} />
                                  </label>
                                  <label style={labelStyle}>
                                    <span>权重</span>
                                    <input type="number" min={0} value={offeringDraft.weight ?? 100} onChange={(e) => setOfferingDraft((x) => ({ ...x, weight: Number(e.target.value) }))} style={inputStyle} />
                                  </label>
                                  <label style={labelStyle}>
                                    <span>
                                      最大并发
                                      <HelpPopover label="最大并发">
                                        留空表示继承上游自己的并发上限；每分钟速率留空表示这一层不额外限流。
                                        两栏都填时，本条上游与上游本身的限制同时生效，任一层触顶都会让请求切到下一个上游。
                                      </HelpPopover>
                                    </span>
                                    <input type="number" min={1} max={10000} value={offeringDraft.maxConcurrency ?? ''} onChange={(e) => setOfferingDraft((x) => ({ ...x, maxConcurrency: e.target.value ? Number(e.target.value) : undefined }))} style={inputStyle} />
                                  </label>
                                  <label style={labelStyle}>
                                    <span>每分钟速率</span>
                                    <input type="number" min={1} max={1000000} value={offeringDraft.rateLimitPerMinute ?? ''} onChange={(e) => setOfferingDraft((x) => ({ ...x, rateLimitPerMinute: e.target.value ? Number(e.target.value) : undefined }))} style={inputStyle} />
                                  </label>
                                  <label style={labelStyle}>
                                    <span>运维备注</span>
                                    <input value={offeringDraft.notes || ''} onChange={(e) => setOfferingDraft((x) => ({ ...x, notes: e.target.value }))} style={inputStyle} />
                                  </label>
                                  <Button type="submit" variant="primary" size="sm" disabled={busy === `offering:${item.id}`}>{busy === `offering:${item.id}` ? '保存中' : editingOfferingId ? '保存修改' : '保存绑定'}</Button>
                                  {editingOfferingId ? <Button type="button" size="sm" variant="ghost" onClick={() => openNewOffering(item.id)}>取消编辑</Button> : null}
                                </FormGrid>
                              </form>
                            ) : null}

                            <CollectionView continuous className={configurationOpen ? 'lg-collection-hidden' : 'lg-collection-route-list'} filters={[{ value: 'enabled', label: '线路启用', matches: (route) => route.offering.enabled }, { value: 'disabled', label: '线路停用', matches: (route) => !route.offering.enabled }]} allFilterLabel="全部线路" items={routes} placeholder="搜索上游模型、供应方或备注" searchText={(route) => [route.label, route.upstreamModelId, route.providerName, route.offering.targetName, route.offering.notes, route.protocol].filter(Boolean).join(' ')}>
                              {(pageRoutes) => <>{pageRoutes.map((route) => {
                                const quick = poolControls.describeRoute(route.offering);
                                return (
                                  <div className="lg-logical-model-route-detail" key={`detail-${route.id}`}>
                                    <div className="lg-collection-route-heading"><strong title={route.upstreamModelId || route.offering.targetName || route.label}>{route.upstreamModelId || route.offering.targetName || route.label}</strong><span className={resolveRouteBadgeClass(route.health, quick.isZeroStandby)}>{route.roleLabel}</span></div>
                                    <div className="lg-collection-route-meta"><span title={route.label}>{route.providerName || route.label} · 优先级 {route.priority}</span><span title={route.priceOrigin}>{route.price}</span></div>
                                    {poolControls.renderQuickBar(route.offering)}
                                    <div className="lg-collection-route-actions"><RouteDot health={route.health} /><span style={HINT_TEXT}>{route.protocol}</span><span style={{ flex: 1 }} />{canWrite ? <><Button size="sm" variant="ghost" onClick={() => setTestingOfferingId(value => value === route.id ? null : route.id)}>{testingOfferingId === route.id ? '收起测试' : '测试'}</Button><Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => openOfferingEditor(item.id, route.offering)}>编辑</Button>{route.health === 'down' ? <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void recoverOffering(item, route.id)}>手动恢复</Button> : null}<Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void toggleOffering(item, route.id, route.offering.enabled)}>{route.offering.enabled ? '停用' : '启用'}</Button><Button size="sm" variant="ghost" disabled={busy !== null} title={route.offering.enabled ? '点击将预览并可一键停用后移除' : '删除此线路，保留公开模型与上游配置'} onClick={() => void removeOffering(item, route.offering)}>删除线路</Button></> : null}</div>
                                    {canWrite && testingOfferingId === route.id ? <ModelOfferingTestPanel key={route.id} logical={item} offering={route.offering} providerId={models.find(model => model.id === route.offering.targetId)?.platformId}/> : null}
                                    <details className="lg-collection-route-properties"><summary>线路参数</summary><div>{route.label} · {route.priceOrigin}<br />优先级 {route.priority} · 权重 {route.weight} · {route.governance}</div></details>
                                  </div>
                                );
                              })}</>}
                            </CollectionView>
                          </>
                        )}
                      </FlatPoolWorkbench>
                    </div>
                  ) : null}
    </>;
  }

  return (
    <PageShell>
      <PageHeader
        title="公开模型"
        actions={<>
          {revalidating && items ? <InlineRefreshBadge label="正在同步公开模型列表" /> : null}
          <HelpPopover label="模型帮助" align="end">公开标识供业务请求使用。配置上游后，请核对启用状态、用途与允许范围，并测试线路；删除会检查使用位置和运行中任务。</HelpPopover>
          {canWrite ? <Button variant="primary" size="sm" onClick={() => setCreateOpen(value => !value)}>{createOpen ? '收起新建' : '新建模型'}</Button> : null}
        </>}
      />

      <PageBody className="lg-collection-page">
        {taskCaller && taskType ? <section className="lg-caller-model-context" aria-label="调用方模型上下文">
          <div><strong>{taskCaller}</strong><span>{taskType} · 默认模型配置</span><span>未点名模型时使用；显式指定模型的请求不变。</span></div>
          <Link to={callerWorkspaceReturnHref(taskCaller, taskType, taskParams.get('callerReturn') || '')}>返回调用方并重新读取</Link>
        </section> : null}
        {error ? <InlineAlert tone="error">{error}<Button size="sm" variant="ghost" onClick={() => void reload()}>重新读取</Button></InlineAlert> : null}
        {notice ? <InlineAlert tone={notice.tone}>{notice.text}</InlineAlert> : null}
        {routingRefreshFailed ? <Button size="sm" disabled={busy !== null} onClick={async () => { setBusy('refresh-routes'); await refreshRoutes(); setBusy(null); }}>{busy === 'refresh-routes' ? '读取中…' : '刷新线路状态'}</Button> : null}
        {!canWrite ? <ReadOnlyNotice /> : null}
        {createOpen && canWrite ? <Card style={CARD_BODY}>
          {modelTypesError ? <InlineAlert tone="error">{modelTypesError}</InlineAlert> : null}
          <ModelCreationPanel models={models} exchanges={exchanges} modelTypes={modelTypes} onCancel={() => setCreateOpen(false)} onCreated={(item, needsBinding) => {
            setItems(previous => [...(previous ?? []).filter(existing => existing.id !== item.id), item]);
            setCreateOpen(false);
            openDetail(item.id, 'routes');
            if (needsBinding) openNewOffering(item.id);
            okNotice(needsBinding ? `「${item.name}」已创建，请绑定上游。` : `「${item.name}」已登记并绑定上游。`);
            void reload();
          }} />
        </Card> : null}

        {replaceOpen && canWrite && !taskCaller && items ? (
          <BatchReplaceUpstreamPanel
            items={items}
            selectedIds={selectedIds}
            onSelectIds={setSelectedIds}
            models={models}
            exchanges={exchanges}
            platforms={platforms}
            onClose={() => setReplaceOpen(false)}
            onApplied={async (result) => {
              await reload();
              if (result.failedCount > 0) {
                failNotice(`部分对照模型替换失败：已替换 ${result.replacedCount} 项，失败 ${result.failedCount} 项${result.skippedCount > 0 ? `，跳过 ${result.skippedCount} 项` : ''}`);
                return;
              }
              okNotice(`已将 ${result.replacedCount} 个公开模型对照切换至 ${result.targetUpstreamModel || result.targetLabel}${result.skippedCount > 0 ? `（跳过 ${result.skippedCount} 项）` : ''}`);
            }}
          />
        ) : null}

        {items === null && !error ? <TableSkeleton rows={8} columns={5} withToolbar label="正在加载公开模型目录" /> : null}

        {items !== null && items.length === 0 ? (
          <Card style={{ ...CARD_BODY, flex: 1, display: 'grid', placeItems: 'center', textAlign: 'center' }}>
            <Prose>尚无公开模型。先新建模型，再把一个或多个上游模型或转接上游绑定为线路。</Prose>
          </Card>
        ) : null}

        {items !== null && items.length > 0 && !routingRefreshFailed ? (
          <div className="lg-collection-workspace">
          <div className="lg-logical-model-list lg-collection-list">
            <CollectionView
              continuous
              pageSize={20}
              initialFilter="enabled"
              toolbarActions={canWrite && !taskCaller ? <>
                <button type="button" className="a3-btn is-sm" onClick={() => setReplaceOpen((open) => !open)}>
                  {replaceOpen ? '收起替换' : '一键替换'}
                </button>
                <button type="button" className="a3-btn is-sm" onClick={() => setCleanupOpen(true)}>
                  <Trash2 size={13} aria-hidden="true" />
                  {disabledOfferingCount > 0 ? `清理已停用 (${disabledOfferingCount})` : '清理已停用'}
                </button>
                <button type="button" className="a3-btn is-sm is-ghost" onClick={() => setSelectedIds(new Set(items.filter(item => !item.enabled).map(item => item.id)))}>
                  选择已停用
                </button>
              </> : null}
              afterToolbar={<>
                <div className="lg-lm-tier-bar" role="region" aria-label="模型分层筛选">
                  <div className="lg-lm-tier-tabs" role="tablist" aria-label="目录分层">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tierFilter === 'all'}
                      className={`lg-lm-tier-tab${tierFilter === 'all' ? ' is-active' : ''}`}
                      onClick={() => setTierFilter('all')}
                    >
                      全部 {tierCounts.all}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tierFilter === 'builtin_service'}
                      className={`lg-lm-tier-tab${tierFilter === 'builtin_service' ? ' is-active' : ''}`}
                      onClick={() => setTierFilter('builtin_service')}
                    >
                      系统内置标准服务 {tierCounts.builtin}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tierFilter === 'pinned_model'}
                      className={`lg-lm-tier-tab${tierFilter === 'pinned_model' ? ' is-active' : ''}`}
                      onClick={() => setTierFilter('pinned_model')}
                    >
                      对外原始型号 {tierCounts.pinned}
                    </button>
                  </div>
                  {!taskCaller && availableTypes.length > 1 ? (
                    <select
                      aria-label="用途筛选"
                      className="lg-lm-type-select"
                      value={typeFilter}
                      onChange={(event) => setTypeFilter(event.target.value)}
                    >
                      <option value="all">全部用途</option>
                      {availableTypes.map((type) => (
                        <option key={type} value={type}>{type}</option>
                      ))}
                    </select>
                  ) : null}
                </div>
                {tierFilter === 'pinned_model' && !taskCaller ? (
                  <div className="lg-pinned-sync-bar" data-testid="pinned-sync-banner">
                    <Sparkles size={14} className="lg-psb-ic" />
                    <span className="lg-psb-text">
                      最新上游发现 · <b>{pinnedSyncPreview?.totalCandidates ?? 0}</b> 个新型号
                      <span className="lg-psb-meta"> · 上次巡检 {formatRelativeTimeZh(pinnedSyncPreview?.lastSuccessAt || pinnedSyncPreview?.lastScanAt)}</span>
                    </span>
                    {canWrite ? (
                      <Button size="sm" variant="ghost" className="lg-psb-act" onClick={() => setPinnedSyncOpen(true)}>
                        查看并一键同步
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {canWrite && !taskCaller && selectedIds.size > 0 ? (
                  <div className="lg-model-batch-actions">
                    <span style={HINT_TEXT}>已选 {selectedIds.size} 项</span>
                    {batchProgress ? (
                      <span className="lg-model-batch-progress" role="status" aria-live="polite">
                        <Loader2 size={13} className="lg-model-batch-spin" aria-hidden="true" />
                        <span>{batchProgress}</span>
                      </span>
                    ) : null}
                    <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setReplaceOpen(true)}>一键替换对照模型</Button>
                    <Button size="sm" disabled={busy !== null || !selectedIds.size} onClick={() => void removeSelected()}>删除所选</Button>
                    {selectedIds.size ? <Button size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>取消选择</Button> : null}
                  </div>
                ) : null}
              </>}
              items={visibleCatalogItems}
              placeholder="搜索模型名称或公开标识"
              searchText={(item) => `${item.name} ${item.publicId} ${item.primaryUpstreamModel || ''}`}
              filters={[{ value: 'enabled', label: '已启用', matches: (item) => item.enabled }, { value: 'disabled', label: '已停用', matches: (item) => !item.enabled }]}
            >
            {(pageItems) => <>
            <div className="lg-logical-model-grid lg-logical-model-heading" style={{ ...ROW_GRID, ...ROW_HEAD }}>
              <span style={COL_CAP}>模型</span>
              <span style={COL_CAP}>对照上游与单价</span>
              <span className="lg-lm-usage-col" style={COL_CAP}>近 30 天 Gateway 估算</span>
              <span className="lg-lm-status-col" style={COL_CAP}>状态</span>
              <span />
            </div>

            {pageItems.map((item) => {
              const routes = describeRoutes(item, models);
              const stat = usage?.get(item.publicId) ?? null;
              const health = summarizeHealth(item, routes);
              const tier = resolveCatalogTier(item);
              const primaryUpstream = item.primaryUpstreamModel || routes[0]?.upstreamModelId || routes[0]?.label || null;
              const routeLead = primaryUpstream
                ? (tier === 'builtin_service'
                  ? `对照 ${primaryUpstream} · ${routes.length} 条线路`
                  : `${primaryUpstream} · ${routes.length} 条线路`)
                : `${routes.length} 条线路 · ${formatStrategyLabel(item.routingStrategy)}`;
              const routeSub = routes[0]
                ? `${routes[0].label} · ${routes[0].price} · ${formatStrategyLabel(item.routingStrategy)}`
                : '没有上游线路';
              const usageCostText = stat ? formatUsageCost(stat.totalCostUsd, stat.totalCostCny ?? 0, stat.unpricedCalls) : '';
              const usageSubText = stat
                ? `${formatCount(stat.totalCalls)} 次${stat.unpricedCalls > 0 ? ` · ${formatCount(stat.unpricedCalls)} 未计价` : ''}`
                : '';
              const openModelRow = () => {
                openDetail(item.id, 'routes');
              };
              const isRowOpen = selectedItem?.id === item.id;
              return (
                <div
                  key={item.id}
                  className={`lg-logical-model-row${isRowOpen ? ' is-open' : ''}`}
                  data-a3="logical-model-row"
                  data-id={item.id}
                  tabIndex={0}
                  aria-expanded={isRowOpen}
                  onClick={openModelRow}
                  onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault();
                      openModelRow();
                    }
                  }}
                  style={{
                    borderTop: '1px solid var(--border-subtle)',
                    background: isRowOpen ? 'var(--accent-soft)' : health.tone === 'warn' ? 'var(--warn-bg)' : undefined,
                    // 选中行与详情对应；未选中异常保留风险提示，默认身份仍由标签完整说明。
                    boxShadow: isRowOpen ? 'inset 3px 0 0 var(--accent)' : health.tone === 'warn' ? 'inset 3px 0 0 var(--warn)' : undefined,
                  }}
                >
                  <div className="lg-logical-model-grid" style={ROW_GRID}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: GAP.normal, minWidth: 0 }}>
                      {canWrite && !taskCaller ? <input type="checkbox" aria-label={`选择 ${item.name}`} checked={selectedIds.has(item.id)} onClick={(event) => event.stopPropagation()} onChange={event => setSelectedIds(previous => { const next = new Set(previous); if (event.target.checked) next.add(item.id); else next.delete(item.id); return next; })} /> : null}<UpstreamMark hints={[routes[0]?.providerName, routes[0]?.upstreamModelId, item.publicId]} />
                      <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 0' }}>
                        <span className="lg-lm-primary-row">
                          <strong title={item.name} style={{ fontSize: 'var(--fs-body)' }}>{item.name}</strong>
                          <Chip
                            label={tier === 'builtin_service' ? '内置服务' : '原始型号'}
                            color={tier === 'builtin_service' ? 'var(--accent)' : 'var(--text-secondary)'}
                            bg={tier === 'builtin_service' ? 'var(--accent-soft)' : 'var(--bg-elevated)'}
                          />
                          {item.isDefaultForType ? <Chip label="默认" color="var(--accent)" bg="var(--accent-soft)" title="没点名时用它" /> : null}
                          {item.deprecated ? <Chip label="旧版" color="var(--warn)" bg="var(--warn-bg)" title={item.fallbackTargetPublicId ? `回退至 ${item.fallbackTargetPublicId}` : '已标记旧版'} /> : null}
                          {!item.isDefaultForType && !item.deprecated && item.defaultForAppCallerCodes.length ? <Chip label={`指定 ${item.defaultForAppCallerCodes.length}`} color="var(--text-secondary)" bg="var(--bg-elevated)" title={item.defaultForAppCallerCodes.join('\n')} /> : null}
                        </span>
                        <span
                          className="lg-collection-model-identity lg-lm-secondary-row"
                          title={`${item.publicId} · ${describeScope(item.allowedAppCallerCodes)}${item.versionTag ? ` · 版本 ${item.versionTag}` : ''}${item.fallbackTargetPublicId ? ` · 回退 ${item.fallbackTargetPublicId}` : ''}`}
                        >
                          {item.publicId}
                        </span>
                      </span>
                    </span>

                    <span className="lg-collection-routes-summary lg-logical-model-routes" title={`${routeLead} | ${routeSub}`}>
                      <span>{routeLead}</span>
                      <span style={HINT_TEXT}>{routeSub}</span>
                    </span>

                    <span className="lg-lm-usage-cell" aria-label="近 30 天用量">
                      <span className="lg-logical-model-field-label">30 天用量</span>
                      {stat ? (
                        <>
                          <UsageSparkline width={54} height={22} values={stat.dailyCalls} title={`近 30 天 ${stat.totalCalls} 次调用`} />
                          <span className="lg-lm-usage-text" title={`${usageCostText} · ${usageSubText}`}>
                            <span style={{ ...MONO_META, color: 'var(--text-primary)' }}>{usageCostText}</span>
                            <span style={HINT_TEXT}>{usageSubText}</span>
                          </span>
                        </>
                      ) : <span style={HINT_TEXT}>暂无</span>}
                    </span>

                    <span className="lg-lm-status-cell" title={health.text}>
                      {health.tone === 'warn' ? (
                        <span aria-hidden style={{ width: 6, height: 6, borderRadius: 999, flexShrink: 0, background: health.dot }} />
                      ) : !item.enabled ? (
                        <span aria-hidden className="lg-lm-status-off-dot" />
                      ) : null}
                      <span
                        className="lg-lm-status-text"
                        style={{
                          fontSize: 'var(--fs-secondary)',
                          color: health.tone === 'warn'
                            ? (health.dot === 'var(--err)' ? 'var(--err)' : 'var(--warn-text)')
                            : !item.enabled
                              ? 'var(--text-muted)'
                              : 'var(--text-secondary)',
                        }}
                      >
                        {health.text}
                      </span>
                    </span>

                    <span
                      className="lg-logical-model-actions"
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end' }}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {/* 整行点击直接滑出右侧详情抽屉；行末仅保留 44px 常驻柔和「…」菜单，彻底消除 244px 右侧空白带。 */}
                      <button
                        type="button"
                        className="a3-iconbtn is-sm"
                        data-a3="logical-model-more"
                        aria-label={`更多操作：${item.name}`}
                        aria-expanded={rowMenu?.item.id === item.id}
                        onClick={(event) => setRowMenu({ el: event.currentTarget, item })}
                      >
                        <MoreHorizontal className="a3-ic-sm" aria-hidden="true" />
                      </button>
                    </span>
                  </div>


                </div>
              );
            })}
            </>}
            </CollectionView>
          </div>
          {selectedItem ? <CollectionDetailPane key={selectedItem.id} title={selectedItem.name} identifier={selectedItem.publicId} onClose={closeDetail} tabs={<><CollectionPaneTab active={Boolean(expanded) && !configurationOpen} onClick={() => openDetail(selectedItem.id, 'routes')}>上游线路</CollectionPaneTab><CollectionPaneTab active={Boolean(expanded) && configurationOpen} onClick={() => openDetail(selectedItem.id, 'config')}>模型配置</CollectionPaneTab><CollectionPaneTab active={Boolean(contractFor)} onClick={() => openDetail(selectedItem.id, 'contract')}>调用契约</CollectionPaneTab><CollectionPaneTab active={Boolean(traceFor)} onClick={() => openDetail(selectedItem.id, 'trace')}>调用全貌</CollectionPaneTab>{selectedItem.identityKind === 'stable' ? <CollectionPaneTab active={upgradeFor === selectedItem.id} onClick={() => openDetail(selectedItem.id, 'upgrade')}>升级策略</CollectionPaneTab> : null}</>}>
            {renderSelectedDetails()}
          </CollectionDetailPane> : null}
          </div>
        ) : null}

      </PageBody>

      {rowMenu ? (
        <Menu anchor={rowMenu.el} onClose={() => setRowMenu(null)}>
          <button
            type="button"
            onClick={() => {
              const target = rowMenu.item;
              setRowMenu(null);
              openDetail(target.id, 'routes');
            }}
          >
            <Eye className="a3-ic-sm" />查看
          </button>
          {canWrite ? (
            <>
              <button
                type="button"
                onClick={() => {
                  const target = rowMenu.item;
                  setRowMenu(null);
                  openDetail(target.id, 'routes');
                  openNewOffering(target.id);
                }}
              >
                <Link2 className="a3-ic-sm" />绑定上游
              </button>
              <button
                type="button"
                disabled={!rowMenu.item.offerings.some((offering) => offering.enabled)}
                onClick={() => {
                  const target = rowMenu.item;
                  setRowMenu(null);
                  openDetail(target.id, 'routes');
                  setOfferingFor(null);
                  setEditingOfferingId(null);
                  setTestingOfferingId(target.offerings.find((offering) => offering.enabled)?.id || null);
                }}
              >
                <Play className="a3-ic-sm" />测试
              </button>
              <hr />
              <button
                type="button"
                className="is-danger"
                disabled={busy !== null}
                onClick={() => {
                  const target = rowMenu.item;
                  setRowMenu(null);
                  void removeLogical(target);
                }}
              >
                <Trash2 className="a3-ic-sm" />删除
              </button>
            </>
          ) : null}
        </Menu>
      ) : null}

      {smartDeleteTarget ? (
        <SmartDeleteDialog
          entityType={smartDeleteTarget.entityType}
          entityId={smartDeleteTarget.id}
          fallbackName={smartDeleteTarget.name}
          onClose={() => setSmartDeleteTarget(null)}
          onDirectDelete={async () => {
            if (smartDeleteTarget.entityType === 'logical_model' && smartDeleteTarget.logical) {
              const target = smartDeleteTarget.logical;
              const res = await deleteLogicalModel(target.id);
              if (!res.success) {
                failNotice(res.error?.message || '删除失败');
                return false;
              }
              okNotice(`已删除「${target.name}」，连带 ${res.data.offeringsDeleted} 条上游线路`);
              return true;
            }
            if (smartDeleteTarget.entityType === 'offering' && smartDeleteTarget.logical && smartDeleteTarget.offering) {
              const res = await deleteModelOffering(smartDeleteTarget.logical.id, smartDeleteTarget.offering.id);
              if (!res.success) {
                failNotice(res.error?.message || '线路未删除，请刷新列表后重试');
                return false;
              }
              return true;
            }
            return false;
          }}
          onDeleted={async (result) => {
            const target = smartDeleteTarget;
            setSmartDeleteTarget(null);
            if (target.entityType === 'logical_model') {
              setItems((prev) => prev?.filter((x) => x.id !== target.id) || null);
              if (expanded === target.id || selectedItem?.id === target.id) closeDetail();
              if (result.detachedSummary.length > 0) {
                okNotice(`已删除「${target.name}」：${result.detachedSummary.join('；')}`);
              }
              await reload();
            } else {
              await refreshRoutes();
              okNotice(`已删除线路「${target.name}」${result.detachedSummary.length > 0 ? `：${result.detachedSummary.join('；')}` : ''}`);
            }
          }}
        />
      ) : null}

      {cleanupOpen ? (
        <CleanupDisabledDialog
          scope="offerings"
          onClose={() => setCleanupOpen(false)}
          onCleaned={async (res) => {
            setCleanupOpen(false);
            okNotice(res.message);
            await reload();
          }}
        />
      ) : null}

      {pinnedSyncOpen ? (
        <PinnedSyncDialog
          initialPreview={pinnedSyncPreview}
          onClose={() => setPinnedSyncOpen(false)}
          onSynced={async (res) => {
            setPinnedSyncOpen(false);
            okNotice(res.message);
            await reload();
          }}
        />
      ) : null}
    </PageShell>
  );
}

// ── 列表行的版式常量 ──────────────────────────────────────────────
// 列定义走同一 CSS 规则：宽屏对齐列头，容器不足时按行重排，不能让名称列缩到零。
const ROW_GRID: React.CSSProperties = {
  display: 'grid',
  alignItems: 'center',
  gap: GAP.normal,
  padding: `${GAP.section}px ${CARD_PADDING}px`,
};
const ROW_HEAD: React.CSSProperties = { background: 'var(--bg-base)', paddingTop: GAP.normal, paddingBottom: GAP.normal };
const COL_CAP: React.CSSProperties = { ...METRIC_CAPTION, fontSize: 'var(--fs-secondary)', whiteSpace: 'normal', overflowWrap: 'anywhere' };

/**
 * 团队授权只给数量，不平铺名字。
 *
 * 平铺的写法在样例数据下看着挺好（「研发、产品」），一旦部门多起来或者名字长起来
 * 就会把整行撑爆，而列宽是定死的。数量不会变长，名字留在展开态里看。
 */
function describeScope(allowedAppCallerCodes: string[]): string {
  return allowedAppCallerCodes.length === 0 ? '全部 appCaller' : `限 ${allowedAppCallerCodes.length} 个 appCaller`;
}

type RouteView = {
  id: string;
  offering: ModelOfferingItem;
  label: string;
  providerName?: string | null;
  upstreamModelId?: string | null;
  price: string;
  /** 价格是不是真有值。没值时那一格是说明文字，不该用等宽排版——中文在等宽下发虚。 */
  priced: boolean;
  priceOrigin: string;
  protocol: string;
  priority: number;
  weight: number;
  governance: string;
  health: RouteHealth;
  roleLabel: string;
};

/**
 * 把一个逻辑模型的 Offering 列表翻译成「线路」——列表上一条线路一行。
 *
 * 单价取的是这条线路指向的那个物理模型自己的价格：同一个模型走官网和走中转单价不同，
 * 不折算成一个统一价（用户口径：几条线路就报几个价，统计诚实即可）。
 * Exchange 线路当前没有价格字段，如实写「未登记」，不拿别处的价顶上。
 */
function describeRoutes(item: LogicalModelItem, models: ModelItem[]): RouteView[] {
  // 排队名次由服务端下发（CallTracePlanner，与运行时 GatewayRouteSelection 由行为对照测试钉死）。
  // 这里**不再自己判**谁在扛流量：此前那份「enabled && healthStatus === 0」比运行时严——
  // 运行时照样会用降级线路，只是把它排在健康的后面，于是全部降级时页面显示「没有主」，
  // 而实际一直有一条在承接。判据分裂三份，漂了也没人发现。
  const modelById = new Map(models.map((model) => [model.id, model]));
  const ordered = [...item.offerings].sort(
    (a, b) => (a.queuePosition || 999) - (b.queuePosition || 999) || a.priority - b.priority || a.id.localeCompare(b.id));
  const liveId = ordered.find((x) => x.queuePosition === 1)?.id ?? null;

  return ordered.map((offering) => {
    const model = offering.targetKind === 'model' ? modelById.get(offering.targetId) : undefined;
    /*
      不参与排队有三种成因，下一步完全不同，所以不能合成一个「熔断」：
        线路自己被停用  → 去把这条线路启用回来；
        上游被停用      → 去把那个模型或 Provider 启用回来，**没有任何冷却能让它自愈**；
        连续失败被摘掉  → 什么都不用做，冷却期满系统会自己拿一条真实请求去试探。
      判的是状态（enabled / targetUsable），不是 skipReason 那句中文——匹配文案的话，
      文案一改判据就悄悄失灵。顺序与服务端 CallTracePlanner.SkipReason 逐条对齐。
    */
    const health: RouteHealth = offering.skipReason
      ? (!offering.enabled ? 'disabled' : offering.targetUsable === false ? 'blocked' : 'down')
      : offering.id === liveId ? 'live'
      : 'standby';
    return {
      id: offering.id,
      offering,
      label: offering.providerName || offering.targetName || offering.targetId,
      providerName: offering.providerName,
      upstreamModelId: offering.upstreamModelId,
      price: formatRoutePrice(model),
      priced: hasPrice(model),
      priceOrigin: describePriceOrigin(model),
      protocol: offering.protocol || '继承目标',
      priority: offering.priority,
      weight: offering.weight,
      governance: offering.maxConcurrency ? `并发 ${offering.maxConcurrency}` : '并发继承上游',
      health,
      roleLabel: offering.skipReason
        ? (!offering.enabled ? '已停用' : offering.targetUsable === false ? '上游停用' : '熔断')
        : offering.id === liveId ? '主' : '备',
    };
  });
}

function hasPrice(model: ModelItem | undefined): boolean {
  if (!model) return false;
  return model.pricePerCall != null || model.inputPricePerMillion != null || model.outputPricePerMillion != null;
}

/** 单价文案。没登记就说没登记——缺价不挡调用，但也不能假装有价。 */
function formatRoutePrice(model: ModelItem | undefined): string {
  if (!model) return '单价未登记';
  if (model.pricePerCall != null) return `${formatUsd(model.pricePerCall)} / 次`;
  const input = model.inputPricePerMillion;
  const output = model.outputPricePerMillion;
  if (input == null && output == null) return '单价未登记';
  return `${input == null ? '—' : formatUsd(input)} / ${output == null ? '—' : formatUsd(output)}`;
}

function describePriceOrigin(model: ModelItem | undefined): string {
  if (!model) return '单价未登记';
  if (model.priceCurrency && model.priceCurrency !== 'USD') return `价格按 ${model.priceCurrency} 记，未换算成美金`;
  if (!hasPrice(model)) return '单价未登记，这条线路的调用算不出钱';
  const source = model.priceSource === 'upstream' ? '上游返回'
    : model.priceSource === 'admin' ? '人工录入'
    : model.priceSource === 'migrated' ? '历史价换算' : '来源不详';
  const age = model.priceAgeDays == null ? '' : `，${model.priceAgeDays} 天前取的`;
  return `价格${source}${age}${model.priceStale ? '（已过复核期）' : ''}`;
}

type HealthSummary = { text: string; dot: string; tone: 'ok' | 'warn'; advice?: string };

/** 一行只给一句结论：要不要管。细节留给展开态。 */
function summarizeHealth(item: LogicalModelItem, routes: RouteView[]): HealthSummary {
  if (!item.enabled) return { text: '已停用', dot: 'var(--text-muted)', tone: 'ok' };
  if (routes.length === 0) {
    return { text: '没有上游', dot: 'var(--warn)', tone: 'warn', advice: '这个模型下面还没有上游线路，它不会承接任何请求。先添加一条上游。' };
  }
  const down = routes.filter((x) => x.health === 'down');
  // 上游被停用要单独说：它不会自愈，等冷却是白等（第 60 轮 review）。
  const blocked = routes.filter((x) => x.health === 'blocked');
  const live = routes.find((x) => x.health === 'live');
  if (blocked.length > 0 && live) {
    return {
      text: '有线路等人处理',
      dot: 'var(--warn)',
      tone: 'warn',
      advice: `${blocked.map((x) => x.label).join('、')} 指向的上游模型或 Provider 被停用了，流量正走 ${live.label}。`
        + '这一条不会自己回来——去上游页把那个模型或它的 Provider 启用回来。',
    };
  }
  if (down.length > 0 && live) {
    return {
      text: '已自动切走',
      dot: 'var(--warn)',
      tone: 'warn',
      advice: `${down.map((x) => x.label).join('、')} 连续失败已被摘掉，流量正走 ${live.label}。冷却期满后系统会拿一条真实请求去试探，成功就自己回来，不用等人处理。`,
    };
  }
  if (!live) {
    if (routes.every((route) => route.health === 'disabled')) {
      return {
        text: '线路已手动停用',
        dot: 'var(--warn)',
        tone: 'warn',
        advice: '所有上游线路都已手动停用，这个模型当前不会承接请求。请在下方启用至少一条线路；手动停用不会在冷却后自动恢复。',
      };
    }
    return blocked.length > 0
      ? {
          text: '无可用线路',
          dot: 'var(--err)',
          tone: 'warn',
          advice: `所有上游线路都不可用，这个模型当前会解析失败。其中 ${blocked.map((x) => x.label).join('、')} `
            + '是上游模型或 Provider 被停用了——去上游页把它启用回来，等冷却没有用。',
        }
      : {
          text: '无可用线路',
          dot: 'var(--err)',
          tone: 'warn',
          advice: '这个模型当前没有可用线路。手动停用的线路需要在下方重新启用；'
            + '连续失败的线路才会在冷却后试探恢复，也可点「手动恢复」不等冷却。若仍不可用，请检查上游密钥与配额。',
        };
  }
  if (routes.length === 1) return { text: '正常 · 单线路', dot: 'var(--ok)', tone: 'ok' };
  return { text: '正常', dot: 'var(--ok)', tone: 'ok' };
}

function resolveCatalogTier(item: LogicalModelItem): LogicalModelCatalogTier {
  if (item.catalogTier === 'builtin_service') return 'builtin_service';
  if (item.catalogTier === 'pinned_model') return 'pinned_model';
  if (item.isDefaultForType || item.identityKind === 'stable' || item.publicId.startsWith('default-')) {
    return 'builtin_service';
  }
  return 'pinned_model';
}

/** 合计只包含已计价部分；同时支持 USD 与 CNY（豆包/火山方舟）原币展示。 */
function formatUsageCost(usdValue: number, cnyValue: number, unpricedCalls: number): string {
  const parts: string[] = [];
  if (Number.isFinite(usdValue) && usdValue > 0) parts.push(formatUsd(usdValue));
  if (Number.isFinite(cnyValue) && cnyValue > 0) parts.push(formatCny(cnyValue));
  if (parts.length > 0) {
    const joined = parts.join(' + ');
    return unpricedCalls > 0 ? `部分 ${joined}` : joined;
  }
  if (unpricedCalls > 0) return '费用未知';
  return '$0.00';
}

function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '$0.00';
  return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

function formatCny(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '¥0.00';
  return value < 0.01 ? `¥${value.toFixed(4)}` : `¥${value.toFixed(2)}`;
}

function formatCount(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(1)} 万`;
  return value.toLocaleString('en-US');
}
