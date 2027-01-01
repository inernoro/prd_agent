/*
  上游模型页（控制台 A3）的右侧深潜抽屉组：
  - ModelDetailDrawer       型号详情（配置 / 使用情况 / 测试 / 变更记录 四分页，F4、F11，A-20、A-34–A-36）
  - CreateModelDrawer       添加模型（从上游登记 / 自定义创建 双入口，单次锁「登记模型」，F5，A-05、A-21）
  - BulkPricingDrawer       批量补价（F3，A-18）
  - BulkCapabilitiesDrawer  批量维护能力（含参数能力模板，F3、F6，A-18、A-22）
  - BulkKeyDrawer           批量维护模型专属密钥（F3、F6，A-18、A-22）
*/
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle, ArrowRight, Copy, Download, Layers, Loader2, Pencil, Power, RefreshCw, Server, Trash2,
} from 'lucide-react';
import {
  bulkRotateApiKeys,
  bulkUpdateModelCapabilities,
  createModel,
  createModelOffering,
  getLogicalModels,
  getModelChanges,
  getPocketGroups,
  getUpstreamModels,
  importUpstreamModels,
  updateModel,
  updateModelImageSizeControl,
} from '@/lib/api';
import { buildLogListHref } from '@/lib/logNavigation';
import { mutationOutcomeUnknown } from '@/lib/mutationOutcome';
import { PRICE_SOURCE_LABELS } from '@/components/ModelPricingDrawer';
import { MAX_IMPORT_BATCH, defaultSelection } from '@/components/ProviderSetup';
import type {
  CreateModelRequest,
  ImageSizeControlMode,
  ImageSizeFieldFormat,
  ImportUpstreamModelEntry,
  LogicalModelItem,
  ModelCapability,
  ModelItem,
  ParameterCapabilityTemplateItem,
  PlatformItem,
  PocketGroupItem,
  UpdateModelRequest,
  UpstreamModelItem,
  UpstreamModelsData,
} from '@/lib/types';
import type { ModelChangeEntry } from '@/lib/keyLoopTypes';
import { Drawer, Sec, Tag, fmtCalls, fmtMs, fmtWhen } from './kit';
import { ModelTestPane } from './ModelTestPane';
import {
  IMAGE_SIZE_CONTROL_OPTIONS,
  IMAGE_SIZE_FIELD_OPTIONS,
  MODEL_PURPOSES,
  mergeCapabilityText,
  optionalNumber,
  parseCapabilities,
  usesImageSizeField,
  type ModelRow,
} from './modelShared';

const CAP_DISPLAY_EXTRAS: Record<string, string> = {
  image_generation: '图片生成',
  text_to_image: '图片生成',
  image: '图片生成',
  video_generation: '视频生成',
  function_calling: '工具调用',
  tools: '工具调用',
};

const DRAWER_INPUT_STYLE: CSSProperties = {
  minHeight: 'var(--control-h)',
  height: 'var(--control-h)',
};

const DRAWER_KEY_INPUT_STYLE: CSSProperties = {
  minHeight: 'var(--control-h)',
  height: 'var(--control-h)',
  fontFamily: 'var(--font-mono)',
};

export function capDisplayLabel(code: string): string {
  const found = MODEL_PURPOSES.find((p) => p.code === code);
  if (found) return found.label;
  return CAP_DISPLAY_EXTRAS[code.toLowerCase()] ?? code;
}

export function protocolLabel(protocol?: string | null): string {
  if (!protocol || protocol === 'inherit') return '继承供应方';
  if (protocol === 'openai') return 'OpenAI 兼容';
  if (protocol === 'claude') return 'Anthropic Messages';
  return protocol;
}

export function priceSourceText(source?: string | null): string {
  if (!source) return '来源未记录';
  return PRICE_SOURCE_LABELS[source]?.label ?? source;
}

export function fmtPriceNum(v: number): string {
  if (v === 0) return '0.00';
  if (Math.abs(v) >= 0.01) return v.toFixed(2);
  return v.toPrecision(2);
}

export function providerLetter(name?: string | null): string {
  const ch = (name ?? '').trim()[0];
  return ch ? ch.toUpperCase() : 'P';
}

function normalizeUpstreamPurpose(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower === 'image_generation' || lower === 'text_to_image' || lower === 'image') return 'generation';
  if (lower === 'video_generation') return 'video-gen';
  return raw;
}

