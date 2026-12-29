import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent as ReactFocusEvent } from 'react';
import { createPortal } from 'react-dom';
import { BranchTrail, Constellation } from './BranchTrail';
import { saveStop, stopsOf } from './HomeIdeas';
import { getBezierPath, getViewportForBounds, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider, useNodesInitialized, useReactFlow, useStore, useStoreApi, useUpdateNodeInternals, type Edge, type EdgeProps, type Node, type NodeChange, type NodeProps, type Viewport } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Check, ChevronsDownUp, ChevronsUpDown, Compass, CornerDownRight, FileText, LocateFixed, Maximize, MessagesSquare, Minus, Orbit, PencilLine, Plus, ShieldCheck, ShoppingBag, Shuffle, Sparkles, TriangleAlert, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { useAuthStore } from '@/stores/authStore';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { EmergenceDrive, EmergenceLensKind, EmergenceRef, EmergenceRun, EmergenceWork } from '@/services/contracts/emergence';
import { kindLabel, kindOf, PROBE_KINDS } from './probeKinds';
import ContextMenu from '@/components/ui/ContextMenu';
import { cracksOf, DRIVE_REGISTRY, foundOf, growingAt, kidsOf, nearestParent, openPairs, ORIGIN, parentsOf, ROLE_REGISTRY, STANCE_REGISTRY, toneVar, triedOf, WORK_LABEL, type Direction, type Session } from './model';
import { isStill, useStill } from './hero/motion';
import { ArmedHint } from './LensRail';
import { growingRun, probingRun, runningOf, useSession, useWorkbench } from './store';
import { Score, useOpenWork, WorkThumb } from './pieces';
import { NodeBar } from './NodeBar';
import { Cracks, DreamFace } from './FlatArt';
import { DreamAsk } from './DreamAsk';
import { DirectionFace, planetOf, Sun } from './Stars';
import { branchLight, branchSeat, branchTurns, branchView, constellation, deferFraming, inBand, LANE, latestOpen, layoutTree, MIN_ZOOM, openingView, pathTo, PRIMARY_WIDTH, readingView, reveal, revealPrimary, revealResults, shelfOf, tidyOrder, wholeView, type Box } from './treeLayout';
import { BranchFlight, branchCurve, useBranchPlan } from './BranchFlight';

/**
 * 整棵树都在这里：原点、方向、往下拆的、组合、设想，还有每个方向做成的作品。
 * 两指平移、捏合缩放、拖动节点。「整理」对齐同级卡片，「查看全图」单独调整视野。
 */
const Dock = ({ id, type, side, style }: { id?: string; type: 'source' | 'target'; side: Position; style?: CSSProperties }) => <Handle id={id} type={type} position={side} className="emw-handle" style={style} />;
const spine = { left: 15 };

/** 一条方向做出来的作品摆在同一个架子上：一两件时写清楚，多了就排成小图 */
const ShelfNode = memo(function ShelfNode({ data }: NodeProps & { data: { works: EmergenceWork[]; description: string } }) {
  const open = useOpenWork();
  return <div className="emw-shelf" data-testid="shelf" data-many={data.works.length > 2 || undefined}>
    <Dock type="target" side={Position.Left} /><Dock type="source" side={Position.Bottom} />
    {data.works.map(work => (
      <button type="button" className="nodrag" key={work.id} data-testid="work-node" data-kind={work.kind} data-state={work.state} title={`${WORK_LABEL[work.kind]}，${work.stateLabel}`} onClick={event => { event.stopPropagation(); void open(work); }}>
        <WorkThumb work={work} description={data.description} /><span><strong>{WORK_LABEL[work.kind]}</strong><em>{work.stateLabel}</em></span></button>))}
  </div>;
});

/** 正在问它：哪一张，第几张 */
function Asking({ id }: { id?: string }) {
  const run = probingRun(useSession());
  if (!run || run.nodeId !== id) return null;
  return <span className="emw-asking" role="status">{run.asking ? `正在用「${run.asking}」追问` : run.lensId ? '正在追问' : '正在挑要紧的问'}{run.expected > 1 && `，第 ${Math.min(run.expected, run.landed + 1)} 张`}</span>;
}
/** 没处理的和处理过的，用字说清。缝在小行星上看不出来 */
export function ProbeMark({ session, id }: { session: Session; id: string }) {
  const states = cracksOf(session, id);
  return states.length ? <small className="emw-kid-probe">{states.includes('open') ? '有问题没处理' : '已加固'}</small> : null;
}
const toComposer = (id: string) => window.setTimeout(() => document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)?.focus(), 80);
/** 最右边：随时再长一个主方向 */
const SlotNode = memo(function SlotNode() {
  const patch = useWorkbench(state => state.patch);
  return <button type="button" className="emw-slot nodrag" data-testid="slot" onClick={event => { event.stopPropagation(); patch({ selected: 'origin' }); toComposer('root-wish'); }}><span><Plus size={30} strokeWidth={1.6} aria-hidden /></span>再长一个方向</button>;
});

/** 原点前面那个词：它是目标、想法还是点子。点开换一个；早先的原点没分过类，自己的写「选类型」 */
export function DriveChip({ own }: { own: boolean }) {
  const drive = useSession().origin?.drive, setDrive = useWorkbench(state => state.setDrive);
  const ref = useRef<HTMLButtonElement>(null), [at, setAt] = useState<{ x: number; y: number }>();
  const label = drive ? DRIVE_REGISTRY[drive].label : '选类型';
  if (!own) return drive ? <span className="emw-drive" data-testid="origin-drive" data-drive={drive}>{label}</span> : null;
  return <>
    <button ref={ref} type="button" className="emw-drive nodrag" data-testid="origin-drive" data-drive={drive ?? 'none'} aria-haspopup="menu" title={drive ? DRIVE_REGISTRY[drive].hint : '这句话是目标、想法还是点子'}
      onClick={event => { event.stopPropagation(); const r = event.currentTarget.getBoundingClientRect(); setAt({ x: r.left, y: r.bottom + 6 }); }}>{label}</button>
    {at && <ContextMenu x={at.x} y={at.y} anchorRef={ref} onClose={() => setAt(undefined)} label="原点是哪一种" minWidth={220}
      items={(Object.keys(DRIVE_REGISTRY) as EmergenceDrive[]).map(key => ({ key, label: DRIVE_REGISTRY[key].label, hint: DRIVE_REGISTRY[key].hint, checked: key === drive, onClick: () => void setDrive(key) }))} />}
  </>;
}

/** 原点：一直陪着用户的那颗核，停在这里。点它看参考的原文，点下面那行回到讨论 */
const OriginNode = memo(function OriginNode({ data, selected }: NodeProps & { data: { title: string; articles: number; own: boolean } }) {
  const patch = useWorkbench(state => state.patch), armed = useWorkbench(state => state.armed);
  const session = useSession(), states = cracksOf(session, session.origin?.id);
  return <div className="emw-origin"><Asking id={session.origin?.id} />
    <button type="button" className="emw-sun nodrag" data-testid="sun" aria-pressed={Boolean(selected)} aria-label={`目标和参考的 ${data.articles} 份材料`} onClick={event => { if (armed) return; event.stopPropagation(); patch({ selected: selected ? undefined : 'origin' }); }}><Sun large />{states.length > 0 && <i className="emw-tree-crack" data-left={states.includes('open') || undefined} aria-hidden="true" />}<span><b>{data.articles}</b>份材料</span></button>
    <div className="emw-origin-title"><DriveChip own={data.own} /><h2>{data.title}</h2></div>
    <div className="emw-origin-links nodrag">
      <button type="button" data-testid="origin-details" aria-expanded={!!selected} onClick={event => { event.stopPropagation(); patch({ selected: selected ? undefined : ORIGIN }); }}><FileText size={14} aria-hidden />查看详情</button>
      {data.own && <button type="button" onClick={event => { event.stopPropagation(); patch({ view: 'discussion', selected: undefined }); }}><MessagesSquare size={14} aria-hidden />回到讨论</button>}
    </div>
    <Dock type="source" side={Position.Bottom} />
  </div>;
});

/**
 * 行星的亮面朝着核。挪动以后跟着变，粗到十五度一档，拖着走的时候不会一直重画。
 */
