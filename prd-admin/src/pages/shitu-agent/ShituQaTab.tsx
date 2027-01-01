import { useReferenceQa } from '@/components/streaming/useReferenceQa';
import { ReferenceAnswer } from '@/components/streaming/ReferenceAnswer';
import { AiComposer } from '@/components/design/AiComposer';
import {
  Sparkles, MessageSquarePlus,
} from 'lucide-react';
import { SHITU_QA_STREAM_URL } from '@/services';
import type { ShituCategoryKey } from '@/services';
import { Button } from '@/components/design/Button';

interface Props {
  categoryKey: ShituCategoryKey;
  categoryLabel: string;
  storeId: string;
  exampleQuestions: string[];
  onModelChange?: (model: { name?: string; platform?: string } | null) => void;
}

export function ShituQaTab({ categoryKey, categoryLabel, storeId, exampleQuestions, onModelChange }: Props) {
  const { turns, model, input, setInput, scrollRef, isStreaming, startNewSession, send, abort } = useReferenceQa({
    sessionPrefix: `shitu-${categoryKey}`,
    url: SHITU_QA_STREAM_URL,
    scope: { categoryKey, referenceStoreIds: [storeId] },
    onModelChange,
  });

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col">
      <div className="shrink-0 py-2 flex items-center gap-2 text-xs text-token-secondary">
        <Sparkles className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate text-token-primary">{categoryLabel} · 仅参考当前分类</span>
        {model?.name && <span className="truncate" title={model.name}>{model.name}{model.platform && ` · ${model.platform}`}</span>}
        <div className="flex-1" />
        <Button variant="ghost" onClick={startNewSession} className="shrink-0 !h-8 !px-2 !text-xs" disabled={isStreaming}>
          <MessageSquarePlus className="w-3 h-3 mr-1" /> 新对话
        </Button>
      </div>

      <div
        ref={scrollRef}
        className="flex-1 min-w-0 px-2 py-4 flex flex-col gap-5"
        style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
      >
        {turns.length === 0 ? (
          <Welcome categoryLabel={categoryLabel} exampleQuestions={exampleQuestions} onPick={setInput} />
        ) : (
          turns.map(turn => <ReferenceAnswer key={turn.id} turn={turn} />)
        )}
      </div>

      <div className="ai-conversation-width shrink-0 pt-3">
        <AiComposer value={input} onChange={setInput} placeholder={`就「${categoryLabel}」提问`}
          onSubmit={() => void send()} disabled={!input.trim()} busy={isStreaming} onStop={abort}
        />
      </div>
    </div>
  );
}

function Welcome({
  categoryLabel,
  exampleQuestions,
  onPick,
}: {
  categoryLabel: string;
  exampleQuestions: string[];
  onPick: (q: string) => void;
}) {
  const samples = exampleQuestions.length > 0 ? exampleQuestions : [`${categoryLabel}有哪些要点？`];
  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center max-w-xl mx-auto px-4 py-8 max-md:w-full max-md:px-2 max-md:py-2">
      <div className="w-12 h-12 rounded-full bg-sky-500/10 flex items-center justify-center mb-4 max-md:[@media(max-height:640px)]:hidden">
        <Sparkles className="w-6 h-6 text-[color:var(--accent-fg-blue)]" />
      </div>
      <h2 className="text-lg font-semibold text-token-primary mb-1.5">识途 · {categoryLabel}</h2>
      <p className="text-sm text-token-secondary mb-6 leading-relaxed max-md:mb-3">
        基于当前分类知识库回答问题。只回答资料覆盖到的内容；没有就明说，不杜撰。
      </p>
      <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2">
        {samples.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => onPick(q)}
            className="mobile-tap-target text-left rounded-xl bg-token-nested hover-bg-soft hover-border-token transition px-3 py-2.5"
          >
            <div className="text-[12px] text-token-primary line-clamp-2">{q}</div>
          </button>
        ))}
      </div>
    </div>
  );
}
