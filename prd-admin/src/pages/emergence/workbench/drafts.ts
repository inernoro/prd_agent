import { createStore } from 'zustand';
import { registerLogoutReset, useAuthStore } from '@/stores/authStore';
import type { EmergenceNoteKind, StartEmergenceRunInput } from '@/services/contracts/emergence';
import { clip, NOTE_LABEL, ORIGIN, type Session } from './model';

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

type StoredDraft = { draft: Draft; action?: string; before?: string[]; requestId?: string; scope?: string; requireId?: boolean };

function readStored(key?: string): StoredDraft | undefined {
  if (!key) return;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value?.text !== 'string') return;
    const kind = typeof value.kind === 'string' && Object.hasOwn(NOTE_LABEL, value.kind) ? value.kind : undefined;
    if (value.text || kind) return {
      draft: { text: value.text, kind }, action: value.action, before: value.before,
      requestId: value.requestId, scope: value.scope, requireId: value.requireId === true,
    };
  } catch { /* 存储不可用或旧数据损坏时，仍允许正常输入 */ }
}

export function readDraft(key?: string) {
  return readStored(key)?.draft;
}

// 同文追问已受理，旧消息的文字不再能证明手写问题也已送达。手写稿仍用原编号核对和重试。
export function confirmFollowUp(key: string | undefined, input: StartEmergenceRunInput) {
  const entry = readStored(key);
  if (!key || input.kind !== 'discuss' || entry?.action !== input.kind || entry.draft.text.trim() !== input.prompt) return;
  const { draft, ...pending } = entry;
  try { sessionStorage.setItem(key, JSON.stringify({ ...draft, ...pending, requireId: true })); } catch { /* 保留原稿和提交编号 */ }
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

// 只认这次发送以后出现的任务。同一方向可以多次问「怎么写？」，旧答案不能证明新稿已发送。
function matchingRuns(s: Session, action: string, node: string, draft: Draft, requestId?: string, allowLegacy = true) {
  const text = draft.text.trim(), run = s.run;
  const ids = new Set<string>();
  if (action === 'discuss' && !node) {
    // 讨论先建任务再写消息。运行中的同文任务不能证明是哪一次提交，等用户消息里的编号。
    for (const m of s.messages) {
      if (m.role !== 'user' || m.text !== text || !m.runId) continue;
      if (m.clientRequestId ? m.clientRequestId === requestId : allowLegacy) ids.add(m.runId);
    }
    return ids;
  } else if (action === 'launch' && !node) {
    // 同一摘要后面可能是两份不同的原稿。只有旧画布没有提交编号，才沿用原来的核对方式。
    if (s.launchRequestId ? s.launchRequestId !== requestId : s.focus !== clip(text, 200, 'stored')) return ids;
    for (const d of s.directions) if (d.parentId === ORIGIN && d.runId) ids.add(d.runId);
  } else if ((action === 'root' && node === ORIGIN) || (action === 'explore' && node && node !== ORIGIN)) {
    for (const d of s.directions) {
      if (d.parentId === node && d.wish === text && (d.wishKind ?? undefined) === draft.kind && d.runId) ids.add(d.runId);
    }
  } else return ids;
  const promptKind = run && 'promptKind' in run ? run.promptKind ?? undefined : undefined;
  if (run?.kind === action && (run.nodeId ?? '') === (node === ORIGIN ? '' : node)
    && (action === 'launch' || run.prompt === text) && promptKind === draft.kind) ids.add(run.id);
  return ids;
}

const followUpSlot = (text: string) => 'followUp:' + text.trim();

// 把待确认状态放在这一版草稿里。任何键入或改选都会通过 writeDraft 整份替换，自然撤销这个标记。
export function markSubmission(s: Session, input: StartEmergenceRunInput, followUp = false) {
  const action = input.kind;
  if (action !== 'discuss' && action !== 'launch' && action !== 'root' && action !== 'explore') return;
  const node = action === 'root' ? ORIGIN : input.nodeId ?? '';
  // 每个待确认的追问独立重试，不占用输入框的草稿和手动提交编号。
  const key = draftKey(s.id, followUp ? followUpSlot(input.prompt ?? '') : node), stored = readStored(key);
  const draft: Draft | undefined = followUp ? { text: input.prompt ?? '' } : stored?.draft;
  if (!key || !draft) return;
  const submitted = action === 'launch' ? draft.text : draft.text.trim();
  if (!submitted.trim() || submitted !== (input.prompt ?? input.focus) || draft.kind !== input.promptKind) return;
  // 回执不明时，同稿同操作的主动重试交给服务端按原编号去重。换材料或改选引文即另算一次。
  const scope = JSON.stringify([s.system, s.materials.filter(m => m.kind !== 'system').map(m => m.id).sort(), input.picked]);
  const requestId = stored?.action === action && stored.scope === scope && typeof stored.requestId === 'string'
    && /^[a-f0-9-]{36}$/i.test(stored.requestId) ? stored.requestId : crypto.randomUUID();
  // 再涌现会另开画布，不能拿原画布的内容作证。
  const before = action === 'launch' && s.directions.length ? undefined : [...matchingRuns(s, action, node, draft, requestId)];
  const marked = JSON.stringify({ ...draft, action, before, requestId, scope, requireId: stored?.requireId && stored.requestId === requestId });
  try { sessionStorage.setItem(key, marked); } catch { return; }
  const unmark = () => {
    try { if (sessionStorage.getItem(key) === marked) writeDraft(key, followUp ? { text: '' } : draft); } catch { /* 保留原稿 */ }
  };
  return { requestId, unmark };
}

/** 第一次取回画布可能早于受理。保留待核对的原稿，直到有新证据，或用户改写了它。 */
export function reconcileSubmissions(s: Session) {
  const base = prefix(s.id), result = { pending: false, questionSent: false };
  if (!base || !s.canEdit || !s.id) return result;
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (!key.startsWith(base)) continue;
      const entry = readStored(key);
      if (!entry?.action || !Array.isArray(entry.before) || !entry.before.every(id => typeof id === 'string')) continue;
      const { draft, action, before } = entry;
      const node = key.slice(base.length);
      const followUp = action === 'discuss' && node === followUpSlot(draft.text);
      // 旧消息没有提交编号。若两个同文请求都没有回执，不能凭一条消息清掉其中任何一份。
      const other = action === 'discuss' ? readStored(followUp ? base : base + followUpSlot(draft.text)) : undefined;
      const ambiguous = other?.action === 'discuss' && other.draft.text.trim() === draft.text.trim();
      const accepted = [...matchingRuns(s, action, followUp ? '' : node, draft, entry.requestId, !ambiguous && !entry.requireId)].some(id => !before.includes(id));
      if (!accepted) { result.pending = true; continue; }
      writeDraft(key, { text: '' });
      if (followUp) continue;
      if (node) panelDrafts.setState(fields => new Map(fields).set(key, { text: '' }), true);
      else result.questionSent = true;
    }
  } catch { /* 读不到就不清稿，仍能打开画布 */ }
  return result;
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
