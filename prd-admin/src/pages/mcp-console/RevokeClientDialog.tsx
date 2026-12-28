import { useEffect, useState } from 'react';
import { Ban, Trash2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { deleteMcpClients, disableMcpClients, revokeMcpClients } from '@/services/real/mcpConsole';
import { Dialog } from '@/components/ui/Dialog';
import { deleteAgentApiKey, revokeAgentApiKey } from '@/services';
import type { McpClientDto } from '@/services/contracts/mcpConsole';
import { toast } from '@/lib/toast';

type SingleActionMode = 'delete' | 'disable';

/**
 * 删除或停用单台客户端。明确区分「彻底删除条目」与「仅停用凭证」，避免误解。
 */
export function RevokeClientDialog({
  client,
  open,
  onOpenChange,
  onRevoked,
  defaultMode = 'delete',
}: {
  client: McpClientDto | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRevoked: () => void;
  defaultMode?: SingleActionMode;
}) {
  const [mode, setMode] = useState<SingleActionMode>(defaultMode);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) setMode(defaultMode);
  }, [open, defaultMode, client?.keyId]);

  const effectiveMode: SingleActionMode = client?.unusableReason === 'revoked' ? 'delete' : mode;

  async function confirm() {
    if (!client || busy) return;
    setBusy(true);
    try {
      if (effectiveMode === 'delete') {
        const res = await deleteAgentApiKey({ id: client.keyId });
        if (!res.success) {
          toast.error(res.error?.message || '删除失败，请稍后重试');
          return;
        }
        toast.success(`已彻底删除「${client.name}」`);
      } else {
        const res = await revokeAgentApiKey({ id: client.keyId });
        if (!res.success) {
          toast.error(res.error?.message || '停用失败，请稍后重试');
          return;
        }
        toast.success(`已停用「${client.name}」，凭证立即失效`);
      }
      onOpenChange(false);
      onRevoked();
    } catch {
      toast.error('操作失败，请检查网络后重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next && busy) return;
        if (next) setMode(defaultMode);
        onOpenChange(next);
      }}
      title={effectiveMode === 'delete' ? '删除客户端条目' : '停用客户端凭证'}
      description={client ? `${client.name}（${client.keyPrefix}…）` : undefined}
      tone="danger"
      maxWidth={460}
      content={
        <div className="flex flex-col gap-3">
          {client?.unusableReason !== 'revoked' && (
            <div className="flex flex-col gap-2">
              <label
                className="flex cursor-pointer items-start gap-2.5 rounded-lg p-3 text-xs"
                style={{
                  background: effectiveMode === 'delete' ? 'var(--semantic-danger-soft)' : 'var(--bg-secondary)',
                  color: 'var(--text-primary)',
                }}
              >
                <input
                  type="radio"
                  name="single-client-action"
                  checked={effectiveMode === 'delete'}
                  disabled={busy}
                  onChange={() => setMode('delete')}
                  className="mt-0.5"
                />
                <span className="flex flex-1 flex-col gap-0.5">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <Trash2 size={13} aria-hidden />彻底删除条目（推荐清理用）
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    立即作废密钥并从列表永久移除条目，不再占用列表空间；历史调用记录仍会保留。
                  </span>
                </span>
              </label>
              <label
                className="flex cursor-pointer items-start gap-2.5 rounded-lg p-3 text-xs"
                style={{
                  background: effectiveMode === 'disable' ? 'var(--bg-card-hover)' : 'var(--bg-secondary)',
                  color: 'var(--text-primary)',
                }}
              >
                <input
                  type="radio"
                  name="single-client-action"
                  checked={effectiveMode === 'disable'}
                  disabled={busy}
                  onChange={() => setMode('disable')}
                  className="mt-0.5"
                />
                <span className="flex flex-1 flex-col gap-0.5">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <Ban size={13} aria-hidden />仅停用凭证（保留条目记录）
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    立即作废密钥，但条目保留在「已停用」筛选下方便日后溯源。
                  </span>
                </span>
              </label>
            </div>
          )}
          {client?.unusableReason === 'revoked' && (
            <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              将把已停用的「{client.name}」从列表中永久删除，历史调用记录仍会保留。
            </p>
          )}
          <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--semantic-warning-text)' }}>
            此操作不可恢复；如需重新接入，请点击「接入客户端」生成新指令。
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void confirm()}>
              {busy
                ? (effectiveMode === 'delete' ? '正在删除…' : '正在停用…')
                : (effectiveMode === 'delete' ? '确认删除条目' : '确认停用凭证')}
            </Button>
          </div>
        </div>
      }
    />
  );
}

