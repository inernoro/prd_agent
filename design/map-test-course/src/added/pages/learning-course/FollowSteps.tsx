import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, ClipboardCheck, Copy, FileText, Lightbulb, PartyPopper, PlayCircle, RotateCcw } from 'lucide-react';
import { checkStep, getStepCheck, saveLessonFields, setStepDone } from '@/services/real/learningCourses';
import { Act, Busy } from './primitives';
import { formatClock } from './registry';
import { RunConsole } from './RunConsole';
import type { Lesson, StepCheck, StepField, TutorialStep } from './types';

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

const SLOT = /\{([^{}]+)\}/g;
const slotsOf = (text?: string) => (text ? [...new Set([...text.matchAll(SLOT)].map(m => m[1]))] : []);
/** 把花括号换成学员填过的内容；没填的原样留着 */
const fillPrompt = (text: string, fields: Record<string, string>) => text.replace(SLOT, (all, k: string) => (fields[k]?.trim() ? fields[k].trim() : all));

/** 这一步对应的讲解：视频只播这一段，教材直接给那一页，不用先看完整课 */
function Explain({ step, lesson }: { step: TutorialStep; lesson: Lesson }) {
  const ref = useRef<HTMLVideoElement>(null);
  const ex = step.explain!;
  useEffect(() => { if (ex.kind === 'video') void ref.current?.play().catch(() => undefined); }, [ex.kind]);
  if (ex.kind === 'video') {
    const v = lesson.media.video;
    if (!v) return null;
    return (
      <figure className="lc-clip" data-visual data-lc="explain-clip">
        <video ref={ref} src={`${v.url}#t=${ex.atSec}`} poster={v.posterUrl} controls playsInline preload="metadata"
          onLoadedMetadata={e => { e.currentTarget.currentTime = ex.atSec; }}
          onTimeUpdate={e => { if (e.currentTarget.currentTime >= ex.untilSec) e.currentTarget.pause(); }} />
        <figcaption className="t-xs t-mute">只播这一段 {formatClock(ex.atSec)}–{formatClock(ex.untilSec)}「{ex.label}」，完整视频在下方「完整讲解」</figcaption>
      </figure>
    );
  }
  const page = lesson.media.pdf?.pages[ex.page - 1];
  if (!page) return null;
  return (
    <figure className="lc-clip" data-visual data-lc="explain-page">
      <img src={page.imageUrl} alt={`教材第 ${ex.page} 页：${page.title}`} loading="lazy" />
      <figcaption className="t-xs t-mute">教材第 {ex.page} 页「{page.title}」，整本教材在下方「完整讲解」</figcaption>
    </figure>
  );
}