function useLit(id: string) {
  return useStore(s => {
    const me = s.nodeLookup.get(id)?.internals.positionAbsolute, node = s.nodeLookup.get(ORIGIN), sun = node?.internals.positionAbsolute;
    return me && sun ? Math.round(Math.atan2(sun.y + 74 - me.y, sun.x + 215 - me.x - 50) / Math.PI * 12) / 12 * Math.PI : undefined;
  });
}
type DirectionData = { direction: Direction; tones: string[]; /** 在正展开的那一支上 */ onPath: boolean };
/** 卡片的上沿：线从这里接进来，小行星就在旁边 */
const TOP = { left: 31, top: 0 };
/**
 * 每一层都是同一种整卡：左上一颗小行星表示属于哪一支，标题旁写它是哪一边（支撑、发散、扩张）或回答上一级哪个问题（拆步骤、补证据、找反例）。
 * 下面是依据、价值难度、要先弄清的事；追问出来的问题直接贴在卡底下，就地处理
 */
const DirectionNode = memo(function DirectionNode({ id, data, selected }: NodeProps & { data: DirectionData }) {
  const lit = useLit(id);
  const session = useSession();
  const busy = useWorkbench(s => s.busy), { grow, patch, keep } = useWorkbench.getState();
  const { direction: d, tones, onPath } = data;
  const run = growingRun(session), mine = run?.nodeId === d.id;
  const kids = kidsOf(session, d.id).length, tried = triedOf(session, d.id), failed = tried?.find(r => r.held === false);
  const explore = !kids && session.canEdit && <button type="button" className="nodrag" data-tour-id="emergence-explore-btn" disabled={busy || Boolean(run)} onClick={event => {
    event.stopPropagation();
    if (useWorkbench.getState().selected && !selected) patch({ selected: d.id, reading: undefined });
    void grow({ kind: 'explore', nodeId: d.id });
  }} aria-label={`继续探索：${d.title}`}>{mine ? <MapSpinner size={13} /> : <Compass size={14} aria-hidden />}{mine ? '探索中' : '继续探索'}</button>;
  return <article className="emw-dir" data-planet={planetOf(session, d)} data-kind={d.kind} data-selected={selected || undefined} data-path={onPath || undefined} data-testid="direction-card" data-id={d.id}>
    <Dock type="target" side={Position.Top} style={TOP} />
    <ProbeFx id={d.id} /><Asking id={d.id} />
    <header className="emw-dir-head">
      <span className="emw-face"><DirectionFace session={session} direction={d} lit={lit} size={28} /><Cracks states={cracksOf(session, d.id)} /></span>
      <span className="emw-dir-tag">{d.kind ? <KindLabel session={session} direction={d} /> : d.stance ? <small className="emw-stance" data-testid="stance" data-stance={d.stance} title={STANCE_REGISTRY[d.stance].hint}>{STANCE_REGISTRY[d.stance].label}</small>
        : d.role ? <small className="emw-stance" data-testid="role" data-role={d.role} title={ROLE_REGISTRY[d.role].hint}>{ROLE_REGISTRY[d.role].label}</small> : null}</span>
      {session.canEdit && <button type="button" className="emw-keep nodrag" data-testid="keep" aria-pressed={Boolean(d.kept)} aria-label={d.kept ? `「${d.title}」在好想法袋子里，点一下拿出来` : `把「${d.title}」收进好想法袋子`} title={d.kept ? '在好想法袋子里，点一下拿出来' : '收进好想法袋子，以后挑几个一起出方案'}
        onClick={event => { event.stopPropagation(); if (!d.kept) flyToBag(event.currentTarget); void keep(d.id, !d.kept); }}><ShoppingBag size={16} aria-hidden fill={d.kept ? 'currentColor' : 'none'} fillOpacity={.22} /></button>}
    </header>
    <h3>{d.title}</h3><p>{d.description}</p>
    {tried ? <p className="emw-need" data-held={!failed}>{failed ? <TriangleAlert size={13} aria-hidden /> : <Check size={13} aria-hidden />}<span><b>{failed ? '试过，有问题' : '试过，没问题'}</b>{failed ? foundOf(failed) ?? failed.ask : `${tried.length} 件事都试过了`}</span></p>
      : d.unknown && <p className="emw-need"><TriangleAlert size={13} aria-hidden /><span><b>{d.kind ? '要先成立' : '要先弄清'}</b>{d.unknown}</span></p>}
    <div className="emw-scores"><Score label="价值" value={d.value} /><Score label="难度" value={d.difficulty} />{d.refs.length > 0 && <span className="emw-dots" title={`${d.refs.length} 段依据`}>{tones.map(t => <i key={t} style={{ background: t }} />)}<em>{d.refs.length} 段</em></span>}</div>
    {(session.canEdit || kids > 0) && <footer>
      {session.canEdit && <button type="button" className="nodrag" data-testid="add-note" onClick={event => { event.stopPropagation(); patch({ selected: d.id }); toComposer('note-text'); }}><PencilLine size={14} aria-hidden />{d.notes.length ? `带着 ${d.notes.length} 句` : '说一句'}</button>}
      {kids > 0 ? <span className="emw-down" data-testid="kid-count">往下 {kids} 条</span> : explore}
    </footer>}
    <CrackStrip id={d.id} />
    <Dock id="l" type="source" side={Position.Left} style={{ top: 104 }} /><Dock id="r" type="source" side={Position.Right} style={{ top: 104 }} />
    <Dock id="c" type="source" side={Position.Bottom} /><Dock id="b" type="source" side={Position.Bottom} style={spine} />
  </article>;
});

/* 正在追问时卡上头那个在动的标记，一类一种 */
const WAITING: Record<EmergenceLensKind, JSX.Element> = {
  break: <svg viewBox="0 0 40 40"><circle cx="18" cy="24" r="13" fill="var(--emw-ink)" /><circle cx="13" cy="19" r="3.5" fill="var(--emw-paper)" opacity=".35" /><path d="M24 12 Q28 6 33 6" fill="none" stroke="var(--emw-paper)" strokeWidth="2.2" strokeLinecap="round" /><circle className="emw-fuse" cx="33" cy="6" r="3.5" fill="var(--emw-blast-core)" /></svg>,
  push: <svg viewBox="0 0 64 20"><path d="M6 10h52" stroke="var(--kind)" strokeWidth="2" opacity=".5" />{[6, 23, 41, 58].map((x, i) => <circle key={x} className="emw-tick" style={{ animationDelay: `${i * .25}s` }} cx={x} cy="10" r="5" fill="var(--kind)" />)}</svg>,
  attack: <svg viewBox="0 0 48 24"><g className="emw-draw-back"><path d="M2 12h34" stroke="var(--kind)" strokeWidth="3" strokeLinecap="round" /><path d="M34 5l12 7-12 7Z" fill="var(--kind)" /></g></svg>,
  guard: <svg viewBox="0 0 36 40"><path className="emw-pulse" d="M18 3l14 6v10c0 9-6 15-14 18C10 34 4 28 4 19V9Z" fill="var(--kind)" /></svg>,
  weigh: <svg viewBox="0 0 56 40"><path d="M28 12v24M18 36h20" stroke="var(--kind)" strokeWidth="2.5" strokeLinecap="round" /><g className="emw-beam"><path d="M6 12h44" stroke="var(--kind)" strokeWidth="2.5" strokeLinecap="round" /><path d="M6 12l-5 10h10ZM50 12l-5 10h10Z" fill="var(--kind)" /></g></svg>,
};
/* 问出问题的那一下打在卡上的样子：崩是炸开、推是时间轴走到红点、攻是一支箭、守是描一圈金边、算是天平一沉 */
const SHARDS = [[-70, -30], [-40, -76], [10, -88], [56, -54], [70, 10], [-60, 34], [30, 44]];
const HIT: Record<EmergenceLensKind, JSX.Element> = {
  break: <><span className="emw-flash" /><span className="emw-wave" /><span className="emw-boom" />{SHARDS.map(([dx, dy], i) => <span key={i} className="emw-shard" style={{ '--dx': `${dx}px`, '--dy': `${dy}px` } as CSSProperties} />)}</>,
  push: <svg className="emw-hit-line" viewBox="0 0 300 20" preserveAspectRatio="none"><path d="M6 10H294" stroke="var(--kind)" strokeWidth="2" pathLength={1} vectorEffect="non-scaling-stroke" />{[6, 102, 198, 294].map((x, i) => <circle key={x} style={{ animationDelay: `${i * .22}s` }} cx={x} cy="10" r="6" fill={i === 3 ? 'var(--emw-kind-attack)' : 'var(--kind)'} />)}</svg>,
  attack: <svg className="emw-hit-arrow" viewBox="0 0 110 30"><g><path d="M0 15h90" stroke="var(--kind)" strokeWidth="3" strokeLinecap="round" /><path d="M88 6l16 9-16 9Z" fill="var(--kind)" /></g><path className="emw-hit-crack" d="M104 15l9-7 6 12 9-5" stroke="var(--kind)" strokeWidth="2.5" fill="none" pathLength={1} /></svg>,
  guard: <><svg className="emw-hit-ring" viewBox="0 0 100 100" preserveAspectRatio="none"><rect x="1" y="1" width="98" height="98" rx="9" fill="none" stroke="var(--kind)" strokeWidth="2" pathLength={1} vectorEffect="non-scaling-stroke" /></svg><svg className="emw-hit-seal" viewBox="0 0 36 40"><path d="M18 3l14 6v10c0 9-6 15-14 18C10 34 4 28 4 19V9Z" fill="var(--kind)" /></svg></>,
  weigh: <svg className="emw-hit-scale" viewBox="0 0 56 40"><path d="M28 12v24M18 36h20" stroke="var(--kind)" strokeWidth="2.5" strokeLinecap="round" /><g className="emw-beam"><path d="M6 12h44" stroke="var(--kind)" strokeWidth="2.5" strokeLinecap="round" /><path d="M6 12l-5 10h10ZM50 12l-5 10h10Z" fill="var(--kind)" /></g></svg>,
};

