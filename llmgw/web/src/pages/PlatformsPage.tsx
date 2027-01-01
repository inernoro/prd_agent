import './PlatformsPage.css';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  MoreHorizontal,
  Plus,
  ShieldCheck,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  claimPlatformToGateway,
  deletePlatformApiKey,
  getBarkAlertSettings,
  getLogicalModels,
  getModels,
  getPlatforms,
  getPocketGroups,
  getProviderKeyOverview,
  getProviderPresets,
  getUpstreamModels,
  importUpstreamModels,
  rotatePlatformApiKeyWithTest,
  setModelEnabled,
  setPlatformEnabled,
  testPlatformConnection,
  updatePlatform,
  verifyProviderKeys,
} from '@/lib/api';
import type {
  BarkAlertSettings,
  LogicalModelItem,
  ModelItem,
  PlatformItem,
  PlatformTestResult,
  PocketGroupItem,
  ProviderPresetItem,
  UpdatePlatformRequest,
  UpstreamModelsData,
} from '@/lib/types';
import type {
  KeyHistoryEntry,
  KeyStatus,
  KeyVerification,
  ProviderKeyOverview,
  VerificationSchedule,
  VerifyState,
} from '@/lib/keyLoopTypes';
import { formatPlatformTime } from '@/lib/platformTime';
import {
  buildFallbackVerification,
  evaluateProviderHealth,
  type ProviderStatusKind,
} from '@/lib/providerHealthPolicy';
import {
  EditableProxyBadge,
  GlobalUpstreamProxyControl,
  ProxyBadge,
  ProxyFields,
  UpstreamNetworkTest,
  proxyDraft,
} from '@/components/UpstreamProxySettings';
import { ProviderModelImportAction, ProviderModelsPanel, collectProviderModels } from '@/components/ProviderModelsPanel';
import { TestResultBar, UpstreamModelPicker } from '@/components/ProviderSetup';
import { ImageGenContractsSection } from '@/components/ImageGenContractsSection';
import { ModelCatalogSection } from '@/components/ModelCatalogSection';
import { Button, InlineAlert, ReadOnlyNotice } from '@/components/ui';
import { useDialogs } from '@/components/ConfirmDialog';
import { useAuth } from '@/lib/auth';
import { canUseCapability } from '@/lib/access';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import {
  Dot,
  Drawer,
  LoadState,
  PageHead,
  SearchBox,
  Sec,
  Seg,
  Tag,
  UpstreamTabs,
  fmtCalls,
  fmtWhen,
  useQuery,
} from '@/components/a3/kit';
import { KeyTestDrawer, ReplaceKeyDrawer, RotationDrawer, keyPrimaryLabel, type KeyTarget } from '@/components/a3/KeyFlow';
import { InlineRefreshBadge } from '@/components/a3/PageSkeleton';
import {
  ProviderBulkMaintenance,
  ProviderCreateDrawer,
  ProviderKeyTabContent,
  ProviderNetworkDiagDrawer,
  ProviderProxyDrawer,
  ProviderRowMenu,
} from '@/components/a3/ProviderExtraDrawers';
import { SmartDeleteDialog } from '@/components/a3/SmartDeleteDialog';
import {
  BarkHeaderLink,
  PocketGroupDrawer,
  PocketGroupDrawerSection,
} from '@/components/a3/PocketGroupDrawer';
import { ProviderKeyCell, ProviderPocketSubrailRows } from '@/components/a3/ProviderPocketSubrail';
import { MobileProvidersList } from '@/components/a3/MobileProvidersList';

type PlatformSection = 'provider' | 'catalog' | 'imagegen';
type ProviderFilter = 'all' | 'attn' | 'off';

const VERIFY_TONE: Record<VerifyState, 'ok' | 'err' | 'warn' | 'off'> = {
  ok: 'ok',
  err: 'err',
  unreadable: 'err',
  missing: 'warn',
  unknown: 'off',
};

const DEFAULT_SCHEDULE: VerificationSchedule = {
  enabled: true,
  intervalMinutes: 30,
  notifyAfterFailures: 2,
  notify: 'Owner 与 Admin',
};

type MergedProviderRow = {
  p: PlatformItem;
  ov: ProviderKeyOverview | null;
  letter: string;
  tone: 'a' | 'b';
  host: string;
  keyStatus: KeyStatus;
  keyFingerprint: string | null;
  keyRecordedAt: string | null;
  keyRecordedBy: string | null;
  verify: KeyVerification;
  modelCount: number;
  ownKeyCount: number;
  inheritCount: number;
  calls24h: number | null;
  successRate24h: number | null;
  keyHistory: KeyHistoryEntry[];
  schedule: VerificationSchedule;
  statusKind: ProviderStatusKind;
  needsAttention: boolean;
  alertMessage: string | null;
  alertPriority: 0 | 1 | 2 | 3;
};

function parseHost(apiUrl?: string | null): string {
  if (!apiUrl) return '未配置地址';
  try {
    return new URL(apiUrl).host || apiUrl;
  } catch {
    return apiUrl;
  }
}

function platformTypeLabel(value: string) {
  return ({ openai: 'OpenAI 兼容', claude: 'Claude 兼容' } as Record<string, string>)[value] || value || '未配置';
}

type PlatformsViewCache = {
  items?: PlatformItem[];
  overview?: Array<[string, ProviderKeyOverview]>;
  revealFp?: boolean;
  ownedModels?: ModelItem[];
  logicalModels?: LogicalModelItem[];
  pocketGroups?: PocketGroupItem[];
  barkSummary?: BarkAlertSettings | null;
};

