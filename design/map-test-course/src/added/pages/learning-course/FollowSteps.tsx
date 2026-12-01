import { useEffect, useRef, useState } from 'react';
import { Check, ClipboardCheck, Copy, RotateCcw } from 'lucide-react';
import { checkStep, getStepCheck, setStepDone } from '@/services/real/learningCourses';
import { Act, Busy } from './primitives';
import { RunConsole } from './RunConsole';
import type { Lesson, StepCheck, TutorialStep } from './types';

const POLL_MS = 1200;

/* 复制：优先系统剪贴板；被宿主拦截时退回选区复制；都不行就选中文字请学员手动复制 */
async function copyText(text: string, fallbackEl: HTMLElement | null): Promise<'ok' | 'manual'> {
  /* 宿主的权限策略禁用剪贴板时直接走退路，避免浏览器记一条策略违规 */
  const policy = (document as Document & { permissionsPolicy?: { allowsFeature(f: string): boolean }; featurePolicy?: { allowsFeature(f: string): boolean } });
  const allowed = (policy.permissionsPolicy ?? policy.featurePolicy)?.allowsFeature('clipboard-write') ?? true;
  if (allowed && navigator.clipboard) { try { await navigator.clipboard.writeText(text); return 'ok'; } catch { /* 继续退路 */ } }
  try {
    const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove();
    if (ok) return 'ok';
  } catch { /* 继续退路 */ }
  if (fallbackEl) { const r = document.createRange(); r.selectNodeContents(fallbackEl); const sel = getSelection(); sel?.removeAllRanges(); sel?.addRange(r); }
  return 'manual';
}

