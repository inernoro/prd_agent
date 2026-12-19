import { useState } from 'react';
import { Copy, RefreshCw, Trash2, XCircle } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { systemDialog } from '@/lib/systemDialog';
import { toast } from '@/lib/toast';
import {
  deleteAgentApiKey,
  renewAgentApiKey,
  revokeAgentApiKey,
} from '@/services';
import type { AgentApiKeyDto } from '@/services/contracts/agentApiKeys';
import { StatusBadge, formatDateTime, formatDaysLeft } from './statusBadge';

interface Props {
  keys: AgentApiKeyDto[];
  loading: boolean;
  onRefresh: () => Promise<void>;
}

export function KeysListTab({ keys, loading, onRefresh }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);

  const copyPrefix = async (prefix: string) => {
    try {
      await navigator.clipboard.writeText(prefix);
      toast.success(`已复制 Key 前缀: ${prefix}`);
    } catch {
      toast.error('复制失败，请手动选中');
    }
  };

  const handleRenew = async (key: AgentApiKeyDto) => {
    setBusyId(key.id);
    try {
      const res = await renewAgentApiKey({ id: key.id });
      if (res.success) {
        toast.success(`已续期 365 天：${key.name}`);
        await onRefresh();
      } else {
        toast.error(res.error?.message ?? '续期失败');
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleRevoke = async (key: AgentApiKeyDto) => {
    const confirmed = await systemDialog.confirm({
      title: '确认撤销 Key',
      message: `确定撤销「${key.name}」？撤销后立即失效且不可恢复，所有使用该 Key 的 AI 将无法继续访问。`,
      tone: 'danger',
      confirmText: '撤销 Key',
      cancelText: '取消',
    });
    if (!confirmed) return;
    setBusyId(key.id);
    try {
      const res = await revokeAgentApiKey({ id: key.id });
      if (res.success) {
        toast.success(`已撤销：${key.name}`);
        await onRefresh();
      } else {
        toast.error(res.error?.message ?? '撤销失败');
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (key: AgentApiKeyDto) => {
    const confirmed = await systemDialog.confirm({
      title: '确认删除 Key',
      message: `确定彻底删除「${key.name}」？该操作无法撤回。`,
      tone: 'danger',
      confirmText: '彻底删除',
      cancelText: '取消',
    });
    if (!confirmed) return;
    setBusyId(key.id);
    try {
      const res = await deleteAgentApiKey({ id: key.id });
      if (res.success) {
        toast.success(`已删除：${key.name}`);
        await onRefresh();
      } else {
        toast.error(res.error?.message ?? '删除失败');
      }
    } finally {
      setBusyId(null);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-3 py-16 text-sm text-token-muted">
        <MapSpinner size={16} />
        正在加载你的 API Key…
      </div>
    );
  }

  if (!keys.length) return <p className="text-sm text-token-muted">暂无凭证，请在接入台点击「接入客户端」。</p>;

  return (
    <div className="flex flex-col gap-3">
      {keys.map((k) => {
        const disabled = busyId === k.id;
        const canRenew = k.status !== 'revoked';
        return (
          <div
            key={k.id}
            className="surface-inset flex flex-col gap-2 rounded-xl px-4 py-3"
          >
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium text-token-primary">
                    {k.name}
                  </span>
                  <StatusBadge status={k.status} />
                </div>
                {k.description && (
                  <div className="mt-1 text-xs text-token-muted">
                    {k.description}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1 flex-wrap">
                {canRenew && (
                  <button
                    type="button"
                    onClick={() => handleRenew(k)}
                    disabled={disabled}
                    className="hover-bg-soft inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-token-accent transition-all"
                    title="续期 365 天"
                  >
                    <RefreshCw size={12} />
                    续期一年
                  </button>
                )}
                {k.status !== 'revoked' && (
                  <button
                    type="button"
                    onClick={() => handleRevoke(k)}
                    disabled={disabled}
                    className="hover-bg-soft inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-token-warning transition-all"
                    title="撤销（立即失效）"
                  >
                    <XCircle size={12} />
                    撤销
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleDelete(k)}
                  disabled={disabled}
                  className="hover-bg-soft inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-token-error transition-all"
                  title="彻底删除"
                >
                  <Trash2 size={12} />
                  删除
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 text-[11px] text-token-muted md:grid-cols-4">
              <div>
                <div className="opacity-70">Key 前缀</div>
                <button
                  type="button"
                  onClick={() => copyPrefix(k.keyPrefix)}
                  className="mt-0.5 inline-flex items-center gap-1 font-mono text-token-secondary"
                  title="复制前缀（非完整 Key）"
                >
                  {k.keyPrefix}…
                  <Copy size={10} />
                </button>
              </div>
              <div>
                <div className="opacity-70">剩余有效期</div>
                <div className="mt-0.5 text-token-secondary">{formatDaysLeft(k.daysLeft)}</div>
              </div>
              <div>
                <div className="opacity-70">最后使用</div>
                <div className="mt-0.5 text-token-secondary">{formatDateTime(k.lastUsedAt)}</div>
              </div>
              <div>
                <div className="opacity-70">累计调用</div>
                <div className="mt-0.5 text-token-secondary">{k.totalRequests} 次</div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              {k.scopes.map((s) => (
                <span
                  key={s}
                  className="surface-action-accent rounded-full px-2 py-0.5 font-mono text-[10px]"
                >
                  {s}
                </span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
