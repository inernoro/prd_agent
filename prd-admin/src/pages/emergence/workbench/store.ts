/**
 * 涌现页的状态。一次涌现的内容只有一份，就是服务端最近给的那份；
 * 页面自己记的只有「正在看哪里」这类东西。生成在服务端跑，这里只是看着它写完。
 */
import { createContext, useContext } from 'react';
import { create, useStore, type StoreApi } from 'zustand';
import {
  addEmergenceLenses, addEmergenceMaterials, addEmergenceUpload, cancelEmergenceRun, createEmergenceTree, deleteEmergenceTree, getEmergenceTree, listEmergenceLenses, listEmergenceTrees, makeEmergenceWork, markEmergenceTrial, pinEmergenceLenses, removeEmergenceDeck, setEmergenceLensKinds, settleEmergenceProbe, settleEmergenceTrial,
  removeEmergenceMaterial, startEmergenceRun, updateEmergenceNode, updateEmergenceTree, watchEmergenceRun,
} from '@/services';
import type { EmergenceDrive, EmergenceLens, EmergenceLensKind, EmergenceNoteKind, EmergenceRef, EmergenceRun, EmergenceTreeSummary, EmergenceWork, EmergenceWorkKind, StartEmergenceRunInput, UpdateEmergenceNodeInput } from '@/services/contracts/emergence';
import { toast } from '@/lib/toast';
import { registerLogoutReset } from '@/stores/authStore';
import { confirmFollowUp, draftKey, forgetTreeDrafts, markSubmission, readDraft, reconcileSubmissions, writeDraft } from './drafts';
import type { LensDraft } from './lens';
import { gathered, ORIGIN, refKey, toSession, type Session } from './model';

/** 画布展开方式是纯界面偏好，换版本沿用旧值也无害，存在设备本地 */
const EXPAND_KEY = 'emergence.expandAll';
function readExpandAll() { try { return localStorage.getItem(EXPAND_KEY) !== '0'; } catch { return true; } }

/** 拿哪一张，或者哪一整副 */
export type LensPick = { lensId?: string; deck?: string };

const EMPTY: Session = {
  id: '', title: '', focus: '', fed: 0, system: true, legacy: false, canEdit: true, materials: [], messages: [], works: [], directions: [], probes: [],
};
const active = (run?: EmergenceRun) => run && (run.status === 'Queued' || run.status === 'Running') ? run : undefined;

