/*
  供应方页配套功能抽屉（添加供应方、网络诊断、出口线路设置、删除供应方）。
  视觉规则遵循 A3：只用 theme.css 七档字阶与令牌，字重 400 / 600，写操作带单次锁。
*/
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { Activity, AlertTriangle, Download, Globe, KeyRound, Layers, Loader2, Pencil, Power, RotateCw, Server, ShieldCheck, Trash2, X } from 'lucide-react';
import { bulkRotateApiKeys, createPlatform, deletePlatform, listRotationTests, testUpstreamNetwork, updatePlatform } from '@/lib/api';
import type {
  CreatePlatformRequest,
  PlatformDeleteBlockers,
  PlatformItem,
  ProviderPresetItem,
  UpstreamNetworkTestResult,
  UpstreamProxyDraft,
} from '@/lib/types';
import type { KeyHistoryEntry, KeyStatus, KeyVerification, RotationTest, VerificationSchedule, VerifyState } from '@/lib/keyLoopTypes';
import { GlobalUpstreamProxyControl, ProxyFields, popoverHeadingStyle, proxyDraft } from '@/components/UpstreamProxySettings';
import { ProviderPresetPicker, keyPrefixWarning } from '@/components/ProviderSetup';
import { Button } from '@/components/ui';
import { useDialogs } from '@/components/ConfirmDialog';
import { useToolbarPopover } from '@/lib/toolbarPopover';
import { Dot, Drawer, Menu, Sec, Tag, fmtWhen } from './kit';
import { keyPrimaryLabel } from './KeyFlow';

const DRAWER_INPUT_STYLE: CSSProperties = {
  minHeight: 'var(--control-h)',
  height: 'var(--control-h)',
};