function useSecondsTicker(active: boolean): number {
  const [sec, setSec] = useState(0);
  useEffect(() => {
    if (!active) return;
    const started = Date.now();
    setSec(0);
    const t = window.setInterval(() => setSec(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return sec;
}

function DrawerBanner({ tone = 'err', children, action }: { tone?: 'err' | 'warn' | 'neutral'; children: React.ReactNode; action?: React.ReactNode }) {
  const cls = tone === 'err' ? 'a3-notice is-err' : tone === 'neutral' ? 'a3-notice is-neutral' : 'a3-notice';
  return (
    <div className={cls} role={tone === 'err' ? 'alert' : 'status'} style={{ margin: '12px 0 0' }}>
      <AlertTriangle className="a3-ic" />
      <span className="a3-grow">{children}</span>
      {action}
    </div>
  );
}

// ── 1. 型号详情抽屉（配置 / 使用情况 / 测试 / 变更记录） ─────────────────────

export type ModelDetailDrawerProps = {
  row: ModelRow;
  providerTone: 'a' | 'b';
  tab: string;
  initialEdit?: boolean;
  canWrite: boolean;
  showFingerprint: boolean;
  busy: boolean;
  capabilityTemplates: ParameterCapabilityTemplateItem[];
  unbillableReason: (model: ModelItem) => string;
  onTab: (nextTab: string) => void;
  onClose: () => void;
  onCopyId: (modelName: string) => void;
  onOpenPricing: (modelId: string) => void;
  onOpenReplaceKey: (modelId: string) => void;
  onClearKey: (model: ModelItem) => Promise<void> | void;
  onClaim: (model: ModelItem) => Promise<void> | void;
  onToggleEnabled: (model: ModelItem) => Promise<void> | void;
  onDelete: (model: ModelItem) => Promise<void> | void;
  onModelUpdated: (updated: ModelItem, message?: string) => void;
  onReloadAll: (message?: string) => void;
};

export function ModelDetailDrawer({
  row,
  providerTone,
  tab,
  initialEdit = false,
  canWrite,
  showFingerprint,
  busy,
  capabilityTemplates,
  unbillableReason,
  onTab,
  onClose,
  onCopyId,
  onOpenPricing,
  onOpenReplaceKey,
  onClearKey,
  onClaim,
  onToggleEnabled,
  onDelete,
  onModelUpdated,
  onReloadAll,
}: ModelDetailDrawerProps) {
  const m = row.model;
  const providerName = row.platform?.name ?? m.platformId ?? '未关联供应方';
  const publicModels = row.usage?.publicModels ?? [];
  const primaryPublicId = publicModels[0]?.publicId ?? null;

  // 基本配置内联编辑
  const [editingBasic, setEditingBasic] = useState(initialEdit);
  const [draftName, setDraftName] = useState(m.name || '');
  const [draftProtocol, setDraftProtocol] = useState(m.protocol && m.protocol !== 'inherit' ? m.protocol : '');
  const [draftMaxTokens, setDraftMaxTokens] = useState(m.maxTokens != null ? String(m.maxTokens) : '');
  const [draftRemark, setDraftRemark] = useState(m.remark || '');
  const [draftPocketGroupId, setDraftPocketGroupId] = useState(m.pocketGroupId || '');
  const [providerPocketGroups, setProviderPocketGroups] = useState<PocketGroupItem[]>([]);
  const [basicPhase, setBasicPhase] = useState<'idle' | 'saving' | 'unknown'>('idle');
  const [basicError, setBasicError] = useState<string | null>(null);
  const basicLockRef = useRef(false);

  // 能力内联编辑
  const [editingCaps, setEditingCaps] = useState(false);
  const [capChips, setCapChips] = useState<Set<string>>(() => new Set(row.caps));
  const [capExtraText, setCapExtraText] = useState('');
  const [capsBusy, setCapsBusy] = useState(false);
  const [capsError, setCapsError] = useState<string | null>(null);
  const capsLockRef = useRef(false);

  // 生图尺寸控制
  const [sizeMode, setSizeMode] = useState<ImageSizeControlMode>(m.imageSizeControlMode ?? 'inherit');
  const [sizeField, setSizeField] = useState<ImageSizeFieldFormat>(m.imageSizeFieldFormat ?? 'aspect_ratio');
  const [sizeBusy, setSizeBusy] = useState(false);
  const [sizeError, setSizeError] = useState<string | null>(null);
  const sizeLockRef = useRef(false);

  // 变更记录分页
  const [changes, setChanges] = useState<ModelChangeEntry[] | null>(null);
  const [changesError, setChangesError] = useState<string | null>(null);
  const [changesLoading, setChangesLoading] = useState(false);

  // 切换查看不同型号时同步草稿
  useEffect(() => {
    setEditingBasic(initialEdit);
    setDraftName(m.name || '');
    setDraftProtocol(m.protocol && m.protocol !== 'inherit' ? m.protocol : '');
    setDraftMaxTokens(m.maxTokens != null ? String(m.maxTokens) : '');
    setDraftRemark(m.remark || '');
    setDraftPocketGroupId(m.pocketGroupId || '');
    setBasicPhase('idle');
    setBasicError(null);
    basicLockRef.current = false;

    setEditingCaps(false);
    setCapChips(new Set(row.caps));
    setCapExtraText('');
    setCapsError(null);
    capsLockRef.current = false;

    setSizeMode(m.imageSizeControlMode ?? 'inherit');
    setSizeField(m.imageSizeFieldFormat ?? 'aspect_ratio');
    setSizeError(null);
    sizeLockRef.current = false;
  }, [m.id, initialEdit, m.name, m.protocol, m.maxTokens, m.remark, m.pocketGroupId, m.imageSizeControlMode, m.imageSizeFieldFormat, row.caps]);

  useEffect(() => {
    if (!m.platformId) { setProviderPocketGroups([]); return; }
    let alive = true;
    getPocketGroups(m.platformId).then((res) => {
      if (alive && res.success && Array.isArray(res.data?.items)) setProviderPocketGroups(res.data.items);
    }).catch(() => {});
    return () => { alive = false; };
  }, [m.platformId]);

  const loadChanges = useCallback(async () => {
    setChangesLoading(true);
    setChangesError(null);
    try {
      const res = await getModelChanges(m.id);
      if (res.success) setChanges(res.data.items ?? []);
      else setChangesError(res.error?.message || '变更记录读取失败');
    } catch {
      setChangesError('变更记录读取中断，请稍后重试');
    } finally {
      setChangesLoading(false);
    }
  }, [m.id]);

  useEffect(() => {
    if (tab === 'hist') void loadChanges();
  }, [tab, loadChanges]);

  async function saveBasic() {
    if (basicLockRef.current || !canWrite || basicPhase === 'unknown') return;
    const trimmedMax = draftMaxTokens.trim();
    const initialMax = m.maxTokens != null ? String(m.maxTokens) : '';
    const maxChanged = trimmedMax !== initialMax;
    if (trimmedMax && (!Number.isFinite(Number(trimmedMax)) || Number(trimmedMax) <= 0)) {
      setBasicError('最大输出 token 必须是大于 0 的整数，留空表示不限制。');
      return;
    }
    basicLockRef.current = true;
    setBasicPhase('saving');
    setBasicError(null);

    const req: UpdateModelRequest = {
      name: draftName.trim() || m.modelName,
      protocol: draftProtocol.trim(),
      remark: draftRemark,
    };
    const initialPg = m.pocketGroupId || '';
    if (draftPocketGroupId !== initialPg) {
      if (!draftPocketGroupId) req.clearPocketGroup = true;
      else req.pocketGroupId = draftPocketGroupId;
    }
    if (maxChanged && !trimmedMax) req.clearMaxTokens = true;
    else if (maxChanged && trimmedMax) req.maxTokens = Math.round(Number(trimmedMax));

    try {
      const res = await updateModel(m.id, req);
      if (!res.success) {
        if (mutationOutcomeUnknown(res.error?.code, ['INVALID_INPUT', 'NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED'])) {
          setBasicPhase('unknown');
          setBasicError('保存结果未确认，可能已生效；请刷新列表核对当前配置后再决定是否修改。');
          return;
        }
        basicLockRef.current = false;
        setBasicPhase('idle');
        setBasicError(res.error?.message || '保存配置没有成功');
        return;
      }
      basicLockRef.current = false;
      setBasicPhase('idle');
      setEditingBasic(false);
      onModelUpdated(res.data, `已更新型号「${res.data.name || res.data.modelName}」的配置`);
    } catch {
      setBasicPhase('unknown');
      setBasicError('保存结果未确认，可能已生效；请刷新列表核对当前配置。');
    }
  }

  function applyTemplateToCaps(key: string) {
    const tpl = capabilityTemplates.find((item) => item.key === key);
    if (!tpl) return;
    setCapExtraText((prev) => mergeCapabilityText(prev, tpl.capabilities.join(', ')));
  }

  async function saveCapabilities() {
    if (capsLockRef.current || !canWrite || row.pending) return;
    const patchMap = new Map<string, ModelCapability>();
    for (const oldCap of row.caps) {
      if (!capChips.has(oldCap)) patchMap.set(oldCap.toLowerCase(), { type: oldCap, source: 'user', value: false });
    }
    for (const nextCap of capChips) {
      patchMap.set(nextCap.toLowerCase(), { type: nextCap, source: 'user', value: true });
    }
    for (const parsed of parseCapabilities(capExtraText)) {
      patchMap.set(parsed.type.toLowerCase(), parsed);
    }
    const capabilities = Array.from(patchMap.values());
    if (capabilities.length === 0) {
      setCapsError('请至少选择或输入一项能力。');
      return;
    }

    capsLockRef.current = true;
    setCapsBusy(true);
    setCapsError(null);
    try {
      const res = await bulkUpdateModelCapabilities({
        modelIds: [m.id],
        onlyMissing: false,
        capabilities,
      });
      if (!res.success) {
        setCapsError(res.error?.message || '能力保存没有成功');
        return;
      }
      setEditingCaps(false);
      setCapExtraText('');
      onReloadAll(`已更新型号「${m.name || m.modelName}」的能力标签`);
    } catch {
      setCapsError('能力保存请求中断，请刷新核对后重试');
    } finally {
      capsLockRef.current = false;
      setCapsBusy(false);
    }
  }

  async function saveImageSize() {
    if (sizeLockRef.current || !canWrite || row.pending) return;
    sizeLockRef.current = true;
    setSizeBusy(true);
    setSizeError(null);
    try {
      const res = await updateModelImageSizeControl(m.id, {
        mode: sizeMode,
        fieldFormat: usesImageSizeField(sizeMode) ? sizeField : undefined,
      });
      if (!res.success) {
        setSizeError(res.error?.message || '图片尺寸能力保存失败');
        return;
      }
      onModelUpdated(res.data, `已更新「${res.data.name || res.data.modelName}」的图片生成尺寸能力`);
    } catch {
      setSizeError('图片尺寸能力保存中断，请刷新核对');
    } finally {
      sizeLockRef.current = false;
      setSizeBusy(false);
    }
  }

  const sym = (m.priceCurrency ?? 'USD').toUpperCase() === 'CNY' ? '¥' : '$';
  const sizeDirty = sizeMode !== (m.imageSizeControlMode ?? 'inherit')
    || (usesImageSizeField(sizeMode) && sizeField !== (m.imageSizeFieldFormat ?? 'aspect_ratio'));
  const daily = row.usage?.daily ?? [];
  const maxDailyCalls = useMemo(() => Math.max(1, ...daily.map((d) => d.calls)), [daily]);
  const guardedClose = () => {
    if (basicPhase !== 'saving' && !capsBusy && !sizeBusy) onClose();
  };

  return (
    <Drawer
      title={m.name || m.modelName}
      testid="model-drawer"
      badge={!m.enabled ? <Tag>已停用</Tag> : row.usage?.alert ? <Tag tone="err">异常</Tag> : <Tag>启用</Tag>}
      idline={(
        <>
          <span className="a3-mono">{m.modelName}</span>
          <button type="button" className="a3-iconbtn is-sm" aria-label="复制标识" onClick={() => onCopyId(m.modelName)}>
            <Copy className="a3-ic-sm" />
          </button>
          <span className={`a3-pv is-${providerTone}`} style={{ width: 16, height: 16 }}>{providerLetter(providerName)}</span>
          <span className="a3-t2 a3-small">{providerName}</span>
        </>
      )}
      tabs={[
        { key: 'cfg', label: '配置' },
        { key: 'use', label: '使用情况' },
        { key: 'test', label: '测试' },
        { key: 'hist', label: '变更记录' },
      ]}
      tab={tab}
      onTab={onTab}
      onClose={guardedClose}
      footer={canWrite ? (
        <>
          <button
            type="button"
            className="a3-btn is-ghost is-danger"
            disabled={busy || row.pending}
            title={row.pending ? '待导入的旧配置型号需先导入到网关平台' : undefined}
            onClick={() => void onDelete(m)}
          >
            <Trash2 className="a3-ic-sm" />删除
          </button>
          <span className="a3-sp" />
          {row.pending ? (
            <button type="button" className="a3-btn" disabled={busy} onClick={() => void onClaim(m)}>
              <Download className="a3-ic-sm" />导入到平台
            </button>
          ) : null}
          <button type="button" className="a3-btn" disabled={busy} onClick={() => void onToggleEnabled(m)}>
            <Power className="a3-ic-sm" />{m.enabled ? '停用' : '启用'}
          </button>
          <button
            type="button"
            className="a3-btn"
            disabled={busy || basicPhase === 'saving'}
            onClick={() => {
              onTab('cfg');
              setEditingBasic((v) => !v);
            }}
          >
            <Pencil className="a3-ic-sm" />{editingBasic ? '收起编辑' : '编辑'}
          </button>
        </>
      ) : undefined}
    >
      {tab === 'cfg' ? (
        <>
          <Sec
            title="路由"
            action={row.platform ? (
              <Link className="a3-link is-accent" to={`/platforms?open=pv-${encodeURIComponent(row.platform.id)}`}>
                查看供应方
              </Link>
            ) : null}
          >
            <div className="a3-route">
              <span className="a3-node">
                <Layers className="a3-ic-sm" />
                <span className="a3-mono">{primaryPublicId ?? '未关联公开模型'}</span>
              </span>
              <ArrowRight className="a3-ic-sm" />
              <span className="a3-node">
                <Server className="a3-ic-sm" />
                {providerName}
              </span>
              <ArrowRight className="a3-ic-sm" />
              <span className="a3-node">
                <span className="a3-mono">{m.modelName}</span>
              </span>
            </div>

            {editingBasic && canWrite ? (
              <div>
                <div className="a3-form">
                  <label className="a3-field">
                    <span>显示名称</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={draftName}
                      disabled={basicPhase !== 'idle'}
                      onChange={(e) => setDraftName(e.target.value)}
                      placeholder={m.modelName}
                    />
                  </label>
                  <label className="a3-field">
                    <span>调用协议</span>
                    <select
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={draftProtocol}
                      disabled={basicPhase !== 'idle'}
                      onChange={(e) => setDraftProtocol(e.target.value)}
                    >
                      <option value="">继承供应方</option>
                      <option value="openai">OpenAI 兼容</option>
                      <option value="claude">Anthropic Messages</option>
                    </select>
                  </label>
                  <label className="a3-field">
                    <span>最大输出 token</span>
                    <input
                      className="a3-input a3-num"
                      style={DRAWER_INPUT_STYLE}
                      type="number"
                      min={1}
                      value={draftMaxTokens}
                      disabled={basicPhase !== 'idle'}
                      onChange={(e) => setDraftMaxTokens(e.target.value)}
                      placeholder="留空表示不限制"
                    />
                  </label>
                  <label className="a3-field">
                    <span>备注</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={draftRemark}
                      disabled={basicPhase !== 'idle'}
                      onChange={(e) => setDraftRemark(e.target.value)}
                      placeholder="用途、负责人或说明"
                    />
                  </label>
                  {providerPocketGroups.length > 0 ? (
                    <label className="a3-field is-full">
                      <span>绑定额度口袋组（1主力 / 2超限 / 3兜底）</span>
                      <select
                        className="a3-input"
                        style={DRAWER_INPUT_STYLE}
                        aria-label="绑定额度口袋组"
                        value={draftPocketGroupId}
                        disabled={basicPhase !== 'idle'}
                        onChange={(e) => setDraftPocketGroupId(e.target.value)}
                      >
                        <option value="">自动继承该供应方默认口袋组</option>
                        {providerPocketGroups.map((pg) => (
                          <option key={pg.id} value={pg.id}>
                            {pg.name}{pg.isDefault ? '（默认组）' : ''} · {pg.pockets.length} 个额度口袋
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                </div>
                {basicError ? (
                  <DrawerBanner
                    tone={basicPhase === 'unknown' ? 'warn' : 'err'}
                    action={basicPhase === 'unknown' ? (
                      <button type="button" className="a3-link" onClick={() => onReloadAll()}>刷新核对</button>
                    ) : undefined}
                  >
                    {basicError}
                  </DrawerBanner>
                ) : null}
                <div className="a3-models-inline-actions">
                  <button
                    type="button"
                    className="a3-btn is-primary"
                    disabled={basicPhase !== 'idle'}
                    onClick={() => void saveBasic()}
                  >
                    {basicPhase === 'saving' ? '正在保存…' : basicPhase === 'unknown' ? '结果待核对' : '保存配置'}
                  </button>
                  <button
                    type="button"
                    className="a3-btn"
                    disabled={basicPhase === 'saving'}
                    onClick={() => {
                      setEditingBasic(false);
                      setBasicError(null);
                    }}
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <dl className="a3-kv">
                <dt>调用协议</dt>
                <dd>
                  {m.protocol && m.protocol !== 'inherit'
                    ? protocolLabel(m.protocol)
                    : `继承供应方（${protocolLabel(row.platform?.platformType || 'openai')}）`}
                </dd>
                <dt>通讯密钥</dt>
                <dd data-a3="model-key">
                  {row.keyMode === 'own' ? '模型专属' : '继承供应方'}
                  {row.keyState === 'unreadable' ? (
                    <><span className="a3-gap" /><Tag tone="err">无法解密</Tag></>
                  ) : row.keyState === 'missing' ? (
                    <><span className="a3-gap" /><Tag tone="warn">未配置</Tag></>
                  ) : showFingerprint && row.keyFingerprint ? (
                    <><span className="a3-gap" /><span className="a3-code a3-t2">{row.keyFingerprint}</span></>
                  ) : null}
                  {canWrite && !row.pending ? (
                    <>
                      <span className="a3-gap" />
                      <button
                        type="button"
                        className="a3-inline-act"
                        style={{ marginLeft: 0 }}
                        onClick={() => onOpenReplaceKey(m.id)}
                      >
                        {row.keyMode === 'own' ? (row.keyState === 'unreadable' ? '重新录入' : '替换') : '改用专属密钥'}
                      </button>
                    </>
                  ) : null}
                  {canWrite && !row.pending && row.keyMode === 'own' ? (
                    <>
                      <span className="a3-gap" />
                      <button
                        type="button"
                        className="a3-inline-act"
                        style={{ marginLeft: 0 }}
                        disabled={busy}
                        onClick={() => void onClearKey(m)}
                      >
                        清除
                      </button>
                    </>
                  ) : null}
                </dd>
                <dt>配置来源</dt>
                <dd>
                  {row.pending ? (
                    <>
                      <Tag tone="warn">待导入</Tag>
                      {canWrite ? (
                        <button type="button" className="a3-inline-act" disabled={busy} onClick={() => void onClaim(m)}>
                          导入到平台
                        </button>
                      ) : null}
                    </>
                  ) : '网关平台配置'}
                </dd>
                <dt>最大输出</dt>
                <dd className={m.maxTokens != null ? 'a3-num' : 'a3-t2'}>
                  {m.maxTokens != null ? `${m.maxTokens} tokens` : '不限制'}
                </dd>
                <dt>超时 · 并发</dt>
                <dd className="a3-t2 a3-num">
                  {m.timeout ? `${m.timeout} s` : '默认'} · 并发 {m.maxConcurrency || '默认'} · 优先级 {m.priority ?? 0}
                </dd>
                {m.remark ? (
                  <>
                    <dt>备注</dt>
                    <dd className="a3-t2">{m.remark}</dd>
                  </>
                ) : null}
              </dl>
            )}
          </Sec>

          <Sec
            title={`价格 · 每百万 tokens · ${m.priceCurrency || 'USD'}`}
            action={canWrite ? (
              <button type="button" className="a3-link is-accent" onClick={() => onOpenPricing(m.id)}>
                编辑价格
              </button>
            ) : null}
          >
            <dl className="a3-kv">
              {row.unpriced ? (
                <>
                  <dt>当前价格</dt>
                  <dd><Tag tone="warn">未定价</Tag></dd>
                </>
              ) : m.pricePerCall != null && m.inputPricePerMillion == null && m.outputPricePerMillion == null ? (
                <>
                  <dt>按次价格</dt>
                  <dd className="a3-num">{sym}{fmtPriceNum(m.pricePerCall)} / 次</dd>
                </>
              ) : (
                <>
                  <dt>输入</dt>
                  <dd className="a3-num">
                    {m.inputPricePerMillion == null ? <span className="a3-t3">未设</span> : `${sym}${fmtPriceNum(m.inputPricePerMillion)}`}
                  </dd>
                  <dt>输出</dt>
                  <dd className="a3-num">
                    {m.outputPricePerMillion == null ? <span className="a3-t3">不计价</span> : `${sym}${fmtPriceNum(m.outputPricePerMillion)}`}
                  </dd>
                  <dt>缓存读取</dt>
                  <dd className="a3-num">
                    {m.cachedInputPricePerMillion == null ? <span className="a3-t3">按输入全价</span> : `${sym}${fmtPriceNum(m.cachedInputPricePerMillion)}`}
                  </dd>
                  {m.cacheWritePricePerMillion != null ? (
                    <>
                      <dt>缓存写入</dt>
                      <dd className="a3-num">{sym}{fmtPriceNum(m.cacheWritePricePerMillion)}</dd>
                    </>
                  ) : null}
                  {m.pricePerCall != null ? (
                    <>
                      <dt>按次价格</dt>
                      <dd className="a3-num">{sym}{fmtPriceNum(m.pricePerCall)} / 次</dd>
                    </>
                  ) : null}
                </>
              )}
              {!row.unpriced && m.priceBillable === false ? (
                <>
                  <dt>限额计入</dt>
                  <dd>
                    <span title={unbillableReason(m)}><Tag tone="warn">不计入限额</Tag></span>
                    <p className="a3-hint">{unbillableReason(m)}</p>
                  </dd>
                </>
              ) : null}
              <dt>来源</dt>
              <dd>
                {priceSourceText(m.priceSource)}
                <span className="a3-gap" />
                {m.priceStale ? (
                  <span className="a3-warn">{m.priceAgeDays != null ? `${m.priceAgeDays} 天未复核` : '缺少观测时间'}</span>
                ) : (
                  <span className="a3-t2">{m.priceObservedAt ? `${fmtWhen(m.priceObservedAt)} 核对` : '近期已核对'}</span>
                )}
              </dd>
              <dt>生效范围</dt>
              <dd>物理模型档案价</dd>
            </dl>
          </Sec>

          <Sec
            title="能力"
            action={canWrite && !row.pending ? (
              <button type="button" className="a3-link is-accent" onClick={() => setEditingCaps((v) => !v)}>
                {editingCaps ? '收起' : '编辑'}
              </button>
            ) : null}
          >
            {editingCaps && canWrite ? (
              <div>
                <div className="a3-chips">
                  {MODEL_PURPOSES.map((p) => {
                    const active = capChips.has(p.code);
                    return (
                      <button
                        key={p.code}
                        type="button"
                        className="a3-chip"
                        aria-pressed={active}
                        title={p.description}
                        disabled={capsBusy}
                        onClick={() => setCapChips((prev) => {
                          const next = new Set(prev);
                          if (next.has(p.code)) next.delete(p.code);
                          else next.add(p.code);
                          return next;
                        })}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <div className="a3-form" style={{ marginTop: 12 }}>
                  {capabilityTemplates.length > 0 ? (
                    <label className="a3-field is-full">
                      <span>参数能力模板</span>
                      <select
                        className="a3-input"
                        style={DRAWER_INPUT_STYLE}
                        aria-label="参数能力模板"
                        value=""
                        disabled={capsBusy}
                        onChange={(e) => applyTemplateToCaps(e.target.value)}
                      >
                        <option value="">选择模板快速填充参数能力</option>
                        {capabilityTemplates.map((tpl) => (
                          <option key={tpl.key} value={tpl.key}>{tpl.label}</option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <label className="a3-field is-full">
                    <span>附加能力表达式（可选，逗号分隔，如 function_calling, parameter:temperature=false）</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={capExtraText}
                      disabled={capsBusy}
                      onChange={(e) => setCapExtraText(e.target.value)}
                      placeholder="vision, function_calling=false"
                    />
                  </label>
                </div>
                {capsError ? <DrawerBanner tone="err">{capsError}</DrawerBanner> : null}
                <div className="a3-models-inline-actions">
                  <button type="button" className="a3-btn is-primary" disabled={capsBusy} onClick={() => void saveCapabilities()}>
                    {capsBusy ? '正在保存…' : '保存能力'}
                  </button>
                  <button type="button" className="a3-btn" disabled={capsBusy} onClick={() => { setEditingCaps(false); setCapsError(null); }}>
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <div className="a3-chips">
                {row.caps.length > 0 ? (
                  row.caps.map((c) => <span key={c} className="a3-tag" title={c}>{capDisplayLabel(c)}</span>)
                ) : (
                  <span className="a3-t3 a3-small">尚未标记能力</span>
                )}
              </div>
            )}
          </Sec>

          {row.imageGen ? (
            <Sec title="图片生成尺寸能力">
              <div className="a3-form">
                <label className="a3-field">
                  <span>尺寸控制方式</span>
                  <select
                    className="a3-input"
                    style={DRAWER_INPUT_STYLE}
                    aria-label={`${m.name || m.modelName} 尺寸控制方式`}
                    value={sizeMode}
                    disabled={!canWrite || row.pending || sizeBusy}
                    onChange={(e) => setSizeMode(e.target.value as ImageSizeControlMode)}
                  >
                    {IMAGE_SIZE_CONTROL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>
                {usesImageSizeField(sizeMode) ? (
                  <label className="a3-field">
                    <span>上游字段格式</span>
                    <select
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      aria-label={`${m.name || m.modelName} 上游字段格式`}
                      value={sizeField}
                      disabled={!canWrite || row.pending || sizeBusy}
                      onChange={(e) => setSizeField(e.target.value as ImageSizeFieldFormat)}
                    >
                      {IMAGE_SIZE_FIELD_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </div>
              <p className="a3-hint">跟随当前上游型号生效；选择「不支持尺寸」后调用端不再附加尺寸参数。</p>
              {sizeError ? <DrawerBanner tone="err">{sizeError}</DrawerBanner> : null}
              {canWrite && !row.pending ? (
                <div className="a3-models-inline-actions">
                  <button
                    type="button"
                    className="a3-btn"
                    disabled={sizeBusy || !sizeDirty}
                    onClick={() => void saveImageSize()}
                  >
                    {sizeBusy ? '正在保存…' : '保存尺寸能力'}
                  </button>
                </div>
              ) : null}
            </Sec>
          ) : null}

          <Sec title="被公开模型引用" action={<span className="a3-t3 a3-small a3-num">{publicModels.length}</span>}>
            {publicModels.length > 0 ? (
              publicModels.map((pm) => (
                <Link
                  key={pm.id}
                  className="a3-line-item"
                  to={`/logical-models?publicId=${encodeURIComponent(pm.publicId)}`}
                >
                  <Layers className="a3-ic-sm" />
                  <span className="a3-grow a3-mono-main">{pm.publicId}</span>
                  <span className="a3-t3 a3-small">{pm.enabled ? '公开模型' : '已停用'}</span>
                </Link>
              ))
            ) : (
              <p className="a3-hint" style={{ margin: 0 }}>还没有公开模型引用这个型号，调用方暂时无法使用它。</p>
            )}
          </Sec>
        </>
      ) : null}

      {tab === 'use' ? (
        <>
          <Sec>
            <div className="a3-stat">
              <div>
                <span>7 天调用</span>
                <strong>{fmtCalls(row.usage?.calls7d)}</strong>
              </div>
              <div>
                <span>成功率</span>
                <strong>{row.usage?.successRate7d == null ? '—' : `${Number(row.usage.successRate7d.toFixed(1))}%`}</strong>
              </div>
              <div>
                <span>P95 耗时</span>
                <strong>{fmtMs(row.usage?.p95Ms7d)}</strong>
              </div>
            </div>
            {daily.length > 0 ? (
              <>
                <div className="a3-bars" role="img" aria-label="近 14 天按天调用趋势">
                  {daily.map((d) => (
                    <i
                      key={d.date}
                      style={{ height: `${d.calls > 0 ? Math.max(6, Math.round((d.calls / maxDailyCalls) * 100)) : 2}%` }}
                      title={`${d.date}：${d.calls} 次调用${d.failed ? `（失败 ${d.failed}）` : ''}`}
                    />
                  ))}
                </div>
                <p className="a3-hint">近 {daily.length} 天按天统计 · 最右为今天</p>
              </>
            ) : (
              <p className="a3-hint" style={{ margin: 0 }}>近 14 天暂无调用统计。</p>
            )}
          </Sec>

          <Sec
            title="主要调用方"
            action={(
              <Link
                className="a3-link is-accent"
                to={buildLogListHref({ model: m.modelName, view: 'physical', ...(m.platformId ? { platformId: m.platformId } : {}) })}
              >
                在请求记录中查看
              </Link>
            )}
          >
            {row.usage?.topCallers?.length ? (
              row.usage.topCallers.map((caller) => (
                <div className="a3-line-item" key={caller.name}>
                  <span className="a3-grow a3-mono-main">{caller.name}</span>
                  <span className="a3-t2 a3-num">{fmtCalls(caller.calls)} · {Math.round(caller.pct)}%</span>
                </div>
              ))
            ) : (
              <p className="a3-hint" style={{ margin: 0 }}>近 7 天没有记录到调用方。</p>
            )}
          </Sec>
        </>
      ) : null}

      {tab === 'test' ? (
        <ModelTestPane
          modelId={m.id}
          publicId={primaryPublicId}
          providerName={providerName}
          canRun={canWrite}
        />
      ) : null}

      {tab === 'hist' ? (
        <Sec>
          {changesLoading ? (
            <p className="a3-t3 a3-small" style={{ margin: 0 }}>
              <Loader2 className="a3-ic-sm a3-kf-spin" style={{ verticalAlign: -2, marginRight: 6 }} />
              正在读取变更记录…
            </p>
          ) : changesError ? (
            <p className="a3-t2 a3-small" style={{ margin: 0 }}>
              变更记录读取失败：{changesError}
              <button type="button" className="a3-inline-act" onClick={() => void loadChanges()}>重试</button>
            </p>
          ) : !changes || changes.length === 0 ? (
            <p className="a3-t3 a3-small" style={{ margin: 0 }}>暂无变更记录。</p>
          ) : (
            changes.map((entry, idx) => (
              <div className="a3-line-item" key={`${entry.at}-${entry.action}-${idx}`}>
                <span className="a3-grow">
                  {entry.summary || entry.action}
                  {!entry.success ? <span className="a3-err">（未成功）</span> : null}
                </span>
                <span className="a3-t3 a3-small">
                  {entry.actor ? `${entry.actor} · ` : ''}{fmtWhen(entry.at)}
                </span>
              </div>
            ))
          )}
          <div style={{ marginTop: 12 }}>
            <Link className="a3-link is-accent" to={`/audits?search=${encodeURIComponent(m.modelName)}`}>
              在操作审计中查看
            </Link>
          </div>
        </Sec>
      ) : null}
    </Drawer>
  );
}

// ── 2. 添加模型抽屉（从上游登记 / 自定义创建，单次锁 A-05、A-21） ───────────────

export type CreatedFeedback = {
  message: string;
  publicId?: string | null;
  whitelistMessage?: string | null;
  tone?: 'neutral' | 'warn';
};

export function CreateModelDrawer({
  platforms,
  initialMode = 'reg',
  initialPlatformId,
  onClose,
  onCreated,
}: {
  platforms: PlatformItem[];
  initialMode?: 'reg' | 'custom';
  initialPlatformId?: string | null;
  onClose: () => void;
  onCreated: (feedback: CreatedFeedback) => void;
}) {
  const ownedPlatforms = useMemo(
    () => platforms.filter((p) => p.authority === 'llm_gateway' && p.enabled),
    [platforms],
  );
  const defaultPlatformId = useMemo(() => {
    if (initialPlatformId && ownedPlatforms.some((p) => p.id === initialPlatformId)) return initialPlatformId;
    return ownedPlatforms[0]?.id ?? '';
  }, [initialPlatformId, ownedPlatforms]);

  const [mode, setMode] = useState<'reg' | 'custom'>(initialMode);
  const [platformId, setPlatformId] = useState(defaultPlatformId);

  // 上游拉取状态
  const [upstream, setUpstream] = useState<UpstreamModelsData | null>(null);
  const [upstreamLoading, setUpstreamLoading] = useState(false);
  const [upstreamError, setUpstreamError] = useState<string | null>(null);
  const [upstreamReload, setUpstreamReload] = useState(0);
  const upstreamElapsed = useSecondsTicker(upstreamLoading);

  // 从上游登记：默认单选，也可切换多选批量导入
  const [batchMode, setBatchMode] = useState(false);
  const [upstreamFilter, setUpstreamFilter] = useState('');
  const [onlyUnimported, setOnlyUnimported] = useState(true);
  const [allowOutside, setAllowOutside] = useState(false);
  const [selectedModelId, setSelectedModelId] = useState('');
  const [batchSelected, setBatchSelected] = useState<Set<string>>(new Set());

  // 共用表单字段（单选从上游登记 & 自定义创建）
  const [customModelName, setCustomModelName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [protocol, setProtocol] = useState<'inherit' | 'openai' | 'claude'>('inherit');
  const [purposes, setPurposes] = useState<Set<string>>(() => new Set(['chat']));
  const [sizeMode, setSizeMode] = useState<ImageSizeControlMode>('inherit');
  const [sizeField, setSizeField] = useState<ImageSizeFieldFormat>('aspect_ratio');
  const [inputPrice, setInputPrice] = useState('');
  const [outputPrice, setOutputPrice] = useState('');
  const [currency, setCurrency] = useState<'USD' | 'CNY'>('USD');
  const [perCallPrice, setPerCallPrice] = useState('');
  const [ownApiKey, setOwnApiKey] = useState('');
  const [remark, setRemark] = useState('');
  const [pocketGroups, setPocketGroups] = useState<PocketGroupItem[]>([]);
  const [pocketGroupId, setPocketGroupId] = useState('');
  const [targetPools, setTargetPools] = useState<LogicalModelItem[]>([]);
  const [joinPoolIds, setJoinPoolIds] = useState<Set<string>>(() => new Set());

  // 提交单次锁（A-05）
  const [phase, setPhase] = useState<'idle' | 'saving' | 'unknown'>('idle');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submitLockRef = useRef(false);

  const applyUpstreamItemDefaults = useCallback((item: UpstreamModelItem | undefined) => {
    if (!item) return;
    setDisplayName(item.displayName || item.catalogDisplayName || '');
    const mapped = item.inferredCapabilities.map(normalizeUpstreamPurpose).filter((c) => MODEL_PURPOSES.some((p) => p.code === c));
    setPurposes(new Set(mapped.length > 0 ? mapped : ['chat']));
    setInputPrice(item.inputPricePerMillion != null ? String(item.inputPricePerMillion) : '');
    setOutputPrice(item.outputPricePerMillion != null ? String(item.outputPricePerMillion) : '');
    setPerCallPrice(item.pricePerCall != null ? String(item.pricePerCall) : '');
    if (item.priceCurrency === 'CNY' || item.priceCurrency === 'USD') setCurrency(item.priceCurrency);
  }, []);

  // 切换供应方时自动拉取上游型号列表与该上游的额度口袋组
  useEffect(() => {
    let alive = true;
    setPocketGroupId('');
    if (platformId) {
      getPocketGroups(platformId).then((res) => {
        if (alive && res.success && Array.isArray(res.data?.items)) setPocketGroups(res.data.items);
      }).catch(() => {});
    } else {
      setPocketGroups([]);
    }
    getLogicalModels().then((res) => {
      if (alive && res.success && Array.isArray(res.data?.items)) setTargetPools(res.data.items.filter((x) => x.enabled));
    }).catch(() => {});
    return () => { alive = false; };
  }, [platformId]);

  useEffect(() => {
    if (mode !== 'reg' || !platformId) return;
    let alive = true;
    setUpstream(null);
    setUpstreamError(null);
    setUpstreamLoading(true);
    getUpstreamModels(platformId)
      .then((res) => {
        if (!alive) return;
        if (!res.success) {
          setUpstreamError(res.error?.message || '无法从该供应方读取上游型号，可切换到「自定义创建」手动填写。');
          return;
        }
        setUpstream(res.data);
        const firstNew = res.data.items.find((x) => !x.alreadyImported && x.inCatalog)
          ?? res.data.items.find((x) => !x.alreadyImported)
          ?? res.data.items[0];
        setSelectedModelId(firstNew?.modelId ?? '');
        applyUpstreamItemDefaults(firstNew);
        setBatchSelected(defaultSelection(res.data.items));
      })
      .catch(() => {
        if (alive) setUpstreamError('读取上游型号连接中断，请重试或切换到「自定义创建」。');
      })
      .finally(() => {
        if (alive) setUpstreamLoading(false);
      });
    return () => { alive = false; };
  }, [mode, platformId, upstreamReload, applyUpstreamItemDefaults]);

  const unimportedCount = useMemo(
    () => (upstream ? upstream.items.filter((x) => !x.alreadyImported).length : 0),
    [upstream],
  );
  const outsideCount = useMemo(
    () => (upstream ? upstream.items.filter((x) => !x.alreadyImported && !x.inCatalog).length : 0),
    [upstream],
  );

  const filteredUpstreamItems = useMemo(() => {
    if (!upstream) return [];
    const kw = upstreamFilter.trim().toLowerCase();
    return upstream.items.filter((item) => {
      const canReimport = item.alreadyImported && !item.alreadyPublished;
      if (onlyUnimported && item.alreadyImported && !canReimport) return false;
      if (!kw) return true;
      return `${item.modelId} ${item.displayName ?? ''} ${item.catalogDisplayName ?? ''}`.toLowerCase().includes(kw);
    });
  }, [upstream, upstreamFilter, onlyUnimported]);

  const currentUpstreamItem = useMemo(
    () => upstream?.items.find((x) => x.modelId === selectedModelId),
    [upstream, selectedModelId],
  );

  const batchSelectableItems = useMemo(
    () => (upstream?.items ?? []).filter((m) => (!m.alreadyImported || !m.alreadyPublished) && (m.inCatalog || allowOutside)),
    [upstream, allowOutside],
  );
  const batchPickedItems = useMemo(
    () => batchSelectableItems.filter((m) => batchSelected.has(m.modelId)),
    [batchSelectableItems, batchSelected],
  );

  function togglePurpose(code: string) {
    setPurposes((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  }

  const saving = phase === 'saving';
  const targetModelName = mode === 'reg' ? selectedModelId.trim() : customModelName.trim();
  const hasValidSelection = mode === 'reg' && batchMode
    ? batchPickedItems.length > 0 && batchPickedItems.length <= MAX_IMPORT_BATCH
    : Boolean(platformId && targetModelName && purposes.size > 0);
  const canSubmit = ownedPlatforms.length > 0 && hasValidSelection && phase === 'idle';

  async function handleSubmit() {
    if (submitLockRef.current || !canSubmit) return;
    submitLockRef.current = true;
    setPhase('saving');
    setSubmitError(null);

    try {
      // 路径 A：从上游多选批量导入
      if (mode === 'reg' && batchMode) {
        const inPrice = optionalNumber(inputPrice);
        const outPrice = optionalNumber(outputPrice);
        const callPrice = optionalNumber(perCallPrice);
        const hasManualPrice = inPrice !== undefined || outPrice !== undefined || callPrice !== undefined;
        const entries: ImportUpstreamModelEntry[] = batchPickedItems.map((item) => ({
          modelId: item.modelId,
          capabilities: item.inferredCapabilities.length > 0 ? item.inferredCapabilities : Array.from(purposes),
          allowOutsideCatalog: !item.inCatalog ? allowOutside : undefined,
          inputPricePerMillion: hasManualPrice ? inPrice : item.inputPricePerMillion,
          outputPricePerMillion: hasManualPrice ? outPrice : item.outputPricePerMillion,
          pricePerCall: hasManualPrice ? callPrice : item.pricePerCall,
          priceCurrency: hasManualPrice ? currency : (item.priceCurrency ?? (item.inputPricePerMillion != null || item.outputPricePerMillion != null || item.pricePerCall != null ? 'USD' : undefined)),
        }));
        const res = await importUpstreamModels(platformId, entries, { publishToWhitelist: true });
        if (!res.success) {
          if (mutationOutcomeUnknown(res.error?.code, ['INVALID_INPUT', 'TOO_MANY', 'NOT_FOUND', 'PLATFORM_DISABLED', 'FORBIDDEN', 'UNAUTHORIZED'])) {
            setPhase('unknown');
            setSubmitError('批量登记结果未确认，部分型号可能已入库；请关闭抽屉刷新核对，勿重复提交。');
            return;
          }
          submitLockRef.current = false;
          setPhase('idle');
          setSubmitError(res.error?.message || '从上游批量登记没有成功');
          return;
        }
        const wlMsg = res.data.whitelistMessage ?? null;
        const pubId = res.data.whitelistedPublicIds?.[0] ?? null;
        const summary = `已登记 ${res.data.created} 个上游型号${res.data.skipped ? `（跳过已存在 ${res.data.skipped} 个）` : ''}${wlMsg ? `；${wlMsg}` : pubId ? `；已关联公开模型 ${pubId}` : ''}`;
        onCreated({
          message: summary,
          publicId: pubId,
          whitelistMessage: wlMsg,
          tone: wlMsg || res.data.poolSyncFailed ? 'warn' : 'neutral',
        });
        return;
      }

      // 路径 B：单选从上游登记（若已在库但未发布白名单，走幂等 importUpstreamModels 补建线路；否则走 createModel 带完整显示名/协议/价格）
      if (mode === 'reg' && currentUpstreamItem?.alreadyImported && !currentUpstreamItem.alreadyPublished) {
        const inPrice = optionalNumber(inputPrice);
        const outPrice = optionalNumber(outputPrice);
        const callPrice = optionalNumber(perCallPrice);
        const hasPrice = inPrice !== undefined || outPrice !== undefined || callPrice !== undefined;
        const res = await importUpstreamModels(platformId, [{
          modelId: currentUpstreamItem.modelId,
          capabilities: Array.from(purposes),
          allowOutsideCatalog: !currentUpstreamItem.inCatalog ? true : undefined,
          inputPricePerMillion: inPrice,
          outputPricePerMillion: outPrice,
          pricePerCall: callPrice,
          priceCurrency: hasPrice ? currency : undefined,
        }], { publishToWhitelist: true });
        if (!res.success) {
          submitLockRef.current = false;
          setPhase('idle');
          setSubmitError(res.error?.message || '补建公开模型线路没有成功');
          return;
        }
        const wlMsg = res.data.whitelistMessage ?? null;
        const pubId = res.data.whitelistedPublicIds?.[0] ?? null;
        onCreated({
          message: `型号「${currentUpstreamItem.modelId}」已同步；${wlMsg || (pubId ? `已关联公开模型 ${pubId}` : '已完成登记')}`,
          publicId: pubId,
          whitelistMessage: wlMsg,
          tone: wlMsg ? 'warn' : 'neutral',
        });
        return;
      }

      // 路径 C：单条 createModel（从上游登记单条 & 自定义创建）
      const inPrice = optionalNumber(inputPrice);
      const outPrice = optionalNumber(outputPrice);
      const callPrice = optionalNumber(perCallPrice);
      const hasPrice = inPrice !== undefined || outPrice !== undefined || callPrice !== undefined;
      const req: CreateModelRequest = {
        platformId,
        pocketGroupId: pocketGroupId || undefined,
        name: displayName.trim() || undefined,
        modelName: targetModelName,
        protocol,
        capabilities: Array.from(purposes),
        imageSizeControlMode: purposes.has('generation') ? sizeMode : undefined,
        imageSizeFieldFormat: purposes.has('generation') && usesImageSizeField(sizeMode) ? sizeField : undefined,
        apiKey: ownApiKey.trim() || undefined,
        inputPricePerMillion: inPrice,
        outputPricePerMillion: outPrice,
        pricePerCall: callPrice,
        priceCurrency: hasPrice ? currency : undefined,
        remark: remark.trim() || undefined,
      };

      const res = await createModel(req);
      setOwnApiKey('');
      if (!res.success) {
        if (mutationOutcomeUnknown(res.error?.code, ['INVALID_INPUT', 'NOT_FOUND', 'CONFLICT', 'DUPLICATE', 'PLATFORM_DISABLED', 'FORBIDDEN', 'UNAUTHORIZED'])) {
          setPhase('unknown');
          setSubmitError('登记请求结果未确认，型号可能已创建；请刷新列表核对，不要重复提交。');
          return;
        }
        submitLockRef.current = false;
        setPhase('idle');
        setSubmitError(res.error?.message || '登记模型没有成功');
        return;
      }

      const joinedNames: string[] = [];
      const failedJoins: string[] = [];
      for (const poolId of joinPoolIds) {
        const pool = targetPools.find((p) => p.id === poolId);
        const poolLabel = pool?.name || poolId;
        const offRes = await createModelOffering(poolId, {
          targetKind: 'model',
          targetId: res.data.item.id,
          upstreamModelId: res.data.item.modelName,
          priority: 100,
          weight: 50,
        });
        if (offRes.success) joinedNames.push(poolLabel);
        else failedJoins.push(`${poolLabel}（${offRes.error?.message || '入池失败'}）`);
      }

      const wlMsg = res.data.whitelistMessage ?? null;
      const pubId = res.data.publicId ?? null;
      const joinedNote = joinedNames.length > 0 ? `；已同步加入模型池「${joinedNames.join('、')}」` : '';
      const failedNote = failedJoins.length > 0 ? `；但部分模型池未加入成功：${failedJoins.join('、')}，请到公开模型页核对补绑` : '';
      const assoc = wlMsg
        ? `${wlMsg}${joinedNote}${failedNote}`
        : pubId
          ? `已关联公开模型 ${pubId}${res.data.linkedToExistingPublicId ? '（新增一条上游线路）' : ''}${joinedNote}${failedNote}`
          : `已完成模型登记${joinedNote}${failedNote}`;
      onCreated({
        message: `上游模型「${res.data.item.name || res.data.item.modelName}」已登记；${assoc}`,
        publicId: pubId,
        whitelistMessage: wlMsg,
        tone: wlMsg || failedJoins.length > 0 ? 'warn' : 'neutral',
      });
    } catch {
      setOwnApiKey('');
      setPhase('unknown');
      setSubmitError('登记请求中断，结果未确认；请关闭抽屉并刷新列表核对，勿重复提交。');
    }
  }

  const guardedClose = () => { if (!saving) onClose(); };

  return (
    <Drawer
      title="添加模型"
      tabs={[
        { key: 'reg', label: '从上游登记' },
        { key: 'custom', label: '自定义创建' },
      ]}
      tab={mode}
      onTab={(k) => {
        if (saving || phase === 'unknown') return;
        setSubmitError(null);
        setMode(k === 'custom' ? 'custom' : 'reg');
      }}
      onClose={guardedClose}
      testid="create-drawer"
      footer={(
        <>
          <span className="a3-t3 a3-small">
            {phase === 'unknown' ? '结果待刷新核对' : '保存后可在详情测试分页发一次真实请求核对'}
          </span>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={saving} onClick={guardedClose}>
            {phase === 'unknown' ? '关闭并核对' : '取消'}
          </button>
          <button
            type="button"
            className="a3-btn is-primary"
            data-a3="submit-create"
            disabled={!canSubmit}
            aria-busy={saving}
            onClick={() => void handleSubmit()}
          >
            {saving ? '正在登记…' : '登记模型'}
          </button>
        </>
      )}
    >
      {ownedPlatforms.length === 0 ? (
        <Sec>
          <DrawerBanner
            tone="warn"
            action={<Link className="a3-link" to="/platforms">前往供应方</Link>}
          >
            当前还没有已启用的网关供应方，请先添加并启用供应方后再登记模型。
          </DrawerBanner>
        </Sec>
      ) : mode === 'reg' ? (
        <>
          <Sec>
            <div className="a3-form">
              <label className="a3-field is-full">
                <span>供应方</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={platformId}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setPlatformId(e.target.value)}
                >
                  {ownedPlatforms.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </label>

              <div className="a3-field is-full">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span>上游型号</span>
                  {upstream && upstream.items.length > 0 ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
                      <label className="a3-models-checkline">
                        <input
                          type="checkbox"
                          checked={onlyUnimported}
                          onChange={(e) => setOnlyUnimported(e.target.checked)}
                        />
                        只看未登记
                      </label>
                      <button
                        type="button"
                        className="a3-link is-accent a3-small"
                        onClick={() => setBatchMode((v) => !v)}
                      >
                        {batchMode ? '切回单选配置' : '批量勾选多个'}
                      </button>
                    </span>
                  ) : null}
                </div>

                {upstreamLoading ? (
                  <div className="a3-notice is-neutral" style={{ margin: 0 }}>
                    <Loader2 className="a3-ic a3-kf-spin" />
                    <span className="a3-grow">正在连接供应方读取上游型号清单 · 已等待 {upstreamElapsed} 秒</span>
                  </div>
                ) : upstreamError ? (
                  <DrawerBanner
                    tone="warn"
                    action={(
                      <button type="button" className="a3-link" onClick={() => setUpstreamReload((n) => n + 1)}>
                        <RefreshCw className="a3-ic-sm" />重试
                      </button>
                    )}
                  >
                    {upstreamError}
                  </DrawerBanner>
                ) : upstream ? (
                  <>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      type="search"
                      value={upstreamFilter}
                      disabled={saving || phase === 'unknown'}
                      onChange={(e) => setUpstreamFilter(e.target.value)}
                      placeholder="筛选上游返回的型号标识或名称"
                      aria-label="筛选上游型号"
                    />
                    {batchMode ? (
                      <>
                        {outsideCount > 0 ? (
                          <label className="a3-models-checkline" style={{ marginTop: 4 }}>
                            <input
                              type="checkbox"
                              checked={allowOutside}
                              onChange={(e) => setAllowOutside(e.target.checked)}
                            />
                            放行名录外的 {outsideCount} 个型号（用途按名称推断，导入后请核对）
                          </label>
                        ) : null}
                        <div className="a3-models-picklist">
                          {filteredUpstreamItems.length === 0 ? (
                            <div className="a3-models-pickrow a3-t3">没有匹配的上游型号</div>
                          ) : (
                            filteredUpstreamItems.map((item) => {
                              const canReimport = item.alreadyImported && !item.alreadyPublished;
                              const blocked = !item.inCatalog && !allowOutside;
                              const rowDisabled = (item.alreadyImported && !canReimport) || blocked;
                              const checked = !rowDisabled && batchSelected.has(item.modelId);
                              return (
                                <label
                                  key={item.modelId}
                                  className={`a3-models-pickrow${rowDisabled ? ' is-disabled' : ''}`}
                                  title={blocked ? '不在内置名录，勾选上方「放行名录外」后可导入' : undefined}
                                >
                                  <input
                                    type="checkbox"
                                    className="a3-cb"
                                    disabled={rowDisabled || saving}
                                    checked={checked}
                                    onChange={() => setBatchSelected((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(item.modelId)) next.delete(item.modelId);
                                      else next.add(item.modelId);
                                      return next;
                                    })}
                                  />
                                  <span className="a3-mono-main" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {item.modelId}
                                  </span>
                                  {item.alreadyImported ? (
                                    <Tag tone={canReimport ? 'warn' : undefined}>{canReimport ? '待补线路' : '已登记'}</Tag>
                                  ) : !item.inCatalog ? (
                                    <Tag tone="warn">名录外</Tag>
                                  ) : null}
                                </label>
                              );
                            })
                          )}
                        </div>
                        <span className="a3-hint" style={{ margin: 0 }}>
                          已从上游读取 {upstream.truncatedFromTotal ?? upstream.total} 个型号，未登记 {unimportedCount} 个；当前已勾选 {batchPickedItems.length} 个（单批上限 {MAX_IMPORT_BATCH}）。
                        </span>
                      </>
                    ) : (
                      <>
                        <select
                          className="a3-input"
                          style={DRAWER_INPUT_STYLE}
                          aria-label="选择上游型号"
                          value={selectedModelId}
                          disabled={saving || phase === 'unknown' || filteredUpstreamItems.length === 0}
                          onChange={(e) => {
                            const id = e.target.value;
                            setSelectedModelId(id);
                            applyUpstreamItemDefaults(upstream.items.find((x) => x.modelId === id));
                          }}
                        >
                          {filteredUpstreamItems.length === 0 ? (
                            <option value="">没有匹配的上游型号</option>
                          ) : (
                            filteredUpstreamItems.map((item) => (
                              <option key={item.modelId} value={item.modelId}>
                                {item.modelId}{item.alreadyImported ? (item.alreadyPublished ? '（已登记）' : '（已入库·待补线路）') : ''}
                              </option>
                            ))
                          )}
                        </select>
                        <span className="a3-hint" style={{ margin: 0 }}>
                          已从上游读取 {upstream.truncatedFromTotal ?? upstream.total} 个型号，其中 {unimportedCount} 个尚未登记。
                        </span>
                      </>
                    )}
                  </>
                ) : null}
              </div>

              {!batchMode ? (
                <>
                  <label className="a3-field">
                    <span>显示名称（可选）</span>
                    <input
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={displayName}
                      disabled={saving || phase === 'unknown'}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder={selectedModelId || '例如 GPT-5.7 Preview'}
                    />
                  </label>
                  <label className="a3-field">
                    <span>调用协议</span>
                    <select
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={protocol}
                      disabled={saving || phase === 'unknown'}
                      onChange={(e) => setProtocol(e.target.value as 'inherit' | 'openai' | 'claude')}
                    >
                      <option value="inherit">继承供应方</option>
                      <option value="openai">OpenAI 兼容</option>
                      <option value="claude">Anthropic Messages</option>
                    </select>
                  </label>
                  <div className="a3-field is-full">
                    <span>用途</span>
                    <div className="a3-chips">
                      {MODEL_PURPOSES.map((u) => (
                        <button
                          key={u.code}
                          type="button"
                          className="a3-chip"
                          aria-pressed={purposes.has(u.code)}
                          title={u.description}
                          disabled={saving || phase === 'unknown'}
                          onClick={() => togglePurpose(u.code)}
                        >
                          {u.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {purposes.has('generation') ? (
                    <>
                      <label className="a3-field">
                        <span>生图尺寸控制方式</span>
                        <select
                          className="a3-input"
                          style={DRAWER_INPUT_STYLE}
                          value={sizeMode}
                          disabled={saving || phase === 'unknown'}
                          onChange={(e) => setSizeMode(e.target.value as ImageSizeControlMode)}
                        >
                          {IMAGE_SIZE_CONTROL_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                      </label>
                      {usesImageSizeField(sizeMode) ? (
                        <label className="a3-field">
                          <span>上游字段格式</span>
                          <select
                            className="a3-input"
                            style={DRAWER_INPUT_STYLE}
                            value={sizeField}
                            disabled={saving || phase === 'unknown'}
                            onChange={(e) => setSizeField(e.target.value as ImageSizeFieldFormat)}
                          >
                            {IMAGE_SIZE_FIELD_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                    </>
                  ) : null}
                </>
              ) : null}
            </div>
          </Sec>

          <Sec title="价格 · 每百万 tokens" action={<span className="a3-t3 a3-small">可稍后补充</span>}>
            <div className="a3-form">
              <label className="a3-field">
                <span>输入</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  value={inputPrice}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setInputPrice(e.target.value)}
                  placeholder="$ 0.00"
                  inputMode="decimal"
                />
              </label>
              <label className="a3-field">
                <span>输出</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  value={outputPrice}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setOutputPrice(e.target.value)}
                  placeholder="$ 0.00"
                  inputMode="decimal"
                />
              </label>
              <label className="a3-field">
                <span>币种</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={currency}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setCurrency(e.target.value as 'USD' | 'CNY')}
                >
                  <option value="USD">USD</option>
                  <option value="CNY">CNY</option>
                </select>
              </label>
              <label className="a3-field">
                <span>每次调用（按次计费才填）</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  value={perCallPrice}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setPerCallPrice(e.target.value)}
                  placeholder="不按次计费"
                  inputMode="decimal"
                />
              </label>
            </div>
          </Sec>

          <Sec title="更多设置">
            <dl className="a3-kv">
              <dt>版本方式</dt>
              <dd>稳定标识，支持后续升级</dd>
              <dt>模型专属密钥</dt>
              <dd className="a3-t2">默认继承供应方密钥（登记后可在详情配置专属密钥）</dd>
              <dt>允许的调用方</dt>
              <dd className="a3-t2">按公开模型授权规则生效</dd>
              <dt>同时发布公开模型</dt>
              <dd>
                <Tag>是</Tag>
                <span className="a3-gap" />
                <span className="a3-mono a3-t2">
                  {batchMode ? `批量 ${batchPickedItems.length} 个型号` : (selectedModelId || '—')}
                </span>
              </dd>
            </dl>
          </Sec>
        </>
      ) : (
        <>
          <Sec>
            <div className="a3-form">
              <label className="a3-field is-full">
                <span>上游模型标识</span>
                <input
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={customModelName}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setCustomModelName(e.target.value)}
                  placeholder="例如 my-finetune-v2"
                />
              </label>
              <label className="a3-field">
                <span>显示名称（可选）</span>
                <input
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={displayName}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="例如 业务微调模型 v2"
                />
              </label>
              <label className="a3-field">
                <span>供应方</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={platformId}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setPlatformId(e.target.value)}
                >
                  {ownedPlatforms.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </label>
              <label className="a3-field">
                <span>调用协议</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={protocol}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setProtocol(e.target.value as 'inherit' | 'openai' | 'claude')}
                >
                  <option value="inherit">继承供应方</option>
                  <option value="openai">OpenAI 兼容</option>
                  <option value="claude">Anthropic Messages</option>
                </select>
              </label>
              <label className="a3-field">
                <span>模型专属密钥（可选）</span>
                <input
                  className="a3-input"
                  style={DRAWER_KEY_INPUT_STYLE}
                  type="password"
                  autoComplete="new-password"
                  value={ownApiKey}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setOwnApiKey(e.target.value)}
                  placeholder="留空则走下方所选额度口袋组"
                />
              </label>
              <label className="a3-field is-full">
                <span>绑定额度口袋组（1主力 / 2超限 / 3兜底）</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  aria-label="绑定额度口袋组"
                  value={pocketGroupId}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setPocketGroupId(e.target.value)}
                >
                  <option value="">
                    自动继承该供应方默认口袋组{pocketGroups.find((g) => g.isDefault) ? `（${pocketGroups.find((g) => g.isDefault)?.name}）` : ''}
                  </option>
                  {pocketGroups.map((pg) => (
                    <option key={pg.id} value={pg.id}>
                      {pg.name}{pg.isDefault ? '（默认组）' : ''} · {pg.pockets.length} 个额度口袋
                    </option>
                  ))}
                </select>
              </label>
              {targetPools.length > 0 ? (
                <div className="a3-field is-full">
                  <span>保存后一键加入已有扁平模型池（可多选，可选）</span>
                  <div className="a3-models-picklist" style={{ maxHeight: 140 }}>
                    {targetPools
                      .filter((p) => purposes.has(p.modelType) || (purposes.has('chat') && p.modelType === 'chat'))
                      .slice(0, 30)
                      .map((p) => {
                        const checked = joinPoolIds.has(p.id);
                        return (
                          <label key={p.id} className="a3-models-pickrow">
                            <input
                              type="checkbox"
                              className="a3-cb"
                              disabled={saving || phase === 'unknown'}
                              checked={checked}
                              onChange={() => setJoinPoolIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(p.id)) next.delete(p.id);
                                else next.add(p.id);
                                return next;
                              })}
                            />
                            <span className="a3-grow">
                              <strong style={{ fontWeight: 600 }}>{p.name}</strong> · <span className="a3-mono a3-t2">{p.publicId}</span>
                            </span>
                            <Tag>{p.offerings.length} 上游</Tag>
                          </label>
                        );
                      })}
                  </div>
                </div>
              ) : null}
              <div className="a3-field is-full">
                <span>用途（至少选一项）</span>
                <div className="a3-chips">
                  {MODEL_PURPOSES.map((u) => (
                    <button
                      key={u.code}
                      type="button"
                      className="a3-chip"
                      aria-pressed={purposes.has(u.code)}
                      title={u.description}
                      disabled={saving || phase === 'unknown'}
                      onClick={() => togglePurpose(u.code)}
                    >
                      {u.label}
                    </button>
                  ))}
                </div>
              </div>
              {purposes.has('generation') ? (
                <>
                  <label className="a3-field">
                    <span>生图尺寸控制方式</span>
                    <select
                      className="a3-input"
                      style={DRAWER_INPUT_STYLE}
                      value={sizeMode}
                      disabled={saving || phase === 'unknown'}
                      onChange={(e) => setSizeMode(e.target.value as ImageSizeControlMode)}
                    >
                      {IMAGE_SIZE_CONTROL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </label>
                  {usesImageSizeField(sizeMode) ? (
                    <label className="a3-field">
                      <span>上游字段格式</span>
                      <select
                        className="a3-input"
                        style={DRAWER_INPUT_STYLE}
                        value={sizeField}
                        disabled={saving || phase === 'unknown'}
                        onChange={(e) => setSizeField(e.target.value as ImageSizeFieldFormat)}
                      >
                        {IMAGE_SIZE_FIELD_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                </>
              ) : null}
              <label className="a3-field is-full">
                <span>备注（可选）</span>
                <input
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={remark}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setRemark(e.target.value)}
                  placeholder="用途、负责人或上线背景"
                />
              </label>
            </div>
          </Sec>

          <Sec title="价格 · 每百万 tokens" action={<span className="a3-t3 a3-small">可稍后补充</span>}>
            <div className="a3-form">
              <label className="a3-field">
                <span>输入</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  value={inputPrice}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setInputPrice(e.target.value)}
                  placeholder="$ 0.00"
                  inputMode="decimal"
                />
              </label>
              <label className="a3-field">
                <span>输出</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  value={outputPrice}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setOutputPrice(e.target.value)}
                  placeholder="$ 0.00"
                  inputMode="decimal"
                />
              </label>
              <label className="a3-field">
                <span>币种</span>
                <select
                  className="a3-input"
                  style={DRAWER_INPUT_STYLE}
                  value={currency}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setCurrency(e.target.value as 'USD' | 'CNY')}
                >
                  <option value="USD">USD</option>
                  <option value="CNY">CNY</option>
                </select>
              </label>
              <label className="a3-field">
                <span>每次调用（按次计费才填）</span>
                <input
                  className="a3-input a3-num"
                  style={DRAWER_INPUT_STYLE}
                  value={perCallPrice}
                  disabled={saving || phase === 'unknown'}
                  onChange={(e) => setPerCallPrice(e.target.value)}
                  placeholder="不按次计费"
                  inputMode="decimal"
                />
              </label>
            </div>
          </Sec>
        </>
      )}

      {submitError ? (
        <Sec>
          <DrawerBanner tone={phase === 'unknown' ? 'warn' : 'err'}>{submitError}</DrawerBanner>
        </Sec>
      ) : null}
    </Drawer>
  );
}

// ── 3. 底部批量条对应的三个批量维护抽屉（F3、F6，A-18、A-22） ──────────────

export function BulkPricingDrawer({
  rows,
  onClose,
  onDone,
}: {
  rows: ModelRow[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [inputPrice, setInputPrice] = useState('');
  const [outputPrice, setOutputPrice] = useState('');
  const [cachedInput, setCachedInput] = useState('');
  const [perCall, setPerCall] = useState('');
  const [onlyUnpriced, setOnlyUnpriced] = useState(true);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lockRef = useRef(false);

  const targets = useMemo(
    () => rows.filter((r) => !onlyUnpriced || r.unpriced),
    [rows, onlyUnpriced],
  );

  const inVal = optionalNumber(inputPrice);
  const outVal = optionalNumber(outputPrice);
  const cacheVal = optionalNumber(cachedInput);
  const callVal = optionalNumber(perCall);
  const hasPrice = inVal !== undefined || outVal !== undefined || cacheVal !== undefined || callVal !== undefined;

  async function submit() {
    if (lockRef.current || !hasPrice || targets.length === 0) return;
    lockRef.current = true;
    setSaving(true);
    setError(null);
    setProgress({ done: 0, total: targets.length });
    let ok = 0;
    const failed: string[] = [];
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      try {
        const res = await updateModel(target.model.id, {
          inputPricePerMillion: inVal,
          outputPricePerMillion: outVal,
          cachedInputPricePerMillion: cacheVal,
          pricePerCall: callVal,
          priceCurrency: 'USD',
        });
        if (res.success) ok += 1;
        else failed.push(`${target.model.modelName}（${res.error?.message || '失败'}）`);
      } catch {
        failed.push(`${target.model.modelName}（请求中断）`);
      }
      setProgress({ done: i + 1, total: targets.length });
    }
    lockRef.current = false;
    setSaving(false);
    if (failed.length > 0 && ok === 0) {
      setError(`补价没有成功：${failed.slice(0, 3).join('、')}`);
      return;
    }
    onDone(`已为 ${ok} 个型号补充 USD 价格${failed.length ? `，${failed.length} 个未成功` : ''}`);
  }

  return (
    <Drawer
      title="批量补价"
      idline={<span className="a3-t2 a3-small">已选 {rows.length} 个型号 · 本次将更新 {targets.length} 个</span>}
      onClose={() => { if (!saving) onClose(); }}
      testid="bulk-price-drawer"
      footer={(
        <>
          <span className="a3-t3 a3-small">
            {progress && saving ? `正在保存 ${progress.done} / ${progress.total}…` : '统一按 USD 写入物理模型档案价'}
          </span>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={saving} onClick={onClose}>取消</button>
          <button
            type="button"
            className="a3-btn is-primary"
            disabled={saving || !hasPrice || targets.length === 0}
            onClick={() => void submit()}
          >
            {saving ? '正在保存…' : `保存价格（${targets.length}）`}
          </button>
        </>
      )}
    >
      <Sec title="价格 · 每百万 tokens · USD">
        <div className="a3-form">
          <label className="a3-field">
            <span>输入</span>
            <input className="a3-input a3-num" style={DRAWER_INPUT_STYLE} value={inputPrice} disabled={saving} onChange={(e) => setInputPrice(e.target.value)} placeholder="$ 0.00" inputMode="decimal" />
          </label>
          <label className="a3-field">
            <span>输出</span>
            <input className="a3-input a3-num" style={DRAWER_INPUT_STYLE} value={outputPrice} disabled={saving} onChange={(e) => setOutputPrice(e.target.value)} placeholder="$ 0.00" inputMode="decimal" />
          </label>
          <label className="a3-field">
            <span>缓存读取（可选）</span>
            <input className="a3-input a3-num" style={DRAWER_INPUT_STYLE} value={cachedInput} disabled={saving} onChange={(e) => setCachedInput(e.target.value)} placeholder="留空按输入全价" inputMode="decimal" />
          </label>
          <label className="a3-field">
            <span>每次调用（按次计费才填）</span>
            <input className="a3-input a3-num" style={DRAWER_INPUT_STYLE} value={perCall} disabled={saving} onChange={(e) => setPerCall(e.target.value)} placeholder="不按次计费" inputMode="decimal" />
          </label>
          <div className="a3-field is-full">
            <label className="a3-models-checkline">
              <input type="checkbox" checked={onlyUnpriced} disabled={saving} onChange={(e) => setOnlyUnpriced(e.target.checked)} />
              只补充尚未定价的型号（不覆盖已有价格）
            </label>
          </div>
        </div>
        {error ? <DrawerBanner tone="err">{error}</DrawerBanner> : null}
      </Sec>
      <Sec title="适用型号">
        <div className="a3-chips">
          {targets.slice(0, 20).map((r) => (
            <span key={r.model.id} className="a3-tag a3-mono">{r.model.modelName}</span>
          ))}
          {targets.length > 20 ? <span className="a3-t3 a3-small">+{targets.length - 20} 个</span> : null}
          {targets.length === 0 ? <span className="a3-t3 a3-small">所选型号都已配置价格，取消上方勾选可统一覆盖。</span> : null}
        </div>
      </Sec>
    </Drawer>
  );
}

export function BulkCapabilitiesDrawer({
  rows,
  capabilityTemplates,
  onClose,
  onDone,
}: {
  rows: ModelRow[];
  capabilityTemplates: ParameterCapabilityTemplateItem[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [selectedPurposes, setSelectedPurposes] = useState<Set<string>>(new Set());
  const [capText, setCapText] = useState('');
  const [onlyMissing, setOnlyMissing] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lockRef = useRef(false);

  const gwRows = useMemo(() => rows.filter((r) => !r.pending), [rows]);
  const pendingCount = rows.length - gwRows.length;

  function applyTemplate(key: string) {
    const tpl = capabilityTemplates.find((item) => item.key === key);
    if (!tpl) return;
    setCapText((prev) => mergeCapabilityText(prev, tpl.capabilities.join(', ')));
  }

  const combinedCapabilities = useMemo(() => {
    const map = new Map<string, ModelCapability>();
    for (const code of selectedPurposes) {
      map.set(code.toLowerCase(), { type: code, source: 'user', value: true });
    }
    for (const parsed of parseCapabilities(capText)) {
      map.set(parsed.type.toLowerCase(), parsed);
    }
    return Array.from(map.values());
  }, [selectedPurposes, capText]);

  async function submit() {
    if (lockRef.current || gwRows.length === 0 || combinedCapabilities.length === 0) return;
    lockRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const res = await bulkUpdateModelCapabilities({
        modelIds: gwRows.map((r) => r.model.id),
        onlyMissing,
        capabilities: combinedCapabilities,
      });
      if (!res.success) {
        setError(res.error?.message || '批量维护能力没有成功');
        return;
      }
      onDone(`能力批量维护完成：匹配 ${res.data.matchedCount} 个，更新 ${res.data.modifiedCount} 个，跳过 ${res.data.skippedCount} 个`);
    } catch {
      setError('批量维护能力请求中断，请刷新核对');
    } finally {
      lockRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Drawer
      title="批量维护能力"
      idline={<span className="a3-t2 a3-small">已选 {rows.length} 个型号{pendingCount > 0 ? `（${pendingCount} 个待导入型号需先导入平台）` : ''}</span>}
      onClose={() => { if (!saving) onClose(); }}
      testid="bulk-caps-drawer"
      footer={(
        <>
          <span className="a3-t3 a3-small">只作用于已选中的网关型号</span>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={saving} onClick={onClose}>取消</button>
          <button
            type="button"
            className="a3-btn is-primary"
            disabled={saving || gwRows.length === 0 || combinedCapabilities.length === 0}
            onClick={() => void submit()}
          >
            {saving ? '正在保存…' : `应用到 ${gwRows.length} 个型号`}
          </button>
        </>
      )}
    >
      <Sec title="常用用途">
        <div className="a3-chips">
          {MODEL_PURPOSES.map((p) => (
            <button
              key={p.code}
              type="button"
              className="a3-chip"
              aria-pressed={selectedPurposes.has(p.code)}
              title={p.description}
              disabled={saving}
              onClick={() => setSelectedPurposes((prev) => {
                const next = new Set(prev);
                if (next.has(p.code)) next.delete(p.code);
                else next.add(p.code);
                return next;
              })}
            >
              {p.label}
            </button>
          ))}
        </div>
      </Sec>

      <Sec title="参数能力模板与表达式">
        <div className="a3-form">
          {capabilityTemplates.length > 0 ? (
            <label className="a3-field is-full">
              <span>参数能力模板</span>
              <select
                className="a3-input"
                style={DRAWER_INPUT_STYLE}
                aria-label="参数能力模板"
                value=""
                disabled={saving}
                onChange={(e) => applyTemplate(e.target.value)}
              >
                <option value="">选择模板填充参数能力</option>
                {capabilityTemplates.map((tpl) => (
                  <option key={tpl.key} value={tpl.key}>{tpl.label}</option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="a3-field is-full">
            <span>能力表达式（如 vision, function_calling=false）</span>
            <input
              className="a3-input"
              style={DRAWER_INPUT_STYLE}
              value={capText}
              disabled={saving}
              onChange={(e) => setCapText(e.target.value)}
              placeholder="vision, function_calling=false"
            />
          </label>
          <div className="a3-field is-full">
            <label className="a3-models-checkline">
              <input type="checkbox" checked={onlyMissing} disabled={saving} onChange={(e) => setOnlyMissing(e.target.checked)} />
              只补缺失（已存在同名能力时不覆盖）
            </label>
          </div>
        </div>
        {error ? <DrawerBanner tone="err">{error}</DrawerBanner> : null}
      </Sec>
    </Drawer>
  );
}

export function BulkKeyDrawer({
  rows,
  onClose,
  onDone,
}: {
  rows: ModelRow[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [apiKey, setApiKey] = useState('');
  const [onlyMissing, setOnlyMissing] = useState(true);
  const [confirmed, setConfirmed] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'saving' | 'unknown'>('idle');
  const [error, setError] = useState<string | null>(null);
  const lockRef = useRef(false);

  const gwRows = useMemo(() => rows.filter((r) => !r.pending), [rows]);
  const pendingCount = rows.length - gwRows.length;
  const saving = phase === 'saving';

  async function submit() {
    const trimmed = apiKey.trim();
    if (lockRef.current || !trimmed || !confirmed || gwRows.length === 0 || phase === 'unknown') return;
    lockRef.current = true;
    setPhase('saving');
    setError(null);
    try {
      const res = await bulkRotateApiKeys({
        objectType: 'model',
        ids: gwRows.map((r) => r.model.id),
        apiKey: trimmed,
        onlyMissing,
      });
      setApiKey('');
      if (!res.success) {
        if (mutationOutcomeUnknown(res.error?.code, ['INVALID_INPUT', 'NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED', 'API_KEY_CRYPTO_NOT_READY'])) {
          setPhase('unknown');
          setError('批量轮换结果未确认，新密钥可能已写入部分型号；请关闭并刷新核对密钥指纹，勿重复提交。');
          return;
        }
        lockRef.current = false;
        setPhase('idle');
        setError(res.error?.message || '批量轮换密钥没有成功');
        return;
      }
      onDone(`批量密钥维护完成：匹配 ${res.data.matchedCount} 个，更新 ${res.data.modifiedCount} 个，跳过 ${res.data.skippedCount} 个`);
    } catch {
      setApiKey('');
      setPhase('unknown');
      setError('批量轮换请求中断，结果未确认；请关闭并刷新核对密钥指纹。');
    }
  }

  return (
    <Drawer
      title="批量维护模型密钥"
      idline={<span className="a3-t2 a3-small">已选 {rows.length} 个型号{pendingCount > 0 ? `（${pendingCount} 个待导入型号将跳过）` : ''}</span>}
      onClose={() => { if (!saving) onClose(); }}
      testid="bulk-key-drawer"
      footer={(
        <>
          <span className="a3-t3 a3-small">明文只在本次保存请求发送，不留存浏览器</span>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={saving} onClick={onClose}>
            {phase === 'unknown' ? '关闭并核对' : '取消'}
          </button>
          <button
            type="button"
            className="a3-btn is-primary"
            disabled={saving || phase === 'unknown' || !apiKey.trim() || !confirmed || gwRows.length === 0}
            onClick={() => void submit()}
          >
            {saving ? '正在更新…' : `更新 ${gwRows.length} 个型号密钥`}
          </button>
        </>
      )}
    >
      <Sec title="新的专属通讯密钥">
        <div className="a3-form">
          <label className="a3-field is-full">
            <span>通讯密钥</span>
            <input
              className="a3-input"
              style={DRAWER_KEY_INPUT_STYLE}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={apiKey}
              disabled={saving || phase === 'unknown'}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="粘贴要写入所选型号的专属密钥"
            />
          </label>
          <div className="a3-field is-full">
            <label className="a3-models-checkline">
              <input type="checkbox" checked={onlyMissing} disabled={saving || phase === 'unknown'} onChange={(e) => setOnlyMissing(e.target.checked)} />
              只补尚未配置专属密钥的型号（不覆盖已有专属密钥）
            </label>
          </div>
          <div className="a3-field is-full">
            <label className="a3-models-checkline">
              <input type="checkbox" checked={confirmed} disabled={saving || phase === 'unknown'} onChange={(e) => setConfirmed(e.target.checked)} />
              确认将专属密钥应用到上述已选的 {gwRows.length} 个网关型号
            </label>
          </div>
        </div>
        <p className="a3-hint">若是为整个供应方轮换共享密钥并自动做四步验证与抽样测试，请到「供应方」页替换供应方密钥。</p>
        {error ? <DrawerBanner tone={phase === 'unknown' ? 'warn' : 'err'}>{error}</DrawerBanner> : null}
      </Sec>
    </Drawer>
  );
}
