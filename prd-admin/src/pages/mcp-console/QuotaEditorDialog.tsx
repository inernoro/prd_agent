import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@/components/ui/Dialog';
import { getLiteraryAgentAllModels, updateAgentApiKey } from '@/services';
import type { McpCapabilityDto, McpClientDto } from '@/services/contracts/mcpConsole';
import { toast } from '@/lib/toast';
import { editableAuthorizationScopes, accessLabel, accessLevel, changeCapabilityAccess, type AccessLevel } from './editAuthorization';
import { autoPicks, picksToScopes } from './scopePlan';
import { clientSignal } from './signalEncoding';
import { ClientRelief } from './McpRelief';
import { VoiceWriteGrant } from './VoiceWriteGrant';

const LIMITS = {
  image: { min: 1, max: 500, label: '每日生图张数' },
  write: { min: 1, max: 2000, label: '每日写入次数' },
  rate: { min: 1, max: 600, label: '每分钟调用次数' },
} as const;

/**
 * 调整客户端的用量、模型和能力授权。
 *
 * 存在的理由很直接：配额触顶时后端会提示「可以在密钥管理里调高」，
 * 没有这个入口那句提示就是一条走不通的路。
 */
export function QuotaEditorDialog({
  client,
  open,
  onOpenChange,
  onSaved,
  capabilities,
  onRevoke,
}: {
  client: McpClientDto | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void | Promise<void>;
  capabilities: McpCapabilityDto[];
  onRevoke: () => void;
}) {
  const [scopeMode, setScopeMode] = useState<'auto' | 'manual'>('auto');
  const [blockDestructive, setBlockDestructive] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [scopes, setScopes] = useState<string[]>([]);
  const [scopeDirty, setScopeDirty] = useState(false);
  const [capabilityChanges, setCapabilityChanges] = useState<Record<string, AccessLevel>>({});
  const [image, setImage] = useState('');
  const [write, setWrite] = useState('');
  const [rate, setRate] = useState('');
  const [modelMode, setModelMode] = useState<'follow-user-panel' | 'fixed'>('follow-user-panel');
  const [fixedModel, setFixedModel] = useState('');
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const sessionRef = useRef(0);
  const initializedKeyIdRef = useRef<string | null>(null);

  useEffect(() => {
    sessionRef.current += 1;
    setSaving(false);
    return () => { sessionRef.current += 1; };
  }, [client?.keyId, open]);

  const changeOpen = (next: boolean) => {
    if (!next) {
      sessionRef.current += 1;
      initializedKeyIdRef.current = null;
    }
    onOpenChange(next);
  };

  useEffect(() => {
    if (!open || !client) {
      initializedKeyIdRef.current = null;
      return;
    }
    if (initializedKeyIdRef.current === client.keyId) return;
    initializedKeyIdRef.current = client.keyId;
    setScopeMode(client.scopeMode);
    setBlockDestructive(Boolean(client.blockDestructive));
    setReadOnly(Boolean(client.readOnly));
    setScopes(editableAuthorizationScopes(client.scopes));
    setScopeDirty(false);
    setCapabilityChanges({});
    setImage(String(client.dailyImageQuota));
    setWrite(String(client.dailyWriteQuota));
    setRate(String(client.rateLimitPerMin));
    setModelMode(client.mcpLiteraryImageModelMode === 'fixed' ? 'fixed' : 'follow-user-panel');
    setFixedModel(client.mcpLiteraryImageModelPublicId || '');
  }, [client, open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setModelsLoading(true);
    void getLiteraryAgentAllModels()
      .then((res) => {
        if (cancelled || !res.success || !res.data) return;
        const text = new Set(res.data.text2img.pools.map((pool) => pool.code).filter(Boolean));
        const both = res.data.img2img.pools
          .map((pool) => pool.code)
          .filter((code) => code && text.has(code));
        setModelOptions(Array.from(new Set(both)));
      })
      .catch(() => { if (!cancelled) toast.error('模型目录未能加载，请稍后重试'); })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => { cancelled = true; };
  }, [open]);

  const save = async () => {
    if (!client || saving) return;
    if (scopeDirty && !client.isActive) {
      toast.error('凭证不可用', '恢复凭证后再调整授权，原有授权会保留。');
      return;
    }
    if (scopeDirty && scopeMode === 'manual' && scopes.length === 0 && client.scopeMode === 'auto') {
      toast.error('请至少保留一项授权', '如需停止全部访问，请使用“撤销接入”。');
      return;
    }
    const parsed = {
      mcpDailyImageQuota: Number(image),
      mcpDailyWriteQuota: Number(write),
      mcpRateLimitPerMin: Number(rate),
    };
    const checks: Array<[number, { min: number; max: number; label: string }]> = [
      [parsed.mcpDailyImageQuota, LIMITS.image],
      [parsed.mcpDailyWriteQuota, LIMITS.write],
      [parsed.mcpRateLimitPerMin, LIMITS.rate],
    ];
    for (const [value, limit] of checks) {
      if (!Number.isInteger(value) || value < limit.min || value > limit.max) {
        toast.error('上限不合法', `${limit.label}需在 ${limit.min}-${limit.max} 之间`);
        return;
      }
    }
    const blockDestructiveChanged = blockDestructive !== Boolean(client.blockDestructive);
    const readOnlyChanged = readOnly !== Boolean(client.readOnly);
    const modelSettingsChanged = modelMode !== (client.mcpLiteraryImageModelMode ?? 'follow-user-panel')
      || (modelMode === 'fixed' && fixedModel !== (client.mcpLiteraryImageModelPublicId ?? ''));
    if (modelSettingsChanged && modelMode === 'fixed' && !fixedModel) {
      toast.error('请选择模型', '固定模式必须选择一个文生图与图生图都可用的模型');
      return;
    }

    setSaving(true);
    const session = sessionRef.current;
    try {
      const res = await updateAgentApiKey({
        id: client.keyId,
        ...parsed,
        ...(scopeDirty ? { scopeMode, ...(scopeMode === 'manual' ? { mcpCapabilityAccess: capabilityChanges } : {}) } : {}),
        ...(blockDestructiveChanged ? { blockDestructive } : {}),
        ...(readOnlyChanged ? { readOnly } : {}),
        ...(modelSettingsChanged ? {
          mcpLiteraryImageModelMode: modelMode,
          mcpLiteraryImageModelPublicId: modelMode === 'fixed' ? fixedModel : undefined,
        } : {}),
      });
      if (!res.success) {
        if (session === sessionRef.current) toast.error('保存失败', res.error?.message);
        return;
      }
      // 列表读回后再关闭，避免重开时读到旧授权；旧会话不能关闭新编辑器。
      await onSaved();
      if (session !== sessionRef.current) return;
      toast.success('客户端设置已更新');
      changeOpen(false);
    } catch {
      if (session === sessionRef.current) toast.error('保存失败', '请检查网络后重试，当前编辑内容已保留。');
    } finally {
      if (session === sessionRef.current) setSaving(false);
    }
  };

  return (
    <Dialog
      contentClassName="mcp-mobile-dialog"
      open={open}
      onOpenChange={changeOpen}
      title="客户端权限与设置"
      description={client ? `客户端：${client.name}（${client.keyPrefix}…）` : undefined}
      maxWidth={460}
      content={
        <div className="flex flex-col gap-3.5">
          <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>权限与额度按客户端独立生效。已接入不代表客户端当前在线。</p>
          <h3 className="text-[13px] font-semibold">平台能力</h3>
          {client && !client.isActive && <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>凭证已停用或过期，恢复可用后再调整授权。修改额度或模型设置不会覆盖原有授权。</p>}
          <label className="mcp-scope-mode"><input type="checkbox" checked={scopeMode === 'auto'} disabled={saving || !client?.isActive} onChange={(e) => { setScopeMode(e.target.checked ? 'auto' : 'manual'); setScopeDirty(true); }} />跟随我的权限（自动包含平台新增能力）</label>
          <label className="mcp-scope-mode"><input type="checkbox" checked={blockDestructive || readOnly} disabled={saving || !client?.isActive || readOnly} onChange={(e) => setBlockDestructive(e.target.checked)} />开启防破坏保护（拦截删除、撤销分享与公开覆盖）</label>
          <label className="mcp-scope-mode"><input type="checkbox" checked={readOnly} disabled={saving || !client?.isActive} onChange={(e) => { const next = e.target.checked; setReadOnly(next); if (next) setBlockDestructive(true); }} />仅只读模式（拦截一切新建、修改、生图、上传与删除）</label>
          <div className="mcp-permission-table">{capabilities.map(cap => {
            const shown = scopeMode === 'auto' ? picksToScopes(capabilities, autoPicks(capabilities)) : scopes;
            const current = accessLevel(cap, shown);
            return <label className="mcp-permission-row" key={cap.key}><span>{cap.title}{!cap.availableToMe && <small>当前账号无权授权</small>}</span><select aria-label={`${cap.title}访问权限`} disabled={saving || !client?.isActive || scopeMode === 'auto' || !cap.availableToMe} value={current} onChange={e => { setScopes(previous => changeCapabilityAccess(previous, cap, e.target.value as AccessLevel)); setCapabilityChanges(previous => ({ ...previous, [cap.key]: e.target.value as AccessLevel })); setScopeDirty(true); }}>
              <option value="none">未开放</option>
              {cap.readScope && <option value="read">{accessLabel(cap, 'read')}</option>}
              {cap.writeScope && <option value="write" disabled={!cap.writeAvailableToMe && current !== 'write'}>{accessLabel(cap, 'write')}</option>}
            </select></label>;
          })}</div>
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>取消“跟随我的权限”后可逐项调整。“处理缺陷”可提交和更新缺陷，“使用任务台”可新增自己的任务及提交建议。分派任务、指派缺陷与项目管理需要额外权限。</p>
          {client && clientSignal(client, capabilities).extraScopes.length > 0 && <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>另有 {clientSignal(client, capabilities).extraScopes.length} 项独立接口授权。自定义调整平台能力时保留这些授权；切换为自动模式后按平台能力重新计算。</p>}
          <h3 className="border-t pt-3 text-[13px] font-semibold" style={{ borderColor: 'var(--border-subtle)' }}>使用额度</h3>
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>此处编辑长期上限。每日额度在北京时间 08:00 重置，也可在此展开临时放行。</p>
          {client && <ClientRelief client={client} onChanged={onSaved} />}
          {open && client && <VoiceWriteGrant key={client.keyId} client={client} onChanged={onSaved}
            disabled={saving || scopeDirty || readOnly || Number(write) !== client.dailyWriteQuota} />}

          {client?.limits?.filter(l => l.expiresAt).map(l => <p key={l.kind} className="text-xs">
            {LIMITS[l.kind].label}已临时放行至 {l.current}。修改这一项的长期上限将结束本次放行。
          </p>)}
          <QuotaField label={LIMITS.image.label} hint="1-500" value={image} onChange={setImage} />
          <QuotaField label={LIMITS.write.label} hint="1-2000" value={write} onChange={setWrite} />
          <QuotaField label={LIMITS.rate.label} hint="1-600" value={rate} onChange={setRate} />

          <details className="mt-1 flex flex-col gap-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
            <summary className="cursor-pointer text-[12.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>文学配图模型</summary>
            <label className="flex items-start gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <input
                type="radio"
                checked={modelMode === 'follow-user-panel'}
                onChange={() => setModelMode('follow-user-panel')}
              />
              <span>
                跟随用户面板
                <span className="block text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  使用这把密钥绑定用户在文学创作中的选择；用户没选时使用当时的系统默认。
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              <input
                type="radio"
                checked={modelMode === 'fixed'}
                onChange={() => setModelMode('fixed')}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                固定模型
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  网页切换模型不会影响这台客户端；模型不可用时明确失败，不会静默换模型。
                </span>
                {modelMode === 'fixed' && (
                  <select
                    value={fixedModel}
                    disabled={modelsLoading}
                    onChange={(e) => setFixedModel(e.target.value)}
                    className="h-9 rounded-md px-2.5 text-[12px]"
                    style={{
                      background: 'var(--bg-secondary)',
                      border: '1px solid transparent',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <option value="">{modelsLoading ? '正在读取模型目录' : '选择模型'}</option>
                    {modelOptions.map((model) => <option key={model} value={model}>{model}</option>)}
                  </select>
                )}
              </span>
            </label>
          </details>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => changeOpen(false)}
              className="h-9 rounded-lg px-4 text-[13px] font-medium"
              style={{
                background: 'var(--bg-card)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void save()}
              className="h-9 rounded-lg px-4 text-[13px] font-semibold disabled:opacity-60"
              style={{ background: 'var(--accent-primary-solid)', color: 'var(--accent-on-primary)' }}
            >
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
          <div className="flex items-center gap-3 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}><button type="button" disabled={saving} onClick={onRevoke} className="shrink-0 text-[12px]" style={{ color: 'var(--semantic-danger-text)' }}>撤销接入</button><p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>凭证立即失效，历史调用记录保留。</p></div>
        </div>
      }
    />
  );
}

function QuotaField({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <label className="flex items-center gap-3">
      <span className="flex-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
        {label}
        <span className="ml-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {hint}
        </span>
      </span>
      <input
        value={value}
        aria-label={label}
        inputMode="numeric"
        onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, ''))}
        className="h-8 w-[92px] rounded-md px-2.5 text-right text-[13px] tabular-nums"
        style={{
          background: 'var(--bg-secondary)',
          border: '1px solid transparent',
          color: 'var(--text-primary)',
        }}
      />
    </label>
  );
}