/** 推演时卡上头是这一类的标记在动；问出问题的那一下按这一类打在卡上，「补上」的那一下描一圈金边。五类共用这一套，新的论点归了类就有动效 */
function ProbeFx({ id }: { id: string }) {
  const session = useSession(), run = probingRun(session), lenses = useWorkbench(s => s.lenses), still = useStill();
  const waiting = run?.nodeId === id ? kindOf(lenses?.find(l => l.id === run.lensId) ?? lenses?.find(l => l.deck === run.deck)) : undefined;
  const mine = session.probes.filter(p => p.nodeId === id), open = mine.filter(p => p.state === 'open'), firm = mine.filter(p => p.state === 'firm').length;
  const newest = open.length ? kindOf(open[open.length - 1].lens) : undefined;
  const [hit, setHit] = useState<{ n: number; kind: EmergenceLensKind }>();
  const was = useRef({ open: open.length, firm });
  useEffect(() => {
    const before = was.current;
    was.current = { open: open.length, firm };
    const kind = open.length > before.open ? newest : firm > before.firm ? 'guard' : undefined;
    if (!kind || still) return;
    setHit(h => ({ n: (h?.n ?? 0) + 1, kind }));
    const card = document.querySelector<HTMLElement>(`.emw-dir[data-id="${id}"]`);
    card?.removeAttribute('data-hit'); void card?.offsetWidth; card?.setAttribute('data-hit', kind);
  }, [open.length, firm, newest, id, still]);
  return <>
    {waiting && <span className="emw-probing" data-still={still || undefined} data-kind-tone={waiting} data-testid="probe-waiting" data-kind={waiting} aria-hidden="true">{WAITING[waiting]}</span>}
    {hit && <span key={hit.n} className="emw-hit" data-kind-tone={hit.kind} data-kind={hit.kind} aria-hidden="true">{HIT[hit.kind]}</span>}
  </>;
}

/**
 * 追问出来还没处理的，就贴在被问的卡底下。从上到下：哪一类推演问出来的、问题本身（这一类的颜色）、
 * 建议怎么补（普通字），最下面一排才是按钮，长得都像按钮
 */
function CrackStrip({ id }: { id: string }) {
  const session = useSession(), { settle, patch } = useWorkbench.getState();
  const open = session.probes.filter(p => p.nodeId === id && p.state === 'open');
  if (!open.length) return null;
  const p = open[open.length - 1], kind = kindOf(p.lens);
  return <section className="emw-crack nodrag" data-testid="crack" data-kind-tone={kind} data-kind={kind} onClick={event => event.stopPropagation()}>
    <small className="emw-crack-tag" data-testid="crack-kind" title={PROBE_KINDS[kind].does}><i aria-hidden />{kindLabel(kind)} · {p.lens.title}{open.length > 1 && `（还有 ${open.length - 1} 处）`}</small>
    <p className="emw-crack-title">{p.title}</p>
    {p.fix && <p className="emw-crack-fix"><span>建议补上</span>{p.fix}</p>}
    <div className="emw-crack-acts">
      {session.canEdit && p.fix && <button type="button" className="emw-pill" data-tone="main" data-testid="crack-firm" title={`以后这条方向一直带着这句：${p.fix}`} onClick={() => void settle(p.id, 'firm')}><ShieldCheck size={13} aria-hidden />补上</button>}
      {session.canEdit && <button type="button" className="emw-pill" data-testid="crack-grow" title="把这个问题拆成一条新方向，往下单独想" onClick={() => void settle(p.id, 'grow')}><CornerDownRight size={13} aria-hidden />拆出来单独想</button>}
      {session.canEdit && <button type="button" className="emw-pill" data-tone="quiet" data-testid="crack-drop" onClick={() => void settle(p.id, 'drop')}>不算问题</button>}
      <button type="button" className="emw-crack-more" onClick={() => patch({ selected: id })}>看推演过程</button>
    </div>
  </section>;
}

/** 收进袋子：卡的影子缩成一个点，飞进顶部的袋子 */
function flyToBag(from: HTMLElement) {
  const bag = document.querySelector('[data-testid=bag]'), card = from.closest('.emw-dir');
  if (!bag || !card || isStill()) return;
  const a = card.getBoundingClientRect(), b = bag.getBoundingClientRect(), ghost = document.createElement('div');
  ghost.className = 'emw-fly';
  Object.assign(ghost.style, { left: `${a.left}px`, top: `${a.top}px`, width: `${a.width}px`, height: `${Math.min(a.height, 160)}px` });
  document.body.appendChild(ghost);
  const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + Math.min(a.height, 160) / 2);
  ghost.animate([{ transform: 'translate(0,0) scale(1)', opacity: .9, borderRadius: '20px' }, { transform: `translate(${dx}px,${dy}px) scale(.06)`, opacity: .3, borderRadius: '999px' }], { duration: 620, easing: 'cubic-bezier(.5,0,.2,1)' }).onfinish = () => {
    ghost.remove(); bag.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 300 });
  };
}

/** 组合、设想从哪几条来：线只连最近的一条，其余的写在这里，悬浮看名字 */
function KindLabel({ session, direction: d }: { session: Session; direction: Direction }) {
  const from = parentsOf(session, d);
  const verb = d.kind === 'combo' ? '接自' : '想自';
  return <small className="emw-kind" data-testid="kind-label" title={from.length ? `${verb}${from.map(p => `「${p.title}」`).join('、')}` : undefined}>
    {d.kind === 'combo' ? '组合' : '设想'}{from.length > 1 && ` · ${verb} ${from.length} 条`}</small>;
}

/** 正在写的这一条：先占好完整的位置，字一个个出来，别的卡不动 */
const GhostNode = memo(function GhostNode({ data }: NodeProps & { data: { direction: Direction; run: EmergenceRun } }) {
  const { direction: d, run } = data;
  return <div className="emw-dir emw-ghost" data-kind={d.kind} data-testid="growing">
    <Dock type="target" side={Position.Top} style={TOP} />
    <header className="emw-dir-head"><span className="emw-face"><DreamFace size={28} /></span><small className="emw-ghost-run" role="status"><MapSpinner size={12} />正在想第 {Math.min(run.expected, run.landed + 1)} 条，共 {run.expected} 条</small></header>
    <h3>{d.title || '正在对照材料'}</h3><p>{d.description || run.thinkingTail || '\u00a0'}</p>
  </div>;
});

