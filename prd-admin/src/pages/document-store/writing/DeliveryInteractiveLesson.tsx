import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/design/Button';
import type { InformationDeliveryArchive } from '@/services/real/webPages';
import { resolveCitations } from './deliveryCitations';
import { blankPractice, remainingQuestions, restorePractice, wrongQuestions, type PracticeProgress } from './deliveryPractice';
import './deliveryInteractiveLesson.css';

type Scene = {
  kind: 'split' | 'clock' | 'handoff' | 'sequence' | 'decision' | 'options' | 'extract' | 'complete' | 'correction';
  labels: string[];
  value?: string;
};
type Practice = { question: string; answer: string; choices: string[]; correct: number; focus?: string };
type Chapter = {
  title: string;
  narration: string;
  steps: string[];
  basis: string[];
  scene?: Scene;
  practice?: Practice;
};
export type InteractiveCourse = { chapters: Chapter[]; openQuestions: string[] };
// One explicit rule per diagram. Older arbitrary keywords must not acquire a causal arrow.
function pairedRule(line: string, labels: string[]) {
  if (labels.length !== 2) return false;
  return line.split(/(?<=[。！？!?\n；;])/).some(s => {
    const parts = s.replace(/[。！!\n；;]$/, '').split(/[，,]/);
    return !/[？?]$/.test(s) && parts.length === 2 && parts.every((part, i) => part.trim() === labels[i]);
  });
}

// Reuse a complete excerpt, never an independent paraphrase of the rule.
function practiceFocus(line: string, focus?: string) {
  if (typeof focus !== 'string' || !focus || focus.length > 76 || focus.trim() !== focus ||
      !/[\p{L}\p{Nd}]/u.test(focus) || /[？?\p{Cc}]/u.test(focus)) return;
  const at = line.indexOf(focus);
  if (at < 0) return;
  const before = line.slice(0, at).trimEnd();
  const ends = /[。！!]$/.test(focus);
  if (before && !/[。！？!?]$/.test(before)) return;
  if (!ends && line.slice(at + focus.length).trim()) return;
  if ((focus.match(/[。！!]/g) ?? []).length + (ends ? 0 : 1) <= 2) return focus;
}

function prohibited(line: string, at: number) {
  const clause = line.slice(0, at).split(/[，,。；;！!？?\n]/).at(-1) ?? '';
  return /禁止|不得|不能|不可|严禁|不要|不允许|不代表|不应|无需|不再|不准|避免|勿|并非|[不未没无非别]\s*$/.test(clause);
}

function misconception(clause: string) {
  return /误以为|误认为|误当|错以为|误解为|误读成|误解是|误区是|错把|错当|是错的|是错误的|是误操作|是误解|是误读|是误区/.test(clause);
}

function refuted(line: string, at: number) {
  const prefix = line.slice(0, at).split(/[，,。；;！!？?\n]/).at(-1) ?? '';
  const [clause, next] = line.slice(at).split(/[，,。；;！!？?\n]/, 2);
  return misconception(prefix + clause) ||
    /^\s*(?:这|这个|这种|以上|上述|这样)(?:做法|说法|判断|理解|做)?(?:是误解|是错误|是错的|是误读|是误区|并不正确|不对|不正确)/.test(next ?? '');
}

function correction(labels: string[]) {
  return labels.length === 2 && misconception(labels[0]) && !misconception(labels[1]) &&
    /^(其实|实际上?|正确(?:做法|说法|的是)|原文(?:写明|明确|允许|规定|说|是)|应当|应该).+/.test(labels[1]);
}