/**
 * 批量删除或清理未使用客户端弹窗。
 * 明确标注「删除条目」与「仅停用凭证」的区别，用户可逐项勾选后再确认。
 */
export function BatchDeleteClientsDialog({
  clients,
  mode,
  onClose,
  onDone,
}: {
  clients: McpClientDto[];
  mode: 'unused' | 'delete' | 'disable';
  onClose: () => void;
  onDone: () => void;
}) {
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set(clients.map(c => c.keyId)));
  const [action, setAction] = useState<'delete' | 'disable'>(mode === 'disable' ? 'disable' : 'delete');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedClients = clients.filter(c => checkedIds.has(c.keyId));
  const toggleId = (id: string) => setCheckedIds(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  async function confirm() {
    if (busy || selectedClients.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const ids = selectedClients.map(c => c.keyId);
      if (action === 'delete') {
        const res = await deleteMcpClients(mode === 'unused' ? { keyIds: ids, unusedOnly: true } : { keyIds: ids });
        if (!res.success || !res.data) {
          setError(res.error?.message || '删除失败，请刷新客户端列表后重试。');
          return;
        }
        toast.success(`已彻底删除 ${res.data.deleted} 个客户端条目`);
      } else {
        const res = await disableMcpClients(ids);
        if (!res.success || !res.data) {
          setError(res.error?.message || '停用失败，请刷新客户端列表后重试。');
          return;
        }
        toast.success(`已停用 ${res.data.disabled} 个客户端凭证`);
      }
      onClose();
      onDone();
    } catch {
      setError('连接中断，请刷新客户端列表确认结果后重试。');
    } finally {
      setBusy(false);
    }
  }

  const title = mode === 'unused'
    ? '一键清理未使用条目'
    : `确认移除已选的 ${clients.length} 个客户端`;

  const description = mode === 'unused'
    ? '从列表永久移除并作废密钥，保留历史调用记录。'
    : '请确认要「彻底删除条目」还是「仅停用凭证」，两者效果不同：';

  return (
    <Dialog
      open
      onOpenChange={open => { if (!open && !busy) onClose(); }}
      title={title}
      tone="danger"
      description={description}
      maxWidth={520}
      content={
        <div className="flex flex-col gap-3">
          {mode !== 'unused' && (
            <div className="flex flex-col gap-2" role="radiogroup" aria-label="批量处理方式">
              <button
                type="button"
                role="radio"
                disabled={busy}
                aria-checked={action === 'delete'}
                onClick={() => setAction('delete')}
                className="flex items-start gap-2.5 rounded-xl p-3 text-left transition-colors"
                style={action === 'delete'
                  ? {
                      background: 'var(--semantic-danger-soft)',
                      boxShadow: 'inset 0 0 0 1px var(--semantic-danger-border)',
                    }
                  : {
                      background: 'var(--bg-secondary)',
                      boxShadow: 'inset 0 0 0 1px var(--border-subtle)',
                    }}
              >
                <span
                  className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full"
                  style={{
                    border: `2px solid ${action === 'delete' ? 'var(--semantic-danger-text)' : 'var(--text-muted)'}`,
                  }}
                >
                  {action === 'delete' && (
                    <span className="size-1.5 rounded-full" style={{ background: 'var(--semantic-danger-text)' }} />
                  )}
                </span>
                <span className="flex flex-col gap-1">
                  <strong className="text-[13px] font-semibold" style={{ color: action === 'delete' ? 'var(--semantic-danger-text)' : 'var(--text-primary)' }}>
                    彻底删除条目（推荐清理无用项）
                  </strong>
                  <span className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    密钥立即永久作废，并从客户端列表中彻底移除条目，不会转入已停用列表残留。历史调用日志仍保留在「调用记录」中备查。
                  </span>
                </span>
              </button>

              <button
                type="button"
                role="radio"
                disabled={busy}
                aria-checked={action === 'disable'}
                onClick={() => setAction('disable')}
                className="flex items-start gap-2.5 rounded-xl p-3 text-left transition-colors"
                style={action === 'disable'
                  ? {
                      background: 'var(--bg-card-hover)',
                      boxShadow: 'inset 0 0 0 1px var(--border-default)',
                    }
                  : {
                      background: 'var(--bg-secondary)',
                      boxShadow: 'inset 0 0 0 1px var(--border-subtle)',
                    }}
              >
                <span
                  className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full"
                  style={{
                    border: `2px solid ${action === 'disable' ? 'var(--text-primary)' : 'var(--text-muted)'}`,
                  }}
                >
                  {action === 'disable' && (
                    <span className="size-1.5 rounded-full" style={{ background: 'var(--text-primary)' }} />
                  )}
                </span>
                <span className="flex flex-col gap-1">
                  <strong className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    仅停用凭证（保留条目）
                  </strong>
                  <span className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    密钥立即作废、拒绝后续调用，但在「已停用」筛选下保留这些客户端记录供日后核对。
                  </span>
                </span>
              </button>
            </div>
          )}
          <div className="flex flex-col gap-1.5 rounded-xl p-3" style={{ background: 'var(--bg-secondary)' }}>
            <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              本次包含条目（可取消个别勾选）：
            </span>
            <div className="max-h-52 overflow-y-auto">
              {clients.map(client => (
                <label key={client.keyId} className="flex cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1.5 text-xs hover:opacity-90">
                  <input
                    type="checkbox"
                    style={{ accentColor: 'var(--accent-primary)' }}
                    checked={checkedIds.has(client.keyId)}
                    disabled={busy}
                    onChange={() => toggleId(client.keyId)}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium" style={{ color: 'var(--text-primary)' }}>{client.name}</span>
                  <code className="shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>{client.keyPrefix}…</code>
                  <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {client.cleanupReason === 'unused' ? '未使用' : !client.isActive ? '已停用凭证' : '已接入'}
                  </span>
                </label>
              ))}
            </div>
          </div>
          {error && <p role="alert" className="mcp-action-error">{error}</p>}
        </div>
      }
      actions={
        <>
          <Button size="sm" disabled={busy} onClick={onClose}>取消</Button>
          <Button size="sm" variant="danger" disabled={busy || selectedClients.length === 0} onClick={() => void confirm()}>
            {action === 'delete' ? <Trash2 size={13} aria-hidden /> : <Ban size={13} aria-hidden />}
            {busy
              ? (action === 'delete' ? '正在删除…' : '正在停用…')
              : (action === 'delete'
                ? `确认删除 ${selectedClients.length} 个条目`
                : `确认停用 ${selectedClients.length} 个凭证`)}
          </Button>
        </>
      }
    />
  );
}

