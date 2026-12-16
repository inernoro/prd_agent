import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Undo2 } from 'lucide-react';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import type { TextChangeDetail } from '@/services/contracts/textChange';
import { editDiff } from './editSummary';
import './microReplace.css';

type Version = {
  id: string;
  createdAt: string;
  textChange?: TextChangeDetail | null;
  createdBy?: string;
  createdByUserId?: string;
  status?: string;
};

// 仅合并展示。同一作者五分钟内相邻的成功修改为一组，普通编辑、草稿和整版恢复隔开。
export function groupChanges<T extends Version>(rows: T[]) {
  const groups: T[][] = [];
  const author = (row: Version) => row.createdBy ?? row.createdByUserId;
  const eligible = (row: Version) => row.textChange && (!row.status || row.status === 'published');
  for (const row of rows) {
    const group = groups.at(-1);
    const first = group?.[0];
    if (first && eligible(first) && eligible(row) && author(row) && author(row) === author(first)
      && Math.abs(Date.parse(row.createdAt) - Date.parse(first.createdAt)) <= 300_000) group.push(row);
    else groups.push([row]);
  }
  return groups;
}

export function ChangeGroup({ children, label, count }: { children: ReactNode; label: string; count: number }) {
  const [open, setOpen] = useState(false);
  return <div className="change-group">
    <button type="button" className="change-fold" aria-expanded={open}
      onClick={() => setOpen(!open)}>
      <ChevronDown size={14} aria-hidden="true" />
      <span>{open ? '收起' : '展开'} {count} 次局部修改</span><span>{label}</span>
    </button>
    {open && children}
  </div>;
}

/** 让实际变动始终落在可见范围内，包括几千字长段落的末尾。 */
export function ChangeDiff({ change }: { change: TextChangeDetail }) {
  const ref = useRef<HTMLDivElement>(null);
  const parts = useMemo(() => editDiff(change.before, 0, change.before.length, change.after), [change]);
  useLayoutEffect(() => {
    const el = ref.current;
    const mark = el?.querySelector('del,ins');
    if (el && mark) el.scrollTop = mark.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 18;
  }, [parts]);
  return <div className="micro-location change-diff" ref={ref}>
    {parts.map((item, i) => item.type === 'eq' ? item.text : item.type === 'del'
      ? <del key={i}>{item.text}</del> : <ins key={i}>{item.text}</ins>)}
  </div>;
}

export function RestoreChange({ run, web, disabled }: { run: () => Promise<void>; web?: boolean; disabled?: boolean }) {
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const submit = async () => {
    if (busy.current || disabled) return;
    busy.current = true;
    setSaving(true); setError('');
    try { await run(); setConfirm(false); }
    catch (e) {
      setError(toUserReadableErrorMessage(e, { fallbackMessage: '还原未完成', recoveryMessage: '请核对当前内容后重试。' }));
    } finally { busy.current = false; setSaving(false); }
  };
  return <div className="change-restore">
    {confirm ? <>
      <span>只还原这处文字，其他内容保留。</span>
      <button type="button" disabled={saving || disabled} onClick={() => void submit()}>
        {saving ? '正在还原…' : web ? '还原并发布' : '确认还原'}
      </button>
      <button type="button" disabled={saving} onClick={() => { setConfirm(false); setError(''); }}>取消</button>
    </> : <button type="button" disabled={disabled} onClick={() => setConfirm(true)}>
      <Undo2 size={13} />只还原此处
    </button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
