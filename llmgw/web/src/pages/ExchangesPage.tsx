import { EditableProxyBadge, GlobalUpstreamProxyControl, ProxyFields, UpstreamNetworkTest, proxyDraft } from '@/components/UpstreamProxySettings';
import type { UpstreamProxyDraft, UpstreamProxyView } from '@/lib/types';
import type { ExchangeKeyOverview, KeyStatus, VerifyState } from '@/lib/keyLoopTypes';
import { Dot, PageHead, Tag, UpstreamTabs, fmtWhen, useQuery } from '@/components/a3/kit';
import { KeyTestDrawer, ReplaceKeyDrawer, RotationDrawer, keyPrimaryLabel, type KeyTarget } from '@/components/a3/KeyFlow';
import { SmartDeleteDialog } from '@/components/a3/SmartDeleteDialog';
// Exchange：把非 OpenAI/Claude 标准上游映射为 Gateway 可调度的虚拟平台。
// tenantId 永远由服务端会话解析；密钥仅写入，不从 API 读回。
//
// 按「控制台风格调性 v1.2」原则 6 / 7 迁移（doc/rule.platform.llm-gateway.console-design-tonality.md）：
//   - 走 PageShell / PageHeader / PageBody 骨架；此前是自造页头 .lg-exchange-hero
//     与自造根容器 .lg-exchange-page，同一层级的东西和别的页长得不一样。
//   - 文字预算：迁移前 4 段 / 417 汉字（有豁免条目）。四段常驻说明里，
//     「保存不会调用上游」「保存后从服务端读回」这类边界承诺是产品语义不能删，
//     只把它们压到一句以内；成套的解释（Exchange 是什么、adapter 怎么选、
//     公网出口与证书校验）收进 HelpPopover 与 DetailsBlock，并深链教程第 19 章。
//   - 空状态的三步引导保留：零数据的人正需要它，而有配置的人根本看不到它。
//   - 卡片内边距统一到 surface.ts 的 CARD_BODY(14) / INSET_BLOCK(10)；
//     原来 .lg-exchange-* 一套 CSS 里混了 9 / 12 / 14 / 24 四种内边距。
//   - 本路由被 e2e/llmgw-layout-drift.mjs 监测：表单一律内联、DOM 保持扁平，
//     不许把创建/编辑改成抽屉或对话框（EntityPreviewDrawer 是只读预览，另论）。
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import './ExchangesPage.css';
import { ArrowRight, AudioLines, Image, KeyRound, Layers3, Pencil, Plus, Route, Trash2, Video, Zap } from 'lucide-react';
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
  rotateExchangeApiKey,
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
} from '@/lib/types';
import { Button, Card, Chip, InlineAlert, ReadOnlyNotice } from '@/components/ui';
import { DetailsBlock, FormGrid, HelpPopover, Prose, TutorialLink } from '@/components/PageShell';
import { CardsSkeleton } from '@/components/a3/PageSkeleton';
import { EntityPreviewDrawer } from '@/components/EntityPreviewDrawer';
import { boolChip } from '@/components/poolsHelpers';
import { useDialogs } from '@/components/ConfirmDialog';
import { useAuth } from '@/lib/auth';
import { bindExchangeWriteScope, beginExchangeWriteSession, finishExchangeWriteSession, markExchangeWriteUncertain, readExchangeWriteSession, subscribeExchangeWriteSession } from '@/lib/exchangeWriteSession';
import { canUseCapability } from '@/lib/access';
import { CARD_ACTIONS, CARD_BODY, GAP, INSET_BLOCK, INSET_PADDING } from '@/lib/surface';
import { BODY_TEXT, FIELD_INPUT, FIELD_LABEL, HINT_TEXT, MONO_META, SECTION_TITLE } from '@/lib/typography';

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
 * 出口一：上游接口类型旁的 ?。
 *
 * 这三句是《模型网关权威教程》第 19 章的锚点，教程巡检按字面量比对，
 * **逐字保留**：公网 WSS 只对豆包流式语音识别开放、其他类型必须 HTTP/HTTPS、
 * 运行时固定已验证公网 IP。删任何一句都会让教程对不上界面。
 */
function TargetTypeHelp() {
  return (
    <HelpPopover label="上游接口类型">
      选择类型后会自动推荐认证方式。只有豆包流式语音识别可使用公网 WSS；其他类型必须使用 HTTP/HTTPS。运行时会固定已验证公网 IP 并校验证书主机名。
    </HelpPopover>
  );
}

/**
 * adapter 前缀 → 图标。给每张卡片一个视觉锚点：一列卡片如果只有文字，
 * 扫的时候分不出哪条是生图、哪条是语音，只能逐字读。
 * 按前缀匹配而不是穷举全部 transformerType——新增同族 adapter 不必回来改这里。
 */
const ADAPTER_ICONS: Array<[string, LucideIcon]> = [
  ['fal-image', Image],
  ['gemini-image', Image],
  ['doubao-asr', AudioLines],
  ['volcengine-video', Video],
];

function adapterIcon(transformerType: string | null | undefined): LucideIcon {
  const type = String(transformerType ?? '');
  return ADAPTER_ICONS.find(([prefix]) => type.startsWith(prefix))?.[1] ?? Route;
}

/**
 * 卡片左边的状态色条。状态本来只由两枚小 chip 表达，和周围的字一样轻，
 * 一列扫下来看不出哪条有问题；色条让「停用 / 缺密钥 / 正常」在余光里就能分辨。
 */
function statusAccent(item: { enabled: boolean; hasKey: boolean }): string {
  if (!item.enabled) return 'var(--text-muted)';
  if (!item.hasKey) return 'var(--warn)';
  return 'var(--accent)';
}

/** 能力卡四种状态的完整含义。收进 ? 里：常驻只留一句「下一步」，细节点开才看。 */
function StatusHelp() {
  return (
    <HelpPopover label="能力状态">
      未安装：还没提交过 Key。配置不完整：Exchange、逻辑能力、上游供给、凭据这四样缺了一样，或者其中一样被停用了，重新提交一次 Key 会补齐。已安装，等待验证：四样都在，但还没有人成功调用过；任意调用方通过 image-layering 成功分层一次，状态会自动转为已验证，不需要在本页做别的操作。已验证：网关请求日志里存在一条该能力的成功调用记录。
    </HelpPopover>
  );
}

const EX_VERIFY_TONE: Record<VerifyState, 'ok' | 'err' | 'warn' | 'off'> = { ok: 'ok', err: 'err', unreadable: 'err', missing: 'warn', unknown: 'off' };
const EXCHANGE_KEY_REJECTED = new Set(['INVALID_INPUT', 'NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_GW_AUTHORITY', 'API_KEY_CRYPTO_NOT_READY', 'KEY_CHECK_FAILED']);

function extractHost(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try { return new URL(rawUrl).host; } catch { return rawUrl; }
}

