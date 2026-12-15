import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, ChevronDown, ChevronRight, Copy, Pencil, RotateCcw, X } from 'lucide-react';
import { copyWithFeedback } from '@/lib/clipboard';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { readerChecks, type ReaderSource, type ReaderQuestion, type ReaderAnswer, type ReaderDraft } from '@/services/real/readerChecks';
import { needsReview, readerVerdict, type ReaderResult } from './readerResults';
import './readerChecks.css';

type Library = {
  source: ReaderSource;
  items: ReaderQuestion[];
  saving: boolean;
  loading: boolean;
  save: (question: string) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  error: string;
  load: () => void;
};
const Questions = createContext<Library | null>(null);

type LibraryProps = { source: ReaderSource; children: ReactNode; forDraft?: boolean; enabled?: boolean };

// 问答不预读收藏。只在作者打开收藏夹或预览改稿时取清单，试问另由作者点击触发。
function LibraryProvider({ source, children, forDraft, enabled = true }: LibraryProps) {
  const { kind, id } = source;
  const [items, setItems] = useState<ReaderQuestion[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(forDraft ? 1 : 0);
  const [loading, setLoading] = useState(!!forDraft);
  const lock = useRef(false);
  const listRequest = useRef<AbortController>();
  useEffect(() => {
    if (!reload || !enabled) return;
    const controller = new AbortController();
    listRequest.current = controller;
    void readerChecks.list({ kind, id }, controller.signal).then(res => {
      if (controller.signal.aborted) return;
      if (res.success) { setItems(res.data.items); setError(''); }
      else setError(res.error?.message || '无法读取收藏，请重试。');
    }).catch(() => { if (!controller.signal.aborted) setError('无法读取收藏，请重试。'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [kind, id, reload, enabled]);
  const update = async (operation: () => ReturnType<typeof readerChecks.save>) => {
    if (lock.current) return false;
    lock.current = true; setSaving(true); setError('');
    try {
      const res = await operation();
      if (!res.success) { setError(res.error?.message || '收藏更新失败，请重试。'); return false; }
      // 更新接口已经返回最新清单，较早的读取不能再覆盖它。
      listRequest.current?.abort();
      setLoading(false);
      setItems(res.data.items);
      setError('');
      return true;
    } catch { setError('收藏更新失败，请重试。'); return false; }
    finally { lock.current = false; setSaving(false); }
  };
  return <Questions.Provider value={enabled ? { source, items, saving, loading, error,
    load: () => { setLoading(true); setError(''); setReload(n => n + 1); },
    save: question => update(() => readerChecks.save(source, question)),
    remove: key => update(() => readerChecks.remove(source, key)),
  } : null}>{children}</Questions.Provider>;
}

export function ReaderLibrary({ source, children, enabled }: { source?: ReaderSource; children: ReactNode; enabled?: boolean }) {
  return source ? <LibraryProvider key={source.kind + source.id} source={source} enabled={enabled}>{children}</LibraryProvider>
    : <Questions.Provider value={null}>{children}</Questions.Provider>;
}

const matchKey = (s: string) => s.trim().replace(/\s+/g, ' ');
export function ReaderBookmark({ question }: { question: string }) {
  const library = useContext(Questions);
  const [failed, setFailed] = useState(false);
  if (!library || !question.trim()) return null;
  const saved = library.items.find(item => matchKey(item.question) === matchKey(question));
  const label = saved ? '取消收藏问题' : '收藏问题';
  return <>
    <button type="button" className="reader-bookmark" aria-label={label} title={label}
      aria-pressed={!!saved} disabled={library.saving} onClick={async () => {
        setFailed(false);
        const ok = await (saved ? library.remove(saved.id) : library.save(question.trim()));
        setFailed(!ok);
      }}>
      {library.saving ? <MapSpinner size={14}/> : <Bookmark size={14} fill={saved ? 'currentColor' : 'none'} aria-hidden="true"/>}
    </button>
    {failed && library.error && <small role="alert" className="reader-save-error">{library.error}</small>}
  </>;
}

export function ReaderCheckTool() {
  const library = useContext(Questions);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const visible = !!library && open;
  useEffect(() => {
    if (!visible) return;
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, [visible]);
  if (!library) return null;
  return <>
    <button type="button" className="reader-collection" aria-haspopup="dialog" aria-label="收藏的问题"
      title="收藏的问题" onClick={() => { library.load(); setOpen(true); }}>收藏夹</button>
    {open && createPortal(<dialog className="reader-dialog" aria-label="收藏的问题" ref={dialog}
      onKeyDown={e => e.stopPropagation()} onCancel={() => setOpen(false)}
      onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) setOpen(false); }}>
      <div className="reader-line">
        <strong>收藏的问题</strong>
        <button type="button" aria-label="关闭收藏夹" onClick={() => setOpen(false)}><X size={17}/></button>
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
  return <LibraryProvider key={source.kind + source.id} source={source} forDraft>
    <CheckPanel {...props} />
  </LibraryProvider>;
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
  const [editing, setEditing] = useState<ReaderQuestion>();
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
  if (library.loading) return draft ? null : <p role="status">正在读取收藏…</p>;
  if (library.error && !items.length) return <div className="reader-line" role="alert">
    {library.error}<button type="button" onClick={library.load}>重试</button></div>;
  if (!items.length) return draft ? null : <p>点击回答下方的书签收藏问题，之后可以在这里试问。</p>;
  const total = items.reduce((n, q) => n + calls(q), 0);
  const busy = !!progress || library.saving || disabled;
  const checked = items.every(q => !!rows[q.id]?.before && (!draft || !!rows[q.id]?.after));
  const runLabel = checked ? '重新试问' : items.length === 1 && rows[items[0].id]?.before ? '复测改稿' : '开始试问';
  return <section className="reader-checks" aria-label="试问清单">
    <div className="reader-line">
      {draft ? <button type="button" className="reader-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        收藏的问题 · {items.length} 题{open ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
      </button> : <span>当前正文 · {items.length} 题</span>}
      {progress ? <button type="button" onClick={() => active.current?.abort()}>停止试问</button> :
        <button type="button" disabled={busy || !!editing || !!library.error} onClick={() => void start(items)}>{runLabel} · AI {total} 次</button>}
    </div>
    {library.error && <div role="alert">{library.error}<button type="button" onClick={library.load}>重试</button></div>}
    {(progress || flagged.length > 0 || checked) && <div className="reader-note" role="status">
      {progress ? <><MapSpinner size={14}/>{progress}，每次约 10–30 秒</> :
        flagged.length ? <span className="reader-risk">{flagged.length} 题需留意，请核对后再确认</span> :
        '全部有依据'}
    </div>}
    {open && items.map(q => {
      const row = rows[q.id], label = status(q.id), quote = row?.before?.quote;
      return <div key={q.id} className="reader-item">
        <button type="button" className="reader-question" aria-expanded={q.id === expanded}
          onClick={() => { setEditing(undefined); setExpanded(q.id === expanded ? '' : q.id); }}>
          <span>{q.question}</span><small className={needsReview(label) ? 'reader-risk' : ''}>{label}
            {q.id === expanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}</small>
        </button>
        {q.id === expanded && <div className="reader-detail">
          {row?.error && <div role="alert">{row.error}</div>}
          {row?.before && <div className="reader-pair">
            <Readout title={draft ? '原稿' : '原文'} value={row.before}/>
            {row.after && <Readout title="改稿" value={row.after}/>}
          </div>}
          {editing?.id === q.id ? <>
            <textarea aria-label="改写问题" value={editing.question} maxLength={2000} rows={2} disabled={busy}
              onChange={e => setEditing({ ...editing, question: e.target.value })}/>
            <div className="reader-line">
              <button type="button" disabled={busy} onClick={() => setEditing(undefined)}>取消</button>
              <button type="button" disabled={busy || !editing.question.trim() || matchKey(editing.question) === matchKey(q.question)}
                onClick={async () => { if (await library.save(editing.question.trim())) setEditing(undefined); }}>另存为新问题</button>
            </div>
          </> : <div className="reader-line">
            {!draft && <>
              <button type="button" disabled={busy} onClick={() => setEditing(q)}><Pencil size={13}/>改写</button>
              <button type="button" disabled={busy} onClick={() => void library.remove(q.id)}>取消收藏</button>
            </>}
            {draft && quote && row?.after && needsReview(label) && (onRestore && canRestore?.(quote)
              ? <button type="button" disabled={busy} onClick={() => onRestore(quote)}><RotateCcw size={13}/>补回依据</button>
              : <button type="button" onClick={() => void copyWithFeedback(quote, { successMessage: '已复制原句', label: '原句' })}><Copy size={13}/>复制原句</button>)}
            {items.length > 1 && <button type="button" disabled={busy || !!library.error} onClick={() => void start([q])}>
              {row?.before || row?.error ? '仅复测这题' : '试问这题'} · AI {calls(q)} 次</button>}
          </div>}
        </div>}
      </div>;
    })}
  </section>;
}
