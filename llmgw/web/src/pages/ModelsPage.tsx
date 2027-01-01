/*
  上游模型页（控制台 A3，设计稿 DSN-7D11579A，待办 F2–F6、F11，验收 A-01–A-22、A-34–A-36、A-43）。
  - 按供应方分组折叠，每组默认展开前 10 个型号，其余折叠为「显示其余 N 个型号」；
  - 筛选、搜索、打开的抽屉与详情分页全部写入 URL 查询参数，关闭抽屉后列表筛选、折叠与滚动位置保持不变；
  - 完整保留既有治理能力：补价（含旧池回滚备份）、导入到网关平台、专属密钥替换与清除、能力与参数模板维护、生图尺寸控制、查看关联供应方。
*/
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Activity, AlertTriangle, ArrowRight, Check, ChevronDown, Clock, Copy, Download,
  KeyRound, Layers, MoreHorizontal, Pencil, Plus, Power, RefreshCw, Trash2, Wallet, X, Zap,
} from 'lucide-react';
import {
  claimModelToGateway,
  deleteModel,
  deleteModelApiKey,
  getModelKeyUsage,
  getModels,
  getParameterCapabilitiesMeta,
  getPlatforms,
  setModelEnabled,
} from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { buildLogListHref } from '@/lib/logNavigation';
import { useDialogs } from '@/components/ConfirmDialog';
import { ModelPricingDrawer } from '@/components/ModelPricingDrawer';
import type { ModelItem, ParameterCapabilityTemplateItem, PlatformItem } from '@/lib/types';
import type { ModelKeyUsage } from '@/lib/keyLoopTypes';
import {
  Dot, LoadState, Menu, PageHead, SearchBox, Seg, Tag, UpstreamTabs,
  fingerprintTail, fmtCalls, fmtWhen, useQuery,
} from '@/components/a3/kit';
import { ReplaceKeyDrawer, RotationDrawer, type KeyTarget } from '@/components/a3/KeyFlow';
import { isWithin24Hours } from '@/lib/providerHealthPolicy';
import {
  MODEL_PURPOSES,
  PROVIDER_CALL_STATUS_LABELS,
  buildModelRow,
  hostOf,
  type ModelRow,
} from '@/components/a3/modelShared';
import {
  BulkCapabilitiesDrawer,
  BulkKeyDrawer,
  BulkPricingDrawer,
  CreateModelDrawer,
  ModelDetailDrawer,
  capDisplayLabel,
  fmtPriceNum,
  priceSourceText,
  protocolLabel,
  providerLetter,
  type CreatedFeedback,
} from '@/components/a3/ModelsDrawers';
import { CleanupDisabledDialog, SmartDeleteDialog } from '@/components/a3/SmartDeleteDialog';
import { AutoPricingCollectDrawer } from '@/components/a3/AutoPricingCollectDrawer';
import './ModelsPage.css';

type StatusFilter = 'all' | 'on' | 'unpriced' | 'pending' | 'off';
type KeyFilter = 'all' | 'inherit' | 'own' | 'missing';

const GROUP_DEFAULT_LIMIT = 10;
const STATUS_KEYS = new Set<StatusFilter>(['all', 'on', 'unpriced', 'pending', 'off']);
const KEY_FILTER_KEYS = new Set<KeyFilter>(['all', 'inherit', 'own', 'missing']);
const KEY_FILTER_LABELS: Record<KeyFilter, string> = {
  all: '全部',
  inherit: '继承',
  own: '专属',
  missing: '未配置',
};

function matchesStatus(row: ModelRow, status: StatusFilter): boolean {
  if (status === 'on') return row.model.enabled;
  if (status === 'off') return !row.model.enabled;
  if (status === 'unpriced') return row.unpriced;
  if (status === 'pending') return row.pending;
  return true;
}

function matchesKeyFilter(row: ModelRow, filter: KeyFilter): boolean {
  if (filter === 'inherit') return row.keyMode === 'inherit';
  if (filter === 'own') return row.keyMode === 'own';
  if (filter === 'missing') return row.keyState === 'missing' || row.keyState === 'unreadable';
  return true;
}

/**
 * 「不计入限额」的精确归因：区分币种非 USD 与单价只配了一半，给出可执行的下一步
 * （跨模块契约：GatewayDataDomainGuardTests 按字面量核对本函数与 title 接线）。
 */
function unbillableReason(model: {
  priceCurrency?: string | null;
  inputPricePerMillion?: number | null;
  outputPricePerMillion?: number | null;
  pricePerCall?: number | null;
}): string {
  const currency = (model.priceCurrency ?? '').trim().toUpperCase();
  if (currency !== 'USD') {
    return currency.length > 0
      ? `价格记的是 ${currency}，不是美金口径，这条模型的调用不会计入用量与限额。去把它换算成美金再填一次`
      : '这份价格没有登记币种，无从判断是不是美金口径，所以不计入用量与限额。补上币种再看';
  }

  if (model.pricePerCall != null) {
    return '按次价已配齐，却仍判为不计入——这多半是别的字段有问题，去看这条模型的完整价格配置';
  }

  const missing: string[] = [];
  if (model.inputPricePerMillion == null) missing.push('输入价');
  if (model.outputPricePerMillion == null) missing.push('输出价');
  if (missing.length > 0) {
    return `币种是美金，但价格只配了一半（缺${missing.join('与')}）。缺一项整笔就算不出钱，`
      + '所以这条模型的调用不计入用量与限额。把缺的那一项补上即可';
  }

  return '这条模型的调用不会计入用量与限额，而价格看上去是配齐的——去看它的完整价格配置';
}

function PriceCell({ row, canWrite, onFill }: { row: ModelRow; canWrite: boolean; onFill: () => void }) {
  const model = row.model;
  if (row.unpriced) {
    return (
      <>
        <Tag tone="warn">未定价</Tag>
        {canWrite ? (
          <button
            type="button"
            className="a3-inline-act"
            onClick={(e) => {
              e.stopPropagation();
              onFill();
            }}
          >
            补价
          </button>
        ) : null}
      </>
    );
  }

  const sym = (model.priceCurrency ?? 'USD').toUpperCase() === 'CNY' ? '¥' : '$';
  const perCallOnly = model.pricePerCall != null && model.inputPricePerMillion == null && model.outputPricePerMillion == null;
  const stale = Boolean(model.priceStale || (model.priceAgeDays != null && model.priceAgeDays > 30));

  return (
    <span className="a3-num a3-price">
      {perCallOnly ? (
        <>
          {sym}{fmtPriceNum(model.pricePerCall!)}<i>/</i><span className="a3-t2">次</span>
        </>
      ) : (
        <>
          {model.inputPricePerMillion == null ? <span className="a3-t3">—</span> : `${sym}${fmtPriceNum(model.inputPricePerMillion)}`}
          <i>/</i>
          {model.outputPricePerMillion == null ? <span className="a3-t3">—</span> : `${sym}${fmtPriceNum(model.outputPricePerMillion)}`}
        </>
      )}
      {stale ? (
        <span
          className="a3-stale"
          title={`${priceSourceText(model.priceSource)}${model.priceAgeDays != null ? ` · ${model.priceAgeDays} 天未复核` : ' · 待复核'}`}
        >
          <Clock className="a3-ic-sm" />
        </span>
      ) : null}
      {model.priceBillable === false ? (
        <span style={{ marginLeft: 6 }} title={unbillableReason(model)}>
          <Tag tone="warn">不计入限额</Tag>
        </span>
      ) : null}
    </span>
  );
}

