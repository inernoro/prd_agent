/**
 * 建议收件箱 + 吸取。
 *
 * 建议和派活是两码事：派活是别人替你决定了你要做什么，直接进你的队列；
 * 建议提了**什么都不会发生**，它躺在这儿等你自己吸取。
 * 默认态是「什么都没发生」，吸取才是那个要花力气的动作 —— 力气花在「我决定要做」这一侧才对。
 *
 * 吸取 = 系统提示词 + 可选引用几个知识库（服务端记着你上次选的）+ 可选你补的一句要求，
 * 流式吐出整理好的任务，逐条勾选后建进自己的队列。
 *
 * 也能把一条建议拿去涌现：那条建议当种子建一棵涌现树，用来派生更多可能，
 * 而不是当场变成一条待办。
 */
import { AiComposer } from '@/components/design/AiComposer';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sparkles } from 'lucide-react';
import { toast } from '@/lib/toast';
import { useSseStream } from '@/lib/useSseStream';
import {
  ACTIVE_TASK_ABSORB_STREAM, createActiveTask, dismissSuggestion,
  getKnowledgeStores, getSuggestionInbox, linkSuggestionEmergence, markSuggestionsAbsorbed,
} from '@/services/real/activeTasks';
import { createEmergenceTreeReal } from '@/services/real/emergence';
import type { DraftTask, KnowledgeStoreRef, TaskSuggestion } from '@/services/contracts/activeTasks';
import { TaskSheet } from './TaskSheet';
import { DraftTaskList, type DraftRow } from './DraftTaskList';
import { whenLabel } from './taskTime';

export interface SuggestionsSheetProps {
  onClose: () => void;
  onCreated: () => void;
}

