import { useMemo } from 'react';
import { useStore } from 'zustand';
import { draftKey, panelDrafts, readDraft, writeDraft, type Draft } from './drafts';
import { useWorkbench } from './store';

const empty: Draft = { text: '' };

export function usePanelDraft(nodeId: string) {
  const treeId = useWorkbench(s => s.session.id);
  const key = draftKey(treeId, nodeId);
  const id = key ?? JSON.stringify([treeId, nodeId]);
  const initial = useMemo(() => readDraft(key) ?? empty, [key]);
  const select = (values: ReadonlyMap<string, Draft>) => values.get(id) ?? initial;
  const draft = useStore(panelDrafts, select);
  const put = (value: Draft) => {
    if (key !== draftKey(treeId, nodeId)) return;
    writeDraft(key, value);
    panelDrafts.setState(fields => new Map(fields).set(id, value), true);
  };
  const edit = (change: Partial<Draft>) => put({ ...select(panelDrafts.getState()), ...change });
  // 只清理发送时的那一份。等待回执时即使改完又改回了同样的文字，也保留新草稿。
  const accepted = () => {
    if (select(panelDrafts.getState()) === draft) put(empty);
  };
  return { ...draft, edit, accepted };
}