function KeyCell({ row, showFingerprint }: { row: ModelRow; showFingerprint: boolean }) {
  if (row.keyState === 'unreadable') return <Tag tone="err">无法解密</Tag>;
  if (row.keyState === 'missing') return <Tag tone="warn">未配置</Tag>;
  return (
    <>
      <span className={row.keyMode === 'own' ? 'a3-t2' : 'a3-t3'}>
        {row.keyMode === 'own' ? '专属' : '继承'}
      </span>
      {showFingerprint && row.keyFingerprint ? (
        <span className="a3-mono a3-t3"> {fingerprintTail(row.keyFingerprint)}</span>
      ) : null}
    </>
  );
}

function StatusCell({ row }: { row: ModelRow }) {
  if (row.usage?.alert) {
    return (
      <span className="a3-st">
        <Dot tone="err" />
        <span className="a3-err">{row.usage.alert}</span>
      </span>
    );
  }
  if (!row.model.enabled) {
    return (
      <span className="a3-st a3-t3">
        <Dot tone="off" />
        已停用
      </span>
    );
  }
  return <span className="a3-t2">启用</span>;
}

type ProviderGroupView = {
  key: string;
  platform?: PlatformItem;
  name: string;
  letter: string;
  tone: 'a' | 'b';
  totalCount: number;
  visibleRows: ModelRow[];
  keyStatusText: string;
  lastCallAt: string | null;
  alert: string | null;
};