/** 原点到方向：几份材料就有几股线 */
function StrandEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps) {
  const tones = data!.tones as string[];
  return <>{tones.map((color, i) => {
    const off = (i - (tones.length - 1) / 2) * 4;
    const [path] = getBezierPath({ sourceX: sourceX + off, sourceY, targetX: targetX + off, targetY, sourcePosition, targetPosition });
    return <path key={color} d={path} pathLength={1} className="emw-strand" style={{ stroke: color }} />;
  })}</>;
}
/** 列里的枝：沿左边的主干往下，到了拐进去 */
function TwigEdge({ sourceX: x, sourceY: y, targetX: tx, targetY: ty, data }: EdgeProps) {
  const r = Math.min(12, Math.max(0, ty - y), Math.abs(tx - x));
  return <path d={`M${x} ${y}V${ty - r}Q${x} ${ty} ${x + r} ${ty}H${tx}`} className="emw-strand emw-twig" pathLength={1} style={{ stroke: data!.color as string }} />;
}
/** 两个方向从侧面伸过来，接成一个组合；设想用虚线 */
function JoinEdge({ sourceX: x, sourceY: y, targetX: tx, targetY: ty, data }: EdgeProps) {
  return <path d={`M${x} ${y}C${x + (tx - x) * 0.72} ${y} ${tx} ${y + (ty - y) * 0.2} ${tx} ${ty}`} {...(data!.dashed ? { className: 'emw-strand emw-dashed' } : { className: 'emw-strand', pathLength: 1, style: { stroke: data!.color as string } })} />;
}
/** 上一级到下一层：从卡片底边正中落下来，弯进下一张的行星 */
function BranchEdge({ sourceX, sourceY, targetX, targetY, data }: EdgeProps) {
  const { out, into } = data as Pick<Box, 'out' | 'into'>;
  const path = `M${sourceX} ${sourceY}` + branchCurve({ x: sourceX, y: sourceY }, { x: targetX, y: targetY }, out, into);
  const delay = data?.delay as number | undefined;
  return <path d={path} className="emw-strand" pathLength={1} style={{ stroke: data!.color as string, animationDelay: delay == null ? undefined : (475 + delay) + 'ms' }} />;
}
const nodeTypes = { origin: OriginNode, slot: SlotNode, emergence: DirectionNode, shelf: ShelfNode, ghost: GhostNode };
const edgeTypes = { strand: StrandEdge, twig: TwigEdge, join: JoinEdge, branch: BranchEdge };

const tonesOf = (s: Session, refs: EmergenceRef[]) => { const all = [...new Set(refs.map(r => toneVar(s, r.materialId)))]; return all.length ? all : ['var(--border-default)']; };
const planetVar = (s: Session, d: Direction) => `var(--emw-planet-${planetOf(s, d)})`;

/** 画布顶上一排：能往哪长、哪里还要处理、怎么展开、袋子里攒了几个 */
function MapBar({ depth, overview, toggle, onJump }: { depth: number; overview: boolean; toggle?: () => void; onJump: (id: string) => void }) {
  const session = useSession();
  const waiting = useWorkbench(state => state.busy), bagOpen = useWorkbench(state => state.bagOpen);
  const { grow, patch } = useWorkbench.getState();
  const combos = session.directions.filter(d => d.kind === 'combo').length, dreams = session.directions.filter(d => d.kind === 'dream').length;
  const pairs = openPairs(session).length, run = growingRun(session), busy = waiting || Boolean(run), own = session.canEdit;
  const targets = new Set(session.directions.map(d => d.id));
  const originId = session.origin?.id;
  if (originId) targets.add(originId);
  const open = session.probes.filter(p => p.state === 'open' && targets.has(p.nodeId));
  const kept = session.directions.filter(d => d.kept).length;
  const [dreaming, setDreaming] = useState(false);
  return <aside className="emw-tree emw-mapbar" aria-label="这棵树" data-testid="tree-card" data-survey={overview || undefined}>
    {own && <button type="button" data-testid="mix-combo" disabled={busy || !pairs} title={pairs ? '相邻的方向两两接成一件新的事' : combos ? `相邻的都接过了，已有 ${combos} 个组合` : '至少要两个方向'}
      onClick={() => void grow({ kind: 'combine' })}>{run?.kind === 'combine' ? <MapSpinner size={13} /> : <Shuffle size={14} aria-hidden />}{combos ? '把新方向也接起来' : '把方向接起来'}</button>}
    {own && <button type="button" data-testid="mix-dream" disabled={busy} title={dreams ? `已有 ${dreams} 个设想，再想一个` : '先不管现在能不能做到'}
      onClick={() => setDreaming(true)}>{run?.kind === 'dream' ? <MapSpinner size={13} /> : <Sparkles size={14} aria-hidden />}放开了想</button>}
    {open.length > 0 && <button type="button" className="emw-todo" data-testid="todo" title="追问出来、还没处理的问题。点一下跳到那张卡" onClick={() => onJump(open[0].nodeId === originId ? ORIGIN : open[0].nodeId)}><i aria-hidden />待处理 {open.length}</button>}
    <span className="emw-mapbar-gap" />
    {toggle && <button type="button" data-testid="overview" className="emw-survey" aria-pressed={overview}
      title={overview ? '回到刚才的位置和缩放比例' : '查看全图，包含已收起的方向'} onClick={toggle}>
      {overview ? <LocateFixed size={16} aria-hidden /> : <Orbit size={16} aria-hidden />}
      {overview ? depth ? `回到第 ${depth} 层` : '回到画布' : '看全局'}
    </button>}
    {dreaming && <DreamAsk onClose={() => setDreaming(false)} />}
    <button type="button" className="emw-bag-btn" data-testid="bag" aria-expanded={bagOpen} data-count={kept} onClick={() => patch({ bagOpen: !bagOpen })}><ShoppingBag size={15} aria-hidden />好想法<b>{kept}</b></button>
  </aside>;
}

/** 好想法袋子：收进来的几条，挑一条出方案，或挑几条接成一件 */
function Bag({ onJump }: { onJump: (id: string) => void }) {
  const session = useSession(), open = useOpenWork();
  const waiting = useWorkbench(state => state.busy), { patch, keep, make, grow } = useWorkbench.getState();
  const kept = session.directions.filter(d => d.kept);
  const [picked, setPicked] = useState<string[]>([]);
  const chosen = picked.filter(id => kept.some(d => d.id === id)), busy = waiting || Boolean(runningOf(session));
  const plan = async () => { const work = session.works.find(w => w.nodeId === chosen[0] && w.kind === 'plan') ?? await make(chosen[0], 'plan'); if (work) { patch({ bagOpen: false }); void open(work); } };
  const join = async () => {
    if (await grow({ kind: 'combine', nodeIds: chosen })) {
      setPicked([]);
      patch({ bagOpen: false });
    }
  };
  return <section className="emw-bag" data-testid="bag-panel" aria-label="好想法">
    <header><h2>好想法 · {kept.length}</h2><button type="button" aria-label="收起" onClick={() => patch({ bagOpen: false })}><X size={15} /></button></header>
    {kept.length ? <ul>{kept.map(d => { const on = chosen.includes(d.id); return <li key={d.id} data-planet={planetOf(session, d)}>
      <button type="button" className="emw-bag-pick" aria-pressed={on} data-testid="bag-item" onClick={() => setPicked(on ? chosen.filter(x => x !== d.id) : [...chosen, d.id])}><span className="emw-check" aria-hidden>{on && <Check size={12} />}</span><DirectionFace session={session} direction={d} size={22} /><span><b>{d.title}</b><small>{d.description}</small></span></button>
      <button type="button" className="emw-bag-go" title="跳到这张卡" aria-label={`跳到：${d.title}`} onClick={() => onJump(d.id)}><CornerDownRight size={13} aria-hidden /></button>
      {session.canEdit && <button type="button" className="emw-bag-go" title="拿出袋子" aria-label={`拿出袋子：${d.title}`} onClick={() => void keep(d.id, false)}><X size={13} /></button>}
    </li>; })}</ul>
      : <p className="emw-bag-empty">卡片底下点「收进袋子」，把觉得好的方向攒在这里。攒够了挑一条出方案，或者挑几条接成一件新的事。</p>}
    {kept.length > 0 && session.canEdit && <footer>
      <small>{chosen.length ? `挑了 ${chosen.length} 条` : '先勾选要用的'}</small>
      <Button variant="secondary" size="sm" data-testid="bag-join" disabled={busy || chosen.length < 2 || chosen.length > 6} title="挑的几条接成一件新的事，长在画布上" onClick={() => void join()}><Shuffle size={14} />接成一件</Button>
      <Button variant="primary" size="sm" data-testid="bag-plan" disabled={busy || chosen.length !== 1} title={chosen.length > 1 ? '方案一次只能出一条。几条要合起来，先「接成一件」，再给接出来的那条出方案' : '给这一条写一份可以照着做的方案'} onClick={() => void plan()}><FileText size={14} />出方案</Button>
    </footer>}
  </section>;
}

/** 左上那排占多高，树要避开它 */
const cardSize = () => { const el = document.querySelector('.emw-tree'); return { width: 0, height: el ? el.clientHeight + 8 : 0 }; };

