import { useRef, useState } from 'react';
import { AiRow, UserRow } from '@/components/assistant/AssistantConversation';
import { streamCapabilityChat, type DirectChatMessage } from '@/services/real/aiToolbox';
import { useToolboxTurn } from './useToolboxTurn';

interface Attachment { type: 'image' | 'file'; name: string; file: File }

interface Exchange {
  id: number;
  question: string;
  files: string[];
  attachmentIds: string[];
  answer: string;
  status: 'streaming' | 'done' | 'stopped' | 'error';
  error?: string;
}

/** 百宝箱与临时文本对话共用一条发送路径。只在内存中保留本页已完成的上下文。 */
export function useCapabilityChat(key: string | null) {
  const { begin, stop, busy, preparing } = useToolboxTurn();
  const [model, setModel] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const next = useRef(0);

  const clear = () => {
    stop();
    setExchanges([]);
    setModel('');
    setAttachments([]);
  };

  const stopAnswer = () => {
    stop();
    setExchanges(rows => rows.map(row => row.status === 'streaming' ? { ...row, status: 'stopped' } : row));
  };

  const send = async (text: string, onAccepted: () => void) => {
    if (!key || (!text.trim() && !attachments.length)) return;
    const turn = await begin(attachments.map(a => a.file));
    if (!turn || turn.signal.aborted) return;
    const id = ++next.current;
    const history: DirectChatMessage[] = exchanges.filter(x => x.status === 'done').flatMap(x => [
      { role: 'user', content: x.question, attachmentIds: x.attachmentIds },
      { role: 'assistant', content: x.answer },
    ]);
    setExchanges(rows => [...rows, {
      id, question: text, files: attachments.map(a => a.name), attachmentIds: turn.ids, status: 'streaming', answer: '',
    }]);
    setAttachments([]);
    onAccepted();
    const update = (patch: (current: Exchange) => Partial<Exchange>) => {
      if (!turn.signal.aborted) setExchanges(rows => rows.map(row =>
        row.id === id && row.status === 'streaming' ? { ...row, ...patch(row) } : row));
    };
    const finish = (error?: string) => {
      update(row => {
        const problem = error || (!row.answer.trim() ? '没有收到回答，请重新发送。' : undefined);
        return { status: problem ? 'error' : 'done', error: problem };
      });
      turn.finish();
    };
    const abort = streamCapabilityChat(key, {
      message: text, attachmentIds: turn.ids, history,
      onStart: info => {
        if (!turn.signal.aborted && info.model) setModel([info.model, info.platform].filter(Boolean).join(' · '));
      },
      onText: content => update(row => ({ answer: row.answer + content })),
      onError: error => finish(error || '回答中断，请重试。'),
      onDone: () => finish(),
    });
    turn.receive(abort);
  };

  return { exchanges, model, attachments, setAttachments, busy, preparing, clear, send, stopAnswer };
}

export function CapabilityRows({ exchanges }: { exchanges: Exchange[] }) {
  return <>{exchanges.map(row => <div key={row.id} className="space-y-3">
    <UserRow text={row.question} files={row.files} />
    {(row.answer || row.status === 'streaming') && <AiRow text={row.answer} streaming={row.status === 'streaming'} />}
    {row.status === 'stopped' && <p className="text-sm text-token-secondary" role="status">已停止接收</p>}
    {row.error && <p className="text-sm text-token-error" role="alert">{row.error}</p>}
  </div>)}</>;
}
