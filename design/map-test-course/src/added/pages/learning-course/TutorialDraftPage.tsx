import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowDown, ArrowRight, ArrowUp, Check, ChevronLeft, Eye, Plus, RotateCcw, Send, Trash2, X } from 'lucide-react';
import { generateDraft, getDraft, publishDraft, retryLessonPart, saveOutline } from '@/services/real/tutorialAgent';
import { Act, Busy } from './primitives';
import { AUTHOR_STEPS, DRAFT_STATUS_REGISTRY, PART_REGISTRY } from './registry';
import { RunConsole } from './RunConsole';
import type { OutlineLesson, TutorialDraft } from './types';
import { Cover, FinishBars } from './visuals';
import './learningCourse.css';

const POLL_MS = 1500;
const STEP_OF: Record<TutorialDraft['status'], number> = { outlining: 0, outline: 0, generating: 1, ready: 2, published: 3 };

/* 教程草稿：拟大纲（看智能体一课课拟出来）→ 改大纲 → 逐课生成（每课的图文、步骤、PDF、视频各自显示进度）→ 预览 → 发布。
 * 草稿与运行都在服务端，离开再回来从原处继续。 */
export default function TutorialDraftPage() {
  const { draftId = '' } = useParams();
  const navigate = useNavigate();
  const [draft, setDraft] = useState<TutorialDraft | null>(null);
  const [outline, setOutline] = useState<OutlineLesson[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accept = useCallback((d: TutorialDraft, force = false) => {
    setDraft(d);
    setOutline(o => (force || !dirty || d.status !== 'outline' ? d.outline : o));
  }, [dirty]);
  useEffect(() => { void getDraft(draftId).then(res => (res.success ? accept(res.data, true) : setError(res.error?.message ?? '没有找到这份草稿'))); }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = draft && (draft.status === 'outlining' || draft.status === 'generating');
  useEffect(() => {
    if (!live) return;
    const t = window.setTimeout(() => { void getDraft(draftId).then(res => { if (res.success) accept(res.data); }); }, POLL_MS);
    return () => window.clearTimeout(t);
  }, [draft, live, draftId, accept]);

  const act = async (fn: () => ReturnType<typeof getDraft>) => {
    setBusy(true); setError(null);
    const res = await fn();
    setBusy(false);
    if (res.success) { setDirty(false); accept(res.data, true); } else setError(res.error?.message ?? '这一步没有完成');
  };
  const edit = (fn: (o: OutlineLesson[]) => OutlineLesson[]) => { setOutline(fn); setDirty(true); };
  const move = (i: number, d: number) => edit(o => { const n = [...o]; const [x] = n.splice(i, 1); n.splice(i + d, 0, x); return n; });

  if (error && !draft) {
    return <div className="lc-root h-full"><div className="lc-col pt-16 flex flex-col items-start gap-4"><h1 className="t-l">草稿暂时打不开</h1><p className="t-mute">{error}。</p><Act tone="primary" onClick={() => navigate('/tutorial-agent')}>回到教程智能体</Act></div></div>;
  }
  if (!draft) return <div className="lc-root h-full"><div className="lc-col pt-16 flex flex-col gap-4" aria-busy="true"><div className="lc-skel" style={{ height: 48, width: '60%' }} /><div className="lc-skel" style={{ height: 240 }} /></div></div>;

  const at = STEP_OF[draft.status];
  const stepsTotal = outline.reduce((n, l) => n + l.stepTitles.length, 0);
  const formatsText = ['图文与步骤', draft.formats.pdf ? 'PDF 教材' : null, draft.formats.video ? '视频' : null].filter(Boolean).join(' · ');
  const activeParts = (draft.lessons ?? []).flatMap(l => l.parts.filter(p => p.status !== 'skipped'));
  const pct = activeParts.length ? Math.round((activeParts.filter(p => p.status === 'done').length / activeParts.length) * 100) : 0;
  const st = DRAFT_STATUS_REGISTRY[draft.status];
  const failedParts = (draft.lessons ?? []).flatMap(l => l.parts.filter(p => p.status === 'failed').map(p => ({ lesson: l, part: p })));

  return (
    <div className="lc-root lc-shell h-full" data-lc-ready={`draft-${draft.status}`}>
      <div className="lc-scroll lc-body">
      <div className="lc-stage">
        <div className="lc-col lc-hero" style={{ alignItems: 'center' }}>
          <div className="lc-hero-object" style={{ width: 240 }}>
            <Cover title={draft.title} kicker={draft.templateName} lessons={outline.length} templateId={draft.templateId} steps={outline.map(l => l.stepTitles.length)} size="m" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 t-s t-mute">
              <Link to="/tutorial-agent" className="lc-link" data-lc="back-agent"><ChevronLeft size={16} />教程智能体</Link><span>/</span><span>草稿</span>
            </div>
            <h1 className="t-xl mt-2">{draft.title}</h1>
            <p className="t-mute mt-2">{draft.templateName} · {draft.sources.length} 份资料 · {formatsText}</p>
            <ol className="lc-stepper mt-6" aria-label="制作进度" data-lc="author-steps">
              {AUTHOR_STEPS.map((x, i) => (
                <li key={x.key} className="lc-step" data-state={i < at ? 'done' : i === at ? 'current' : 'todo'}>
                  <i className="lc-num">{i < at ? <Check size={14} strokeWidth={3} /> : i + 1}</i><span>{x.label}</span>
                </li>
              ))}
              <li className="lc-step-chip"><span className="lc-chip" data-tone={st.tone}>{st.label}</span></li>
            </ol>
          </div>
        </div>
      </div>

      <div className="lc-col pb-6">
        {error && <p className="mt-6 lc-alert" role="alert">{error}。草稿已保存，可以再试一次。</p>}

        {draft.status === 'outlining' && draft.run && (
          <section className="lc-sec-open" aria-label="正在拟大纲">
            <div className="lc-paper p-6 max-md:p-4"><RunConsole run={draft.run} title="智能体正在按资料拟大纲" lines={draft.outline.map(l => ({ tag: '课', text: l.title }))} /></div>
            <div className="lc-ocard-grid mt-6">
              {draft.outline.map((l, i) => (
                <div key={l.id} className="lc-paper lc-ocard-mini lc-in"><span className="lc-badge lc-num">{i + 1}</span><span className="t-strong min-w-0 truncate">{l.title}</span></div>
              ))}
              <div className="lc-ocard-mini lc-ocard-ghost"><span className="lc-badge lc-num">{draft.outline.length + 1}</span><span className="t-s t-mute">正在拟下一课…</span></div>
            </div>
          </section>
        )}

        {draft.status === 'outline' && (
          <section className="lc-sec-open" aria-label="大纲">
            <div className="flex items-baseline justify-between gap-4 flex-wrap">
              <h2 className="t-l">大纲</h2>
              <span className="t-s t-mute lc-num">{outline.length} 课 · {stepsTotal} 步</span>
            </div>
            <p className="t-mute mt-2">智能体按你给的资料拟了下面的课程。课名可以直接改，也可以调顺序、删掉不要的课，满意后再生成。</p>
            <ol className="lc-ocard-list mt-6" data-lc="outline">
              {outline.map((l, i) => (
                <li key={l.id} className="lc-paper lc-ocard" data-lesson-outline={l.id}>
                  <span className="lc-badge lc-num" data-size="l">{i + 1}</span>
                  <div className="min-w-0">
                    <input className="lc-edit" value={l.title} aria-label={`第 ${i + 1} 课课名`} onChange={e => edit(o => o.map(x => (x.id === l.id ? { ...x, title: e.target.value } : x)))} data-lc="outline-title" />
                    <p className="t-s t-mute">{l.goal}</p>
                    <ol className="lc-step-chips mt-3" aria-label="跟着做的步骤">
                      {l.stepTitles.map((x, j) => <li key={x + j}><b className="lc-num">{j + 1}</b>{x}</li>)}
                    </ol>
                  </div>
                  <div className="flex items-start lc-ocard-tools">
                    <button type="button" className="lc-tool" aria-label="上移" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={16} /></button>
                    <button type="button" className="lc-tool" aria-label="下移" disabled={i === outline.length - 1} onClick={() => move(i, 1)}><ArrowDown size={16} /></button>
                    <button type="button" className="lc-tool" aria-label={`删除第 ${i + 1} 课`} disabled={outline.length <= 1} onClick={() => edit(o => o.filter(x => x.id !== l.id))} data-lc="outline-delete"><Trash2 size={16} /></button>
                  </div>
                </li>
              ))}
              <li><button type="button" className="lc-ocard-add" onClick={() => edit(o => [...o, { id: `new-${Date.now()}`, title: '新的一课', goal: '生成时由智能体按资料补全', stepTitles: ['生成时补全'] }])}><Plus size={16} />加一课</button></li>
            </ol>
          </section>
        )}

        {draft.status === 'published' && draft.courseId && (
          <section className="lc-sec-open" aria-label="学习情况" data-lc="published">
            <h2 className="t-l">学习情况</h2>
            <div className="lc-stats-grid mt-6">
              {[['在学', `${draft.stats?.learners ?? 0}`, '人'], ['学完', `${draft.stats?.finished ?? 0}`, '人'], ['最常卡在', draft.stats?.stuckAt ?? '还没有数据', '']].map(([k, v, u]) => (
                <div key={k} className="lc-paper lc-stat"><span className="t-s t-mute">{k}</span>{u ? <span className="lc-stat-v lc-num">{v}<span className="t-m t-mute"> {u}</span></span> : <span className="t-l lc-stat-text">{v}</span>}</div>
              ))}
            </div>
            {draft.stats?.lessonFinished && (
              <div className="lc-paper mt-4 p-6 max-md:p-4">
                <div className="flex items-baseline justify-between gap-4 flex-wrap"><span className="t-strong">每课学完人数</span><span className="t-xs t-faint">标橙的那一课掉的人最多，先改它</span></div>
                <FinishBars counts={draft.stats.lessonFinished} learners={draft.stats.learners} titles={outline.map(l => l.title)} />
              </div>
            )}
          </section>
        )}

        {(draft.status === 'generating' || draft.status === 'ready' || draft.status === 'published') && (
          <section className="lc-sec-open" aria-label="生成进度">
            <div className="flex items-baseline justify-between gap-4 flex-wrap">
              <h2 className="t-l">{draft.status === 'generating' ? '正在生成教材' : draft.status === 'published' ? '已发布的教材' : '教材已生成'}</h2>
              <span className="t-s t-mute lc-num">{outline.length} 课 · {stepsTotal} 步</span>
            </div>
            {draft.status === 'generating' && (
              <div className="lc-paper lc-overall mt-6">
                <div className="lc-overall-head"><span className="lc-stat-v lc-num">{pct}<span className="t-m t-mute">%</span></span><div className="lc-progress flex-1" aria-hidden><i style={{ width: `${pct}%` }} data-tone="hi" /></div></div>
                {draft.run && <RunConsole run={draft.run} title="智能体正在逐课生成教材" />}
              </div>
            )}
            <ol className="lc-board mt-6" data-lc="lesson-progress">
              {(draft.lessons ?? []).map((l, i) => (
                <li key={l.lessonId} className="lc-paper lc-gen-card" data-status={l.status === 'done' ? 'done' : undefined} data-gen={l.status}>
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="lc-badge lc-num" data-state={l.status}>{l.status === 'done' ? <Check size={14} strokeWidth={3} /> : i + 1}</span>
                    <span className="t-strong min-w-0 flex-1 truncate">{l.title}</span>
                  </div>
                  <div className="lc-tiles" data-visual>
                    {l.parts.map(p => {
                      const Icon = PART_REGISTRY[p.kind].icon;
                      return (
                        <div key={p.kind} className="lc-part" data-status={p.status} title={p.detail}>
                          <span className="lc-part-icon">{p.status === 'done' ? <Check size={16} strokeWidth={2.5} /> : p.status === 'failed' ? <X size={16} strokeWidth={2.5} /> : <Icon size={16} />}</span>
                          <span className="min-w-0"><span className="block t-s truncate">{PART_REGISTRY[p.kind].label}</span><span className="block t-xs t-faint">{{ done: '完成', running: '生成中', waiting: '等待', failed: '没生成出来', skipped: '未选' }[p.status]}</span></span>
                        </div>
                      );
                    })}
                  </div>
                </li>
              ))}
            </ol>
            {failedParts.map(({ lesson, part }) => (
              <div key={`${lesson.lessonId}-${part.kind}`} className="lc-paper lc-fail-card mt-4" data-lc="part-failed">
                <p><span className="t-strong">「{lesson.title}」的{PART_REGISTRY[part.kind].label}没有生成出来。</span><span className="t-mute">{part.detail} 其余内容已保存，只重做这一项。</span></p>
                <Act disabled={busy} onClick={() => void act(() => retryLessonPart(draft.id, lesson.lessonId, part.kind))} data-lc="retry-part"><RotateCcw size={16} />重做这一项</Act>
              </div>
            ))}
          </section>
        )}
      </div>

      </div>
      {draft.status === 'outline' && (
        <div className="lc-actionbar">
          <span className="t-s t-mute min-w-0 flex-1">{dirty ? '改动会先保存再生成' : `预计约 ${draft.formats.video ? '1–2 小时（视频耗时最长）' : '5 分钟'}，可以离开，回来接着看`}</span>
          <Act tone="primary" disabled={busy || !outline.length} data-lc="generate" onClick={() => void act(async () => {
            if (dirty) { const saved = await saveOutline(draft.id, outline); if (!saved.success) return saved; }
            return generateDraft(draft.id);
          })}>{busy ? <Busy /> : null}按这个大纲生成<ArrowRight size={16} /></Act>
        </div>
      )}
      {draft.status === 'ready' && draft.courseId && (
        <div className="lc-actionbar" aria-label="发布">
          <span className="t-s t-mute min-w-0 flex-1">{failedParts.length ? '还有内容没生成出来，重做后才能发布' : '先预览学员看到的样子；发布后全员可在学习中心学习'}</span>
          <Act onClick={() => navigate(`/learning-center/courses/${encodeURIComponent(draft.courseId!)}?preview=1`)} data-lc="preview"><Eye size={16} />先预览</Act>
          <Act tone="primary" disabled={busy || failedParts.length > 0} onClick={() => void act(() => publishDraft(draft.id))} data-lc="publish">{busy ? <Busy /> : <Send size={16} />}发布到学习中心</Act>
        </div>
      )}
      {draft.status === 'published' && draft.courseId && (
        <div className="lc-actionbar">
          <span className="t-s t-mute min-w-0 flex-1">发布于 {draft.publishedAt}</span>
          <Act tone="primary" onClick={() => navigate(`/learning-center/courses/${encodeURIComponent(draft.courseId!)}`)} data-lc="open-published"><Check size={16} />在学习中心打开</Act>
        </div>
      )}
    </div>
  );
}