const CLEANUP_GROUPS = [
  { reason: 'unused', label: '从未使用', description: '凭证没有使用或工具调用记录。' },
  { reason: 'expired', label: '已过期', description: '凭证已过续期宽限期。' },
] as const;

export function BatchRevokeClientDialog({ clients, onClose, onRevoked }: {
  clients: McpClientDto[];
  onClose: () => void;
  onRevoked: () => void;
}) {
  const [unused, setUnused] = useState(true);
  const [expired, setExpired] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = clients.filter(client => client.cleanupReason === 'unused' ? unused : expired);

  async function confirm() {
    if (busy || selected.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const request = Object.fromEntries(selected.map(client => [client.keyId, client.cleanupReason!]));
      const response = await revokeMcpClients(request);
      if (!response.success || !response.data) {
        setError('未能确认断开结果。请关闭窗口并刷新客户端列表后重试。');
        return;
      }
      const { revoked, skipped } = response.data;
      if (revoked > 0) toast.success(`已停用 ${revoked} 个客户端凭证`);
      if (skipped > 0) toast.info(`${skipped} 个客户端的状态已变化，已跳过`);
      onClose();
      onRevoked();
    } catch {
      setError('连接中断。请关闭窗口并刷新客户端列表，确认断开结果。');
    } finally {
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }} title="批量停用客户端" tone="danger"
    description="选中的凭证将永久失效。重新接入需要更换凭证，已有调用记录仍会保留。"
    content={<div className="flex flex-col gap-3">
      {CLEANUP_GROUPS.map(group => {
        const candidates = clients.filter(client => client.cleanupReason === group.reason);
        if (!candidates.length) return null;
        const [checked, setChecked] = group.reason === 'unused' ? [unused, setUnused] : [expired, setExpired];
        return <section key={group.reason} className="mcp-cleanup-group">
          <label><input type="checkbox" checked={checked} disabled={busy} onChange={event => setChecked(event.target.checked)} />{group.label}（{candidates.length}）</label>
          <p>{group.description}</p>
          <ul>{candidates.map(client => <li key={client.keyId}>{client.name} <code>{client.keyPrefix}…</code></li>)}</ul>
        </section>;
      })}
      {error && <p role="alert" className="mcp-action-error">{error}</p>}
    </div>}
    actions={<><Button size="sm" disabled={busy} onClick={onClose}>取消</Button><Button size="sm" variant="danger"
      disabled={busy || selected.length === 0} onClick={() => void confirm()}>{busy ? '正在停用…' : `确认停用 ${selected.length} 个客户端`}</Button></>} />;
}
