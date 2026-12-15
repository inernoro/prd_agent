import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, Check, ChevronDown, ChevronRight, Copy, Eye, RotateCcw, X } from 'lucide-react';
import { copyWithFeedback } from '@/lib/clipboard';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { readerChecks, type ReaderSource, type ReaderQuestion, type ReaderAnswer, type ReaderDraft } from '@/services/real/readerChecks';
import { needsReview, readerVerdict, type ReaderResult } from './readerResults';
import './readerChecks.css';

type Library = {
  source: ReaderSource;
  items: ReaderQuestion[];
  saving: boolean;
  save: (question: string) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  error: string;
  retry: () => void;
};
const Questions = createContext<Library | null>(null);

function LibraryProvider({ source, children }: { source: ReaderSource; children: ReactNode }) {
  const { kind, id } = source;
  const [items, setItems] = useState<ReaderQuestion[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const lock = useRef(false);
  const listRequest = useRef<AbortController>();
  useEffect(() => {
    const controller = new AbortController();
    listRequest.current = controller;
    void readerChecks.list({ kind, id }, controller.signal).then(res => {
      if (controller.signal.aborted) return;
      if (res.success) { setItems(res.data.items); setError(''); }
      else setError(res.error?.message || '无法读取试问清单');
    }).catch(() => { if (!controller.signal.aborted) setError('无法读取试问清单'); });
    return () => controller.abort();
  }, [kind, id, reload]);
  const update = async (operation: () => ReturnType<typeof readerChecks.save>) => {
    if (lock.current) return false;
    lock.current = true; setSaving(true); setError('');
    try {
      const res = await operation();
      if (!res.success) { setError(res.error?.message || '未能更新试问清单'); return false; }
      // 更新接口已经返回最新清单，较早的读取不能再覆盖它。
      listRequest.current?.abort();
      setItems(res.data.items);
      setError('');
      return true;
    } catch { setError('未能更新试问清单，请重试。'); return false; }
    finally { lock.current = false; setSaving(false); }
  };
  return <Questions.Provider value={{ source, items, saving, error,
    retry: () => setReload(n => n + 1),
    save: question => update(() => readerChecks.save(source, question)),
    remove: key => update(() => readerChecks.remove(source, key)),
  }}>{children}</Questions.Provider>;
}

export function ReaderLibrary({ source, children }: { source?: ReaderSource; children: ReactNode }) {
  return source ? <LibraryProvider key={source.kind + source.id} source={source}>{children}</LibraryProvider> : <>{children}</>;
}

const matchKey = (s: string) => s.trim().replace(/\s+/g, ' ');
export function ReaderBookmark({ question }: { question: string }) {
  const library = useContext(Questions);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(question);
  if (!library) return null;
  const saved = library.items.find(item => matchKey(item.question) === matchKey(text));
  return <div className="reader-bookmark">
    {editing ? <>
      <label>让问题脱离聊天也能读懂
        <textarea aria-label="试问问题" rows={2} value={text} maxLength={2000} disabled={library.saving}
          onChange={event => setText(event.target.value)} />
      </label>
      <div className="reader-line">
        <button type="button" disabled={library.saving} onClick={() => { setEditing(false); setText(question); }}>取消</button>
        <button type="button" disabled={library.saving || !text.trim()} onClick={async () => {
          if (await library.save(text.trim())) setEditing(false);
        }}><Bookmark size={14}/>收藏这道题</button>
      </div>
    </> : <button type="button" disabled={library.saving} onClick={() => {
      if (saved) void library.remove(saved.id);
      else setEditing(true);
    }} aria-label={saved ? '移出试问' : '加入试问'}>
      {saved ? <Check size={14}/> : <Bookmark size={14}/>} {saved ? '已加入试问 · 移除' : '加入试问'}
    </button>}
    {library.error && <small role="alert">{library.error}</small>}
  </div>;
}

export function ReaderCheckTool() {
  const library = useContext(Questions);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, [open]);
  if (!library || (!open && !library.items.length && !library.error)) return null;
  return <>
    <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog"><Eye size={14}/>试问{library.items.length || ''}</button>
    {open && createPortal(<dialog className="reader-dialog" aria-label="读者试问" ref={dialog}
      onCancel={() => setOpen(false)}>
      <div className="reader-line">
        <strong>读者试问</strong>
        <button type="button" aria-label="关闭试问" onClick={() => setOpen(false)}><X size={17}/></button>
      </div>
      <CheckPanel />
    </dialog>, document.body)}
  </>;
}

