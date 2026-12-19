import { useEffect, useRef, useState } from 'react';
import { BookOpen, X } from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/design/Button';
import KnowledgeInlineBrowser from '@/components/web-hosting/KnowledgeInlineBrowser';
import {
  knowledgeEntrySelectionKey as entryKey, MAX_KNOWLEDGE_ENTRY_SELECTIONS as limit,
  type KnowledgeEntrySelection,
} from '@/components/knowledge/KnowledgeEntryPicker';
import { listRecentDocumentEntries } from '@/services/real/documentStore';
import { addKnowledgeAttachment } from '@/services/real/quickCreation';
import type { RecentDocumentEntry } from '@/services/contracts/documentStore';
import type { QcAttachment } from './types';
import { handlePickerEscape, restorePickerFocus } from './dialogFocus';

/** 只在弹窗打开期间挂载。撤销选择前保留原附件，失败重试也只读尚未取得的快照。 */
export function KnowledgePicker({ items, onPick, onClose, trigger }: {
  trigger?: HTMLButtonElement;
  items: QcAttachment[];
  onPick: (items: QcAttachment[]) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<KnowledgeEntrySelection[]>(() =>
    items.flatMap(a => a.knowledge ? [{ ...a.knowledge, title: a.name, storeName: a.meta }] : []));
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const loaded = useRef(new Map<string, QcAttachment>());
  const [recent, setRecent] = useState<RecentDocumentEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);
    void listRecentDocumentEntries(12).then(res => {
      if (!active) return;
      if (res.success) setRecent(res.data.items);
      else setFailed(true);
    }).catch(() => { if (active) setFailed(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);

  const update = (next: KnowledgeEntrySelection[]) => {
    setSelected(next);
    setMessage('');
  };
  const confirm = async () => {
    if (busy.current || !selected.length || selected.length > limit) return;
    busy.current = true;
    setPending(true);
    setMessage('');
    try {
      const added: QcAttachment[] = [];
      for (const item of selected) {
        const key = entryKey(item);
        const found = items.find(a => a.knowledge && entryKey(a.knowledge) === key) ?? loaded.current.get(key);
        if (found) { added.push(found); continue; }
        // 权限与正文均由服务端按库和条目重新校验。不会把预览摘录当作教材传入生成任务。
        const { entryId, storeId } = item;
        const res = await addKnowledgeAttachment(entryId, storeId);
        if (!res.success) {
          setMessage(`「${item.title}」未能放入。${res.error?.message || '请重试或取消勾选这篇稿件。'}`);
          return;
        }
        const attachment = { ...res.data, knowledge: { storeId, entryId } };
        loaded.current.set(key, attachment);
        added.push(attachment);
      }
      onPick(added);
    } catch {
      setMessage('暂时无法放入稿件，已保留勾选，请重试。');
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  const close = () => { if (!busy.current) onClose(); };

  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }} maxWidth={900}
      onKeyDown={event => handlePickerEscape(event, close)}
      onCloseAutoFocus={event => restorePickerFocus(event, trigger)}
      title={<><BookOpen size={18} aria-hidden />从知识库选择</>}
      titleAction={<span className="text-xs tabular-nums text-token-secondary" role="status">已选 {selected.length} / {limit}</span>}
      contentClassName="qc-knowledge-dialog"
      content={(
        <div data-qc="kb-picker" className="flex h-full min-h-0 flex-col">
          <div className="min-h-0 flex-1">
            <KnowledgeInlineBrowser searchStores recentEntries={recent}
              loadingRecent={loading} recentError={failed ? () => setAttempt(n => n + 1) : undefined}
              selectedEntries={selected} onChange={update} disabled={pending}
              onLimitReached={() => setMessage(`最多选 ${limit} 篇，取消一篇再换。`)} />
          </div>
          {selected.length > 0 && (
            <div className="qc-knowledge-picked" data-qc="kb-picked-summary" aria-label="已选稿件">
              {selected.map(item => (
                <button type="button" key={entryKey(item)} disabled={pending}
                  title={`${item.storeName} / ${item.title}`} aria-label={`取消选择${item.title}`}
                  onClick={() => update(selected.filter(other => entryKey(other) !== entryKey(item)))}>
                  <span className="truncate">{item.title}</span><X size={14} className="shrink-0" aria-hidden />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      actions={(
        <>
          <span className="qc-knowledge-status" data-error={!!message} role="status">
            {message || (selected.length ? '确认后放入输入框' : `最多选 ${limit} 篇`)}
          </span>
          <Button variant="secondary" disabled={pending} onClick={close}>取消</Button>
          <Button variant="primary" data-qc="kb-picker-confirm" disabled={!selected.length || pending}
            onClick={() => void confirm()}>
            {pending ? '正在放入…' : selected.length ? `放入 ${selected.length} 篇` : '放入'}
          </Button>
        </>
      )} />
  );
}
