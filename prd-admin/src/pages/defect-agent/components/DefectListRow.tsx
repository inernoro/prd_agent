import { useShallow } from 'zustand/react/shallow';
import { useState } from 'react';
import { Button } from '@/components/design/Button';
import { useDefectStore } from '@/stores/defectStore';
import { useAuthStore } from '@/stores/authStore';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { deleteDefect, closeDefect } from '@/services';
import { toast } from '@/lib/toast';
import type { DefectReport } from '@/services/contracts/defectAgent';
import { DefectStatus, DefectSeverity } from '@/services/contracts/defectAgent';
import {
  Trash2, Check,
  AlertTriangle, AlertCircle, Info, MinusCircle,
  Paperclip, Image,
} from 'lucide-react';
import { ImagePreviewDialog } from '@/components/ui/ImagePreviewDialog';
import { resolveAvatarUrl } from '@/lib/avatar';
import { UserAvatar } from '@/components/ui/UserAvatar';
import { formatDefectTitle } from '@/lib/defectTitle';

interface DefectListRowProps {
  defect: DefectReport;
  isRead: boolean;
}

const severityConfig: Record<string, { label: string; color: string; icon: typeof AlertTriangle }> = {
  [DefectSeverity.Critical]: { label: '致命', color: 'var(--semantic-danger-text)', icon: AlertTriangle },
  [DefectSeverity.Major]: { label: '严重', color: 'var(--semantic-orange-text)', icon: AlertCircle },
  [DefectSeverity.Minor]: { label: '一般', color: 'var(--text-muted)', icon: Info },
  [DefectSeverity.Trivial]: { label: '轻微', color: 'var(--border-default)', icon: MinusCircle },
};