type Workbench = {
  session: Session;
  /** 打开已有的一次：loading 时画面还没有内容；missing 是打不开 */
  opening: 'idle' | 'loading' | 'missing';
  missingReason: string;
  /** 没读到、值得再读一次的是哪一次。不在了或没有权限的是空 */
  missingId?: string;
  history?: EmergenceTreeSummary[];
  historyError?: string;
  /** 讨论还是画布。有方向时默认看画布 */
  view: 'discussion' | 'map';
  selected?: string;
  /** 正在看的原文 */
  reading?: EmergenceRef;
  /** 指着一段原文时，用到它的那几条方向。画布据此点亮 */
  lit?: string[];
  /** 选择台：用户勾掉的段落 */
  setup?: { off: string[] };
  draft: string;
  /** 没放进来的材料和原因 */
  note: string;
  /** 左边的论点。还没读回来时是空 */
  lenses?: EmergenceLens[];
  /** 置顶的几张，按置顶的先后 */
  pinned: string[];
  lensError?: string;
  deck: string;
  /** 手上拿着的论点，下一次点节点就用它问 */
  armed?: LensPick;
  /** 正在写哪一次「试一次」的结果 */
  trying?: string;
  /** 问过的又问一次：面板翻到这份上次的结果 */
  focusProbe?: string;
  /** 正在发请求，按钮先不让再点 */
  busy: boolean;
  /** 涌现的动画还在收尾：方向已经齐了，等它们走到位再换画布 */
  settling: boolean;
  /** 画布上每一支都展开，还是只看选中的那一支。设备本地的偏好 */
  expandAll: boolean;
  /** 「好想法」袋子开着 */
  bagOpen: boolean;

  patch: (change: Partial<Pick<Workbench, 'trying' | 'view' | 'selected' | 'reading' | 'lit' | 'setup' | 'draft' | 'note' | 'settling' | 'bagOpen'>>) => void;
  setExpandAll: (on: boolean) => void;
  /** 收进或拿出「好想法」袋子 */
  keep: (nodeId: string, on: boolean) => Promise<void>;
  loadHistory: () => Promise<void>;
  open: (treeId: string, at?: { node?: string; discussion?: boolean }) => Promise<void>;
  startNew: () => void;
  refresh: () => Promise<void>;
  addMaterials: (entryIds: string[]) => Promise<boolean>;
  addFiles: (files: File[]) => Promise<void>;
  removeMaterial: (materialId: string) => Promise<void>;
  setSystem: (on: boolean) => Promise<void>;
  ask: (question: string, source?: 'draft' | 'followUp') => Promise<void>;
  launch: () => Promise<void>;
  grow: (input: StartEmergenceRunInput) => Promise<boolean>;
  stop: () => Promise<void>;
  editNode: (nodeId: string, change: UpdateEmergenceNodeInput) => Promise<void>;
  /** 记下或去掉一句一直带着的话 */
  keepNote: (nodeId: string, change: { add: { kind: EmergenceNoteKind; text: string } } | { remove: string }) => Promise<boolean>;
  setGoal: (goal: string, from?: { materialId: string; paragraph: number; hash: string }) => Promise<void>;
  /** 原点是目标、想法还是点子 */
  setDrive: (drive: EmergenceDrive) => Promise<void>;
  loadLenses: () => Promise<void>;
  /** 返回没放进去的原因 */
  addLenses: (cards: LensDraft[]) => Promise<string | undefined>;
  removeDeck: (deck: string) => Promise<void>;
  /** 置顶或取消置顶一张。先在画面上变，没存上再退回去 */
  togglePin: (lensId: string) => Promise<void>;
  /** 改自己那张牌属于哪几类。先在画面上变，没存上再退回去 */
  setLensKinds: (lensId: string, kinds: EmergenceLensKind[]) => Promise<void>;
  setDeck: (deck: string) => void;
  arm: (pick?: LensPick) => void;
  /** target 是方向的编号，或者 origin */
  probe: (target: string, pick: LensPick) => Promise<void>;
  settle: (probeId: string, how: 'firm' | 'grow' | 'drop') => Promise<void>;
  /** 写一件的结果，null 是还没试。finding 是试出来怎样或答案，不给就是没改 */
  markTrial: (workId: string, rowId: string, held: boolean | null, finding?: string) => Promise<void>;
  settleTrial: (workId: string) => Promise<boolean>;
  make: (nodeId: string, kind: EmergenceWorkKind) => Promise<EmergenceWork | undefined>;
  remove: (treeId: string) => Promise<boolean>;
};

