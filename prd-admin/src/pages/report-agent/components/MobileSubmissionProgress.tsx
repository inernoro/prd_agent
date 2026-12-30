import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { UserAvatar } from '@/components/ui/UserAvatar';
import { resolveAvatarUrl } from '@/lib/avatar';

type Member = {
  userId: string;
  userName?: string | null;
  avatarFileName?: string | null;
  statusLabel?: string;
};

type Props = {
  kind: '周报' | '月报';
  period: string;
  pending: number;
  submitted: number;
  expected?: number;
  overdue?: number;
  total: number;
  /** 无权查看全员时只传统计，不能从部分成员推算待交人数。 */
  members?: Member[];
};

export function MobileSubmissionProgress({ kind, period, pending, submitted, expected, overdue, total, members }: Props) {
  const [open, setOpen] = useState(false);
  const hasList = pending > 0 && !!members?.length;
  const title = pending ? `还有 ${pending} 人未交${kind}` : expected === 0 ? `本期无人需交${kind}` : `本期${kind}已交齐`;
  return (
    <section className="pt-1 pb-2" aria-label={`${kind}提交情况`}>
      {hasList ? (
        <button type="button" className="flex min-h-11 w-full items-center justify-between gap-2 text-left text-token-primary active:opacity-60"
          aria-label={`查看${kind}待交名单`} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <span className="text-[18px] font-semibold">{title}</span>
          <span className="flex shrink-0 items-center text-sm font-medium text-token-secondary">看名单<ChevronRight size={16} aria-hidden /></span>
        </button>
      ) : <h3 className="py-2 text-[18px] font-semibold text-token-primary">{title}</h3>}
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-token-secondary">
        <span>成员 {total}</span>
        {expected !== undefined && <span>应交 {expected}</span>}
        <span>已交 {submitted}</span>
        {overdue !== undefined && <span>超时 {overdue}</span>}
      </p>
      {hasList && (
        <MobileBottomSheet open={open} onClose={() => setOpen(false)} title={`${kind}待交名单`} note={period}>
          <ul className="px-5 pb-4">
            {members.map(member => (
              <li key={member.userId} className="flex min-h-14 items-center gap-3 py-2">
                <UserAvatar src={resolveAvatarUrl({ avatarFileName: member.avatarFileName ?? undefined })}
                  alt="" className="h-8 w-8 shrink-0 rounded-full object-cover" />
                <span className="min-w-0 flex-1 text-base font-semibold text-token-primary [overflow-wrap:anywhere]">{member.userName || member.userId}</span>
                <span className="shrink-0 text-sm text-token-secondary">{member.statusLabel || '未提交'}</span>
              </li>
            ))}
          </ul>
        </MobileBottomSheet>
      )}
    </section>
  );
}