/** 给新长出来的让位时，已有的卡滑过去，线跟着走；新卡直接落在自己的位置 */
function useGlide(target: Map<string, Box>, arriving: boolean) {
  const [shown, setShown] = useState(target);
  const last = useRef(target);
  useEffect(() => {
    const from = last.current, start = performance.now();
    const still = arriving || isStill() || ![...target].some(([id, b]) => { const a = from.get(id); return a && Math.abs(a.x - b.x) + Math.abs(a.y - b.y) > 1; });
    let frame = 0;
    const step = () => {
      const t = still ? 1 : Math.min(1, (performance.now() - start) / 380), k = 1 - (1 - t) ** 3;
      const next = t === 1 ? target : new Map([...target].map(([id, b]) => { const a = from.get(id); return [id, a ? { ...b, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k } : b]; }));
      last.current = next; setShown(next);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(frame);
  }, [target, arriving]);
  const startAt = (positions: ReadonlyMap<string, { x: number; y: number }>) => {
    const from = new Map(last.current);
    for (const [id, at] of positions) if (from.has(id)) from.set(id, { ...from.get(id)!, ...at });
    last.current = from;
    setShown(from);
  };
  return { shown, startAt };
}

function readOrder(key: string | undefined): string[] {
  if (!key) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(value) && value.every(id => typeof id === 'string')) return value;
  } catch { /* 本机不允许存储时沿用原顺序 */ }
  return [];
}

type CanvasCapture = { nodes: ReadonlySet<string>; branch?: string; onFramed: () => void };
type MapProps = { session: Session; narrow?: boolean; capture?: CanvasCapture; preparing?: boolean; arriving?: boolean; trailSlot?: HTMLElement | null };
const travel = (ms: number) => ({ duration: isStill() ? 0 : ms, interpolate: 'linear' as const, ease: (t: number) => t*t*t*(10 + t*(6*t - 15)) });