export function ProviderCreateDrawer({
  presets,
  onClose,
  onCreated,
}: {
  presets: ProviderPresetItem[];
  onClose: () => void;
  onCreated: (created: PlatformItem) => void;
}) {
  const [preset, setPreset] = useState<ProviderPresetItem | null>(null);
  const [draft, setDraft] = useState<CreatePlatformRequest>({
    name: '',
    platformType: 'openai',
    apiUrl: '',
    apiKey: '',
    maxConcurrency: 20,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lock = useRef(false);

  function applyPreset(next: ProviderPresetItem | null) {
    const switching = (next?.key ?? null) !== (preset?.key ?? null);
    setPreset(next);
    setError(null);
    setDraft((v) =>
      next
        ? {
            ...v,
            name: next.name,
            platformType: next.platformType,
            apiUrl: next.apiUrl,
            providerId: next.providerId || undefined,
            maxConcurrency: next.maxConcurrency,
            apiKey: switching ? next.keylessPlaceholder || '' : v.apiKey,
          }
        : { ...v, name: '', apiUrl: '', providerId: undefined, apiKey: switching ? '' : v.apiKey },
    );
  }

  const keyRequired = !preset || preset.keyConsoleUrl !== '' || !preset.keylessPlaceholder;
  const canSubmit = !busy && draft.name.trim() !== '' && draft.apiUrl.trim() !== '' && (!keyRequired || draft.apiKey.trim() !== '');

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (lock.current || !canSubmit) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await createPlatform({
        ...draft,
        name: draft.name.trim(),
        apiUrl: draft.apiUrl.trim(),
        apiKey: draft.apiKey.trim(),
        providerId: draft.providerId?.trim() || undefined,
        remark: draft.remark?.trim() || undefined,
      });
      if (!res.success) {
        setDraft((v) => ({ ...v, apiKey: '' }));
        setError(res.error?.message || '添加供应方没有成功，请核对配置后重试。');
        lock.current = false;
        setBusy(false);
        return;
      }
      setDraft((v) => ({ ...v, apiKey: '' }));
      onCreated(res.data);
    } catch {
      setDraft((v) => ({ ...v, apiKey: '' }));
      setError('请求中断，未能确认供应方是否已创建；请关闭抽屉并刷新列表核对，不要重复提交。');
      setBusy(false);
    }
  }

  const prefixWarn = keyPrefixWarning(preset, draft.apiKey);

  return (
    <Drawer
      title="添加供应方"
      idline={<span className="a3-t2 a3-small">选择常见供应方自动带出地址与协议，保存后立即测试连接</span>}
      onClose={() => { if (!busy) onClose(); }}
      testid="create-provider-drawer"
      wide
      footer={
        <>
          <span className="a3-t3 a3-small">完整密钥加密落库，页面只显示头尾指纹</span>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="a3-btn is-primary" data-a3="create-submit" disabled={!canSubmit} aria-busy={busy} onClick={() => void submit()}>
            {busy ? <><Loader2 className="a3-ic-sm a3-kf-spin" />正在保存…</> : '保存并测试连接'}
          </button>
        </>
      }
    >
      <Sec title="选择供应方预设">
        <ProviderPresetPicker presets={presets} selectedKey={preset?.key ?? null} onSelect={applyPreset} />
      </Sec>

      <form onSubmit={(e) => void submit(e)}>
        <Sec
          title={preset ? `${preset.name} 通讯密钥` : '通讯密钥'}
          action={
            preset?.keyConsoleUrl ? (
              <a className="a3-link is-accent a3-small" href={preset.keyConsoleUrl} target="_blank" rel="noreferrer noopener">
                去上游控制台获取密钥
              </a>
            ) : null
          }
        >
          <input
            className="a3-input a3-kf-input"
            type="password"
            autoComplete="new-password"
            aria-label="供应方通讯密钥"
            value={draft.apiKey}
            onChange={(e) => setDraft((v) => ({ ...v, apiKey: e.target.value }))}
            placeholder={preset?.keyPrefixHint ? `以 ${preset.keyPrefixHint} 开头` : '粘贴供应方通讯密钥'}
          />
          {preset?.keylessPlaceholder ? (
            <p className="a3-hint">该本地上游默认免校验密钥，已自动填入占位值「{preset.keylessPlaceholder}」；若开启了鉴权请改为真实密钥。</p>
          ) : (
            <p className="a3-hint">填写供应方上游密钥；调用网关本身使用的是 gwk_ 接入密钥。</p>
          )}
          {prefixWarn ? <p className="a3-hint a3-warn">{prefixWarn}</p> : null}
        </Sec>

        <Sec title="连接配置">
          <div className="a3-form">
            <label className="a3-field">
              <span>名称</span>
              <input
                className="a3-input"
                style={DRAWER_INPUT_STYLE}
                required
                aria-label="新建供应方名称"
                value={draft.name}
                onChange={(e) => setDraft((v) => ({ ...v, name: e.target.value }))}
                placeholder="例如：OpenAI 主账号"
              />
            </label>
            <label className="a3-field">
              <span>接口类型</span>
              <select
                className="a3-input"
                style={DRAWER_INPUT_STYLE}
                aria-label="新建接口类型"
                value={draft.platformType}
                onChange={(e) => setDraft((v) => ({ ...v, platformType: e.target.value as CreatePlatformRequest['platformType'] }))}
              >
                <option value="openai">OpenAI 兼容</option>
                <option value="claude">Claude 兼容</option>
              </select>
            </label>
            <label className="a3-field is-full">
              <span>API 地址</span>
              <input
                className="a3-input a3-mono-main"
                style={DRAWER_INPUT_STYLE}
                required
                type="url"
                aria-label="新建 API 地址"
                value={draft.apiUrl}
                onChange={(e) => setDraft((v) => ({ ...v, apiUrl: e.target.value }))}
                placeholder="https://api.openai.com/v1"
              />
            </label>
            <label className="a3-field">
              <span>最大并发</span>
              <input
                className="a3-input a3-num"
                style={DRAWER_INPUT_STYLE}
                required
                type="number"
                min={1}
                max={10000}
                aria-label="新建最大并发"
                value={draft.maxConcurrency ?? 20}
                onChange={(e) => setDraft((v) => ({ ...v, maxConcurrency: Number(e.target.value) }))}
              />
            </label>
            <label className="a3-field">
              <span>供应方标识（可选）</span>
              <input
                className="a3-input"
                style={DRAWER_INPUT_STYLE}
                aria-label="新建供应方标识"
                value={draft.providerId || ''}
                onChange={(e) => setDraft((v) => ({ ...v, providerId: e.target.value }))}
                placeholder="用于费用或日志归类"
              />
            </label>
            <label className="a3-field is-full">
              <span>备注（可选）</span>
              <input
                className="a3-input"
                style={DRAWER_INPUT_STYLE}
                aria-label="新建备注"
                value={draft.remark || ''}
                onChange={(e) => setDraft((v) => ({ ...v, remark: e.target.value }))}
                placeholder="说明账号归属或用途"
              />
            </label>
          </div>
          <div style={{ marginTop: 12 }}>
            <ProxyFields value={draft.proxy ?? { mode: 'inherit' }} onChange={(proxy) => setDraft((v) => ({ ...v, proxy }))} />
          </div>
        </Sec>

        {error ? (
          <Sec>
            <div className="a3-kf-banner is-err" role="alert">
              <AlertTriangle className="a3-ic" />
              <span className="a3-grow">{error}</span>
            </div>
          </Sec>
        ) : null}
      </form>
    </Drawer>
  );
}

