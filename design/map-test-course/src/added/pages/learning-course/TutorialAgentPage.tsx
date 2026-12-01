import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, ChevronRight, Plus, RefreshCw } from 'lucide-react';
import { listTutorials } from '@/services/real/tutorialAgent';
import { Act } from './primitives';
import { AUTHOR_STEPS, DRAFT_STATUS_REGISTRY } from './registry';
import type { TutorialListItem } from './types';
import { Cover, TemplateShape } from './visuals';
import './learningCourse.css';

const STEP_AT: Record<TutorialListItem['status'], number> = { outlining: 0, outline: 0, generating: 1, ready: 2, published: 3 };

/** 卡片下方那一行：现在在哪一步、还差多少 */
function progressOf(t: TutorialListItem): { pct: number; text: string } {
  if (t.status === 'generating' && t.generating) return { pct: Math.round(((1 + t.generating.done / t.generating.total) / 3) * 100), text: `生成中 · 已完成 ${t.generating.done}/${t.generating.total} 课` };
  if (t.status === 'published') return { pct: 100, text: t.stats ? `${t.stats.learners} 人在学 · ${t.stats.finished} 人学完` : '已发布' };
  return { pct: Math.round((STEP_AT[t.status] / 3) * 100) + (t.status === 'outlining' ? 8 : 0), text: `第 ${Math.min(3, STEP_AT[t.status] + 1)} / 3 步 · ${AUTHOR_STEPS[Math.min(2, STEP_AT[t.status])].label}` };
}

/* 教程智能体首页：上方一眼看懂它怎么工作（模板 → 大纲 → 教程），下方是我做的教程（封面 + 在哪一步）与可以学的教程。 */
export default function TutorialAgentPage() {
  const navigate = useNavigate();
  const [data, setData] = useState<{ mine: TutorialListItem[]; learnable: TutorialListItem[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { setError(null); void listTutorials().then(res => (res.success ? setData(res.data) : setError(res.error?.message ?? '列表没有加载出来'))); };
  useEffect(load, []);

  return (
    <div className="lc-root lc-scroll h-full" style={{ ['--col' as string]: '1120px' }} data-lc-ready="agent-home">
      <div className="lc-stage">
        <div className="lc-col lc-hero">
          <div className="min-w-0 flex-1">
            <h1 className="t-xl">教程智能体</h1>
            <p className="t-mute mt-3" style={{ maxWidth: 460 }}>选一个模板、给一份资料，智能体先拟大纲，你确认后生成图文和跟着做的步骤，可选 PDF 与视频，发布到学习中心。</p>
            <div className="mt-6"><Act tone="primary" onClick={() => navigate('/tutorial-agent/new')} data-lc="new-tutorial"><Plus size={16} />新建教程</Act></div>
          </div>
          <ol className="lc-howto max-md:hidden" aria-label="怎么做出一份教程">
            <li><div className="lc-howto-obj"><TemplateShape lessons={4} steps={4} templateId="tpl-onboarding" /></div><span className="t-xs t-mute">1 选模板、给资料</span></li>
            <li aria-hidden className="lc-howto-arrow"><ChevronRight size={20} /></li>
            <li>
              <div className="lc-howto-obj lc-paper lc-mini-outline" data-visual>
                {['建一个团队知识库', '上传并整理文档', '让同事找得到'].map((x, i) => <span key={x}><b className="lc-num">{i + 1}</b>{x}</span>)}
              </div>
              <span className="t-xs t-mute">2 智能体拟大纲，你改</span>
            </li>
            <li aria-hidden className="lc-howto-arrow"><ChevronRight size={20} /></li>
            <li><div className="lc-howto-obj" style={{ width: 200 }}><Cover title="团队知识库上手" kicker="上手教程" lessons={4} templateId="tpl-onboarding" steps={[3, 3, 3, 3]} size="m" /></div><span className="t-xs t-mute">3 生成并发布</span></li>
          </ol>
        </div>
      </div>

      <div className="lc-col pb-16">
        {error && (
          <div className="lc-sec-open flex items-center gap-4"><p className="t-mute">{error}。已有的教程不受影响。</p><Act onClick={load}><RefreshCw size={16} />重新加载</Act></div>
        )}
        {!data && !error && <div className="lc-sec-open lc-tut-grid" aria-busy="true">{[0, 1, 2, 3].map(i => <div key={i} className="lc-skel" style={{ height: 320 }} />)}</div>}

        {data && (
          <>
            <section className="lc-sec-open" aria-label="我做的教程">
              <div className="flex items-baseline gap-3"><h2 className="t-l">我做的教程</h2><span className="t-s t-mute lc-num">{data.mine.length} 份</span></div>
              {data.mine.length === 0 ? (
                <p className="t-mute mt-6">还没有做过教程。点「新建教程」，选一个模板、放一份资料就能开始。</p>
              ) : (
                <ul className="lc-tut-grid mt-6">
                  {data.mine.map(t => {
                    const p = progressOf(t);
                    const st = DRAFT_STATUS_REGISTRY[t.status];
                    return (
                      <li key={t.id} className="lc-paper lc-tut-card" data-lc="mine-row" data-tutorial={t.id} data-status={t.status === 'published' ? 'done' : undefined}>
                        <Cover title={t.title} kicker={t.templateName} lessons={t.lessonCount} templateId={t.templateId} />
                        <div className="flex items-center gap-2"><span className="lc-chip" data-tone={st.tone}>{st.label}</span><span className="flex-1" /><span className="t-xs t-faint whitespace-nowrap">{t.updatedAt}</span></div>
                        <div className="lc-progress" aria-hidden><i style={{ width: `${p.pct}%` }} data-tone={st.tone} /></div>
                        <span className="t-s truncate">{p.text}</span>
                        <Act className="w-full justify-center" onClick={() => navigate(`/tutorial-agent/drafts/${encodeURIComponent(t.draftId ?? t.id)}`)}>
                          {t.status === 'published' ? '看学习情况' : '继续'}<ArrowRight size={16} />
                        </Act>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="lc-sec-open" aria-label="可以学的教程">
              <div className="flex items-baseline gap-3"><h2 className="t-l">可以学的教程</h2><span className="t-s t-mute">发布后也会出现在学习中心</span></div>
              <ul className="lc-learn-grid mt-6">
                {data.learnable.map(t => (
                  <li key={t.id} className="lc-paper lc-learn-card">
                    <div style={{ width: 112 }}><Cover title={t.title} kicker={t.templateName} lessons={t.lessonCount} templateId={t.templateId} size="s" /></div>
                    <div className="min-w-0 flex-1">
                      <div className="t-strong truncate">{t.title}</div>
                      <div className="t-s t-mute mt-1 lc-num">{t.templateName} · {t.lessonCount} 课 · {t.updatedAt}</div>
                    </div>
                    <Act onClick={() => navigate(`/learning-center/courses/${encodeURIComponent(t.courseId ?? t.id)}`)}>去学习<ArrowRight size={16} /></Act>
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