function preservesRelation(line: string, scene: Scene) {
  const { kind, labels } = scene;
  if (kind === 'decision' || kind === 'correction') return true; // separately validated as a complete pair
  if (kind === 'handoff' || kind === 'options') {
    if (kind === 'handoff' && labels.length !== 2) return false;
    return line.split(/[。！？!?\n；;]/).some(statement => {
      let end = 0;
      for (const label of labels) {
        const at = statement.indexOf(label, end);
        if (at < 0 || prohibited(statement, at) || refuted(statement, at)) return false;
        if (end && kind === 'handoff' && !/(?:交给|交到|移交|递给|转给|送给|发送至|发给|传给|传递给|转交|通知|告知|交由|交付给|提交给|交至)$/.test(statement.slice(end, at).trimEnd())) return false;
        end = at + label.length;
      }
      return kind !== 'options' || /选择|可选|任选|可以|或|也可|可用|可按|可读|可听|可看|可通过/.test(statement.slice(0, end));
    });
  }
  let offset = 0;
  for (const label of labels) {
    const at = line.indexOf(label, offset);
    if (at < 0 || prohibited(line, at) || (kind === 'sequence' && refuted(line, at))) return false;
    if (kind === 'sequence') offset = at + label.length;
  }
  return true;
}

function teachesChoice(focus: string, p: Practice) {
  const choice = p.choices[p.correct];
  const at = focus.indexOf(choice);
  return at >= 0 && !prohibited(focus, at) && !refuted(focus, at) && /^[。.!！]/.test(p.answer.trimStart().slice(choice.length).trimStart());
}

function Hint({ chapter }: { chapter: Chapter }) {
  const hint = chapter.practice?.focus;
  const start = hint ? chapter.narration.indexOf(hint) : -1;
  if (!hint || start < 0) return <>{chapter.narration}</>;
  return (
    <>
      {chapter.narration.slice(0, start)}
      <strong className="text-token-primary">{hint}</strong>
      {chapter.narration.slice(start + hint.length)}
    </>
  );
}

export function interactiveCourse(content: string): InteractiveCourse | null {
  try {
    const data = JSON.parse(content);
    if (data.lessonVersion !== 2 || !Array.isArray(data.chapters)) return null;
    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
    return {
      openQuestions: strings(data.openQuestions),
      chapters: data.chapters.flatMap((c: Record<string, unknown>) => {
        if (!c || typeof c.title !== 'string' || typeof c.narration !== 'string') return [];
        const p = c.practice as Practice | undefined,
          s = c.scene as Scene | undefined;
        const practice =
          p &&
          typeof p.question === 'string' &&
          typeof p.answer === 'string' &&
          Array.isArray(p.choices) &&
          p.choices.length >= 2 &&
          p.choices.length <= 4 &&
          p.choices.every((x) => typeof x === 'string') &&
          Number.isInteger(p.correct) &&
          p.correct >= 0 &&
          p.correct < p.choices.length &&
          p.answer.trimStart().startsWith(p.choices[p.correct]) &&
          !/^(?:是错|是有误|并非|不对|不可|不正确|是误操作)/.test(p.answer.trimStart().slice(p.choices[p.correct].length).trimStart()) &&
          !(typeof p.focus === 'string' && practiceFocus(c.narration, p.focus) && !teachesChoice(p.focus, p))
            ? { ...p, focus: practiceFocus(c.narration, p.focus) }
            : undefined;
        const scene =
          s &&
          ['split', 'clock', 'handoff', 'sequence', 'decision', 'options', 'extract', 'complete', 'correction'].includes(s.kind) &&
          Array.isArray(s.labels) &&
          s.labels.length >= 2 &&
          s.labels.length <= 3 &&
          s.labels.every(
            (x) => typeof x === 'string' && x.length <= 14 && c.narration!.toString().includes(x),
          ) &&
          (!['complete', 'extract'].includes(s.kind) || s.labels.length === 2) &&
          (!['decision', 'correction'].includes(s.kind) || pairedRule(c.narration, s.labels)) &&
          (s.kind !== 'correction' || correction(s.labels)) &&
          preservesRelation(c.narration, s) &&
          (!['split', 'clock'].includes(s.kind) ||
            (typeof s.value === 'string' && /^(\d+|\d{1,2}:\d{2})$/.test(s.value)))
            ? s
            : undefined;
        return [
          {
            title: c.title,
            narration: c.narration,
            steps: strings(c.steps),
            basis: strings(c.basis),
            scene,
            practice,
          },
        ];
      }),
    };
  } catch {
    return null;
  }
}

