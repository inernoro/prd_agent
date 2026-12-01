import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { listCourses } from '@/services/real/learningCourses';
import { Act } from './primitives';
import type { CourseSummary } from './types';
import { Cover } from './visuals';
import './learningCourse.css';

/* 学习中心的「课程」区：左边课程名、一句说明与开始按钮，右边课程目录（灰色编号，下一课一个圆点）。 */
export function CourseShelf() {
  const navigate = useNavigate();
  const [items, setItems] = useState<CourseSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void listCourses().then(res => (res.success ? setItems(res.data.items) : setError(res.error?.message ?? '课程列表没有加载出来'))); }, []);

  if (error) return <div className="t-xs" style={{ color: 'var(--text-muted)' }}>课程暂时没加载出来（{error}），稍后刷新即可，短教程不受影响。</div>;
  if (!items?.length) return null;
  const go = (c: CourseSummary, lessonId?: string) => navigate(`/learning-center/courses/${encodeURIComponent(c.id)}${lessonId ? `?lesson=${encodeURIComponent(lessonId)}` : ''}`);
  return (
    <div className="flex flex-col gap-3" data-tour-id="learning-courses" data-lc-ready="center">
      {items.map(c => {
        const nextIdx = c.lessons.findIndex(l => l.id === c.progress.nextLessonId);
        return (
          <div key={c.id} className="lc-banner lc-paper">
            <div className="lc-banner-cover"><Cover title={c.title} kicker={c.origin?.template ?? '课程'} lessons={c.lessonCount} templateId={c.origin?.templateId} size="l" tilt={-2} /></div>
            <div className="flex flex-col items-start gap-4">
              <span className="t-s t-mute">{c.lessonCount} 课 · 约 {c.minutes} 分钟{c.origin ? ` · ${c.origin.author}用教程智能体制作` : ''}{c.wip ? ' · 试运行' : ''}</span>
              <h2 className="t-xl">{c.title}</h2>
              <p className="t-mute">{c.subtitle}</p>
              <Act tone="primary" data-lc="course-card" onClick={() => go(c, c.progress.nextLessonId)}>
                {c.progress.lessonsDone > 0 ? '继续学习' : '开始学习'}<ArrowRight size={16} />
              </Act>
            </div>
            <ul className="lc-outline">
              {c.lessons.map((l, i) => (
                <li key={l.id}>
                  <button type="button" className="lc-outline-row" aria-current={i === nextIdx} data-status={i < c.progress.lessonsDone ? 'done' : undefined} onClick={() => go(c, l.id)}>
                    <span className="lc-outline-dot" /><span className="lc-outline-no">{String(i + 1).padStart(2, '0')}</span><span className="truncate">{l.shortTitle}</span><span />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
