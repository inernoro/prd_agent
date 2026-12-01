import { useState } from 'react';
import { Button } from '@/components/design/Button';
import { revokeMcpClients } from '@/services/real/mcpConsole';
import { Dialog } from '@/components/ui/Dialog';
import { revokeAgentApiKey } from '@/services';
import type { McpClientDto } from '@/services/contracts/mcpConsole';
import { toast } from '@/lib/toast';

/**
 * 断开一台接进来的客户端（作废它那把钥匙）。
 *
 * 为什么这个入口必须在接入台里：钥匙一旦泄露，或者某台客户端不用了，用户需要**立刻**
 * 让它调不动。而作废的操作原先只藏在另一个密钥管理页里，从接入台进来的人根本不知道
 * 那个页面存在——找不到，就只能眼看着一把带写入和花钱权限的钥匙活到 90 天期满。
 *
 * 做成一次确认而不是直接点就断：这是收不回来的动作，钥匙明文只在创建时给过一次，
 * 断了就得重新发一把、客户端那边也要重配。
 */
export function RevokeClientDialog({
  client,
  open,
  onOpenChange,
  onRevoked,
}: {
  client: McpClientDto | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRevoked: () => void;
}) {
  const [busy, setBusy] = useState(false);

  async function confirm() {
    if (!client || busy) return;
    setBusy(true);
    try {
      const res = await revokeAgentApiKey({ id: client.keyId });
      if (!res.success) {
        toast.error(res.error?.message || '断开失败，请稍后重试');
        return;
      }
      toast.success(`已断开「${client.name}」，这把钥匙立刻失效`);
      onOpenChange(false);
      onRevoked();
    } catch {
      toast.error('断开失败，请检查网络后重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="断开这台客户端"
      description={client ? `这把钥匙：${client.name}（${client.keyPrefix}…）` : undefined}
      maxWidth={440}
      content={
        <div className="flex flex-col gap-3">
        <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          断开之后，「{client?.name}」那把钥匙立刻失效，它再调任何工具都会被拒。
          已经做过的事不会被撤销，调用记录也照旧留着。
        </p>
        <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--semantic-warning-text)' }}>
          这一步收不回来：钥匙明文只在创建那一次给过，断了就得重新发一把，客户端那边也要重新配一次。
        </p>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={busy}
            className="h-8 cursor-pointer rounded-[9px] px-3 text-[12px] font-medium"
            style={{
              background: 'var(--bg-card)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            先不断
          </button>
          <button
            type="button"
            onClick={() => void confirm()}
            disabled={busy}
            className="h-8 cursor-pointer rounded-[9px] px-3 text-[12px] font-semibold"
            style={{
              background: 'var(--button-danger-bg)',
              border: '1px solid var(--button-danger-border)',
              color: 'var(--button-danger-fg)',
              opacity: busy ? 0.6 : 1,
            }}
          >
            {busy ? '断开中…' : '确认断开'}
          </button>
        </div>
        </div>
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
      if (revoked > 0) toast.success(`已断开 ${revoked} 个客户端，可在历史中查看`);
      if (skipped > 0) toast.info(`${skipped} 个客户端的状态已变化，已跳过`);
      onClose();
      onRevoked();
    } catch {
      setError('连接中断。请关闭窗口并刷新客户端列表，确认断开结果。');
    } finally {
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }} title="批量断开客户端" tone="danger"
    description="选中的凭证将永久失效。重新接入需要更换凭证，已有调用记录可在历史中查看。"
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
      disabled={busy || selected.length === 0} onClick={() => void confirm()}>{busy ? '正在断开…' : `确认断开 ${selected.length} 个客户端`}</Button></>} />;
}
