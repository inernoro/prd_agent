import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, ChevronLeft, List, RefreshCw } from 'lucide-react';
import { getCourse, saveLessonProgress } from '@/services/real/learningCourses';
import { ArticleLesson } from './ArticleLesson';
import { PdfLesson } from './PdfLesson';
import { FollowSteps } from './FollowSteps';
import { Act, SheetSkeleton } from './primitives';
import { MEDIA_ORDER, MEDIA_REGISTRY } from './registry';
import { VideoLesson } from './VideoLesson';
import type { Course, Lesson, LessonMediaKind } from './types';
import './learningCourse.css';

function unitOf(lesson: Lesson, kind: LessonMediaKind): string | null {
  const m = lesson.media;
  if (kind === 'video') return m.video ? MEDIA_REGISTRY.video.unit(m.video.durationSec) : null;
  if (kind === 'pdf') return m.pdf ? `第 ${m.pdf.lessonRange[0]}${m.pdf.lessonRange[1] > m.pdf.lessonRange[0] ? `–${m.pdf.lessonRange[1]}` : ''} 页` : null;
  return m.article ? `${m.article.readMinutes} 分钟` : null;
}

/* 课程页：像读一本书的一章。单栏居中——章节头、本课要点、材料（视频 / PDF / 图文任选）、跟着做、全部课程；
 * 底部悬浮条随时显示当前第几课、进度与上下课。地址记住当前课与材料（?lesson=&media=）。 */