type DiagEntry = { busy: boolean; result: UpstreamNetworkTestResult | null; error: string | null };

export function ProviderNetworkDiagDrawer({
  providers,
  onClose,
}: {
  providers: PlatformItem[];
  onClose: () => void;
}) {
  const [states, setStates] = useState<Record<string, DiagEntry>>({});
  const [runningAll, setRunningAll] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  async function probeOne(p: PlatformItem) {
    setStates((s) => ({ ...s, [p.id]: { busy: true, result: s[p.id]?.result ?? null, error: null } }));
    try {
      const res = await testUpstreamNetwork('platform', p.id);
      if (!alive.current) return;
      if (res.success) setStates((s) => ({ ...s, [p.id]: { busy: false, result: res.data, error: null } }));
      else setStates((s) => ({ ...s, [p.id]: { busy: false, result: null, error: res.error?.message || '采样未成功' } }));
    } catch {
      if (alive.current) setStates((s) => ({ ...s, [p.id]: { busy: false, result: null, error: '连接测试中断' } }));
    }
  }

  async function probeAll() {
    if (runningAll) return;
    setRunningAll(true);
    const targets = providers.filter((p) => p.enabled && p.authority === 'llm_gateway' && p.apiUrl);
    for (const p of targets) {
      if (!alive.current) break;
      await probeOne(p);
    }
    if (alive.current) setRunningAll(false);
  }

  return (
    <Drawer
      title="网络诊断"
      idline={<span className="a3-t2 a3-small">只建立连接采样（每次 3 个样本），不发起模型推理、不产生费用</span>}
      onClose={onClose}
      testid="netdiag-drawer"
      wide
      footer={
        <>
          <button type="button" className="a3-btn" disabled={runningAll} onClick={() => void probeAll()}>
            <RotateCw className="a3-ic-sm" />
            {runningAll ? '正在逐个采样…' : '检测全部启用供应方'}
          </button>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" onClick={onClose}>完成</button>
        </>
      }
    >
      <Sec title={`供应方连接质量 · ${providers.length}`}>
        {providers.length === 0 ? (
          <p className="a3-hint" style={{ margin: 0 }}>当前还没有供应方配置。</p>
        ) : (
          providers.map((p) => {
            const st = states[p.id];
            const canTest = p.authority === 'llm_gateway' && !!p.apiUrl;
            return (
              <div className="a3-line-item" key={p.id}>
                {!p.enabled ? (
                  <Dot tone="off" />
                ) : st?.error ? (
                  <Dot tone="err" />
                ) : st?.result && st.result.successCount < st.result.sampleCount ? (
                  <Dot tone="warn" />
                ) : (
                  <Dot tone="off" />
                )}
                <span className="a3-grow">
                  <span>{p.name}</span>
                  <span className="a3-gap" />
                  <span className="a3-mono a3-t3">{p.apiUrl || '无地址'}</span>
                </span>
                {st?.busy ? (
                  <span className="a3-t3 a3-small">采样中…</span>
                ) : st?.error ? (
                  <span className="a3-err a3-small">{st.error}</span>
                ) : st?.result ? (
                  <span className={`a3-small a3-num ${st.result.successCount < st.result.sampleCount ? 'a3-err' : 'a3-t2'}`}>
                    {st.result.successCount}/{st.result.sampleCount} · {st.result.averageMs ?? '—'} ms · {st.result.route}
                  </span>
                ) : !canTest ? (
                  <Tag tone="warn">{p.authority !== 'llm_gateway' ? '待认领' : '缺地址'}</Tag>
                ) : null}
                {canTest ? (
                  <button type="button" className="a3-btn is-ghost" disabled={st?.busy} onClick={() => void probeOne(p)}>
                    <Globe className="a3-ic-sm" />采样
                  </button>
                ) : null}
              </div>
            );
          })
        )}
      </Sec>
    </Drawer>
  );
}