function formatDate(iso: string | null | undefined) {
  const s = String(iso ?? '').trim();
  if (!s) return '';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}天前`;
  return d.toLocaleDateString();
}

export function DefectListRow({ defect, isRead }: DefectListRowProps) {
  const { selectedDefectId, setSelectedDefectId, removeDefectFromList, updateDefectInList, loadStats } = useDefectStore(useShallow((s) => ({ selectedDefectId: s.selectedDefectId, setSelectedDefectId: s.setSelectedDefectId, removeDefectFromList: s.removeDefectFromList, updateDefectInList: s.updateDefectInList, loadStats: s.loadStats })));
  const userId = useAuthStore((s) => s.user?.userId);
  const isMobile = useIsMobile();
  const [deleting, setDeleting] = useState(false);
  const [completing, setCompleting] = useState(false);

  const isSelected = selectedDefectId === defect.id;
  const title = formatDefectTitle(defect.title, defect.rawContent);
  const severity = severityConfig[defect.severity] || severityConfig[DefectSeverity.Minor];
  const SeverityIcon = severity.icon;
  const reporterDisplayName = defect.reporterName || '未知';
  const assigneeDisplayName = defect.assigneeName || '未指派';
  const assigneeAvatarUrl = resolveAvatarUrl({ avatarFileName: defect.assigneeAvatarFileName ?? undefined });

  const isArchived = defect.status === DefectStatus.Closed || defect.status === DefectStatus.Rejected;
  const attachmentCount = (defect.attachments || []).length;
  const imageAttachments = (defect.attachments || []).filter((a) => a.mimeType?.startsWith('image/'));
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);

  // 未读/已读状态标签逻辑（与 DefectCard 相同）
  const currentRole =
    userId && defect.reporterId === userId
      ? 'reporter'
      : userId && defect.assigneeId === userId
      ? 'assignee'
      : null;
  const oppositeRole = currentRole === 'reporter' ? 'assignee' : currentRole === 'assignee' ? 'reporter' : null;
  const myUnread = currentRole === 'reporter'
    ? defect.reporterUnread
    : currentRole === 'assignee'
    ? defect.assigneeUnread
    : undefined;
  const peerUnread = oppositeRole === 'reporter'
    ? defect.reporterUnread
    : oppositeRole === 'assignee'
    ? defect.assigneeUnread
    : undefined;

  const lastCommentByMe = defect.lastCommentBy === currentRole;
  const lastCommentByPeer = defect.lastCommentBy === oppositeRole;

  let lastActor: 'me' | 'peer' | null = null;
  let lastAction: 'comment' | 'read' | 'create' | null = null;

  if (lastCommentByMe) {
    if (peerUnread === false) { lastActor = 'peer'; lastAction = 'read'; }
    else { lastActor = 'me'; lastAction = 'comment'; }
  } else if (lastCommentByPeer) {
    if (myUnread === false) { lastActor = 'me'; lastAction = 'read'; }
    else { lastActor = 'peer'; lastAction = 'comment'; }
  } else {
    if (currentRole === 'reporter') {
      if (peerUnread === false) { lastActor = 'peer'; lastAction = 'read'; }
      else { lastActor = 'me'; lastAction = 'create'; }
    } else if (currentRole === 'assignee') {
      if (myUnread === false) { lastActor = 'me'; lastAction = 'read'; }
      else { lastActor = 'peer'; lastAction = 'create'; }
    }
  }

  const showMyUnread = !isArchived && myUnread === true;

  const handleDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm('确定要删除此缺陷吗？此操作不可撤销。')) return;
    setDeleting(true);
    try {
      const res = await deleteDefect({ id: defect.id });
      if (res.success) { removeDefectFromList(defect.id); loadStats(); toast.success('缺陷已删除'); }
      else { toast.error(res.error?.message || '删除失败'); }
    } catch (e) { toast.error(String(e)); }
    finally { setDeleting(false); }
  };

  const handleComplete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setCompleting(true);
    try {
      const res = await closeDefect({ id: defect.id });
      if (res.success && res.data?.defect) { updateDefectInList(res.data.defect); toast.success('已完成'); loadStats(); }
      else { toast.error(res.error?.message || '操作失败'); }
    } catch (err) { toast.error(String(err)); }
    finally { setCompleting(false); }
  };

  // 只有轮到我做的事才带颜色，其余是旁注
  const status = ((): { label: string; color?: string } => {
    if (defect.status === DefectStatus.Resolved || defect.status === DefectStatus.Closed) return { label: '已完成' };
    if (isArchived) return { label: '已驳回' };
    if (defect.status === DefectStatus.Verifying) return { label: '待验收', color: currentRole === 'reporter' ? 'var(--semantic-info-text)' : undefined };
    if (showMyUnread) return currentRole === 'assignee' ? { label: '新缺陷', color: 'var(--semantic-danger-text)' } : { label: '新回复', color: 'var(--semantic-info-text)' };
    const who = lastActor === 'peer' ? '对方' : '';
    if (lastAction === 'comment') return { label: `${who}已回复` };
    if (lastAction === 'read') return { label: `${who}已读` };
    return { label: `${who}已提交` };
  })();

  // 手机上一行放不下这些列，标题会被挤没：标题独占一行，级别、状态、时间放下面
  if (isMobile) {
    return (
      <button type="button" className="flex w-full flex-col gap-1.5 px-2 py-3 text-left active:bg-token-nested" style={{ borderBottom: '1px solid var(--border-subtle)' }}
        aria-pressed={isSelected} onClick={() => setSelectedDefectId(isSelected ? null : defect.id)}>
        <span className="line-clamp-2 text-[15px] font-medium leading-[21px]" style={{ color: isRead ? 'var(--text-secondary)' : 'var(--text-primary)' }}>
          {!isRead && !isArchived && <span className="mr-2 inline-block h-2 w-2 rounded-full align-middle" style={{ background: 'var(--accent-fg-blue)' }} aria-label="未查看" />}
          {title}
        </span>
        <span className="flex w-full items-center gap-2 text-[12px] text-token-muted">
          <span className="inline-flex shrink-0 items-center gap-1"><SeverityIcon size={14} style={{ color: severity.color }} />{severity.label}</span>
          <span className="shrink-0" style={{ color: status.color }}>{status.label}</span>
          <span className="ml-auto shrink-0">{assigneeDisplayName} · {formatDate(defect.createdAt)}</span>
        </span>
      </button>
    );
  }

  return (
    <>
    <div
      role="button"
      tabIndex={0}
      className={[
        'group flex items-center gap-3 px-3 py-2.5 cursor-pointer select-none transition-colors',
        'hover-bg-soft',
        isSelected ? 'bg-token-nested' : '',
      ].join(' ')}
      style={{
        borderBottom: '1px solid var(--border-faint)',
      }}
      onClick={() => setSelectedDefectId(isSelected ? null : defect.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setSelectedDefectId(isSelected ? null : defect.id);
        }
      }}
    >
      <span className="inline-flex w-12 shrink-0 items-center gap-1.5 text-[12px] text-token-muted">
        <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: severity.color }} />
        {severity.label}
      </span>

      <span
        className={`min-w-0 flex-1 truncate text-[14px] ${isRead || isArchived ? 'text-token-secondary' : 'font-medium text-token-primary'}`}
        title={[defect.defectNo, title, isRead || isArchived ? '' : '未查看'].filter(Boolean).join(' · ')}
      >
        {title}
      </span>

      {/* 图片预览缩略图 */}
      {imageAttachments.length > 0 && (
        <div className="flex items-center gap-1 flex-shrink-0">
          {imageAttachments.slice(0, 2).map((att, idx) => (
            <div
              key={att.id}
              className="w-6 h-6 rounded overflow-hidden flex-shrink-0 cursor-pointer transition-all hover:ring-2 hover:ring-primary-500/50 hover:scale-110"
              style={{ background: 'rgba(128,128,128,0.1)', border: '1px solid rgba(128,128,128,0.15)' }}
              onClick={(e) => { e.stopPropagation(); setPreviewIndex(idx); setPreviewOpen(true); }}
              title="点击预览图片"
            >
              {att.url ? (
                <img src={att.url} alt={att.fileName} className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full flex items-center justify-center" style={{ color: 'var(--text-muted)' }}>
                  <Image size={10} />
                </div>
              )}
            </div>
          ))}
          {imageAttachments.length > 2 && (
            <span
              className="text-[10px] flex-shrink-0 cursor-pointer hover:underline"
              style={{ color: 'var(--text-muted)' }}
              onClick={(e) => { e.stopPropagation(); setPreviewIndex(0); setPreviewOpen(true); }}
            >
              +{imageAttachments.length - 2}
            </span>
          )}
        </div>
      )}

      {attachmentCount > imageAttachments.length && (
        <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-token-muted" title={`${attachmentCount} 个附件`}><Paperclip size={12} />{attachmentCount}</span>
      )}
      <span className="w-[76px] shrink-0 text-right text-[12px] text-token-muted" style={{ color: status.color }}>{status.label}</span>
      <span className="flex w-[92px] shrink-0 items-center gap-1.5 text-[12px] text-token-secondary" title={`${reporterDisplayName} 提交，${assigneeDisplayName} 处理`}>
        <UserAvatar src={assigneeAvatarUrl} alt="" className="h-5 w-5 shrink-0 rounded-full object-cover" />
        <span className="truncate">{assigneeDisplayName}</span>
      </span>
      <span className="w-[72px] shrink-0 text-right text-[12px] tabular-nums text-token-muted">{formatDate(defect.createdAt)}</span>

      {/* 操作按钮 */}
      <div
        className={[
          'flex items-center gap-1 flex-shrink-0',
          'opacity-0 pointer-events-none transition-opacity duration-100',
          'group-hover:opacity-100 group-hover:pointer-events-auto',
        ].join(' ')}
      >
        {(defect.status === DefectStatus.Resolved || defect.status === DefectStatus.Closed) ? (
          <Button
            size="xs"
            variant="secondary"
            className="h-5 w-5 p-0 rounded gap-0 hover:!bg-red-500/20"
            onClick={handleDelete}
            disabled={deleting}
            title="删除缺陷"
            style={{ color: 'rgba(255,100,100,0.9)' }}
          >
            <Trash2 size={10} />
          </Button>
        ) : (
          <Button
            size="xs"
            variant="secondary"
            className="h-5 w-5 p-0 rounded gap-0 hover-bg-soft"
            onClick={handleComplete}
            disabled={completing}
            title="完成"
            style={{ color: 'var(--text-primary)' }}
          >
            <Check size={10} />
          </Button>
        )}
      </div>
    </div>
    {imageAttachments.length > 0 && (
      <ImagePreviewDialog
        images={imageAttachments.map((a) => ({ url: a.url, alt: a.fileName }))}
        initialIndex={previewIndex}
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
      />
    )}
    </>
  );
}