function CaptureFrame({ ready }: { ready: () => void }) {
  const flow = useReactFlow();
  const measured = useNodesInitialized();
  const width = useStore(state => state.width), height = useStore(state => state.height);
  useEffect(() => {
    if (!measured || !width || !height) return;
    let cancelled = false, frame = 0;
    frame = requestAnimationFrame(() => {
      const bounds = flow.getNodesBounds(flow.getNodes().map(node => node.id));
      const view = getViewportForBounds(bounds, width, height, .01, 1.1, { top: '28px', bottom: '22px', left: '18px', right: '18px' });
      void flow.setViewport(view).then(() => {
        if (!cancelled) frame = requestAnimationFrame(ready);
      });
    });
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [flow, height, measured, ready, width]);
  return null;
}

function MapInner({ session, narrow = false, capture, orderKey, preparing, arriving = false, trailSlot }: MapProps & { orderKey?: string }) {
  const measuring = useRef(preparing);
  measuring.current = preparing;
  const lit = useWorkbench(s => s.lit), selected = useWorkbench(s => s.selected), patch = useWorkbench(s => s.patch);
  const armed = useWorkbench(s => s.armed), probe = useWorkbench(s => s.probe);
  const expandAll = useWorkbench(s => s.expandAll), bagOpen = useWorkbench(s => s.bagOpen);
  const flow = useReactFlow();
  const [sizes, setSizes] = useState<ReadonlyMap<string, { width: number; height: number }>>(new Map());
  /* 拖动是自由摆放，整理后只保存此账号在此画布上的顺序，不写入业务树。 */
  const [order, setOrder] = useState(() => readOrder(orderKey));
  const [moved, setMoved] = useState<ReadonlyMap<string, { x: number; y: number }>>(new Map());

  const picked = session.directions.find(d => d.id === selected);
  const growing = growingRun(session);
  /* 占位卡的内容随着写随时在变，排版只看它挂在哪 */
  const plan = useBranchPlan(capture ? undefined : growing, session.directions);
  const still = useStill();
  const draft = growing && growing.kind !== 'explore' ? growingAt(session) : undefined;
  const spot = draft ? `${draft.id}|${draft.parentId}|${draft.parents?.join()}` : '';
  const latestDraft = useRef(draft); latestDraft.current = draft;
  const ghost = useMemo(() => spot ? latestDraft.current : undefined, [spot]);

  const { directions, works } = session;
  const width = useStore(state => state.width), height = useStore(state => state.height);
  const dense = works.length > 0 || directions.some(d => d.parentId !== ORIGIN);
  // 往下追问不会改变首排。插入组合、设想后不能再按三卡宽度取景。
  const primaryIds = useMemo(() => {
    const row = directions.filter(inBand);
    return row.length === 3 && row.every(d => d.parentId === ORIGIN) ? row.map(d => d.id) : undefined;
  }, [directions]);
  /* 展开哪一支：点到哪条就是哪条，正在往下想的那条先展开，都没有就停在最近拆出来的那一层。关掉右侧也不收起 */
  const [chosen, setChosen] = useState(picked?.id);
  const [survey, setSurvey] = useState<{ view: Viewport; width: number; height: number; selected?: string }>();
  const deep = useMemo(() => directions.some(d => !inBand(d)), [directions]);
  const chart = useMemo(() => survey && constellation({ directions, works: [] }, order, width, height), [survey, directions, order, width, height]);
  const [leavingChart, setLeavingChart] = useState<typeof chart>();
  const drawing = chart ?? (still ? undefined : leavingChart);
  useEffect(() => {
    if (chart || still) { setLeavingChart(chart); return; }
    if (!leavingChart) return;
    const timer = setTimeout(() => setLeavingChart(undefined), 360);
    return () => clearTimeout(timer);
  }, [chart, still, leavingChart]);
  const exploring = growing?.kind === 'explore' ? growing.nodeId : undefined;
  // 刷新生成结果时，右侧可能还在读上一级，不能让它收起刚展开的分支。
  useEffect(() => { if (selected && selected !== ORIGIN) setChosen(selected); }, [selected]);
  useEffect(() => { if (exploring) setChosen(exploring); }, [exploring]);
  const open = capture ? capture.branch : exploring ?? chosen ?? latestOpen(session);
  const light = useMemo(() => branchLight({ directions }, exploring ?? (selected === ORIGIN ? undefined : chosen)), [directions, exploring, selected, chosen]);
  const focused = !capture && !armed && !lit && (deep || !!exploring) && light.path.length > 0;
  const target = useMemo(() => layoutTree({ directions, works, branch: plan }, ghost, id => sizes.get(id)?.height, open, expandAll, order), [plan, directions, works, ghost, sizes, open, expandAll, order]);
  const { shown: glide, startAt } = useGlide(target, arriving);
  const riding = useRef(arriving);
  riding.current = arriving;
  const { nodes, edges, boxes } = useMemo(() => {
    const boxes = capture ? target : new Map([...target].map(([id, b]) => [id, glide.get(id) ?? b]));
    /* 正在看某一段原文：没用到它的暗下去，通向它们的线也暗 */
    const dark = new Set(lit ? session.directions.filter(x => !lit.includes(x.id)).flatMap(x => [x.id, shelfOf(x.id)]) : []);
    const base = (id: string) => {
      const box = boxes.get(id) ?? { x: 0, y: 0, w: LANE };
      const subdued = focused && id !== ghost?.id && !light.visible.has(id);
      const className = dark.has(id) ? 'emw-enter emw-dim' : subdued ? 'emw-enter emw-aside' : 'emw-enter';
      return { id, position: moved.get(id) ?? { x: box.x, y: box.y }, measured: sizes.get(id), className, style: { width: box.w } };
    };
    const nodes: Node[] = [{ ...base('origin'), type: 'origin', ariaLabel: `目标：${session.origin!.title}`, data: { title: session.origin!.title, articles: session.materials.length, own: session.canEdit }, selected: selected === 'origin' }];
    const edges: Edge[] = [];
    const arrivals = new Map(!plan || still ? [] : kidsOf(session, plan.parent, plan.id)
      .filter(d => !plan.known.has(d.id)).map((d, i) => [d.id, i * 110]));
    const link = (d: Direction) => {
      /* 组合和设想从两条的侧面接过来；没展开的那几条不在画布上，线也不画 */
      /* 组合和设想只从离它最近的那一条接过来，其余几条写在卡上：一排卡之间拉几条线，必然从别的卡后面穿过去 */
      if (d.kind) {
        const at = boxes.get(d.id), p = at && nearestParent(session, d, id => boxes.get(id)?.x, at.x);
        return p && edges.push({ id: `${p.id}>${d.id}`, source: p.id, sourceHandle: boxes.get(p.id)!.x > at.x ? 'l' : 'r', target: d.id, type: 'join', data: { color: planetVar(session, p), dashed: d.kind === 'dream' } });
      }
      if (d.parentId === ORIGIN) return edges.push({ id: `origin>${d.id}`, source: 'origin', target: d.id, type: 'strand', data: { tones: tonesOf(session, d.refs) } });
      const parent = session.directions.find(x => x.id === d.parentId)!;
      /* 上一级下面挂着作品，线从作品架底下出来，不从架子上穿过去 */
      const shelf = boxes.has(shelfOf(parent.id));
      return edges.push({ id: `${parent.id}>${d.id}`, source: shelf ? shelfOf(parent.id) : parent.id, ...(shelf ? {} : { sourceHandle: 'c' }), target: d.id, type: 'branch',
        data: { color: planetVar(session, parent), delay: arrivals.get(d.id), ...branchTurns(boxes, moved, parent.id, d.id) } });
    };
    const path = capture ? new Set(pathTo(session, open)) : light.route;
    for (const d of session.directions) {
      if (!target.has(d.id)) continue;
      const node = base(d.id), delay = arrivals.get(d.id);
      if (d.id === plan?.parent && !still) node.className += ' emw-branch-source';
      nodes.push({ ...node, type: 'emergence', ariaLabel: d.title, selected: selected === d.id,
        ...(delay != null && { className: node.className + ' emw-branch-born', style: { ...node.style, '--wait': `${delay}ms` } as CSSProperties }),
        data: { direction: d, tones: tonesOf(session, d.refs), onPath: path.has(d.id) } satisfies DirectionData });
      link(d);
    }
    for (const d of session.directions) {
      const mine = session.works.filter(w => w.nodeId === d.id), id = shelfOf(d.id);
      if (!mine.length || !target.has(id)) continue;
      nodes.push({ ...base(id), type: 'shelf', selectable: false, data: { works: mine, description: d.description } });
      edges.push({ id: `${d.id}>${id}`, source: d.id, sourceHandle: 'b', target: id, type: 'twig', data: { color: planetVar(session, d) } });
    }
    if (ghost && growing && target.has(ghost.id)) {
      nodes.push({ ...base(ghost.id), id: ghost.id, type: 'ghost', draggable: false, selectable: false, data: { direction: draft ?? ghost, run: growing } });
      link(ghost);
    }
    if (growing?.kind !== 'root' && session.canEdit) nodes.push({ ...base('slot'), type: 'slot', draggable: false, selectable: false, data: {} });
    if (capture) return {
      boxes,
      nodes: nodes.filter(n => capture.nodes.has(n.id)),
      edges: edges.filter(e => capture.nodes.has(e.source) && capture.nodes.has(e.target)),
    };
    return { boxes, nodes, edges: edges.map(e => {
      if (dark.has(e.target)) return { ...e, className: 'emw-dim' };
      if (!focused || e.target === ghost?.id) return e;
      return { ...e, className: path.has(e.target) ? 'emw-route' : light.visible.has(e.target) ? '' : 'emw-aside' };
    }) };
  }, [plan, still, lit, session, selected, ghost, draft, growing, sizes, moved, target, glide, open, capture, focused, light]);

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    const measured = changes.filter(c => c.type === 'dimensions' && c.dimensions), dragged = changes.filter(c => c.type === 'position' && c.position);
    if (measured.length) setSizes(old => { const next = new Map(old); for (const c of measured) if (c.type === 'dimensions' && c.dimensions) next.set(c.id, c.dimensions); return next; });
    if (dragged.length) setMoved(old => { const next = new Map(old); for (const c of dragged) if (c.type === 'position' && c.position) next.set(c.id, c.position); return next; });
  }, []);

  /* 只在开场或作品变化时取景。追加方向由本轮生成跟随，落卡后不能再跳回旧选区。 */
  const scene = `${works.length}|${sizes.size > 0}`;
  const store = useStoreApi();
  /* 卡刚露出来时 React Flow 先量好、记下连接点，我们的尺寸要等下一次更新才跟上。这期间滑动动画每帧都在重建卡片，
     它若收到一张不带尺寸的卡，会当成没量过、把刚记下的连接点丢掉；卡的大小之后不再变，它也不会再量，连向这张卡的线就一直不画。
     所以每次交给它新卡之后检查一遍：有尺寸却没有连接点的，请它重新量 */
  const remeasure = useUpdateNodeInternals();
  useEffect(() => {
    const { nodeLookup } = store.getState();
    const lost = nodes.filter(n => { const known = nodeLookup.get(n.id); return known && !known.hidden && known.measured?.width && !known.internals.handleBounds; }).map(n => n.id);
    if (lost.length) remeasure(lost);
  }, [nodes, store, remeasure]);
  /* 关掉右侧以后，镜头还留在刚才看的那一条附近 */
  const seen = useRef(selected); if (selected) seen.current = selected;
  const focus = growing && session.directions.some(d => d.id === growing.nodeId) ? growing.nodeId : ghost?.id ?? selected ?? seen.current;
  const latest = useRef({ target, sizes, focus, dense, picked: selected, directions, primaryIds });
  latest.current = { target, sizes, focus, dense, picked: selected, directions, primaryIds };
  const held = useRef(moved); held.current = moved;
  /* 卡片与新生成的整排共用实际可见范围。 */
  const viewRoom = useCallback((primary = false) => {
    const { width, height } = store.getState(), map = document.querySelector('[data-testid=direction-map]')!.getBoundingClientRect();
    const over = [...document.querySelectorAll('.emw-mapbar > button, .emw-mini, .emw-zoom')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0).map(r => ({ l: r.left - map.left, t: r.top - map.top, r: r.right - map.left, b: r.bottom - map.top }));
    // 主方向与原点之间留有操作条的位置。窄窗或上下分栏时，它仍可能停靠到底部。
    const now = latest.current, dock = (!primary && now.dense) || (now.picked && now.primaryIds && (width < PRIMARY_WIDTH || height < 520));
    const title = primary && document.querySelector<HTMLElement>('.emw-origin-title');
    const bar = primary && document.querySelector('.emw-mapbar')?.getBoundingClientRect();
    const goal = title && bar ? { y: title.offsetTop, top: bar.bottom - map.top + 8 } : undefined;
    return { width, height, below: dock ? 92 : 14, over, goal };
  }, [store]);
  const bare = useCallback((view: Viewport, card: { l: number; t: number; r: number; b: number }) => reveal(view, card, viewRoom()), [viewRoom]);
  const shown = useCallback((view: Viewport, id?: string): Viewport => {
    const { width, height, nodeLookup } = store.getState(), now = latest.current, node = id ? nodeLookup.get(id) : undefined, box = id ? now.target.get(id) : undefined;
    if (!id || !box || !width) return view;
    const at = held.current.get(id) ?? box, ring = 10, planet = node?.type === 'ghost' ? 34 : 0;
    // 上下分栏时，先给上下工具条让位，选中的卡仍以阅读字号为下限。
    if (height < 500 && now.dense && now.picked === id && node?.type === 'emergence') {
      const cardH = now.sizes.get(id)?.height ?? 300;
      const fit = Math.max(.8, (height - 148) / (cardH + 2 * ring));
      if (view.zoom > fit) {
        const center = at.x + box.w / 2;
        view = { x: view.x + center * (view.zoom - fit), y: 50 - at.y * fit, zoom: fit };
      }
    }
    return bare(view, id === 'origin' ? { l: at.x + box.w / 2 - 62, t: at.y, r: at.x + box.w / 2 + 62, b: at.y + 138 }
      : { l: at.x - ring, t: at.y - ring - planet, r: at.x + box.w + ring, b: at.y + (now.sizes.get(id)?.height ?? 90) + ring });
  }, [store, bare]);
  const manual = useRef(false);
  const reader = useAuthStore(s => s.user?.userId);
  const [bookmark] = useState(() => !capture && !preparing && selected && session.canEdit
    ? stopsOf(reader).find(m => m.tree === session.id && m.node === selected && m.frame) : undefined);
  const restoring = useRef(bookmark?.frame);
  // 记住卡片在画面里的相对位置。换了屏幕、节点高度或旁支后依然对准同一个方向。
  useEffect(() => {
    if (!reader || !session.canEdit || capture || survey || preparing || growing || !selected || selected === ORIGIN) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const save = () => {
      timer = undefined;
      const box = latest.current.target.get(selected), { transform: [tx, ty, zoom], width, height } = store.getState();
      if (!box || !width || !height || restoring.current || latest.current.picked !== selected) return;
      const pos = held.current.get(selected) ?? box;
      const x = (tx + (pos.x + box.w / 2) * zoom) / width, y = (ty + pos.y * zoom) / height;
      if (x <= 0 || x >= 1 || y < -.3 || y >= 1) return;
      saveStop(reader, { tree: session.id, node: selected, depth: pathTo(latest.current, selected).length, frame: { x, y, zoom } });
    };
    // 触控板滚动不会稳定触发 onMoveEnd。只在镜头停稳后保存，跳过转场和全局取景。
    const off = store.subscribe((next, prev) => {
      if (riding.current || next.transform === prev.transform) return;
      clearTimeout(timer);
      timer = setTimeout(save, 180);
    });
    return () => { off(); if (timer) { clearTimeout(timer); save(); } };
  }, [store, reader, session.id, session.canEdit, capture, survey, preparing, growing, selected]);
  const navigating = useRef<string>();
  const returning = useRef(false);
  const beforeOverview = useRef<number>();
  const resumeReading = useCallback((view: Viewport) => {
    const next = readingView(view, beforeOverview.current);
    beforeOverview.current = undefined;
    return next;
  }, []);
  /* 回看主方向时优先保留三张主卡。拖动后只让出当前卡，不抢回用户摆好的位置。 */
  const show = useCallback((id: string, down = true) => {
    if (survey) return;
    const current = flow.getViewport(), view = down ? resumeReading(current) : current;
    const now = latest.current, at = now.target.get(id), height = (k: string) => now.sizes.get(k)?.height ?? 300;
    if (down && !manual.current && now.primaryIds?.includes(id)) {
      const primary = now.primaryIds.map(k => ({ ...now.target.get(k)!, height: height(k) }));
      const next = revealPrimary(view, primary, viewRoom(true));
      if (next !== current) void flow.setViewport(next, { duration: isStill() ? 0 : 260 });
      return;
    }
    const row = !down || !at ? [] : kidsOf(now, id).filter(k => now.target.has(k.id)).map(k => ({ id: k.id, ...now.target.get(k.id)! }));
    const card = shown(view, id), both = row.length ? bare(card, { l: Math.min(at!.x, ...row.map(b => b.x)) - 10, t: at!.y - 44, r: Math.max(at!.x + at!.w, ...row.map(b => b.x + b.w)) + 10, b: Math.max(...row.map(b => b.y + height(b.id))) + 10 }) : card;
    const next = shown(both, id) === both ? both : card;
    if (next !== current) void flow.setViewport(next, { duration: isStill() ? 0 : 260 });
  }, [flow, shown, bare, viewRoom, resumeReading, survey]);

  /* 按最终位置取景，不按滑到一半的位置。 */
  const frame = useCallback((all = false) => {
    if (survey) return;
    const { width, height } = store.getState(), now = latest.current;
    if (!width || !now.target.size) return;
    const room = { width, height, card: cardSize(), dense: now.dense }, size = (id: string) => now.sizes.get(id)?.height;
    const boxes = all && held.current.size ? new Map([...now.target].map(([id, box]) => [id, { ...box, ...held.current.get(id) }])) : now.target;
    const primary = !all && !manual.current && now.primaryIds && !held.current.size
      ? { ids: now.primaryIds, screen: viewRoom(true) } : undefined;
    // 窄窗在绘制前会收起自动展开的详情，首屏只看仍然选中的卡，忽略上次的焦点。
    const focus = primary && !now.dense ? now.picked : now.focus;
    // 首页星球长成的第一棵树必须让球和整排方向都留在镜头里。点选后沿用阅读视角。
    const start = all || measuring.current ? wholeView(boxes, size, room) : openingView(boxes, size, room, focus, primary);
    const view = all || (now.picked && primary?.ids.includes(now.picked)) ? start : shown(start, now.picked);
    void flow.setViewport(view, { duration: isStill() || measuring.current || riding.current ? 0 : 420 });
  }, [flow, store, shown, viewRoom, survey]);

  // 只跟随正在生成的这一轮。旧画布、同一方向上次的回答和缩略图都不跟随。
  const follow = useRef<{ id: string; parent?: string; selected?: string; previewed?: string }>();
  const viewEpoch = useRef(0);
  const runId = growing?.id;
  useEffect(() => {
    const saved = restoring.current;
    if (!saved) return;
    if (selected !== bookmark?.node || !selected || survey || runId || manual.current) { restoring.current = undefined; return; }
    const box = target.get(selected);
    if (!width || !height || !box || !sizes.has(selected)) return;
    restoring.current = undefined;
    manual.current = true;
    returning.current = true;
    requestAnimationFrame(() => { returning.current = false; });
    const { x, y, zoom } = saved;
    void flow.setViewport(shown({ x: x * width - (box.x + box.w / 2) * zoom, y: y * height - box.y * zoom, zoom }, selected));
  }, [bookmark, target, sizes, selected, survey, runId, width, height, flow, shown]);
  useEffect(() => {
    if (capture || !runId) return;
    viewEpoch.current++;
    follow.current = { id: runId, parent: exploring, selected: latest.current.picked };
  }, [runId, exploring, capture]);
  useEffect(() => {
    const batch = follow.current;
    if (!batch || capture) return;
    // 收起侧栏或重新打开正在探索的父卡仍在同一支，只有另选卡片才交还视野。
    if (selected && selected !== batch.parent && selected !== batch.selected) { follow.current = undefined; return; }
    if (selected) batch.selected = selected;
    if (batch.parent && plan?.id === batch.id && runId) {
      if (batch.previewed || !width || !height || !sizes.get(batch.parent)) return;
      const parent = target.get(batch.parent);
      if (!parent) return;
      const children = kidsOf({ directions }, batch.parent, batch.id);
      const seats = Array.from({ length: plan.expected }, (_, i) => {
        const id = children[i]?.id ?? branchSeat(batch.id,i);
        const seat = target.get(id);
        return seat && { ...seat, height: sizes.get(id)?.height ?? 334 };
      }).filter((b): b is Box & { height: number } => !!b);
      if (!seats.length) return;
      const room = viewRoom();
      const next = branchView(resumeReading(flow.getViewport()), { ...parent, ...held.current.get(batch.parent) }, seats,
        { ...room, below: selected ? 92 : 22 });
      batch.previewed = plan.id;
      void flow.setViewport(next, travel(980));
      return;
    }
    // 开始时露出正在写的卡，结束时按实际尺寸一次摆好整排。逐字更新不追着挪。
    if (runId && (!ghost || (batch.previewed && (batch.parent || batch.previewed === ghost.id)))) return;
    // 追问锁定父卡，追加主方向、组合和设想只看本轮的首排结果。
    const row = batch.parent ? kidsOf({ directions }, batch.parent, batch.id)
      : directions.filter(d => d.runId === batch.id && inBand(d));
    if (runId && ghost) row.push(ghost);
    // 停止或失败时，占位卡已经消失，不能让镜头停在空处。
    if (!row.length) { follow.current = undefined; frame(); return; }
    if (!width || !height || row.some(d => !target.has(d.id) || !sizes.get(d.id)?.height)) return;
    const settle = () => {
      if (follow.current !== batch) return;
      const cards = row.map(({ id }) => ({ ...target.get(id)!, ...held.current.get(id), height: sizes.get(id)!.height }));
      const view = flow.getViewport(), room = viewRoom();
      const next = revealResults(resumeReading(view), cards, batch.parent && !selected ? { ...room, below: 22 } : room);
      if (runId) batch.previewed = ghost?.id;
      else follow.current = undefined;
      if (next !== view) void flow.setViewport(next, { duration: isStill() ? 0 : batch.parent ? 680 : 320, interpolate: 'linear' });
    };
    if (batch.parent && plan && !runId && !still) return;
    const handle = requestAnimationFrame(settle);
    return () => cancelAnimationFrame(handle);
  }, [plan, still, runId, capture, selected, directions, ghost, width, height, target, sizes, flow, viewRoom, frame, resumeReading]);
  useEffect(() => {
    if (capture || survey || follow.current || manual.current || restoring.current) return;
    return deferFraming(viewEpoch, 120, () => frame());
  }, [scene, frame, capture, survey]);
  /* 手上拿着论点就追问它，没拿就打开它。点和键盘一样 */
  const take = (id: string, type?: string) => {
    if (type !== 'emergence' && type !== 'origin') return;
    if (armed) void probe(id, armed);
    else if (type === 'emergence') {
      if (id === selected && beforeOverview.current != null) show(id);
      patch({ selected: id });
    }
  };
  /* 换卡、聚焦分支或右侧开合时重新检查可见范围。流式刷新不能把镜头抢回父卡。 */
  useEffect(() => {
    if (returning.current) { returning.current = false; return; }
    if (restoring.current) return;
    if (capture || survey || !selected || follow.current) return;
    if (navigating.current === selected) {
      // 从星图跳到另一支时，先等侧栏和折叠分支完成排版，再用同一台相机直达。
      return deferFraming(viewEpoch, 64, () => {
        const box = latest.current.target.get(selected);
        navigating.current = undefined;
        if (!box) return;
        const at = held.current.get(selected) ?? box;
        const h = latest.current.sizes.get(selected)?.height ?? 290;
        const view = { zoom: 1, x: width / 2 - at.x - box.w / 2, y: height / 2 - at.y - h / 2 };
        void flow.setViewport(shown(view, selected), travel(750));
      });
    }
    return deferFraming(viewEpoch, 60, () => show(selected));
  }, [selected, narrow, width, height, show, shown, capture, expandAll, survey, flow]);
  /* 键盘走到没露全的卡上也一样。浏览器自己滚的那一下会被画布弹回去 */
  const seek = (event: ReactFocusEvent<HTMLElement>) => {
    const el = event.target as HTMLElement, pane = event.currentTarget, id = el.closest<HTMLElement>('.react-flow__node')?.dataset.id;
    if (id && el.matches(':focus-visible')) requestAnimationFrame(() => { pane.scrollTo(0, 0); show(id, false); });
  };
  const cancelFollow = () => {
    viewEpoch.current++;
    follow.current = undefined;
    navigating.current = undefined;
  };
  const stopFollowing = () => {
    cancelFollow();
    manual.current = true;
    beforeOverview.current = undefined;
  };
  const overview = () => {
    cancelFollow();
    // 主动看全图后，旧的平移和缩放不再限制回看首排。拖过卡片时仍尊重实际摆放。
    manual.current = held.current.size > 0;
    beforeOverview.current ??= flow.getZoom();
    frame(true);
  };
  useEffect(() => {
    if (chart && width && height) void flow.setViewport(chart.view, travel(740));
  }, [chart, flow, width, height]);
  // 侧栏仍然可用。从那里换方向或发起新一轮时，交回阅读镜头。
  useEffect(() => {
    if (!survey || (!follow.current && selected === survey.selected && !armed)) return;
    if (selected && selected !== survey.selected) navigating.current = selected;
    else beforeOverview.current = survey.view.zoom;
    setSurvey(undefined);
  }, [survey, selected, armed, runId]);
  const toggleSurvey = () => {
    stopFollowing();
    if (!survey) {
      if (armed) useWorkbench.getState().arm();
      patch({ bagOpen: false });
      setSurvey({ view: flow.getViewport(), width, height, selected });
      return;
    }
    const view = { ...survey.view, x: survey.view.x + (width - survey.width) / 2, y: survey.view.y + (height - survey.height) / 2 };
    returning.current = true;
    setSurvey(undefined);
    void flow.setViewport(view, travel(720));
  };
  const tidy = () => {
    stopFollowing();
    if (!moved.size) return;
    const next = tidyOrder(order, directions, target, moved);
    startAt(moved);
    setOrder(next);
    setMoved(new Map());
    if (orderKey) {
      try { localStorage.setItem(orderKey, JSON.stringify(next)); } catch { /* 仍在本次打开期间生效 */ }
    }
  };
  /* 从顶栏或袋子跳到一张卡：选中它，镜头带过去 */
  const jump = (id: string) => {
    stopFollowing();
    setSurvey(undefined);
    setChosen(id === ORIGIN ? undefined : id);
    patch({ selected: id, reading: undefined, bagOpen: false });
    if (id === selected && !survey) show(id);
    else navigating.current = id;
  };

  return (
    <>
      {trailSlot && deep && light.path.length > 0 && createPortal(<BranchTrail session={session} path={light.path} onJump={jump} />, trailSlot)}
      <ReactFlow data-armed={armed ? '' : undefined} data-survey={survey ? '' : undefined} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} nodeDragThreshold={5}
        onPointerDownCapture={event => { if (event.target instanceof Element && event.target.closest('.emw-mini')) stopFollowing(); }}
        onMoveStart={event => { if (event) stopFollowing(); }} onNodeDragStart={stopFollowing}
        onNodeClick={(_, node) => take(node.id, node.type)} onFocus={seek} autoPanOnNodeFocus={false}
        onKeyDown={event => { const el = event.target as HTMLElement; if (event.key !== 'Enter' || !el.classList.contains('react-flow__node') || !el.dataset.id) return; const node = nodes.find(n => n.id === el.dataset.id); if (node?.type === 'origin' && !armed) patch({ selected: ORIGIN }); else take(el.dataset.id, node?.type); }}
        onPaneClick={() => { if (!survey) patch({ selected: undefined }); }}
        minZoom={chart ? Math.min(MIN_ZOOM, chart.view.zoom) : capture ? .01 : MIN_ZOOM} maxZoom={2} proOptions={{ hideAttribution: true }} nodesConnectable={false}
        panOnScroll panOnScrollSpeed={0.8} panOnDrag zoomOnScroll={false} zoomOnPinch zoomOnDoubleClick={false}
        zoomActivationKeyCode={['Meta', 'Control']} panActivationKeyCode="Space" selectionOnDrag={false}>
        {capture ? <CaptureFrame ready={capture.onFramed} />
          : chart ? null
          : <MiniMap position="top-right" pannable zoomable={false} ariaLabel="小地图" className="emw-mini" nodeBorderRadius={30} maskColor="var(--emw-mini-mask)"
            nodeColor={n => focused && !light.visible.has(n.id) ? 'var(--text-muted)' : n.type === 'emergence' ? planetVar(session, (n.data as DirectionData).direction) : n.type === 'origin' ? 'var(--emw-core)' : 'var(--text-muted)'} />}
        {drawing && <Constellation chart={drawing} session={session} path={light.path} onJump={jump} />}
        {plan && !still && !capture && !survey && <BranchFlight plan={plan} session={session} run={growing} boxes={boxes} moved={moved} sizes={sizes} />}
      </ReactFlow>
      {!capture && <><MapBar depth={light.path.length} overview={!!survey} toggle={deep ? toggleSurvey : undefined} onJump={jump} />
      {bagOpen && <Bag onJump={jump} />}
      {picked && !survey && !plan && session.canEdit && !armed && !probingRun(session) && <NodeBar direction={picked} />}
      <ArmedHint />
      {!survey && <div className="emw-zoom" role="group" aria-label="画布">
        <button type="button" aria-label="缩小" onClick={() => { stopFollowing(); void flow.zoomOut({ duration: isStill() ? 0 : 200 }); }}><Minus size={15} /></button>
        <button type="button" aria-label="放大" onClick={() => { stopFollowing(); void flow.zoomIn({ duration: isStill() ? 0 : 200 }); }}><Plus size={15} /></button>
        {deep ? <button type="button" data-testid="expand-toggle" aria-pressed={expandAll} aria-label={expandAll ? '收起旁支' : '展开旁支'}
          title={expandAll ? '收起旁支' : '展开旁支'} onClick={() => useWorkbench.getState().setExpandAll(!expandAll)}>
          {expandAll ? <ChevronsDownUp size={15} aria-hidden /> : <ChevronsUpDown size={15} aria-hidden />}</button>
          : <button type="button" aria-label="查看全图" title="查看全图" onClick={overview}><Maximize size={14} aria-hidden /></button>}
        <button type="button" data-testid="tidy" title="对齐卡片，保留同排的左右顺序" onClick={tidy}>整理</button>
      </div>}
      </>}
    </>
  );
}
export function DirectionMap(props: MapProps) {
  const userId = useAuthStore(state => state.user?.userId);
  const orderKey = userId ? `emergence.order.${userId}.${props.session.id}` : undefined;
  return <ReactFlowProvider><div className="emw-map" data-testid={props.capture ? undefined : 'direction-map'}><MapInner key={orderKey ?? props.session.id} orderKey={orderKey} {...props} /></div></ReactFlowProvider>;
}