function Step({ index, step, done, current, focused, busy, onToggle, onCheck, onFocus, check }: {
  index: number; step: TutorialStep; done: boolean; current: boolean; focused: boolean; busy: boolean;
  onToggle: () => void; onCheck: (text: string) => void; onFocus: () => void; check?: StepCheck;
}) {
  const [copied, setCopied] = useState<'' | 'ok' | 'manual'>('');
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState('');
  const promptRef = useRef<HTMLDivElement>(null);
  const checking = check && (check.run.status === 'queued' || check.run.status === 'running');
  return (
    <li className="lc-follow" data-step={step.id} data-done={done} data-current={current} data-focused={focused} onMouseEnter={onFocus} onFocusCapture={onFocus}>
      <button type="button" role="checkbox" aria-checked={done} aria-label={`第 ${index} 步：${done ? '已完成，点一下撤销' : '标为已完成'}`} className="lc-follow-check" onClick={onToggle} disabled={busy} data-lc="step-check">
        {done ? <Check size={16} strokeWidth={2.5} /> : <span className="lc-num">{index}</span>}
      </button>
      <div className="min-w-0 flex flex-col gap-3">
        <h3 className="t-strong">{step.title}</h3>
        <p>{step.instruction}</p>
        <p className="t-s lc-expect"><span className="t-strong">做完应该看到：</span>{step.expected}</p>
        {step.expectedImage && <figure className="lc-expect-inline md:hidden" data-visual><img src={step.expectedImage} alt={`第 ${index} 步做完应该看到：${step.expected}`} loading="lazy" /></figure>}
        {step.agentPrompt && (
          <div className="lc-block">
            <div className="lc-block-head">
              <span>给智能体的话</span>
              <span className="ml-auto t-xs" aria-live="polite" data-lc="copy-state">
                {copied === 'ok' ? '已复制，粘贴给你的智能体即可' : copied === 'manual' ? '复制没成功，已选中文字，请手动复制' : '花括号里换成你自己的内容'}
              </span>
            </div>
            <div ref={promptRef} className="t-s px-4 py-3" style={{ whiteSpace: 'pre-wrap' }} data-lc="agent-prompt">{step.agentPrompt}</div>
            <div className="px-4 pb-4"><Act onClick={async () => setCopied(await copyText(step.agentPrompt!, promptRef.current))} data-lc="copy-prompt" data-copied={copied}><Copy size={16} />复制给智能体</Act></div>
          </div>
        )}
        <div className="flex items-center gap-2 flex-wrap max-md:flex-col max-md:items-start">
          {done
            ? <Act tone="ghost" onClick={onToggle} disabled={busy} data-lc="step-undo"><RotateCcw size={16} />撤销完成</Act>
            : <Act tone={current ? 'primary' : 'secondary'} onClick={onToggle} disabled={busy} data-lc="step-done"><Check size={16} />我做完了</Act>}
          <Act tone="ghost" onClick={() => setOpen(o => !o)} aria-expanded={open} data-lc="open-check"><ClipboardCheck size={16} />贴回结果核对</Act>
        </div>
        {open && (
          <div className="flex flex-col gap-3" data-lc="check-panel">
            <textarea className="lc-input" rows={4} placeholder="把智能体的回复或你看到的结果贴在这里，智能体会对照「做完应该看到」帮你核对" value={result} onChange={e => setResult(e.target.value)} data-lc="check-input" />
            <div><Act disabled={!result.trim() || !!checking} onClick={() => onCheck(result)} data-lc="check-submit">{checking ? <Busy /> : <ClipboardCheck size={16} />}让智能体核对</Act></div>
            {check && <RunConsole run={check.run} title={checking ? '智能体正在核对' : '核对完成'} />}
            {check?.verdict && (
              <p className="pl-3" style={{ borderLeft: `2px solid ${check.verdict === 'pass' ? 'var(--pass)' : 'var(--warn)'}` }} data-lc="check-verdict" data-verdict={check.verdict}>
                <span className="t-strong" style={{ color: check.verdict === 'pass' ? 'var(--pass)' : 'var(--warn)' }}>{check.verdict === 'pass' ? '看起来做对了。' : '还差一点。'}</span>{check.notes}
              </p>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

/* 跟着做：每课末尾的操作步骤。每步写清做什么、做完应该看到什么、给智能体的话；
 * 「我做完了」即完成，想确认可以贴回结果让智能体核对。全部完成由服务端把本课记为学完。 */
export function FollowSteps({ courseId, lesson, onLessonStatus }: { courseId: string; lesson: Lesson; onLessonStatus: (stepsDone: string[], status: 'done' | 'current') => void }) {
  const [done, setDone] = useState<string[]>(lesson.stepsDone);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, StepCheck>>({});
  useEffect(() => { setDone(lesson.stepsDone); }, [lesson.id, lesson.stepsDone]);

  const runningIds = Object.entries(checks).filter(([, c]) => c.run.status === 'queued' || c.run.status === 'running').map(([k]) => k);
  useEffect(() => {
    if (!runningIds.length) return;
    const t = window.setTimeout(() => {
      runningIds.forEach(stepId => void getStepCheck(checks[stepId].id).then(res => { if (res.success) setChecks(c => ({ ...c, [stepId]: res.data })); }));
    }, POLL_MS);
    return () => window.clearTimeout(t);
  }, [checks]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = async (step: TutorialStep) => {
    setBusy(true); setError(null);
    const res = await setStepDone(courseId, lesson.id, step.id, !done.includes(step.id));
    setBusy(false);
    if (res.success) { setDone(res.data.stepsDone); onLessonStatus(res.data.stepsDone, res.data.lessonStatus); }
    else setError(res.error?.message ?? '没有保存上');
  };
  const check = async (step: TutorialStep, text: string) => {
    setError(null);
    const res = await checkStep(courseId, lesson.id, step.id, text);
    if (res.success) setChecks(c => ({ ...c, [step.id]: res.data })); else setError(res.error?.message ?? '核对没有开始');
  };

  const firstOpen = lesson.steps.find(s => !done.includes(s.id))?.id;
  const [focusId, setFocusId] = useState<string | undefined>();
  const shownId = focusId ?? firstOpen ?? lesson.steps[lesson.steps.length - 1]?.id;
  const shown = lesson.steps.find(s => s.id === shownId);
  const shownIndex = lesson.steps.findIndex(s => s.id === shownId) + 1;
  const pct = lesson.steps.length ? Math.round((done.length / lesson.steps.length) * 100) : 0;
  return (
    <section className="lc-follow-sec" aria-label="跟着做" data-tour-id="course-follow" data-lc="follow">
      <div className="lc-col" style={{ ['--col' as string]: '1120px' }}>
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <h2 className="t-l">跟着做</h2>
          <div className="flex items-center gap-3"><div className="lc-progress" style={{ width: 120 }} aria-hidden><i style={{ width: `${pct}%` }} data-tone="pass" /></div><span className="t-s lc-num whitespace-nowrap" data-lc="follow-progress">{done.length === lesson.steps.length ? '本课的步骤都做完了' : `已完成 ${done.length} / ${lesson.steps.length} 步`}</span></div>
        </div>
        <p className="t-mute mt-2">不用写代码。照着一步步做；要动手的地方，点「复制给智能体」让你的智能体代劳。<span className="max-md:hidden">右边是这一步做完应该看到的样子。</span></p>
        {error && <p className="mt-4 lc-alert" role="alert">{error}。已做完的步骤都保存着，可以再点一次。</p>}
        <div className="lc-follow-layout mt-6">
          <ol className="lc-follow-list">
            {lesson.steps.map((s, i) => (
              <Step key={s.id} index={i + 1} step={s} done={done.includes(s.id)} current={s.id === firstOpen} focused={s.id === shownId} busy={busy}
                onToggle={() => void toggle(s)} onCheck={text => void check(s, text)} onFocus={() => setFocusId(s.id)} check={checks[s.id]} />
            ))}
          </ol>
          <aside className="lc-follow-aside max-md:hidden" aria-label="这一步做完应该看到">
            {shown && (
              <div className="lc-paper lc-expect-card" key={shown.id}>
                <div className="flex items-center gap-2"><span className="lc-badge lc-num">{shownIndex}</span><span className="t-strong min-w-0 truncate">做完应该看到</span></div>
                {shown.expectedImage
                  ? <figure className="lc-expect-shot" data-visual data-lc="expect-shot"><img src={shown.expectedImage} alt={`第 ${shownIndex} 步做完应该看到：${shown.expected}`} /></figure>
                  : <div className="lc-expect-shot lc-expect-none t-s t-mute">这一步没有示意图，按下面的描述核对</div>}
                <p className="t-s">{shown.expected}</p>
              </div>
            )}
          </aside>
        </div>
      </div>
    </section>
  );
}
