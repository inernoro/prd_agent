import { useState } from 'react';
import { ArrowUp, Ban, Bot, Check, Compass, Copy, Lightbulb, Route, X, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { TraceDialog } from '@/components/emergence/Handoff';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { copyWithFeedback } from '@/lib/clipboard';
import type { EmergenceNote, EmergenceNoteKind, EmergenceWork, InheritedNote } from '@/services/contracts/emergence';
import { boardTask, foundOf, kidsOf, NOTE_LABEL, ORIGIN, parentsOf, triedOf, WORK_LABEL, type Direction } from './model';
import { Evidence, Field, Score, StatusChip, useOpenWork, WorkThumb } from './pieces';
import { Slide } from './Slide';
import { Outlets } from './NodeBar';
import { BuilderWorks, useBuilderShelves } from './BuilderShelf';
import { ProbeList } from './Probes';
import { DirectionFace } from './Stars';
import { growingRun, useSession, useWorkbench } from './store';
import { usePanelDraft } from './panelDrafts';

/** 已经做出来的：状态、打开、出处 */
function WorkRow({ work, description, onTrace }: { work: EmergenceWork; description: string; onTrace: () => void }) {
  const open = useOpenWork();
  return (
    <li className="emw-work-row" data-testid={`work-${work.kind}`} data-state={work.state}>
      <button type="button" data-testid={`open-${work.kind}`} onClick={() => open(work)}><WorkThumb work={work} description={description} />
        <span><strong>{WORK_LABEL[work.kind]}</strong><em>{work.stateLabel}</em></span></button>
      {work.state !== 'draft' && work.kind !== 'trial' && <Button variant="ghost" size="sm" data-testid={`trace-${work.kind}`} aria-label={`${WORK_LABEL[work.kind]}的出处`} title="出处" onClick={onTrace}><Route size={15} /></Button>}
    </li>
  );
}

const NOTE_UI: Record<EmergenceNoteKind, { icon: LucideIcon; hint: string; tips: string[] }> = {
  must: { icon: Check, hint: '一定要做到什么', tips: ['第一次来的人也看得懂', '手机上十秒看完', '每个数字都有出处'] },
  limit: { icon: Ban, hint: '哪些不能做', tips: ['不改现有页面', '不承诺材料里没写的功能', '不超过一屏'] },
  idea: { icon: Lightbulb, hint: '换个什么想法试试', tips: ['让客户先说自己要做什么', '做成一个小游戏', '反着做会怎样'] },
};
const NOTE_KINDS = Object.keys(NOTE_UI) as EmergenceNoteKind[];
/* 没点要求、限制、创意：只是对这条说一句，往下长的时候照这句想，不会一直带着 */
const SAY_UI = { hint: '对这条说一句，比如：怎么写？', tips: ['怎么写？', '先做哪一步？', '最容易在哪出错？'] };

/** 带着的话：要求和限制会留下来，往下拆和做成作品时都算数。目标带着的，整棵树都算数 */
export function NoteList({ title, nodeId, own, inherited = [] }: { title: string; nodeId: string; own: EmergenceNote[]; inherited?: InheritedNote[] }) {
  const { canEdit, origin } = useSession();
  const keepNote = useWorkbench((s) => s.keepNote), patch = useWorkbench((s) => s.patch);
  const notes = [...own, ...inherited];
  if (!notes.length) return null;
  return <section className="emw-notes" data-testid="notes" data-count={notes.length}><h3>{title}</h3>
    <ul>{notes.map((n) => {
      const Icon = NOTE_UI[n.kind].icon, from = 'fromId' in n ? n as InheritedNote : undefined;
      return <li key={n.id} data-kind={n.kind}><Icon size={14} aria-hidden /><span><b>{NOTE_LABEL[n.kind]}</b>{n.text}{from && <button type="button" onClick={() => patch({ selected: from.fromId === origin?.id ? ORIGIN : from.fromId })}>{from.fromId === origin?.id ? '来自目标，整棵树都带着' : `来自「${from.fromTitle}」`}</button>}</span>
        {!from && canEdit && <button type="button" className="emw-note-x" aria-label={`去掉：${n.text}`} onClick={() => void keepNote(nodeId, { remove: n.id })}><X size={14} /></button>}</li>;
    })}</ul></section>;
}

/** 面板底部一直在的输入框：说一句，马上往下长。默认只是说一句；点了要求、限制才会一直带着，创意只用这一次 */
function NoteComposer({ direction }: { direction: Direction }) {
  const session = useSession();
  const grow = useWorkbench((s) => s.grow), keepNote = useWorkbench((s) => s.keepNote), waiting = useWorkbench((s) => s.busy);
  const { kind, text, edit, accepted } = usePanelDraft(direction.id);
  const [saving, setSaving] = useState(false);
  const ui = kind ? NOTE_UI[kind] : SAY_UI, have = [...direction.notes, ...direction.inherited].map((n) => n.text), tips = ui.tips.filter((t) => !have.includes(t));
  const kids = kidsOf(session, direction.id).length, busy = saving || waiting || Boolean(growingRun(session));
  const say = async (value: string) => {
    const prompt = value.trim();
    if (busy || (!prompt && kids)) return;
    const started = await grow({ kind: 'explore', nodeId: direction.id, ...(prompt ? { prompt, ...(kind ? { promptKind: kind } : {}) } : {}) });
    // 点快捷问题不能清掉正在写的另一句话。
    if (started && value === text) accepted();
  };
  const keep = async () => {
    if (saving || !kind || !text.trim()) return;
    setSaving(true);
    try {
      if (await keepNote(direction.id, { add: { kind, text: text.trim() } })) accepted();
    } finally { setSaving(false); }
  };
  const label = busy ? '正在长' : text.trim() || kids ? '往下长' : '继续探索';
  return <div className="emw-say" data-testid="composer">
    {/* 点进输入框才给提示，平时不占地方 */}
    {tips.length > 0 && <div className="emw-tips"><Slide>{tips.map((t) => <button type="button" key={t} data-testid="note-tip" disabled={busy} onClick={() => say(t)}>{t}</button>)}</Slide></div>}
    <div className="emw-say-box">
      <label><span className="sr-only">{ui.hint}</span><input data-testid="note-text" value={text} maxLength={200} placeholder={ui.hint} onChange={(e) => edit({ text: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void say(text); }} /></label>
      <div><span role="group" aria-label="这句话要不要一直带着">{NOTE_KINDS.map((k) => { const Icon = NOTE_UI[k].icon; return <button type="button" key={k} data-testid={`note-${k}`} aria-pressed={k === kind} title={k === kind ? '再点一下取消，只是说一句' : undefined} onClick={() => edit({ kind: k === kind ? undefined : k })}><Icon size={14} aria-hidden />{NOTE_LABEL[k]}</button>; })}</span>
        {text.trim() && (kind === 'must' || kind === 'limit') && <button type="button" className="emw-say-keep" data-testid="note-keep" disabled={saving || waiting} onClick={keep}>只记下</button>}
        <button type="button" className="emw-say-go" data-testid="say-go" aria-label={label} title={label} disabled={busy || (!text.trim() && kids > 0)} onClick={() => say(text)}>{busy ? <MapSpinner size={15} /> : text.trim() || kids ? <ArrowUp size={18} aria-hidden /> : <Compass size={17} aria-hidden />}</button></div>
    </div>
  </div>;
}

function BoardTask({ direction, hasBuilderWork, onDevelop }: { direction: Direction; hasBuilderWork: boolean; onDevelop?: () => void }) {
  const session = useSession();
  const saving = useWorkbench(s => s.savingNotes > 0);
  const outdated = useWorkbench(s => s.notesOutdated);
  const refresh = useWorkbench(s => s.refresh);
  const [reading, setReading] = useState(false);
  const [expanded, setExpanded] = useState(false);
  if (outdated && !saving) return <section aria-label="CDS 自由画板">
    <p className="emw-unknown" role="alert">条件已保存。重新读取后再交给开发智能体。</p>
    <Button size="sm" disabled={reading} data-testid="refresh-board-task" onClick={() => { setReading(true); void refresh().finally(() => setReading(false)); }}>
      {reading ? <><MapSpinner size={14} />读取中</> : '重新读取条件'}
    </Button>
  </section>;
  const text = boardTask(session, direction);
  const copy = async () => {
    const copied = await copyWithFeedback(text, { label: '画板任务', successMessage: '画板任务已复制，粘贴给已接入 CDS 的开发智能体' });
    if (!copied) setExpanded(true);
  };
  return <section className="flex flex-col gap-2" aria-label="CDS 自由画板">
    {onDevelop && <Button variant="primary" disabled={saving} onClick={onDevelop} data-testid="builder-direction" title={`开发智能体 · ${direction.title}`}>
      {saving ? <><MapSpinner size={14} />保存条件中</> : <><Bot size={16} aria-hidden />{hasBuilderWork ? '查看当前方向的页面' : '为当前方向出页面'}</>}
    </Button>}
    <details open={!onDevelop || expanded || undefined}>
    {onDevelop && <summary className="emw-b-backup">使用其他智能体</summary>}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="secondary" data-testid="copy-board-task" disabled={saving} onClick={() => void copy()}>
        {saving ? <><MapSpinner size={14} />保存条件中</> : <><Copy size={14} aria-hidden />复制画板任务</>}
      </Button>
      <Button size="sm" variant="ghost" data-testid="preview-board-task" disabled={saving} aria-expanded={expanded && !saving} onClick={() => setExpanded(!expanded)}>{expanded && !saving ? '收起任务' : '查看任务'}</Button>
    </div>
    <p className="emw-unknown">粘贴给已接入 CDS 的开发智能体，在个人自由画板上对比两版方案。</p>
    {expanded && !saving && <p className="emw-unknown select-text whitespace-pre-wrap break-words" data-testid="board-task-text">{text}</p>}
    </details>
  </section>;
}

/** 右侧用来看清方向、补充条件和交接任务。直接做作品的入口在画布操作条里。 */
export function DirectionPanel({ direction, onClose, onDevelop }: { direction: Direction; onClose: () => void; onDevelop?: () => void }) {
  const session = useSession();
  const patch = useWorkbench((s) => s.patch), editNode = useWorkbench((s) => s.editNode);
  const isMobile = useIsMobile();
  const [tracing, setTracing] = useState<EmergenceWork>();
  const works = session.works.filter((w) => w.nodeId === direction.id);
  const hasBuilderWork = useBuilderShelves().has(direction.id);
  const from = parentsOf(session, direction), up = session.directions.find((d) => d.id === direction.parentId);
  const tried = triedOf(session, direction.id);
  const go = (d: Direction) => <button type="button" key={d.id} onClick={() => patch({ selected: d.id })}><DirectionFace session={session} direction={d} size={20} />{d.title}</button>;

  return (
    <div className="emw-panel" data-testid="direction-panel" data-direction={direction.id}>
      <header><DirectionFace session={session} direction={direction} size={34} /><h2>{direction.title}</h2><Button variant="ghost" size="sm" aria-label="收起方向" onClick={onClose}><X size={16} /></Button></header>
      <div className="emw-panel-body">
        <section className="emw-facts" aria-label="现在的情况">
          <p><StatusChip direction={direction} /><Score label="价值" value={direction.value} /><Score label="难度" value={direction.difficulty} /></p>
          {up && <div className="emw-from" data-testid="panel-up">{direction.wish ? `${direction.wishKind ? `按${NOTE_LABEL[direction.wishKind]}` : '照'}「${direction.wish}」长自` : '拆自'}{go(up)}</div>}
          {!up && direction.wish && <div className="emw-from">照「{direction.wish}」长出来的</div>}
          {from.length > 0 && <div className="emw-from" data-testid="panel-from">{direction.kind === 'combo' ? '接自' : '想自'}{from.map(go)}</div>}
        </section>
        {direction.description.trim() && direction.description.trim() !== direction.title.trim() && <p className="emw-lead">{direction.description}</p>}
        {session.canEdit && <BoardTask direction={direction} hasBuilderWork={hasBuilderWork} onDevelop={onDevelop} />}
        {isMobile && session.canEdit && <Outlets direction={direction} />}
        <ProbeList target={direction.id} />
        <NoteList title="一直带着的话" nodeId={direction.id} own={direction.notes} inherited={direction.inherited} />
        {(works.length > 0 || hasBuilderWork) && <section aria-label="已经做出来的"><h3>已经做出来的</h3><ul className="emw-works">
          {works.map((w) => <WorkRow key={w.id} work={w} description={direction.description} onTrace={() => setTracing(w)} />)}
          <BuilderWorks nodeId={direction.id} place="panel" />
        </ul></section>}

        {tried && <section data-testid="panel-tried"><h3>试过的结果</h3>{tried.map((r) => <p key={r.id} className="emw-unknown" data-held={Boolean(r.held)}><b>{r.held ? '没问题' : '有问题'}</b>{r.ask}{foundOf(r) && <q>{foundOf(r)}</q>}</p>)}</section>}
        {direction.unknown && !tried?.some((r) => r.ask === direction.unknown) && <section data-testid="panel-unknown"><h3>{direction.kind ? '要先成立' : '要先弄清'}</h3><p className="emw-unknown">{direction.unknown}</p></section>}
        <section><h3>依据</h3><Evidence session={session} direction={direction} /></section>
        {/* 做成作品或交接画板时才用到的说明 */}
        <details className="emw-handoff-fields" data-testid="handoff-fields">
          <summary><span>做成网页、视频或画板时用</span><small>{direction.audience ? `给${direction.audience}` : '可以不填'}</small></summary>
          <p>把这个方向做成东西时，下一步按这两句来做。不填就按上面的说明做，看的人由做的时候再定。</p>
          <section className="emw-plain" aria-label="交给下一步的内容">
            <Field label="要做成什么" long testId="direction-task" value={direction.task} disabled={!session.canEdit} onSave={(task) => void editNode(direction.id, { task })} />
            <Field label="做给谁" placeholder="写一个具体的人，比如：第一次来的客户" testId="direction-audience" value={direction.audience} disabled={!session.canEdit} onSave={(audience) => void editNode(direction.id, { audience })} />
          </section>
        </details>
      </div>
      {session.canEdit && <NoteComposer direction={direction} />}
      {tracing && <TraceDialog workId={tracing.id} onClose={() => setTracing(undefined)} onRead={(ref) => { setTracing(undefined); patch({ reading: ref }); }} onDirection={() => setTracing(undefined)} />}
    </div>
  );
}
