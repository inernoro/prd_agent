import { useRef, useState } from 'react';
import { ArrowUpRight, Check, RotateCcw } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { Dialog } from '@/components/ui/Dialog';
import { lessonPatterns, type LessonPattern } from './lessonPatterns';
import { LessonCover } from './TemplateFrames';
import { handlePickerEscape, restorePickerFocus } from './dialogFocus';

function TryPattern({ pattern, trigger, onClose, onPick }: {
  trigger: HTMLButtonElement;
  pattern: LessonPattern; onClose: () => void; onPick: () => void;
}) {
  const applied = useRef(false);
  const [choice, setChoice] = useState<number>();
  const result = choice === undefined ? undefined : pattern.options[choice];
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }} title={`试一试 · ${pattern.title}`}
      onKeyDown={event => handlePickerEscape(event, onClose)}
      onCloseAutoFocus={event => restorePickerFocus(event, applied.current ? undefined : trigger)}
      maxWidth={510} contentClassName="qc-try-pattern"
      content={
        <>
          <LessonCover pattern={pattern} />
          <p className="mb-3 mt-4 text-sm leading-6 text-token-secondary">模拟案例 · {pattern.context}</p>
          <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
            <legend className="mb-2 p-0 font-semibold">{pattern.question}</legend>
            {pattern.options.map((option, i) => (
              <button type="button" key={option.text} aria-pressed={choice === i} onClick={() => setChoice(i)}
                className="flex min-h-11 items-center gap-2 rounded-xl border border-token-subtle px-3 py-2 text-left text-sm hover-bg-soft aria-pressed:border-[var(--accent-primary)] aria-pressed:bg-[var(--selection-bg)]">
                <span className="text-token-secondary">{i === 0 ? 'A' : 'B'}</span>{option.text}
              </button>
            ))}
          </fieldset>
          <p className="mb-0 mt-3 text-sm leading-6" role="status">
            {result && <strong>{'correct' in result ? '判断正确。' : '再想想。'}</strong>}
            {result?.feedback ?? '选择一个做法，看看理由。使用模板时会换成你的教材。'}
          </p>
        </>
      }
      actions={<>
        <Button variant="ghost" onClick={() => setChoice(undefined)} disabled={!result}><RotateCcw size={14} />重试</Button>
        <Button variant="primary" onClick={() => { applied.current = true; onPick(); }}>使用这个模板</Button>
      </>} />
  );
}

export function LessonPatterns({ current, onPick }: { current?: LessonPattern; onPick: (pattern: LessonPattern) => void }) {
  const [preview, setPreview] = useState<{ pattern: LessonPattern; trigger: HTMLButtonElement }>();
  return (
    <section className="mt-10 max-md:mt-7" aria-label="精选教学模板" data-qc="lesson-patterns">
      <h2 className="m-0 text-base font-semibold text-token-primary">精选教学模板</h2>
      <div className="mt-3 grid gap-5 sm:grid-cols-2">
        {lessonPatterns.map(item => {
          const active = current?.id === item.id;
          return (
            <article key={item.id} className="qc-pattern" data-selected={active}>
              <button className="qc-pattern-preview" type="button" onClick={event => setPreview({ pattern: item, trigger: event.currentTarget })} aria-label={`试读${item.source} · ${item.title}`}>
                <LessonCover pattern={item} />
                <span>试读<ArrowUpRight size={14} aria-hidden /></span>
              </button>
              <div className="mt-3 flex items-center gap-2">
                <h3 className="m-0 text-[15px] font-semibold">{item.title}</h3>
                {item.id === 'evidence' && <span className="text-xs font-medium text-[color:var(--accent-fg-success)]">推荐</span>}
                <button type="button" aria-label={`使用${item.title}模板`} aria-pressed={active}
                  onClick={() => onPick(item)} className="qc-pattern-use">
                  {active ? <><Check size={14} aria-hidden />已使用</> : '使用模板'}
                </button>
              </div>
              <p className="m-0 text-[13px] leading-6 text-token-secondary">{item.line}</p>
            </article>
          );
        })}
      </div>
      {preview && <TryPattern {...preview} onClose={() => setPreview(undefined)}
        onPick={() => { onPick(preview.pattern); setPreview(undefined); }} />}
    </section>
  );
}
