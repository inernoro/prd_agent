import { memo } from 'react';
import { MarkdownContent } from '@/components/ui/MarkdownContent';
import { AiPending } from './AiPending';
import type { ReferenceTurn } from './useReferenceQa';

/** 问题、正文和引文都跟随当轮的范围，切换资料不会改变之前的记录。 */
export const ReferenceAnswer = memo(function ReferenceAnswer({ turn }: { turn: ReferenceTurn }) {
  const running = turn.state === 'running';
  return (
    <div className="ai-conversation-width flex flex-col gap-5">
      <div className="ai-question">{turn.question}</div>
      <div className="min-w-0">
        {turn.content && <MarkdownContent content={turn.content} streaming={running} />}
        {running && !turn.content && <AiPending label={turn.phase || '正在查找资料'} />}
        {turn.error && <p role="alert" className="mt-1 text-sm text-[color:var(--accent-fg-danger)]">{turn.error}</p>}
        {turn.state === 'stopped' && <p className="mt-1 text-xs text-token-secondary" role="status">已停止回答</p>}
        {!running && !!turn.references?.length && (
          <details className="mt-3 text-xs text-token-secondary">
            <summary className="cursor-pointer">引用 · {turn.references.length}</summary>
            <ol className="space-y-1 mt-2 list-decimal list-inside">
              {turn.references.map((r, i) => <li key={`${r.entryId}-${i}`} className="break-words">
                <span className="text-token-primary">{r.title}</span>
                <span className="ml-1">{r.chars.toLocaleString()} 字</span>
              </li>)}
            </ol>
          </details>
        )}
        {!running && (turn.model?.name || turn.allowModelKnowledge) && (
          <div className="mt-2 text-xs text-token-secondary flex items-center flex-wrap gap-2">
            {turn.model?.name && <span>{turn.model.name}{turn.model.platform && ` · ${turn.model.platform}`}</span>}
            {turn.allowModelKnowledge && <span>已允许补充模型知识</span>}
          </div>
        )}
      </div>
    </div>
  );
});
