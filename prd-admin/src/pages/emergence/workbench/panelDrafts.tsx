import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { createStore, useStore, type StoreApi } from 'zustand';
import { draftKey, readDraft, writeDraft, type Draft } from './drafts';
import { useWorkbench } from './store';

type Fields = ReadonlyMap<string, Draft>;
const DraftContext = createContext<StoreApi<Fields> | null>(null);
const empty: Draft = { text: '' };

/** 同一个工作台里切卡也保留编辑版本。浏览器不允许写入时仍可在本页接着写。 */
export function PanelDrafts({ children }: { children: ReactNode }) {
  const [fields] = useState(() => createStore<Fields>(() => new Map()));
  return <DraftContext.Provider value={fields}>{children}</DraftContext.Provider>;
}

export function usePanelDraft(nodeId: string) {
  const treeId = useWorkbench(s => s.session.id);
  const fields = useContext(DraftContext)!;
  const key = draftKey(treeId, nodeId);
  const id = key ?? JSON.stringify([treeId, nodeId]);
  const initial = useMemo(() => readDraft(key) ?? empty, [key]);
  const select = (values: Fields) => values.get(id) ?? initial;
  const draft = useStore(fields, select);
  const put = (value: Draft) => {
    writeDraft(key, value);
    fields.setState(new Map(fields.getState()).set(id, value), true);
  };
  const edit = (change: Partial<Draft>) => put({ ...select(fields.getState()), ...change });
  // 只清理发送时的那一份。等待回执时即使改完又改回了同样的文字，也保留新草稿。
  const accepted = () => {
    if (select(fields.getState()) === draft) put(empty);
  };
  return { ...draft, edit, accepted };
}
