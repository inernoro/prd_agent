import { PersonAvatar } from '@/components/ui/PersonAvatar';
import type { SubmissionCreator } from '@/services/real/submissions';

/** 一排公开过作品的同事。点一个只看 TA 的，再点一次恢复。 */
export function CreatorFilterRow({ creators, selectedUserId, onSelect, loading }: {
  creators: SubmissionCreator[];
  selectedUserId: string | null;
  onSelect: (userId: string | null) => void;
  loading?: boolean;
}) {
  return (
    <div data-tour-id="showcase-creators" aria-label="按作者看" role="group" aria-busy={loading || undefined}
      className="nav-scroll-hidden flex h-9 shrink-0 items-center gap-1 overflow-x-auto" style={{ overscrollBehaviorX: 'contain' }}>
      {creators.map((creator) => {
        const active = selectedUserId === creator.ownerUserId;
        return (
          <button key={creator.ownerUserId} type="button" className="creator-chip" aria-pressed={active}
            title={`${creator.ownerUserName}，${creator.submissionCount} 件作品`} onClick={() => onSelect(active ? null : creator.ownerUserId)}>
            <PersonAvatar name={creator.ownerUserName} file={creator.ownerAvatarFileName} size={24} />
            {creator.ownerUserName}
          </button>
        );
      })}
    </div>
  );
}