export function ModelsPage() {
  const q = useQuery();
  const navigate = useNavigate();
  const { tenant } = useAuth();
  const canWrite = canUseCapability(tenant?.role, 'configWrite');
  const { confirm } = useDialogs();

  // URL 查询参数状态（兼容既有 ?search= 与 ?platformId= 深链）
  const rawStatus = q.get('status') as StatusFilter | null;
  const status: StatusFilter = rawStatus && STATUS_KEYS.has(rawStatus) ? rawStatus : 'all';
  const search = (q.get('q') ?? q.get('search') ?? '').slice(0, 256);
  const providerFilter = q.get('provider') ?? q.get('platformId') ?? '';
  const capFilter = q.get('cap') ?? '';
  const rawKeyFilter = q.get('key') as KeyFilter | null;
  const keyFilter: KeyFilter = rawKeyFilter && KEY_FILTER_KEYS.has(rawKeyFilter) ? rawKeyFilter : 'all';
  const open = q.get('open');
  const tab = q.get('tab') ?? 'cfg';
  const editFlag = q.get('edit') === '1';

  // 数据源状态（带内存 SWR 缓存：切页返回 0ms 秒开，后台静默更新）
  const modelsCacheKey = `models:${tenant?.id ?? 'default'}:${tenant?.role ?? ''}`;
  const cachedModels = useMemo(() => readViewCache<{
    models: ModelItem[];
    platforms: PlatformItem[];
    usage: Array<[string, ModelKeyUsage]>;
    revealFingerprint: boolean;
  }>(modelsCacheKey)?.value ?? null, [modelsCacheKey]);

  const [models, setModels] = useState<ModelItem[] | null>(() => cachedModels?.models ?? null);
  const [platforms, setPlatforms] = useState<PlatformItem[]>(() => cachedModels?.platforms ?? []);
  const [usageByModelId, setUsageByModelId] = useState<Map<string, ModelKeyUsage>>(
    () => new Map(cachedModels?.usage ?? []),
  );
  const [revealFingerprint, setRevealFingerprint] = useState(() => cachedModels?.revealFingerprint ?? true);
  const [capabilityTemplates, setCapabilityTemplates] = useState<ParameterCapabilityTemplateItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // 视图交互状态（关闭抽屉时保留原位）
  const [picked, setPicked] = useState<Set<string>>(() => new Set((q.get('pick') ?? '').split(',').filter(Boolean)));
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [expandedAllGroups, setExpandedAllGroups] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ el: HTMLElement; row: ModelRow } | null>(null);
  const [filterDrop, setFilterDrop] = useState<{ kind: 'provider' | 'cap' | 'key'; el: HTMLElement } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [autoPricingOpen, setAutoPricingOpen] = useState(false);
  const [smartDeleteModel, setSmartDeleteModel] = useState<ModelItem | null>(null);
  const [feedback, setFeedback] = useState<CreatedFeedback | null>(null);

  useEffect(() => {
    let alive = true;
    getParameterCapabilitiesMeta()
      .then((res) => {
        if (alive && res.success) setCapabilityTemplates(res.data.templates ?? []);
      })
      .catch(() => { /* 参数模板为增强项，读不到不阻塞列表 */ });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    if (models !== null) setReloading(true);

    Promise.all([
      getModels({}),
      getPlatforms().catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '' } })),
      getModelKeyUsage().catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '' } })),
    ])
      .then(([modelsRes, platformsRes, usageRes]) => {
        if (!alive) return;
        if (!modelsRes.success) {
          setLoadError(modelsRes.error?.message || '模型目录读取失败');
          return;
        }
        const nextModels = modelsRes.data.items ?? [];
        setModels(nextModels);
        const nextPlatforms = platformsRes.success && platformsRes.data?.items ? platformsRes.data.items : platforms;
        if (platformsRes.success && platformsRes.data?.items) {
          setPlatforms(platformsRes.data.items);
        }
        let nextUsage = usageByModelId;
        let nextReveal = revealFingerprint;
        if (usageRes.success && usageRes.data?.items) {
          const nextMap = new Map<string, ModelKeyUsage>();
          for (const u of usageRes.data.items) nextMap.set(u.modelId, u);
          nextUsage = nextMap;
          nextReveal = usageRes.data.revealFingerprint !== false;
          setUsageByModelId(nextMap);
          setRevealFingerprint(nextReveal);
        }
        writeViewCache(modelsCacheKey, {
          models: nextModels,
          platforms: nextPlatforms,
          usage: Array.from(nextUsage.entries()),
          revealFingerprint: nextReveal,
        });
      })
      .catch(() => {
        if (alive) setLoadError('模型目录读取中断，请重试');
      })
      .finally(() => {
        if (alive) setReloading(false);
      });

    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadTick]);

  const reloadAll = useCallback((message?: string) => {
    if (message) setFeedback({ message, tone: 'neutral' });
    setReloadTick((n) => n + 1);
  }, []);

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformItem>();
    for (const p of platforms) map.set(p.id, p);
    return map;
  }, [platforms]);

  const rows = useMemo<ModelRow[]>(() => {
    if (!models) return [];
    return models.map((m) => buildModelRow(
      m,
      m.platformId ? platformById.get(m.platformId) : undefined,
      usageByModelId.get(m.id),
    ));
  }, [models, platformById, usageByModelId]);

  // 清除已被删除的已勾选 ID
  useEffect(() => {
    if (!models) return;
    const valid = new Set(models.map((m) => m.id));
    setPicked((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [models]);

  // 支持 URL ?menu=<modelId> 直达展开行菜单
  useEffect(() => {
    const menuId = q.get('menu');
    if (!menuId || !rows.length) return;
    const target = rows.find((r) => r.model.id === menuId);
    const el = document.querySelector<HTMLElement>(`[data-a3="model-row"][data-id="${CSS.escape(menuId)}"] [data-a3="row-more"]`);
    if (target && el) setMenu({ el, row: target });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length]);

  const counts = useMemo(() => {
    let on = 0;
    let unpriced = 0;
    let pending = 0;
    let off = 0;
    for (const r of rows) {
      if (r.model.enabled) on += 1;
      else off += 1;
      if (r.unpriced) unpriced += 1;
      if (r.pending) pending += 1;
    }
    return { all: rows.length, on, unpriced, pending, off };
  }, [rows]);

  const availableCapabilities = useMemo(() => {
    const set = new Set<string>();
    for (const p of MODEL_PURPOSES) set.add(p.code);
    for (const r of rows) {
      for (const c of r.caps) set.add(c);
    }
    return Array.from(set);
  }, [rows]);

  const normalizedSearch = search.trim().toLowerCase();
  const visibleRows = useMemo(() => rows.filter((row) => {
    if (!matchesStatus(row, status)) return false;
    if (providerFilter) {
      const pid = row.model.platformId || '__unassigned__';
      if (pid !== providerFilter) return false;
    }
    if (capFilter && !row.caps.includes(capFilter)) return false;
    if (!matchesKeyFilter(row, keyFilter)) return false;
    if (normalizedSearch) {
      const hay = `${row.model.id} ${row.model.name ?? ''} ${row.model.modelName} ${row.platform?.name ?? ''}`.toLowerCase();
      if (!hay.includes(normalizedSearch)) return false;
    }
    return true;
  }), [rows, status, providerFilter, capFilter, keyFilter, normalizedSearch]);

  const hasActiveFilters = status !== 'all'
    || normalizedSearch.length > 0
    || Boolean(providerFilter)
    || Boolean(capFilter)
    || keyFilter !== 'all';

  const groups = useMemo<ProviderGroupView[]>(() => {
    const totalByKey = new Map<string, ModelRow[]>();
    for (const r of rows) {
      const key = r.model.platformId || '__unassigned__';
      const list = totalByKey.get(key) ?? [];
      list.push(r);
      totalByKey.set(key, list);
    }

    const visibleByKey = new Map<string, ModelRow[]>();
    for (const r of visibleRows) {
      const key = r.model.platformId || '__unassigned__';
      const list = visibleByKey.get(key) ?? [];
      list.push(r);
      visibleByKey.set(key, list);
    }

    const orderedKeys: string[] = [];
    for (const p of platforms) {
      if (totalByKey.has(p.id)) orderedKeys.push(p.id);
    }
    for (const key of totalByKey.keys()) {
      if (!orderedKeys.includes(key)) orderedKeys.push(key);
    }

    const out: ProviderGroupView[] = [];
    orderedKeys.forEach((key, index) => {
      const allInGroup = totalByKey.get(key) ?? [];
      const visInGroup = visibleByKey.get(key) ?? [];
      if (hasActiveFilters && visInGroup.length === 0) return;

      const platform = key !== '__unassigned__' ? platformById.get(key) : undefined;
      const name = platform?.name ?? (key === '__unassigned__' ? '未关联供应方' : key);
      const keyStatus = platform?.keyStatus;
      const keyStatusText = keyStatus === 'unreadable'
        ? '密钥无法解密'
        : keyStatus === 'missing' || (platform && !platform.hasKey)
          ? '密钥未配置'
          : '密钥已配置';

      let latestCall: string | null = platform?.recentCallAt ?? null;
      let firstModelAlert: string | null = null;
      for (const r of allInGroup) {
        if (r.usage?.lastCallAt && (!latestCall || r.usage.lastCallAt > latestCall)) {
          latestCall = r.usage.lastCallAt;
        }
        if (!firstModelAlert && r.usage?.alert) firstModelAlert = r.usage.alert;
      }

      const providerAlert = keyStatus === 'unreadable'
        ? '密钥无法解密'
        : platform?.recentCallStatus && isWithin24Hours(platform.recentCallAt) && PROVIDER_CALL_STATUS_LABELS[platform.recentCallStatus]
          ? PROVIDER_CALL_STATUS_LABELS[platform.recentCallStatus]
          : firstModelAlert;

      out.push({
        key,
        platform,
        name,
        letter: providerLetter(name),
        tone: index % 2 === 0 ? 'a' : 'b',
        totalCount: allInGroup.length,
        visibleRows: visInGroup,
        keyStatusText,
        lastCallAt: latestCall,
        alert: providerAlert ?? null,
      });
    });
    return out;
  }, [rows, visibleRows, platforms, platformById, hasActiveFilters]);

  const providerGroupCount = useMemo(() => {
    const ids = new Set<string>();
    for (const r of rows) {
      if (r.model.platformId) ids.add(r.model.platformId);
    }
    return ids.size || platforms.length;
  }, [rows, platforms.length]);

  const showFingerprint = canWrite && revealFingerprint;

  function setSearchValue(next: string) {
    q.set({ q: next ? next.slice(0, 256) : null, search: null });
  }

  function clearFilters() {
    q.set({ status: null, q: null, search: null, provider: null, platformId: null, cap: null, key: null });
  }

  function openModel(modelId: string, nextTab = 'cfg', edit = false) {
    q.set({
      open: modelId,
      tab: nextTab === 'cfg' ? null : nextTab,
      edit: edit ? '1' : null,
      rt: null,
      createTab: null,
      createProvider: null,
    });
  }

  function openPricing(modelId: string) {
    q.set({ open: `price-${modelId}`, tab: null, edit: null });
  }

  function openReplaceKey(modelId: string) {
    q.set({ open: `key-${modelId}`, tab: null, edit: null });
  }

  function closeDrawer() {
    q.set({ open: null, tab: null, edit: null, rt: null, createTab: null, createProvider: null });
  }

  function togglePick(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleGroupCollapse(groupKey: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }

  function toggleGroupShowAll(groupKey: string) {
    setExpandedAllGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }

  function updateLocalModel(updated: ModelItem, message?: string) {
    setModels((prev) => (prev ? prev.map((x) => (x.id === updated.id ? updated : x)) : prev));
    if (message) setFeedback({ message, tone: 'neutral' });
  }

  function handleCopyId(modelName: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(modelName);
    }
    setFeedback({ message: `已复制型号标识 ${modelName}`, tone: 'neutral' });
  }

  async function handleClaim(model: ModelItem) {
    if (!canWrite || busyId) return;
    setBusyId(model.id);
    try {
      const res = await claimModelToGateway(model.id);
      if (res.success) {
        updateLocalModel(res.data, `已将「${res.data.name || res.data.modelName}」导入网关平台`);
      } else {
        setFeedback({ message: res.error?.message || '导入到平台没有成功', tone: 'warn' });
      }
    } catch {
      setFeedback({ message: '导入请求中断，请刷新后核对', tone: 'warn' });
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleEnabled(model: ModelItem) {
    if (!canWrite || busyId) return;
    setBusyId(model.id);
    try {
      const res = await setModelEnabled(model.id, !model.enabled);
      if (res.success) {
        updateLocalModel(res.data, `已${res.data.enabled ? '启用' : '停用'}型号「${res.data.name || res.data.modelName}」`);
      } else {
        setFeedback({ message: res.error?.message || '状态切换没有成功', tone: 'warn' });
      }
    } catch {
      setFeedback({ message: '状态切换请求中断，请刷新后核对', tone: 'warn' });
    } finally {
      setBusyId(null);
    }
  }

  async function handleClearKey(model: ModelItem) {
    if (!canWrite || busyId) return;
    const label = model.name || model.modelName;
    const ok = await confirm({
      title: `清除「${label}」的模型专属密钥？`,
      description: '清除后这个型号会退回继承所属供应方的通讯密钥。',
      tone: 'danger',
      confirmLabel: '清除密钥',
    });
    if (!ok) return;
    setBusyId(model.id);
    try {
      const res = await deleteModelApiKey(model.id);
      if (res.success) {
        reloadAll(`已清除「${label}」的专属密钥，已退回继承供应方密钥`);
      } else {
        setFeedback({ message: res.error?.message || '清除专属密钥没有成功', tone: 'warn' });
      }
    } catch {
      setFeedback({ message: '清除密钥请求中断，请刷新核对', tone: 'warn' });
    } finally {
      setBusyId(null);
    }
  }

  function handleDelete(model: ModelItem) {
    if (!canWrite || busyId) return;
    setSmartDeleteModel(model);
  }

  const pickedRows = useMemo(
    () => rows.filter((r) => picked.has(r.model.id)),
    [rows, picked],
  );

  async function handleBulkDisable() {
    if (!canWrite || busyId || pickedRows.length === 0) return;
    const enabledTargets = pickedRows.filter((r) => r.model.enabled);
    const toEnable = enabledTargets.length === 0;
    const targets = toEnable ? pickedRows : enabledTargets;
    const actionLabel = toEnable ? '启用' : '停用';
    const ok = await confirm({
      title: `${actionLabel}已选的 ${targets.length} 个型号？`,
      description: toEnable
        ? '启用后关联的公开模型可恢复向这些型号分发流量。'
        : '停用后公开模型路由将自动避开这些型号，可随时重新启用。',
      tone: toEnable ? undefined : 'danger',
      confirmLabel: actionLabel,
    });
    if (!ok) return;
    setBusyId('bulk-toggle');
    let succeeded = 0;
    const updatedMap = new Map<string, ModelItem>();
    for (const r of targets) {
      try {
        const res = await setModelEnabled(r.model.id, toEnable);
        if (res.success) {
          succeeded += 1;
          updatedMap.set(res.data.id, res.data);
        }
      } catch {
        /* 单条失败在汇总里反映 */
      }
    }
    setBusyId(null);
    if (updatedMap.size > 0) {
      setModels((prev) => (prev ? prev.map((m) => updatedMap.get(m.id) ?? m) : prev));
    }
    setPicked(new Set());
    setFeedback({
      message: `已${actionLabel} ${succeeded} / ${targets.length} 个型号`,
      tone: succeeded === targets.length ? 'neutral' : 'warn',
    });
  }

  // 初次读取与读取失败态（A-06：保留页头与页签稳住壳体坐标，只在表区渲染骨架或失败重试）
  if (!models) {
    return (
      <div className="a3-page" data-a3="models-page">
        <PageHead
          title="上游模型"
          actions={canWrite ? (
            <>
              <button type="button" className="a3-btn" disabled>
                <Download className="a3-ic-sm" />从上游导入
              </button>
              <button type="button" className="a3-btn is-primary" data-a3="add-model" disabled>
                <Plus className="a3-ic-sm" />添加模型
              </button>
            </>
          ) : undefined}
        />
        <UpstreamTabs active="models" />
        <LoadState error={loadError} onRetry={loadError ? () => reloadAll() : undefined} variant="table" columns={6} />
      </div>
    );
  }

  // 当前激活的右侧抽屉解析
  const activeDetailRow = open && !open.startsWith('price-') && !open.startsWith('key-') && !['create', 'rotation', 'bulk-price', 'bulk-caps', 'bulk-key'].includes(open)
    ? rows.find((r) => r.model.id === open)
    : undefined;
  const activeDetailTone = activeDetailRow
    ? (groups.find((g) => g.key === (activeDetailRow.model.platformId || '__unassigned__'))?.tone ?? 'a')
    : 'a';
  const activePriceRow = open?.startsWith('price-')
    ? rows.find((r) => r.model.id === open.slice(6))
    : undefined;
  const activeKeyRow = open?.startsWith('key-')
    ? rows.find((r) => r.model.id === open.slice(4))
    : undefined;

  const allVisibleChecked = visibleRows.length > 0 && visibleRows.every((r) => picked.has(r.model.id));
  const selectedProviderName = providerFilter
    ? (providerFilter === '__unassigned__' ? '未关联供应方' : (platformById.get(providerFilter)?.name ?? providerFilter))
    : '全部';
  const selectedCapLabel = capFilter ? capDisplayLabel(capFilter) : '全部';

  return (
    <div className="a3-page" data-a3="models-page" data-ready="true">
      <PageHead
        title="上游模型"
        meta={(
          <>
            <span><b>{counts.all}</b> 个型号</span>
            <span>来自 <b>{providerGroupCount}</b> 个供应方</span>
            <span><b>{counts.on}</b> 个启用</span>
          </>
        )}
        actions={(
          <>
            <button
              type="button"
              className="a3-btn is-ghost lg-mobile-hide-secondary"
              disabled={reloading}
              onClick={() => reloadAll()}
            >
              <RefreshCw className="a3-ic-sm" />
              {reloading ? '正在同步…' : '同步上游'}
            </button>
            {canWrite ? (
              <>
                <button
                  type="button"
                  className="a3-btn"
                  onClick={() => q.set({ open: 'create', createTab: 'reg' })}
                >
                  <Download className="a3-ic-sm" />从上游导入
                </button>
                <button
                  type="button"
                  className="a3-btn is-primary"
                  data-a3="add-model"
                  onClick={() => q.set({ open: 'create' })}
                >
                  <Plus className="a3-ic-sm" />添加模型
                </button>
              </>
            ) : null}
          </>
        )}
      />

      <UpstreamTabs active="models" counts={{ providers: platforms.length, models: counts.all }} />

      {counts.unpriced > 0 ? (
        <div className="a3-notice" role="status" data-a3="notice-unpriced">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">
            <b>{counts.unpriced}</b> 个型号还没有价格，它们的调用费用会记为“未知”，不计入预算与限额。
          </span>
          {canWrite ? (
            <button
              type="button"
              className="a3-link is-accent"
              data-a3="auto-collect-pricing"
              onClick={() => setAutoPricingOpen(true)}
            >
              自动采集补价
            </button>
          ) : null}
          <button
            type="button"
            className="a3-link"
            data-a3="only-unpriced"
            onClick={() => q.set({ status: 'unpriced' })}
          >
            只看未定价<ArrowRight className="a3-ic-sm" />
          </button>
        </div>
      ) : null}

      {loadError ? (
        <div className="a3-notice is-err" role="alert">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">读取失败：{loadError}</span>
          <button type="button" className="a3-link" onClick={() => reloadAll()}>重试</button>
        </div>
      ) : null}
      {feedback ? (
        <div className={`a3-notice${feedback.tone === 'warn' ? '' : ' is-neutral'}`} role="status">
          <span className="a3-grow">
            {feedback.message}
            {feedback.whitelistMessage && !feedback.message.includes(feedback.whitelistMessage)
              ? `（${feedback.whitelistMessage}）`
              : ''}
          </span>
          {feedback.publicId ? (
            <Link className="a3-link is-accent" to={`/logical-models?publicId=${encodeURIComponent(feedback.publicId)}`}>
              查看公开模型
            </Link>
          ) : null}
          <button type="button" className="a3-iconbtn is-sm" aria-label="关闭提示" onClick={() => setFeedback(null)}>
            <X className="a3-ic-sm" />
          </button>
        </div>
      ) : null}

      <div className="a3-toolbar">
        <SearchBox
          testid="search"
          value={search}
          onChange={setSearchValue}
          placeholder="搜索型号、显示名或上游标识"
          label="搜索型号"
        />

        <Seg<StatusFilter>
          label="状态"
          testid="status-seg"
          value={status}
          onChange={(v) => q.set({ status: v === 'all' ? null : v })}
          items={[
            { key: 'all', label: '全部', n: counts.all },
            { key: 'on', label: '启用', n: counts.on },
            { key: 'unpriced', label: '未定价', n: counts.unpriced },
            { key: 'pending', label: '待导入', n: counts.pending },
            { key: 'off', label: '已停用', n: counts.off },
          ]}
        />

        {canWrite && counts.off > 0 ? (
          <button
            type="button"
            className="a3-btn is-sm"
            onClick={() => setCleanupOpen(true)}
          >
            <Trash2 className="a3-ic-sm" />
            清理已停用型号 ({counts.off})
          </button>
        ) : null}

        <button
          type="button"
          className="a3-drop"
          data-a3="filter-provider"
          onClick={(e) => setFilterDrop({ kind: 'provider', el: e.currentTarget })}
        >
          供应方 <b className="a3-models-drop-val">{selectedProviderName}</b>
          <ChevronDown className="a3-ic-sm" />
        </button>

        <button
          type="button"
          className="a3-drop"
          data-a3="filter-cap"
          onClick={(e) => setFilterDrop({ kind: 'cap', el: e.currentTarget })}
        >
          能力 <b className="a3-models-drop-val">{selectedCapLabel}</b>
          <ChevronDown className="a3-ic-sm" />
        </button>

        <button
          type="button"
          className="a3-drop"
          data-a3="filter-key"
          onClick={(e) => setFilterDrop({ kind: 'key', el: e.currentTarget })}
        >
          密钥 <b>{KEY_FILTER_LABELS[keyFilter]}</b>
          <ChevronDown className="a3-ic-sm" />
        </button>

        {hasActiveFilters ? (
          <span className="a3-end">
            <span className="a3-num">{visibleRows.length} / {counts.all} 个型号</span>
            <button type="button" className="a3-inline-act" onClick={clearFilters}>清除筛选</button>
          </span>
        ) : null}
      </div>

      <div className="a3-table-wrap lg-desktop-only-table">
        <table className="a3-table">
          <colgroup>
            <col style={{ width: 48 }} />
            <col style={{ width: '25%' }} />
            <col className="a3-col-m-caps" style={{ width: '16%' }} />
            <col className="a3-col-m-proto" style={{ width: '8%' }} />
            <col style={{ width: '16%' }} />
            <col className="a3-col-m-key" style={{ width: '11%' }} />
            <col className="a3-col-m-calls" style={{ width: '8%' }} />
            <col style={{ width: '11%' }} />
            <col style={{ width: 100 }} />
          </colgroup>
          <thead>
            <tr>
              <th className="a3-chk">
                <input
                  type="checkbox"
                  className="a3-cb"
                  aria-label="全选"
                  disabled={!canWrite || visibleRows.length === 0}
                  checked={allVisibleChecked}
                  onChange={(e) => setPicked(e.target.checked ? new Set(visibleRows.map((r) => r.model.id)) : new Set())}
                />
              </th>
              <th>型号</th>
              <th className="a3-col-m-caps">能力</th>
              <th className="a3-col-m-proto">协议</th>
              <th>价格 · 每百万 tokens</th>
              <th className="a3-col-m-key">密钥</th>
              <th className="a3-r a3-col-m-calls">7 天调用</th>
              <th>状态</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => {
              const isOpen = !collapsed.has(g.key);
              const showAll = normalizedSearch.length > 0 || expandedAllGroups.has(g.key);
              const hiddenCount = !showAll && g.visibleRows.length > GROUP_DEFAULT_LIMIT
                ? g.visibleRows.length - GROUP_DEFAULT_LIMIT
                : 0;
              const displayedRows = hiddenCount > 0
                ? g.visibleRows.slice(0, GROUP_DEFAULT_LIMIT)
                : g.visibleRows;

              return (
                <Fragment key={g.key}>
                  <tr
                    className="a3-grp"
                    aria-expanded={isOpen}
                    data-a3="group"
                    data-provider={g.name}
                    onClick={() => toggleGroupCollapse(g.key)}
                  >
                    <td colSpan={9}>
                      <div className="a3-grp-in">
                        <ChevronDown className="a3-ic-sm a3-chev" />
                        <span className={`a3-pv is-${g.tone}`}>{g.letter}</span>
                        <span className="a3-grp-name">{g.name}</span>
                        <span className="a3-grp-meta">
                          <span className="a3-num">
                            {hasActiveFilters && g.visibleRows.length !== g.totalCount
                              ? `${g.visibleRows.length} / ${g.totalCount}`
                              : g.totalCount} 个型号
                          </span>
                          <span>{g.keyStatusText}</span>
                          {g.lastCallAt ? <span>最近调用 {fmtWhen(g.lastCallAt)}</span> : null}
                        </span>
                        {g.alert ? <Tag tone="err">{g.alert}</Tag> : null}
                        <span className="a3-grp-acts" onClick={(e) => e.stopPropagation()}>
                          {canWrite && g.platform && g.platform.authority === 'llm_gateway' && g.platform.enabled ? (
                            <button
                              type="button"
                              className="a3-btn is-ghost is-sm"
                              onClick={() => q.set({ open: 'create', createTab: 'reg', createProvider: g.platform!.id })}
                            >
                              <Download className="a3-ic-sm" />从上游导入
                            </button>
                          ) : null}
                          {g.platform ? (
                            <Link
                              className="a3-btn is-ghost is-sm"
                              title="查看供应方"
                              to={`/platforms?open=pv-${encodeURIComponent(g.platform.id)}`}
                            >
                              供应方设置
                            </Link>
                          ) : null}
                        </span>
                      </div>
                    </td>
                  </tr>

                  {isOpen ? displayedRows.map((row) => {
                    const m = row.model;
                    const hasDistinctDisplayName = Boolean(m.name && m.name.trim() && m.name.trim() !== m.modelName);
                    return (
                      <tr
                        key={m.id}
                        className={`a3-row${picked.has(m.id) ? ' is-picked' : ''}${open === m.id ? ' is-open' : ''}`}
                        data-a3="model-row"
                        data-id={m.id}
                        tabIndex={0}
                        aria-label={m.name || m.modelName}
                        aria-expanded={open === m.id}
                        onClick={() => openModel(m.id)}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            openModel(m.id);
                          }
                        }}
                      >
                        <td className="a3-chk" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            className="a3-cb"
                            aria-label={`选择 ${m.modelName}`}
                            disabled={!canWrite}
                            checked={picked.has(m.id)}
                            onChange={() => togglePick(m.id)}
                          />
                        </td>
                        <td>
                          <div className="a3-cell2">
                            {hasDistinctDisplayName ? (
                              <>
                                <span className="a3-main">{m.name}</span>
                                <span className="a3-sub a3-mono">{m.modelName}</span>
                              </>
                            ) : (
                              <span className="a3-main a3-mono-main">{m.modelName}</span>
                            )}
                            {row.pending ? <Tag tone="warn">待导入</Tag> : null}
                          </div>
                        </td>
                        <td className="a3-t2 a3-col-m-caps" title={row.caps.length > 0 ? row.caps.map(capDisplayLabel).join('、') : undefined}>
                          {row.caps.length > 0 ? (
                            <span className="a3-caps-cell">
                              <span className="a3-caps-list">{row.caps.slice(0, 3).map(capDisplayLabel).join('、')}</span>
                              {row.caps.length > 3 ? <span className="a3-caps-more a3-num">+{row.caps.length - 3}</span> : null}
                            </span>
                          ) : (
                            <span className="a3-t3">—</span>
                          )}
                        </td>
                        <td className="a3-col-m-proto">
                          {m.protocol && m.protocol !== 'inherit'
                            ? protocolLabel(m.protocol)
                            : <span className="a3-t3">继承</span>}
                        </td>
                        <td className="a3-keep">
                          <PriceCell row={row} canWrite={canWrite} onFill={() => openPricing(m.id)} />
                        </td>
                        <td className="a3-keep a3-col-m-key">
                          <KeyCell row={row} showFingerprint={showFingerprint} />
                        </td>
                        <td className="a3-r a3-num a3-keep a3-col-m-calls">{fmtCalls(row.usage?.calls7d)}</td>
                        <td className="a3-keep">
                          <StatusCell row={row} />
                        </td>
                        <td className="a3-acts" onClick={(e) => e.stopPropagation()}>
                          <span>
                            {row.pending && canWrite ? (
                              <button
                                type="button"
                                className="a3-btn is-ghost is-sm"
                                disabled={busyId === m.id}
                                onClick={() => void handleClaim(m)}
                              >
                                {busyId === m.id ? '导入中…' : '导入'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="a3-btn is-ghost is-sm"
                                onClick={() => openModel(m.id, 'cfg', canWrite)}
                              >
                                {canWrite ? '编辑' : '查看'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="a3-iconbtn is-sm"
                              aria-label="更多操作"
                              data-a3="row-more"
                              onClick={(e) => setMenu({ el: e.currentTarget, row })}
                            >
                              <MoreHorizontal className="a3-ic-sm" />
                            </button>
                          </span>
                        </td>
                      </tr>
                    );
                  }) : null}

                  {isOpen && hiddenCount > 0 ? (
                    <tr className="a3-more-row" data-a3="group-more">
                      <td />
                      <td colSpan={8}>
                        <button type="button" className="a3-link is-sub" onClick={() => toggleGroupShowAll(g.key)}>
                          <ChevronDown className="a3-ic-sm" />显示其余 {hiddenCount} 个型号
                        </button>
                      </td>
                    </tr>
                  ) : isOpen && normalizedSearch.length === 0 && expandedAllGroups.has(g.key) && g.visibleRows.length > GROUP_DEFAULT_LIMIT ? (
                    <tr className="a3-more-row">
                      <td />
                      <td colSpan={8}>
                        <button type="button" className="a3-link is-sub" onClick={() => toggleGroupShowAll(g.key)}>
                          收起其余 {g.visibleRows.length - GROUP_DEFAULT_LIMIT} 个型号
                        </button>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}

            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={9} className="a3-t2" style={{ height: 120, textAlign: 'center' }}>
                  {counts.all === 0 && !hasActiveFilters ? (
                    canWrite ? (
                      <>
                        还没有登记任何上游模型。
                        <button type="button" className="a3-inline-act" onClick={() => q.set({ open: 'create' })}>
                          添加第一个模型
                        </button>
                      </>
                    ) : '当前租户还没有登记上游模型。'
                  ) : (
                    <>
                      没有符合条件的型号。
                      <button type="button" className="a3-inline-act" onClick={clearFilters}>清除筛选</button>
                    </>
                  )}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="lg-mobile-only-list" data-a3="models-mobile-list">
        {visibleRows.length === 0 ? (
          <div className="a3-notice is-neutral" style={{ margin: 0 }}>
            <span className="a3-grow">
              {counts.all === 0 && !hasActiveFilters ? '还没有登记任何上游模型。' : '没有符合条件的型号。'}
            </span>
            {hasActiveFilters ? (
              <button type="button" className="a3-link" onClick={clearFilters}>清除筛选</button>
            ) : null}
          </div>
        ) : (
          groups.map((g) => {
            const showAll = normalizedSearch.length > 0 || expandedAllGroups.has(g.key);
            const hiddenCount = !showAll && g.visibleRows.length > GROUP_DEFAULT_LIMIT
              ? g.visibleRows.length - GROUP_DEFAULT_LIMIT
              : 0;
            const displayedRows = hiddenCount > 0 ? g.visibleRows.slice(0, GROUP_DEFAULT_LIMIT) : g.visibleRows;
            return (
              <div key={`${g.key}-mobile`} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 4 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <span className={`a3-pv is-${g.tone}`}>{g.letter}</span>
                    <strong style={{ fontSize: 'var(--fs-body)' }}>{g.name}</strong>
                  </span>
                  <span className="a3-t3 a3-small a3-num">{g.visibleRows.length} 个型号</span>
                </div>
                {displayedRows.map((row) => {
                  const m = row.model;
                  return (
                    <article
                      key={`${m.id}-mobile`}
                      className="lg-mcard"
                      data-a3="model-mobile-card"
                      onClick={() => openModel(m.id)}
                    >
                      <div className="lg-mcard-head">
                        {canWrite ? (
                          <input
                            type="checkbox"
                            className="a3-cb"
                            aria-label={`选择 ${m.modelName}`}
                            checked={picked.has(m.id)}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => togglePick(m.id)}
                          />
                        ) : null}
                        <div className="lg-mcard-title-col">
                          <span className="lg-mcard-title a3-mono-main">{m.name && m.name !== m.modelName ? m.name : m.modelName}</span>
                          <span className="lg-mcard-sub">
                            {row.caps.length > 0 ? row.caps.slice(0, 3).map(capDisplayLabel).join(' · ') : '未标注能力'}
                            {row.usage?.calls7d ? ` · 7天 ${fmtCalls(row.usage.calls7d)} 次` : ''}
                          </span>
                        </div>
                        <StatusCell row={row} />
                        <button
                          type="button"
                          className="a3-iconbtn is-sm"
                          aria-label="更多操作"
                          data-a3="mobile-model-more"
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenu({ el: e.currentTarget, row });
                          }}
                        >
                          <MoreHorizontal className="a3-ic-sm" />
                        </button>
                      </div>
                      <div className="lg-mcard-meta" onClick={(e) => e.stopPropagation()}>
                        <PriceCell row={row} canWrite={canWrite} onFill={() => openPricing(m.id)} />
                        <KeyCell row={row} showFingerprint={showFingerprint} />
                      </div>
                    </article>
                  );
                })}
                {hiddenCount > 0 ? (
                  <button type="button" className="a3-btn is-sm" onClick={() => toggleGroupShowAll(g.key)}>
                    显示其余 {hiddenCount} 个型号
                  </button>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {picked.size > 0 ? <div style={{ height: 84 }} aria-hidden="true" /> : null}

      {/* 工具栏筛选下拉弹层 */}
      {filterDrop?.kind === 'provider' ? (
        <Menu anchor={filterDrop.el} onClose={() => setFilterDrop(null)}>
          <button
            type="button"
            className={!providerFilter ? 'is-picked' : undefined}
            onClick={() => { q.set({ provider: null, platformId: null }); setFilterDrop(null); }}
          >
            <Check className="a3-ic-sm" style={{ opacity: !providerFilter ? 1 : 0 }} />全部供应方
          </button>
          {platforms.map((p) => (
            <button
              key={p.id}
              type="button"
              className={providerFilter === p.id ? 'is-picked' : undefined}
              onClick={() => { q.set({ provider: p.id, platformId: null }); setFilterDrop(null); }}
            >
              <Check className="a3-ic-sm" style={{ opacity: providerFilter === p.id ? 1 : 0 }} />
              {p.name}
            </button>
          ))}
        </Menu>
      ) : null}

      {filterDrop?.kind === 'cap' ? (
        <Menu anchor={filterDrop.el} onClose={() => setFilterDrop(null)}>
          <button
            type="button"
            className={!capFilter ? 'is-picked' : undefined}
            onClick={() => { q.set({ cap: null }); setFilterDrop(null); }}
          >
            <Check className="a3-ic-sm" style={{ opacity: !capFilter ? 1 : 0 }} />全部能力
          </button>
          {availableCapabilities.map((code) => (
            <button
              key={code}
              type="button"
              className={capFilter === code ? 'is-picked' : undefined}
              onClick={() => { q.set({ cap: code }); setFilterDrop(null); }}
            >
              <Check className="a3-ic-sm" style={{ opacity: capFilter === code ? 1 : 0 }} />
              {capDisplayLabel(code)}
            </button>
          ))}
        </Menu>
      ) : null}

      {filterDrop?.kind === 'key' ? (
        <Menu anchor={filterDrop.el} onClose={() => setFilterDrop(null)}>
          {(['all', 'inherit', 'own', 'missing'] as const).map((k) => (
            <button
              key={k}
              type="button"
              className={keyFilter === k ? 'is-picked' : undefined}
              onClick={() => { q.set({ key: k === 'all' ? null : k }); setFilterDrop(null); }}
            >
              <Check className="a3-ic-sm" style={{ opacity: keyFilter === k ? 1 : 0 }} />
              {KEY_FILTER_LABELS[k]}
            </button>
          ))}
        </Menu>
      ) : null}

      {/* 行「更多」菜单（8 项齐全，顺序对齐原型，删除红色置底，A-19） */}
      {menu ? (
        <Menu anchor={menu.el} onClose={() => setMenu(null)}>
          <button
            type="button"
            onClick={() => {
              openModel(menu.row.model.id, 'cfg', canWrite);
              setMenu(null);
            }}
          >
            <Pencil className="a3-ic-sm" />编辑配置
          </button>
          <button
            type="button"
            disabled={!canWrite}
            onClick={() => {
              openPricing(menu.row.model.id);
              setMenu(null);
            }}
          >
            <Wallet className="a3-ic-sm" />补充价格
          </button>
          <button
            type="button"
            disabled={!canWrite || menu.row.pending}
            title={menu.row.pending ? '请先导入到网关平台后再配置专属密钥' : undefined}
            onClick={() => {
              openReplaceKey(menu.row.model.id);
              setMenu(null);
            }}
          >
            <KeyRound className="a3-ic-sm" />更新模型密钥
          </button>
          <button
            type="button"
            onClick={() => {
              const m = menu.row.model;
              setMenu(null);
              navigate(buildLogListHref({
                model: m.modelName,
                view: 'physical',
                ...(m.platformId ? { platformId: m.platformId } : {}),
              }));
            }}
          >
            <Activity className="a3-ic-sm" />查看请求记录
          </button>
          <button
            type="button"
            onClick={() => {
              const pub = menu.row.usage?.publicModels?.[0]?.publicId;
              setMenu(null);
              navigate(pub ? `/logical-models?publicId=${encodeURIComponent(pub)}` : '/logical-models');
            }}
          >
            <Layers className="a3-ic-sm" />查看公开模型
          </button>
          <button
            type="button"
            onClick={() => {
              handleCopyId(menu.row.model.modelName);
              setMenu(null);
            }}
          >
            <Copy className="a3-ic-sm" />复制型号标识
          </button>
          <hr />
          <button
            type="button"
            disabled={!canWrite || busyId === menu.row.model.id}
            onClick={() => {
              const target = menu.row.model;
              setMenu(null);
              void handleToggleEnabled(target);
            }}
          >
            <Power className="a3-ic-sm" />{menu.row.model.enabled ? '停用' : '启用'}
          </button>
          <button
            type="button"
            className="is-danger"
            data-a3="menu-delete"
            disabled={!canWrite || menu.row.pending || busyId === menu.row.model.id}
            title={menu.row.pending ? '待导入型号无法在此删除' : undefined}
            onClick={() => {
              const target = menu.row.model;
              setMenu(null);
              void handleDelete(target);
            }}
          >
            <Trash2 className="a3-ic-sm" />删除
          </button>
        </Menu>
      ) : null}

      {/* 底部批量条（勾选 > 0 时出现，A-18） */}
      {canWrite && picked.size > 0 ? (
        <div className="a3-bulk" role="toolbar" aria-label="批量操作" data-a3="bulk">
          <span className="a3-cnt">
            已选 <b data-a3="bulk-count">{picked.size}</b> 个型号
          </span>
          <button type="button" onClick={() => q.set({ open: 'bulk-price' })}>
            <Wallet className="a3-ic-sm" />批量补价
          </button>
          <button type="button" onClick={() => q.set({ open: 'bulk-caps' })}>
            <Zap className="a3-ic-sm" />维护能力
          </button>
          <button type="button" onClick={() => q.set({ open: 'bulk-key' })}>
            <KeyRound className="a3-ic-sm" />维护密钥
          </button>
          <button type="button" disabled={busyId === 'bulk-toggle'} onClick={() => void handleBulkDisable()}>
            <Power className="a3-ic-sm" />停用
          </button>
          <span className="a3-vr" />
          <button
            type="button"
            aria-label="取消选择"
            data-a3="bulk-clear"
            onClick={() => setPicked(new Set())}
          >
            <X className="a3-ic-sm" />
          </button>
        </div>
      ) : null}

      {/* 型号详情四分页抽屉（A-20） */}
      {activeDetailRow ? (
        <ModelDetailDrawer
          row={activeDetailRow}
          providerTone={activeDetailTone}
          tab={tab}
          initialEdit={editFlag}
          canWrite={canWrite}
          showFingerprint={showFingerprint}
          busy={busyId === activeDetailRow.model.id}
          capabilityTemplates={capabilityTemplates}
          unbillableReason={unbillableReason}
          onTab={(nextTab) => openModel(activeDetailRow.model.id, nextTab, false)}
          onClose={closeDrawer}
          onCopyId={handleCopyId}
          onOpenPricing={openPricing}
          onOpenReplaceKey={openReplaceKey}
          onClearKey={handleClearKey}
          onClaim={handleClaim}
          onToggleEnabled={handleToggleEnabled}
          onDelete={handleDelete}
          onModelUpdated={updateLocalModel}
          onReloadAll={reloadAll}
        />
      ) : null}

      {/* 添加模型抽屉（A-21） */}
      {open === 'create' && canWrite ? (
        <CreateModelDrawer
          platforms={platforms}
          initialMode={q.get('createTab') === 'custom' ? 'custom' : 'reg'}
          initialPlatformId={q.get('createProvider')}
          onClose={closeDrawer}
          onCreated={(fb) => {
            closeDrawer();
            setFeedback(fb);
            setReloadTick((n) => n + 1);
          }}
        />
      ) : null}

      {/* 单模型价格与旧池回滚备份抽屉 */}
      {activePriceRow && canWrite ? (
        <ModelPricingDrawer
          model={activePriceRow.model}
          onClose={closeDrawer}
          onUnknownEnd={() => {
            closeDrawer();
            reloadAll();
          }}
          onSaved={(updated) => {
            updateLocalModel(updated, `已更新型号「${updated.name || updated.modelName}」的价格`);
            closeDrawer();
          }}
        />
      ) : null}

      {/* 模型专属密钥替换抽屉（四步验证闭环，A-27–A-30） */}
      {activeKeyRow && canWrite ? (() => {
        const km = activeKeyRow.model;
        const target: KeyTarget = {
          type: 'model',
          id: km.id,
          name: `型号 ${km.name || km.modelName}`,
          currentFingerprint: activeKeyRow.keyMode === 'own' ? activeKeyRow.keyFingerprint : null,
          keyStatus: activeKeyRow.keyMode === 'own' ? activeKeyRow.keyState : 'missing',
          affectedCount: km.enabled ? 1 : 0,
          host: hostOf(km.apiUrl || activeKeyRow.platform?.apiUrl),
        };
        return (
          <ReplaceKeyDrawer
            target={target}
            onClose={closeDrawer}
            onSaved={({ rotationTestId }) => {
              reloadAll(`已保存型号「${km.name || km.modelName}」的专属密钥`);
              if (rotationTestId) q.set({ open: 'rotation', rt: rotationTestId });
              else closeDrawer();
            }}
            onOutcomeUnknown={(candidateFp) => {
              setFeedback({
                message: `密钥保存结果未确认，请刷新核对型号「${km.modelName}」当前指纹是否为 ${candidateFp || '新密钥指纹'}，核对前勿重复提交。`,
                tone: 'warn',
              });
            }}
          />
        );
      })() : null}

      {/* 密钥替换后自动测试进度与结果抽屉（A-31–A-33） */}
      {open === 'rotation' && q.get('rt') ? (
        <RotationDrawer
          testId={q.get('rt')!}
          onClose={closeDrawer}
          onUseOwnKey={(mid) => q.set({ open: `key-${mid}`, rt: null })}
          onDisableModel={async (mid) => {
            const res = await setModelEnabled(mid, false);
            if (!res.success) throw new Error(res.error?.message || '停用没有成功');
            updateLocalModel(res.data);
          }}
          onRetest={(newTestId) => q.set({ rt: newTestId })}
        />
      ) : null}

      {/* 批量补价 / 批量能力 / 批量密钥抽屉 */}
      {open === 'bulk-price' && canWrite && pickedRows.length > 0 ? (
        <BulkPricingDrawer
          rows={pickedRows}
          onClose={closeDrawer}
          onDone={(msg) => {
            closeDrawer();
            setPicked(new Set());
            reloadAll(msg);
          }}
        />
      ) : null}

      {open === 'bulk-caps' && canWrite && pickedRows.length > 0 ? (
        <BulkCapabilitiesDrawer
          rows={pickedRows}
          capabilityTemplates={capabilityTemplates}
          onClose={closeDrawer}
          onDone={(msg) => {
            closeDrawer();
            setPicked(new Set());
            reloadAll(msg);
          }}
        />
      ) : null}

      {open === 'bulk-key' && canWrite && pickedRows.length > 0 ? (
        <BulkKeyDrawer
          rows={pickedRows}
          onClose={closeDrawer}
          onDone={(msg) => {
            closeDrawer();
            setPicked(new Set());
            reloadAll(msg);
          }}
        />
      ) : null}

      {smartDeleteModel ? (
        <SmartDeleteDialog
          entityType="model"
          entityId={smartDeleteModel.id}
          fallbackName={smartDeleteModel.name || smartDeleteModel.modelName}
          onClose={() => setSmartDeleteModel(null)}
          onDirectDelete={async () => {
            const label = smartDeleteModel.name || smartDeleteModel.modelName;
            const res = await deleteModel(smartDeleteModel.id);
            if (!res.success) {
              setFeedback({ message: res.error?.message || '删除型号没有成功', tone: 'warn' });
              return false;
            }
            setFeedback({ message: `已删除型号「${label}」`, tone: 'neutral' });
            return true;
          }}
          onDeleted={(result) => {
            const target = smartDeleteModel;
            setSmartDeleteModel(null);
            setModels((prev) => (prev ? prev.filter((x) => x.id !== target.id) : prev));
            if (open === target.id) closeDrawer();
            if (result.detachedSummary.length > 0) {
              setFeedback({ message: `已删除型号「${target.name || target.modelName}」：${result.detachedSummary.join('；')}`, tone: 'neutral' });
            }
          }}
        />
      ) : null}

      {cleanupOpen ? (
        <CleanupDisabledDialog
          scope="models"
          onClose={() => setCleanupOpen(false)}
          onCleaned={(res) => {
            setCleanupOpen(false);
            reloadAll(res.message);
          }}
        />
      ) : null}

      {autoPricingOpen ? (
        <AutoPricingCollectDrawer
          onClose={() => setAutoPricingOpen(false)}
          onApplied={() => {
            setAutoPricingOpen(false);
            reloadAll('已应用自动采集的模型定价');
          }}
        />
      ) : null}
    </div>
  );
}