export function ExchangesPage() {
  const q = useQuery();
  const open = q.get('open');
  const { tenant, user } = useAuth();
  const taskScope = JSON.stringify([tenant?.id, tenant?.role, user?.username]);
  const pendingTask = useSyncExternalStore(subscribeExchangeWriteSession, () => readExchangeWriteSession(taskScope), () => null);
  const writeToken = useRef<number | null>(null);
  const renderedScope = useRef(taskScope); renderedScope.current = taskScope;
  const isScopeCurrent = () => renderedScope.current === taskScope;
  const [dataScope, setDataScope] = useState(taskScope);
  useEffect(() => { bindExchangeWriteScope(taskScope); }, [taskScope]);
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const capabilityDisclosure = useRef<HTMLDetailsElement>(null);
  const [refresh, setRefresh] = useState(0);
  const [reading, setReading] = useState(false);
  const [capabilityLoading, setCapabilityLoading] = useState(true);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const focusedExchangeId = searchParams.get('exchangeId')?.trim() || null;
  const canWrite = canUseCapability(tenant?.role, 'configWrite');
  const { confirm } = useDialogs();
  const [smartDeleteExchange, setSmartDeleteExchange] = useState<ExchangeItem | null>(null);
  const [items, setItems] = useState<ExchangeItem[] | null>(null);
  const [meta, setMeta] = useState<ExchangeMetaData | null>(null);
  const [enabledOnly, setEnabledOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [keyEditId, setKeyEditId] = useState<string | null>(null);
  const [keyValue, setKeyValue] = useState('');
  const [bulkKeyValue, setBulkKeyValue] = useState('');
  const [bulkOnlyMissing, setBulkOnlyMissing] = useState(true);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeTone, setNoticeTone] = useState<'info' | 'error' | 'ok'>('info');
  const writeUncertain = pendingTask?.phase === 'unknown' ? pendingTask.label : null;
  const uncertainSecret = pendingTask?.secret ?? false;
  const pendingTarget = useRef<((items: ExchangeItem[]) => boolean) | null>(pendingTask?.matches ?? null);
  const blocked = !!busyId || !!pendingTask || reading;
  const beginOperation = (label: string, secret = false, targetId?: string, targetName?: string) => {
    writeToken.current = beginExchangeWriteSession(taskScope, { label, secret, targetId, targetName, matches: pendingTarget.current || undefined });
    return writeToken.current !== null;
  };
  const finishOperation = () => finishExchangeWriteSession(taskScope, writeToken.current);


  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ExchangeFormState>(emptyForm);
  const [savedItem, setSavedItem] = useState<ExchangeItem | null>(null);
  const [layeringCapability, setLayeringCapability] = useState<ImageLayeringCapabilityStatus | null>(null);
  const [layeringApiKey, setLayeringApiKey] = useState('');
  const [keyOverviewMap, setKeyOverviewMap] = useState<Map<string, ExchangeKeyOverview>>(() => new Map());
  const [revealFp, setRevealFp] = useState(false);

  useEffect(() => {
    if (dataScope === taskScope) return;
    setDataScope(taskScope); setItems(null); setMeta(null); setLayeringCapability(null); setError(null); setNotice(null); setBusyId(null);
    setKeyOverviewMap(new Map()); setRevealFp(false);
    setFormMode(null); setEditingId(null); setForm(emptyForm()); setKeyEditId(null); setKeyValue(''); setBulkKeyValue(''); setBulkConfirm(false); setLayeringApiKey(''); setSavedItem(null); pendingTarget.current = null;
  }, [taskScope, dataScope]);

  useEffect(() => {
    let alive = true;
    getExchangeKeyOverview().catch(() => null).then((res) => {
      if (!alive) return;
      if (res && res.success && res.data && Array.isArray(res.data.items)) {
        setKeyOverviewMap(new Map(res.data.items.map((entry) => [entry.exchangeId, entry])));
        setRevealFp(res.data.revealFingerprint !== false);
      } else {
        setKeyOverviewMap(new Map());
        setRevealFp(false);
      }
    });
    return () => { alive = false; };
  }, [refresh, taskScope]);

  useEffect(() => {
    let alive = true;
    setReading(true);
    setError(null);
    getExchanges({ enabled: pendingTask?.matches ? undefined : enabledOnly ? true : undefined }).catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '转接映射读取中断' } })).then((res) => {
      if (!alive) return;
      setReading(false);
      if (res.success) {
        setItems(enabledOnly ? res.data.items.filter(item => item.enabled) : res.data.items);
        if (writeUncertain && pendingTask?.matches?.(res.data.items)) {
          pendingTarget.current = null; finishExchangeWriteSession(taskScope, pendingTask.token);
          if (formMode === 'edit' && editingId) {
            const current = res.data.items.find(item => item.id === editingId);
            if (current) setForm(draft => ({ ...draft, version: current.version }));
          }
          setNoticeTone('info'); setNotice('已读到与本次提交匹配的当前配置，请核对目标与审计；不据此推断具体密钥内容。');
        }
      }
      else setError(res.error?.message || 'Exchange 加载失败');
    });
    return () => { alive = false; };
  }, [enabledOnly, refresh, taskScope]);

  useEffect(() => {
    let alive = true;
    getExchangeMeta().catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '转接选项读取中断' } })).then((res) => {
      if (!alive) return;
      if (res.success) setMeta(res.data);
      else setError(res.error?.message || 'Exchange 配置选项加载失败');
    });
    return () => { alive = false; };
  }, [refresh, taskScope]);

  useEffect(() => {
    let alive = true; setCapabilityLoading(true); setCapabilityError(null);
    getImageLayeringCapability().catch(() => ({ success: false as const, data: null, error: { code: 'NETWORK_ERROR', message: '专项能力状态读取中断' } })).then((res) => {
      if (!alive) return;
      setCapabilityLoading(false);
      if (res.success) setLayeringCapability(res.data);
      else { setLayeringCapability(null); setCapabilityError(res.error?.message || '图片分层能力状态读取失败'); }
    });
    return () => { alive = false; };
  }, [refresh, taskScope]);

  useEffect(() => {
    if (!focusedExchangeId || items === null || items.some((item) => item.id === focusedExchangeId)) return;
    setNotice('当前租户中没有找到该 Exchange');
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

  useEffect(() => {
    if (!savedItem || enabledOnly && !savedItem.enabled) return;
    const target = document.getElementById(`exchange-card-${savedItem.id}`);
    target?.focus({ preventScroll: true }); target?.scrollIntoView?.({ block: 'nearest' });
  }, [savedItem, items, enabledOnly]);

  function writeFailure(error: { code?: string; message?: string }, operation: string) {
    setNoticeTone('error');
    if (!error.code || !EXCHANGE_REJECTIONS.has(error.code)) {
      markExchangeWriteUncertain(taskScope, writeToken.current);
      setNotice(`${operation}结果未确认，服务端可能已变更。提交内容已保留，请刷新配置并核对审计，暂不重复提交。`);
    } else { pendingTarget.current = null; finishOperation(); setNotice(error.code === 'EXCHANGE_CONCURRENTLY_MODIFIED' ? '配置已被其他人修改。输入已保留，请关闭并重新打开最新版本后合并修改。' : error.message || `${operation}被拒绝`); }
  }
  async function endUnconfirmedTask() {
    if (!pendingTask || pendingTask.phase !== 'unknown') return;
    const task = pendingTask;
    if (!await confirm({ title: `结束“${task.targetName || task.label}”的本次核对？`, description: '本次写入结果仍未确认。结束只清除控制台待核任务，不撤销或证明服务端变化。请在核对审计或供应商后台后，按已知状态开始新的维护；系统不会重发本次请求。', confirmLabel: '结束核对，不重试本次提交' })) return;
    const current = readExchangeWriteSession(taskScope);
    if (!current || current.token !== task.token || current.phase !== 'unknown') return;
    finishExchangeWriteSession(taskScope, task.token); pendingTarget.current = null;
    setFormMode(null); setEditingId(null); setForm(emptyForm()); setKeyEditId(null); setKeyValue(''); setBulkKeyValue(''); setBulkConfirm(false); setLayeringApiKey('');
    setNoticeTone('info'); setNotice('已结束本次核对，不代表服务端成功或已撤销。后续维护请以你核实的状态为准。');
  }

  function openCreate() {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    setForm(emptyForm());
    setEditingId(null);
    setFormMode('create');
    setSavedItem(null);
    setNotice(null);
  }

  function openEdit(item: ExchangeItem) {
    if (!canWrite || blocked) return;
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
      models: current.models.map((model, modelIndex) => modelIndex === index ? { ...model, ...patch } : model),
    }));
    setNotice(null);
  }

  async function saveExchange() {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    if (!form.name.trim() || !form.targetUrl.trim()) {
      setNotice('请填写 Exchange 名称和目标地址');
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
      setNotice('第一次创建必须填写 Exchange 通讯密钥');
      return;
    }

    const submitted = { ...structuredClone(form), apiKey: '', proxy: form.proxy ? { ...form.proxy, password: undefined } : undefined }, submittedId = editingId;
    pendingTarget.current = formMode === 'edit' && !form.proxy?.password
      ? latest => latest.some(item => item.id === submittedId && item.version > submitted.version && exchangeMatchesDraft(item, submitted))
      : null;
    setBusyId(formMode === 'create' ? 'create-exchange' : editingId);
    setNotice(null); setSavedItem(null);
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
    if (!beginOperation('保存转接映射', formMode === 'create' || !!form.proxy?.password, editingId || undefined, form.name.trim())) { setBusyId(null); return; }
    const res = formMode === 'create'
      ? await observedExchangeWrite(createExchange({ ...common, apiKey: form.apiKey.trim() } satisfies CreateExchangeRequest))
      : await observedExchangeWrite(updateExchange(editingId!, { ...common, version: form.version } satisfies UpdateExchangeRequest));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (!res.success) { writeFailure(res.error, '保存转接映射'); return; }
    pendingTarget.current = null; finishOperation(); setNoticeTone('ok');

    setItems((current) => {
      if (!current) return enabledOnly && !res.data.enabled ? [] : [res.data];
      const exists = current.some((item) => item.id === res.data.id);
      const updated = exists ? current.map((item) => item.id === res.data.id ? res.data : item) : [res.data, ...current];
      return enabledOnly ? updated.filter(item => item.enabled) : updated;
    });
    setSavedItem(res.data);
    setNotice(formMode === 'create' ? `已创建 Exchange“${res.data.name}”` : `已更新 Exchange“${res.data.name}”`);
    setFormMode(null); setEditingId(null); setForm(emptyForm());
  }

  async function claimExchange(item: ExchangeItem) {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    setBusyId(item.id);
    setNotice(null); setSavedItem(null);
    pendingTarget.current = null;
    if (!beginOperation('导入旧配置', false, item.id, item.name)) { setBusyId(null); return; }
    const res = await observedExchangeWrite(claimExchangeToGateway(item.id));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (res.success) {
      pendingTarget.current = null; finishOperation(); setNoticeTone('ok');
      setItems((current) => current?.map((candidate) => candidate.id === res.data.id ? res.data : candidate) ?? current);
      setNotice(`已将「${res.data.name}」导入平台 Exchange`);
    } else {
      writeFailure(res.error, '导入旧配置');
    }
  }

  async function saveApiKey(item: ExchangeItem) {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    const apiKey = keyValue.trim();
    if (!apiKey) {
      setNotice('通讯密钥不能为空');
      return;
    }
    setBusyId(item.id);
    setNotice(null); setSavedItem(null);
    pendingTarget.current = null;
    if (!beginOperation('更新通讯密钥', true, item.id, item.name)) { setBusyId(null); return; }
    const res = await observedExchangeWrite(rotateExchangeApiKey(item.id, apiKey));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (res.success) {
      pendingTarget.current = null; finishOperation(); setNoticeTone('ok');
      setItems((current) => current?.map((candidate) => candidate.id === res.data.id ? res.data : candidate) ?? current);
      setKeyEditId(null);
      setKeyValue('');
      setNotice(`已更新「${res.data.name}」的通讯密钥`);
    } else {
      writeFailure(res.error, '更新通讯密钥');
    }
  }

  async function clearApiKey(item: ExchangeItem) {
    if (!canWrite || blocked) return;
    setNoticeTone('info');
    if (!await confirm({ title: `清除「${item.name}」的 Exchange 通讯密钥？`, description: '清除后该映射不能调用上游。', tone: 'danger', confirmLabel: '清除密钥' })) return;
    setBusyId(item.id);
    setNotice(null); setSavedItem(null);
    pendingTarget.current = latest => latest.some(candidate => candidate.id === item.id && !candidate.hasKey);
    if (!beginOperation('清除通讯密钥', false, item.id, item.name)) { setBusyId(null); return; }
    const res = await observedExchangeWrite(deleteExchangeApiKey(item.id));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (res.success) {
      pendingTarget.current = null; finishOperation(); setNoticeTone('ok');
      setItems((current) => current?.map((candidate) => candidate.id === res.data.id ? res.data : candidate) ?? current);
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
    const enabledText = enabledOnly ? '启用的 ' : '';
    const scope = bulkOnlyMissing ? `缺失密钥的${enabledText}Exchange` : `全部${enabledText}Exchange`;
    if (!await confirm({ title: `批量更新${scope}的通讯密钥？`, description: '这会覆盖范围内每一条的现有密钥。', tone: 'danger', confirmLabel: '批量更新' })) return;
    setBusyId('bulk-exchange-api-key');
    setNotice(null); setSavedItem(null);
    pendingTarget.current = null;
    if (!beginOperation('批量更新通讯密钥', true, undefined, scope)) { setBusyId(null); return; }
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
      pendingTarget.current = null; finishOperation(); setNoticeTone('ok');
      setItems((current) => current?.map((item) => (
        item.authority === 'llm_gateway' && (!bulkOnlyMissing || !item.hasKey) ? { ...item, hasKey: true } : item
      )) ?? current);
      setBulkKeyValue('');
      setBulkConfirm(false);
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
    setNotice(null); setSavedItem(null);
    pendingTarget.current = null;
    if (!beginOperation('安装专项能力', true, undefined, 'fal.ai 图片分层')) { setBusyId(null); return; }
    const res = await observedExchangeWrite(installImageLayeringCapability(apiKey));
    if (!isScopeCurrent()) return;
    setBusyId(null);
    if (!res.success) {
      writeFailure(res.error, '安装专项能力');
      return;
    }
    setNoticeTone('ok'); pendingTarget.current = null; finishOperation();
    setLayeringCapability(res.data);
    setLayeringApiKey('');
    setNotice(res.data.verified
      ? '图片分层能力已更新，并保留真实调用验证状态'
      : '图片分层能力已安装。调用方通过 image-layering 发起首次真实请求后，这里会显示已验证。');
    const exchanges = await observedExchangeWrite(getExchanges({ enabled: enabledOnly ? true : undefined }));
    if (!isScopeCurrent()) return;
    if (exchanges.success) setItems(exchanges.data.items);
    else setError('专项能力已确认更新，但映射列表读取失败，请刷新列表核对。');
  }

  if (dataScope !== taskScope) return <CardsSkeleton count={3} a3 label="正在切换组织状态" />;

  const resolveKeyInfo = (item: ExchangeItem) => {
    const ov = keyOverviewMap.get(item.id);
    const keyStatus: KeyStatus = ov?.keyStatus ?? (item.hasKey ? 'ok' : 'missing');
    const fingerprint = canWrite && revealFp ? (ov?.keyFingerprint ?? null) : null;
    const verification = ov?.verification ?? null;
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
    return { ov, keyStatus, fingerprint, verification, target };
  };
  const closeKeyDrawer = () => q.set({ open: null, rt: null });
  const exchangeById = (id: string) => items?.find((x) => x.id === id) ?? null;
  const attnCount = items ? items.filter((item) => {
    const info = resolveKeyInfo(item);
    return info.keyStatus !== 'ok' || info.verification?.state === 'err' || info.verification?.state === 'unreadable';
  }).length : 0;

  return (
    <div className="a3-page" data-a3="exchanges-page" data-ready={items && meta ? 'true' : undefined}>
      <PageHead
        title="转接上游"
        meta={items ? (
          <>
            <span><b>{items.length}</b> 个转接映射</span>
            <span><b>{items.filter((item) => item.enabled).length}</b> 个已启用</span>
            <span className={attnCount > 0 ? 'a3-warn' : undefined}><b style={attnCount > 0 ? { color: 'inherit' } : undefined}>{attnCount}</b> 个需处理</span>
          </>
        ) : undefined}
        actions={
          <>
            <GlobalUpstreamProxyControl />
            <button type="button" className="a3-btn is-ghost" disabled={reading || !!busyId} onClick={() => setRefresh((value) => value + 1)}>{reading ? '正在读取' : '刷新映射'}</button>
            {canWrite ? <button type="button" className="a3-btn is-primary" disabled={!meta || blocked} onClick={openCreate}><Plus className="a3-ic-sm" />新建 Exchange</button> : null}
          </>
        }
      />
      <UpstreamTabs active="exchanges" counts={items ? { exchanges: items.length } : undefined} />

      <div className="a3-exchange-body">
        {notice ? <InlineAlert tone={noticeTone}>{notice}</InlineAlert> : null}
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {!canWrite ? <ReadOnlyNotice /> : null}
        {pendingTask ? <div role="status" className="lg-exchange-unknown"><strong>{pendingTask.label}{pendingTask.phase === 'submitting' ? '仍在提交' : '待核实'}{pendingTask.targetName ? ` · ${pendingTask.targetName}` : ''}</strong><span>{uncertainSecret ? '密钥不回显，无法仅凭配置确认本次写入；请核对审计与供应商后台。' : '请刷新核对目标状态与审计。当前读取未匹配前，不重复提交。'}</span><Link className="lg-text-link" to={`/audits?targetType=llmgw_model_exchange${pendingTask.targetId ? `&search=${encodeURIComponent(pendingTask.targetId)}` : ''}`}>核对转接配置审计 <ArrowRight size={13} /></Link>{pendingTask.phase === 'unknown' ? <Button size="sm" variant="ghost" onClick={() => void endUnconfirmedTask()}>结束核对</Button> : null}</div> : null}
        <fieldset disabled={!!busyId} style={{ display: 'contents', border: 0, padding: 0, margin: 0, minWidth: 0 }}>


        {savedItem && enabledOnly && !savedItem.enabled ? <div role="status" className="lg-exchange-filter-result"><span>“{savedItem.name}”已设为停用，不在当前仅启用结果中。</span><Button size="sm" variant="ghost" onClick={() => setEnabledOnly(false)}>显示全部并定位</Button></div> : null}

        {/* 创建与编辑一律内联展开：本路由被漂移检测监测，禁止抽屉与对话框。 */}
        {formMode && meta ? (
          <fieldset disabled={!!busyId || !!pendingTask} style={{ display: 'contents', border: 0, margin: 0, padding: 0, minWidth: 0 }}><ExchangeForm
            mode={formMode}
            form={form}
            meta={meta}
            busy={!!busyId}
            onChange={updateForm}
            onUpdateModel={updateModel}
            onSave={() => void saveExchange()}
            onCancel={closeForm}
          /></fieldset>
        ) : null}

        {/* 标题、筛选、批量操作原本各占一行，三行加起来只承载一个标题和两个控件。
            合并成一行：左边是「这一段是什么 + 怎么筛」，右边是批量操作。 */}
        <div className="lg-exchange-toolbar" style={toolbarStyle}>
          <label style={checkStyle}>
            <input type="checkbox" checked={enabledOnly} onChange={(event) => setEnabledOnly(event.target.checked)} /> 仅显示启用项
          </label>
          {canWrite ? (
            <details style={{ ...INSET_BLOCK, padding: '0 10px', marginLeft: 'auto' }}>
              <summary style={summaryStyle}>批量维护通讯密钥</summary>
              <fieldset disabled={blocked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}><div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: GAP.normal, marginTop: GAP.normal }}>
                <input type="password" autoComplete="new-password" value={bulkKeyValue} onChange={(event) => setBulkKeyValue(event.target.value)} placeholder="新的通讯密钥" style={{ ...FIELD_INPUT, maxWidth: 220 }} />
                <label style={checkStyle}><input type="checkbox" checked={bulkOnlyMissing} onChange={(event) => setBulkOnlyMissing(event.target.checked)} /> 只补缺失</label>
                <label style={checkStyle}><input type="checkbox" checked={bulkConfirm} onChange={(event) => setBulkConfirm(event.target.checked)} /> 确认当前筛选范围</label>
                <Button size="sm" variant="ghost" disabled={blocked} onClick={() => void applyBulkApiKey()}>{busyId === 'bulk-exchange-api-key' ? '处理中' : '批量轮换'}</Button>
              </div></fieldset>
            </details>
          ) : null}
        </div>

        {!items || !meta ? (error ? (
          <Card style={CARD_BODY}>
            <div style={emptyStyle}>
              <Route size={24} />
              <strong style={SECTION_TITLE}>Exchange 暂时无法读取</strong>
              <Prose>重新加载不会创建配置，也不会调用上游。</Prose>
              <Button variant="ghost" onClick={() => window.location.reload()}>重新加载</Button>
            </div>
          </Card>
        ) : <CardsSkeleton count={3} a3 label="正在加载 Exchange" />) : items.length === 0 ? (
          <Card style={CARD_BODY}>
            {/* 出口二：空状态。三步引导只在零数据时出现——有配置的人不需要每次进页面都被教一遍。 */}
            <div style={emptyStyle}>
              <Route size={24} />
              <strong style={SECTION_TITLE}>{enabledOnly ? '当前筛选没有启用的转接映射' : '还没有 Exchange 映射'}</strong>
              {enabledOnly ? <Button size="sm" variant="ghost" onClick={() => setEnabledOnly(false)}>清除启用筛选</Button> : <>
              <Prose>保存只建立配置和审计，不会调用上游，也不产生费用。</Prose>
              <ol className="lg-exchange-steps" aria-label="Exchange 三步工作流">
                <li><strong>创建映射</strong><p style={BODY_TEXT}>填写上游地址、模型标识和通讯密钥。</p></li>
                <li><strong>关联公开模型</strong><p style={BODY_TEXT}>将已启用映射关联到相应用途的公开模型线路。</p></li>
                <li><strong>用 requestId 验证</strong><p style={BODY_TEXT}>核对配置和审计；真实模型请求可能计费。</p></li>
              </ol>
              {canWrite ? <Button variant="primary" size="sm" onClick={openCreate}>创建映射</Button> : null}
              </>}
            </div>
          </Card>
        ) : (
          <div data-testid="exchange-list" style={listStyle}>
            {items.map((item) => {
              const enabled = boolChip(item.enabled, '已启用', '已停用');
              const keyInfo = resolveKeyInfo(item);
              const key = boolChip(item.hasKey && keyInfo.keyStatus === 'ok', '密钥已配置', keyInfo.keyStatus === 'unreadable' ? '无法解密' : '密钥缺失');
              const AdapterIcon = adapterIcon(item.transformerType);
              const verify = keyInfo.verification;
              return (
                /* 左边一条状态色条：一列卡片全是文字时，扫不出哪条停用了、哪条缺密钥。 */
                <Card key={item.id} style={{ ...CARD_BODY, borderLeft: `3px solid ${statusAccent({ enabled: item.enabled, hasKey: item.hasKey && keyInfo.keyStatus === 'ok' })}` }}>
                  {/* 标题行：图标锚点 + 名字 + 状态。
                      内部 id 是排障用的，挪到卡片底部——它此前占着标题下最显眼的一行，
                      让每张卡片一上来就是一串没人读的哈希。 */}
                  <div style={rowStyle}>
                    <span style={sectionIconStyle}><AdapterIcon size={16} /></span>
                    <strong id={`exchange-card-${item.id}`} tabIndex={-1} style={{ ...SECTION_TITLE, minWidth: 0 }}>{item.name || item.id}</strong>
                    <span style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: GAP.tight, marginLeft: 'auto' }}>
                      {keyInfo.fingerprint ? <span className="a3-fp" data-a3="fingerprint">{keyInfo.fingerprint}</span> : null}
                      {verify && verify.state !== 'unknown' ? (
                        <span className="a3-st a3-small" data-a3="exchange-verify">
                          <Dot tone={EX_VERIFY_TONE[verify.state]} />
                          <span className={verify.state === 'ok' ? 'a3-t2' : verify.state === 'missing' ? 'a3-warn' : 'a3-err'}>{verify.text}</span>
                          {verify.at ? <span className="a3-t3">{fmtWhen(verify.at)}</span> : null}
                        </span>
                      ) : null}
                      <Chip label={enabled.label} color={enabled.color} bg={enabled.bg} />
                      {keyInfo.keyStatus === 'unreadable' ? <Tag tone="err">无法解密</Tag> : !keyInfo.fingerprint ? <Chip label={key.label} color={key.color} bg={key.bg} /> : null}
                    </span>
                  </div>

                  {/* 路由行：adapter 与目标地址此前都是同一种灰字，读起来像一句话而不是两个字段。
                      adapter 本来就是枚举值，改用 Chip；目标地址前加标签，方向感由箭头承担。 */}
                  <div style={{ ...INSET_BLOCK, ...rowStyle, marginTop: GAP.section }}>
                    <EditableProxyBadge key={`${item.id}:${item.version}`} name={item.name || item.id} proxy={item.proxy} onSave={canWrite && item.authority === 'llm_gateway' ? async proxy => {
                      const res = await updateExchangeProxy(item.id, { proxy, version: item.version });
                      if (res.success) setItems(current => current?.map(candidate => candidate.id === item.id ? res.data : candidate) ?? current);
                      return res;
                    } : undefined} />
                    <Chip label={item.transformerType || 'passthrough'} color="var(--text-secondary)" bg="var(--bg-base)" />
                    <ArrowRight size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                    <code style={{ ...MONO_META, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.targetUrl}>{item.targetUrl || '未配置目标地址'}</code>
                    <span style={{ marginLeft: 'auto' }}>
                      <EntityPreviewDrawer
                        buttonLabel="查看路由"
                        kicker="Exchange 路由预览"
                        title={item.name || item.id}
                        icon={<Route size={20} />}
                        initiallyOpen={item.id === focusedExchangeId}
                        summary="查看配置，不试连、不读取密钥。"
                        status={[
                          { label: item.enabled ? '已启用' : '已停用', tone: item.enabled ? 'good' : 'warning' },
                          { label: item.hasKey ? '通讯密钥已配置' : '通讯密钥缺失', tone: item.hasKey ? 'good' : 'warning' },
                          { label: `版本 ${item.version}` },
                        ]}
                        sections={[
                          {
                            title: 'adapter 与目标接口',
                            description: meta.transformerTypes.find((option) => option.value === item.transformerType)?.description || '当前 adapter 没有额外说明。',
                            fields: [
                              { label: '上游接口类型', value: meta.transformerTypes.find((option) => option.value === item.transformerType)?.label || item.transformerType || 'passthrough' },
                              { label: '目标地址', value: <code>{item.targetUrl || '未配置'}</code>, hint: item.targetUrl?.includes('{model}') ? '运行时会把 {model} 替换为当前模型标识。' : '请求按此完整地址发送。' },
                              { label: '认证方式', value: meta.authSchemes.find((option) => option.value === item.targetAuthScheme)?.label || item.targetAuthScheme || 'Bearer' },
                              ...(item.transformerType === 'doubao-tts' ? [{ label: 'resourceId', value: item.resourceId || '未配置' }] : []),
                              { label: '配置来源', value: item.authority === 'llm_gateway' ? '当前租户 Gateway 配置' : '旧 MAP 配置，需先导入' },
                            ],
                          },
                          {
                            title: '模型映射',
                            description: '模型用途限定可关联的公开模型。',
                            fields: item.models.map((model) => ({
                              label: model.displayName || model.modelId,
                              value: <><code>{model.modelId}</code> · {meta.modelTypes.find((option) => option.value === model.modelType)?.label || model.modelType} · {model.enabled ? '已启用' : '已停用'}</>,
                            })),
                          },
                          {
                            title: '验证方式',
                            fields: [
                              { label: '保存配置', value: '只写配置和审计，不访问上游' },
                              { label: '安全验证', value: '使用对话页安全测试取得 requestId' },
                              { label: '真实验证', value: '在明确批准后按协议单次调用，避免批量付费测试' },
                            ],
                          },
                        ]}
                      />
                    </span>
                  </div>

                  {canWrite && item.authority === 'llm_gateway' ? <UpstreamNetworkTest kind="exchange" id={item.id} revision={item.updatedAt} /> : null}

                  {/* 模型行此前每条都套一个灰底块，两三条并排下来整张卡片就碎成一堆小方块。
                      改成无底色的行 + 细分隔线：灰底只留给上面那条「打到哪」的路由行，
                      让一张卡片里只有一个视觉重块。 */}
                  <div style={{ display: 'grid', marginTop: GAP.tight }}>
                    {item.models.length ? item.models.map((model) => (
                      <div key={`${item.id}:${model.modelId}`} style={modelLineStyle}>
                        <strong style={BODY_TEXT}>{model.displayName || model.modelId}</strong>
                        <code style={{ ...MONO_META, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{model.modelId}</code>
                        <span style={{ display: 'flex', flexWrap: 'wrap', gap: GAP.tight, marginLeft: 'auto' }}>
                          {model.enabled ? null : <Chip label="已停用" color="var(--warn)" bg="var(--warn-bg)" />}
                          <Chip label={meta.modelTypes.find((option) => option.value === model.modelType)?.label || model.modelType} color="var(--text-secondary)" bg="var(--bg-elevated)" />
                        </span>
                      </div>
                    )) : <span style={{ ...HINT_TEXT, color: 'var(--warn)', paddingTop: GAP.normal }}>这条旧配置没有结构化模型映射，请编辑后保存。</span>}
                  </div>

                  {/* 底部此前是「一串 · 连起来的灰字 + 右侧一排同样灰的文字按钮」，
                      信息和操作分不开。改成元信息各自成对（标签在上、值在下）、操作独占一行。 */}
                  {/* 元信息与操作同一行：加了色条和图标之后层次已经够，
                      再各占一行只是把卡片撑高、让一屏看到的条数变少。窄屏由 flexWrap 自己折。 */}
                  <div style={{ ...rowStyle, marginTop: GAP.tight, paddingTop: INSET_PADDING, borderTop: '1px solid var(--border-subtle)' }}>
                    <span style={HINT_TEXT}>{item.authority === 'llm_gateway' ? '当前租户平台配置' : '旧 MAP 配置待导入'} · 认证 {item.targetAuthScheme || 'Bearer'} · 版本 {item.version} ·</span>
                    <code style={{ ...MONO_META, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.id}>{item.id}</code>
                    {canWrite ? (
                      <div style={{ ...CARD_ACTIONS, marginLeft: 'auto' }}>
                        {item.authority === 'llm_gateway' ? <Button size="sm" variant="ghost" data-a3="exchange-test" disabled={blocked} onClick={() => q.set({ open: `test-${item.id}`, rt: null })}><Zap size={13} /> 测试</Button> : null}
                        {item.authority === 'llm_gateway' ? <Button size="sm" variant="ghost" data-a3="exchange-replace" disabled={blocked} onClick={() => q.set({ open: `replace-${item.id}`, rt: null })}><KeyRound size={13} /> {keyPrimaryLabel(keyInfo.keyStatus)}</Button> : null}
                        {item.authority === 'llm_gateway' ? <Button size="sm" variant="ghost" disabled={blocked} onClick={() => openEdit(item)}><Pencil size={13} /> 编辑映射</Button> : <Button size="sm" variant="ghost" disabled={blocked} onClick={() => void claimExchange(item)}>导入旧配置</Button>}
                        {item.authority === 'llm_gateway' && keyEditId !== item.id ? <Button size="sm" variant="ghost" disabled={blocked} onClick={() => { setSavedItem(null); setKeyEditId(item.id); setKeyValue(''); }}><KeyRound size={13} /> 更新密钥</Button> : null}
                        {item.authority === 'llm_gateway' && item.hasKey ? <Button size="sm" variant="ghost" disabled={blocked} onClick={() => void clearApiKey(item)}>清除密钥</Button> : null}
                        {item.authority === 'llm_gateway' ? <Button size="sm" variant="ghost" disabled={blocked} onClick={() => void removeExchange(item)}><Trash2 size={13} /> 删除</Button> : null}
                      </div>
                    ) : <span style={{ ...HINT_TEXT, marginLeft: 'auto' }}>只读</span>}
                  </div>

                  {savedItem?.id === item.id ? <div className="lg-exchange-next-actions"><Link className="lg-text-link" to={`/audits?targetType=llmgw_model_exchange&search=${encodeURIComponent(item.id)}`}>查看相关审计 <ArrowRight size={13} /></Link><Link className="lg-text-link" to="/logical-models">关联公开模型 <ArrowRight size={13} /></Link></div> : null}

                  {keyEditId === item.id ? (
                    <fieldset disabled={blocked} style={{ ...INSET_BLOCK, ...rowStyle, margin: 0, minWidth: 0, marginTop: GAP.normal, border: '1px solid var(--accent)', background: 'var(--accent-soft)' }}>
                      <input type="password" autoComplete="new-password" value={keyValue} onChange={(event) => setKeyValue(event.target.value)} placeholder="输入新的通讯密钥" style={{ ...FIELD_INPUT, maxWidth: 220 }} />
                      <span style={HINT_TEXT}>保存后只返回“已配置”，页面不会读回密钥内容。</span>
                      <div style={{ ...CARD_ACTIONS, marginLeft: 'auto' }}>
                        <Button size="sm" variant="primary" disabled={blocked} onClick={() => void saveApiKey(item)}>保存密钥</Button>
                        <Button size="sm" variant="ghost" onClick={() => { setKeyEditId(null); setKeyValue(''); }}>取消</Button>
                      </div>
                    </fieldset>
                  ) : null}
                </Card>
              );
            })}
          </div>
        )}

        <details id="image-layering" ref={capabilityDisclosure} className="lg-exchange-capability">
          <summary><Layers3 size={16} /><strong>fal.ai 图片分层（专项能力）</strong><span>{capabilityLoading ? '正在读取' : capabilityError ? '状态未知' : layeringCapability?.verified ? '调用已验证' : layeringCapability?.installed ? '已安装，等待验证' : layeringCapability?.state === 'incomplete' ? '配置不完整' : '未安装'}</span></summary>
        <section aria-labelledby="image-layering-title" style={capabilitySectionStyle}>
          {capabilityError ? <InlineAlert tone="error">{capabilityError} <Button size="sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}>重新读取专项能力</Button></InlineAlert> : null}
          {capabilityLoading ? <CardsSkeleton count={1} label="正在读取专项能力" /> : layeringCapability ? <Card style={CARD_BODY}>
            <div style={capabilityMetaStyle}>
              <span style={metaPairStyle}><span style={HINT_TEXT}>能力</span><code style={MONO_META}>{layeringCapability?.publicId || 'image-layering'}</code></span>
              <span style={metaPairStyle}><span style={HINT_TEXT}>模型</span><code style={MONO_META}>{layeringCapability?.modelId || 'fal-qwen-image-layered'}</code></span>
              {layeringCapability?.lastVerifiedAt ? <span style={{ ...HINT_TEXT, marginLeft: 'auto' }}>最近验证 {new Date(layeringCapability.lastVerifiedAt).toLocaleString()}</span> : null}
            </div>

            {/* 状态角标只有四个词，用户看到「等待验证」并不知道在等什么。
                这里补一句「下一步是什么」——保持短句，四种状态的完整含义收进右侧 ?。 */}
            <p style={{ ...HINT_TEXT, marginTop: GAP.section }}>
              {layeringCapability?.verified
                ? '已有成功调用记录。'
                : layeringCapability?.installed
                  ? '配置已就位，成功调用一次后自动转为已验证。'
                  : layeringCapability?.state === 'incomplete'
                    ? '配置缺了一部分，重新提交 Key 可补齐。'
                    : '提交 Key 后自动完成安装。'}
              <StatusHelp />
            </p>
            {canWrite ? (
              <div style={capabilityFormStyle}>
                {/* 卡片不限宽后输入框会一路拉到一千多像素——一个 Key 不需要那么长的槽，
                    也会把「更新凭据」推到视线之外。限一个上限，按钮就紧跟在它后面。 */}
                <label htmlFor="fal-image-layering-key" style={{ ...FIELD_LABEL, flex: '1 1 360px', maxWidth: 520 }}>
                  <span style={rowStyle}>
                    fal.ai API Key
                    <HelpPopover label="安装说明">
                      LLMGW 会创建原生 Exchange、公开逻辑能力和上游供给。它不绑定任何业务系统；保存不调用模型，首次真实请求才产生费用。
                    </HelpPopover>
                  </span>
                  <input
                    id="fal-image-layering-key"
                    type="password"
                    autoComplete="new-password"
                    disabled={blocked}
                    value={layeringApiKey}
                    onChange={(event) => setLayeringApiKey(event.target.value)}
                    placeholder={layeringCapability?.hasKey ? '输入新 Key 可更新凭据并修复能力配置' : '输入后加密保存，不会回显'}
                    style={FIELD_INPUT}
                  />
                </label>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={blocked}
                  onClick={() => void installLayeringCapability()}
                >
                  {busyId === 'install-image-layering'
                    ? '安装中'
                    : layeringCapability?.installed
                      ? '更新凭据'
                      : '安装能力'}
                </Button>
              </div>
            ) : null}
          </Card> : null}
        </section>

        </details>

        <DetailsBlock title="工作原理：Exchange 把非标准上游接成可调度的模型">
          <Prose>
            一条 Exchange 记录目标地址、adapter 与认证方式，再把上游模型标识映射成明确用途，
            之后就能像平台模型一样挂成对外模型的线路。租户由服务端会话解析，通讯密钥只写不读，
            保存只写配置与审计，不会替你调用上游产生费用。
          </Prose>
          <TutorialLink chapter="daily-02-routing-and-protocols">查看教程：多上游负载均衡、Exchange 转接与 PromptPolicy</TutorialLink>
        </DetailsBlock>
        </fieldset>
      </div>

      {open?.startsWith('test-') && exchangeById(open.slice(5)) ? (() => {
        const targetItem = exchangeById(open.slice(5))!;
        return (
          <KeyTestDrawer
            target={resolveKeyInfo(targetItem).target}
            onClose={closeKeyDrawer}
            onReplace={() => q.set({ open: `replace-${targetItem.id}`, rt: null })}
            onStartFullTest={(rt) => q.set({ open: 'rotation', rt })}
          />
        );
      })() : null}

      {open?.startsWith('replace-') && canWrite && exchangeById(open.slice(8))?.authority === 'llm_gateway' ? (() => {
        const targetItem = exchangeById(open.slice(8))!;
        return (
          <ReplaceKeyDrawer
            target={resolveKeyInfo(targetItem).target}
            onClose={closeKeyDrawer}
            save={async (body) => {
              pendingTarget.current = null;
              if (!beginOperation('替换通讯密钥', true, targetItem.id, targetItem.name)) {
                return { success: false, data: null, error: { code: 'FORBIDDEN', message: '当前有未完成的转接配置写入，请先完成核对。' } };
              }
              const res = await observedExchangeWrite(rotateExchangeApiKeyWithTest(targetItem.id, body));
              if (!isScopeCurrent()) return res;
              if (res.success) {
                finishOperation();
                setItems((current) => current?.map((c) => (c.id === res.data.id ? res.data : c)) ?? current);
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
              if (rotationTestId) q.set({ open: 'rotation', rt: rotationTestId });
              else closeKeyDrawer();
            }}
          />
        );
      })() : null}

      {open === 'rotation' && q.get('rt') ? (
        <RotationDrawer
          testId={q.get('rt')!}
          onClose={() => { setRefresh((v) => v + 1); closeKeyDrawer(); }}
          onRetest={(rt) => q.set({ open: 'rotation', rt })}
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
            pendingTarget.current = latest => !latest.some(candidate => candidate.id === target.id);
            if (!beginOperation('删除转接映射', false, target.id, target.name)) { setBusyId(null); return false; }
            const res = await observedExchangeWrite(deleteExchange(target.id));
            if (!isScopeCurrent()) return false;
            setBusyId(null);
            if (!res.success) { writeFailure(res.error, '删除转接映射'); return false; }
            pendingTarget.current = null;
            finishOperation();
            return true;
          }}
          onDeleted={(result) => {
            const target = smartDeleteExchange;
            setSmartDeleteExchange(null);
            setNoticeTone('ok');
            setItems((current) => current?.filter((candidate) => candidate.id !== target.id) ?? current);
            setNotice(result.detachedSummary.length > 0
              ? `已删除 Exchange「${target.name}」：${result.detachedSummary.join('；')}`
              : `已删除 Exchange「${target.name}」`);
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
  const transformerOptions = meta.transformerTypes;
  const changeTransformer = (transformerType: string) => {
    const targetAuthScheme = transformerType === 'gemini-native'
      ? 'x-goog-api-key'
      : transformerType === 'fal-image' || transformerType === 'fal-image-edit'
        ? 'Key'
        : transformerType === 'doubao-asr' || transformerType === 'doubao-asr-stream' || transformerType === 'doubao-tts'
          ? 'XApiKey'
          : 'Bearer';
    onChange({ ...form, transformerType, targetAuthScheme,
      models: transformerType === 'doubao-tts' ? form.models.map((model) => ({ ...model, modelType: 'tts' })) : form.models,
    });
  };

  return (
    <Card style={{ ...CARD_BODY, borderColor: 'var(--accent)' }}>
      <div style={rowStyle}>
        <h2 id="exchange-form-title" style={SECTION_TITLE}>{mode === 'create' ? '创建 Exchange 映射' : '编辑 Exchange 映射'}</h2>
        <span style={HINT_TEXT}>保存后显示已确认配置，不调用上游。</span>
        <div style={{ marginLeft: 'auto' }}><Button size="sm" variant="ghost" onClick={onCancel}>关闭</Button></div>
      </div>

      {/* 表单栅格走 PageShell 的 FormGrid（列宽 260~320 固定），
          只覆盖 align-items：字段带 <small> 提示，底对齐会把标签抬歪。 */}
      <FormGrid style={{ alignItems: 'start', marginTop: GAP.section }}>
        <label style={FIELD_LABEL}>
          <span>Exchange 名称</span>
          <input value={form.name} onChange={(event) => onChange({ ...form, name: event.target.value })} placeholder="例如：我的 Gemini 原生接口" style={FIELD_INPUT} />
        </label>
        <label style={FIELD_LABEL}>
          <span>上游接口类型<TargetTypeHelp /></span>
          <select value={form.transformerType} onChange={(event) => changeTransformer(event.target.value)} style={FIELD_INPUT}>
            {transformerOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <small style={HINT_TEXT}>{meta.transformerTypes.find((option) => option.value === form.transformerType)?.description}</small>
        </label>
        <label style={FIELD_LABEL}>
          <span>认证方式</span>
          <select value={form.targetAuthScheme} onChange={(event) => onChange({ ...form, targetAuthScheme: event.target.value })} style={FIELD_INPUT}>
            {meta.authSchemes.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <small style={HINT_TEXT}>{meta.authSchemes.find((option) => option.value === form.targetAuthScheme)?.description}</small>
        </label>
        <label style={{ ...FIELD_LABEL, gridColumn: '1 / -1', maxWidth: 660 }}>
          <span>
            目标地址
            <HelpPopover label="目标地址">
              请填写上游真实接口地址；需要动态模型名时使用 <code>{'{model}'}</code>。通讯密钥必须放在密钥字段，不要放进 URL。
            </HelpPopover>
          </span>
          <input value={form.targetUrl} onChange={(event) => onChange({ ...form, targetUrl: event.target.value })} placeholder={targetPlaceholder} style={FIELD_INPUT} />
        </label>
        {form.transformerType === 'doubao-tts' ? (
          <label style={{ ...FIELD_LABEL, gridColumn: '1 / -1', maxWidth: 660 }}>
            <span>resourceId<HelpPopover label="语音资源">请填写必填的实际开通资源。资源决定可用音色、版本与计费方式；此处不要填写密钥。保存后可读回核对，其他协议配置保持原值。</HelpPopover></span>
            <input required value={form.resourceId} maxLength={160} onChange={(event) => onChange({ ...form, resourceId: event.target.value })} placeholder="填写账号实际开通的语音资源" style={FIELD_INPUT} />
          </label>
        ) : null}
        {mode === 'create' ? (
          <label style={{ ...FIELD_LABEL, gridColumn: '1 / -1', maxWidth: 660 }}>
            <span>
              通讯密钥
              <HelpPopover label="通讯密钥">密钥加密保存，不进入响应和操作审计；保存后只返回“已配置”，不会再读回明文。</HelpPopover>
            </span>
            <input type="password" autoComplete="new-password" value={form.apiKey} onChange={(event) => onChange({ ...form, apiKey: event.target.value })} placeholder="创建时必填" style={FIELD_INPUT} />
          </label>
        ) : null}
      </FormGrid>
      <ProxyFields value={form.proxy ?? { mode: 'inherit' }} onChange={proxy => onChange({ ...form, proxy })} stored={form.storedProxy} />

      <div style={{ ...INSET_BLOCK, display: 'flex', flexDirection: 'column', gap: GAP.normal, marginTop: GAP.section }}>
        <div style={rowStyle}>
          <strong style={SECTION_TITLE}>模型映射</strong>
          <HelpPopover label="模型映射">至少一条。用途限定可关联的公开模型及 Gateway 调度采用的模型类别。</HelpPopover>
        </div>
        {form.models.map((model, index) => (
          <div style={modelRowStyle} key={`model-row-${index}`}>
            <label style={modelFieldStyle(180)}>
              <span>上游模型标识</span>
              <input value={model.modelId} onChange={(event) => onUpdateModel(index, { modelId: event.target.value })} placeholder="例如 gemini-2.5-flash" style={FIELD_INPUT} />
            </label>
            <label style={modelFieldStyle(150)}>
              <span>显示名称</span>
              <input value={model.displayName || ''} onChange={(event) => onUpdateModel(index, { displayName: event.target.value })} placeholder="可选" style={FIELD_INPUT} />
            </label>
            <label style={modelFieldStyle(130)}>
              <span>模型用途</span>
              <select value={model.modelType} onChange={(event) => onUpdateModel(index, { modelType: event.target.value })} style={FIELD_INPUT}>
                {meta.modelTypes.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label style={checkStyle}>
              <input type="checkbox" checked={model.enabled} onChange={(event) => onUpdateModel(index, { enabled: event.target.checked })} /> 启用这条映射
            </label>
            {form.models.length > 1 ? <Button size="sm" variant="ghost" onClick={() => onChange({ ...form, models: form.models.filter((_, modelIndex) => modelIndex !== index) })}><Trash2 size={13} /> 移除</Button> : null}
          </div>
        ))}
        <div style={CARD_ACTIONS}>
          <Button size="sm" variant="ghost" onClick={() => onChange({ ...form, models: [...form.models, emptyModel()] })}><Plus size={13} /> 添加模型映射</Button>
        </div>
      </div>

      <details style={{ ...INSET_BLOCK, marginTop: GAP.section }}>
        <summary style={summaryStyle}>高级设置</summary>
        <div style={{ display: 'grid', gap: GAP.normal, marginTop: GAP.normal, maxWidth: 660 }}>
          <label style={FIELD_LABEL}>
            <span>说明</span>
            <textarea value={form.description} onChange={(event) => onChange({ ...form, description: event.target.value })} placeholder="说明这条 Exchange 在系统里承担什么作用" style={{ ...FIELD_INPUT, height: 76, padding: 10, resize: 'vertical' }} />
          </label>
          <label style={checkStyle}>
            <input type="checkbox" checked={form.enabled} onChange={(event) => onChange({ ...form, enabled: event.target.checked })} /> 创建后立即启用
          </label>
        </div>
      </details>

      <div style={{ ...rowStyle, marginTop: GAP.section, paddingTop: GAP.section, borderTop: '1px solid var(--border-subtle)' }}>
        <span style={HINT_TEXT}>{mode === 'edit' ? `正在编辑版本 ${form.version}，旧版本提交会被服务端拒绝。` : '保存只创建配置，不会自动产生上游请求。'}</span>
        <div style={{ ...CARD_ACTIONS, marginLeft: 'auto' }}>
          <Button variant="ghost" size="sm" onClick={onCancel}>取消</Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={onSave}>{busy ? '保存中' : mode === 'create' ? '创建映射' : '保存修改'}</Button>
        </div>
      </div>
    </Card>
  );
}

/** 卡片内的一行：图标 / 标题 / 元信息 / 右侧操作，全站同一种排法。 */
const rowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: GAP.normal,
  flexWrap: 'wrap',
  minWidth: 0,
};

/** 模型一行：无底色，靠细线与上一行分开。灰底留给卡片里唯一的重块（路由行）。 */
const modelLineStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: GAP.normal,
  flexWrap: 'wrap',
  minWidth: 0,
  paddingTop: GAP.normal,
  paddingBottom: GAP.tight,
  borderBottom: '1px solid var(--border-subtle)',
};

const listStyle: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: GAP.section,
};

// 不限宽：此前固定 840，而下方 Exchange 列表是撑满的，
// 两个区块右边缘对不齐，一眼就是「这页没排过版」。
const capabilitySectionStyle: React.CSSProperties = {
  display: 'grid',
  gap: GAP.normal,
  width: '100%',
};



const sectionIconStyle: React.CSSProperties = {
  width: 30,
  height: 30,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  borderRadius: 'var(--radius-sm)',
  color: 'var(--accent)',
  background: 'var(--accent-soft)',
};

const capabilityMetaStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: GAP.section,
  paddingBottom: GAP.section,
  borderBottom: '1px solid var(--border-subtle)',
};

const metaPairStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: GAP.tight,
  minWidth: 0,
};

const capabilityFormStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-end',
  flexWrap: 'wrap',
  gap: GAP.normal,
  marginTop: GAP.section,
};

const toolbarStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: GAP.normal,
  flexWrap: 'wrap',
  minWidth: 0,
};

// 空状态：外层 Card 已经带 CARD_BODY(14)，这里不再叠第二层内边距
// ——「卡片内边距只许 14 或 10」，多拍一个数就会给漂移检测多一种规格。
const emptyStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  gap: GAP.section,
  maxWidth: 'var(--measure)',
  color: 'var(--text-muted)',
};

const checkStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: GAP.tight,
  color: 'var(--text-secondary)',
  fontSize: 'var(--fs-body)',
};

const summaryStyle: React.CSSProperties = {
  color: 'var(--text-secondary)',
  cursor: 'pointer',
  fontSize: 'var(--fs-secondary)',
  fontWeight: 600,
};

// 模型映射一行：原来是五列 grid，靠 theme.css 的 @media(max-width:760px) 塌成一列。
// 迁到内联样式后**内联优先级高于媒体查询**，那条兜底就失效了——
// 所以这里改成 flex 换行，窄屏靠 flex-basis 自己折行，不再依赖任何断点。
const modelRowStyle: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'flex-end',
  gap: GAP.normal,
  paddingTop: GAP.normal,
  borderTop: '1px solid var(--border-subtle)',
};

/** 模型行里的字段：窄屏折行，宽屏按权重分配。 */
const modelFieldStyle = (basis: number): React.CSSProperties => ({ ...FIELD_LABEL, flex: `1 1 ${basis}px` });

async function observedExchangeWrite<T>(request: Promise<ApiResponse<T>>): Promise<ApiResponse<T>> {
  return request.catch(() => ({ success: false, data: null, error: { code: 'NETWORK_ERROR', message: '响应读取中断' } }));
}
// These codes are validated before the exchange mutation/CAS. Never infer rejection from HTTP class.
const EXCHANGE_REJECTIONS = new Set(['INVALID_INPUT', 'INVALID_PROXY', 'UNSAFE_TARGET_URL', 'DUPLICATE_EXCHANGE', 'EXCHANGE_IN_USE', 'NOT_GW_AUTHORITY', 'EXCHANGE_CONCURRENTLY_MODIFIED', 'FORBIDDEN', 'UNAUTHORIZED']);
function exchangeMatchesDraft(item: ExchangeItem, draft: ExchangeFormState) {
  const proxy = draft.proxy;
  if (proxy && ((item.proxy?.mode || 'inherit') !== proxy.mode
      || proxy.mode === 'custom' && ((item.proxy?.address || '') !== (proxy.address || '').trim() || (item.proxy?.username || '') !== (proxy.username || '').trim())
      || proxy.clearPassword && item.proxy?.hasPassword)) return false;
  return item.name === draft.name.trim() && item.targetUrl === draft.targetUrl.trim() && item.targetAuthScheme === draft.targetAuthScheme
    && item.transformerType === draft.transformerType && item.enabled === draft.enabled && (item.description || '') === draft.description.trim()
    && (item.resourceId || '') === (draft.transformerType === 'doubao-tts' ? draft.resourceId.trim() : '')
    && item.models.length === draft.models.length && draft.models.every(model => item.models.some(actual => actual.modelId === model.modelId.trim()
      && (actual.displayName || '') === (model.displayName || '').trim() && actual.modelType === model.modelType && actual.enabled === model.enabled
      && (actual.description || '') === (model.description || '').trim()));
}
