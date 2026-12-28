import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BookOpen } from 'lucide-react';
import { getProjectLessons, type ProjectLesson } from '@/services/real/projectLessons';

export function useProjectLessons() {
  const [items, setItems] = useState<ProjectLesson[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);
    void getProjectLessons(signal).then(result => {
      if (signal.aborted) return;
      if (!result.success) { setFailed(true); return; }
      setItems(result.data.items);
    }).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);
  return { items, failed, retry: () => setAttempt(n => n + 1) };
}

export function ProjectLessonLinks({ preview }: { preview?: string }) {
  const { items } = useProjectLessons();
  // 项目对话只展示与已核对的预览页面相符的课，项目选择页展示当前开放的课。
  return items?.filter(item => !preview || item.entryUrl === preview).map(item =>
    <Link key={item.id} to={'/learn/' + encodeURIComponent(item.id)} state={{ fromProject: true }}
      className="inline-flex min-h-11 min-w-0 items-center gap-1.5 text-sm text-token-primary underline underline-offset-4 md:min-h-8">
      <BookOpen size={15} className="shrink-0" />
      <span className="truncate">{preview ? '用账号学习' : '互动课 · ' + item.title}</span>
    </Link>) ?? null;
}