export function LessonScene({ scene }: { scene: Scene }) {
  const [replay, setReplay] = useState(0);
  const count = Number(scene.value);
  const dotCount = Number.isInteger(count) && count >= 2 && count <= 400 ? count : 0;
  const points = (amount: number, x: number, width: number) => {
    const cols = Math.min(20, Math.max(1, Math.ceil(Math.sqrt((amount * width) / 100))));
    const rows = Math.ceil(amount / cols);
    const gap = Math.min(width / (cols + 1), 94 / (rows + 1), 14);
    return Array.from({ length: amount }, (_, i) => (
      <circle
        key={i}
        cx={x + ((i % cols) + 1) * gap}
        cy={23 + (Math.floor(i / cols) + 1) * gap}
        r={Math.max(1.1, Math.min(3.5, gap * 0.25))}
        fill="var(--text-secondary)"
      />
    ));
  };
  const label = (text: string, x: number, y: number) => {
    const letters = Array.from(text);
    let cut = Math.min(7, letters.length);
    const numeric = (c: string) => /[0-9.:：．]/.test(c);
    if (cut < letters.length && numeric(letters[cut - 1]) && numeric(letters[cut])) {
      while (cut > 0 && numeric(letters[cut - 1])) cut--;
      if (!letters.slice(0, cut).join('').trim()) {
        while (cut < letters.length && numeric(letters[cut])) cut++;
      }
    }
    const lines = [letters.slice(0, cut), letters.slice(cut)].filter(line => line.length);
    return (
      <text x={x} y={y} textAnchor="middle" fill="var(--text-primary)" fontSize="18">
        {lines.map((line, i) => (
          <tspan key={i} x={x} dy={i ? 19 : lines.length > 1 ? -8 : 0}
            textLength={line.length > 7 ? 124 : undefined} lengthAdjust="spacingAndGlyphs">
            {line.join('')}
          </tspan>
        ))}
      </text>
    );
  };
  const correcting = scene.kind === 'correction';
  const warning = scene.kind === 'decision' && misconception(scene.labels[1]);
  const names: Record<Scene['kind'], string> = {
    split: '拆分', clock: '时间', decision: warning ? '可能的误解' : '条件判断', correction: '澄清误解', options: '并列选择', sequence: '操作顺序',
    handoff: '角色交接', extract: '对照原文', complete: '补全信息',
  };
  const [hour, minute] = (scene.value ?? '0:0').split(':').map(Number);
  const hand = (angle: number, length: number) =>
    `${240 + Math.sin(angle) * length} ${73 - Math.cos(angle) * length}`;
  return (
    <figure className="delivery-lesson-scene my-4 rounded-xl bg-token-nested p-4">
      <svg
        key={replay}
        role="img"
        aria-label={`${names[scene.kind]}图解：${scene.labels.join('，')}${scene.value ? '，' + scene.value : ''}`}
        viewBox="0 0 480 190"
        className="mx-auto w-full max-w-xl"
      >
        {scene.kind === 'clock' ? (
          <>
            <circle cx="240" cy="73" r="55" fill="none" stroke="var(--text-muted)" strokeWidth="2" />
            {[0, 1, 2, 3].map((n) => (
              <circle
                key={n}
                cx={240 + Math.sin((n * Math.PI) / 2) * 48}
                cy={73 - Math.cos((n * Math.PI) / 2) * 48}
                r="2"
                fill="var(--text-primary)"
              />
            ))}
            <path
              className="lesson-motion"
              d={`M240 73 L${hand((((hour % 12) + minute / 60) * Math.PI) / 6, 30)} M240 73 L${hand((minute * Math.PI) / 30, 44)}`}
              fill="none"
              stroke="var(--text-primary)"
              strokeWidth="3"
            />
            <text x="240" y="169" textAnchor="middle" fill="var(--text-primary)" fontSize="22">
              {scene.value}
            </text>
          </>
        ) : scene.kind === 'split' ? (
          <>
            <g className="lesson-motion" data-dot-count={dotCount}>
              {points(dotCount, 16, 160)}
            </g>
            <path
              className="lesson-motion"
              d="M190 73 H255 M245 65 L255 73 L245 81"
              fill="none"
              stroke="var(--text-primary)"
              strokeWidth="3"
            />
            <g className="lesson-split" data-split-count={dotCount}>
              {[2, 1, 0].map((i) => (
                <rect
                  key={i}
                  x={278 + i * 35}
                  y={57 - i * 18}
                  width="87"
                  height="70"
                  rx="8"
                  fill="var(--bg-card)"
                  stroke="var(--text-muted)"
                  strokeWidth="2"
                />
              ))}
              <text x="438" y="122" fill="var(--text-primary)" fontSize="29">
                …
              </text>
            </g>
            <text x="110" y="167" textAnchor="middle" fill="var(--text-primary)" fontSize="20">
              {scene.value}
            </text>
            <text x="374" y="167" textAnchor="middle" fill="var(--text-primary)" fontSize="18">
              拆分示意
            </text>
          </>
        ) : scene.kind === 'extract' || scene.kind === 'complete' ? (
          <g>
            <rect x="68" y="9" width="104" height="116" rx="7" fill="var(--bg-card)" stroke="var(--text-primary)" />
            <path d="M83 30 H157 M83 78 H157 M83 102 H133" stroke="var(--text-muted)" strokeWidth="5" />
            <rect x="306" y="25" width="108" height="85" rx="8" stroke="var(--text-muted)" fill="var(--bg-card)" />
            {scene.kind === 'extract' ? (
              <path d="M83 54 H157 M324 78 H366" stroke="var(--text-primary)" strokeWidth="5" />
            ) : (
              <path d="M83 54 H157" stroke="var(--text-muted)" strokeWidth="3" strokeDasharray="5 4" />
            )}
            <rect className="lesson-transfer" x="82" y="50" width="76" height="8" rx="3"
              style={{ animationDirection: scene.kind === 'extract' ? 'normal' : 'reverse' }} fill="var(--text-primary)" />
            {label(scene.labels[0], 120, 159)}
            {label(scene.labels[1], 360, 159)}
          </g>
        ) : scene.kind === 'options' ? (
          <g>
            {scene.labels.map((text, i) => {
              const x = 240 + (i - (scene.labels.length - 1) / 2) * 156;
              return (
                <g key={i} className="lesson-motion">
                  <path d={['M240 30 V48 H', x, ' V72'].join(' ')} stroke="var(--text-muted)" fill="none" strokeWidth="2" />
                  <rect x={x - 73} y="72" width="146" height="84" rx="12" fill="var(--bg-card)" stroke="var(--text-muted)" />
                  {label(text, x, 114)}
                </g>
              );
            })}
            <circle cx="240" cy="30" r="7" fill="var(--text-primary)" />
          </g>
        ) : scene.kind === 'decision' || correcting ? (
          <>
            {scene.labels.map((text, i) => {
              const caution = i ? warning : correcting;
              const tag = i ? warning ? '可能的误解' : correcting ? '澄清' : '' : correcting ? '误解' : '条件';
              const role = caution ? 'risk' : !i ? 'condition' : correcting ? 'correction' : 'action';
              const y = i ? 143 : 44;
              return (
                <g key={i} data-rule={role} className={i ? 'lesson-motion' : undefined}>
                  <circle cx="36" cy={y} r="23" fill="var(--bg-card)" stroke="var(--text-muted)" />
                  {caution ? (
                    <text x="36" y={y + 10} textAnchor="middle" fontSize="29" fontWeight="700" fill="var(--text-primary)">!</text>
                  ) : (
                    <path transform={'translate(36 ' + y + ')'}
                      d={i && correcting ? 'M-12 0 L-3 9 L13 -9' : 'M-10 -7 H10 M-10 0 H10 M-10 7 H3'}
                      stroke="var(--text-primary)" strokeWidth="3" fill="none" />
                  )}
                  {tag && <text x="266" y={y - 14} textAnchor="middle" fontSize="18" fill="var(--text-secondary)">{tag}</text>}
                  <text x="266" y={y + (tag ? 20 : 9)} textAnchor="middle" fontSize="26" fill="var(--text-primary)">{text}</text>
                </g>
              );
            })}
            <path className="lesson-motion" d="M36 76 V112 M28 103 L36 112 L44 103" fill="none" stroke="var(--text-primary)" strokeWidth="3" />
          </>
        ) : scene.kind === 'handoff' ? (
          <>
            {scene.labels.map((t, i) => {
              const x = 75 + (i * 330) / (scene.labels.length - 1);
              return (
                <g key={i}>
                  <circle cx={x} cy="46" r="14" fill="none" stroke="var(--text-primary)" />
                  <path
                    d={`M${x - 23} 92 Q${x - 23} 67 ${x} 67 Q${x + 23} 67 ${x + 23} 92`}
                    fill="none"
                    stroke="var(--text-primary)"
                    strokeWidth="2"
                  />
                  {label(t, x, 138)}
                </g>
              );
            })}
            <path d="M108 83 H371 M361 76 L371 83 L361 90" stroke="var(--text-muted)" fill="none" />
            <rect
              className="lesson-transfer"
              x="110"
              y="72"
              width="17"
              height="22"
              rx="3"
              fill="var(--bg-primary)"
              stroke="var(--text-primary)"
            />
          </>
        ) : (
          <>
            {scene.labels.map((t, i) => (
              <g key={i}>
                <rect
                  className="lesson-motion"
                  x={18 + (i * 440) / scene.labels.length}
                  y="42"
                  width={400 / scene.labels.length}
                  height="60"
                  rx="8"
                  fill="none"
                  stroke="var(--text-muted)"
                />
                {label(t, 18 + (i * 440) / scene.labels.length + 200 / scene.labels.length, 77)}
              </g>
            ))}
            <path
              className="lesson-motion"
              d="M80 125 H401 M391 117 L401 125 L391 133"
              stroke="var(--text-primary)"
              fill="none"
            />
          </>
        )}
      </svg>
      {scene.kind === 'split' && (
        <p className="text-center text-xs text-token-secondary">
          点阵表示总数，具体拆分方式请对照原文。
        </p>
      )}
      {['clock', 'split'].includes(scene.kind) && (
        <figcaption className="flex flex-wrap justify-center gap-6 text-sm">
          {scene.labels.map((s, i) => (
            <span key={i}>{s}</span>
          ))}
        </figcaption>
      )}
      <Button variant="ghost" size="sm" onClick={() => setReplay((n) => n + 1)}>
        重播图解
      </Button>
    </figure>
  );
}

