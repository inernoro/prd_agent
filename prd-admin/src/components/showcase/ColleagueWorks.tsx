import { lazy, Suspense, useState } from 'react';
import { PersonAvatar } from '@/components/ui/PersonAvatar';
import { RelativeTime } from '@/components/ui/RelativeTime';
import type { SubmissionItem } from '@/services/real/submissions';
import './colleague-works.css';

const SubmissionDetailModal = lazy(() => import('./SubmissionDetailModal').then((m) => ({ default: m.SubmissionDetailModal })));

/** 谁、做了什么、什么时候。一人一行，点开就是那件作品。 */
export function ColleagueWorks({ items }: { items: SubmissionItem[] }) {
  const [opened, setOpened] = useState<string | null>(null);
  return (
    <>
      <ul className="colleague-works">
        {items.map((item) => (
          <li key={item.id}>
            <button type="button" onClick={() => setOpened(item.id)} title={`${item.ownerUserName}：${item.title}`}>
              <PersonAvatar name={item.ownerUserName} file={item.ownerAvatarFileName} size={22} />
              <span className="colleague-works-line">
                <b>{item.ownerUserName}</b>{item.contentType === 'literary' ? ' 写了' : ' 画了'}「{item.title}」
              </span>
              <time dateTime={item.activityAt || item.createdAt}><RelativeTime value={item.activityAt || item.createdAt} refreshIntervalMs={0} /></time>
            </button>
          </li>
        ))}
      </ul>
      {opened && <Suspense fallback={null}><SubmissionDetailModal submissionId={opened} onClose={() => setOpened(null)} /></Suspense>}
    </>
  );
}
