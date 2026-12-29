import { lazy, Suspense } from 'react';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { useWorkPreview } from './useWorkPreview';
import { PersonLine } from '@/components/ui/PersonLine';
import type { SubmissionItem } from '@/services/real/submissions';

const SubmissionDetailModal = lazy(() => import('./SubmissionDetailModal').then((m) => ({ default: m.SubmissionDetailModal })));

/** 谁、做了什么、什么时候。一人一行，点开就是那件作品。 */
export function ColleagueWorks({ items }: { items: SubmissionItem[] }) {
  const [opened, setOpened] = useWorkPreview('submission');
  return (
    <>
      <ul className="m-0 list-none p-0">
        {items.map((item) => (
          <li key={item.id}>
            <PersonLine name={item.ownerUserName} avatar={item.ownerAvatarFileName} at={item.activityAt || item.createdAt}
              title={`${item.ownerUserName}：${item.title}`} onClick={() => setOpened(item.id)}>
              {item.contentType === 'literary' ? '写了' : '画了'}「{item.title}」
            </PersonLine>
          </li>
        ))}
      </ul>
      {opened && <Suspense fallback={<MapSectionLoader text="正在打开作品…" />}><SubmissionDetailModal submissionId={opened} onClose={() => setOpened(null)} /></Suspense>}
    </>
  );
}