export type PracticeRequest = { chapter: number };
type References = Pick<InformationDeliveryArchive, 'sources' | 'authorDecisions'>;

function QuestionEvidence({ basis, references }: { basis: string[]; references: References }) {
  const { sources, authorDecisions } = references;
  const passages = resolveCitations(sources, basis);
  const decisions = [...(authorDecisions ?? [])].sort((a, b) => b.revision - a.revision);
  return (
    <section aria-label="本题原文摘录" className="grid gap-3 text-sm leading-relaxed">
      {!!decisions.length && <div>
        <h4 className="font-semibold">作者裁定与补充{decisions.length > 1 && '（最新在前）'}</h4>
        {decisions.map(d => <p className="mt-1 whitespace-pre-wrap" key={d.id}>{d.text}</p>)}
        <p className="mt-2 text-token-secondary">下方保留原始条文。同一事项有冲突时，以作者最新明确裁定为准。</p>
      </div>}
      {passages.map(({ source, heading, start, end }) => (
        <div key={source + ':' + start}>
          <h4 className="font-semibold">{sources[source].title} · {heading}</h4>
          <blockquote className="mt-1 whitespace-pre-wrap">{sources[source].content.slice(start, end).trim()}</blockquote>
        </div>
      ))}
      {!passages.length && <p className="text-token-secondary">未能唯一定位原文段落，可展开本题依据，查看完整资料。</p>}
    </section>
  );
}

