import { createContext, useContext, useState, type ReactNode } from 'react';
import type { EmergenceNoteKind } from '@/services/contracts/emergence';
import { useWorkbench } from './store';

type Draft = { text: string; kind?: EmergenceNoteKind };
const empty: Draft = { text: '' };
const useDraftMap = () => useState<ReadonlyMap<string, Draft>>(() => new Map());
const DraftContext = createContext<ReturnType<typeof useDraftMap> | null>(null);

/** 跟随当前账号打开的工作台。切换面板和画布不会丢，离开页面即释放，不落盘。 */
export function PanelDrafts({ children }: { children: ReactNode }) {
  const state = useDraftMap();
  return <DraftContext.Provider value={state}>{children}</DraftContext.Provider>;
}

export function usePanelDraft(nodeId: string) {
  const treeId = useWorkbench(s => s.session.id);
  const [drafts, setDrafts] = useContext(DraftContext)!;
  const key = JSON.stringify([treeId, nodeId]);
  const draft = drafts.get(key) ?? empty;
  const edit = (change: Partial<Draft>) => setDrafts(current => {
    const next = new Map(current);
    const value = { ...empty, ...current.get(key), ...change };
    if (value.text || value.kind) next.set(key, value);
    else next.delete(key);
    return next;
  });
  // 只清理发送时的那一份。等待回执时即使改完又改回了同样的文字，也保留新草稿。
  const accepted = () => setDrafts(current => {
    if (current.get(key) !== draft) return current;
    const next = new Map(current);
    next.delete(key);
    return next;
  });
  return { ...draft, edit, accepted };
}
