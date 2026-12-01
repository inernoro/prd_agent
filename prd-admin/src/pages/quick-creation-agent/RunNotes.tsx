import { useRef, useState, type FormEvent } from 'react';
import { Send } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { addQuickCreationRunNote } from '@/services/real/quickCreation';
import type { QcRun, QcRunNote } from './types';

function noteReceipt(note: QcRunNote, run: QcRun) {
  if (note.deliveredAt && note.scenes?.length) {
    const title = note.scenes[0] === 1 ? '片头' : '';
    const content = note.scenes.filter(index => index > 1).map(index => index - 1);
    return `已送到执行器，供${[title, content.length ? `第 ${content.join('、')} 幕` : ''].filter(Boolean).join('和')}参考`;
  }
  if (run.status === 'trial-ready') return '已保存。确认续做后会送给未完成的幕。';
  if (run.status === 'done' || run.status === 'failed') return '已保存。这次生成未收到这条要求。';
  return '已保存，等待送给执行器。';
}

export function RunNoteHistory({ run }: { run: QcRun }) {
  const notes = run.notes ?? [];
  if (!notes.length) return null;
  return (
    <details className="rounded-lg border border-token-subtle px-3 py-2 text-sm" data-qc="run-notes">
      <summary className="cursor-pointer font-medium text-token-primary">补充要求 · {notes.length} 条</summary>
      <ul className="m-0 mt-2 list-none space-y-2 p-0">
        {notes.map(note => (
          <li key={note.id}>
            <p className="m-0 whitespace-pre-wrap break-words text-token-primary">{note.text}</p>
            <p className="m-0 text-xs text-token-secondary">{noteReceipt(note, run)}</p>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function RunNoteComposer({ run, onSaved }: { run: QcRun; onSaved: (updated: QcRun) => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const attempt = useRef<{ id: string; text: string }>();
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim() || busy) return;
    const submission = attempt.current?.text === text ? attempt.current : { id: crypto.randomUUID().replaceAll('-', ''), text };
    attempt.current = submission;
    setBusy(true);
    setMessage('');
    try {
      const response = await addQuickCreationRunNote(run.id, submission.id, submission.text);
      if (!response.success) { setMessage(response.error.message || '补充要求没发出去，请重试'); return; }
      setText('');
      setMessage('补充要求已保存');
      attempt.current = undefined;
      onSaved(response.data);
    } catch {
      setMessage('暂时无法确认是否发出，请重试');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={event => void send(event)} className="rounded-xl border border-token-subtle p-2" data-qc="run-note-composer">
      <div className="flex items-end gap-2">
        <textarea aria-label="补充要求" placeholder="补充要求，只用在还没做好的部分" rows={2}
          value={text} onChange={event => setText(event.target.value)} disabled={busy}
          className="min-h-11 min-w-0 flex-1 resize-y bg-transparent px-2 py-1 text-sm text-token-primary placeholder:text-token-muted" />
        <Button type="submit" size="sm" variant="secondary" className="max-md:min-h-11" disabled={!text.trim() || busy}>
          <Send size={14} aria-hidden />{busy ? '发送中' : '发送'}
        </Button>
      </div>
      {message && <p className="m-0 px-2 text-xs text-token-muted" role="status">{message}</p>}
    </form>
  );
}
