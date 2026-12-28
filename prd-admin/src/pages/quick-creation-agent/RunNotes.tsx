import { useRef, useState, type FormEvent } from 'react';
import { ArrowUp, ScanLine } from 'lucide-react';
import { Composer, useComposerVoice } from './Composer';
import { Button } from '@/components/design/Button';
import { addQuickCreationRunNote, retryQuickCreationRun, reviseQuickCreationFilm } from '@/services/real/quickCreation';
import type { QcRun, QcRunNote } from './types';

const recoveryErrors: Record<string, string> = {
  RUNTIME_NOT_READY: '生成服务暂时不可用，任务还没重新开始。请稍后重试，原稿和已保存的进度仍在。',
  DESIGN_MODEL_UNAVAILABLE: '生成模型暂时不可用。请稍后重试，持续出现请联系管理员检查模型服务。',
  FILM_CHECKPOINT_UNAVAILABLE: '暂时读不到已保存的进度，请稍后重试。原稿仍在。',
  FILM_CHECKPOINT_NOT_RETAINED: '续做所需的画面或配音已不保留。原稿仍在，可以从头重新做。',
  QUICK_CREATION_RETRY_CONFLICT: '任务已有新的续做记录，请在「我的作品」中打开最新任务。',
  QUICK_CREATION_PAUSE_CHANGED: '暂停状态已经变化，请刷新页面查看进度。',
  STYLE_CHANGED: '原风格已更新，请回到创作页核对风格后再生成。',
};

function noteReceipt(note: QcRunNote, run: QcRun) {
  if (run.kind === 'web' && note.deliveredAt) return '已送到执行器，供未完成的网页内容参考。';
  if (note.deliveredAt && note.scenes?.length) {
    const title = note.scenes[0] === 1 ? '片头' : '';
    const content = note.scenes.filter(index => index > 1).map(index => index - 1);
    return `已送到执行器，供${[title, content.length ? `第 ${content.join('、')} 幕` : ''].filter(Boolean).join('和')}参考`;
  }
  if (run.status === 'trial-ready') return '已保存。确认续做后会送给未完成的幕。';
  if (run.status === 'paused') return '已保存，继续时一起用上。';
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

export function RunNoteComposer({ run, onSaved, onOpenWebEdit, onChangeNarration, onBusy, onActionError }: {
  onBusy?: (busy: boolean) => void;
  onActionError?: (error: string) => void;
  run: QcRun;
  onSaved: (updated: QcRun) => void;
  onOpenWebEdit: (text: string, requestId: string) => Promise<string | undefined>;
  onChangeNarration?: (text: string) => Promise<{ message: string; applied?: boolean }> | undefined;
}) {
  const [text, setText] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const voice = useComposerVoice(text, setText);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const finished = run.status === 'done';
  const failed = run.status === 'failed';
  const paused = run.status === 'paused';
  const canSend = !paused || run.canAddNotes;
  const ready = canSend && !!text.trim() && !busy && !run.pausing;
  const [scene, setScene] = useState<number>();
  const canReplaceVoice = run.kind === 'video' && Boolean(run.bundleUrl) && (finished || run.status === 'trial-ready');
  const placeholder = paused ? (run.pause?.from === 'queued' ? '补充要求（选填），重新排队时一起用上' : '补充要求（选填），下次制作时一起用上') : failed ? '说说怎么处理' : finished && scene !== undefined ? '说说这幕要改什么'
    : canReplaceVoice ? '想改哪里？也可以说「把配音换成渊博小叔」'
    : finished ? '想改哪里？说一句会做一个新版本'
    : run.kind === 'video' ? '还想改什么？会用在还没做好的幕' : '补充网页要求';
  const attempt = useRef<{ id: string; text: string }>();
  const send = async (event: FormEvent) => {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const recovery = paused && submitter instanceof HTMLButtonElement ? submitter.value : '';
    const recover = (recovery === 'resume' || recovery === 'requeue') && run.failure?.actions.includes(recovery) ? recovery : null;
    if (busy || run.pausing || (!ready && !recover)) return;
    voice.cancel();
    if (paused) { onBusy?.(true); onActionError?.(''); }
    const failure = (reason: string) => recover && onActionError ? onActionError(reason) : setMessage(reason);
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
      const action = paused ? recover
        : /断点|继续|续做/u.test(submission.text) && actions.includes('resume') ? 'resume'
        : /重新排队|原稿|重新开始/u.test(submission.text) && actions.includes('requeue') ? 'requeue'
          : /重试/u.test(submission.text) && actions.includes('retry-unit') && (!frame || frame === run.failure?.unitIndex) ? 'retry-unit' : null;
      if (failed && !action) { setMessage('请选择上面的恢复动作，或输入「重新排队」「从断点继续」等当前可用操作。'); return; }
      const response = finished ? await reviseQuickCreationFilm(run.id, { ...submission, scene: frame! })
        : action ? await retryQuickCreationRun(run.id, { action, unitIndex: action === 'retry-unit' ? run.failure?.unitIndex : undefined, noteId: submission.id, note: submission.text })
          : await addQuickCreationRunNote(run.id, submission.id, submission.text);
      if (!response.success) {
        const reason = recoveryErrors[response.error.code ?? ''];
        failure(action && reason ? reason : response.error.message || (recover ? '暂时不能继续，请稍后再试' : '补充要求没发出去，请重试'));
        return;
      }
      setText('');
      setMessage(finished ? '已开始新版本' : failed || recover ? '任务已重新提交' : paused ? '补充要求已保存，继续时一起用上。' : '补充要求已保存');
      attempt.current = undefined;
      onSaved(response.data);
    } catch {
      failure('暂时无法确认是否发出，请重试');
    } finally {
      if (paused) onBusy?.(false);
      setBusy(false);
    }
  };
  return (
    <form ref={form} id={'qc-notes-' + run.id} onSubmit={event => void send(event)} data-qc="run-note-composer">
      <Composer compact label={placeholder} placeholder={placeholder} value={text} onChange={setText}
        voice={voice} disabled={busy || run.pausing}
        onEnter={() => { if (ready) form.current?.requestSubmit(); }}
        shortcut={canSend ? 'Enter 发送，Shift + Enter 换行' : '点继续时一起提交'}
        context={message && <p className="qc-composer-context m-0" role="status">{message}</p>}
        tools={finished && run.kind === 'video' && (run.sceneCount ?? 0) > 0 ? (
          <label className="qc-change-scope">
            <ScanLine size={15} aria-hidden />
            <select aria-label="修改范围" value={scene ?? ''} disabled={busy}
              onChange={event => setScene(Number(event.target.value) || undefined)}>
              <option value="">从要求中识别</option>
              {Array.from({ length: run.sceneCount ?? 0 }, (_, index) => <option key={index} value={index + 1}>{index === 0 ? '片头' : `第 ${index} 幕`}</option>)}
            </select>
          </label>
        ) : (
          <span className="min-w-0 truncate px-2 text-xs text-token-muted">
            {paused ? '下次制作时生效' : failed ? '恢复任务' : finished ? '创建新版本' : '补充要求'}
          </span>
        )}
        action={canSend && <Button type="submit" size="sm" variant="primary" className="qc-face qc-face-primary relative shrink-0 px-3" disabled={!ready}>
          <ArrowUp size={16} aria-hidden />{busy ? '提交中' : '发送'}
        </Button>} />
    </form>
  );
}