export type CheckState = 'idle' | 'checking' | 'review';
type Props = {
  draft?: ReaderDraft;
  onState?: (state: CheckState) => void;
  onRestore?: (quote: string) => void;
  canRestore?: (quote: string) => boolean;
  disabled?: boolean;
};
export function ReaderChecks({ source, ...props }: Props & { source: ReaderSource }) {
  return <ReaderLibrary source={source}><CheckPanel {...props} /></ReaderLibrary>;
}

function Readout({ title, value }: { title: string; value: ReaderAnswer }) {
  return <div className="reader-version">
    <small>{title} · {value.supported ? '有依据' : '依据不足'}</small>
    <div>{value.answer}</div>
    {value.quote && <blockquote>{value.quote}</blockquote>}
    {value.model && <small>{value.model}</small>}
  </div>;
}

class TrialError extends Error {}

function CheckPanel({ draft, onState, onRestore, canRestore, disabled }: Props) {
  const library = useContext(Questions)!;
  const { items, source } = library;
  const [open, setOpen] = useState(!draft);
  const [expanded, setExpanded] = useState('');
  const [rows, setRows] = useState<Record<string, ReaderResult>>({});
  const [progress, setProgress] = useState('');
  const active = useRef<AbortController>();
  const version = draft && 'version' in draft ? draft.version : undefined;
  const revision = draft && 'revisionId' in draft ? draft.revisionId : undefined;
  const input = draft && 'replacement' in draft ? draft.replacement : undefined;
  const location = draft && 'offset' in draft ? draft.offset : undefined;
  // 同一版本的原稿不因补写选区而改变。只保留本次预览里的原稿结果。
  useEffect(() => {
    setRows({});
    setProgress('');
    return () => { active.current?.abort(); active.current = undefined; };
  }, [revision, version]);
  useEffect(() => {
    setProgress('');
    setRows(prev => Object.fromEntries(Object.entries(prev).filter(([,r]) => r.before)
      .map(([id, row]) => [id, { before: row.before }])));
    return () => { active.current?.abort(); active.current = undefined; };
  }, [input, location]);
  const status = (id: string) => readerVerdict(rows[id] ?? {}, !!draft);
  const flagged = items.filter(q => needsReview(status(q.id)));
  const state: CheckState = progress ? 'checking' : flagged.length ? 'review' : 'idle';
  useEffect(() => { onState?.(state); }, [state, onState]);
  useEffect(() => () => onState?.('idle'), [onState]);

  const calls = (q: ReaderQuestion) => draft && !rows[q.id]?.before ? 2 : 1;
  const start = async (questions: ReaderQuestion[]) => {
    if (active.current || disabled || !questions.length) return;
    const run = new AbortController();
    active.current = run;
    setOpen(true);
    let firstIssue = '';
    try {
      for (const [i, q] of questions.entries()) {
        if (run.signal.aborted) break;
        let before = draft ? rows[q.id]?.before : undefined;
        const read = async (candidate?: ReaderDraft) => {
          setProgress('第 ' + (i + 1) + ' / ' + questions.length + ' 题 · 正在读' + (candidate ? '改稿' : '原文'));
          const result = await readerChecks.run(source, q.id, run.signal, before?.version ?? version, candidate);
          if (!result.success) throw new TrialError(result.error?.message || '试问未完成，请重试。');
          if (result.data.version !== (before?.version ?? version ?? result.data.version)
              && Date.parse(result.data.version) !== Date.parse(before?.version ?? version ?? '')) throw new TrialError('原文已更新，请重新打开。');
          return result.data;
        };
        try {
          before ??= await read();
          if (run.signal.aborted) break;
          const after = draft ? await read(draft) : undefined;
          if (run.signal.aborted) break;
          const row = { before, after };
          if (!firstIssue && needsReview(readerVerdict(row, !!draft))) firstIssue = q.id;
          setRows(prev => ({ ...prev, [q.id]: row }));
        } catch (error) {
          if (!run.signal.aborted) {
            firstIssue = q.id;
            setRows(prev => ({ ...prev, [q.id]: { before, error: error instanceof TrialError ? error.message : '试问未完成，请稍后重试这道题。' } }));
          }
          break;
        }
      }
      if (!run.signal.aborted) setExpanded(firstIssue || questions[0].id);
    } finally {
      if (active.current === run) { active.current = undefined; setProgress(''); }
    }
  };
  if (library.error) return <div className="reader-line" role="alert">{library.error}<button type="button" onClick={library.retry}>重试</button></div>;
  if (!items.length) return draft ? null : <p>在回答下方选择「加入试问」，收藏想要反复核对的问题。</p>;
  const total = items.reduce((n, q) => n + calls(q), 0);
  const busy = !!progress || library.saving || disabled;
  const checked = items.every(q => !!rows[q.id]?.before && (!draft || !!rows[q.id]?.after));
  return <section className="reader-checks" aria-label="试问清单">
    <div className="reader-line">
      {draft ? <button type="button" className="reader-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <Eye size={15}/>读者试问 · {items.length} 题{open ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
      </button> : <span>当前正文 · {items.length} 题</span>}
      {progress ? <button type="button" onClick={() => active.current?.abort()}>停止试问</button> :
        <button type="button" disabled={busy} onClick={() => void start(items)}>{checked ? '重新试问' : '开始试问'} · {total} 次</button>}
    </div>
    <div className="reader-note" role="status">
      {progress ? <><MapSpinner size={14}/>{progress}，每次约 10–30 秒</> :
        flagged.length ? <span className="reader-risk">{flagged.length} 题需留意，请核对后再确认</span> :
        checked ? '全部有依据' : (draft ? '独立对照两版' : '不带对话或技能') + '，预计调用 AI ' + total + ' 次'}
    </div>
    {open && items.map(q => {
      const row = rows[q.id], label = status(q.id), quote = row?.before?.quote;
      return <div key={q.id} className="reader-item">
        <button type="button" className="reader-question" aria-expanded={q.id === expanded}
          onClick={() => setExpanded(q.id === expanded ? '' : q.id)}>
          <span>{q.question}</span><small className={needsReview(label) ? 'reader-risk' : ''}>{label}
            {q.id === expanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}</small>
        </button>
        {q.id === expanded && <div className="reader-detail">
          {row?.error && <div role="alert">{row.error}</div>}
          {row?.before && <div className="reader-pair">
            <Readout title={draft ? '原稿' : '原文'} value={row.before}/>
            {row.after && <Readout title="改稿" value={row.after}/>}
          </div>}
          <div className="reader-line">
            {!draft && <button type="button" disabled={busy} onClick={() => void library.remove(q.id)}>移出试问</button>}
            {draft && quote && row?.after && needsReview(label) && (onRestore && canRestore?.(quote)
              ? <button type="button" disabled={busy} onClick={() => onRestore(quote)}><RotateCcw size={13}/>补回依据</button>
              : <button type="button" onClick={() => void copyWithFeedback(quote, { successMessage: '已复制原句', label: '原句' })}><Copy size={13}/>复制原句</button>)}
            <button type="button" disabled={busy} onClick={() => void start([q])}>
              {row?.before || row?.error ? '仅复测这题' : '试问这题'} · {calls(q)} 次</button>
          </div>
        </div>}
      </div>;
    })}
  </section>;
}
