import { useRef, useState, type FormEvent } from 'react';
import { Send } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { addQuickCreationRunNote, retryQuickCreationRun, reviseQuickCreationFilm } from '@/services/real/quickCreation';
import type { QcRun, QcRunNote } from './types';

function noteReceipt(note: QcRunNote, run: QcRun) {
  if (run.kind === 'web' && note.deliveredAt) return '已送到执行器，供未完成的网页内容参考。';
  if (note.deliveredAt && note.scenes?.length) {
    const title = note.scenes[0] === 1 ? '片头' : '';
    const content = note.scenes.filter(index => index > 1).map(index => index - 1);
    return `已送到执行器，供${[title, content.length ? `第 ${content.join('、')} 幕` : ''].filter(Boolean).join('和')}参考`;
  }
  if (run.status === 'trial-ready') return '已保存。确认续做后会送给未完成的幕。';
  if (run.status === 'done' || run.status === 'failed' || run.status === 'paused') return '已保存。这次生成未收到这条要求。';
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

export function RunNoteComposer({ run, onSaved, onOpenWebEdit, onChangeNarration }: {
  run: QcRun;
  onSaved: (updated: QcRun) => void;
  onOpenWebEdit: (text: string, requestId: string) => Promise<string | undefined>;
  onChangeNarration?: (text: string) => Promise<{ message: string; applied?: boolean }> | undefined;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const finished = run.status === 'done';
  const failed = run.status === 'failed';
  const paused = run.status === 'paused';
  const [startOver, setStartOver] = useState(false);
  const canResume = paused && run.failure?.actions.includes('resume');
  const resume = canResume && !startOver;
  const restart = paused && run.failure?.actions.includes('requeue');
  const ready = (paused ? resume || restart : !!text.trim()) && !busy && !run.pausing;
  const [scene, setScene] = useState<number>();
  const canReplaceVoice = run.kind === 'video' && Boolean(run.bundleUrl) && (finished || run.status === 'trial-ready');
  const placeholder = paused ? '补充要求（选填），继续时一起提交' : failed ? '说说怎么处理' : finished && scene !== undefined ? '说说这幕要改什么'
    : canReplaceVoice ? '想改哪里？也可以说「把配音换成渊博小叔」'
    : finished ? '想改哪里？说一句会做一个新版本'
    : run.kind === 'video' ? '还想改什么？会用在还没做好的幕' : '补充网页要求';
  const attempt = useRef<{ id: string; text: string }>();
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const submission = attempt.current?.text === text ? attempt.current : { id: crypto.randomUUID().replaceAll('-', ''), text };
    attempt.current = submission;
    setBusy(true);
    setMessage('');
    try {
      const narration = !paused && scene === undefined ? onChangeNarration?.(submission.text) : undefined;
      if (narration) {
        setMessage('正在处理配音要求，原影片仍可播放。');
        const result = await narration;
        if (result.applied) { setText(''); attempt.current = undefined; }
        setMessage(result.message);
        return;
      }
      if (finished && run.kind === 'web') {
        if (!run.publish.siteId) { setMessage('网页保存到网页托管后，就可以从这里修改。'); return; }
        const error = await onOpenWebEdit(submission.text, submission.id);
        if (error) { setMessage(error); return; }
        setText('');
        attempt.current = undefined;
        return;
      }
      const explicit = submission.text.match(/第\s*([0-9０-９]+)\s*幕/u)?.[1].normalize('NFKC');
      const frame = /片头|封面幕/u.test(submission.text) ? 1 : explicit ? Number(explicit) + 1 : scene;
      if (finished && !frame) { setMessage('请选要改的一幕，或在要求里写「第 3 幕」。'); return; }
      const actions = run.failure?.actions ?? [];
      const action = paused ? (resume ? 'resume' : 'requeue')
        : /断点|继续|续做/u.test(submission.text) && actions.includes('resume') ? 'resume'
        : /重新排队|原稿|重新开始/u.test(submission.text) && actions.includes('requeue') ? 'requeue'
          : /重试/u.test(submission.text) && actions.includes('retry-unit') && (!frame || frame === run.failure?.unitIndex) ? 'retry-unit' : null;
      if (failed && !action) { setMessage('请选择上面的恢复动作，或输入「重新排队」「从断点继续」等当前可用操作。'); return; }
      const response = finished ? await reviseQuickCreationFilm(run.id, { ...submission, scene: frame! })
        : action ? await retryQuickCreationRun(run.id, { action, unitIndex: action === 'retry-unit' ? run.failure?.unitIndex : undefined, noteId: submission.id, note: submission.text })
          : await addQuickCreationRunNote(run.id, submission.id, submission.text);
      if (!response.success) { setMessage(response.error.message || '补充要求没发出去，请重试'); return; }
      setText('');
      setMessage(finished ? '已开始新版本' : failed || paused ? '任务已重新提交' : '补充要求已保存');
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
      {finished && run.kind === 'video' && (run.sceneCount ?? 0) > 0 && (
        <label className="mb-1 flex items-center gap-2 px-2 text-xs text-token-secondary">
          修改范围
          <select aria-label="修改范围" value={scene ?? ''} onChange={event => setScene(Number(event.target.value) || undefined)}
            className="rounded border border-token-subtle bg-[var(--bg-input)] px-1 py-0.5 text-token-primary">
            <option value="">从要求中识别</option>
            {Array.from({ length: run.sceneCount ?? 0 }, (_, index) => <option key={index} value={index + 1}>{index === 0 ? '片头' : `第 ${index} 幕`}</option>)}
          </select>
        </label>
      )}
      {canResume && restart && <label className="flex min-h-11 items-center gap-2 px-2 text-sm text-token-secondary">
        <input type="checkbox" checked={startOver} disabled={busy} onChange={event => setStartOver(event.target.checked)} />
        放弃沿用进度，从原稿重新生成
      </label>}
      <div className="flex items-end gap-2">
        <textarea aria-label={placeholder} placeholder={placeholder} rows={2}
          value={text} onChange={event => setText(event.target.value)} disabled={busy || run.pausing}
          className="min-h-11 min-w-0 flex-1 resize-y bg-transparent px-2 py-1 text-sm text-token-primary placeholder:text-token-muted" />
        <Button type="submit" size="sm" variant={paused ? 'primary' : 'secondary'} className="shrink-0 max-md:min-h-11" disabled={!ready}>
          <Send size={14} aria-hidden />{busy ? '发送中' : resume ? '从断点继续' : paused ? '用原稿重新排队' : '发送'}
        </Button>
      </div>
      {message && <p className="m-0 px-2 text-xs text-token-muted" role="status">{message}</p>}
    </form>
  );
}
