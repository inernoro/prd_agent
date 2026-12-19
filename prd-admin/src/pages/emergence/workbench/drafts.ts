import { createStore } from 'zustand';
import { registerLogoutReset, useAuthStore } from '@/stores/authStore';
import type { EmergenceNoteKind } from '@/services/contracts/emergence';
import { NOTE_LABEL } from './model';

export type Draft = { text: string; kind?: EmergenceNoteKind };
export type Bookmark = { tree: string; id: string; offset: number; top: number };

// 回执可能晚于工作台卸载。返回同一方向后，编辑和回执仍须看到同一份草稿。
export const panelDrafts = createStore<ReadonlyMap<string, Draft>>(() => new Map());
registerLogoutReset(() => panelDrafts.setState(new Map(), true));

// 空画布是首页，空节点是提问框。只保存尚未提交的输入，不进入服务端笔记或模型上下文。
function prefix(tree: string) {
  const owner = useAuthStore.getState().user?.userId;
  return owner ? 'emergence.draft.v1:' + JSON.stringify([owner, tree]) + ':' : undefined;
}

export function draftKey(tree: string, node = '') {
  const base = prefix(tree);
  return base && base + node;
}

export function readDraft(key?: string): Draft | undefined {
  if (!key) return;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value?.text !== 'string') return;
    const kind = typeof value.kind === 'string' && Object.hasOwn(NOTE_LABEL, value.kind) ? value.kind : undefined;
    if (value.text || kind) return { text: value.text, kind };
  } catch { /* 存储不可用或旧数据损坏时，仍允许正常输入 */ }
}

export function writeDraft(key: string | undefined, draft: Draft) {
  if (!key) return;
  try {
    if (draft.text || draft.kind) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    // 写满时不要让旧版本在下次刷新后冒出来。
    try { sessionStorage.removeItem(key); } catch { /* 仍可在本页切换方向 */ }
  }
}

export function forgetTreeDrafts(tree: string) {
  const base = prefix(tree);
  if (!base || !tree) return;
  panelDrafts.setState(fields => new Map([...fields].filter(([key]) => !key.startsWith(base))), true);
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(base)) sessionStorage.removeItem(key);
  } catch { /* 隐私模式 */ }
}

// 只在同一条浏览历史刷新时接续编辑。显式打开别的链接，或已收起、已提交，都不主动弹出。
const POSITION = 'emergence.editing.v1';
export function rememberEditor(entry: string, tree: string, node?: string, mark?: Bookmark) {
  try {
    if (node === undefined) sessionStorage.removeItem(POSITION);
    else sessionStorage.setItem(POSITION, JSON.stringify({ entry, tree, node, mark: mark?.id === node ? mark : undefined }));
  } catch { /* 不影响编辑 */ }
}

export function resumeEditor(entry: string, tree: string): { node: string; mark?: Bookmark } | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(POSITION) ?? 'null');
    if (saved?.entry !== entry || saved.tree !== tree || typeof saved.node !== 'string') return;
    const { node, mark } = saved;
    if (!readDraft(draftKey(tree, node))) return;
    const placed = mark?.tree === tree && mark.id === node && Number.isFinite(mark.top) && Number.isFinite(mark.offset);
    return { node, mark: placed ? mark : undefined };
  } catch { return; }
}