function Step({ index, step, lesson, fields, fieldFrom, done, current, focused, busy, onToggle, onCheck, onFocus, onField, onFieldBlur, check }: {
  index: number; step: TutorialStep; lesson: Lesson; fields: Record<string, string>; fieldFrom: Record<string, number>;
  done: boolean; current: boolean; focused: boolean; busy: boolean;
  onToggle: () => void; onCheck: (text: string) => void; onFocus: () => void; onField: (key: string, value: string) => void; onFieldBlur: (key: string) => void; check?: StepCheck;
}) {
  const [copied, setCopied] = useState<'' | 'ok' | 'manual'>('');
  const [open, setOpen] = useState(false);
  const [explainOpen, setExplainOpen] = useState(false);
  const [result, setResult] = useState('');
  const promptRef = useRef<HTMLDivElement>(null);
  const checking = check && (check.run.status === 'queued' || check.run.status === 'running');
  /* 这一步要填的：自己要收集的，加上「给智能体的话」里还要用到的 */
  const inputs: StepField[] = useMemo(() => {
    const own = step.collect ?? [];
    const extra = slotsOf(step.agentPrompt).filter(k => !own.some(f => f.key === k)).map(k => ({ key: k, label: k }));
    return [...own, ...extra];
  }, [step]);
  const missing = slotsOf(step.agentPrompt).filter(k => !fields[k]?.trim());
  const ex = step.explain;
  return (
    <li className="lc-follow" data-step={step.id} data-done={done} data-current={current} data-focused={focused} onMouseEnter={onFocus} onFocusCapture={onFocus}>
      <button type="button" role="checkbox" aria-checked={done} aria-label={`第 ${index} 步：${done ? '已完成，点一下撤销' : '标为已完成'}`} className="lc-follow-check" onClick={onToggle} disabled={busy} data-lc="step-check">
        {done ? <Check size={16} strokeWidth={2.5} /> : <span className="lc-num">{index}</span>}
      </button>
      <div className="min-w-0 flex flex-col gap-3">
        <h3 className="t-strong">{step.title}</h3>
        <p>{step.instruction}</p>
        {ex && (
          <div>
            <button type="button" className="lc-explain" aria-expanded={explainOpen} onClick={() => setExplainOpen(o => !o)} data-lc="explain">
              {ex.kind === 'video' ? <PlayCircle size={16} /> : <FileText size={16} />}
              <span>{ex.kind === 'video' ? `看讲解 ${formatClock(ex.atSec)}–${formatClock(ex.untilSec)}` : `看教材${ex.label.split(' · ')[0]}`}</span>
              <span className="t-faint">{ex.kind === 'video' ? ex.label : ex.label.split(' · ')[1] ?? ''}</span>
              <ChevronDown size={16} className="lc-explain-caret" />
            </button>
            {explainOpen && <div className="mt-3"><Explain step={step} lesson={lesson} /></div>}
          </div>
        )}
        {step.tip && <p className="lc-tip t-s" data-lc="step-tip"><Lightbulb size={16} /><span><span className="t-strong">怎么判断：</span>{step.tip}</span></p>}
        {inputs.length > 0 && (
          <div className="lc-fields" data-lc="step-fields">
            {inputs.map(f => {
              const from = fieldFrom[f.key];
              const carried = from !== undefined && from < index;
              return (
                <label key={f.key} className="flex flex-col gap-1">
                  <span className="t-s flex items-center gap-2"><span className="t-strong">{f.label}</span>{carried && <span className="lc-chip" data-tone="pass">已从第 {from} 步带过来</span>}</span>
                  {f.multiline
                    ? <textarea className="lc-input" rows={3} value={fields[f.key] ?? ''} placeholder={f.placeholder} onChange={e => onField(f.key, e.target.value)} onBlur={() => onFieldBlur(f.key)} data-field={f.key} />
                    : <input className="lc-input" value={fields[f.key] ?? ''} placeholder={f.placeholder} onChange={e => onField(f.key, e.target.value)} onBlur={() => onFieldBlur(f.key)} data-field={f.key} />}
                </label>
              );
            })}
            {!step.agentPrompt && <p className="t-xs t-mute">写在这里，后面的步骤会自动带上，不用再找。</p>}
          </div>
        )}
        {step.agentPrompt && (
          <div className="lc-block">
            <div className="lc-block-head">
              <span>给智能体的话</span>
              <span className="ml-auto t-xs" aria-live="polite" data-lc="copy-state">
                {copied === 'ok' ? (missing.length ? `已复制。还有 ${missing.length} 处没填，粘贴后记得补上` : '已复制，粘贴到你的智能体发送即可')
                  : copied === 'manual' ? '复制没成功，已选中文字，请手动复制'
                  : missing.length ? `还有 ${missing.length} 处要填，在上面填好会自动换进来` : '已经填好，可以复制了'}
              </span>
            </div>
            <div ref={promptRef} className="t-s px-4 py-3" style={{ whiteSpace: 'pre-wrap' }} data-lc="agent-prompt">
              {step.agentPrompt.split(SLOT).map((part, k) => (k % 2 === 0
                ? <Fragment key={k}>{part}</Fragment>
                : fields[part]?.trim() ? <mark key={k} className="lc-filled">{fields[part].trim()}</mark> : <span key={k} className="lc-slot">{`{${part}}`}</span>))}
            </div>
            <div className="px-4 pb-4 flex items-center gap-3 flex-wrap">
              <Act onClick={async () => setCopied(await copyText(fillPrompt(step.agentPrompt!, fields), promptRef.current))} data-lc="copy-prompt" data-copied={copied}><Copy size={16} />复制给智能体</Act>
              <span className="t-xs t-mute">粘贴到你常用的 AI 助手对话框里，发送即可</span>
            </div>
          </div>
        )}
        <p className="t-s lc-expect"><span className="t-strong">做完应该看到：</span>{step.expected}</p>
        {step.expectedImage && <figure className="lc-expect-inline md:hidden" data-visual><img src={step.expectedImage} alt={`第 ${index} 步做完应该看到：${step.expected}`} loading="lazy" /></figure>}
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
export function FollowSteps({ courseId, lesson, next, onLessonStatus }: {
  courseId: string; lesson: Lesson; next?: { title: string; go: () => void }; onLessonStatus: (stepsDone: string[], status: 'done' | 'current') => void;
}) {
  const [done, setDone] = useState<string[]>(lesson.stepsDone);
  const [fields, setFields] = useState<Record<string, string>>(lesson.fields ?? {});
  const saved = useRef<Record<string, string>>(lesson.fields ?? {});
  /* 每个键第一次出现在第几步：后面的步骤显示「已从第 n 步带过来」 */
  const fieldFrom = useMemo(() => {
    const m: Record<string, number> = {};
    lesson.steps.forEach((st, i) => { for (const k of [...(st.collect ?? []).map(f => f.key), ...slotsOf(st.agentPrompt)]) if (m[k] === undefined) m[k] = i + 1; });
    return m;
  }, [lesson.steps]);
  const saveField = async (key: string) => {
    if ((fields[key] ?? '') === (saved.current[key] ?? '')) return;
    const res = await saveLessonFields(courseId, lesson.id, { [key]: fields[key] ?? '' });
    if (res.success) saved.current = res.data.fields; else setError(res.error?.message ?? '填写的内容没有保存上');
  };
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
        <p className="t-mute mt-2">从第 1 步开始，不用先看完视频：每一步里都有那一段讲解。要动手的地方，填好空、点「复制给智能体」让你的智能体代劳。<span className="max-md:hidden">右边是这一步做完应该看到的样子。</span></p>
        {error && <p className="mt-4 lc-alert" role="alert">{error}。已做完的步骤都保存着，可以再点一次。</p>}
        {done.length === lesson.steps.length && lesson.steps.length > 0 && (
          <div className="lc-paper lc-done-card mt-6" data-lc="lesson-complete">
            <span className="lc-icon-tile" data-tone="pass"><PartyPopper size={20} /></span>
            <div className="min-w-0 flex-1">
              <div className="t-strong">第 {lesson.index} 课学完了</div>
              <div className="t-s t-mute">{lesson.steps.length} 步都做完了，进度已经记下。{next ? '趁热打铁，下一课接着做。' : '整门课都学完了。'}</div>
            </div>
            {next && <Act tone="primary" onClick={next.go} data-lc="next-lesson">下一课：{next.title}<ArrowRight size={16} /></Act>}
          </div>
        )}
        <div className="lc-follow-layout mt-6">
          <ol className="lc-follow-list">
            {lesson.steps.map((s, i) => (
              <Step key={s.id} index={i + 1} step={s} lesson={lesson} fields={fields} fieldFrom={fieldFrom} done={done.includes(s.id)} current={s.id === firstOpen} focused={s.id === shownId} busy={busy}
                onToggle={() => void toggle(s)} onCheck={text => void check(s, text)} onFocus={() => setFocusId(s.id)} check={checks[s.id]}
                onField={(k, v) => setFields(f => ({ ...f, [k]: v }))} onFieldBlur={k => void saveField(k)} />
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
