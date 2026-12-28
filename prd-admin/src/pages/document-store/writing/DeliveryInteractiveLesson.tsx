import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/design/Button';
import './deliveryInteractiveLesson.css';

type Scene = {
  kind: 'split' | 'clock' | 'handoff' | 'sequence' | 'decision';
  labels: string[];
  value?: string;
};
type Practice = { question: string; answer: string; choices: string[]; correct: number };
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
  const start = line.indexOf(labels[0]);
  const end = line.indexOf(labels[1], start + labels[0].length);
  return start >= 0 && end >= 0 && [start, end].every(i => i === 0 || !/[不未无非禁勿没别]/.test(line[i - 1]));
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
          p.correct < p.choices.length
            ? p
            : undefined;
        const scene =
          s &&
          ['split', 'clock', 'handoff', 'sequence', 'decision'].includes(s.kind) &&
          Array.isArray(s.labels) &&
          s.labels.length >= 2 &&
          s.labels.length <= 3 &&
          s.labels.every(
            (x) => typeof x === 'string' && x.length <= 14 && c.narration!.toString().includes(x),
          ) &&
          (s.kind !== 'decision' || pairedRule(c.narration, s.labels)) &&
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

function LessonScene({ scene }: { scene: Scene }) {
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
  const [hour, minute] = (scene.value ?? '0:0').split(':').map(Number);
  const hand = (angle: number, length: number) =>
    `${240 + Math.sin(angle) * length} ${73 - Math.cos(angle) * length}`;
  return (
    <figure className="delivery-lesson-scene my-4 rounded-xl bg-token-nested p-4">
      <svg
        key={replay}
        role="img"
        aria-label={`${scene.kind === 'split' ? '分包' : scene.kind === 'clock' ? '时间' : scene.kind === 'decision' ? '条件与行动' : scene.kind === 'sequence' ? '操作顺序' : '角色交接'}图解：${scene.labels.join('，')}${scene.value ? '，' + scene.value : ''}`}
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
        ) : scene.kind === 'decision' ? (
          <>
            {scene.labels.map((text, i) => (
              <g key={i} data-rule={i ? 'action' : 'condition'} className={i ? 'lesson-motion' : undefined}>
                <rect x={16 + i * 251} y="22" width="197" height="144" rx="16" fill="var(--bg-card)" stroke="var(--text-muted)" />
                <text x={114 + i * 251} y="62" textAnchor="middle" fontSize="19" fill="var(--text-secondary)">
                  {i ? '应对行动' : '触发条件'}
                </text>
                {label(text, 114 + i * 251, 114)}
              </g>
            ))}
            <path className="lesson-motion" d="M220 94 H260 M250 84 L260 94 L250 104" fill="none" stroke="var(--text-primary)" strokeWidth="3" />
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
          点阵按讲稿数字作分包示意。实际分批上限和操作条件以原文为准。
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

type Progress = {
  index: number;
  active: boolean;
  answers: Record<number, { attempts: number; passed: boolean }>;
  finished: boolean;
};
const blank = (): Progress => ({ index: 0, active: false, answers: {}, finished: false });
export function DeliveryInteractiveLesson({
  course,
  scope,
  request = 0,
  onPracticeChange,
  onOpenSources,
  preview = false,
  reading,
  onOpenChapter,
}: {
  reading?: { index: number };
  onOpenChapter?: (index: number) => void;
  course: InteractiveCourse;
  scope: string;
  request?: number;
  preview?: boolean;
  onPracticeChange?: (active: boolean) => void;
  onOpenSources?: () => void;
}) {
  const questions = course.chapters.filter((c): c is Chapter & { practice: Practice } => !!c.practice);
  const storageKey = 'map-delivery-practice:' + scope;
  const [progress, setProgress] = useState<Progress>(() => {
    if (preview) return blank();
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
      if (
        value &&
        Number.isInteger(value.index) &&
        value.index >= 0 &&
        value.index < questions.length &&
        typeof value.active === 'boolean' &&
        value.answers &&
        typeof value.answers === 'object'
      ) {
        const answers: Progress['answers'] = {};
        for (const [key, entry] of Object.entries(value.answers)) {
          const item = entry as Progress['answers'][number];
          if (
            Number.isInteger(Number(key)) &&
            Number(key) >= 0 &&
            Number(key) < questions.length &&
            item &&
            Number.isInteger(item.attempts) &&
            item.attempts > 0 &&
            typeof item.passed === 'boolean'
          )
            answers[Number(key)] = item;
        }
        return {
          index: value.index,
          active: value.active,
          answers,
          finished: !!value.finished && questions.every((_, i) => answers[i]?.passed),
        };
      }
    } catch {
      /* Browser storage is optional; the original remains on the server. */
    }
    return blank();
  });
  const [selected, setSelected] = useState<number>();
  const [feedback, setFeedback] = useState<'wrong' | 'correct' | 'retry'>();
  const [chapter, setChapter] = useState(0);
  const [showAnswers, setShowAnswers] = useState(false);
  const chapterTitle = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (!reading || reading.index < 0 || reading.index >= course.chapters.length) return;
    setChapter(reading.index);
    chapterTitle.current?.focus();
    chapterTitle.current?.scrollIntoView?.({ block: 'start' });
  }, [reading, course.chapters.length]);
  useLayoutEffect(() => {
    onPracticeChange?.(progress.active);
  }, [progress.active, onPracticeChange]);
  useLayoutEffect(() => {
    if (request) setProgress((p) => ({ ...p, active: true }));
  }, [request]);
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
  const answer = progress.answers[progress.index];
  const mistakes = Object.values(progress.answers).reduce(
    (n, p) => n + Math.max(0, p.attempts - (p.passed ? 1 : 0)),
    0,
  );
  const start = () => {
    setSelected(undefined);
    setFeedback(undefined);
    setProgress((p) => ({ ...p, active: true }));
  };
  if (progress.active && current)
    return (
      <article aria-label="互动练习" className="grid gap-4 py-4 max-md:[&_button]:min-h-11">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">
            {progress.finished
              ? '练习结果'
              : `按角色判断 · 第 ${progress.index + 1} / ${questions.length} 题`}
          </h2>
          <Button variant="secondary" onClick={() => setProgress((p) => ({ ...p, active: false }))}>
            返回讲解
          </Button>
        </div>
        {progress.finished ? (
          <>
            <p role="status" className="text-xl font-semibold">
              {mistakes ? '改正后通过' : '全程首次答对'}
            </p>
            <p>
              已完成 {questions.length} 道判断
              {mistakes ? `，共 ${mistakes} 次错误后重新核对依据。` : '，每题首次判断均正确。'}
            </p>
            <Button
              onClick={() => {
                setProgress({ ...blank(), active: true });
                setFeedback(undefined);
                setSelected(undefined);
              }}
            >
              重新练习
            </Button>
          </>
        ) : (
          <>
            <p className="text-sm text-token-secondary">
              依据第 {course.chapters.indexOf(current) + 1} 章作判断
            </p>
            <h3 className="text-xl font-semibold">{current.practice.question}</h3>
            <div role="group" aria-label="选择你的行动" className="grid gap-2">
              {current.practice.choices.map((text, i) => (
                <Button
                  key={i}
                  variant={selected === i ? 'primary' : 'secondary'}
                  aria-pressed={selected === i}
                  disabled={feedback === 'wrong' || !!answer?.passed}
                  className="min-h-11 h-auto justify-start whitespace-normal py-3 text-left"
                  onClick={() => setSelected(i)}
                >
                  {text}
                </Button>
              ))}
            </div>
            {(feedback === 'retry' || (!feedback && !answer)) && (
              <Button
                variant="primary"
                disabled={selected === undefined}
                onClick={() => {
                  if (selected === undefined) return;
                  const passed = selected === current.practice.correct;
                  setProgress((p) => ({
                    ...p,
                    answers: {
                      ...p.answers,
                      [p.index]: { attempts: (p.answers[p.index]?.attempts ?? 0) + 1, passed },
                    },
                  }));
                  setFeedback(passed ? 'correct' : 'wrong');
                }}
              >
                提交判断
              </Button>
            )}
            {(feedback === 'wrong' || (!feedback && answer && !answer.passed)) && (
              <div role="status">
                <p>还未答对，请再核对条件和依据。</p>
                <p className="my-2 text-token-secondary">{current.narration}</p>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setFeedback('retry');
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
                    setFeedback(undefined);
                    setSelected(undefined);
                    setProgress((p) =>
                      p.index + 1 < questions.length
                        ? { ...p, index: p.index + 1 }
                        : { ...p, finished: true },
                    );
                  }}
                >
                  {progress.index + 1 < questions.length ? '下一题' : '查看练习结果'}
                </Button>
              </>
            )}
            {!!answer?.attempts && (
              <details className="text-sm">
                <summary className="cursor-pointer py-3">就地核对本题依据</summary>
                <ul className="space-y-2">
                  {current.basis.map((basis, i) => (
                    <li key={i}>{basis}</li>
                  ))}
                </ul>
                {onOpenSources && (
                  <Button variant="ghost" onClick={onOpenSources}>
                    打开原文与裁定
                  </Button>
                )}
              </details>
            )}
          </>
        )}
      </article>
    );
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
          <h3 ref={chapterTitle} tabIndex={-1} className="scroll-mt-4 text-xl font-semibold">
            {course.chapters[chapter].title}
          </h3>
          {onOpenChapter && (
            <Button variant="secondary" onClick={() => onOpenChapter(chapter)}>
              定位本章讲解
            </Button>
          )}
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
              <Button variant="ghost" onClick={onOpenSources}>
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