export function PlatformsPage({ section = 'provider' }: { section?: PlatformSection }) {
  const { tenant, user } = useAuth();
  const canWrite = canUseCapability(tenant?.role, 'configWrite');
  const { confirm } = useDialogs();
  const navigate = useNavigate();
  const q = useQuery();

  const cacheKey = `platforms:${tenant?.id ?? 'default'}:${tenant?.role ?? ''}:${user?.username ?? ''}`;
  const cachedView = useMemo(() => readViewCache<PlatformsViewCache>(cacheKey)?.value ?? null, [cacheKey]);

  const patchCache = useCallback((patch: Partial<PlatformsViewCache>) => {
    const prev = readViewCache<PlatformsViewCache>(cacheKey)?.value ?? {};
    writeViewCache<PlatformsViewCache>(cacheKey, { ...prev, ...patch });
  }, [cacheKey]);

  const [items, setItems] = useState<PlatformItem[] | null>(() => cachedView?.items ?? null);
  const [error, setError] = useState<string | null>(null);
  const [revalidating, setRevalidating] = useState(false);
  const [overviewMap, setOverviewMap] = useState<Map<string, ProviderKeyOverview>>(
    () => new Map(cachedView?.overview ?? []),
  );
  const [revealFp, setRevealFp] = useState(() => cachedView?.revealFp ?? true);
  const [presets, setPresets] = useState<ProviderPresetItem[]>([]);
  const [ownedModels, setOwnedModels] = useState<ModelItem[]>(() => cachedView?.ownedModels ?? []);
  const [modelsState, setModelsState] = useState<'loading' | 'ready' | 'error'>(
    () => (cachedView?.ownedModels ? 'ready' : 'loading'),
  );
  const [logicalModels, setLogicalModels] = useState<LogicalModelItem[]>(() => cachedView?.logicalModels ?? []);
  const [pocketGroups, setPocketGroups] = useState<PocketGroupItem[]>(() => cachedView?.pocketGroups ?? []);
  const [barkSummary, setBarkSummary] = useState<BarkAlertSettings | null>(() => cachedView?.barkSummary ?? null);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [verifyingAll, setVerifyingAll] = useState(false);
  const verifyAllLock = useRef(false);
  const [toast, setToast] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<string, PlatformTestResult>>({});
  const [discovery, setDiscovery] = useState<{ platformId: string; data: UpstreamModelsData } | null>(null);
  const [menu, setMenu] = useState<{ el: HTMLElement; row: MergedProviderRow } | null>(null);

  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<UpdatePlatformRequest>({});

  const open = q.get('open');
  const returnProviderId = q.get('providerId') || '';
  const returnProviderTab = q.get('providerTab') || '';
  const search = q.get('q') ?? '';
  const rawState = q.get('state');
  const filter: ProviderFilter = rawState === 'attn' || rawState === 'off' ? rawState : 'all';

  const loadKeyOverview = useCallback(async (isAlive: () => boolean = () => true) => {
    try {
      const res = await getProviderKeyOverview();
      if (!isAlive()) return;
      if (res.success && res.data && Array.isArray(res.data.items)) {
        const entries: Array<[string, ProviderKeyOverview]> = res.data.items.map((item) => [item.platformId, item]);
        const nextReveal = res.data.revealFingerprint !== false;
        setOverviewMap(new Map(entries));
        setRevealFp(nextReveal);
        patchCache({ overview: entries, revealFp: nextReveal });
      }
    } catch {
      /* getProviderKeyOverview 失败时优雅降级为仅用 getPlatforms() 数据（A-06） */
    }
  }, [patchCache]);

  const refreshOwnedModels = useCallback(async (isAlive: () => boolean = () => true) => {
    setModelsState((prev) => (prev === 'ready' ? 'ready' : 'loading'));
    try {
      const [models, logical] = await Promise.all([getModels(), getLogicalModels()]);
      if (!isAlive()) return;
      if (!models.success || !logical.success) {
        setModelsState('error');
        return;
      }
      setOwnedModels(models.data.items);
      setLogicalModels(logical.data.items);
      setModelsState('ready');
      patchCache({ ownedModels: models.data.items, logicalModels: logical.data.items });
    } catch {
      if (isAlive()) setModelsState('error');
    }
  }, [patchCache]);

  const reloadPlatforms = useCallback(async (isAlive: () => boolean = () => true) => {
    setError(null);
    setRevalidating(true);
    try {
      const res = await getPlatforms();
      if (!isAlive()) return;
      if (res.success) {
        setItems(res.data.items);
        patchCache({ items: res.data.items });
      } else {
        setError(res.error?.message || '读取供应方列表没有成功');
      }
    } catch {
      if (isAlive()) setError('读取供应方列表时网络中断');
    } finally {
      if (isAlive()) setRevalidating(false);
    }
  }, [patchCache]);

  const loadPocketAndBark = useCallback(async (isAlive: () => boolean = () => true) => {
    try {
      const pgRes = await getPocketGroups();
      if (isAlive() && pgRes.success && Array.isArray(pgRes.data?.items)) {
        setPocketGroups(pgRes.data.items);
        patchCache({ pocketGroups: pgRes.data.items });
      }
    } catch { /* ignore */ }
    if (canWrite) {
      try {
        const bRes = await getBarkAlertSettings();
        if (isAlive() && bRes.success && Array.isArray(bRes.data?.devices)) {
          setBarkSummary(bRes.data);
          patchCache({ barkSummary: bRes.data });
        }
      } catch { /* ignore */ }
    }
  }, [canWrite, patchCache]);

  const reloadAll = useCallback(() => {
    void reloadPlatforms();
    void loadKeyOverview();
    void refreshOwnedModels();
    void loadPocketAndBark();
  }, [reloadPlatforms, loadKeyOverview, refreshOwnedModels, loadPocketAndBark]);

  useEffect(() => {
    let alive = true;
    const isAlive = () => alive;
    void reloadPlatforms(isAlive);
    void loadKeyOverview(isAlive);
    void refreshOwnedModels(isAlive);
    void loadPocketAndBark(isAlive);
    getProviderPresets().catch(() => null).then((res) => {
      if (alive && res?.success) setPresets(res.data.items);
    });
    return () => { alive = false; };
  }, [reloadPlatforms, loadKeyOverview, refreshOwnedModels, loadPocketAndBark]);

  // 兼容旧深链 ?providerId=<id>&providerTab=connection|models|activity
  const expandedModelsFor = useMemo(() => {
    if (open?.startsWith('pv-')) return open.slice(3);
    if (!open && returnProviderId && items?.some((item) => item.id === returnProviderId)) return returnProviderId;
    return null;
  }, [open, returnProviderId, items]);

  const activeDetailTab = useMemo(() => {
    const t = q.get('tab');
    if (t === 'key' || t === 'conn' || t === 'mdl') return t;
    if (!open && returnProviderId) {
      if (returnProviderTab === 'connection') return 'conn';
      return 'mdl';
    }
    return 'key';
  }, [q, open, returnProviderId, returnProviderTab]);

  const returnProblem = !open && returnProviderId && items && !items.some((item) => item.id === returnProviderId)
    ? '返回的供应方当前不可见，未改为打开其他供应方。'
    : null;

  const previousEditId = useRef<string | null>(null);
  useEffect(() => {
    if (editId && previousEditId.current !== editId) {
      document.querySelector<HTMLInputElement>('.lg-provider-connection-editor input[aria-label="平台名称"]')?.focus();
    }
    if (previousEditId.current && !editId && expandedModelsFor === previousEditId.current && activeDetailTab === 'conn') {
      document.querySelector<HTMLButtonElement>('.lg-provider-edit-trigger')?.focus({ preventScroll: true });
    }
    previousEditId.current = editId;
  }, [editId, expandedModelsFor, activeDetailTab]);

  const ownedRows = useCallback(
    (platformId: string) => collectProviderModels(platformId, ownedModels, logicalModels),
    [ownedModels, logicalModels],
  );

  const mergedRows = useMemo<MergedProviderRow[]>(() => {
    if (!items) return [];
    return items.map((p, index) => {
      const ov = overviewMap.get(p.id) ?? null;
      const keyStatus: KeyStatus = ov?.keyStatus ?? p.keyStatus ?? (p.hasKey ? 'ok' : 'missing');
      const keyFingerprint = canWrite && revealFp ? (ov?.keyFingerprint ?? p.keyFingerprint ?? null) : null;
      const verify = ov?.verification ?? buildFallbackVerification(p, keyStatus);
      const localModels = ownedModels.filter((m) => m.platformId === p.id);
      const modelCount = ov ? ov.modelCount : localModels.length;
      const ownKeyCount = ov ? ov.ownKeyModelCount : localModels.filter((m) => m.hasKey).length;
      const inheritCount = ov ? ov.inheritModelCount : localModels.filter((m) => !m.hasKey).length;
      const health = evaluateProviderHealth({
        platform: p,
        overview: ov,
        keyStatus,
        verify,
        inheritCount,
      });
      return {
        p,
        ov,
        letter: (p.name.trim()[0] || '?').toUpperCase(),
        tone: index % 2 === 0 ? 'a' : 'b',
        host: parseHost(p.apiUrl),
        keyStatus,
        keyFingerprint,
        keyRecordedAt: ov?.keyRecordedAt ?? null,
        keyRecordedBy: ov?.keyRecordedBy ?? null,
        verify,
        modelCount,
        ownKeyCount,
        inheritCount,
        calls24h: ov ? ov.calls24h : null,
        successRate24h: ov ? ov.successRate24h : null,
        keyHistory: ov?.keyHistory ?? [],
        schedule: ov?.verificationSchedule ?? DEFAULT_SCHEDULE,
        statusKind: health.statusKind,
        needsAttention: health.needsAttention,
        alertMessage: health.alertMessage,
        alertPriority: health.alertPriority,
      };
    });
  }, [items, overviewMap, canWrite, revealFp, ownedModels]);

  const filteredRows = useMemo(() => {
    const keyword = search.trim().toLocaleLowerCase();
    return mergedRows.filter((row) => {
      if (filter === 'attn' && !row.needsAttention) return false;
      if (filter === 'off' && row.p.enabled) return false;
      if (!keyword) return true;
      const hay = `${row.p.name} ${row.p.apiUrl || ''} ${row.host} ${row.p.providerId || ''}`.toLocaleLowerCase();
      return hay.includes(keyword);
    });
  }, [mergedRows, filter, search]);

  const rowById = useCallback((id: string) => mergedRows.find((r) => r.p.id === id) ?? null, [mergedRows]);
  const closeDrawer = useCallback(() => {
    setEditId(null);
    q.set({ open: null, tab: null, rt: null, pg: null, providerId: null, providerTab: null });
  }, [q]);

  const toKeyTarget = (row: MergedProviderRow): KeyTarget => ({
    type: 'platform',
    id: row.p.id,
    name: row.p.name,
    currentFingerprint: row.keyFingerprint,
    keyStatus: row.keyStatus,
    recordedAt: row.keyRecordedAt,
    recordedBy: row.keyRecordedBy,
    affectedCount: row.inheritCount,
    ownKeyCount: row.ownKeyCount,
    host: row.host,
  });

  async function handleVerifyAll() {
    if (verifyAllLock.current || verifyingAll) return;
    verifyAllLock.current = true;
    setVerifyingAll(true);
    setToast(null);
    try {
      const res = await verifyProviderKeys();
      if (res.success && res.data && Array.isArray(res.data.items)) {
        const entries: Array<[string, ProviderKeyOverview]> = res.data.items.map((item) => [item.platformId, item]);
        const nextReveal = res.data.revealFingerprint !== false;
        setOverviewMap(new Map(entries));
        setRevealFp(nextReveal);
        patchCache({ overview: entries, revealFp: nextReveal });
        setToast(`已完成 ${res.data.items.length} 个供应方的密钥鉴权验证`);
      } else {
        setToast((!res.success && res.error?.message) || '批量验证密钥未成功，请稍后重试');
      }
    } catch {
      setToast('批量验证请求中断，请检查网络后重试');
    } finally {
      verifyAllLock.current = false;
      setVerifyingAll(false);
    }
  }

  async function openDiscovery(p: PlatformItem) {
    setBusyId(p.id);
    setToast(null);
    try {
      const res = await getUpstreamModels(p.id);
      if (res.success) setDiscovery({ platformId: p.id, data: res.data });
      else setToast(res.error?.message || '拉取上游型号清单失败');
    } catch {
      setToast('拉取上游型号清单时网络中断');
    } finally {
      setBusyId(null);
    }
  }

  async function runImport(platformId: string, selected: UpstreamModelsData['items']) {
    setBusyId(platformId);
    setToast(null);
    const res = await importUpstreamModels(
      platformId,
      selected.map((m) => ({
        modelId: m.modelId,
        capabilities: m.inferredCapabilities,
        inputPricePerMillion: m.inputPricePerMillion,
        outputPricePerMillion: m.outputPricePerMillion,
        pricePerCall: m.pricePerCall,
        priceCurrency: m.priceCurrency,
        allowOutsideCatalog: !m.inCatalog,
      })),
    );
    setBusyId(null);
    if (!res.success) {
      setToast(res.error?.message || '导入失败');
      return;
    }
    const blocked = res.data.blockedOutsideCatalog?.length ?? 0;
    const skippedExisting = res.data.skipped - blocked;
    const whitelisted = res.data.whitelistedPublicIds?.length ?? 0;
    const linked = res.data.linkedToExistingCount ?? 0;
    const published = [
      whitelisted > 0 ? `${whitelisted} 个登上白名单` : '',
      linked > 0 ? `${linked} 条挂到已有公开模型名下` : '',
    ].filter(Boolean).join('，');
    const base = `已导入 ${res.data.created} 个型号${skippedExisting > 0 ? `，跳过 ${skippedExisting} 个已存在项` : ''}${published ? `；${published}` : ''}`;
    const notes = [res.data.message, res.data.whitelistMessage].filter(Boolean).join(' ');
    setToast(notes ? `${base}。${notes}` : base);
    setDiscovery(null);
    void refreshOwnedModels();
    void loadKeyOverview();
  }

  async function handleCreatedProvider(created: PlatformItem) {
    setItems((prev) => {
      const next = [...(prev || []), created];
      patchCache({ items: next });
      return next;
    });
    closeDrawer();
    setToast(`供应方「${created.name}」已保存，正在测试连接…`);
    void loadKeyOverview();
    const test = await testPlatformConnection(created.id);
    if (test.success) {
      setTestResult((prev) => ({ ...prev, [created.id]: test.data }));
      setToast(
        test.data.reachable
          ? `供应方「${created.name}」连接正常`
          : `供应方「${created.name}」已保存，但连接测试未通过`,
      );
      if (test.data.reachable && created.platformType !== 'claude') {
        await openDiscovery(created);
      }
    } else {
      setToast(`供应方「${created.name}」已保存，可在列表点击「测试」核对连通性`);
    }
  }

  async function toggle(p: PlatformItem, enabled = !p.enabled) {
    setBusyId(p.id);
    setToast(null);
    const res = await setPlatformEnabled(p.id, enabled);
    setBusyId(null);
    if (res.success) {
      setItems((prev) => {
        const next = prev ? prev.map((x) => (x.id === p.id ? res.data : x)) : prev;
        if (next) patchCache({ items: next });
        return next;
      });
      setToast(`已${res.data.enabled ? '启用' : '停用'}平台「${res.data.name}」`);
    } else {
      setToast(res.error?.message || '操作失败');
    }
  }

  async function claimPlatform(p: PlatformItem) {
    setBusyId(p.id);
    setToast(null);
    const res = await claimPlatformToGateway(p.id);
    setBusyId(null);
    if (res.success) {
      setItems((prev) => {
        const next = prev ? prev.map((x) => (x.id === res.data.id ? res.data : x)) : prev;
        if (next) patchCache({ items: next });
        return next;
      });
      setToast(`已将「${res.data.name}」认领到网关配置`);
      void loadKeyOverview();
    } else {
      setToast(res.error?.message || '认领失败');
    }
  }

  async function clearApiKey(p: PlatformItem) {
    if (!(await confirm({ title: `删除「${p.name}」的通讯密钥？`, description: '删除后该供应方回到未配置状态，继承此密钥的型号将无法调用。', tone: 'danger', confirmLabel: '删除密钥' }))) {
      return;
    }
    setBusyId(p.id);
    setToast(null);
    const res = await deletePlatformApiKey(p.id);
    setBusyId(null);
    if (res.success) {
      setItems((prev) => {
        const next = prev ? prev.map((x) => (x.id === res.data.id ? res.data : x)) : prev;
        if (next) patchCache({ items: next });
        return next;
      });
      setToast(`已删除「${res.data.name}」的通讯密钥`);
      void loadKeyOverview();
    } else {
      setToast(res.error?.message || '删除密钥失败');
    }
  }

  function beginEdit(p: PlatformItem) {
    q.set({ open: `pv-${p.id}`, tab: 'conn', providerId: null, providerTab: null });
    setEditId(p.id);
    setEditDraft({
      name: p.name,
      platformType: p.platformType || '',
      apiUrl: p.apiUrl || '',
      maxConcurrency: p.maxConcurrency,
      remark: p.remark || '',
      proxy: proxyDraft(p.proxy),
    });
  }

  async function saveEdit(p: PlatformItem) {
    setBusyId(p.id);
    setToast(null);
    const typeChanged = (editDraft.platformType ?? '') !== (p.platformType || '');
    const proxyChanged = editDraft.proxy && (
      editDraft.proxy.mode !== (p.proxy?.mode ?? 'inherit')
      || (editDraft.proxy.address ?? '') !== (p.proxy?.address ?? '')
      || (editDraft.proxy.username ?? '') !== (p.proxy?.username ?? '')
      || !!editDraft.proxy.password
      || !!editDraft.proxy.clearPassword
    );
    const payload: UpdatePlatformRequest = {
      name: editDraft.name,
      platformType: typeChanged ? editDraft.platformType : undefined,
      apiUrl: editDraft.apiUrl,
      maxConcurrency: editDraft.maxConcurrency,
      remark: editDraft.remark,
      ...(proxyChanged ? { proxy: editDraft.proxy } : {}),
    };
    const res = await updatePlatform(p.id, payload);
    setBusyId(null);
    if (res.success) {
      setItems((prev) => {
        const next = prev ? prev.map((x) => (x.id === res.data.id ? res.data : x)) : prev;
        if (next) patchCache({ items: next });
        return next;
      });
      setEditId(null);
      setToast(`已保存「${res.data.name}」`);
    } else {
      setToast(res.error?.message || '保存失败');
    }
  }

  function renderConnectionEditor(p: PlatformItem) {
    return (
      <div className="lg-provider-connection-editor">
        <div className="lg-provider-edit-fields">
          <label className="a3-field">
            <span>名称</span>
            <input
              autoFocus
              className="a3-input"
              aria-label="平台名称"
              value={editDraft.name ?? ''}
              onChange={(e) => setEditDraft((v) => ({ ...v, name: e.target.value }))}
              placeholder="名称"
            />
          </label>
          <label className="a3-field">
            <span>备注</span>
            <input
              className="a3-input"
              aria-label="备注"
              value={editDraft.remark ?? ''}
              onChange={(e) => setEditDraft((v) => ({ ...v, remark: e.target.value }))}
              placeholder="备注"
            />
          </label>
        </div>
        <details style={{ width: '100%' }}>
          <summary className="a3-small a3-t2" style={{ cursor: 'pointer', padding: '4px 0' }}>
            高级：接口类型、API 地址、并发
          </summary>
          <div className="a3-form" style={{ marginTop: 8 }}>
            <label className="a3-field">
              <span>接口类型</span>
              <select
                className="a3-input"
                aria-label="接口类型"
                value={editDraft.platformType ?? ''}
                onChange={(e) => setEditDraft((v) => ({ ...v, platformType: e.target.value }))}
              >
                {editDraft.platformType && !['openai', 'claude'].includes(editDraft.platformType) ? (
                  <option value={editDraft.platformType}>{editDraft.platformType}（存量类型）</option>
                ) : null}
                <option value="openai">openai</option>
                <option value="claude">claude</option>
              </select>
            </label>
            <label className="a3-field">
              <span>最大并发</span>
              <input
                className="a3-input"
                aria-label="并发"
                type="number"
                value={editDraft.maxConcurrency ?? 0}
                onChange={(e) => setEditDraft((v) => ({ ...v, maxConcurrency: Number(e.target.value) }))}
              />
            </label>
            <label className="a3-field is-full">
              <span>API 地址</span>
              <input
                className="a3-input a3-mono-main"
                aria-label="API 地址"
                value={editDraft.apiUrl ?? ''}
                onChange={(e) => setEditDraft((v) => ({ ...v, apiUrl: e.target.value }))}
                placeholder="https://…"
              />
            </label>
          </div>
        </details>
        <ProxyFields value={editDraft.proxy ?? proxyDraft(p.proxy)} onChange={(proxy) => setEditDraft((v) => ({ ...v, proxy }))} stored={p.proxy} />
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="a3-btn is-primary is-sm" disabled={busyId === p.id} onClick={() => void saveEdit(p)}>
            保存
          </button>
          <button type="button" className="a3-btn is-sm" disabled={busyId === p.id} onClick={() => setEditId(null)}>
            取消
          </button>
        </div>
      </div>
    );
  }

  if (section === 'catalog') {
    return (
      <div className="a3-page" data-a3="catalog-page">
        <PageHead title="模型名录" actions={<GlobalUpstreamProxyControl />} />
        <UpstreamTabs active="catalog" />
        <div className="a3-subpage-body">
          {!canWrite ? <ReadOnlyNotice /> : null}
          <ModelCatalogSection canWrite={canWrite} />
        </div>
      </div>
    );
  }

  if (section === 'imagegen') {
    return (
      <div className="a3-page" data-a3="imagegen-page">
        <PageHead title="生图契约" actions={<GlobalUpstreamProxyControl />} />
        <UpstreamTabs active="imagegen" />
        <div className="a3-subpage-body">
          {!canWrite ? <ReadOnlyNotice /> : null}
          <ImageGenContractsSection canWrite={canWrite} />
        </div>
      </div>
    );
  }

  if (!items) {
    return (
      <div className="a3-page" data-a3="providers-page">
        <PageHead title="供应方" actions={<GlobalUpstreamProxyControl />} />
        <UpstreamTabs active="providers" />
        <LoadState error={error} onRetry={reloadAll} variant="table" columns={6} />
      </div>
    );
  }

  const attnRows = mergedRows.filter((r) => r.needsAttention);
  const offRows = mergedRows.filter((r) => !r.p.enabled);
  const verifiedCount = mergedRows.filter((r) => r.p.enabled && r.keyStatus === 'ok' && r.verify.state === 'ok').length;
  const alertRow =
    mergedRows.find((r) => r.alertPriority === 1)
    ?? mergedRows.find((r) => r.alertPriority === 2)
    ?? mergedRows.find((r) => r.alertPriority === 3)
    ?? null;

  const activeDetailRow = expandedModelsFor ? rowById(expandedModelsFor) : null;

  return (
    <div className="a3-page" data-a3="providers-page" data-ready="true">
      <PageHead
        title="供应方"
        meta={
          <>
            <span><b>{mergedRows.length}</b> 个供应方</span>
            <span><b>{verifiedCount}</b> 把密钥验证通过</span>
            <span className={attnRows.length > 0 ? 'a3-err' : undefined}>
              <b style={attnRows.length > 0 ? { color: 'inherit' } : undefined}>{attnRows.length}</b> 把需要处理
            </span>
            <span>每 30 分钟自动验证</span>
            {revalidating ? <InlineRefreshBadge label="正在同步供应方数据" /> : null}
          </>
        }
        actions={
          <>
            <span className="lg-mobile-hide-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              {canWrite ? <BarkHeaderLink summary={barkSummary} /> : null}
              <button type="button" className="a3-btn is-ghost" data-a3="open-netdiag" onClick={() => q.set({ open: 'netdiag', tab: null, rt: null })}>
                <Globe className="a3-ic-sm" />网络诊断
              </button>
            </span>
            {canWrite ? (
              <button type="button" className="a3-btn" data-a3="verify-all-keys" disabled={verifyingAll || mergedRows.length === 0} onClick={() => void handleVerifyAll()}>
                {verifyingAll ? <Loader2 className="a3-ic-sm a3-kf-spin" /> : <Zap className="a3-ic-sm" />}
                {verifyingAll ? '正在验证…' : '验证全部密钥'}
              </button>
            ) : null}
            {canWrite ? (
              <button type="button" className="a3-btn is-primary" data-a3="add-provider" onClick={() => q.set({ open: 'create', tab: null, rt: null })}>
                <Plus className="a3-ic-sm" />添加供应方
              </button>
            ) : null}
          </>
        }
      />

      <UpstreamTabs active="providers" counts={{ providers: mergedRows.length }} />

      {!canWrite ? <div style={{ margin: '16px 32px 0' }}><ReadOnlyNotice /></div> : null}
      {error ? (
        <div className="a3-notice is-err" role="alert">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">读取失败：{error}</span>
          <button type="button" className="a3-link" onClick={reloadAll}>重试</button>
        </div>
      ) : null}
      {returnProblem ? (
        <div className="a3-notice is-err" role="alert">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">{returnProblem}</span>
        </div>
      ) : null}
      {toast ? (
        <div className="a3-notice is-neutral" role="status" data-a3="provider-toast">
          <span className="a3-grow">{toast}</span>
          <button type="button" className="a3-link is-sub" onClick={() => setToast(null)}>关闭</button>
        </div>
      ) : null}

      {Object.entries(testResult).map(([platformId, result]) => {
        const owner = items.find((x) => x.id === platformId);
        return (
          <div key={platformId} style={{ margin: '14px 32px 0' }}>
            <div className="a3-small a3-t3" style={{ marginBottom: 4 }}>{owner?.name || platformId} 连接自测</div>
            <TestResultBar result={result} />
          </div>
        );
      })}

      {alertRow && alertRow.alertMessage ? (
        <div className="a3-notice is-err" role="status" data-a3="notice-key">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">
            <b>{alertRow.p.name}</b>
            {alertRow.alertMessage}
          </span>
          <Link className="a3-link is-sub" to={`/logs?platformId=${encodeURIComponent(alertRow.p.id)}&status=failed`}>
            查看失败请求
          </Link>
          {canWrite ? (
            alertRow.p.authority === 'llm_gateway' ? (
              <button
                type="button"
                className="a3-link"
                data-a3="notice-replace"
                onClick={() => q.set({ open: `replace-${alertRow.p.id}`, tab: null, rt: null })}
              >
                {alertRow.keyStatus === 'ok' ? '替换密钥' : keyPrimaryLabel(alertRow.keyStatus)}
                <ArrowRight className="a3-ic-sm" />
              </button>
            ) : (
              <button type="button" className="a3-link" data-a3="notice-claim" onClick={() => void claimPlatform(alertRow.p)}>
                认领到网关<ArrowRight className="a3-ic-sm" />
              </button>
            )
          ) : null}
        </div>
      ) : null}

      <div className="a3-toolbar">
        <SearchBox
          value={search}
          onChange={(v) => q.set({ q: v || null })}
          placeholder="搜索供应方或 API 地址"
          label="搜索供应方"
          testid="provider-search"
        />
        <Seg
          label="状态"
          testid="provider-seg"
          value={filter}
          onChange={(v) => q.set({ state: v === 'all' ? null : v })}
          items={[
            { key: 'all', label: '全部', n: mergedRows.length },
            { key: 'attn', label: '需处理', n: attnRows.length },
            { key: 'off', label: '已停用', n: offRows.length },
          ]}
        />
        <span className="a3-end">密钥只显示头尾指纹，完整密钥不会下发到浏览器</span>
      </div>

      {mergedRows.length === 0 ? (
        <div className="a3-notice is-neutral" data-a3="providers-empty">
          <span className="a3-grow">
            {canWrite ? '当前租户还没有配置供应方。添加供应方并验证通讯密钥后即可导入上游型号。' : '当前租户还没有配置供应方，请联系 Owner 或 Admin 添加。'}
          </span>
          {canWrite ? (
            <button type="button" className="a3-link is-accent" onClick={() => q.set({ open: 'create' })}>
              添加供应方
            </button>
          ) : null}
        </div>
      ) : (
        <>
        <div className="a3-table-wrap lg-desktop-only-table">
          <table className="a3-table is-tall">
            <colgroup>
              <col style={{ width: '21%' }} />
              <col style={{ width: '18%' }} />
              <col style={{ width: '16%' }} />
              <col className="a3-col-pv-models" style={{ width: '10%' }} />
              <col className="a3-col-pv-calls" style={{ width: '11%' }} />
              <col style={{ width: '7%' }} />
              <col style={{ width: 200 }} />
            </colgroup>
            <thead>
              <tr>
                <th>供应方</th>
                <th>当前生效密钥</th>
                <th>最近验证</th>
                <th className="a3-col-pv-models">型号</th>
                <th className="a3-r a3-col-pv-calls">24 小时调用</th>
                <th>状态</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="a3-t3" style={{ textAlign: 'center', height: 72 }}>
                    没有匹配的供应方
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const { p } = row;
                  const primaryLabel = keyPrimaryLabel(row.keyStatus);
                  const providerGroups = p.authority === 'llm_gateway'
                    ? pocketGroups.filter((g) => g.platformId === p.id)
                    : [];
                  const hasPockets = providerGroups.length > 0;
                  const verifyMeta = [
                    row.verify.at ? fmtWhen(row.verify.at) : null,
                    row.verify.elapsedMs != null ? `${Math.round(row.verify.elapsedMs)} ms` : null,
                  ].filter(Boolean).join(' · ');
                  return (
                    <Fragment key={p.id}>
                      <tr
                        className={`a3-row${expandedModelsFor === p.id ? ' is-open' : ''}${hasPockets ? ' is-has-subrail' : ''}`}
                        data-a3="provider-row"
                        data-id={p.id}
                        tabIndex={0}
                        aria-label={p.name}
                        aria-expanded={expandedModelsFor === p.id}
                        onClick={() => q.set({ open: `pv-${p.id}`, tab: null, providerId: null, providerTab: null })}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            q.set({ open: `pv-${p.id}`, tab: null, providerId: null, providerTab: null });
                          }
                        }}
                      >
                        <td>
                          <div className="a3-pv-identity">
                            <span className={`a3-pv is-${row.tone}`}>{row.letter}</span>
                            <div className="a3-vcell">
                              <span className="a3-main">{p.name}</span>
                              <small className="a3-mono">{row.host}</small>
                            </div>
                            {p.authority !== 'llm_gateway' ? <Tag tone="warn">待认领</Tag> : null}
                          </div>
                        </td>
                        <td className="a3-keep">
                          <ProviderKeyCell
                            groups={providerGroups}
                            keyStatus={row.keyStatus}
                            keyFingerprint={row.keyFingerprint}
                            keyRecordedAt={row.keyRecordedAt}
                          />
                        </td>
                        <td>
                          <div className="a3-vcell">
                            <span className="a3-st">
                              <Dot tone={VERIFY_TONE[row.verify.state]} />
                              <span
                                className={
                                  row.verify.state === 'ok'
                                    ? ''
                                    : row.verify.state === 'unknown'
                                      ? 'a3-t3'
                                      : row.verify.state === 'missing'
                                        ? 'a3-warn'
                                        : 'a3-err'
                                }
                              >
                                {row.verify.text}
                              </span>
                            </span>
                            {verifyMeta ? <small>{verifyMeta}</small> : null}
                          </div>
                        </td>
                        <td className="a3-col-pv-models">
                          {!row.ov && modelsState === 'error' ? (
                            <span className="a3-err a3-small">模型信息加载失败</span>
                          ) : !row.ov && modelsState === 'loading' ? (
                            <span className="a3-t3 a3-small">加载中…</span>
                          ) : row.ownKeyCount > 0 ? (
                            <div className="a3-vcell">
                              <span className="a3-num">{row.modelCount} 个型号</span>
                              <small>{row.ownKeyCount} 个用专属密钥</small>
                            </div>
                          ) : (
                            <span className="a3-num">{row.modelCount} 个型号</span>
                          )}
                        </td>
                        <td className="a3-r a3-keep a3-col-pv-calls">
                          {row.calls24h && row.calls24h > 0 ? (
                            <div className="a3-vcell">
                              <span className="a3-num">{fmtCalls(row.calls24h)} 次</span>
                              <small>{row.successRate24h != null ? `成功率 ${Number(row.successRate24h.toFixed(1))}%` : '—'}</small>
                            </div>
                          ) : (
                            <span className="a3-t3 a3-num">{row.calls24h === 0 ? '0' : '—'}</span>
                          )}
                        </td>
                        <td className="a3-keep">
                          {row.statusKind === 'off' ? (
                            <span className="a3-t3">已停用</span>
                          ) : row.statusKind === 'err' ? (
                            <span className="a3-st"><Dot tone="err" /><span className="a3-err">调用异常</span></span>
                          ) : row.statusKind === 'pending' ? (
                            <span className="a3-t3">待配置</span>
                          ) : (
                            <span className="a3-t2">启用</span>
                          )}
                        </td>
                        <td className="a3-acts" onClick={(e) => e.stopPropagation()}>
                          <span className="is-always">
                            <button
                              type="button"
                              className="a3-btn is-ghost is-sm"
                              data-a3="provider-test"
                              onClick={() => q.set({ open: `test-${p.id}`, tab: null, rt: null })}
                            >
                              <Zap className="a3-ic-sm" />测试
                            </button>
                            {canWrite ? (
                              p.authority !== 'llm_gateway' ? (
                                <button
                                  type="button"
                                  className="a3-btn is-sm"
                                  data-a3="provider-claim"
                                  disabled={busyId === p.id}
                                  onClick={() => void claimPlatform(p)}
                                >
                                  <ShieldCheck className="a3-ic-sm" />认领到网关
                                </button>
                              ) : hasPockets ? (
                                <button
                                  type="button"
                                  className="a3-btn is-sm"
                                  data-a3="provider-pockets"
                                  onClick={() => q.set({ open: `pockets-${p.id}`, pg: providerGroups[0]?.id ?? null, tab: null, rt: null })}
                                >
                                  <Layers className="a3-ic-sm" />管理口袋
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="a3-btn is-sm"
                                  data-a3="provider-replace"
                                  onClick={() => q.set({ open: `replace-${p.id}`, tab: null, rt: null })}
                                >
                                  <KeyRound className="a3-ic-sm" />{primaryLabel}
                                </button>
                              )
                            ) : null}
                            <button
                              type="button"
                              className="a3-iconbtn is-sm"
                              aria-label="更多操作"
                              onClick={(e) => setMenu({ el: e.currentTarget, row })}
                            >
                              <MoreHorizontal className="a3-ic-sm" />
                            </button>
                          </span>
                        </td>
                      </tr>
                      <ProviderPocketSubrailRows
                        groups={providerGroups}
                        canWrite={canWrite}
                        onOpenManage={(pgId) => q.set({ open: `pockets-${p.id}`, pg: pgId ?? null, tab: null, rt: null })}
                      />
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <MobileProvidersList
          rows={filteredRows}
          pocketGroups={pocketGroups}
          canWrite={canWrite}
          busyId={busyId}
          activeDetailId={expandedModelsFor}
          onOpenDetail={(id) => q.set({ open: `pv-${id}`, tab: null, providerId: null, providerTab: null })}
          onOpenPockets={(id, pgId) => q.set({ open: `pockets-${id}`, pg: pgId ?? null, tab: null, rt: null })}
          onOpenTest={(id) => q.set({ open: `test-${id}`, tab: null, rt: null })}
          onOpenReplace={(id) => q.set({ open: `replace-${id}`, tab: null, rt: null })}
          onClaim={(platform) => void claimPlatform(platform)}
          onToggle={(platform, enabled) => void toggle(platform, enabled)}
          onOpenMenu={(el, id) => {
            const target = filteredRows.find((r) => r.p.id === id);
            if (target) setMenu({ el, row: target });
          }}
        />
        </>
      )}

      <ProviderBulkMaintenance
        canWrite={canWrite}
        hasProviders={mergedRows.length > 0}
        onToast={setToast}
        onDone={(onlyMissing) => {
          setItems((prev) => {
            const next = prev ? prev.map((p) => (p.authority === 'llm_gateway' && (!onlyMissing || !p.hasKey) ? { ...p, hasKey: true } : p)) : prev;
            if (next) patchCache({ items: next });
            return next;
          });
          void loadKeyOverview();
        }}
      />

      {menu ? (() => {
        const menuGroups = menu.row.p.authority === 'llm_gateway'
          ? pocketGroups.filter((g) => g.platformId === menu.row.p.id)
          : [];
        return (
          <ProviderRowMenu
            anchor={menu.el}
            provider={menu.row.p}
            canWrite={canWrite}
            busy={busyId === menu.row.p.id}
            hasPockets={menuGroups.length > 0}
            onClose={() => setMenu(null)}
            onOpenPockets={() => q.set({ open: `pockets-${menu.row.p.id}`, pg: menuGroups[0]?.id ?? 'new', tab: null, rt: null })}
            onReplaceKey={() => q.set({ open: `replace-${menu.row.p.id}`, tab: null, rt: null })}
            onEditConn={() => beginEdit(menu.row.p)}
            onClaim={() => void claimPlatform(menu.row.p)}
            onNetDiag={() => q.set({ open: `test-${menu.row.p.id}`, tab: null, rt: null })}
            onImportModels={() => void openDiscovery(menu.row.p)}
            onViewFailedLogs={() => navigate(`/logs?platformId=${encodeURIComponent(menu.row.p.id)}&status=failed`)}
            onProxy={() => q.set({ open: `proxy-${menu.row.p.id}`, tab: null, rt: null })}
            onToggle={(enabled) => void toggle(menu.row.p, enabled)}
            onDelete={() => q.set({ open: `delete-${menu.row.p.id}`, tab: null, rt: null })}
          />
        );
      })() : null}

      {activeDetailRow ? (() => {
        const row = activeDetailRow;
        const { p } = row;
        const tab = activeDetailTab;
        const connFacts = [
          { label: '接口类型', value: platformTypeLabel(p.platformType) },
          { label: 'API 地址', value: <span className="a3-mono-main">{p.apiUrl || '未配置'}</span> },
          { label: '最大并发', value: p.maxConcurrency ?? '未配置' },
          {
            label: '出口线路',
            value: canWrite && p.authority === 'llm_gateway' ? (
              <EditableProxyBadge
                key={`${p.id}:${p.updatedAt}`}
                name={p.name}
                proxy={p.proxy}
                onSave={async (proxy) => {
                  const res = await updatePlatform(p.id, { proxy });
                  if (res.success) {
                    setItems((cur) => {
                      const next = cur?.map((item) => (item.id === p.id ? res.data : item)) ?? cur;
                      if (next) patchCache({ items: next });
                      return next;
                    });
                    setToast(`已更新「${p.name}」的连接方式`);
                  }
                  return res;
                }}
              />
            ) : (
              <ProxyBadge proxy={p.proxy}/>
            ),
          },
          { label: '供应方标识', value: p.providerId || '未单独设置' },
          { label: '配置来源', value: p.authority === 'llm_gateway' ? '网关权威配置' : 'MAP 存量配置（待认领）' },
          { label: '备注', value: p.remark || '无备注' },
          { label: '最近更新', value: formatPlatformTime(p.updatedAt) },
        ];
        return (
          <Drawer
            title={p.name}
            badge={!p.enabled ? <Tag>已停用</Tag> : p.authority !== 'llm_gateway' ? <Tag tone="warn">待认领</Tag> : undefined}
            idline={<span className="a3-mono">{row.host}</span>}
            tabs={[
              { key: 'key', label: '密钥' },
              { key: 'conn', label: '连接' },
              { key: 'mdl', label: '型号' },
            ]}
            tab={tab}
            onTab={(t) => {
              setEditId(null);
              q.set({ open: `pv-${p.id}`, tab: t === 'key' ? null : t, providerId: null, providerTab: null });
            }}
            onClose={closeDrawer}
            testid="provider-drawer"
            wide={tab === 'mdl'}
            footer={
              <>
                {canWrite && p.authority === 'llm_gateway' && p.hasKey ? (
                  <button type="button" className="a3-btn is-ghost is-danger" disabled={busyId === p.id} onClick={() => void clearApiKey(p)}>
                    <Trash2 className="a3-ic-sm" />删除密钥
                  </button>
                ) : null}
                <span className="a3-sp" />
                <button type="button" className="a3-btn" onClick={() => q.set({ open: `test-${p.id}`, tab: null, providerId: null, providerTab: null })}>
                  <Zap className="a3-ic-sm" />测试
                </button>
                {canWrite ? (
                  p.authority === 'llm_gateway' ? (
                    <button type="button" className="a3-btn" onClick={() => q.set({ open: `replace-${p.id}`, tab: null, providerId: null, providerTab: null })}>
                      <KeyRound className="a3-ic-sm" />{keyPrimaryLabel(row.keyStatus)}
                    </button>
                  ) : (
                    <button type="button" className="a3-btn is-primary" disabled={busyId === p.id} onClick={() => void claimPlatform(p)}>
                      <ShieldCheck className="a3-ic-sm" />认领到网关
                    </button>
                  )
                ) : null}
              </>
            }
          >
            {tab === 'key' ? (
              <>
                {p.authority === 'llm_gateway' ? (
                  <PocketGroupDrawerSection
                    groups={pocketGroups.filter((g) => g.platformId === p.id)}
                    canWrite={canWrite}
                    onOpenManage={(pgId) => q.set({ open: `pockets-${p.id}`, pg: pgId ?? null, tab: null })}
                  />
                ) : null}
                <ProviderKeyTabContent
                provider={p}
                canWrite={canWrite}
                busy={busyId === p.id}
                keyStatus={row.keyStatus}
                fingerprintText={
                  row.keyStatus === 'unreadable'
                    ? '密文存在但无法解密'
                    : row.keyStatus === 'missing'
                      ? '未配置'
                      : canWrite
                        ? (row.keyFingerprint ?? p.keyFingerprint ?? '已配置')
                        : '已配置'
                }
                keyRecordedAt={row.keyRecordedAt}
                keyRecordedBy={row.keyRecordedBy}
                verify={row.verify}
                inheritCount={row.inheritCount}
                ownKeyCount={row.ownKeyCount}
                keyHistory={row.keyHistory}
                schedule={row.schedule}
                onClaim={() => void claimPlatform(p)}
                onReplace={() => q.set({ open: `replace-${p.id}`, tab: null })}
                onOpenRotation={(rtId) => q.set({ open: 'rotation', rt: rtId, tab: null })}
              />
              </>
            ) : null}

            {tab === 'conn' ? (
              <>
                <Sec
                  title={editId === p.id ? '编辑连接' : '连接配置'}
                  action={
                    canWrite && p.authority === 'llm_gateway' && editId !== p.id ? (
                      <button type="button" className="a3-link is-accent lg-provider-edit-trigger" disabled={busyId === p.id} onClick={() => beginEdit(p)}>
                        编辑连接
                      </button>
                    ) : null
                  }
                >
                  {canWrite && p.authority === 'llm_gateway' && editId === p.id ? (
                    renderConnectionEditor(p)
                  ) : (
                    <dl className="a3-kv">
                      {connFacts.map((fact) => (
                        <div key={fact.label} style={{ display: 'contents' }}>
                          <dt>{fact.label}</dt>
                          <dd>{fact.value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 12 }}>
                    <Link className="a3-link is-accent a3-small" to={`/logs?platformId=${encodeURIComponent(p.id)}`}>查看全部请求记录</Link>
                    <Link className="a3-link is-accent a3-small" to={`/platforms/view?id=${encodeURIComponent(p.id)}&name=${encodeURIComponent(p.name)}`}>供应方独立详情</Link>
                  </div>
                </Sec>
                {canWrite && p.authority === 'llm_gateway' ? (
                  <Sec title="网络连通采样">
                    <UpstreamNetworkTest kind="platform" id={p.id} revision={p.updatedAt} disabled={editId === p.id} />
                  </Sec>
                ) : null}
              </>
            ) : null}

            {tab === 'mdl' ? (
              <Sec
                title={modelsState === 'ready' ? `${ownedRows(p.id).length} 个已接入型号` : '已接入型号'}
                action={
                  modelsState === 'ready' ? (
                    <ProviderModelImportAction
                      onRegister={canWrite && p.authority === 'llm_gateway' && p.hasKey && p.platformType !== 'claude' ? () => void openDiscovery(p) : undefined}
                      busy={busyId === p.id}
                    />
                  ) : null
                }
              >
                {modelsState === 'error' ? (
                  <InlineAlert tone="error">
                    模型加载失败，接入数量与关联状态未知。
                    <Button size="sm" variant="ghost" onClick={() => void refreshOwnedModels()}>重新加载</Button>
                  </InlineAlert>
                ) : modelsState === 'loading' ? (
                  <p className="a3-t3 a3-small" style={{ margin: 0 }}>正在读取已接入型号…</p>
                ) : (
                  <ProviderModelsPanel rows={ownedRows(p.id)} />
                )}
              </Sec>
            ) : null}
          </Drawer>
        );
      })() : null}

      {open?.startsWith('test-') && rowById(open.slice(5)) ? (() => {
        const row = rowById(open.slice(5))!;
        return (
          <KeyTestDrawer
            target={toKeyTarget(row)}
            onClose={closeDrawer}
            onReplace={() => q.set({ open: `replace-${row.p.id}`, tab: null })}
            onStartFullTest={(rt) => q.set({ open: 'rotation', rt, tab: null })}
          />
        );
      })() : null}

      {open?.startsWith('replace-') && canWrite && rowById(open.slice(8))?.p.authority === 'llm_gateway' ? (() => {
        const row = rowById(open.slice(8))!;
        return (
          <ReplaceKeyDrawer
            target={toKeyTarget(row)}
            onClose={closeDrawer}
            save={(body) => rotatePlatformApiKeyWithTest(row.p.id, body)}
            onOutcomeUnknown={(fp) => {
              reloadAll();
              setToast(`保存结果未确认，请刷新核对「${row.p.name}」的当前指纹${fp ? `是否为 ${fp}` : ''}`);
            }}
            onSaved={({ rotationTestId }) => {
              reloadAll();
              if (rotationTestId) q.set({ open: 'rotation', rt: rotationTestId, tab: null });
              else closeDrawer();
            }}
          />
        );
      })() : null}

      {open === 'rotation' && q.get('rt') ? (
        <RotationDrawer
          testId={q.get('rt')!}
          onClose={() => { reloadAll(); closeDrawer(); }}
          onUseOwnKey={(modelId) => navigate(`/models?open=key-${encodeURIComponent(modelId)}`)}
          onDisableModel={async (modelId) => {
            const res = await setModelEnabled(modelId, false);
            if (!res.success) throw new Error(res.error?.message || '停用没有成功，请稍后重试。');
            void refreshOwnedModels();
            void loadKeyOverview();
          }}
          onRetest={(newTestId) => q.set({ open: 'rotation', rt: newTestId })}
        />
      ) : null}

      {open === 'create' && canWrite ? (
        <ProviderCreateDrawer
          presets={presets}
          onClose={closeDrawer}
          onCreated={(created) => void handleCreatedProvider(created)}
        />
      ) : null}

      {open === 'netdiag' ? (
        <ProviderNetworkDiagDrawer providers={items} onClose={closeDrawer} />
      ) : null}

      {open?.startsWith('proxy-') && canWrite && rowById(open.slice(6))?.p.authority === 'llm_gateway' ? (() => {
        const row = rowById(open.slice(6))!;
        return (
          <ProviderProxyDrawer
            provider={row.p}
            onClose={closeDrawer}
            onSaved={(updated) => {
              setItems((prev) => {
                const next = prev ? prev.map((x) => (x.id === updated.id ? updated : x)) : prev;
                if (next) patchCache({ items: next });
                return next;
              });
              setToast(`已更新「${updated.name}」的连接方式`);
              closeDrawer();
            }}
          />
        );
      })() : null}

      {open?.startsWith('delete-') && canWrite && rowById(open.slice(7))?.p.authority === 'llm_gateway' ? (() => {
        const row = rowById(open.slice(7))!;
        return (
          <SmartDeleteDialog
            entityType="platform"
            entityId={row.p.id}
            fallbackName={row.p.name}
            onClose={closeDrawer}
            onDeleted={(result) => {
              setItems((prev) => {
                const next = prev ? prev.filter((x) => x.id !== row.p.id) : prev;
                if (next) patchCache({ items: next });
                return next;
              });
              setTestResult((prev) => {
                const next = { ...prev };
                delete next[row.p.id];
                return next;
              });
              setToast(result.detachedSummary.length > 0
                ? `已删除供应方「${row.p.name}」：${result.detachedSummary.join('；')}`
                : `已删除供应方「${row.p.name}」`);
              void loadKeyOverview();
              void refreshOwnedModels();
              closeDrawer();
            }}
          />
        );
      })() : null}

      {open?.startsWith('pockets-') && rowById(open.slice(8)) ? (() => {
        const row = rowById(open.slice(8))!;
        return (
          <PocketGroupDrawer
            provider={row.p}
            groups={pocketGroups.filter((g) => g.platformId === row.p.id)}
            initialGroupId={q.get('pg')}
            canWrite={canWrite && row.p.authority === 'llm_gateway'}
            onClose={closeDrawer}
            onChanged={(msg) => {
              if (msg) setToast(msg);
              void loadPocketAndBark();
              void refreshOwnedModels();
            }}
          />
        );
      })() : null}

      {discovery ? (
        <Drawer
          title={`${items.find((x) => x.id === discovery.platformId)?.name || discovery.platformId} · 从上游导入型号`}
          onClose={() => setDiscovery(null)}
          testid="discovery-drawer"
          wide
        >
          <Sec>
            <UpstreamModelPicker
              key={discovery.platformId}
              data={discovery.data}
              busy={busyId === discovery.platformId}
              onImport={(selected) => void runImport(discovery.platformId, selected)}
              onCancel={() => setDiscovery(null)}
              onRegistered={() => {
                const owner = items.find((x) => x.id === discovery.platformId);
                if (owner) void openDiscovery(owner);
              }}
            />
          </Sec>
        </Drawer>
      ) : null}
    </div>
  );
}
