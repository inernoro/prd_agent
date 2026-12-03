import { Button } from '@/components/design/Button';
import { Badge } from '@/components/design/Badge';
import { PageHeader } from '@/components/design/PageHeader';
import { EmptyState, ListRow } from '@/components/design/ListPage';
import { Dialog } from '@/components/ui/Dialog';
import { UserSearchSelect } from '@/components/UserSearchSelect';
import { getRoleMeta } from '@/lib/roleConfig';
import {
  listTransfers,
  createTransfer,
  acceptTransfer,
  rejectTransfer,
  cancelTransfer,
  listMyWorkspaces,
  listMyConfigs,
  getUsers,
} from '@/services';
import type {
  AccountDataTransfer,
  ShareableWorkspace,
  ShareablePrompt,
  ShareableRefImage,
} from '@/services/contracts/dataTransfer';
import type { AdminUser } from '@/types/admin';
import { useAuthStore } from '@/stores/authStore';
import { resolveAvatarUrl } from '@/lib/avatar';
import {
  Send,
  Check,
  X,
  Package,
  Image,
  RefreshCw,
  Inbox,
  ArrowUpRight,
  Clock,
  Layers,
  PenLine,
  ImagePlus,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Timer,
  Search,
  ExternalLink,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';

// --- Utility ---

function fmtDate(s: string | null | undefined) {
  if (!s) return '-';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '-';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function relativeTime(s: string | null | undefined) {
  if (!s) return '';
  const now = Date.now();
  const t = new Date(s).getTime();
  const diff = now - t;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 604_800_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return fmtDate(s);
}

// --- Constants ---

const STATUS_MAP: Record<string, { label: string; variant: 'subtle' | 'success' | 'danger' | 'warning' | 'new'; icon: typeof Check }> = {
  pending:    { label: '待接受', variant: 'warning', icon: Timer },
  processing: { label: '处理中', variant: 'new', icon: RefreshCw },
  completed:  { label: '已完成', variant: 'success', icon: CheckCircle2 },
  partial:    { label: '部分完成', variant: 'warning', icon: AlertCircle },
  rejected:   { label: '已拒绝', variant: 'danger', icon: XCircle },
  expired:    { label: '已过期', variant: 'subtle', icon: Clock },
  cancelled:  { label: '已取消', variant: 'subtle', icon: X },
  failed:     { label: '失败', variant: 'danger', icon: XCircle },
};

const SOURCE_ICON: Record<string, typeof Package> = {
  workspace: Layers,
  'literary-prompt': PenLine,
  'ref-image-config': ImagePlus,
};

// =================== Main Page ===================

type Direction = 'received' | 'sent';

export default function DataTransferPage() {
  const [searchParams] = useSearchParams();
  const highlightId = searchParams.get('id');

  const [direction, setDirection] = useState<Direction>('received');
  const [transfers, setTransfers] = useState<AccountDataTransfer[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(highlightId);
  const [showCreate, setShowCreate] = useState(false);

  const load = useCallback(async (dir: Direction) => {
    setLoading(true);
    const res = await listTransfers(dir);
    setTransfers(res.success ? res.data.items : []);
    setLoading(false);
  }, []);

  useEffect(() => { void load(direction); }, [direction, load]);

  // 从站内通知带 ?id= 进来：直接停在收到的那一条
  useEffect(() => {
    if (!highlightId) return;
    setDirection('received');
    setSelectedId(highlightId);
  }, [highlightId]);

  const changeDirection = (next: Direction) => {
    if (next === direction) return;
    setTransfers([]);
    setSelectedId(null);
    setDirection(next);
  };

  const handleCreated = useCallback(() => {
    setShowCreate(false);
    setSelectedId(null);
    if (direction === 'sent') void load('sent');
    else setDirection('sent');
  }, [direction, load]);

  const selected = transfers.find((t) => t.id === selectedId) ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="数据分享"
        tabs={[
          { key: 'received', label: '收到的', icon: <Inbox size={14} /> },
          { key: 'sent', label: '发出的', icon: <ArrowUpRight size={14} /> },
        ]}
        activeTab={direction}
        onTabChange={(key) => changeDirection(key as Direction)}
        actions={(
          <Button size="sm" variant="primary" onClick={() => setShowCreate(true)}>
            <Send size={14} />
            发起分享
          </Button>
        )}
      />

      {loading && transfers.length === 0 ? (
        <MapSectionLoader text="正在读取分享记录…" />
      ) : transfers.length === 0 ? (
        <EmptyState
          icon={direction === 'received' ? <Inbox size={28} /> : <Send size={28} />}
          title={direction === 'received' ? '还没有人分享数据给你' : '你还没有分享过数据'}
          description="工作区、提示词和参考图配置都可以分享给同事。对方收到通知并接受后，系统会复制一份到对方账户，7 天内有效。"
          action={direction === 'sent' && (
            <Button size="sm" variant="secondary" onClick={() => setShowCreate(true)}>发起分享</Button>
          )}
        />
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-8 lg:grid-cols-[minmax(300px,400px)_minmax(0,1fr)]">
          <div className={`min-h-0 overflow-y-auto ${selected ? 'hidden lg:block' : ''}`} style={{ overscrollBehavior: 'contain' }}>
            {transfers.map((t) => (
              <TransferRow key={t.id} transfer={t} direction={direction} selected={t.id === selectedId} onClick={() => setSelectedId(t.id)} />
            ))}
          </div>
          <div className={`min-h-0 overflow-y-auto ${selected ? '' : 'hidden lg:flex'}`} style={{ overscrollBehavior: 'contain' }}>
            {selected ? (
              <TransferDetail
                transfer={selected}
                direction={direction}
                onBack={() => setSelectedId(null)}
                onAction={() => { setSelectedId(null); void load(direction); }}
              />
            ) : (
              <EmptyState title="选择一条分享记录" description="这里会显示分享的内容、留言和处理结果。" />
            )}
          </div>
        </div>
      )}

      <CreateTransferDialog open={showCreate} onOpenChange={setShowCreate} onCreated={handleCreated} />
    </div>
  );
}

// =================== Transfer Row ===================

function TransferRow({ transfer: t, direction, selected, onClick }: {
  transfer: AccountDataTransfer;
  direction: Direction;
  selected: boolean;
  onClick: () => void;
}) {
  const status = STATUS_MAP[t.status] ?? { label: t.status, variant: 'subtle' as const, icon: Clock };
  const isExpired = new Date(t.expiresAt) < new Date() && t.status === 'pending';
  return (
    <ListRow
      title={direction === 'received' ? t.senderUserName : (t.receiverUserName ?? t.receiverUserId)}
      meta={[`${t.items.length} 项`, relativeTime(t.createdAt)]}
      trailing={<Badge variant={isExpired ? 'subtle' : status.variant} size="sm">{isExpired ? '已过期' : status.label}</Badge>}
      selected={selected}
      onClick={onClick}
    />
  );
}

// =================== Transfer Detail ===================

function TransferDetail({
  transfer: t,
  direction,
  onBack,
  onAction,
}: {
  transfer: AccountDataTransfer;
  direction: Direction;
  onBack: () => void;
  onAction: () => void;
}) {
  const [actionLoading, setActionLoading] = useState(false);
  const status = STATUS_MAP[t.status] ?? { label: t.status, variant: 'subtle' as const, icon: Clock };
  const isExpired = new Date(t.expiresAt) < new Date() && t.status === 'pending';
  const StatusIcon = isExpired ? Clock : status.icon;

  const handleAccept = async () => {
    setActionLoading(true);
    const res = await acceptTransfer(t.id);
    setActionLoading(false);
    if (res.success) onAction();
  };

  const handleReject = async () => {
    setActionLoading(true);
    await rejectTransfer(t.id);
    setActionLoading(false);
    onAction();
  };

  const handleCancel = async () => {
    setActionLoading(true);
    await cancelTransfer(t.id);
    setActionLoading(false);
    onAction();
  };

  return (
    <div className="flex w-full flex-col gap-6">
      <div>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <button type="button" onClick={onBack} className="mb-2 cursor-pointer text-[13px] text-token-secondary lg:hidden">返回列表</button>
            <h2 className="truncate text-[20px] font-semibold text-token-primary">
              {direction === 'received' ? t.senderUserName : (t.receiverUserName ?? t.receiverUserId)}
            </h2>
            <p className="mt-1 text-[13px] text-token-muted">
              {direction === 'received' ? '分享给你' : '接收你的分享'}，{fmtDate(t.createdAt)}，
              {isExpired ? `已于 ${fmtDate(t.expiresAt)} 过期` : `有效期至 ${fmtDate(t.expiresAt)}`}
            </p>
          </div>
          <Badge variant={isExpired ? 'subtle' : status.variant} icon={<StatusIcon size={11} />}>
            {isExpired ? '已过期' : status.label}
          </Badge>
        </div>
        {t.message && <p className="mt-3 text-[14px] leading-relaxed text-token-secondary">{t.message}</p>}
      </div>

      {/* Items */}
      <div>
        <h3 className="mb-1 text-[13px] font-semibold text-token-secondary">分享内容 {t.items.length} 项</h3>

        <div>
          {t.items.map((item, i) => {
            const Icon = SOURCE_ICON[item.sourceType] ?? Package;

            return (
              <div
                key={i}
                className="flex items-center gap-3 border-b border-token-subtle py-3 last:border-b-0"
              >
                <Icon size={16} className="shrink-0 text-token-muted" />
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium truncate text-token-primary">
                    {item.displayName}
                  </div>
                  {item.previewInfo && (
                    <div className="text-[11px] mt-0.5 text-token-muted">{item.previewInfo}</div>
                  )}
                </div>
                {item.appKeyDisplayName && (
                  <Badge variant="subtle" size="sm">
                    {item.appKeyDisplayName}
                  </Badge>
                )}
                {item.cloneStatus === 'success' && <CheckCircle2 size={15} style={{ color: 'rgba(34, 197, 94, 0.8)' }} />}
                {item.cloneStatus === 'failed' && (
                  <span className="flex items-center gap-1">
                    <XCircle size={15} style={{ color: 'rgba(239, 68, 68, 0.8)' }} />
                    {item.cloneError && (
                      <span className="text-[10px] max-w-[100px] truncate" style={{ color: 'rgba(239, 68, 68, 0.8)' }}>{item.cloneError}</span>
                    )}
                  </span>
                )}
                {item.cloneStatus === 'source_missing' && (
                  <Badge variant="warning" size="sm">源已删除</Badge>
                )}
              </div>
            );
          })}
        </div>

        {t.result && (
          <p className="mt-4 flex flex-wrap items-center gap-x-4 text-[13px] text-token-muted">
            <span style={{ color: 'var(--accent-fg-success)' }}>成功 {t.result.successCount}</span>
            {t.result.failedCount > 0 && <span style={{ color: 'var(--accent-fg-danger)' }}>失败 {t.result.failedCount}</span>}
            {t.result.skippedCount > 0 && <span>跳过 {t.result.skippedCount}</span>}
            {t.result.totalAssetsCopied > 0 && <span>复制图片 {t.result.totalAssetsCopied} 张</span>}
          </p>
        )}
      </div>

      {/* Actions */}
      {t.status === 'pending' && !isExpired && (
        <div className="flex gap-2">
          {direction === 'received' && (
            <>
              <Button variant="primary" onClick={handleAccept} disabled={actionLoading} size="sm">
                <Check className="w-3.5 h-3.5" />
                {actionLoading ? '处理中...' : '接受并复制'}
              </Button>
              <Button variant="secondary" onClick={handleReject} disabled={actionLoading} size="sm">
                <X className="w-3.5 h-3.5" />
                拒绝
              </Button>
            </>
          )}
          {direction === 'sent' && (
            <Button variant="secondary" onClick={handleCancel} disabled={actionLoading} size="sm">
              取消分享
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// UserSearchSelect 已提取为公共组件: @/components/UserSearchSelect

// =================== Create Transfer Dialog ===================

function CreateTransferDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [receiverUserId, setReceiverUserId] = useState('');
  const [message, setMessage] = useState('');

  const [workspaces, setWorkspaces] = useState<ShareableWorkspace[]>([]);
  const [prompts, setPrompts] = useState<ShareablePrompt[]>([]);
  const [refImages, setRefImages] = useState<ShareableRefImage[]>([]);
  const [loadingData, setLoadingData] = useState(true);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const currentUser = useAuthStore((s) => s.user);

  useEffect(() => {
    if (!open) return;
    // Reset state when dialog opens
    setReceiverUserId('');
    setMessage('');
    setSelectedIds(new Set());
    setSearchQuery('');

    (async () => {
      setLoadingData(true);
      const [usersRes, wsRes, configRes] = await Promise.all([
        getUsers({ page: 1, pageSize: 200 }),
        listMyWorkspaces(),
        listMyConfigs(),
      ]);
      if (usersRes.success) setUsers(usersRes.data.items.filter((u) => u.userId !== currentUser?.userId && u.status === 'Active'));
      if (wsRes.success) setWorkspaces(wsRes.data.items);
      if (configRes.success) {
        setPrompts(configRes.data.prompts);
        setRefImages(configRes.data.refImages);
      }
      setLoadingData(false);
    })();
  }, [open, currentUser?.userId]);

  const toggle = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = (keys: string[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = keys.every(k => next.has(k));
      keys.forEach(k => { if (allSelected) next.delete(k); else next.add(k); });
      return next;
    });
  };

  // Filter items by search query
  const q = searchQuery.trim().toLowerCase();
  const literaryWs = workspaces.filter((w) => w.scenarioType === 'article-illustration');
  const visualWs = workspaces.filter((w) => w.scenarioType !== 'article-illustration');

  const filteredLiteraryWs = q ? literaryWs.filter(w => w.title.toLowerCase().includes(q)) : literaryWs;
  const filteredVisualWs = q ? visualWs.filter(w => w.title.toLowerCase().includes(q)) : visualWs;
  const filteredPrompts = q ? prompts.filter(p => p.title.toLowerCase().includes(q)) : prompts;
  const filteredRefImages = q ? refImages.filter(r => r.name.toLowerCase().includes(q)) : refImages;

  const handleSubmit = async () => {
    if (!receiverUserId || selectedIds.size === 0) return;
    setSubmitting(true);

    const items = Array.from(selectedIds).map((key) => {
      const [sourceType, ...rest] = key.split(':');
      const sourceId = rest.join(':');
      const ws = workspaces.find((w) => w.id === sourceId);
      return {
        sourceType,
        sourceId,
        appKey: ws?.scenarioType === 'article-illustration' ? 'literary-agent' : undefined,
      };
    });

    const res = await createTransfer({ receiverUserId, message: message.trim() || undefined, items });
    setSubmitting(false);
    if (res.success) onCreated();
  };

  const selectedReceiver = users.find(u => u.userId === receiverUserId);
  const totalItems = literaryWs.length + visualWs.length + prompts.length + refImages.length;

  const content = (
    <div className="flex flex-col gap-0" style={{ maxHeight: '65vh' }}>
      {loadingData ? (
        <div className="flex items-center justify-center py-16">
          <MapSpinner size={20} color="var(--text-muted)" />
        </div>
      ) : (
        <>
          {/* Recipient + Message */}
          <div className="space-y-4 pb-4 border-b border-token-nested">
            <section className="space-y-2">
              <div className="text-[13px] font-semibold text-token-secondary">
                接收人
              </div>
              <UserSearchSelect
                users={users}
                value={receiverUserId}
                onChange={setReceiverUserId}
                placeholder="搜索用户名或昵称..."
              />
              {selectedReceiver && (
                <div
                  className="flex items-center gap-2.5 px-3 py-2 rounded-[8px]"
                  style={{ background: 'rgba(34,197,94,0.06)', border: '1px solid rgba(34,197,94,0.15)' }}
                >
                  <img
                    src={resolveAvatarUrl({ username: selectedReceiver.username, userType: selectedReceiver.userType, botKind: selectedReceiver.botKind, avatarFileName: selectedReceiver.avatarFileName })}
                    alt=""
                    className="w-7 h-7 rounded-full object-cover shrink-0"
                    referrerPolicy="no-referrer"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[12px] font-semibold text-token-primary">
                        {selectedReceiver.displayName}
                      </span>
                      <span className="text-[11px] text-token-muted">
                        @{selectedReceiver.username}
                      </span>
                      {(() => {
                        const rm = getRoleMeta(selectedReceiver.role);
                        return (
                          <span
                            className="inline-flex items-center gap-0.5 text-[9px] font-bold px-1 py-px rounded-[3px]"
                            style={{ background: rm.bg, border: `1px solid ${rm.border}`, color: rm.color }}
                          >
                            <rm.icon size={9} />
                            {rm.label}
                          </span>
                        );
                      })()}
                    </div>
                    <div className="text-[11px] mt-0.5" style={{ color: 'rgba(34,197,94,0.8)' }}>
                      将发送系统通知给此用户
                    </div>
                  </div>
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="text-[13px] font-semibold text-token-secondary">
                附言 <span className="normal-case font-normal">(可选)</span>
              </div>
              <input
                type="text"
                className="w-full rounded-[10px] px-3.5 py-2.5 text-[13px] outline-none transition-all duration-200 focus:ring-1 bg-token-input border border-token-nested text-token-primary"
                placeholder="例如：我要换账号了，数据给你"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
            </section>
          </div>

          {/* Search + Data Selection */}
          <div className="flex-1 min-h-0 overflow-y-auto pt-4 space-y-4">
            {/* Search bar */}
            {totalItems > 6 && (
              <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-token-muted" />
                <input
                  type="text"
                  className="w-full rounded-[10px] pl-9 pr-3.5 py-2 text-[13px] outline-none transition-all duration-200 focus:ring-1 bg-token-input border border-token-nested text-token-primary"
                  placeholder="搜索工作区、提示词、参考图..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            )}

            {/* Literary workspaces */}
            {filteredLiteraryWs.length > 0 && (
              <DataSection
                title="文学创作"
                count={filteredLiteraryWs.length}
                selectedCount={filteredLiteraryWs.filter(w => selectedIds.has(`workspace:${w.id}`)).length}
                onToggleAll={() => toggleAll(filteredLiteraryWs.map(w => `workspace:${w.id}`))}
              >
                {filteredLiteraryWs.map(ws => (
                  <WorkspaceCheckItem
                    key={ws.id}
                    ws={ws}
                    checked={selectedIds.has(`workspace:${ws.id}`)}
                    onChange={() => toggle(`workspace:${ws.id}`)}
                  />
                ))}
              </DataSection>
            )}

            {/* Visual workspaces */}
            {filteredVisualWs.length > 0 && (
              <DataSection
                title="视觉创作"
                count={filteredVisualWs.length}
                selectedCount={filteredVisualWs.filter(w => selectedIds.has(`workspace:${w.id}`)).length}
                onToggleAll={() => toggleAll(filteredVisualWs.map(w => `workspace:${w.id}`))}
                grid
              >
                {filteredVisualWs.map(ws => (
                  <WorkspaceCheckItem
                    key={ws.id}
                    ws={ws}
                    checked={selectedIds.has(`workspace:${ws.id}`)}
                    onChange={() => toggle(`workspace:${ws.id}`)}
                  />
                ))}
              </DataSection>
            )}

            {/* Configs */}
            {(filteredPrompts.length > 0 || filteredRefImages.length > 0) && (
              <DataSection
                title="配置资源"
                count={filteredPrompts.length + filteredRefImages.length}
                selectedCount={
                  filteredPrompts.filter(p => selectedIds.has(`literary-prompt:${p.id}`)).length +
                  filteredRefImages.filter(r => selectedIds.has(`ref-image-config:${r.id}`)).length
                }
                onToggleAll={() => toggleAll([
                  ...filteredPrompts.map(p => `literary-prompt:${p.id}`),
                  ...filteredRefImages.map(r => `ref-image-config:${r.id}`),
                ])}
              >
                {filteredPrompts.map((p) => (
                  <ConfigCheckItem
                    key={p.id}
                    label={p.title}
                    badge="提示词"
                    icon={<PenLine size={13} style={{ color: 'rgba(245, 158, 11, 0.7)' }} />}
                    checked={selectedIds.has(`literary-prompt:${p.id}`)}
                    onChange={() => toggle(`literary-prompt:${p.id}`)}
                  />
                ))}
                {filteredRefImages.map((r) => (
                  <ConfigCheckItem
                    key={r.id}
                    label={r.name}
                    badge="参考图"
                    icon={<Image size={13} style={{ color: 'rgba(34, 197, 94, 0.7)' }} />}
                    checked={selectedIds.has(`ref-image-config:${r.id}`)}
                    onChange={() => toggle(`ref-image-config:${r.id}`)}
                  />
                ))}
              </DataSection>
            )}

            {/* Search empty state */}
            {q && filteredLiteraryWs.length === 0 && filteredVisualWs.length === 0 && filteredPrompts.length === 0 && filteredRefImages.length === 0 && (
              <div className="text-center py-8">
                <div className="text-[13px] text-token-muted">未找到匹配 "{searchQuery}" 的数据</div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="pt-4 flex items-center justify-between border-t border-token-nested">
            <div className="flex items-center gap-1.5">
              <Layers size={13} className="text-token-accent" />
              <span className="text-[12px] font-medium text-token-muted">
                已选择 <span className="text-token-primary">{selectedIds.size}</span> 项
              </span>
            </div>
            <Button
              onClick={handleSubmit}
              disabled={!receiverUserId || selectedIds.size === 0 || submitting}
              size="sm"
            >
              <Send className="w-3.5 h-3.5" />
              {submitting ? '发送中...' : '发送分享'}
            </Button>
          </div>
        </>
      )}
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="发起数据分享"
      content={content}
      maxWidth={640}
    />
  );
}

// =================== Data Section ===================

function DataSection({
  title,
  count,
  selectedCount,
  onToggleAll,
  children,
  grid,
}: {
  title: string;
  count: number;
  selectedCount: number;
  onToggleAll: () => void;
  children: React.ReactNode;
  /** Use 2-col grid layout (for workspace cards) instead of vertical list */
  grid?: boolean;
}) {
  return (
    <section>
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-3">
          <span className="text-[13px] font-semibold text-token-primary">{title}</span>
          <span className="text-[11px] text-token-muted">
            {selectedCount > 0 ? `${selectedCount}/${count}` : count}
          </span>
        </div>
        <button
          type="button"
          className="text-[11px] px-2 py-0.5 rounded-[6px] transition-colors hover-bg-soft text-token-accent"
          onClick={onToggleAll}
        >
          {selectedCount === count ? '取消全选' : '全选'}
        </button>
      </div>
      <div className={grid ? 'grid grid-cols-2 gap-3' : 'space-y-2'}>
        {children}
      </div>
    </section>
  );
}

// =================== Checkbox Items ===================

function WorkspaceCheckItem({ ws, checked, onChange }: { ws: ShareableWorkspace; checked: boolean; onChange: () => void }) {
  const hasCover = ws.coverAssets && ws.coverAssets.length > 0;
  const isLiterary = ws.scenarioType === 'article-illustration';
  const hasContentPreview = isLiterary && !!ws.contentPreview;
  const assets = ws.coverAssets ?? [];
  const n = assets.length;
  const wsRoute = ws.scenarioType === 'article-illustration'
    ? `/literary-agent/${ws.id}`
    : `/visual-agent/${ws.id}`;

  const Tile = ({ idx, style }: { idx: number; style?: React.CSSProperties }) => {
    const a = assets[idx];
    return a?.url ? (
      <img src={a.url} alt="" className="h-full w-full object-cover" style={style} loading="lazy" referrerPolicy="no-referrer" />
    ) : (
      <div className="h-full w-full" style={{ ...style, background: 'var(--nested-block-bg)' }} />
    );
  };

  const renderMosaic = () => {
    if (n === 1) return <img src={assets[0].url} alt="" className="absolute inset-0 h-full w-full object-cover" loading="lazy" referrerPolicy="no-referrer" />;
    if (n === 2) return (
      <div className="absolute inset-0 grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 2 }}>
        <Tile idx={0} /><Tile idx={1} />
      </div>
    );
    if (n === 3) return (
      <div className="absolute inset-0 grid" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)', gridTemplateRows: 'repeat(2, minmax(0, 1fr))', gap: 2 }}>
        <Tile idx={0} style={{ gridColumn: '1', gridRow: '1 / span 2' }} />
        <Tile idx={1} style={{ gridColumn: '2', gridRow: '1' }} />
        <Tile idx={2} style={{ gridColumn: '2', gridRow: '2' }} />
      </div>
    );
    return (
      <div className="absolute inset-0 grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gridTemplateRows: 'repeat(2, minmax(0, 1fr))', gap: 2 }}>
        <Tile idx={0} /><Tile idx={1} /><Tile idx={2} /><Tile idx={3} />
      </div>
    );
  };

  // --- Literary workspace: horizontal card layout ---
  if (isLiterary) {
    return (
      <label
        className="group cursor-pointer block rounded-[12px] overflow-hidden transition-all duration-200"
        style={{
          background: 'var(--nested-block-bg)',
          border: `1px solid ${checked ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,

        }}
      >
        <input type="checkbox" checked={checked} onChange={onChange} className="sr-only" />
        <div className="flex items-start gap-0">
          {/* Checkbox + Icon area */}
          <div className="shrink-0 w-10 flex flex-col items-center gap-1.5 py-3 pl-2.5">
            <div
              className="w-[18px] h-[18px] rounded-[5px] flex items-center justify-center transition-all duration-150"
              style={{
                background: checked ? 'var(--accent-primary-solid)' : 'transparent',
                border: `1.5px solid ${checked ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,
              }}
            >
              {checked && <Check size={11} style={{ color: '#fff' }} />}
            </div>
          </div>

          {/* Content area */}
          <div className="flex-1 min-w-0 py-2.5 pr-3">
            {/* Header: title + meta */}
            <div className="flex items-center gap-2.5 mb-1.5">
              <PenLine size={14} className="shrink-0" style={{ color: 'rgba(245,158,11,0.7)' }} />
              <span className="text-[13px] font-semibold truncate text-token-primary">
                {ws.title || '未命名'}
              </span>
              <span className="text-[11px] shrink-0 ml-auto text-token-muted">
                {ws.assetCount} 张图
              </span>
            </div>

            {/* Content preview */}
            {hasContentPreview && (
              <div
                className="text-[11px] leading-[1.6] rounded-[8px] px-2.5 py-2"
                style={{
                  color: 'var(--text-secondary)',
                  background: 'var(--nested-block-bg)',
                  border: '1px solid transparent',
                  display: '-webkit-box',
                  WebkitLineClamp: 3,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                {ws.contentPreview}
              </div>
            )}

            {/* Folder */}
            {ws.folderName && (
              <div className="text-[10px] mt-1.5 text-token-muted">
                {ws.folderName}
              </div>
            )}
          </div>

          {/* Jump link */}
          <a
            href={wsRoute}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 w-7 h-7 mt-2.5 mr-2 rounded-[6px] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-150"
            style={{ background: 'var(--nested-block-bg)', color: 'var(--text-secondary)' }}
            onClick={(e) => e.stopPropagation()}
            title="在新标签页打开"
          >
            <ExternalLink size={11} />
          </a>
        </div>
      </label>
    );
  }

  // --- Visual workspace: card with cover image ---
  return (
    <label className="group cursor-pointer block">
      <input type="checkbox" checked={checked} onChange={onChange} className="sr-only" />

      {/* Cover area */}
      <div
        className="aspect-[4/3] w-full relative overflow-hidden rounded-[10px] transition-all duration-200"
        style={{
          background: 'var(--nested-block-bg)',
          border: `1px solid ${checked ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,

        }}
      >
        {hasCover && renderMosaic()}

        {/* Checkbox overlay - top left */}
        <div className="absolute top-2 left-2 z-10">
          <div
            className="w-5 h-5 rounded-[5px] flex items-center justify-center transition-all duration-150"
            style={{
              background: checked ? 'var(--accent-primary-solid)' : 'rgba(0,0,0,0.5)',
              border: `1.5px solid ${checked ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,
              backdropFilter: 'blur(4px)',
              WebkitBackdropFilter: 'blur(4px)',
            }}
          >
            {checked && <Check size={12} style={{ color: '#fff' }} />}
          </div>
        </div>

        {/* Jump link - top right */}
        <a
          href={wsRoute}
          target="_blank"
          rel="noopener noreferrer"
          className="absolute top-2 right-2 z-10 w-6 h-6 rounded-[6px] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-150"
          style={{ background: 'rgba(0,0,0,0.5)', color: 'rgba(255,255,255,0.8)', backdropFilter: 'blur(4px)', WebkitBackdropFilter: 'blur(4px)' }}
          onClick={(e) => e.stopPropagation()}
          title="在新标签页打开"
        >
          <ExternalLink size={11} />
        </a>

        {/* No-cover placeholder */}
        {!hasCover && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5">
            <Layers size={22} className="text-token-muted" />
            <span className="text-[10px] text-token-muted opacity-50">暂无图片</span>
          </div>
        )}

        {/* Bottom gradient overlay for title readability */}
        {hasCover && (
          <div
            className="absolute inset-x-0 bottom-0 h-12 pointer-events-none"
            style={{ background: 'linear-gradient(to top, rgba(0,0,0,0.6) 0%, transparent 100%)' }}
          />
        )}
      </div>

      {/* Info below cover */}
      <div className="pt-2 px-0.5">
        <div className="text-[12px] font-semibold truncate text-token-primary">
          {ws.title || '未命名'}
        </div>
        <div className="text-[10px] flex items-center gap-1.5 mt-0.5 text-token-muted">
          <span>{ws.assetCount} 张图</span>
          {ws.folderName && <><span>·</span><span className="truncate">{ws.folderName}</span></>}
        </div>
      </div>
    </label>
  );
}

function ConfigCheckItem({
  label,
  badge,
  icon,
  checked,
  onChange,
}: {
  label: string;
  badge: string;
  icon: React.ReactNode;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <label
      className="flex items-center gap-3 rounded-[10px] px-3 py-2.5 cursor-pointer transition-all duration-150"
      style={{
        background: checked ? 'var(--bg-card-hover)' : 'var(--bg-input)',
        border: `1px solid ${checked ? 'var(--border-strong, var(--border-default))' : 'var(--nested-block-border)'}`,
      }}
    >
      <input type="checkbox" checked={checked} onChange={onChange} className="sr-only" />
      <div
        className="shrink-0 w-5 h-5 rounded-[5px] flex items-center justify-center transition-all duration-150"
        style={{
          background: checked ? 'var(--accent-primary-solid)' : 'transparent',
          border: `1.5px solid ${checked ? 'var(--accent-primary)' : 'var(--border-subtle)'}`,
        }}
      >
        {checked && <Check size={12} style={{ color: '#fff' }} />}
      </div>
      {icon}
      <span className="flex-1 text-[13px] truncate text-token-primary">{label}</span>
      <Badge variant="subtle" size="sm">{badge}</Badge>
    </label>
  );
}