export function ProviderProxyDrawer({
  provider,
  onClose,
  onSaved,
}: {
  provider: PlatformItem;
  onClose: () => void;
  onSaved: (updated: PlatformItem) => void;
}) {
  const [draft, setDraft] = useState<UpstreamProxyDraft>(() => proxyDraft(provider.proxy));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lock = useRef(false);

  async function save() {
    if (lock.current || busy) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await updatePlatform(provider.id, { proxy: draft });
      if (res.success) {
        onSaved(res.data);
        return;
      }
      setError(res.error?.message || '保存连接方式没有成功，请稍后重试。');
    } catch {
      setError('保存请求未完成，请检查网络后重试。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <Drawer
      title="出口线路设置"
      idline={<span className="a3-t2 a3-small">{provider.name}</span>}
      onClose={() => { if (!busy) onClose(); }}
      testid="proxy-drawer"
      footer={
        <>
          <span className="a3-t3 a3-small">只更新本供应方出口代理，不影响密钥与其他字段</span>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="a3-btn is-primary" disabled={busy} onClick={() => void save()}>
            {busy ? '正在保存…' : '保存连接方式'}
          </button>
        </>
      }
    >
      <Sec>
        <ProxyFields value={draft} onChange={setDraft} stored={provider.proxy} />
        {error ? (
          <div style={{ marginTop: 10 }} className="a3-kf-banner is-err" role="alert">
            <AlertTriangle className="a3-ic" />
            <span className="a3-grow">{error}</span>
          </div>
        ) : null}
      </Sec>
    </Drawer>
  );
}

export function ProviderDeleteDrawer({
  provider,
  onClose,
  onDeleted,
}: {
  provider: PlatformItem;
  onClose: () => void;
  onDeleted: (deletedId: string) => void;
}) {
  const [typed, setTyped] = useState('');
  const [cleanupUnusedModels, setCleanupUnusedModels] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockers, setBlockers] = useState<PlatformDeleteBlockers | null>(null);
  const lock = useRef(false);

  const exactMatch = typed.trim() === provider.name;

  async function confirmDelete() {
    if (lock.current || !exactMatch || busy) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    setBlockers(null);
    try {
      const res = await deletePlatform(provider.id, cleanupUnusedModels);
      if (res.success) {
        onDeleted(provider.id);
        return;
      }
      if (res.error?.code === 'PLATFORM_IN_USE') {
        setBlockers(res.data ?? null);
        setError(`「${provider.name}」仍被公开模型线路或型号引用，暂时不能删除。`);
      } else {
        setError(res.error?.message || '删除没有成功，请稍后重试。');
      }
    } catch {
      setError('删除请求未完成，请刷新列表确认是否已删除。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <Drawer
      title={`删除供应方 · ${provider.name}`}
      idline={<span className="a3-mono">{provider.apiUrl || '无地址'}</span>}
      onClose={() => { if (!busy) onClose(); }}
      testid="delete-provider-drawer"
      footer={
        <>
          <span className="a3-t3 a3-small">删除不可撤销</span>
          <span className="a3-sp" />
          <button type="button" className="a3-btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="a3-btn is-danger" data-a3="confirm-delete-provider" disabled={!exactMatch || busy} onClick={() => void confirmDelete()}>
            <Trash2 className="a3-ic-sm" />
            {busy ? '正在删除…' : '确认删除'}
          </button>
        </>
      }
    >
      <Sec title="删除范围">
        <p className="a3-t2 a3-small" style={{ margin: '0 0 10px' }}>
          将删除该供应方及已保存的通讯密钥，保留公开模型定义与旧 MAP 配置。若仍有公开模型线路指向该供应方名下型号，服务端会拒绝删除。
        </p>
        <label className="a3-opt">
          <input
            type="checkbox"
            className="a3-cb"
            checked={cleanupUnusedModels}
            disabled={busy}
            onChange={(e) => setCleanupUnusedModels(e.target.checked)}
          />
          <span>
            同时清理未被公开模型线路使用的名下型号
            <small>关闭时仅在名下没有任何型号时才允许删除供应方</small>
          </span>
        </label>
      </Sec>

      <Sec title="输入名称确认">
        <label className="a3-field">
          <span>请输入「{provider.name}」确认删除</span>
          <input
            className="a3-input"
            style={DRAWER_INPUT_STYLE}
            aria-label="确认请输入平台名"
            value={typed}
            disabled={busy}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={provider.name}
          />
        </label>
      </Sec>

      {error ? (
        <Sec>
          <div className="a3-kf-banner is-err" role="alert">
            <AlertTriangle className="a3-ic" />
            <div className="a3-grow">
              <div>{error}</div>
              {blockers?.models?.length ? <div className="a3-hint">占用型号：{blockers.models.slice(0, 8).join('、')}</div> : null}
              {blockers?.pools?.length ? <div className="a3-hint">占用线路/模型：{blockers.pools.slice(0, 8).join('、')}</div> : null}
              <div style={{ marginTop: 6 }}>
                <Link className="a3-link is-accent" to="/logical-models">前往公开模型迁移并移除旧线路</Link>
              </div>
            </div>
          </div>
        </Sec>
      ) : null}
    </Drawer>
  );
}

const VERIFY_TONE_MAP: Record<VerifyState, 'ok' | 'err' | 'warn' | 'off'> = {
  ok: 'ok',
  err: 'err',
  unreadable: 'err',
  missing: 'warn',
  unknown: 'off',
};

export function ProviderRowMenu({
  anchor,
  provider,
  canWrite,
  busy,
  hasPockets = false,
  onClose,
  onOpenPockets,
  onReplaceKey,
  onEditConn,
  onClaim,
  onNetDiag,
  onImportModels,
  onViewFailedLogs,
  onProxy,
  onToggle,
  onDelete,
}: {
  anchor: HTMLElement;
  provider: PlatformItem;
  canWrite: boolean;
  busy: boolean;
  hasPockets?: boolean;
  onClose: () => void;
  onOpenPockets?: () => void;
  onReplaceKey?: () => void;
  onEditConn: () => void;
  onClaim: () => void;
  onNetDiag: () => void;
  onImportModels: () => void;
  onViewFailedLogs: () => void;
  onProxy: () => void;
  onToggle: (enabled?: boolean) => void;
  onDelete: () => void;
}) {
  return (
    <Menu anchor={anchor} onClose={onClose}>
      {canWrite && provider.authority === 'llm_gateway' && onOpenPockets ? (
        <button type="button" onClick={() => { onClose(); onOpenPockets(); }}>
          <Layers className="a3-ic-sm" />{hasPockets ? '管理多口袋轮换' : '配置多口袋轮换'}
        </button>
      ) : null}
      {canWrite && provider.authority === 'llm_gateway' && hasPockets && onReplaceKey ? (
        <button type="button" onClick={() => { onClose(); onReplaceKey(); }}>
          <KeyRound className="a3-ic-sm" />替换兜底单密钥
        </button>
      ) : null}
      {canWrite && provider.authority === 'llm_gateway' ? (
        <button type="button" onClick={() => { onClose(); onEditConn(); }}>
          <Pencil className="a3-ic-sm" />编辑连接
        </button>
      ) : null}
      {canWrite && provider.authority !== 'llm_gateway' ? (
        <button type="button" onClick={() => { onClose(); onClaim(); }}>
          <ShieldCheck className="a3-ic-sm" />认领到网关
        </button>
      ) : null}
      <button type="button" onClick={() => { onClose(); onNetDiag(); }}>
        <Globe className="a3-ic-sm" />网络诊断
      </button>
      {canWrite && provider.authority === 'llm_gateway' ? (
        <button
          type="button"
          disabled={busy || !provider.hasKey || provider.platformType === 'claude'}
          title={provider.platformType === 'claude' ? 'Claude 原生协议没有上游型号列表接口' : undefined}
          onClick={() => { onClose(); onImportModels(); }}
        >
          <Download className="a3-ic-sm" />从上游导入型号
        </button>
      ) : null}
      <button type="button" onClick={() => { onClose(); onViewFailedLogs(); }}>
        <Activity className="a3-ic-sm" />查看失败请求
      </button>
      {canWrite && provider.authority === 'llm_gateway' ? (
        <button type="button" onClick={() => { onClose(); onProxy(); }}>
          <Server className="a3-ic-sm" />出口线路设置
        </button>
      ) : null}
      {canWrite ? (
        <>
          <hr />
          <button type="button" disabled={busy} onClick={() => { onClose(); onToggle(); }}>
            <Power className="a3-ic-sm" />{provider.enabled ? '停用' : '启用'}
          </button>
          {!provider.enabled ? (
            <button type="button" disabled={busy} onClick={() => { onClose(); onToggle(false); }}>
              <Power className="a3-ic-sm" />重新停用
            </button>
          ) : null}
          {provider.authority === 'llm_gateway' ? (
            <button type="button" className="is-danger" disabled={busy} onClick={() => { onClose(); onDelete(); }}>
              <Trash2 className="a3-ic-sm" />删除供应方
            </button>
          ) : null}
        </>
      ) : null}
    </Menu>
  );
}

export function ProviderKeyTabContent({
  provider,
  canWrite,
  busy,
  keyStatus,
  fingerprintText,
  keyRecordedAt,
  keyRecordedBy,
  verify,
  inheritCount,
  ownKeyCount,
  keyHistory,
  schedule,
  onClaim,
  onReplace,
  onOpenRotation,
}: {
  provider: PlatformItem;
  canWrite: boolean;
  busy: boolean;
  keyStatus: KeyStatus;
  fingerprintText: string;
  keyRecordedAt: string | null;
  keyRecordedBy: string | null;
  verify: KeyVerification;
  inheritCount: number;
  ownKeyCount: number;
  keyHistory: KeyHistoryEntry[];
  schedule: VerificationSchedule;
  onClaim: () => void;
  onReplace: () => void;
  onOpenRotation: (rtId: string) => void;
}) {
  const [recentTests, setRecentTests] = useState<RotationTest[]>([]);
  useEffect(() => {
    if (!canWrite || provider.authority !== 'llm_gateway') { setRecentTests([]); return; }
    let alive = true;
    void listRotationTests({ targetType: 'platform', targetId: provider.id, limit: 5 }).then((res) => {
      if (alive && res.success && Array.isArray(res.data?.items)) setRecentTests(res.data.items);
    }).catch(() => { /* 历史测试列表读不到时静默降级，不阻断密钥详情 */ });
    return () => { alive = false; };
  }, [canWrite, provider.authority, provider.id]);

  return (
    <>
      {provider.authority !== 'llm_gateway' ? (
        <Sec>
          <div className="a3-kf-banner is-warn" role="status">
            <AlertTriangle className="a3-ic" />
            <span className="a3-grow">该供应方来自 MAP 存量配置，认领到网关后才可替换通讯密钥或编辑连接。</span>
            {canWrite ? (
              <button type="button" className="a3-link" disabled={busy} onClick={onClaim}>
                认领到网关
              </button>
            ) : null}
          </div>
        </Sec>
      ) : null}
      <Sec
        title="当前密钥"
        action={
          canWrite && provider.authority === 'llm_gateway' ? (
            <button type="button" className="a3-link is-accent" onClick={onReplace}>
              {keyPrimaryLabel(keyStatus)}
            </button>
          ) : null
        }
      >
        <dl className="a3-kv">
          <dt>指纹</dt>
          <dd className="a3-code">{fingerprintText}</dd>
          <dt>录入</dt>
          <dd className="a3-num">{keyRecordedAt ? `${fmtWhen(keyRecordedAt)}${keyRecordedBy ? ` · ${keyRecordedBy}` : ''}` : '—'}</dd>
          <dt>最近验证</dt>
          <dd>
            {verify.state === 'ok' ? (
              <span className="a3-t2">{verify.text}</span>
            ) : (
              <span className="a3-st">
                <Dot tone={VERIFY_TONE_MAP[verify.state]} />
                <span className={verify.state === 'missing' ? 'a3-warn' : verify.state === 'unknown' ? 'a3-t2' : 'a3-err'}>
                  {verify.text}
                </span>
              </span>
            )}
            {verify.at ? <><span className="a3-gap" /><span className="a3-t3 a3-small a3-num">{fmtWhen(verify.at)}</span></> : null}
          </dd>
          <dt>影响范围</dt>
          <dd className="a3-num">{inheritCount} 个型号继承此密钥{ownKeyCount ? `，${ownKeyCount} 个用专属密钥` : ''}</dd>
        </dl>
      </Sec>
      <Sec title="轮换记录" action={<Link className="a3-link is-accent" to={`/audits?search=${encodeURIComponent(provider.id)}`}>操作审计</Link>}>
        {keyHistory.length ? (
          keyHistory.map((h, idx) => (
            <div className="a3-line-item" key={`${h.at}-${idx}`}>
              <Dot tone="off" />
              <span className="a3-grow">
                <span className={h.fingerprint ? 'a3-code' : 'a3-t3'}>{h.fingerprint ?? (h.action === 'delete' ? '已清除' : '—')}</span>
                {h.testSummary ? <><span className="a3-gap" /><span className="a3-t2">{h.testSummary}</span></> : null}
                {h.actor ? <><span className="a3-gap" /><span className="a3-t3">{h.actor}</span></> : null}
              </span>
              {h.rotationTestId ? (
                <button type="button" className="a3-link is-accent a3-small" onClick={() => onOpenRotation(h.rotationTestId!)}>
                  查看测试
                </button>
              ) : null}
              <span className="a3-t3 a3-small a3-num">{fmtWhen(h.at)}</span>
            </div>
          ))
        ) : (
          <p className="a3-hint" style={{ margin: 0 }}>还没有轮换记录。</p>
        )}
        <p className="a3-hint">只记录换过哪把密钥，不做额外回滚；被替换的旧密钥请在上游后台自行处理。</p>
      </Sec>
      {recentTests.length ? (
        <Sec title="后台批量测试">
          {recentTests.map((rt) => {
            const running = rt.status === 'queued' || rt.status === 'running';
            return (
              <div className="a3-line-item" key={rt.id}>
                <Dot tone={running ? 'acc' : rt.failed > 0 ? 'warn' : 'off'} />
                <span className="a3-grow">
                  <span>{rt.trigger === 'manual' ? '手动批量测试' : '换密钥自动测试'}</span>
                  <span className="a3-gap" />
                  <span className="a3-t2 a3-num">
                    {running ? `进行中 ${rt.done} / ${rt.total}` : `通过 ${rt.passed} / ${rt.total}`}
                  </span>
                </span>
                <button type="button" className="a3-link is-accent a3-small" onClick={() => onOpenRotation(rt.id)}>
                  {running ? '查看进度' : '查看结果'}
                </button>
                <span className="a3-t3 a3-small a3-num">{fmtWhen(rt.startedAt)}</span>
              </div>
            );
          })}
        </Sec>
      ) : null}
      <Sec title="定时验证" action={<Tag>{schedule.enabled ? '已开启' : '未开启'}</Tag>}>
        <dl className="a3-kv">
          <dt>频率</dt>
          <dd>每 {schedule.intervalMinutes} 分钟验证一次鉴权与额度（不产生模型调用费用）</dd>
          <dt>失败时</dt>
          <dd>连续 {schedule.notifyAfterFailures} 次失败通知 {schedule.notify}</dd>
        </dl>
      </Sec>
    </>
  );
}

export function ProviderBulkMaintenance({
  canWrite,
  hasProviders,
  onDone,
  onToast,
}: {
  canWrite: boolean;
  hasProviders: boolean;
  onDone: (onlyMissing: boolean) => void;
  onToast: (msg: string | null) => void;
}) {
  const bulkPopover = useToolbarPopover();
  const { confirm } = useDialogs();
  const [bulkKeyValue, setBulkKeyValue] = useState('');
  const [bulkOnlyMissing, setBulkOnlyMissing] = useState(true);
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  async function applyBulk() {
    const apiKey = bulkKeyValue.trim();
    if (!apiKey) {
      onToast('密钥不能为空');
      return;
    }
    if (!bulkConfirm) {
      onToast('请先勾选确认范围');
      return;
    }
    const scope = bulkOnlyMissing ? '缺失密钥的供应方' : '全部网关供应方';
    if (!(await confirm({ title: `批量更新${scope}密钥？`, description: '该操作会直接覆盖范围内每一条供应方的现有密钥。', tone: 'danger', confirmLabel: '批量更新' }))) {
      return;
    }
    setBusy(true);
    onToast(null);
    const res = await bulkRotateApiKeys({
      objectType: 'platform',
      apiKey,
      onlyMissing: bulkOnlyMissing,
      allGwOwned: true,
    });
    setBusy(false);
    if (res.success) {
      setBulkKeyValue('');
      setBulkConfirm(false);
      onDone(bulkOnlyMissing);
      onToast(`批量轮换完成：匹配 ${res.data.matchedCount}，更新 ${res.data.modifiedCount}，跳过 ${res.data.skippedCount}`);
    } else {
      onToast(res.error?.message || '批量轮换失败');
    }
  }

  return (
    <div className="a3-provider-maint lg-provider-maintenance-actions" aria-label="上游全局与批量维护">
      <GlobalUpstreamProxyControl />
      {canWrite && hasProviders ? (
        <>
          <span className="a3-maint-sep" aria-hidden="true">|</span>
          <details ref={bulkPopover.ref} onToggle={bulkPopover.onToggle} data-toolbar-popover className="lg-provider-bulk-control">
            <summary>批量轮换供应方密钥</summary>
            <div
              className="lg-provider-bulk-panel"
              data-toolbar-panel
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                marginTop: 8,
                padding: '10px 12px',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius)',
              }}
            >
              <div style={popoverHeadingStyle}>
                <span className="a3-small" style={{ fontWeight: 600 }}>批量维护供应方密钥</span>
                <Button size="sm" variant="ghost" aria-label="关闭批量轮换" title="关闭" onClick={() => bulkPopover.close()}>
                  <X size={16} aria-hidden="true" />
                </Button>
              </div>
              <input
                type="password"
                className="a3-input"
                style={{ ...DRAWER_INPUT_STYLE, maxWidth: 220, fontFamily: 'var(--font-mono)' }}
                autoComplete="new-password"
                value={bulkKeyValue}
                onChange={(e) => setBulkKeyValue(e.target.value)}
                placeholder="新通讯密钥"
              />
              <label className="a3-st a3-small">
                <input type="checkbox" checked={bulkOnlyMissing} onChange={(e) => setBulkOnlyMissing(e.target.checked)} />只补缺失
              </label>
              <label className="a3-st a3-small">
                <input type="checkbox" checked={bulkConfirm} onChange={(e) => setBulkConfirm(e.target.checked)} />确认应用全部供应方（不随清单筛选）
              </label>
              <button type="button" className="a3-btn" disabled={busy} onClick={() => void applyBulk()}>
                {busy ? '处理中…' : '批量轮换密钥'}
              </button>
            </div>
          </details>
        </>
      ) : null}
      <span className="a3-maint-sep" aria-hidden="true">|</span>
      <Link className="a3-maint-link" to="/models">批量维护模型专属密钥</Link>
      <span className="a3-maint-sep" aria-hidden="true">|</span>
      <Link className="a3-maint-link" to="/audits">密钥轮换记录</Link>
    </div>
  );
}