export default function LearningCoursePage() {
  const { courseId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const [course, setCourse] = useState<Course | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    const res = await getCourse(courseId);
    if (res.success) setCourse(res.data); else setError(res.error?.message ?? '课程没有加载出来');
  }, [courseId]);
  useEffect(() => { void load(); }, [load]);

  const lesson = useMemo(() => {
    if (!course) return undefined;
    const want = params.get('lesson');
    return course.lessons.find(l => l.id === want) ?? course.lessons.find(l => l.status === 'current') ?? course.lessons[0];
  }, [course, params]);
  const media: LessonMediaKind = useMemo(() => {
    if (!lesson) return 'video';
    const want = params.get('media') as LessonMediaKind | null;
    return want && lesson.media[want] ? want : MEDIA_ORDER.find(k => lesson.media[k]) ?? 'article';
  }, [lesson, params]);

  const pick = (next: { lesson?: string; media?: LessonMediaKind }) => {
    const p = new URLSearchParams(params);
    if (next.lesson) { p.set('lesson', next.lesson); p.delete('media'); }
    if (next.media) p.set('media', next.media);
    setParams(p);
    setOutlineOpen(false);
    if (next.lesson) document.querySelector('[data-lc-ready=course]')?.scrollTo({ top: 0, behavior: 'smooth' });
  };
  /* ?focus=follow：直达本课「跟着做」 */
  useEffect(() => {
    if (!course || params.get('focus') !== 'follow') return;
    requestAnimationFrame(() => document.querySelector('[data-lc=follow]')?.scrollIntoView({ block: 'start' }));
  }, [course, lesson?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const report = useCallback(async (body: { media: LessonMediaKind; positionSec?: number; page?: number; completed?: boolean }) => {
    if (!course || !lesson) return;
    const res = await saveLessonProgress(course.id, lesson.id, body);
    if (res.success && res.data.status === 'done' && lesson.status !== 'done') {
      setCourse(c => c && { ...c, lessons: c.lessons.map(l => (l.id === lesson.id ? { ...l, status: 'done' } : l)) });
    }
  }, [course, lesson]);

  if (error) {
    return (
      <div className="lc-root h-full min-h-0">
        <div className="lc-col pt-16 flex flex-col items-start gap-4">
          <h1 className="t-l">课程暂时打不开</h1>
          <p className="t-mute">{error}。你的学习进度已保存在服务端，重新加载即可接着学。</p>
          <Act tone="primary" onClick={() => void load()}><RefreshCw size={16} />重新加载</Act>
        </div>
      </div>
    );
  }
  if (!course || !lesson) return <SheetSkeleton label="正在打开课程…" />;

  const done = course.lessons.filter(l => l.status === 'done').length;
  const stepsTotal = course.lessons.reduce((n, l) => n + l.steps.length, 0);
  const stepsDone = course.lessons.reduce((n, l) => n + l.stepsDone.length, 0);
  const preview = params.get('preview') === '1' && course.draftId;
  const minutes = course.lessons.reduce((s, l) => s + l.minutes, 0);
  const idx = course.lessons.findIndex(l => l.id === lesson.id);
  const prev = course.lessons[idx - 1];
  const next = course.lessons[idx + 1];

  return (
    <div className="lc-root lc-scroll h-full" data-lc-ready="course">
      {preview && (
        <div className="lc-preview-bar" data-lc="preview-bar">
          <span>预览：这是发布到学习中心后学员看到的样子</span>
          <Link to={`/tutorial-agent/drafts/${encodeURIComponent(course.draftId!)}`} className="lc-link" style={{ color: 'inherit' }}>回到教程智能体<ArrowRight size={16} /></Link>
        </div>
      )}
      <div className="lc-col pb-6">
        <div className="flex gap-x-3 gap-y-0 pt-2 max-md:flex-col md:items-center">
          <div className="flex items-center gap-3 min-w-0">
            <Link to="/learning-center" className="lc-link" data-lc="back-center"><ChevronLeft size={16} />学习中心</Link>
            <span className="t-s t-mute">/</span>
            <span className="t-s truncate">{course.title}</span>
            {course.wip && <span className="t-xs t-mute px-2 rounded-full whitespace-nowrap" style={{ border: '1px solid var(--line)' }}>试运行</span>}
          </div>
          <span className="flex-1" />
          <span className="t-s t-mute lc-num whitespace-nowrap" data-lc="course-progress">已学 {done}/{course.lessons.length} 课 · 做完 {stepsDone}/{stepsTotal} 步 · 约 {minutes} 分钟</span>
        </div>

        <header className="lc-chapter">
          <span className="lc-chapter-no lc-num" data-done={lesson.status === 'done'} aria-hidden>{lesson.status === 'done' ? <Check size={32} /> : lesson.index}</span>
          <div className="min-w-0">
            <div className="t-s t-mute">第 {lesson.index} 课 · {lesson.minutes} 分钟{lesson.status === 'done' ? ' · 已学完' : ''}</div>
            <h1 className="t-xl">{lesson.title}</h1>
          </div>
        </header>

        <p className="mt-6">{lesson.summary}</p>
        <ul className="lc-points mt-4" aria-label="本课要点">
          {lesson.keyPoints.map(k => <li key={k}><Check size={14} strokeWidth={2.5} />{k}</li>)}
        </ul>
        {lesson.steps.some(s => s.expectedImage) && (
          <div className="mt-8">
            <div className="t-s t-mute">本课跟着做，你会做出这些</div>
            <ol className="lc-film mt-3" aria-label="本课跟着做的步骤">
              {lesson.steps.map((s, i) => (
                <li key={s.id}>
                  <button type="button" className="lc-film-item" onClick={() => document.querySelector(`[data-step="${s.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })} data-done={lesson.stepsDone.includes(s.id)}>
                    <span className="lc-film-shot" data-visual>{s.expectedImage && <img src={s.expectedImage} alt="" loading="lazy" />}</span>
                    <span className="lc-film-cap"><b className="lc-num">{i + 1}</b><span className="truncate">{s.title}</span></span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        )}

        <div className="lc-tabs mt-10" role="group" aria-label="学习材料" data-tour-id="course-media-switch">
          {MEDIA_ORDER.map(kind => {
            const unit = unitOf(lesson, kind);
            return (
              <button key={kind} type="button" className="lc-tab" aria-pressed={media === kind} disabled={!unit} title={unit ? undefined : lesson.missingReason?.[kind] ?? '本课没有这类材料'} data-lc={`media-${kind}`} onClick={() => pick({ media: kind })}>
                {MEDIA_REGISTRY[kind].label}<span className="lc-unit">{unit ?? '无'}</span>
              </button>
            );
          })}
        </div>

        <div className="mt-6" key={`${lesson.id}-${media}`}>
          {media === 'video' && lesson.media.video && <VideoLesson video={lesson.media.video} onProgress={(sec, completed) => void report({ media: 'video', positionSec: sec, completed })} />}
          {media === 'pdf' && lesson.media.pdf && <PdfLesson pdf={lesson.media.pdf} onPage={page => void report({ media: 'pdf', page })} />}
          {media === 'article' && lesson.media.article && <ArticleLesson article={lesson.media.article} onFinished={() => void report({ media: 'article', completed: true })} />}
        </div>

      </div>
      <FollowSteps key={lesson.id} courseId={course.id} lesson={lesson} onLessonStatus={(stepsDoneNow, status) => setCourse(c => c && { ...c, lessons: c.lessons.map(l => (l.id === lesson.id ? { ...l, stepsDone: stepsDoneNow, status: status === 'done' ? 'done' : l.status === 'done' ? 'current' : l.status } : l)) })} />

      <div className="lc-col pb-6">
        <section className="lc-sec-open" aria-label="全部课程" data-tour-id="course-lessons">
          <h2 className="t-l">全部课程</h2>
          <ul className="lc-outline mt-6">
            {course.lessons.map(l => (
              <li key={l.id}>
                <button type="button" className="lc-outline-row" aria-current={l.id === lesson.id} data-status={l.status} data-lc="lesson-row" data-lesson={l.id} onClick={() => pick({ lesson: l.id })}>
                  <span className="lc-outline-dot" />
                  <span className="lc-outline-no">{String(l.index).padStart(2, '0')}</span>
                  <span className="truncate">{l.title}</span>
                  <span className="t-s t-mute pr-2">{l.status === 'done' ? '已学完' : `${l.minutes} 分钟`}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <div className="lc-dockbar" role="navigation" aria-label="课程进度">
        <button type="button" className="lc-tool" aria-label="打开课程目录" aria-expanded={outlineOpen} onClick={() => setOutlineOpen(o => !o)} data-lc="open-outline"><List size={18} /></button>
        <span className="lc-sep" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="t-xs t-mute whitespace-nowrap lc-num">第 {lesson.index}/{course.lessons.length} 课</div>
          <div className="t-s truncate" style={{ color: 'var(--ink)' }}>{lesson.title.split('：')[0]}</div>
        </div>
        <Act tone="ghost" disabled={!prev} onClick={() => prev && pick({ lesson: prev.id })} aria-label="上一课"><ArrowLeft size={16} /></Act>
        <Act disabled={!next} onClick={() => next && pick({ lesson: next.id })} aria-label="下一课">下一课<ArrowRight size={16} /></Act>
        {outlineOpen && (
          <div className="lc-pop">
            <ul className="lc-outline">
              {course.lessons.map(l => (
                <li key={l.id}>
                  <button type="button" className="lc-outline-row" aria-current={l.id === lesson.id} data-status={l.status} data-lc="outline-pop-row" onClick={() => pick({ lesson: l.id })}>
                    <span className="lc-outline-dot" /><span className="lc-outline-no">{String(l.index).padStart(2, '0')}</span><span className="truncate">{l.title}</span><span />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div style={{ height: 24 }} />
    </div>
  );
}