export function DeliveryInteractiveLesson({
  course,
  scope,
  request,
  references,
  visible = true,
  onPracticeChange,
  onOpenSources,
  preview = false,
  onReturn,
}: {
  onReturn?: (index: number) => void;
  course: InteractiveCourse;
  scope: string;
  request?: PracticeRequest;
  references?: References;
  visible?: boolean;
  preview?: boolean;
  onPracticeChange?: (active: boolean) => void;
  onOpenSources?: (basis: string[]) => void;
}) {
  const questions = course.chapters.filter((c): c is Chapter & { practice: Practice } => !!c.practice);
  const storageKey = 'map-delivery-practice:' + scope;
  const [progress, setProgress] = useState<PracticeProgress>(() =>
    preview ? blankPractice() : restorePractice(storageKey, questions.map(c => c.practice.choices.length)),
  );
  const [selected, setSelected] = useState<number>();
  const [retry, setRetry] = useState(false);
  const questionTitle = useRef<HTMLHeadingElement>(null);
  const questionArea = useRef<HTMLElement>(null);
  const lastRequest = useRef<PracticeRequest>();
  const [chapter, setChapter] = useState(0);
  const [showAnswers, setShowAnswers] = useState(false);
  useLayoutEffect(() => {
    onPracticeChange?.(progress.active);
  }, [progress.active, onPracticeChange]);
  const startAt = useCallback((index: number) => {
    if (index < 0) return;
    setSelected(undefined);
    setRetry(false);
    setProgress(p => {
      const inReview = !!p.review && !p.finished && wrongQuestions(p.answers, questions.length).includes(index);
      const passed = inReview ? p.review?.[index]?.passed : p.answers[index]?.passed;
      const repeat = passed
        ? p.repeat?.index === index && !p.repeat.answers[index]?.passed ? p.repeat : { index, answers: {} }
        : undefined;
      return { ...p, index, repeat, active: true, finished: false };
    });
  }, [questions.length]);
  useLayoutEffect(() => {
    if (!request || request === lastRequest.current) return;
    lastRequest.current = request;
    // Only an explicit, matching chapter can start an archived exercise.
    startAt(questions.findIndex(c => c === course.chapters[request.chapter]));
  }, [request, questions, course.chapters, startAt]);
  useLayoutEffect(() => {
    if (!progress.active || !visible) return;
    (questionTitle.current ?? questionArea.current)?.focus({ preventScroll: true });
    questionArea.current?.scrollIntoView?.({ block: 'start' });
  }, [progress.active, progress.index, progress.finished, visible]);
  useEffect(() => {
    if (!preview) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(progress));
      } catch {
        /* Practice still works without storage. */
      }
    }
  }, [progress, storageKey, preview]);
  const current = questions[progress.index];
  const answers = progress.repeat?.answers ?? progress.review ?? progress.answers;
  const answer = answers[progress.index];
  const locked = !!answer && !retry;
  const choice = locked ? answer.choice : selected;
  const missed = wrongQuestions(progress.answers, questions.length);
  const pending = remainingQuestions(progress, questions.length);
  const mistakes = Object.values(progress.answers).reduce(
    (n, p) => n + Math.max(0, p.attempts - (p.passed ? 1 : 0)), 0,
  );
  const start = () => setProgress(p => ({ ...p, active: true }));
  const restart = (review: boolean) => {
    setProgress(review
      ? { ...progress, repeat: undefined, review: {}, index: missed[0], active: true, finished: false }
      : { ...blankPractice(), active: true });
    setRetry(false);
    setSelected(undefined);
  };
  if (progress.active && current)
    return (
      <article ref={questionArea} tabIndex={-1} aria-label="互动练习" className="grid scroll-mt-3 gap-4 py-4 max-md:[&_button]:min-h-11">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">
            {progress.finished
              ? '练习结果'
              : progress.repeat ? '本章复练' : progress.review
                ? `错题复练 · 第 ${missed.indexOf(progress.index) + 1} / ${missed.length} 题`
                : `按角色判断 · 第 ${progress.index + 1} / ${questions.length} 题`}
          </h2>
          <Button variant="ghost" onClick={() => {
            const index = course.chapters.indexOf(current);
            if (preview) setChapter(index);
            else onReturn?.(index);
            setProgress(p => ({ ...p, active: false }));
          }}>
            返回讲解
          </Button>
        </div>
        {progress.finished ? (
          <>
            <p role="status" className="text-xl font-semibold">
              {progress.repeat
                ? (answer?.attempts ?? 0) > 1 ? '本章复练改正后通过' : '本章复练首次答对'
                : mistakes ? '改正后通过' : '全程首次答对'}
            </p>
            <p>
              首轮已完成 {questions.length} 道判断
              {mistakes ? `，共 ${mistakes} 次错误后重新核对依据。` : '，首轮全部答对。'}
            </p>
            {progress.review && <p>已完成 {missed.length} 道错题复练。上方保留首轮结果。</p>}
            {!!missed.length && (
              <div className="grid gap-2">
                <h3 className="font-semibold">首轮需要改正的行动</h3>
                {missed.map(i => <div key={i} className="py-1">
                  <p>{questions[i].practice.question}</p>
                  <p className="mt-1 text-token-secondary">{questions[i].practice.answer}</p>
                </div>)}
                <Button variant="primary" onClick={() => restart(true)}>只重练错题</Button>
              </div>
            )}
            <Button onClick={() => restart(false)}>重新练习</Button>
          </>
        ) : (
          <>
            <p className="text-sm text-token-secondary">
              依据第 {course.chapters.indexOf(current) + 1} 章作判断
            </p>
            <h3 ref={questionTitle} tabIndex={-1} className="text-xl font-semibold">{current.practice.question}</h3>
            <div role="group" aria-label="选择你的行动" className="grid gap-2">
              {current.practice.choices.map((text, i) => (
                <button
                  key={i}
                  type="button"
                  aria-pressed={choice === i}
                  disabled={locked}
                  className="flex min-h-11 items-start gap-3 py-2 text-left leading-relaxed enabled:hover:underline"
                  onClick={() => setSelected(i)}
                >
                  <span aria-hidden className={choice === i
                    ? 'mt-1 size-4 shrink-0 rounded-full border-[5px] border-[var(--accent-primary)]'
                    : 'mt-1 size-4 shrink-0 rounded-full border border-current'} />
                  {text}
                </button>
              ))}
            </div>
            {!locked && (
              <Button
                variant="primary"
                disabled={selected === undefined}
                onClick={() => {
                  if (selected === undefined) return;
                  const passed = selected === current.practice.correct;
                  const updated = { ...answers, [progress.index]: { attempts: (answer?.attempts ?? 0) + 1, passed, choice: selected } };
                  setProgress(p => {
                    if (p.repeat) return { ...p, repeat: { ...p.repeat, answers: updated } };
                    return p.review ? { ...p, review: updated } : { ...p, answers: updated };
                  });
                  setRetry(false);
                }}
              >
                提交判断
              </Button>
            )}
            {locked && !answer.passed && (
              <div role="status">
                <p>还未答对，请再核对条件和依据。</p>
                <p className="my-2 text-token-secondary"><Hint chapter={current} /></p>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setRetry(true);
                    setSelected(undefined);
                  }}
                >
                  重新判断
                </Button>
              </div>
            )}
            {answer?.passed && (
              <>
                <p role="status">判断正确。{current.practice.answer}</p>
                <Button
                  onClick={() => {
                    setRetry(false);
                    setSelected(undefined);
                    setProgress((p) =>
                      pending.length
                        ? { ...p, repeat: undefined, index: pending[0] }
                        : { ...p, finished: true },
                    );
                  }}
                >
                  {pending.length ? '下一题' : '查看练习结果'}
                </Button>
              </>
            )}
            {locked && !answer.passed && references && <QuestionEvidence basis={current.basis} references={references} />}
            {!!answer?.attempts && (
              <details key={progress.index} className="text-sm">
                <summary className="cursor-pointer py-3">就地核对本题依据</summary>
                <ul className="space-y-2">
                  {current.basis.map((basis, i) => (
                    <li key={i}>{basis}</li>
                  ))}
                </ul>
                {answer.passed && references && <QuestionEvidence basis={current.basis} references={references} />}
                {onOpenSources && (
                  <Button variant="ghost" onClick={() => onOpenSources(current.basis)}>
                    打开原文与裁定
                  </Button>
                )}
              </details>
            )}
          </>
        )}
      </article>
    );
  // The reader owns chapter navigation, media and the single practice action.
  if (!preview) return null;
  return (
    <article className="grid gap-5 py-3" aria-label="动态讲解与练习">
      <div className="flex flex-wrap items-center gap-3">
        {!onPracticeChange && (
          <Button disabled={!questions.length} onClick={start}>
            {progress.index || Object.keys(progress.answers).length ? '继续互动练习' : '开始互动练习'}
          </Button>
        )}
        <span className="text-sm text-token-secondary">
          {questions.length
            ? `${questions.length} 道角色判断，答对后继续`
            : '本稿没有可判分练习，可阅读讲解与依据。'}
        </span>
      </div>
      {!!course.openQuestions.length && (
        <div>
          <h3 className="font-medium">需要作者确认</h3>
          {course.openQuestions.map((q, i) => (
            <p key={i}>{q}</p>
          ))}
        </div>
      )}
      <nav aria-label="图解章节" className="flex flex-wrap gap-2">
        {course.chapters.map((c, i) => (
          <Button
            key={i}
            variant={chapter === i ? 'primary' : 'secondary'}
            className="h-auto max-w-full whitespace-normal py-2 text-left"
            aria-pressed={chapter === i}
            onClick={() => setChapter(i)}
          >
            {c.title}
          </Button>
        ))}
      </nav>
      {course.chapters[chapter] && (
        <section>
          <h3 tabIndex={-1} className="scroll-mt-4 text-xl font-semibold">
            {course.chapters[chapter].title}
          </h3>
          {course.chapters[chapter].scene ? (
            <LessonScene key={chapter} scene={course.chapters[chapter].scene!} />
          ) : (
            <p role="alert" className="my-3 text-sm text-token-secondary">
              本章图解数据不完整，请按讲稿阅读并由作者核对。
            </p>
          )}
          <p className="my-3 leading-relaxed">{course.chapters[chapter].narration}</p>
          <ol className="ml-5 list-decimal space-y-2">
            {course.chapters[chapter].steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
          <details className="mt-4 text-sm">
            <summary className="cursor-pointer py-3">本章依据</summary>
            {course.chapters[chapter].basis.map((s, i) => (
              <p key={i}>{s}</p>
            ))}
            {onOpenSources && (
              <Button variant="ghost" onClick={() => onOpenSources(course.chapters[chapter].basis)}>
                查看原文与裁定
              </Button>
            )}
          </details>
        </section>
      )}
      {preview && (
        <details onToggle={(e) => setShowAnswers(e.currentTarget.open)}>
          <summary className="cursor-pointer py-3 font-medium">作者核对练习与答案</summary>
          {showAnswers &&
            questions.map((c, i) => (
              <section key={i} className="py-3">
                <h4>{c.practice.question}</h4>
                <p>正确选择：{c.practice.choices[c.practice.correct]}</p>
                <p>{c.practice.answer}</p>
                <p className="text-sm text-token-secondary">{c.basis.join(' · ')}</p>
              </section>
            ))}
        </details>
      )}
    </article>
  );
}
