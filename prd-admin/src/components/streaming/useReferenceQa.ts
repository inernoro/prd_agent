import { useCallback, useEffect, useRef, useState } from 'react';
import { connectSse } from '@/lib/useSseStream';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { useFollowAnswer } from './useFollowAnswer';

type Model = { name?: string; platform?: string };
type Reference = { entryId: string; title: string; chars: number };

export interface ReferenceTurn {
  id: number;
  question: string;
  content: string;
  state: 'running' | 'done' | 'stopped' | 'error';
  phase?: string;
  error?: string;
  references?: Reference[];
  model?: Model;
  allowModelKnowledge?: boolean;
}

interface Options {
  url: string;
  sessionPrefix: string;
  scope: {
    categoryKey?: string;
    referenceEntryIds?: string[];
    referenceStoreIds?: string[];
    webSearch?: boolean;
  };
  onModelChange?: (model: Model | null) => void;
}

function readReferences(items: unknown): Reference[] {
  return Array.isArray(items) ? items.filter(r =>
    typeof r?.entryId === 'string' && typeof r.title === 'string' && typeof r.chars === 'number') : [];
}

/** 识途和智能客服的事件协议相同。按整轮管理，避免把中断的问题、错误或半段答案带入下一轮。 */
export function useReferenceQa({ url, sessionPrefix, scope, onModelChange }: Options) {
  const [turns, setTurns] = useState<ReferenceTurn[]>([]);
  const [input, setInput] = useState('');
  const active = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const sessionId = useRef('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const last = turns.at(-1);
  const isStreaming = last?.state === 'running';
  useFollowAnswer(scrollRef, last?.id);

  const startNewSession = useCallback(() => {
    active.current?.abort();
    active.current = null;
    sessionId.current = `${sessionPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setTurns([]);
    setInput('');
    onModelChange?.(null);
  }, [sessionPrefix, onModelChange]);
  useEffect(() => {
    startNewSession();
    return () => active.current?.abort();
  }, [startNewSession]);

  const abort = () => {
    const controller = active.current;
    if (!controller) return;
    controller.abort();
    active.current = null;
    setTurns(rows => rows.map(t => t.state === 'running' ? { ...t, state: 'stopped' } : t));
  };

  const send = async () => {
    const question = input.trim();
    if (!question || isStreaming || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const id = ++sequence.current;
    const history = turns.filter(t => t.state === 'done').flatMap(t => [
      { role: 'user', content: t.question },
      { role: 'assistant', content: t.content },
    ]);
    setTurns(rows => [...rows, {
      id, question, state: 'running', content: '', allowModelKnowledge: scope.webSearch,
    }]);
    setInput('');
    const update = (patch: (current: ReferenceTurn) => Partial<ReferenceTurn>) =>
      setTurns(rows => rows.map(t => t.id === id && t.state === 'running' ? { ...t, ...patch(t) } : t));
    const current = () => active.current === controller && !controller.signal.aborted;
    const finish = (error?: string) => {
      if (!current()) return;
      active.current = null;
      update(t => {
        const problem = error || (!t.content.trim() ? '没有收到回答，请重新发送。' : undefined);
        return { state: problem ? 'error' : 'done', error: problem };
      });
    };
    const result = await connectSse({
      url, method: 'POST', signal: controller.signal,
      body: { ...scope, message: question, history, sessionId: sessionId.current },
      onEvent: evt => {
        if (!current()) return;
        if (evt.event === 'done') { finish(); return; }
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(evt.data || '{}') ?? {}; } catch { /* 错误事件可能没有 JSON 正文 */ }
        if (evt.event === 'error') {
          finish(toUserReadableErrorMessage(data, { fallbackMessage: '回答未完成', recoveryMessage: '请重新发送。' }));
        } else if (evt.event === 'phase' && typeof data.message === 'string') {
          const phase = data.message;
          update(() => ({ phase }));
        } else if (evt.event === 'model') {
          const model = {
            name: typeof data.model === 'string' ? data.model : undefined,
            platform: typeof data.platform === 'string' ? data.platform : undefined,
          };
          update(() => ({ model }));
          onModelChange?.(model);
        } else if (evt.event === 'reference') {
          const references = readReferences(data.items);
          update(() => ({ references }));
        } else if (evt.event === 'typing' && typeof data.text === 'string') {
          const delta = data.text;
          update(t => ({ content: t.content + delta }));
        }
      },
    });
    // 传输正常结束不代表回答完整。只有 done 能结束一个可用于追问的轮次。
    if (current()) finish(result.errorMessage || '回答连接中断，请重新发送。');
  };
  return { turns, model: last?.model, input, setInput, scrollRef, isStreaming, startNewSession, send, abort };
}