export function SuggestionsSheet({ onClose, onCreated }: SuggestionsSheetProps) {
  const nav = useNavigate();
  const [items, setItems] = useState<TaskSuggestion[]>([]);
  const [checked, setChecked] = useState<string[]>([]);
  const [stores, setStores] = useState<KnowledgeStoreRef[]>([]);
  const [storeIds, setStoreIds] = useState<string[]>([]);
  const [hint, setHint] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [rows, setRows] = useState<DraftRow[]>([]);
  const [model, setModel] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<string | null>(null);
  const seq = useRef(0);
  /** 已经建成的任务 id —— 跨重试累积，否则重试那趟会把上一趟建成的来源链接丢掉 */
  const doneIds = useRef<string[]>([]);
  /** 已经建成的那几行的 key —— 重试时跳过它们，否则会把已进队列的任务重复建一遍 */
  const builtKeys = useRef<Set<string>>(new Set());

  const load = useCallback(async () => {
    const [inbox, ks] = await Promise.all([getSuggestionInbox(), getKnowledgeStores()]);
    if (inbox.success && inbox.data) {
      setItems(inbox.data.items);
      // 默认全勾：都进了收件箱，多半是要一起看的
      setChecked(inbox.data.items.map((x) => x.id));
      setStoreIds(inbox.data.lastStoreIds ?? []);
      setHint(inbox.data.lastExtraHint ?? '');
    }
    if (ks.success && ks.data) setStores(ks.data);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  const { phase, start, abort } = useSseStream({
    url: ACTIVE_TASK_ABSORB_STREAM,
    method: 'POST',
    onEvent: {
      model: (d) => {
        const m = d as { model?: string; platform?: string };
        if (m?.model) setModel(`${m.model}${m.platform ? ` · ${m.platform}` : ''}`);
      },
      task: (d) => {
        const t = d as DraftTask;
        if (!t?.title) return;
        seq.current += 1;
        setRows((prev) => [...prev, { ...t, key: `s${seq.current}`, picked: true }]);
      },
      summary: (d) => setSkipped((d as { skipped?: string })?.skipped ?? null),
    },
    onError: (m) => toast.error(m || '吸取失败'),
  });

  const streaming = phase === 'connecting' || phase === 'streaming';
  const hasDrafts = rows.length > 0;
  const picked = rows.filter((r) => r.picked && r.title.trim());

  const onAbsorb = useCallback(() => {
    if (checked.length === 0) { toast.error('先勾几条'); return; }
    setRows([]);
    setSkipped(null);
    // 行号**不**重置 —— 这是这几个洞的根，不是补丁。
    //
    // 它原来每次重拆都从 0 数起，于是新一代的第一行又叫 s1，而 builtKeys 记的正是行号：
    // 要么把它当成「已经建过」跳过（任务没建，来源却被标成已吸取），
    // 要么连 doneIds 一起清掉（那就忘了上一趟真建出来的那几条，provenance 断掉）。
    // 两边都不对，因为键本身会重复。让它一直往上加，两个问题同时消失，
    // 而且 builtKeys 与 doneIds 都不必再清 —— 上一趟建成的那几条本来就该记着。
    void start({ body: { suggestionIds: checked, storeIds, extraHint: hint.trim() || null } });
  }, [checked, storeIds, hint, start]);

  // 建任务那几秒不许关窗：abort() 只掐得断 SSE，掐不断底下正在排队跑的 createActiveTask
  // 与最后那次标记已吸取。窗关了活照建、建议照了结，用户以为自己取消了，其实没有。
  const onRequestClose = useCallback(() => {
    if (busy) { toast.error('正在建任务，先等这几秒'); return; }
    abort();
    onClose();
  }, [busy, abort, onClose]);

  const onConfirm = useCallback(async () => {
    // 残缺的草稿不能结清全部来源。
    if (streaming) return;
    if (hasDrafts && phase !== 'done') return;
    if (!hasDrafts) { onAbsorb(); return; }
    if (picked.length === 0) { onAbsorb(); return; }
    setBusy(true);
    // 跨重试保留已经建成的任务 ID，最后一次性关联来源。
    const created: string[] = [...doneIds.current];
    const failed: typeof picked = [];

    // 标记失败后只重试标记，不要重复建已落库的行。
    const todo = picked.filter((r) => !builtKeys.current.has(r.key));
    for (const r of todo) {
      const res = await createActiveTask({ title: r.title.trim(), dueAt: r.dueAt ?? null });
      if (res.success && res.data) { created.push(res.data.id); builtKeys.current.add(r.key); }
      else failed.push(r);
    }
    doneIds.current = created;

    // 注意 busy 不在这里放开 —— 下面还有一次 markSuggestionsAbsorbed 要等。
    // 提前放开等于把「不许关窗」的保护只盖住建任务那几秒，标记那几秒又露出来了，
    // 而恰恰是标记没落地时关窗最伤：任务已进队列，来源建议却还挂在收件箱里。
    // 每条 return 之前各自放开。

    // 有一条没建上就先别收摊：把没成的留在这张表上等重试。
    // 原来只看 created.length > 0 就把**全部**选中的建议标记成已吸取并关窗，
    // 于是没建上的那条连同它的来源建议一起消失 —— 用户既看不到失败，也找不回来源。
    if (failed.length > 0) {
      setRows((p) => p.map((r) => ({ ...r, picked: failed.some((f) => f.key === r.key) })));
      toast.error(created.length > 0
        ? `建上了 ${created.length} 件，还有 ${failed.length} 件没成，留在这儿了，可以再试一次`
        : '一条都没建上');
      if (created.length > 0) onCreated();
      setBusy(false);
      return;
    }

    // 全都建上了才算吸取完：这几条建议就此了结，并记下它们长出了哪几条任务。
    // 这一步失败也不许报成功关窗 —— 任务已经进队列，建议却还挂在收件箱里，
    // 用户再吸取一次就会建出一模一样的重复任务。
    const marked = await markSuggestionsAbsorbed({ suggestionIds: checked, taskIds: created });
    if (!marked.success) {
      onCreated();
      setBusy(false);
      toast.error(`${created.length} 件已经进队列了，但这几条建议没能标记成已吸取，留在这儿别重复吸`);
      return;
    }
    setBusy(false);

    doneIds.current = [];
    builtKeys.current.clear();
    toast.success(`吸取了 ${created.length} 件`);
    onCreated();
    onClose();
  }, [streaming, phase, hasDrafts, picked, checked, onAbsorb, onCreated, onClose]);

  const onDismiss = useCallback(async (id: string) => {
    setBusy(true);
    const res = await dismissSuggestion(id);
    setBusy(false);
    if (res.success) {
      setItems((p) => p.filter((x) => x.id !== id));
      setChecked((p) => p.filter((x) => x !== id));
    } else toast.error(res.error?.message ?? '放不下');
  }, []);

  /** 拿去涌现：这条建议当种子建一棵树，去那边派生 */
  const onEmerge = useCallback(async (s: TaskSuggestion) => {
    setBusy(true);
    const res = await createEmergenceTreeReal({
      title: s.text.slice(0, 24),
      seedContent: s.text,
      seedSourceType: 'active-task-suggestion',
      seedSourceId: s.id,
    });
    setBusy(false);
    if (res.success && res.data?.tree?.id) {
      // 链接失败不许静默跳走：树建出来了，建议却还挂在收件箱里没有 emergenceTreeId，
      // 用户再吸一次就会长出第二棵孤树。与标记已吸取那一步同一口径。
      const linked = await linkSuggestionEmergence(s.id, res.data.tree.id);
      if (!linked.success) {
        toast.error('涌现树建好了，但没能挂到这条建议上，先别重复点 —— 树在涌现里找得到');
        return;
      }
      onClose();
      nav(`/emergence?tree=${res.data.tree.id}`);
    } else {
      toast.error(res.error?.message ?? '建不出涌现树');
    }
  }, [nav, onClose]);

  const confirmLabel = hasDrafts
    ? (picked.length > 0 ? `加 ${picked.length} 件` : '重吸')
    : '吸取';

  return (
    <TaskSheet
      title={hasDrafts ? '整理成了这些' : '别人的建议'}
      confirmLabel={confirmLabel}
      composer={(!hasDrafts || streaming) && items.length > 0 && (
        <AiComposer value={hint} onChange={setHint} label="额外要求"
          placeholder="额外要求（可选），如每件事半天内能做完"
          onSubmit={onAbsorb} showLabel sendLabel="整理建议" disabled={busy || loading || !checked.length}
          busy={streaming} blocked={streaming}
          onStop={() => { abort(); setRows([]); setSkipped(null); }} stopLabel="停止整理" />
      )}
      // 流还没完就不许确认：点下去只会把「已经到的那几条」建成任务，却把全部选中的建议
      // 都标记成已吸取、顺手 abort 掉剩下的流 —— 后面才生成的那几条从此找不回来，
      // 它们的来源建议也一并从收件箱消失。ImportSheet 那边同理。
      confirmDisabled={busy || loading || streaming || (hasDrafts ? phase !== 'done' : checked.length === 0)}
      onConfirm={() => void onConfirm()}
      onClose={onRequestClose}
    >
      {hasDrafts ? (
        <>
          {model && <span className="atb-sheet__hint">{model}</span>}
          <DraftTaskList
            rows={rows}
            streaming={streaming}
            onToggle={(k) => setRows((p) => p.map((r) => (r.key === k ? { ...r, picked: !r.picked } : r)))}
            onRename={(k, title) => setRows((p) => p.map((r) => (r.key === k ? { ...r, title } : r)))}
          />
          {skipped && <span className="atb-sheet__hint">没转成任务的：{skipped}</span>}
          {phase === 'error' && <span role="status" className="atb-sheet__hint">整理中断，建议尚未标记。请回去重选。</span>}
          <button disabled={busy || streaming} className="atb-link atb-link--quiet" style={{ alignSelf: 'flex-start' }} onClick={() => { setRows([]); setSkipped(null); }}>
            回去重选
          </button>
        </>
      ) : (
        <fieldset disabled={streaming} className="flex flex-col gap-3 min-w-0">
          {!loading && items.length === 0 && <div className="atb-empty">没有建议</div>}

          {items.length > 0 && (
            <div className="atb-list" role="list">
              {items.map((s) => {
                const on = checked.includes(s.id);
                return (
                  <div className={`atb-row atb-draft${on ? '' : ' atb-draft--off'}`} role="listitem" key={s.id}>
                    <button
                      className={`atb-check-circle${on ? ' atb-check-circle--on' : ''}`}
                      aria-pressed={on}
                      aria-label={on ? `不吸这条：${s.text.slice(0, 20)}` : `吸这条：${s.text.slice(0, 20)}`}
                      onClick={() => setChecked((p) => (on ? p.filter((x) => x !== s.id) : [...p, s.id]))}
                    >
                      {on && (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                      )}
                    </button>
                    <div className="atb-row__body">
                      <span className="atb-suggest__text">{s.text}</span>
                      <span className="atb-row__sub">
                        <span className="atb-tag">{s.fromUserName ?? '某人'}</span>
                        {whenLabel(s.createdAt)}
                      </span>
                    </div>
                    <div className="atb-rowact">
                      <button className="atb-link" disabled={busy} title="拿这条去涌现，派生更多可能" onClick={() => void onEmerge(s)}>
                        <Sparkles size={15} aria-hidden="true" />
                        <span className="sr-only">拿去涌现</span>
                      </button>
                      <button className="atb-link atb-link--quiet" disabled={busy} onClick={() => void onDismiss(s.id)}>
                        放下
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {items.length > 0 && (
            <>
              <div className="atb-field">
                <span className="atb-field__label">顺带参考</span>
                <div className="atb-chips">
                  {stores.length === 0 && <span className="atb-sheet__hint">还没有知识库</span>}
                  {stores.map((k) => {
                    const on = storeIds.includes(k.id);
                    return (
                      <button
                        key={k.id}
                        type="button"
                        className={`atb-chip${on ? ' atb-chip--on' : ''}`}
                        aria-pressed={on}
                        onClick={() => setStoreIds((p) => (on ? p.filter((x) => x !== k.id) : [...p, k.id]))}
                      >
                        {k.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              {streaming && <span className="atb-sheet__hint">正在整理{model ? ` · ${model}` : ''}</span>}
            </>
          )}
        </fieldset>
      )}
    </TaskSheet>
  );
}

export default SuggestionsSheet;
