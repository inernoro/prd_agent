import { useEffect, useState } from 'react';
import { listPublicSubmissions, type SubmissionItem } from '@/services/real/submissions';
import { useAuthStore } from '@/stores/authStore';

const timeOf = (item: SubmissionItem) => Date.parse(item.activityAt || item.createdAt) || 0;

/** 别人最近公开的作品，每人只留最新一件：要看见的是有哪些人在做事，不是谁做得多。 */
export function pickColleagueWorks(items: SubmissionItem[] | null | undefined, myId: string | undefined, limit: number): SubmissionItem[] {
  const seen = new Set(myId ? [myId] : []);
  return (items ?? [])
    .filter((item) => item.ownerUserName?.trim() && item.title?.trim())
    .sort((a, b) => timeOf(b) - timeOf(a))
    .filter((item) => !seen.has(item.ownerUserId) && seen.add(item.ownerUserId))
    .slice(0, limit);
}

/** 读取中是 null；没有或没取到都是空列表，页面照旧显示自己的动态。 */
export function useColleagueWorks(limit: number): SubmissionItem[] | null {
  const myId = useAuthStore((s) => s.user?.userId);
  const [works, setWorks] = useState<SubmissionItem[] | null>(null);
  useEffect(() => {
    let alive = true;
    listPublicSubmissions({ limit: 50 })
      .then((res) => { if (alive) setWorks(res.success ? pickColleagueWorks(res.data?.items, myId, limit) : []); })
      .catch(() => { if (alive) setWorks([]); });
    return () => { alive = false; };
  }, [myId, limit]);
  return works;
}
