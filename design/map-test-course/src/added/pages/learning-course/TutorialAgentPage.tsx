import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, Plus, RefreshCw } from 'lucide-react';
import { listTutorials } from '@/services/real/tutorialAgent';
import { Act } from './primitives';
import { DRAFT_STATUS_REGISTRY } from './registry';
import type { TutorialListItem } from './types';
import './learningCourse.css';

const TONE_COLOR = { hi: 'var(--hi)', pass: 'var(--pass)', mute: 'var(--ink-2)' } as const;

function statusLine(t: TutorialListItem): string {
  if (t.status === 'generating' && t.generating) return `生成中 · ${t.generating.done}/${t.generating.total} 课`;
  if (t.status === 'published' && t.stats) return `已发布 · ${t.stats.learners} 人在学 · ${t.stats.finished} 人学完${t.stats.stuckAt ? ` · 最常卡在${t.stats.stuckAt}` : ''}`;
  return DRAFT_STATUS_REGISTRY[t.status].label;
}

/* 教程智能体首页：我做的教程（每份在哪一步、发布后多少人在学、卡在哪）与可以学的教程。 */
export default function TutorialAgentPage() {
  const navigate = useNavigate();
  const [data, setData] = useState<{ mine: TutorialListItem[]; learnable: TutorialListItem[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { setError(null); void listTutorials().then(res => (res.success ? setData(res.data) : setError(res.error?.message ?? '列表没有加载出来'))); };
  useEffect(load, []);

  return (
    <div className="lc-root lc-scroll h-full" style={{ ['--col' as string]: '1120px' }} data-lc-ready="agent-home">
      <div className="lc-col pb-16">
        <header className="pt-8 flex items-end justify-between gap-6 flex-wrap">
          <div className="min-w-0">
            <h1 className="t-xl">教程智能体</h1>
            <p className="t-mute mt-2">选一个模板、给一份资料，智能体先拟大纲，你确认后生成图文和跟着做的步骤，可选 PDF 与视频，发布到学习中心。</p>
          </div>
          <Act tone="primary" onClick={() => navigate('/tutorial-agent/new')} data-lc="new-tutorial"><Plus size={16} />新建教程</Act>
        </header>

        {error && (
          <div className="lc-sec flex items-center gap-4"><p className="t-mute">{error}。已有的教程不受影响。</p><Act onClick={load}><RefreshCw size={16} />重新加载</Act></div>
        )}
        {!data && !error && <div className="lc-sec flex flex-col gap-3" aria-busy="true">{[0, 1, 2].map(i => <div key={i} className="lc-skel" style={{ height: 56 }} />)}</div>}

        {data && (
          <>
            <section className="lc-sec" aria-label="我做的教程">
              <div className="flex items-baseline gap-3"><h2 className="t-l">我做的教程</h2><span className="t-s t-mute">{data.mine.length} 份</span></div>
              {data.mine.length === 0 ? (
                <p className="t-mute mt-6">还没有做过教程。点「新建教程」，选一个模板、放一份资料就能开始。</p>
              ) : (
                <ul className="lc-outline mt-6">
                  {data.mine.map((t, i) => (
                    <li key={t.id}>
                      <div className="lc-outline-row lc-tut-row" data-lc="mine-row" data-tutorial={t.id} data-status={t.status === 'published' ? 'done' : undefined}>
                        <span className="lc-outline-dot" style={t.status === 'published' ? undefined : { background: TONE_COLOR[DRAFT_STATUS_REGISTRY[t.status].tone] }} />
                        <span className="lc-outline-no">{String(i + 1).padStart(2, '0')}</span>
                        <span className="min-w-0"><span className="block truncate">{t.title}</span><span className="block t-s t-mute truncate">{statusLine(t)}</span></span>
                        <span className="t-s t-mute lc-num whitespace-nowrap">{t.templateName} · {t.lessonCount} 课 · {t.updatedAt}</span>
                        <Act tone={t.status === 'published' ? 'ghost' : 'secondary'} onClick={() => navigate(`/tutorial-agent/drafts/${encodeURIComponent(t.draftId ?? t.id)}`)}>
                          {t.status === 'published' ? '查看' : '继续'}<ArrowRight size={16} />
                        </Act>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="lc-sec" aria-label="可以学的教程">
              <div className="flex items-baseline gap-3"><h2 className="t-l">可以学的教程</h2><span className="t-s t-mute">发布后也会出现在学习中心</span></div>
              <ul className="lc-outline mt-6">
                {data.learnable.map((t, i) => (
                  <li key={t.id}>
                    <div className="lc-outline-row lc-tut-row">
                      <span className="lc-outline-dot" />
                      <span className="lc-outline-no">{String(i + 1).padStart(2, '0')}</span>
                      <span className="min-w-0"><span className="block truncate">{t.title}</span><span className="block t-s t-mute truncate">{t.templateName} · {t.lessonCount} 课</span></span>
                      <span className="t-s t-mute whitespace-nowrap">{t.updatedAt}</span>
                      <Act onClick={() => navigate(`/learning-center/courses/${encodeURIComponent(t.courseId ?? t.id)}`)}>去学习<ArrowRight size={16} /></Act>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
