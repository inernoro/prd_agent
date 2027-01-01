import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import './ExchangesPage.css';
import {
  AlertTriangle,
  ArrowRight,
  AudioLines,
  Eye,
  Image,
  KeyRound,
  Layers3,
  MoreHorizontal,
  Pencil,
  Plus,
  Route,
  ShieldCheck,
  Trash2,
  Video,
  Zap,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  bulkRotateApiKeys,
  claimExchangeToGateway,
  createExchange,
  deleteExchange,
  deleteExchangeApiKey,
  getExchangeKeyOverview,
  getExchangeMeta,
  getExchanges,
  getImageLayeringCapability,
  installImageLayeringCapability,
  rotateExchangeApiKeyWithTest,
  updateExchange,
  updateExchangeProxy,
} from '@/lib/api';
import type {
  ApiResponse,
  CreateExchangeRequest,
  ExchangeItem,
  ExchangeMetaData,
  ExchangeModelWriteRequest,
  ImageLayeringCapabilityStatus,
  UpdateExchangeRequest,
  UpstreamProxyDraft,
  UpstreamProxyView,
} from '@/lib/types';
import type { ExchangeKeyOverview, KeyStatus, VerifyState } from '@/lib/keyLoopTypes';
import {
  EditableProxyBadge,
  GlobalUpstreamProxyControl,
  ProxyBadge,
  ProxyFields,
  UpstreamNetworkTest,
  proxyDraft,
} from '@/components/UpstreamProxySettings';
import { Button, InlineAlert, ReadOnlyNotice } from '@/components/ui';
import { FormGrid, HelpPopover, TutorialLink } from '@/components/PageShell';
import { InlineRefreshBadge, TableSkeleton } from '@/components/a3/PageSkeleton';
import {
  Dot,
  Drawer,
  Menu,
  PageHead,
  SearchBox,
  Sec,
  Seg,
  Tag,
  UpstreamTabs,
  fmtWhen,
  useQuery,
} from '@/components/a3/kit';
import { KeyTestDrawer, ReplaceKeyDrawer, RotationDrawer, keyPrimaryLabel, type KeyTarget } from '@/components/a3/KeyFlow';
import { SmartDeleteDialog } from '@/components/a3/SmartDeleteDialog';
import { useDialogs } from '@/components/ConfirmDialog';
import { useAuth } from '@/lib/auth';
import {
  beginExchangeWriteSession,
  bindExchangeWriteScope,
  finishExchangeWriteSession,
  markExchangeWriteUncertain,
  readExchangeWriteSession,
  subscribeExchangeWriteSession,
} from '@/lib/exchangeWriteSession';
import { canUseCapability } from '@/lib/access';
import { readViewCache, writeViewCache } from '@/lib/viewCache';
import { GAP } from '@/lib/surface';
import { FIELD_INPUT, FIELD_LABEL, HINT_TEXT, MONO_META, SECTION_TITLE } from '@/lib/typography';

type ExchangeFilter = 'all' | 'on' | 'attn';
type ExchangeDetailTab = 'route' | 'key' | 'diag';

type ExchangeViewCache = {
  items?: ExchangeItem[];
  meta?: ExchangeMetaData;
  keyOverview?: Array<[string, ExchangeKeyOverview]>;
  revealFp?: boolean;
  layeringCapability?: ImageLayeringCapabilityStatus | null;
};

type ExchangeFormState = {
  proxy?: UpstreamProxyDraft;
  storedProxy?: UpstreamProxyView | null;
  name: string;
  targetUrl: string;
  apiKey: string;
  targetAuthScheme: string;
  transformerType: string;
  resourceId: string;
  enabled: boolean;
  description: string;
  models: ExchangeModelWriteRequest[];
  version: number;
};

const emptyModel = (): ExchangeModelWriteRequest => ({
  modelId: '',
  displayName: '',
  modelType: 'chat',
  description: '',
  enabled: true,
});

const emptyForm = (): ExchangeFormState => ({
  name: '',
  targetUrl: '',
  apiKey: '',
  targetAuthScheme: 'Bearer',
  transformerType: 'passthrough',
  resourceId: '',
  enabled: true,
  description: '',
  models: [emptyModel()],
  version: 0,
});

/**
 * 上游接口类型旁的 ?。
 * 保留《模型网关权威教程》第 19 章的锚点文案：公网 WSS 仅豆包流式语音识别、其余 HTTP/HTTPS、运行时固定公网 IP。
 */
function TargetTypeHelp() {
  return (
    <HelpPopover label="上游接口类型">
      选择类型后会自动推荐认证方式。只有豆包流式语音识别可使用公网 WSS；其他类型必须使用 HTTP/HTTPS。运行时会固定已验证公网 IP 并校验证书主机名。
    </HelpPopover>
  );
}

const ADAPTER_ICONS: Array<[string, LucideIcon]> = [
  ['fal-image', Image],
  ['gemini-image', Image],
  ['doubao-asr', AudioLines],
  ['doubao-tts', AudioLines],
  ['volcengine-video', Video],
];

function adapterIcon(transformerType: string | null | undefined): LucideIcon {
  const type = String(transformerType ?? '');
  return ADAPTER_ICONS.find(([prefix]) => type.startsWith(prefix))?.[1] ?? Route;
}

function StatusHelp() {
  return (
    <HelpPopover label="能力状态">
      未安装：还没提交过 Key。配置不完整：转接上游、公开能力、上游供给、凭据四项缺一或被停用，重新提交 Key 会补齐。已安装，等待验证：四项就位但尚未产生成功调用，首次调用成功后自动转为已验证。已验证：日志里已有成功调用记录。
    </HelpPopover>
  );
}

const EX_VERIFY_TONE: Record<VerifyState, 'ok' | 'err' | 'warn' | 'off'> = {
  ok: 'ok',
  err: 'err',
  unreadable: 'err',
  missing: 'warn',
  unknown: 'off',
};

const EXCHANGE_KEY_REJECTED = new Set([
  'INVALID_INPUT',
  'NOT_FOUND',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'NOT_GW_AUTHORITY',
  'API_KEY_CRYPTO_NOT_READY',
  'KEY_CHECK_FAILED',
]);

function extractHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '未配置地址';
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function ExchangesPage() {
  const q = useQuery();
  const open = q.get('open');
  const rawTab = q.get('tab');
  const activeTab: ExchangeDetailTab = rawTab === 'key' || rawTab === 'diag' ? rawTab : 'route';
  const search = q.get('q') ?? '';
  const rawState = q.get('state');
  const stateFilter: ExchangeFilter = rawState === 'on' || rawState === 'attn' ? rawState : 'all';

  const { tenant, user } = useAuth();
  const taskScope = JSON.stringify([tenant?.id, tenant?.role, user?.username]);
  const cacheKey = `exchanges:${taskScope}`;
  const cachedView = useMemo(() => readViewCache<ExchangeViewCache>(cacheKey)?.value ?? null, [cacheKey]);
  const patchCache = useCallback((patch: Partial<ExchangeViewCache>) => {
    const prev = readViewCache<ExchangeViewCache>(cacheKey)?.value ?? {};
    writeViewCache<ExchangeViewCache>(cacheKey, { ...prev, ...patch });
  }, [cacheKey]);

  const pendingTask = useSyncExternalStore(
    subscribeExchangeWriteSession,
    () => readExchangeWriteSession(taskScope),
    () => null,
  );
  const writeToken = useRef<number | null>(null);
  const renderedScope = useRef(taskScope);
  renderedScope.current = taskScope;
  const isScopeCurrent = () => renderedScope.current === taskScope;
  const [dataScope, setDataScope] = useState(taskScope);
  useEffect(() => { bindExchangeWriteScope(taskScope); }, [taskScope]);

  const [searchParams] = useSearchParams();
  const location = useLocation();
  const capabilityDisclosure = useRef<HTMLDetailsElement>(null);
  const [refresh, setRefresh] = useState(0);
  const [reading, setReading] = useState(false);
  const [capabilityLoading, setCapabilityLoading] = useState(() => cachedView?.layeringCapability === undefined);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const focusedExchangeId = searchParams.get('exchangeId')?.trim() || null;
  const canWrite = canUseCapability(tenant?.role, 'configWrite');
  const { confirm } = useDialogs();

  const [smartDeleteExchange, setSmartDeleteExchange] = useState<ExchangeItem | null>(null);
  const [items, setItems] = useState<ExchangeItem[] | null>(() => cachedView?.items ?? null);
  const [meta, setMeta] = useState<ExchangeMetaData | null>(() => cachedView?.meta ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ el: HTMLElement; item: ExchangeItem } | null>(null);
  const [bulkKeyValue, setBulkKeyValue] = useState('');
  const [bulkOnlyMissing, setBulkOnlyMissing] = useState(true);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<'info' | 'error' | 'ok'>('info');

  const writeUncertain = pendingTask?.phase === 'unknown' ? pendingTask.label : null;
  const uncertainSecret = pendingTask?.secret ?? false;
  const pendingTarget = useRef<((list: ExchangeItem[]) => boolean) | null>(pendingTask?.matches ?? null);
  const blocked = !!busyId || !!pendingTask || reading;

  const beginOperation = (label: string, secret = false, targetId?: string, targetName?: string) => {
    writeToken.current = beginExchangeWriteSession(taskScope, {
      label,
      secret,
      targetId,
      targetName,
      matches: pendingTarget.current || undefined,
    });
    return writeToken.current !== null;
  };
  const finishOperation = () => finishExchangeWriteSession(taskScope, writeToken.current);

  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ExchangeFormState>(emptyForm);
  const [savedItem, setSavedItem] = useState<ExchangeItem | null>(null);
  const [layeringCapability, setLayeringCapability] = useState<ImageLayeringCapabilityStatus | null>(
    () => cachedView?.layeringCapability ?? null,
  );
  const [layeringApiKey, setLayeringApiKey] = useState('');
  const [keyOverviewMap, setKeyOverviewMap] = useState<Map<string, ExchangeKeyOverview>>(
    () => new Map(cachedView?.keyOverview ?? []),
  );
  const [revealFp, setRevealFp] = useState(() => cachedView?.revealFp ?? false);

  useEffect(() => {
    if (dataScope === taskScope) return;
    const nextCache = readViewCache<ExchangeViewCache>(cacheKey)?.value ?? null;
    setDataScope(taskScope);
    setItems(nextCache?.items ?? null);
    setMeta(nextCache?.meta ?? null);
    setLayeringCapability(nextCache?.layeringCapability ?? null);
    setCapabilityLoading(nextCache?.layeringCapability === undefined);
    setError(null);
    setNotice(null);
    setBusyId(null);
    setMenu(null);
    setKeyOverviewMap(new Map(nextCache?.keyOverview ?? []));
    setRevealFp(nextCache?.revealFp ?? false);
    setFormMode(null);
    setEditingId(null);
    setForm(emptyForm());
    setBulkKeyValue('');
    setBulkConfirm(false);
    setLayeringApiKey('');
    setSavedItem(null);
    pendingTarget.current = null;
  }, [taskScope, dataScope, cacheKey]);

  useEffect(() => {
    let alive = true;
    getExchangeKeyOverview()
      .catch(() => null)
      .then((res) => {
        if (!alive) return;
        if (res && res.success && res.data && Array.isArray(res.data.items)) {
          const entries: Array<[string, ExchangeKeyOverview]> = res.data.items.map((entry) => [entry.exchangeId, entry]);
          const nextReveal = res.data.revealFingerprint !== false;
          setKeyOverviewMap(new Map(entries));
          setRevealFp(nextReveal);
          patchCache({ keyOverview: entries, revealFp: nextReveal });
        } else {
          setKeyOverviewMap(new Map());
          setRevealFp(false);
        }
      });
    return () => { alive = false; };
  }, [refresh, taskScope, patchCache]);

  useEffect(() => {
    let alive = true;
    setReading(true);
    setError(null);
    getExchanges({})
      .catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '转接映射读取中断' } }))
      .then((res) => {
        if (!alive) return;
        setReading(false);
        if (res.success) {
          setItems(res.data.items);
          patchCache({ items: res.data.items });
          if (writeUncertain && pendingTask?.matches?.(res.data.items)) {
            pendingTarget.current = null;
            finishExchangeWriteSession(taskScope, pendingTask.token);
            if (formMode === 'edit' && editingId) {
              const current = res.data.items.find((item) => item.id === editingId);
              if (current) setForm((draft) => ({ ...draft, version: current.version }));
            }
            setNoticeTone('info');
            setNotice('已读到与本次提交匹配的当前配置，请核对目标与审计；不据此推断具体密钥内容。');
          }
        } else {
          setError(res.error?.message || '转接上游加载失败');
        }
      });
    return () => { alive = false; };
  }, [refresh, taskScope, patchCache]);

  useEffect(() => {
    let alive = true;
    getExchangeMeta()
      .catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '转接选项读取中断' } }))
      .then((res) => {
        if (!alive) return;
        if (res.success) {
          setMeta(res.data);
          patchCache({ meta: res.data });
        } else {
          setError(res.error?.message || '转接配置选项加载失败');
        }
      });
    return () => { alive = false; };
  }, [refresh, taskScope, patchCache]);

  useEffect(() => {
    let alive = true;
    setCapabilityLoading((prev) => (layeringCapability ? prev : true));
    setCapabilityError(null);
    getImageLayeringCapability()
      .catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '专项能力状态读取中断' } }))
      .then((res) => {
        if (!alive) return;
        setCapabilityLoading(false);
        if (res.success) {
          setLayeringCapability(res.data);
          patchCache({ layeringCapability: res.data });
        } else {
          setLayeringCapability(null);
          setCapabilityError(res.error?.message || '图片分层能力状态读取失败');
        }
      });
    return () => { alive = false; };
  }, [refresh, taskScope, patchCache]);

  useEffect(() => {
    if (!focusedExchangeId || items === null) return;
    if (!items.some((item) => item.id === focusedExchangeId)) {
      setNotice('当前租户中没有找到该转接上游');
    }
  }, [focusedExchangeId, items]);

  useEffect(() => {
    if (location.hash !== '#image-layering' || !capabilityDisclosure.current) return;
    capabilityDisclosure.current.open = true;
    capabilityDisclosure.current.scrollIntoView?.({ block: 'start' });
  }, [location.hash]);

  useEffect(() => {
    if (!notice || noticeTone !== 'ok') return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice, noticeTone]);

  function writeFailure(err: { code?: string; message?: string }, operation: string) {
    setNoticeTone('error');
    if (!err.code || !EXCHANGE_REJECTIONS.has(err.code)) {
      markExchangeWriteUncertain(taskScope, writeToken.current);
      setNotice(`${operation}结果未确认，服务端可能已变更。提交内容已保留，请刷新核对审计，暂不重复提交。`);
    } else {
      pendingTarget.current = null;
      finishOperation();
      setNotice(
        err.code === 'EXCHANGE_CONCURRENTLY_MODIFIED'
          ? '配置已被其他人修改。输入已保留，请关闭并重新打开最新版本后合并修改。'
          : err.message || `${operation}被拒绝`,
      );
    }
  }

  async function endUnconfirmedTask() {
    if (!pendingTask || pendingTask.phase !== 'unknown') return;
    const task = pendingTask;
    if (!(await confirm({
      title: `结束“${task.targetName || task.label}”的本次核对？`,
      description: '本次写入结果仍未确认。结束只清除控制台待核任务，不撤销或证明服务端变化。请在核对审计或上游后台后，按已知状态开始新的维护；系统不会重发本次请求。',
      confirmLabel: '结束核对，不重试本次提交',
    }))) return;
    const current = readExchangeWriteSession(taskScope);
    if (!current || current.token !== task.token || current.phase !== 'unknown') return;
    finishExchangeWriteSession(taskScope, task.token);
    pendingTarget.current = null;
    setFormMode(null);
    setEditingId(null);
    setForm(emptyForm());
    setBulkKeyValue('');
    setBulkConfirm(false);
    setLayeringApiKey('');
    setNoticeTone('info');
    setNotice('已结束本次核对，不代表服务端成功或已撤销。后续维护请以核实的状态为准。');
  }

  const closeDrawer = useCallback(() => {
    q.set({ open: null, tab: null, rt: null, exchangeId: null });
  }, [q]);

  function openCreate() {
    if (!canWrite || blocked) return;
    closeDrawer();
    setNoticeTone('info');
    setForm(emptyForm());
    setEditingId(null);
    setFormMode('create');
    setSavedItem(null);
    setNotice(null);
  }

  function openEdit(item: ExchangeItem) {
    if (!canWrite || blocked) return;
    closeDrawer();
    setNoticeTone('info');
    setForm({
      proxy: proxyDraft(item.proxy),
      storedProxy: item.proxy,
      name: item.name,
      targetUrl: item.targetUrl,
      apiKey: '',
      targetAuthScheme: item.targetAuthScheme || 'Bearer',
      transformerType: item.transformerType || 'passthrough',
      resourceId: item.resourceId || '',
      enabled: item.enabled,
      description: item.description || '',
      models: item.models.length ? item.models.map((model) => ({ ...model })) : [emptyModel()],
      version: item.version,
    });
    setEditingId(item.id);
    setFormMode('edit');
    setSavedItem(null);
    setNotice(null);
  }

  function closeForm() {
    if (blocked) return;
    setFormMode(null);
    setEditingId(null);
    setForm(emptyForm());
  }

  function updateForm(nextForm: ExchangeFormState) {
    setForm(nextForm);
    setNotice(null);
  }

  function updateModel(index: number, patch: Partial<ExchangeModelWriteRequest>) {
    setForm((current) => ({
      ...current,
      models: current.models.map((model, modelIndex) => (modelIndex === index ? { ...model, ...patch } : model)),
    }));
    setNotice(null);
  }

  async function saveExchange() {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    if (!form.name.trim() || !form.targetUrl.trim()) {
      setNotice('请填写转接上游名称和目标地址');
      return;
    }
    if (form.models.some((model) => !model.modelId.trim())) {
      setNotice('每条模型映射都必须填写上游模型标识');
      return;
    }
    if (form.transformerType === 'doubao-tts' && !/^[A-Za-z0-9._-]{1,160}$/.test(form.resourceId.trim())) {
      setNotice('请填写账号实际开通的语音资源 resourceId，只支持字母、数字、点、下划线或短横线');
      return;
    }
    const modelRows = new Map<string, number>();
    for (const [index, model] of form.models.entries()) {
      const normalizedModelId = model.modelId.trim().toLowerCase();
      const firstRow = modelRows.get(normalizedModelId);
      if (firstRow !== undefined) {
        setNotice(`第 ${index + 1} 行与第 ${firstRow + 1} 行的上游模型标识重复，请删除或改名`);
        return;
      }
      modelRows.set(normalizedModelId, index);
    }
    if (formMode === 'create' && !form.apiKey.trim()) {
      setNotice('首次创建必须填写通讯密钥');
      return;
    }

    const submitted = {
      ...structuredClone(form),
      apiKey: '',
      proxy: form.proxy ? { ...form.proxy, password: undefined } : undefined,
    };
    const submittedId = editingId;
    pendingTarget.current = formMode === 'edit' && !form.proxy?.password
      ? (latest) => latest.some((item) => item.id === submittedId && item.version > submitted.version && exchangeMatchesDraft(item, submitted))
      : null;
    setBusyId(formMode === 'create' ? 'create-exchange' : editingId);
    setNotice(null);
    setSavedItem(null);

    const common = {
      name: form.name.trim(),
      models: form.models.map((model) => ({
        ...model,
        modelId: model.modelId.trim(),
        displayName: model.displayName?.trim() || null,
        description: model.description?.trim() || null,
      })),
      proxy: form.proxy,
      targetUrl: form.targetUrl.trim(),
      targetAuthScheme: form.targetAuthScheme,
      transformerType: form.transformerType,
      resourceId: form.transformerType === 'doubao-tts' ? form.resourceId.trim() : null,
      enabled: form.enabled,
      description: form.description.trim() || null,
    };

    if (!beginOperation('保存转接映射', formMode === 'create' || !!form.proxy?.password, editingId || undefined, form.name.trim())) {
      setBusyId(null);
      return;
    }
    const res = formMode === 'create'
      ? await observedExchangeWrite(createExchange({ ...common, apiKey: form.apiKey.trim() } satisfies CreateExchangeRequest))
      : await observedExchangeWrite(updateExchange(editingId!, { ...common, version: form.version } satisfies UpdateExchangeRequest));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (!res.success) {
      writeFailure(res.error, '保存转接映射');
      return;
    }
    pendingTarget.current = null;
    finishOperation();
    setNoticeTone('ok');

    setItems((current) => {
      const next = !current
        ? [res.data]
        : current.some((item) => item.id === res.data.id)
          ? current.map((item) => (item.id === res.data.id ? res.data : item))
          : [res.data, ...current];
      patchCache({ items: next });
      return next;
    });
    setSavedItem(res.data);
    const hiddenByEnabledFilter = stateFilter === 'on' && !res.data.enabled;
    setNotice(
      hiddenByEnabledFilter
        ? `已更新转接上游「${res.data.name}」，但因已停用不在当前仅启用结果中`
        : formMode === 'create'
          ? `已创建转接上游「${res.data.name}」`
          : `已更新转接上游「${res.data.name}」`,
    );
    setFormMode(null);
    setEditingId(null);
    setForm(emptyForm());
  }

  async function claimExchange(item: ExchangeItem) {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    setBusyId(item.id);
    setNotice(null);
    setSavedItem(null);
    pendingTarget.current = null;
    if (!beginOperation('导入旧配置', false, item.id, item.name)) {
      setBusyId(null);
      return;
    }
    const res = await observedExchangeWrite(claimExchangeToGateway(item.id));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (res.success) {
      pendingTarget.current = null;
      finishOperation();
      setNoticeTone('ok');
      setItems((current) => {
        const next = current?.map((c) => (c.id === res.data.id ? res.data : c)) ?? current;
        if (next) patchCache({ items: next });
        return next;
      });
      setNotice(`已将「${res.data.name}」导入网关配置`);
    } else {
      writeFailure(res.error, '导入旧配置');
    }
  }

  async function clearApiKey(item: ExchangeItem) {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    if (!(await confirm({
      title: `清除「${item.name}」的通讯密钥？`,
      description: '清除后该转接上游不能调用上游接口。',
      tone: 'danger',
      confirmLabel: '清除密钥',
    }))) return;
    setBusyId(item.id);
    setNotice(null);
    setSavedItem(null);
    pendingTarget.current = (latest) => latest.some((c) => c.id === item.id && !c.hasKey);
    if (!beginOperation('清除通讯密钥', false, item.id, item.name)) {
      setBusyId(null);
      return;
    }
    const res = await observedExchangeWrite(deleteExchangeApiKey(item.id));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (res.success) {
      pendingTarget.current = null;
      finishOperation();
      setNoticeTone('ok');
      setItems((current) => {
        const next = current?.map((c) => (c.id === res.data.id ? res.data : c)) ?? current;
        if (next) patchCache({ items: next });
        return next;
      });
      setRefresh((v) => v + 1);
      setNotice(`已清除「${res.data.name}」的通讯密钥`);
    } else {
      writeFailure(res.error, '清除通讯密钥');
    }
  }

  function removeExchange(item: ExchangeItem) {
    if (!canWrite || blocked) return;
    setSmartDeleteExchange(item);
  }

  async function applyBulkApiKey() {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    const apiKey = bulkKeyValue.trim();
    if (!apiKey) {
      setNotice('通讯密钥不能为空');
      return;
    }
    if (!bulkConfirm) {
      setNotice('请先确认批量修改范围');
      return;
    }
    const enabledOnly = stateFilter === 'on';
    const enabledText = enabledOnly ? '启用的' : '';
    const scope = bulkOnlyMissing ? `缺失密钥的${enabledText}转接上游` : `全部${enabledText}转接上游`;
    if (!(await confirm({
      title: `批量更新${scope}的通讯密钥？`,
      description: '这会覆盖范围内每一条的现有密钥。',
      tone: 'danger',
      confirmLabel: '批量更新',
    }))) return;
    setBusyId('bulk-exchange-api-key');
    setNotice(null);
    setSavedItem(null);
    pendingTarget.current = null;
    if (!beginOperation('批量更新通讯密钥', true, undefined, scope)) {
      setBusyId(null);
      return;
    }
    const res = await observedExchangeWrite(bulkRotateApiKeys({
      objectType: 'exchange',
      apiKey,
      enabledOnly,
      onlyMissing: bulkOnlyMissing,
      allGwOwned: true,
    }));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (res.success) {
      pendingTarget.current = null;
      finishOperation();
      setNoticeTone('ok');
      setItems((current) => {
        const next = current?.map((item) => (
          item.authority === 'llm_gateway' && (!bulkOnlyMissing || !item.hasKey) ? { ...item, hasKey: true } : item
        )) ?? current;
        if (next) patchCache({ items: next });
        return next;
      });
      setBulkKeyValue('');
      setBulkConfirm(false);
      setRefresh((v) => v + 1);
      setNotice(`批量轮换完成：匹配 ${res.data.matchedCount}，更新 ${res.data.modifiedCount}，跳过 ${res.data.skippedCount}`);
    } else {
      writeFailure(res.error, '批量更新通讯密钥');
    }
  }

  async function installLayeringCapability() {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    const apiKey = layeringApiKey.trim();
    if (!apiKey) {
      setNotice('请填写 fal.ai API Key');
      return;
    }
    setBusyId('install-image-layering');
    setNotice(null);
    setSavedItem(null);
    pendingTarget.current = null;
    if (!beginOperation('安装专项能力', true, undefined, 'fal.ai 图片分层')) {
      setBusyId(null);
      return;
    }
    const res = await observedExchangeWrite(installImageLayeringCapability(apiKey));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (!res.success) {
      writeFailure(res.error, '安装专项能力');
      return;
    }
    setNoticeTone('ok');
    pendingTarget.current = null;
    finishOperation();
    setLayeringCapability(res.data);
    patchCache({ layeringCapability: res.data });
    setLayeringApiKey('');
    setNotice(res.data.verified
      ? '图片分层能力已更新，并保留真实调用验证状态'
      : '图片分层能力已安装。首次真实调用成功后会自动转为已验证。');
    const exchanges = await observedExchangeWrite(getExchanges({}));
    if (!isScopeCurrent()) return;
    if (exchanges.success) {
      setItems(exchanges.data.items);
      patchCache({ items: exchanges.data.items });
    } else {
      setError('专项能力已确认更新，但列表读取失败，请刷新核对。');
    }
  }

  const resolveKeyInfo = useCallback((item: ExchangeItem) => {
    const ov = keyOverviewMap.get(item.id);
    const keyStatus: KeyStatus = ov?.keyStatus ?? (item.hasKey ? 'ok' : 'missing');
    const fingerprint = canWrite && revealFp ? (ov?.keyFingerprint ?? null) : null;
    const verification = ov?.verification ?? null;
    const needsAttn = !item.enabled
      ? false
      : keyStatus !== 'ok' || verification?.state === 'err' || verification?.state === 'unreadable' || item.authority !== 'llm_gateway';
    const target: KeyTarget = {
      type: 'exchange',
      id: item.id,
      name: item.name || item.id,
      currentFingerprint: fingerprint,
      keyStatus,
      recordedAt: ov?.keyRecordedAt ?? null,
      recordedBy: ov?.keyRecordedBy ?? null,
      affectedCount: item.models.filter((m) => m.enabled).length,
      host: extractHost(item.targetUrl),
    };
    return { ov, keyStatus, fingerprint, verification, needsAttn, target };
  }, [keyOverviewMap, canWrite, revealFp]);

  const exchangeById = useCallback((id: string) => items?.find((x) => x.id === id) ?? null, [items]);

  const openDetailId = useMemo(() => {
    if (open?.startsWith('ex-')) return open.slice(3);
    if (!open && focusedExchangeId && items?.some((x) => x.id === focusedExchangeId)) return focusedExchangeId;
    return null;
  }, [open, focusedExchangeId, items]);

  const activeDetailItem = openDetailId ? exchangeById(openDetailId) : null;

  const filteredItems = useMemo(() => {
    if (!items) return [];
    const kw = search.trim().toLowerCase();
    return items.filter((item) => {
      const info = resolveKeyInfo(item);
      if (stateFilter === 'on' && !item.enabled) return false;
      if (stateFilter === 'attn' && !info.needsAttn) return false;
      if (!kw) return true;
      const hay = `${item.name} ${item.transformerType || ''} ${item.targetUrl || ''} ${item.models.map((m) => `${m.modelId} ${m.displayName || ''}`).join(' ')}`.toLowerCase();
      return hay.includes(kw);
    });
  }, [items, search, stateFilter, resolveKeyInfo]);

  const headHelp = (
    <HelpPopover label="工作原理" align="end">
      <p style={{ margin: 0 }}>
        转接上游把非标准接口（如语音、视频、专用生图）按适配器映射成明确用途的型号，之后即可像供应方模型一样挂进公开模型线路。密钥只写不读，保存不会产生上游调用费用。
      </p>
      <div style={{ marginTop: 8 }}>
        <TutorialLink chapter="daily-02-routing-and-protocols">查看教程：多上游与协议适配</TutorialLink>
      </div>
    </HelpPopover>
  );

  // 切换组织或冷启动加载：保留页头与页签稳住壳体坐标，只在表区渲染骨架
  if (dataScope !== taskScope || !items || !meta) {
    return (
      <div className="a3-page" data-a3="exchanges-page">
        <PageHead
          title="转接上游"
          actions={
            <>
              {headHelp}
              <GlobalUpstreamProxyControl />
              {canWrite ? (
                <button type="button" className="a3-btn is-primary" disabled>
                  <Plus className="a3-ic-sm" />新建转接上游
                </button>
              ) : null}
            </>
          }
        />
        <UpstreamTabs active="exchanges" />
        {error ? (
          <div className="a3-notice is-err" role="alert">
            <AlertTriangle className="a3-ic" />
            <span className="a3-grow">{error}</span>
            <button type="button" className="a3-link" onClick={() => setRefresh((v) => v + 1)}>重试</button>
          </div>
        ) : (
          <TableSkeleton rows={5} columns={5} withToolbar a3 label="正在加载转接上游" />
        )}
      </div>
    );
  }

  const enabledCount = items.filter((item) => item.enabled).length;
  const verifiedCount = items.filter((item) => {
    const info = resolveKeyInfo(item);
    return item.enabled && info.keyStatus === 'ok' && (!info.verification || info.verification.state === 'ok');
  }).length;
  const attnCount = items.filter((item) => resolveKeyInfo(item).needsAttn).length;
  const hasFilters = Boolean(search.trim()) || stateFilter !== 'all';

  return (
    <div className="a3-page" data-a3="exchanges-page" data-ready="true">
      <PageHead
        title="转接上游"
        meta={
          <>
            <span><b>{items.length}</b> 个转接映射</span>
            <span><b>{verifiedCount}</b> 把密钥正常</span>
            {attnCount > 0 ? <span className="a3-warn"><b style={{ color: 'inherit' }}>{attnCount}</b> 个需处理</span> : null}
            {reading ? <InlineRefreshBadge label="正在同步转接上游" /> : null}
          </>
        }
        actions={
          <>
            {headHelp}
            <GlobalUpstreamProxyControl />
            <button type="button" className="a3-btn is-ghost" disabled={reading || !!busyId} onClick={() => setRefresh((v) => v + 1)}>
              {reading ? '正在读取' : '刷新映射'}
            </button>
            {canWrite ? (
              <button type="button" className="a3-btn is-primary" disabled={!meta || blocked} onClick={openCreate}>
                <Plus className="a3-ic-sm" />新建转接上游
              </button>
            ) : null}
          </>
        }
      />

      <UpstreamTabs active="exchanges" counts={{ exchanges: items.length }} />

      {!canWrite ? <div className="a3-exchange-alert"><ReadOnlyNotice /></div> : null}
      {notice ? (
        <div className="a3-exchange-alert">
          <InlineAlert tone={noticeTone}>
            {notice}
            {savedItem && noticeTone === 'ok' ? (
              <span className="a3-exchange-next-links">
                {stateFilter === 'on' && !savedItem.enabled ? (
                  <button
                    type="button"
                    className="a3-link is-accent a3-small"
                    onClick={() => q.set({ state: null, q: null, open: `ex-${savedItem.id}`, tab: null })}
                  >
                    显示全部并定位
                  </button>
                ) : null}
                <Link className="a3-link is-accent a3-small" to={`/audits?targetType=llmgw_model_exchange&search=${encodeURIComponent(savedItem.id)}`}>
                  查看审计<ArrowRight className="a3-ic-sm" />
                </Link>
                <Link className="a3-link is-accent a3-small" to="/logical-models">
                  关联公开模型<ArrowRight className="a3-ic-sm" />
                </Link>
              </span>
            ) : null}
          </InlineAlert>
        </div>
      ) : null}
      {error ? (
        <div className="a3-notice is-err" role="alert">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">{error}</span>
          <button type="button" className="a3-link" onClick={() => setRefresh((v) => v + 1)}>重试</button>
        </div>
      ) : null}
      {pendingTask ? (
        <div role="status" className="a3-notice lg-exchange-unknown">
          <AlertTriangle className="a3-ic" />
          <span className="a3-grow">
            <b>{pendingTask.label}{pendingTask.phase === 'submitting' ? '仍在提交' : '待核实'}{pendingTask.targetName ? ` · ${pendingTask.targetName}` : ''}</b>
            {' '}
            {uncertainSecret ? '密钥不回显，请核对审计与上游后台。' : '请刷新核对目标状态与审计，确认前不重复提交。'}
          </span>
          <Link
            className="a3-link is-accent"
            to={`/audits?targetType=llmgw_model_exchange${pendingTask.targetId ? `&search=${encodeURIComponent(pendingTask.targetId)}` : ''}`}
          >
            核对审计<ArrowRight className="a3-ic-sm" />
          </Link>
          {pendingTask.phase === 'unknown' ? (
            <button type="button" className="a3-btn is-sm is-ghost" onClick={() => void endUnconfirmedTask()}>
              结束核对
            </button>
          ) : null}
        </div>
      ) : null}

      <fieldset disabled={!!busyId} style={{ display: 'contents', border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        {formMode && meta ? (
          <fieldset disabled={!!busyId || !!pendingTask} style={{ display: 'contents', border: 0, margin: 0, padding: 0, minWidth: 0 }}>
            <ExchangeForm
              mode={formMode}
              form={form}
              meta={meta}
              busy={!!busyId}
              onChange={updateForm}
              onUpdateModel={updateModel}
              onSave={() => void saveExchange()}
              onCancel={closeForm}
            />
          </fieldset>
        ) : null}

        <div className="a3-toolbar">
          <SearchBox
            value={search}
            onChange={(v) => q.set({ q: v || null })}
            placeholder="搜索名称、适配器或目标地址"
            label="搜索转接上游"
            testid="exchange-search"
          />
          <Seg<ExchangeFilter>
            label="状态"
            testid="exchange-seg"
            value={stateFilter}
            onChange={(v) => q.set({ state: v === 'all' ? null : v })}
            items={[
              { key: 'all', label: '全部', n: items.length },
              { key: 'on', label: '已启用', n: enabledCount },
              { key: 'attn', label: '需处理', n: attnCount },
            ]}
          />
          <span className="a3-end">
            {hasFilters ? (
              <>
                <span className="a3-num">{filteredItems.length} / {items.length} 条</span>
                <button type="button" className="a3-inline-act" onClick={() => q.set({ q: null, state: null })}>
                  清除筛选
                </button>
              </>
            ) : (
              '点击任意行查看路由与模型映射'
            )}
          </span>
        </div>

        {items.length === 0 ? (
          <div className="a3-notice is-neutral" data-a3="exchanges-empty">
            <Route className="a3-ic" />
            <span className="a3-grow">暂无转接上游，新建后即可在公开模型绑定。</span>
            {canWrite ? (
              <button type="button" className="a3-link is-accent" onClick={openCreate}>
                新建转接上游
              </button>
            ) : null}
          </div>
        ) : (
          <div className="a3-table-wrap">
            <table className="a3-table is-tall">
              <colgroup>
                <col style={{ width: '28%' }} />
                <col className="a3-col-ex-target" style={{ width: '24%' }} />
                <col style={{ width: '20%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: 210 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>名称与适配器</th>
                  <th className="a3-col-ex-target">目标地址与出口</th>
                  <th>当前密钥</th>
                  <th>状态</th>
                  <th />
                </tr>
              </thead>
              <tbody data-testid="exchange-list">
                {filteredItems.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="a3-t3" style={{ textAlign: 'center', height: 72 }}>
                      无匹配项
                    </td>
                  </tr>
                ) : filteredItems.map((item) => {
                  const keyInfo = resolveKeyInfo(item);
                  const verify = keyInfo.verification;
                  const AdapterIcon = adapterIcon(item.transformerType);
                  const isOpen = openDetailId === item.id;
                  const primaryKeyLabel = keyPrimaryLabel(keyInfo.keyStatus);
                  const targetHost = extractHost(item.targetUrl);
                  return (
                    <tr
                      key={item.id}
                      id={`exchange-card-${item.id}`}
                      className={`a3-row${isOpen ? ' is-open' : ''}`}
                      data-a3="exchange-row"
                      data-id={item.id}
                      tabIndex={0}
                      aria-label={item.name || item.id}
                      aria-expanded={isOpen}
                      onClick={() => q.set({ open: `ex-${item.id}`, tab: null, rt: null, exchangeId: null })}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          q.set({ open: `ex-${item.id}`, tab: null, rt: null, exchangeId: null });
                        }
                      }}
                    >
                      <td>
                        <div className="a3-ex-identity">
                          <span className="a3-ex-icon"><AdapterIcon size={15} aria-hidden="true" /></span>
                          <div className="a3-vcell">
                            <span className="a3-main">{item.name || item.id}</span>
                            <small>{item.transformerType || 'passthrough'} · {item.models.length} 个映射型号</small>
                          </div>
                          {item.authority !== 'llm_gateway' ? <Tag tone="warn">待导入</Tag> : null}
                        </div>
                      </td>
                      <td className="a3-col-ex-target" onClick={(e) => e.stopPropagation()}>
                        <div className="a3-ex-target-cell">
                          <span className="a3-mono a3-t2" title={item.targetUrl}>{targetHost}</span>
                          <EditableProxyBadge
                            key={`${item.id}:${item.version}`}
                            name={item.name || item.id}
                            proxy={item.proxy}
                            onSave={canWrite && item.authority === 'llm_gateway' ? async (proxy) => {
                              const res = await updateExchangeProxy(item.id, { proxy, version: item.version });
                              if (res.success) {
                                setItems((cur) => {
                                  const next = cur?.map((c) => (c.id === item.id ? res.data : c)) ?? cur;
                                  if (next) patchCache({ items: next });
                                  return next;
                                });
                              }
                              return res;
                            } : undefined}
                          />
                        </div>
                      </td>
                      <td className="a3-keep">
                        {keyInfo.keyStatus === 'unreadable' ? (
                          <Tag tone="err">无法解密</Tag>
                        ) : keyInfo.keyStatus === 'missing' ? (
                          <Tag tone="warn">未配置</Tag>
                        ) : (
                          <div className="a3-vcell">
                            <span className="a3-st">
                              {keyInfo.fingerprint ? <span className="a3-fp" data-a3="fingerprint">{keyInfo.fingerprint}</span> : <span className="a3-t2">已配置</span>}
                              {verify && verify.state !== 'unknown' ? (
                                <span
                                  className={`a3-small ${verify.state === 'ok' ? 'a3-t3' : verify.state === 'missing' ? 'a3-warn' : 'a3-err'}`}
                                  data-a3="exchange-verify"
                                >
                                  {verify.text}
                                </span>
                              ) : null}
                            </span>
                            {verify?.at ? <small>{fmtWhen(verify.at)}</small> : null}
                          </div>
                        )}
                      </td>
                      <td className="a3-keep">
                        {!item.enabled ? (
                          <span className="a3-st a3-t3"><Dot tone="off" />已停用</span>
                        ) : keyInfo.needsAttn ? (
                          <span className="a3-st">
                            <Dot tone={keyInfo.keyStatus === 'unreadable' || verify?.state === 'err' ? 'err' : 'warn'} />
                            <span className={keyInfo.keyStatus === 'unreadable' || verify?.state === 'err' ? 'a3-err' : 'a3-warn'}>需处理</span>
                          </span>
                        ) : (
                          <span className="a3-t2">已启用</span>
                        )}
                      </td>
                      <td className="a3-acts" onClick={(e) => e.stopPropagation()}>
                        <span className={isOpen ? 'is-always' : undefined}>
                          {canWrite && item.authority === 'llm_gateway' ? (
                            <>
                              <button
                                type="button"
                                className="a3-btn is-ghost is-sm"
                                data-a3="exchange-replace"
                                disabled={blocked}
                                onClick={() => q.set({ open: `replace-${item.id}`, tab: null, rt: null })}
                              >
                                <KeyRound className="a3-ic-sm" />{primaryKeyLabel}
                              </button>
                              <button
                                type="button"
                                className="a3-btn is-ghost is-sm"
                                disabled={blocked}
                                onClick={() => openEdit(item)}
                              >
                                编辑映射
                              </button>
                              <button
                                type="button"
                                className="a3-iconbtn is-sm"
                                aria-label="更多操作"
                                onClick={(e) => setMenu({ el: e.currentTarget, item })}
                              >
                                <MoreHorizontal className="a3-ic-sm" />
                              </button>
                            </>
                          ) : canWrite ? (
                            <button
                              type="button"
                              className="a3-btn is-sm"
                              disabled={blocked}
                              onClick={() => void claimExchange(item)}
                            >
                              <ShieldCheck className="a3-ic-sm" />导入旧配置
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="a3-btn is-ghost is-sm"
                              onClick={() => q.set({ open: `ex-${item.id}`, tab: null, rt: null })}
                            >
                              查看路由
                            </button>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* 低频维护区（贴边细分隔线，无卡片套卡片） */}
        <div className="a3-exchange-maint">
          <details id="image-layering" ref={capabilityDisclosure} className="lg-exchange-capability">
            <summary>
              <Layers3 size={15} aria-hidden="true" />
              <span>fal.ai 图片分层（专项能力）</span>
              <span className="a3-t3 a3-small">
                {capabilityLoading
                  ? '正在读取'
                  : capabilityError
                    ? '状态未知'
                    : layeringCapability?.verified
                      ? '调用已验证'
                      : layeringCapability?.installed
                        ? '已安装，等待验证'
                        : layeringCapability?.state === 'incomplete'
                          ? '配置不完整'
                          : '未安装'}
              </span>
            </summary>
            <div className="a3-exchange-maint-panel">
              {capabilityError ? (
                <InlineAlert tone="error">
                  {capabilityError}
                  <Button size="sm" variant="ghost" onClick={() => setRefresh((v) => v + 1)}>重新读取</Button>
                </InlineAlert>
              ) : null}
              {!capabilityLoading && layeringCapability ? (
                <>
                  <dl className="a3-kv a3-kv-inline">
                    <dt>能力标识</dt>
                    <dd className="a3-code">{layeringCapability.publicId || 'image-layering'}</dd>
                    <dt>上游模型</dt>
                    <dd className="a3-code">{layeringCapability.modelId || 'fal-qwen-image-layered'}</dd>
                    {layeringCapability.lastVerifiedAt ? (
                      <>
                        <dt>最近验证</dt>
                        <dd className="a3-num">{fmtWhen(layeringCapability.lastVerifiedAt)}</dd>
                      </>
                    ) : null}
                  </dl>
                  <div className="a3-t2 a3-small" style={{ margin: '8px 0 0', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {layeringCapability.verified
                      ? '已有成功调用记录。'
                      : layeringCapability.installed
                        ? '配置已就位，成功调用一次后自动转为已验证。'
                        : layeringCapability.state === 'incomplete'
                          ? '配置缺了一部分，重新提交 Key 可补齐。'
                          : '提交 Key 后自动完成安装。'}
                    <StatusHelp />
                  </div>
                  {canWrite ? (
                    <div className="a3-exchange-cap-form">
                      <label htmlFor="fal-image-layering-key" className="a3-field" style={{ flex: '1 1 320px', maxWidth: 460 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          fal.ai API Key
                          <HelpPopover label="安装说明">
                            LLMGW 会创建原生转接上游、公开能力与线路，不绑定业务系统；保存不调用模型，首次真实请求才计费。
                          </HelpPopover>
                        </span>
                        <input
                          id="fal-image-layering-key"
                          className="a3-input"
                          type="password"
                          autoComplete="new-password"
                          disabled={blocked}
                          value={layeringApiKey}
                          onChange={(e) => setLayeringApiKey(e.target.value)}
                          placeholder={layeringCapability.hasKey ? '输入新 Key 更新凭据并补齐配置' : '输入后加密保存，不会回显'}
                        />
                      </label>
                      <button
                        type="button"
                        className="a3-btn"
                        disabled={blocked}
                        onClick={() => void installLayeringCapability()}
                      >
                        {busyId === 'install-image-layering' ? '安装中' : layeringCapability.installed ? '更新凭据' : '安装能力'}
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          </details>

          {canWrite && items.length > 0 ? (
            <details className="lg-exchange-bulk">
              <summary>批量维护密钥</summary>
              <fieldset disabled={blocked} className="a3-exchange-bulk-body">
                <input
                  className="a3-input"
                  type="password"
                  autoComplete="new-password"
                  value={bulkKeyValue}
                  onChange={(e) => setBulkKeyValue(e.target.value)}
                  placeholder="新的通讯密钥"
                  style={{ maxWidth: 240 }}
                />
                <label className="a3-exchange-chk">
                  <input type="checkbox" checked={bulkOnlyMissing} onChange={(e) => setBulkOnlyMissing(e.target.checked)} />
                  只补缺失
                </label>
                <label className="a3-exchange-chk">
                  <input type="checkbox" checked={bulkConfirm} onChange={(e) => setBulkConfirm(e.target.checked)} />
                  确认范围
                </label>
                <button type="button" className="a3-btn is-sm" disabled={blocked} onClick={() => void applyBulkApiKey()}>
                  {busyId === 'bulk-exchange-api-key' ? '处理中' : '批量轮换'}
                </button>
              </fieldset>
            </details>
          ) : null}
        </div>
      </fieldset>

      {menu ? (() => {
        const item = menu.item;
        return (
          <Menu anchor={menu.el} onClose={() => setMenu(null)}>
            <button type="button" onClick={() => { setMenu(null); q.set({ open: `ex-${item.id}`, tab: null, rt: null }); }}>
              <Eye className="a3-ic-sm" />查看路由
            </button>
            <button
              type="button"
              data-a3="exchange-test"
              disabled={blocked}
              onClick={() => { setMenu(null); q.set({ open: `test-${item.id}`, tab: null, rt: null }); }}
            >
              <Zap className="a3-ic-sm" />测试连接
            </button>
            <button type="button" disabled={blocked} onClick={() => { setMenu(null); openEdit(item); }}>
              <Pencil className="a3-ic-sm" />编辑映射
            </button>
            {item.hasKey ? (
              <button type="button" disabled={blocked} onClick={() => { setMenu(null); void clearApiKey(item); }}>
                <KeyRound className="a3-ic-sm" />清除密钥
              </button>
            ) : null}
            <hr />
            <button
              type="button"
              className="is-danger"
              disabled={blocked}
              onClick={() => { setMenu(null); removeExchange(item); }}
            >
              <Trash2 className="a3-ic-sm" />删除
            </button>
          </Menu>
        );
      })() : null}

      {/* 统一 A3 右侧抽屉：查看路由与模型、密钥与验证、网络诊断 */}
      {activeDetailItem ? (() => {
        const item = activeDetailItem;
        const keyInfo = resolveKeyInfo(item);
        const verify = keyInfo.verification;
        const adapterMeta = meta.transformerTypes.find((opt) => opt.value === item.transformerType);
        const authMeta = meta.authSchemes.find((opt) => opt.value === item.targetAuthScheme);
        return (
          <Drawer
            title={item.name || item.id}
            badge={!item.enabled ? <Tag>已停用</Tag> : item.authority !== 'llm_gateway' ? <Tag tone="warn">待导入</Tag> : undefined}
            idline={
              <>
                <span className="a3-t2 a3-small">{item.transformerType || 'passthrough'}</span>
                <span className="a3-t3 a3-small a3-num">版本 {item.version} · {item.models.length} 个映射型号</span>
              </>
            }
            tabs={[
              { key: 'route', label: '路由与模型' },
              { key: 'key', label: '密钥与验证' },
              { key: 'diag', label: '网络诊断' },
            ]}
            tab={activeTab}
            onTab={(t) => q.set({ open: `ex-${item.id}`, tab: t === 'route' ? null : t, rt: null, exchangeId: null })}
            onClose={closeDrawer}
            testid="exchange-drawer"
            footer={
              <>
                {canWrite && item.authority === 'llm_gateway' ? (
                  <button
                    type="button"
                    className="a3-btn is-ghost is-danger"
                    disabled={blocked}
                    onClick={() => removeExchange(item)}
                  >
                    <Trash2 className="a3-ic-sm" />删除
                  </button>
                ) : null}
                <span className="a3-sp" />
                {canWrite && item.authority === 'llm_gateway' ? (
                  <>
                    <button
                      type="button"
                      className="a3-btn"
                      data-a3="exchange-test"
                      disabled={blocked}
                      onClick={() => q.set({ open: `test-${item.id}`, tab: null, rt: null })}
                    >
                      <Zap className="a3-ic-sm" />测试连接
                    </button>
                    <button
                      type="button"
                      className="a3-btn"
                      disabled={blocked}
                      onClick={() => q.set({ open: `replace-${item.id}`, tab: null, rt: null })}
                    >
                      <KeyRound className="a3-ic-sm" />{keyPrimaryLabel(keyInfo.keyStatus)}
                    </button>
                    <button
                      type="button"
                      className="a3-btn is-primary"
                      disabled={blocked}
                      onClick={() => openEdit(item)}
                    >
                      编辑映射
                    </button>
                  </>
                ) : canWrite ? (
                  <button
                    type="button"
                    className="a3-btn is-primary"
                    disabled={blocked}
                    onClick={() => void claimExchange(item)}
                  >
                    导入旧配置
                  </button>
                ) : (
                  <button type="button" className="a3-btn" onClick={closeDrawer}>关闭</button>
                )}
              </>
            }
          >
            {activeTab === 'route' ? (
              <div aria-label="Exchange 路由预览">
                <Sec title="目标接口">
                  <dl className="a3-kv">
                    <dt>目标地址</dt>
                    <dd className="a3-code">{item.targetUrl || '未配置'}</dd>
                    <dt>接口适配器</dt>
                    <dd>{adapterMeta?.label || item.transformerType || 'passthrough'}</dd>
                    <dt>认证方式</dt>
                    <dd>{authMeta?.label || item.targetAuthScheme || 'Bearer'}</dd>
                    {item.transformerType === 'doubao-tts' ? (
                      <>
                        <dt>语音资源</dt>
                        <dd className="a3-code">{item.resourceId || '未配置'}</dd>
                      </>
                    ) : null}
                    <dt>出口代理</dt>
                    <dd>
                      {canWrite && item.authority === 'llm_gateway' ? (
                        <EditableProxyBadge
                          key={`dr-${item.id}:${item.version}`}
                          name={item.name || item.id}
                          proxy={item.proxy}
                          onSave={async (proxy) => {
                            const res = await updateExchangeProxy(item.id, { proxy, version: item.version });
                            if (res.success) {
                              setItems((cur) => {
                                const next = cur?.map((c) => (c.id === item.id ? res.data : c)) ?? cur;
                                if (next) patchCache({ items: next });
                                return next;
                              });
                            }
                            return res;
                          }}
                        />
                      ) : (
                        <ProxyBadge proxy={item.proxy} />
                      )}
                    </dd>
                    <dt>配置来源</dt>
                    <dd>{item.authority === 'llm_gateway' ? '网关权威配置' : '旧 MAP 配置（待导入）'}</dd>
                    {item.description ? (
                      <>
                        <dt>说明</dt>
                        <dd>{item.description}</dd>
                      </>
                    ) : null}
                  </dl>
                </Sec>

                <Sec title={`模型映射（${item.models.length} 项）`}>
                  {item.models.length > 0 ? item.models.map((model) => (
                    <div className="a3-line-item" key={`${item.id}:${model.modelId}`}>
                      <span className="a3-grow">
                        <span>{model.displayName || model.modelId}</span>
                        {model.displayName && model.displayName !== model.modelId ? (
                          <span className="a3-code a3-t3" style={{ marginLeft: 8 }}>{model.modelId}</span>
                        ) : null}
                      </span>
                      {!model.enabled ? <Tag tone="warn">已停用</Tag> : null}
                      <Tag>{meta.modelTypes.find((opt) => opt.value === model.modelType)?.label || model.modelType}</Tag>
                    </div>
                  )) : (
                    <p className="a3-warn a3-small" style={{ margin: 0 }}>暂无模型映射，请编辑补充。</p>
                  )}
                </Sec>

                <Sec title="配置标识">
                  <dl className="a3-kv">
                    <dt>ID</dt>
                    <dd className="a3-code">{item.id}</dd>
                  </dl>
                  <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 10 }}>
                    <Link className="a3-link is-accent a3-small" to={`/audits?targetType=llmgw_model_exchange&search=${encodeURIComponent(item.id)}`}>
                      配置审计
                    </Link>
                    <Link className="a3-link is-accent a3-small" to="/logical-models">
                      公开模型
                    </Link>
                  </div>
                </Sec>
              </div>
            ) : null}

            {activeTab === 'key' ? (
              <Sec
                title="当前通讯密钥"
                action={
                  canWrite && item.authority === 'llm_gateway' && item.hasKey ? (
                    <button type="button" className="a3-link is-sub" disabled={blocked} onClick={() => void clearApiKey(item)}>
                      清除密钥
                    </button>
                  ) : null
                }
              >
                <dl className="a3-kv">
                  <dt>密钥状态</dt>
                  <dd>
                    {keyInfo.keyStatus === 'unreadable' ? (
                      <Tag tone="err">无法解密</Tag>
                    ) : keyInfo.keyStatus === 'missing' ? (
                      <Tag tone="warn">未配置</Tag>
                    ) : keyInfo.fingerprint ? (
                      <span className="a3-fp">{keyInfo.fingerprint}</span>
                    ) : (
                      '已配置'
                    )}
                  </dd>
                  <dt>最近验证</dt>
                  <dd>
                    {verify && verify.state !== 'unknown' ? (
                      <span className="a3-st">
                        <Dot tone={EX_VERIFY_TONE[verify.state]} />
                        <span className={verify.state === 'ok' ? 'a3-t2' : verify.state === 'missing' ? 'a3-warn' : 'a3-err'}>
                          {verify.text}
                        </span>
                        {verify.at ? <span className="a3-t3 a3-small">{fmtWhen(verify.at)}</span> : null}
                      </span>
                    ) : (
                      <span className="a3-t3">尚未验证</span>
                    )}
                  </dd>
                  <dt>录入记录</dt>
                  <dd className="a3-t2">
                    {keyInfo.ov?.keyRecordedAt ? `${fmtWhen(keyInfo.ov.keyRecordedAt)}${keyInfo.ov.keyRecordedBy ? ` · ${keyInfo.ov.keyRecordedBy}` : ''}` : '未记录'}
                  </dd>
                </dl>
                <p className="a3-hint">密钥只写不读，替换前先完成四步验证。</p>
              </Sec>
            ) : null}

            {activeTab === 'diag' ? (
              <Sec title="网络连通采样">
                {canWrite && item.authority === 'llm_gateway' ? (
                  <UpstreamNetworkTest kind="exchange" id={item.id} revision={item.updatedAt} />
                ) : (
                  <p className="a3-t2 a3-small" style={{ margin: 0 }}>
                    {!canWrite ? '当前角色为只读权限，无法发起网络采样。' : '请先将旧配置导入网关后再进行网络诊断。'}
                  </p>
                )}
              </Sec>
            ) : null}
          </Drawer>
        );
      })() : null}

      {open?.startsWith('test-') && exchangeById(open.slice(5)) ? (() => {
        const targetItem = exchangeById(open.slice(5))!;
        return (
          <KeyTestDrawer
            target={resolveKeyInfo(targetItem).target}
            onClose={closeDrawer}
            onReplace={() => q.set({ open: `replace-${targetItem.id}`, tab: null, rt: null })}
            onStartFullTest={(rt) => q.set({ open: 'rotation', rt, tab: null })}
          />
        );
      })() : null}

      {open?.startsWith('replace-') && canWrite && exchangeById(open.slice(8))?.authority === 'llm_gateway' ? (() => {
        const targetItem = exchangeById(open.slice(8))!;
        return (
          <ReplaceKeyDrawer
            target={resolveKeyInfo(targetItem).target}
            onClose={closeDrawer}
            save={async (body) => {
              pendingTarget.current = null;
              if (!beginOperation('替换通讯密钥', true, targetItem.id, targetItem.name)) {
                return { success: false, data: null, error: { code: 'FORBIDDEN', message: '当前有未完成的转接配置写入，请先完成核对。' } };
              }
              const res = await observedExchangeWrite(rotateExchangeApiKeyWithTest(targetItem.id, body));
              if (!isScopeCurrent()) return res;
              if (res.success) {
                finishOperation();
                setItems((current) => {
                  const next = current?.map((c) => (c.id === res.data.id ? res.data : c)) ?? current;
                  if (next) patchCache({ items: next });
                  return next;
                });
                setRefresh((v) => v + 1);
                setNoticeTone('ok');
                setNotice(`已替换「${res.data.name}」的通讯密钥`);
              } else if (res.error?.code && EXCHANGE_KEY_REJECTED.has(res.error.code)) {
                finishOperation();
              } else {
                markExchangeWriteUncertain(taskScope, writeToken.current);
                setNoticeTone('error');
                setNotice('替换通讯密钥结果未确认，服务端可能已变更。请核对审计与当前指纹，暂不重复提交。');
              }
              return res;
            }}
            onSaved={({ rotationTestId }) => {
              if (rotationTestId) q.set({ open: 'rotation', rt: rotationTestId, tab: null });
              else closeDrawer();
            }}
          />
        );
      })() : null}

      {open === 'rotation' && q.get('rt') ? (
        <RotationDrawer
          testId={q.get('rt')!}
          onClose={() => { setRefresh((v) => v + 1); closeDrawer(); }}
          onRetest={(rt) => q.set({ open: 'rotation', rt, tab: null })}
        />
      ) : null}

      {smartDeleteExchange ? (
        <SmartDeleteDialog
          entityType="exchange"
          entityId={smartDeleteExchange.id}
          fallbackName={smartDeleteExchange.name}
          onClose={() => setSmartDeleteExchange(null)}
          onDirectDelete={async () => {
            const target = smartDeleteExchange;
            setBusyId(target.id);
            setNotice(null);
            setSavedItem(null);
            pendingTarget.current = (latest) => !latest.some((c) => c.id === target.id);
            if (!beginOperation('删除转接映射', false, target.id, target.name)) {
              setBusyId(null);
              return false;
            }
            const res = await observedExchangeWrite(deleteExchange(target.id));
            if (!isScopeCurrent()) return false;
            setBusyId(null);
            if (!res.success) {
              writeFailure(res.error, '删除转接映射');
              return false;
            }
            pendingTarget.current = null;
            finishOperation();
            return true;
          }}
          onDeleted={(result) => {
            const target = smartDeleteExchange;
            setSmartDeleteExchange(null);
            if (openDetailId === target.id) closeDrawer();
            setNoticeTone('ok');
            setItems((current) => {
              const next = current?.filter((c) => c.id !== target.id) ?? current;
              if (next) patchCache({ items: next });
              return next;
            });
            setNotice(
              result.detachedSummary.length > 0
                ? `已删除转接上游「${target.name}」：${result.detachedSummary.join('；')}`
                : `已删除转接上游「${target.name}」`,
            );
          }}
        />
      ) : null}
    </div>
  );
}

function ExchangeForm({ mode, form, meta, busy, onChange, onUpdateModel, onSave, onCancel }: {
  mode: 'create' | 'edit';
  form: ExchangeFormState;
  meta: ExchangeMetaData;
  busy: boolean;
  onChange: (value: ExchangeFormState) => void;
  onUpdateModel: (index: number, patch: Partial<ExchangeModelWriteRequest>) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const targetPlaceholder = ({
    'gemini-native': 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',
    'fal-image': 'https://fal.run/fal-ai/nano-banana-pro',
    'fal-image-edit': 'https://fal.run/fal-ai/nano-banana-pro/edit',
    'doubao-asr': 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit',
    'doubao-asr-stream': 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
    'doubao-tts': 'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
    'volcengine-video': 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks',
  } as Record<string, string>)[form.transformerType] || 'https://provider.example.com/v1/invoke';

  const changeTransformer = (transformerType: string) => {
    const targetAuthScheme = transformerType === 'gemini-native'
      ? 'x-goog-api-key'
      : transformerType === 'fal-image' || transformerType === 'fal-image-edit'
        ? 'Key'
        : transformerType === 'doubao-asr' || transformerType === 'doubao-asr-stream' || transformerType === 'doubao-tts'
          ? 'XApiKey'
          : 'Bearer';
    onChange({
      ...form,
      transformerType,
      targetAuthScheme,
      models: transformerType === 'doubao-tts' ? form.models.map((model) => ({ ...model, modelType: 'tts' })) : form.models,
    });
  };

  return (
    <section className="a3-exchange-form" aria-labelledby="exchange-form-title">
      <div className="a3-exchange-form-head">
        <h2 id="exchange-form-title" style={SECTION_TITLE}>{mode === 'create' ? '新建转接上游' : '编辑转接上游'}</h2>
        <span style={HINT_TEXT}>仅写配置，不调用上游</span>
        <button type="button" className="a3-btn is-ghost is-sm" style={{ marginLeft: 'auto' }} onClick={onCancel}>关闭</button>
      </div>

      <FormGrid style={{ alignItems: 'start', marginTop: GAP.section }}>
        <label style={FIELD_LABEL}>
          <span>转接上游名称</span>
          <input value={form.name} onChange={(e) => onChange({ ...form, name: e.target.value })} placeholder="例如：豆包语音合成 2.0" style={FIELD_INPUT} />
        </label>
        <label style={FIELD_LABEL}>
          <span>上游接口类型<TargetTypeHelp /></span>
          <select value={form.transformerType} onChange={(e) => changeTransformer(e.target.value)} style={FIELD_INPUT}>
            {meta.transformerTypes.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
          <small style={HINT_TEXT}>{meta.transformerTypes.find((opt) => opt.value === form.transformerType)?.description}</small>
        </label>
        <label style={FIELD_LABEL}>
          <span>认证方式</span>
          <select value={form.targetAuthScheme} onChange={(e) => onChange({ ...form, targetAuthScheme: e.target.value })} style={FIELD_INPUT}>
            {meta.authSchemes.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
          <small style={HINT_TEXT}>{meta.authSchemes.find((opt) => opt.value === form.targetAuthScheme)?.description}</small>
        </label>
        <label style={{ ...FIELD_LABEL, gridColumn: '1 / -1', maxWidth: 660 }}>
          <span>
            目标地址
            <HelpPopover label="目标地址">
              请填写上游真实接口地址；需要动态模型名时使用 <code>{'{model}'}</code>。通讯密钥请填在密钥字段，不要放进 URL。
            </HelpPopover>
          </span>
          <input value={form.targetUrl} onChange={(e) => onChange({ ...form, targetUrl: e.target.value })} placeholder={targetPlaceholder} style={FIELD_INPUT} />
        </label>
        {form.transformerType === 'doubao-tts' ? (
          <label style={{ ...FIELD_LABEL, gridColumn: '1 / -1', maxWidth: 660 }}>
            <span>
              resourceId
              <HelpPopover label="语音资源">
                请填写账号实际开通的语音资源标识，不要填写密钥；保存后可读回核对。
              </HelpPopover>
            </span>
            <input required value={form.resourceId} maxLength={160} onChange={(e) => onChange({ ...form, resourceId: e.target.value })} placeholder="填写账号实际开通的语音资源" style={FIELD_INPUT} />
          </label>
        ) : null}
        {mode === 'create' ? (
          <label style={{ ...FIELD_LABEL, gridColumn: '1 / -1', maxWidth: 660 }}>
            <span>
              通讯密钥
              <HelpPopover label="通讯密钥">
                密钥加密保存，不进入响应和审计；保存后只展示头尾指纹，不会再读回明文。
              </HelpPopover>
            </span>
            <input type="password" autoComplete="new-password" value={form.apiKey} onChange={(e) => onChange({ ...form, apiKey: e.target.value })} placeholder="创建时必填" style={FIELD_INPUT} />
          </label>
        ) : null}
      </FormGrid>

      <div style={{ marginTop: GAP.section, maxWidth: 660 }}>
        <ProxyFields value={form.proxy ?? { mode: 'inherit' }} onChange={(proxy) => onChange({ ...form, proxy })} stored={form.storedProxy} />
      </div>

      <div className="a3-exchange-models-sec">
        <div className="a3-exchange-form-head">
          <strong style={SECTION_TITLE}>模型映射</strong>
          <HelpPopover label="模型映射">至少一条。用途限定可关联的公开模型类别。</HelpPopover>
        </div>
        {form.models.map((model, index) => (
          <div className="a3-exchange-model-row" key={`model-row-${index}`}>
            <label style={{ ...FIELD_LABEL, flex: '1 1 180px' }}>
              <span>上游模型标识</span>
              <input value={model.modelId} onChange={(e) => onUpdateModel(index, { modelId: e.target.value })} placeholder="例如 gemini-2.5-flash" style={FIELD_INPUT} />
            </label>
            <label style={{ ...FIELD_LABEL, flex: '1 1 150px' }}>
              <span>显示名称</span>
              <input value={model.displayName || ''} onChange={(e) => onUpdateModel(index, { displayName: e.target.value })} placeholder="可选" style={FIELD_INPUT} />
            </label>
            <label style={{ ...FIELD_LABEL, flex: '1 1 130px' }}>
              <span>模型用途</span>
              <select value={model.modelType} onChange={(e) => onUpdateModel(index, { modelType: e.target.value })} style={FIELD_INPUT}>
                {meta.modelTypes.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label>
            <label className="a3-exchange-chk">
              <input type="checkbox" checked={model.enabled} onChange={(e) => onUpdateModel(index, { enabled: e.target.checked })} />
              启用
            </label>
            {form.models.length > 1 ? (
              <button
                type="button"
                className="a3-btn is-ghost is-sm"
                onClick={() => onChange({ ...form, models: form.models.filter((_, i) => i !== index) })}
              >
                <Trash2 className="a3-ic-sm" />移除
              </button>
            ) : null}
          </div>
        ))}
        <div>
          <button type="button" className="a3-btn is-ghost is-sm" onClick={() => onChange({ ...form, models: [...form.models, emptyModel()] })}>
            <Plus className="a3-ic-sm" />添加型号
          </button>
        </div>
      </div>

      <details className="a3-exchange-adv">
        <summary>高级设置</summary>
        <div style={{ display: 'grid', gap: GAP.normal, marginTop: GAP.normal, maxWidth: 660 }}>
          <label style={FIELD_LABEL}>
            <span>说明</span>
            <textarea
              value={form.description}
              onChange={(e) => onChange({ ...form, description: e.target.value })}
              placeholder="说明这条转接上游在系统里承担什么作用"
              style={{ ...FIELD_INPUT, height: 72, padding: 10, resize: 'vertical' }}
            />
          </label>
          <label className="a3-exchange-chk">
            <input type="checkbox" checked={form.enabled} onChange={(e) => onChange({ ...form, enabled: e.target.checked })} />
            保存后启用
          </label>
        </div>
      </details>

      <div className="a3-exchange-form-foot">
        <span style={HINT_TEXT}>
          {mode === 'edit' ? `正在编辑版本 ${form.version}，旧版本提交会被服务端拒绝。` : '保存只创建配置，不会自动产生上游请求。'}
        </span>
        <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
          <button type="button" className="a3-btn is-ghost is-sm" onClick={onCancel}>取消</button>
          <button type="button" className="a3-btn is-primary is-sm" disabled={busy} onClick={onSave}>
            {busy ? '保存中' : mode === 'create' ? '创建映射' : '保存修改'}
          </button>
        </div>
      </div>
    </section>
  );
}

async function observedExchangeWrite<T>(request: Promise<ApiResponse<T>>): Promise<ApiResponse<T>> {
  return request.catch(() => ({ success: false, data: null, error: { code: 'NETWORK_ERROR', message: '响应读取中断' } }));
}

const EXCHANGE_REJECTIONS = new Set([
  'INVALID_INPUT',
  'INVALID_PROXY',
  'UNSAFE_TARGET_URL',
  'DUPLICATE_EXCHANGE',
  'EXCHANGE_IN_USE',
  'NOT_GW_AUTHORITY',
  'EXCHANGE_CONCURRENTLY_MODIFIED',
  'FORBIDDEN',
  'UNAUTHORIZED',
]);

function exchangeMatchesDraft(item: ExchangeItem, draft: ExchangeFormState) {
  const proxy = draft.proxy;
  if (
    proxy && (
      (item.proxy?.mode || 'inherit') !== proxy.mode
      || (proxy.mode === 'custom' && ((item.proxy?.address || '') !== (proxy.address || '').trim() || (item.proxy?.username || '') !== (proxy.username || '').trim()))
      || (proxy.clearPassword && item.proxy?.hasPassword)
    )
  ) return false;
  return item.name === draft.name.trim()
    && item.targetUrl === draft.targetUrl.trim()
    && item.targetAuthScheme === draft.targetAuthScheme
    && item.transformerType === draft.transformerType
    && item.enabled === draft.enabled
    && (item.description || '') === draft.description.trim()
    && (item.resourceId || '') === (draft.transformerType === 'doubao-tts' ? draft.resourceId.trim() : '')
    && item.models.length === draft.models.length
    && draft.models.every((model) => item.models.some((actual) => (
      actual.modelId === model.modelId.trim()
      && (actual.displayName || '') === (model.displayName || '').trim()
      && actual.modelType === model.modelType
      && actual.enabled === model.enabled
      && (actual.description || '') === (model.description || '').trim()
    )));
}

// Keep MONO_META referenced cleanly if needed by future extensions
void MONO_META;