const question = (tree: string) => readDraft(draftKey(tree))?.text ?? '';
const workbench = create<Workbench>((set, get, api) => {
  let watching: { id: string; abort: AbortController } | undefined;
  /** 换了一次涌现以后，上一次迟到的结果不许盖过来 */
  let generation = 0;
  // 只让更新的成功结果、删除和登出淘汰早先的列表。单次网络失败不丢掉可用记录。
  let historyRead = 0, historyApplied = 0;
  const invalidateHistory = () => { historyApplied = ++historyRead; };
  // 回执属于发起时的画布。切换画布和重新编辑是两件事，改回同样的文字也算新稿。
  let submitting: { tree: string; edited: boolean } | undefined;
  const leave = () => {
    generation += 1;
    watching?.abort.abort();
    watching = undefined;
  };
  registerLogoutReset(() => {
    leave();
    invalidateHistory();
    submitting = undefined;
    set(api.getInitialState(), true);
  });
  /** 正在存的试用结果。写回方向前先等它们存完 */
  let marking: Promise<unknown> = Promise.resolve();

  const fail = (message?: string) => { toast.error(message ?? '没有成功，请再试一次'); };

  async function refresh() {
    const { session } = get(), mine = generation;
    if (!session.id || get().opening !== 'idle') return;
    const result = await getEmergenceTree(session.id);
    if (mine !== generation) return;
    /* 被删了，或者换了账号：回到首页，不留着看不到的内容 */
    if (!result.success) { if (result.error?.code === 'NOT_FOUND') get().startNew(); return; }
    const next = toSession(result.data);
    const { pending, questionSent } = reconcileSubmissions(next);
    set((state) => {
      /* 快照比详情新时，正在写的那一条以快照为准，免得往回跳 */
      const live = state.session.run;
      return {
        session: { ...next, run: next.run && live?.id === next.run.id && live.revision > next.run.revision ? live : next.run },
        draft: questionSent ? '' : state.draft,
        view: !state.session.directions.length && next.directions.length ? 'map' : state.view,
      };
    });
    follow();
    return pending;
  }

  // 整页刷新后旧请求已断开。只对尚无回执的画布短暂补读，绝不重发，切走即停。
  async function catchUp(mine: number) {
    for (const delay of [800, 1600, 3200]) {
      await new Promise(resolve => window.setTimeout(resolve, delay));
      if (mine !== generation || submitting || active(get().session.run) || !await refresh()) return;
    }
  }

  function follow() {
    const run = active(get().session.run);
    if (!run) { watching?.abort.abort(); watching = undefined; return; }
    if (watching?.id === run.id) return;
    watching?.abort.abort();
    const abort = new AbortController(), mine = generation;
    watching = { id: run.id, abort };
    /* 从头到尾都算在涌现里。写完那一刻服务端先说「没在跑了」，动画还没走完，不能跟着换画面 */
    if (run.kind === 'launch') set({ settling: true, setup: undefined });
    let landed = run.landed, phase = run.phase, last = run;
    void watchEmergenceRun(run.id, (snapshot) => {
      if (mine !== generation) return;
      last = snapshot;
      set((state) => ({ session: { ...state.session, run: active(snapshot) ? snapshot : state.session.run } }));
      /* 落了新的一条，或者原点定了，去取真正的内容 */
      if (active(snapshot) && (snapshot.landed !== landed || (snapshot.phase !== phase && snapshot.phase !== 'think'))) { landed = snapshot.landed; phase = snapshot.phase; void refresh(); }
    }, abort.signal).then(async () => {
      if (mine !== generation || abort.signal.aborted) return;
      watching = undefined;
      /* 这一次没取到就隔一会儿再取，不然会一直停在「正在写」 */
      for (let i = 0; i < 5; i++) {
        await refresh();
        if (mine !== generation) return;
        if (get().session.run?.id !== run.id) break;
        await new Promise((r) => window.setTimeout(r, 1500 * (i + 1)));
      }
      if (last.kind === 'launch') set(get().session.directions.length ? { view: 'map' } : { settling: false });
      /* 正看着被问的那一条，原因已经写在面板里，不再弹一次 */
      const { selected, session } = get(), seen = last.kind === 'probe' && last.status === 'Error' && last.nodeId === (selected === ORIGIN ? session.origin?.id : selected);
      if (last.notice && !seen) (last.status === 'Error' ? toast.error : toast.info)(last.notice);
    });
  }

  /** 第一次真正放进东西时才在服务端开一次，只是打开页面看看不留痕迹 */
  async function ensureTree() {
    const { session } = get(), mine = generation;
    if (session.id) return session.id;
    const result = await createEmergenceTree({ injectSystemCapabilities: session.system });
    if (mine !== generation) return undefined;
    if (!result.success) { fail(result.error?.message); return undefined; }
    // 选材料或第一次提交才有画布编号。把首页输入一起带走，提交被拒时还可接着改。
    const text = get().draft;
    if (text) {
      writeDraft(draftKey(result.data.tree.id), { text });
      writeDraft(draftKey(''), { text: '' });
    }
    set((state) => ({ session: { ...state.session, id: result.data.tree.id } }));
    return result.data.tree.id;
  }

  async function start(input: StartEmergenceRunInput, { preserveDraft = false } = {}) {
    if (get().busy || active(get().session.run)) return false;
    const mine = generation, sent = { tree: get().session.id, edited: false };
    submitting = sent;
    set({ busy: true });
    try {
      const treeId = await ensureTree();
      if (!treeId || submitting !== sent) return false;
      sent.tree = treeId;
      const submission = (preserveDraft || !sent.edited) && get().session.id === treeId
        ? markSubmission(get().session, input, preserveDraft) : undefined;
      const result = await startEmergenceRun(treeId, input, submission?.requestId ?? crypto.randomUUID());
      if (submitting !== sent) return false;
      // 刷新会中断旧页面的请求。连接断开时服务端可能已接单，留给重开画布时核对。
      if (!result.success && !['NETWORK_ERROR', 'DISCONNECTED', 'TIMEOUT', 'EMPTY', 'TASK_ALREADY_ACCEPTED'].includes(result.error?.code)) submission?.unmark();
      if (preserveDraft && (result.success || result.error?.code === 'TASK_ALREADY_ACCEPTED')) {
        submission?.unmark();
        if (!sent.edited) confirmFollowUp(draftKey(treeId), input);
      } else if (result.success && !sent.edited && (input.kind === 'launch' || input.kind === 'discuss')) {
        writeDraft(draftKey(treeId), { text: '' });
        if (get().session.id === treeId) set({ draft: '' });
      }
      if (mine !== generation) {
        if (result.success && result.data.treeId === treeId && get().session.id === treeId) await refresh();
        return result.success;
      }
      if (!result.success) {
        if (result.error?.code === 'TASK_ALREADY_ACCEPTED') {
          toast.info('这次提交已经收到，正在读取原任务。');
          await refresh();
        } else {
          fail(result.error?.message);
          if (result.error?.code === 'EMERGENCE_BUSY') await refresh();
        }
        return false;
      }
      /* 已经有方向的再涌现一次，服务端另开了一棵，跟过去 */
      const run = result.data.run;
      /* 问过的：服务端没有再跑，直接打开上次的结果 */
      if (!run) { await refresh(); set({ focusProbe: result.data.probeId }); return true; }
      if (result.data.treeId !== treeId) {
        leave();
        set((state) => ({
          session: { ...state.session, id: result.data.treeId, directions: [], works: [], origin: undefined },
          selected: undefined, draft: question(result.data.treeId),
        }));
      }
      set((state) => ({ session: { ...state.session, run } }));
      await refresh();
      return true;
    } finally {
      if (submitting === sent) {
        submitting = undefined;
        set({ busy: false });
      }
    }
  }

  return {
    session: EMPTY, opening: 'idle', missingReason: '', view: 'discussion', draft: '', note: '', busy: false, settling: false, pinned: [], deck: '关键假设',
    expandAll: readExpandAll(), bagOpen: false,

    patch: (change) => {
      if (change.draft !== undefined) {
        if (submitting && submitting.tree === get().session.id) submitting.edited = true;
        writeDraft(draftKey(get().session.id), { text: change.draft });
      }
      set(change);
    },
    setExpandAll: (on) => { set({ expandAll: on }); try { localStorage.setItem(EXPAND_KEY, on ? '1' : '0'); } catch { /* 存不下就只管这一次 */ } },
    keep: async (nodeId, on) => { await get().editNode(nodeId, { kept: on }); },
    refresh: async () => { await refresh(); },
    loadHistory: async () => {
      const read = ++historyRead;
      const result = await listEmergenceTrees(1, 6);
      if (read < historyApplied) return;
      if (result.success) {
        historyApplied = read;
        set({ history: result.data.items, historyError: undefined });
      }
      /* 有旧的先看旧的；一次都没读到就说没读到，不说没做过 */
      else if (read === historyRead) set((s) => ({ historyError: s.history ? undefined : result.error?.message ?? '最近涌现暂时读不出来' }));
    },
    open: async (treeId, at) => {
      leave();
      const mine = generation;
      set({ session: { ...EMPTY, id: treeId }, opening: 'loading', view: 'discussion', selected: undefined, reading: undefined, lit: undefined, setup: undefined, draft: '', note: '', settling: false, bagOpen: false, armed: undefined, focusProbe: undefined, trying: undefined });
      const waiting = submitting;
      let result = await getEmergenceTree(treeId);
      // 同一画布的回执先于打开请求返回时，首次读取的内容可能已经过期。
      if (mine === generation && waiting?.tree === treeId && waiting !== submitting) result = await getEmergenceTree(treeId);
      if (mine !== generation) return;
      if (!result.success) {
        set({
          session: EMPTY, draft: question(''), opening: 'missing',
          missingReason: result.error?.message ?? '这次涌现打不开，请稍后再试',
          missingId: result.error?.code === 'NOT_FOUND' ? undefined : treeId,
        });
        return;
      }
      const session = toSession(result.data);
      const { pending } = reconcileSubmissions(session);
      const draft = session.canEdit ? question(session.id) : '';
      const map = session.directions.length > 0 && !(at?.discussion && draft);
      const node = at?.node;
      const found = node === ORIGIN ? Boolean(session.origin) : session.directions.some(d => d.id === node);
      set({ session, draft, opening: 'idle', view: map ? 'map' : 'discussion', selected: found ? node : undefined });
      follow();
      if (pending && !submitting) void catchUp(mine);
    },
    startNew: () => {
      leave();
      set({ session: EMPTY, opening: 'idle', view: 'discussion', selected: undefined, reading: undefined, lit: undefined, setup: undefined, draft: question(''), note: '', settling: false, bagOpen: false, armed: undefined, focusProbe: undefined, trying: undefined });
    },

    addMaterials: async (entryIds) => {
      if (!entryIds.length) return true;
      const first = !get().session.materials.some((m) => m.kind !== 'system'), treeId = await ensureTree();
      if (!treeId) return false;
      const result = await addEmergenceMaterials(treeId, entryIds);
      if (!result.success) { fail(result.error?.message); return false; }
      set({ note: result.data.skipped.join('；') });
      /* 第一次放进材料，就只看材料；要连系统能力一起看，再点开 */
      if (first && get().session.system && !get().session.messages.length && result.data.skipped.length < entryIds.length) await updateEmergenceTree(treeId, { useSystem: false });
      await refresh();
      return true;
    },
    addFiles: async (files) => {
      const failed: string[] = [], first = !get().session.materials.some((m) => m.kind !== 'system');
      let added = 0;
      for (const file of files) {
        if (!/\.(txt|md|markdown|csv|json|ya?ml|log)$/i.test(file.name)) { failed.push(`《${file.name}》没有读到正文。PDF 和 Word 先传进知识库，再从知识库选`); continue; }
        const text = await file.text();
        if (!text.trim()) { failed.push(`《${file.name}》是空的，换一份再试`); continue; }
        const treeId = await ensureTree();
        if (!treeId) return;
        const result = await addEmergenceUpload(treeId, file.name, text);
        if (result.success) added += 1; else failed.push(result.error?.message ?? `《${file.name}》没有放进来`);
      }
      set({ note: failed.join('；') });
      const { session } = get();
      if (added && first && session.system && !session.messages.length) await updateEmergenceTree(session.id, { useSystem: false });
      if (added) await refresh();
    },
    removeMaterial: async (materialId) => {
      const { session } = get();
      const result = await removeEmergenceMaterial(session.id, materialId);
      if (!result.success) return fail(result.error?.message);
      if (!session.materials.some((m) => m.id !== materialId)) await updateEmergenceTree(session.id, { useSystem: true });
      await refresh();
    },
    setSystem: async (on) => {
      const { session } = get();
      set({ session: { ...session, system: on } });
      if (!session.id) return;
      const result = await updateEmergenceTree(session.id, { useSystem: on });
      if (!result.success) fail(result.error?.message);
      await refresh();
    },

    ask: async (question, source = 'draft') => {
      const prompt = question.trim();
      if (!prompt) return;
      // 与 CreateRun 的 Prompt 上限一致，不截断草稿或「开始涌现」的目标。
      if (prompt.length > 2000) return fail('提问未发送。请缩短到 2000 字以内，或分段提问。');
      set({ reading: undefined });
      /* 话先留在输入框里，真的开始了再清，没发出去不用重打 */
      await start({ kind: 'discuss', prompt }, { preserveDraft: source === 'followUp' });
    },
    launch: async () => {
      const { setup, session, draft } = get();
      const picked = gathered(session).map(refKey).filter((key) => !setup?.off.includes(key));
      const focus = draft.trim() ? draft : '';
      set({ reading: undefined, settling: false });
      await start({ kind: 'launch', picked, focus });
    },
    grow: start,
    stop: async () => {
      const run = active(get().session.run);
      if (!run) return;
      const result = await cancelEmergenceRun(run.id);
      if (!result.success) fail(result.error?.message);
    },

    editNode: async (nodeId, change) => {
      const before = get().session.directions;
      set((s) => ({ session: { ...s.session, directions: before.map((d) => d.id === nodeId ? { ...d, ...change } : d) } }));
      const result = await updateEmergenceNode(nodeId, change);
      if (!result.success) { fail(result.error?.message); await refresh(); }
    },
    /* 这三样会牵动别的方向（继承、排位、依据），存完整份重取，不在页面上猜 */
    keepNote: async (nodeId, change) => {
      const result = await updateEmergenceNode(nodeId, 'add' in change ? { addNote: change.add } : { removeNoteId: change.remove });
      if (!result.success) fail(result.error?.message);
      await refresh();
      return result.success;
    },
    setGoal: async (goal, from) => {
      const { session } = get();
      set({ session: { ...session, title: goal, origin: session.origin && { ...session.origin, title: goal } } });
      const result = await updateEmergenceTree(session.id, { goal, goalFrom: from });
      if (!result.success) fail(result.error?.message);
      await refresh();
    },
    setDrive: async (drive) => {
      const { session } = get();
      if (!session.origin) return;
      set({ session: { ...session, origin: { ...session.origin, drive } } });
      const result = await updateEmergenceTree(session.id, { drive });
      if (!result.success) fail(result.error?.message);
      await refresh();
    },
    loadLenses: async () => {
      if (get().lenses) return;
      set({ lensError: undefined });
      const result = await listEmergenceLenses();
      set(result.success ? { lenses: result.data.items, pinned: result.data.pinned ?? [] } : { lensError: result.error?.message ?? '论点暂时读不到' });
    },
    addLenses: async (cards) => {
      const result = await addEmergenceLenses(cards.map(({ id: _, ...card }) => card));
      if (!result.success) return result.error?.message ?? '没有放进去，请再试一次';
      set({ lenses: result.data.items, pinned: result.data.pinned ?? get().pinned, deck: cards[0]?.deck ?? get().deck });
      toast.success(`放进了 ${cards.length} 张论点`, '换一棵树也在');
      return undefined;
    },
    removeDeck: async (deck) => {
      const result = await removeEmergenceDeck(deck);
      if (!result.success) return fail(result.error?.message);
      set((s) => ({ lenses: result.data.items, pinned: result.data.pinned ?? s.pinned, armed: undefined, deck: s.deck === deck ? '关键假设' : s.deck }));
    },
    togglePin: async (lensId) => {
      const was = get().pinned, next = was.includes(lensId) ? was.filter((id) => id !== lensId) : [...was, lensId];
      set({ pinned: next });
      const result = await pinEmergenceLenses(next);
      if (result.success) return set({ pinned: result.data.pinned });
      set({ pinned: was });
      fail(result.error?.message ?? '没有置顶成功，请再试一次');
    },
    setLensKinds: async (lensId, kinds) => {
      const was = get().lenses;
      set({ lenses: was?.map((l) => l.id === lensId ? { ...l, kinds, kindsGuessed: false } : l) });
      const result = await setEmergenceLensKinds(lensId, kinds);
      if (result.success) return set({ lenses: result.data.items });
      set({ lenses: was });
      fail(result.error?.message ?? '类别没有改成，请再试一次');
    },
    setDeck: (deck) => set({ deck, armed: undefined }),
    arm: (armed) => set({ armed: armed && { lensId: armed.lensId, deck: armed.deck } }),
    probe: async (target, pick) => {
      const { session, lenses } = get(), nodeId = target === ORIGIN ? session.origin?.id : target;
      set({ armed: undefined, focusProbe: undefined, trying: undefined });
      if (!nodeId || !session.canEdit) return;
      const shown = target === session.origin?.id ? ORIGIN : target;
      set({ selected: shown, reading: undefined });
      const had = pick.lensId && session.probes.find((p) => p.nodeId === nodeId && p.lens.id === pick.lensId);
      if (had) { set({ focusProbe: had.id }); toast.info('问过了', '右边是上次的结果'); return; }
      if (active(session.run)) { toast.info('上一次还在写', '等它写完，或者先点「停下」'); return; }
      const name = pick.lensId ? lenses?.find((l) => l.id === pick.lensId)?.title : pick.deck;
      if (!name) return;
      set((s) => ({ session: { ...s.session, probeFailed: undefined } }));
      await start({ kind: 'probe', nodeId, ...(pick.lensId ? { lensId: pick.lensId } : { deck: pick.deck }) });
    },
    settle: async (probeId, how) => {
      const result = await settleEmergenceProbe(probeId, how);
      if (!result.success) fail(result.error?.message);
      await refresh();
      if (result.success && how === 'grow' && result.data.nodeId) set({ selected: result.data.nodeId });
    },
    markTrial: async (workId, rowId, held, finding) => {
      const put = (change: (w: EmergenceWork) => EmergenceWork) => set((s) => ({ session: { ...s.session, works: s.session.works.map((w) => w.id === workId ? change(w) : w) } }));
      /* 先改画面再存：一件一件点，不用等 */
      put((w) => ({ ...w, rows: w.rows?.map((r) => r.id === rowId ? { ...r, held, finding: finding ?? r.finding } : r) }));
      const saving = markEmergenceTrial(workId, rowId, held, finding);
      marking = Promise.allSettled([marking, saving]);
      const result = await saving;
      if (result.success) put((w) => ({ ...result.data.work, rows: w.rows })); else { fail(result.error?.message); await refresh(); }
    },
    settleTrial: async (workId) => {
      await marking;
      const result = await settleEmergenceTrial(workId);
      if (!result.success) fail(result.error?.message);
      await refresh();
      return result.success;
    },
    make: async (nodeId, kind) => {
      const result = await makeEmergenceWork(nodeId, kind);
      if (!result.success) { fail(result.error?.message); return undefined; }
      const { work } = result.data;
      set((s) => ({ session: { ...s.session, works: [...s.session.works.filter((w) => w.id !== work.id), work] } }));
      return work;
    },
    remove: async (treeId) => {
      const result = await deleteEmergenceTree(treeId);
      if (!result.success) { fail(result.error?.message); return false; }
      forgetTreeDrafts(treeId);
      invalidateHistory();
      set((s) => ({ history: s.history?.filter((h) => h.id !== treeId) }));
      if (get().session.id === treeId) get().startNew();
      return true;
    },
  };
});

// 空白初始状态还用于登出重置、首页缩略图，不能带上当前账号的草稿。
workbench.setState({ draft: question('') });

/** 截图用同一张画布，但不能把首页或用户正在看的画布切到另一棵树。 */
export const CanvasWorkbench = createContext<StoreApi<Workbench> | null>(null);
function useWorkbenchSelection<T>(selector: (state: Workbench) => T) {
  return useStore(useContext(CanvasWorkbench) ?? workbench, selector);
}
export const useWorkbench = Object.assign(useWorkbenchSelection, workbench);
export const useSession = () => useWorkbench((state) => state.session);
export const runningOf = (session: Session) => active(session.run);
/** 往树上长东西的那几种：画布上占位、可以停 */
export const growingRun = (session: Session) => { const run = active(session.run); return run && run.kind !== 'discuss' && run.kind !== 'launch' && run.kind !== 'probe' ? run : undefined; };
/** 正在用论点追问 */
export const probingRun = (session: Session) => { const run = active(session.run); return run?.kind === 'probe' ? run : undefined; };
