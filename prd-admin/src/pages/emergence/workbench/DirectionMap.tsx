import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent as ReactFocusEvent } from 'react';
import { getBezierPath, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow, useStore, useStoreApi, type Edge, type EdgeProps, type Node, type NodeChange, type NodeProps, type Viewport } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { ArrowUpRight, Check, Compass, Maximize, MessagesSquare, Minus, PencilLine, Plus, TriangleAlert } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { EmergenceRef, EmergenceRun, EmergenceWork } from '@/services/contracts/emergence';
import { cracksOf, foundOf, goalRefs, growingAt, isMain, kidsOf, openPairs, ORIGIN, parentsOf, toneVar, triedOf, WORK_LABEL, type Direction, type Session } from './model';
import { isStill } from './hero/motion';
import { ArmedHint } from './LensRail';
import { growingRun, probingRun, useSession, useWorkbench } from './store';
import { Score, StatusChip, useOpenWork, WorkThumb } from './pieces';
import { NodeBar } from './NodeBar';
import { Cracks, DreamFace, SplitFace } from './FlatArt';
import { DirectionFace, Planet, planetOf, Sun } from './Stars';
import { DREAM_PORT, LANE, layoutTree, needsCompact, openingView, reveal, shelfOf, wholeView, type Box } from './treeLayout';

/**
 * 整棵树都在这里：原点、方向、往下拆的、组合、设想，还有每个方向做成的作品。
 * 手势沿用正式涌现画布：两指平移、捏合缩放、拖动节点、「整理」复位，生成时逐条落位、已有的不动。
 */
const Dock = ({ id, type, side, style }: { id?: string; type: 'source' | 'target'; side: Position; style?: CSSProperties }) => <Handle id={id} type={type} position={side} className="emw-handle" style={style} />;
const spine = { left: 15 };

/** 一条方向做出来的作品摆在同一个架子上：一两件时写清楚，多了就排成小图 */
const ShelfNode = memo(function ShelfNode({ data }: NodeProps & { data: { works: EmergenceWork[]; description: string } }) {
  const open = useOpenWork();
  return <div className="emw-shelf" data-testid="shelf" data-many={data.works.length > 2 || undefined}>
    <Dock type="target" side={Position.Left} />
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

/** 原点：一直陪着用户的那颗核，停在这里。点它看参考的原文，点下面那行回到讨论 */
const OriginNode = memo(function OriginNode({ data, selected }: NodeProps & { data: { title: string; turns: number; count: number; articles: number; own: boolean } }) {
  const patch = useWorkbench(state => state.patch), armed = useWorkbench(state => state.armed);
  const session = useSession(), states = cracksOf(session, session.origin?.id);
  return <div className="emw-origin"><Asking id={session.origin?.id} />
    <button type="button" className="emw-sun nodrag" data-testid="sun" aria-pressed={Boolean(selected)} aria-label={`目标和参考的 ${data.articles} 份材料`} onClick={event => { if (armed) return; event.stopPropagation(); patch({ selected: selected ? undefined : 'origin' }); }}><Sun large />{states.length > 0 && <i className="emw-tree-crack" data-left={states.includes('open') || undefined} aria-hidden="true" />}<span><b>{data.articles}</b>份材料</span></button>
    <h2>{data.title}</h2>
    {data.own && <button type="button" className="emw-origin-back nodrag" onClick={event => { event.stopPropagation(); patch({ view: 'discussion', selected: undefined }); }}><MessagesSquare size={14} aria-hidden />{data.turns ? `来自 ${data.turns} 轮讨论，${data.count} 段原文` : data.count ? `来自 ${data.count} 段原文` : '回到讨论'}</button>}
    <Dock type="source" side={Position.Bottom} />
  </div>;
});

/** 行星的亮面朝着核。挪动以后跟着变，粗到十五度一档，拖着走的时候不会一直重画 */
function useLit(id: string) {
  return useStore(s => {
    const me = s.nodeLookup.get(id)?.internals.positionAbsolute, node = s.nodeLookup.get(ORIGIN), sun = node?.internals.positionAbsolute;
    return me && sun ? Math.round(Math.atan2(sun.y + 74 - me.y, sun.x + 215 - me.x - 50) / Math.PI * 12) / 12 * Math.PI : undefined;
  });
}
type DirectionData = { direction: Direction; depth: number; tones: string[] };
/** 方向、组合和设想是同一种卡：状态、依据、价值难度、要先弄清的事、说一句、继续探索 */
const DirectionNode = memo(function DirectionNode({ id, data, selected }: NodeProps & { data: DirectionData }) {
  const lit = useLit(id);
  const session = useSession();
  const busy = useWorkbench(s => s.busy), { grow, patch, move } = useWorkbench.getState();
  const { direction: d, depth, tones } = data;
  const run = growingRun(session), mine = run?.nodeId === d.id;
  const kids = kidsOf(session, d.id).length, tried = triedOf(session, d.id), failed = tried?.find(r => r.held === false);
  const explore = !kids && session.canEdit && <button type="button" className="nodrag" data-tour-id="emergence-explore-btn" disabled={busy || Boolean(run)} onClick={event => { event.stopPropagation(); void grow({ kind: 'explore', nodeId: d.id }); }} aria-label={`继续探索：${d.title}`}>{mine ? <MapSpinner size={13} /> : <Compass size={14} aria-hidden />}{depth === 0 && (mine ? '探索中' : '继续探索')}</button>;
  if (depth > 0) return <article className="emw-kid" data-planet={planetOf(session, d)} data-selected={selected || undefined}>
    <Dock type="target" side={Position.Left} /><Asking id={d.id} />
    <h3>{d.title}</h3><p>{d.description}</p><ProbeMark session={session} id={d.id} />
    <span className="emw-kid-acts">{session.canEdit && <button type="button" className="nodrag" data-testid="kid-promote" aria-label={`升为主方向：${d.title}`} title="升为主方向" onClick={event => { event.stopPropagation(); void move(d.id, true); }}><ArrowUpRight size={15} aria-hidden /></button>}{explore}</span>
    <Dock type="source" side={Position.Bottom} style={spine} />
  </article>;
  return <article className="emw-dir" data-planet={planetOf(session, d)} data-kind={d.kind} data-selected={selected || undefined}>
    <Dock type="target" side={Position.Top} style={d.kind ? { top: -34 } : { left: 50, top: -34 }} />
    {d.kind === 'dream' && <><Dock id="tl" type="target" side={Position.Left} style={{ top: DREAM_PORT }} /><Dock id="tr" type="target" side={Position.Right} style={{ top: DREAM_PORT }} /></>}
    <DirectionFace session={session} direction={d} lit={lit} /><Cracks states={cracksOf(session, d.id)} /><Asking id={d.id} />
    {d.kind ? <small className="emw-kind">{d.kind === 'combo' ? '组合' : '设想'}</small> : <StatusChip direction={d} />}
    <h3>{d.title}</h3><p>{d.description}</p>
    {tried ? <p className="emw-need" data-held={!failed}>{failed ? <TriangleAlert size={13} aria-hidden /> : <Check size={13} aria-hidden />}<span><b>{failed ? '试过，有问题' : '试过，没问题'}</b>{failed ? foundOf(failed) ?? failed.ask : `${tried.length} 件事都试过了`}</span></p>
      : d.unknown && <p className="emw-need"><TriangleAlert size={13} aria-hidden /><span><b>{d.kind ? '要先成立' : '要先弄清'}</b>{d.unknown}</span></p>}
    <div className="emw-scores"><Score label="价值" value={d.value} /><Score label="难度" value={d.difficulty} />{d.refs.length > 0 && <span className="emw-dots" title={`${d.refs.length} 段依据`}>{tones.map(t => <i key={t} style={{ background: t }} />)}<em>{d.refs.length} 段</em></span>}</div>
    {session.canEdit && <footer><button type="button" className="nodrag" data-testid="add-note" onClick={event => { event.stopPropagation(); patch({ selected: d.id }); toComposer('note-text'); }}><PencilLine size={14} aria-hidden />{d.notes.length ? `带着 ${d.notes.length} 句` : '说一句'}</button>{explore}</footer>}
    <Dock id="l" type="source" side={Position.Left} style={{ top: 104 }} /><Dock id="r" type="source" side={Position.Right} style={{ top: 104 }} />
    <Dock id="c" type="source" side={Position.Bottom} /><Dock id="b" type="source" side={Position.Bottom} style={spine} />
  </article>;
});

/** 正在写的这一条：先占好完整的位置，字一个个出来，别的卡不动 */
const GhostNode = memo(function GhostNode({ data }: NodeProps & { data: { direction: Direction; depth: number; run: EmergenceRun } }) {
  const { direction: d, depth, run } = data;
  return <div className={depth ? 'emw-kid emw-ghost' : 'emw-dir emw-ghost'} data-kind={d.kind} data-testid="growing">
    <Dock type="target" side={depth ? Position.Left : Position.Top} style={depth ? undefined : { top: -34 }} />
    {d.kind === 'dream' && <><Dock id="tl" type="target" side={Position.Left} style={{ top: DREAM_PORT }} /><Dock id="tr" type="target" side={Position.Right} style={{ top: DREAM_PORT }} /></>}
    {depth === 0 && <><DreamFace /><small className="emw-kind" role="status">正在想第 {run.landed + 1} 条，共 {run.expected} 条</small></>}
    <h3>{d.title || (depth ? `正在想第 ${run.landed + 1} 条` : '正在对照材料')}</h3><p>{d.description || run.thinkingTail || '\u00a0'}</p>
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
/** 两个方向从侧面伸过来，接成一个组合 */
function JoinEdge({ sourceX: x, sourceY: y, targetX: tx, targetY: ty, data }: EdgeProps) {
  return <path d={`M${x} ${y}C${x + (tx - x) * 0.72} ${y} ${tx} ${y + (ty - y) * 0.2} ${tx} ${ty}`} className="emw-strand" pathLength={1} style={{ stroke: data!.color as string }} />;
}
/** 到设想的线：直着落到底，再从侧面拐进去，不从别的卡上横穿 */
function DropEdge({ sourceX: x, sourceY: y, targetX: tx, targetY: ty }: EdgeProps) {
  const r = Math.min(22, Math.max(0, ty - y), Math.abs(tx - x)), way = Math.sign(tx - x);
  return <path d={`M${x} ${y}V${ty - r}${way ? `Q${x} ${ty} ${x + way * r} ${ty}H${tx}` : ''}`} className="emw-strand emw-dashed" />;
}
const nodeTypes = { origin: OriginNode, slot: SlotNode, emergence: DirectionNode, shelf: ShelfNode, ghost: GhostNode };
const edgeTypes = { strand: StrandEdge, twig: TwigEdge, join: JoinEdge, drop: DropEdge };

const tonesOf = (s: Session, refs: EmergenceRef[]) => { const all = [...new Set(refs.map(r => toneVar(s, r.materialId)))]; return all.length ? all : ['var(--border-default)']; };
const planetVar = (s: Session, d: Direction) => `var(--emw-planet-${planetOf(s, d)})`;
const depthOf = (s: Session, d: Direction): number => isMain(d) ? 0 : 1 + depthOf(s, s.directions.find(x => x.id === d.parentId)!);

/** 这棵树长到哪了，还能往哪长 */
function TreeCard() {
  const session = useSession();
  const grow = useWorkbench(state => state.grow), waiting = useWorkbench(state => state.busy);
  const combos = session.directions.filter(d => d.kind === 'combo').length, dreams = session.directions.filter(d => d.kind === 'dream').length;
  const mains = session.directions.filter(d => isMain(d) && !d.kind).length, pairs = openPairs(session).length;
  const below = session.directions.length - mains - combos - dreams, run = growingRun(session), busy = waiting || Boolean(run), fixed = !session.canEdit;
  const asked = session.probes.length, left = session.probes.filter(p => p.state === 'open').length;
  return <aside className="emw-tree" aria-label="这棵树" data-testid="tree-card">
    <p><Planet index={0} size={20} /><span><b>主方向</b>{mains} 个{below > 0 && `，往下还有 ${below} 条`}</span></p>
    {run?.kind === 'combine' || fixed || !pairs ? <p data-testid="combo-count"><SplitFace left={0} right={1} size={20} /><span><b>组合</b>{combos || run?.kind !== 'combine' ? `${combos} 个` : '正在想'}</span></p>
      : <button type="button" data-testid="mix-combo" disabled={busy} onClick={() => void grow({ kind: 'combine' })}><SplitFace left={0} right={1} size={20} /><span><b>{combos ? '把新方向也接起来' : '把方向接起来'}</b>{combos ? `已有 ${combos} 个组合` : '两两组合成一件新的事'}</span></button>}
    {dreams || fixed || run?.kind === 'dream' ? <p><DreamFace size={20} /><span><b>设想</b>{dreams || run?.kind !== 'dream' ? `${dreams} 个` : '正在想'}</span></p>
      : <button type="button" data-testid="mix-dream" disabled={busy} onClick={() => void grow({ kind: 'dream' })}><DreamFace size={20} /><span><b>放开了想</b>先不管现在能不能做到</span></button>}
    {asked > 0 && <p data-testid="asked"><span className="emw-tree-crack" data-left={left || undefined} aria-hidden="true" /><span><b>追问</b>{asked} 次{left ? `，${left} 处没处理` : '，都处理了'}</span></p>}
  </aside>;
}

/** 左上那块说明占多大，树要避开它 */
const cardSize = () => { const el = document.querySelector('.emw-tree'); return { width: el?.clientWidth ?? 0, height: el?.clientHeight ?? 0 }; };

/** 给新长出来的让位时，已有的卡滑过去，线跟着走；新卡直接落在自己的位置 */
function useGlide(target: Map<string, Box>) {
  const [shown, setShown] = useState(target);
  const last = useRef(target);
  useEffect(() => {
    const from = last.current, start = performance.now();
    const still = isStill() || ![...target].some(([id, b]) => { const a = from.get(id); return a && Math.abs(a.x - b.x) + Math.abs(a.y - b.y) > 1; });
    let frame = 0;
    const step = () => {
      const t = still ? 1 : Math.min(1, (performance.now() - start) / 380), k = 1 - (1 - t) ** 3;
      const next = t === 1 ? target : new Map([...target].map(([id, b]) => { const a = from.get(id); return [id, a ? { ...b, x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k } : b]; }));
      last.current = next; setShown(next);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return shown;
}

function MapInner({ session, narrow }: { session: Session; narrow: boolean }) {
  const lit = useWorkbench(s => s.lit), selected = useWorkbench(s => s.selected), patch = useWorkbench(s => s.patch);
  const armed = useWorkbench(s => s.armed), probe = useWorkbench(s => s.probe);
  const flow = useReactFlow();
  const [sizes, setSizes] = useState<ReadonlyMap<string, { width: number; height: number }>>(new Map());
  /* 用户自己拖过的位置；「整理」把它们清掉 */
  const [moved, setMoved] = useState<ReadonlyMap<string, { x: number; y: number }>>(new Map());

  const picked = session.directions.find(d => d.id === selected);
  const growing = growingRun(session);
  /* 占位卡的内容随着写随时在变，排版只看它挂在哪 */
  const draft = growing ? growingAt(session) : undefined;
  const spot = draft ? `${draft.id}|${draft.parentId}|${draft.parents?.join()}` : '';
  const latestDraft = useRef(draft); latestDraft.current = draft;
  const ghost = useMemo(() => spot ? latestDraft.current : undefined, [spot]);

  const { directions, works } = session;
  const width = useStore(state => state.width), height = useStore(state => state.height);
  const dense = works.length > 0 || directions.some(d => d.parentId !== 'origin');
  /* 整棵缩进来以后正文看不清，就换成字更大的矮卡，细节点开在右侧。按完整卡的高度算，换过去以后不会又换回来 */
  const tall = useRef(new Map<string, number>());
  const wanted = useMemo(() => needsCompact({ directions, works }, id => tall.current.get(id), { width, height, card: cardSize(), dense }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 量到新的高度时重算
    [directions, works, width, height, dense, sizes]);
  /* 生成到一半不换卡，镜头不会跟着跳 */
  const small = useRef(wanted); if (!growing) small.current = wanted;
  const compact = small.current;
  const target = useMemo(() => layoutTree({ directions, works }, ghost, id => sizes.get(id)?.height, compact), [directions, works, ghost, sizes, compact]);
  const glide = useGlide(target);
  const { nodes, edges } = useMemo(() => {
    const boxes = new Map([...target].map(([id, b]) => [id, glide.get(id) ?? b]));
    /* 正在看某一段原文：没用到它的暗下去，通向它们的线也暗 */
    const dark = new Set(lit ? session.directions.filter(x => !lit.includes(x.id)).flatMap(x => [x.id, shelfOf(x.id)]) : []);
    const base = (id: string) => {
      const box = boxes.get(id) ?? { x: 0, y: 0, w: LANE };
      return { id, position: moved.get(id) ?? { x: box.x, y: box.y }, measured: sizes.get(id), className: dark.has(id) ? 'emw-enter emw-dim' : 'emw-enter', style: { width: box.w } };
    };
    const nodes: Node[] = [{ ...base('origin'), type: 'origin', ariaLabel: `目标：${session.origin!.title}`, data: { title: session.origin!.title, turns: session.messages.filter(m => m.role === 'user').length, count: session.fed || goalRefs(session).length, articles: session.materials.length, own: session.canEdit }, selected: selected === 'origin' }];
    const edges: Edge[] = [];
    const side = (from: string, to: string) => { const gap = boxes.get(from)!.x - boxes.get(to)!.x; return Math.abs(gap) < LANE / 2 ? {} : { targetHandle: gap < 0 ? 'tl' : 'tr' }; };
    const link = (d: Direction) => {
      if (d.kind === 'dream') return parentsOf(session, d).forEach(p => edges.push({ id: `${p.id}>${d.id}`, source: p.id, ...(isMain(p) ? { sourceHandle: 'c' } : {}), target: d.id, ...side(p.id, d.id), type: 'drop' }));
      if (d.kind === 'combo') return parentsOf(session, d).forEach(p => edges.push({ id: `${p.id}>${d.id}`, source: p.id, ...(isMain(p) ? { sourceHandle: boxes.get(p.id)!.x > boxes.get(d.id)!.x ? 'l' : 'r' } : {}), target: d.id, type: 'join', data: { color: planetVar(session, p) } }));
      if (d.parentId === 'origin') return edges.push({ id: `origin>${d.id}`, source: 'origin', target: d.id, type: 'strand', data: { tones: tonesOf(session, d.refs) } });
      const parent = session.directions.find(x => x.id === d.parentId)!;
      if (isMain(d)) return edges.push({ id: `${parent.id}>>${d.id}`, source: parent.id, ...(isMain(parent) ? { sourceHandle: 'r' } : {}), target: d.id, type: 'join', data: { color: planetVar(session, parent) } });
      return edges.push({ id: `${parent.id}>${d.id}`, source: parent.id, ...(depthOf(session, parent) ? {} : { sourceHandle: 'b' }), target: d.id, type: 'twig', data: { color: planetVar(session, parent) } });
    };
    for (const d of session.directions) {
      nodes.push({ ...base(d.id), type: 'emergence', ariaLabel: d.title, selected: selected === d.id, data: { direction: d, depth: depthOf(session, d), tones: tonesOf(session, d.refs) } satisfies DirectionData });
      link(d);
    }
    for (const d of session.directions) {
      const mine = session.works.filter(w => w.nodeId === d.id), id = shelfOf(d.id);
      if (!mine.length) continue;
      nodes.push({ ...base(id), type: 'shelf', selectable: false, data: { works: mine, description: d.description } });
      edges.push({ id: `${d.id}>${id}`, source: d.id, ...(depthOf(session, d) ? {} : { sourceHandle: 'b' }), target: id, type: 'twig', data: { color: planetVar(session, d) } });
    }
    if (ghost && growing) {
      nodes.push({ ...base(ghost.id), id: ghost.id, type: 'ghost', draggable: false, selectable: false, data: { direction: draft ?? ghost, depth: depthOf(session, ghost), run: growing } });
      link(ghost);
    }
    if (growing?.kind !== 'root' && session.canEdit) nodes.push({ ...base('slot'), type: 'slot', draggable: false, selectable: false, data: {} });
    return { nodes, edges: edges.map(e => dark.has(e.target) ? { ...e, className: 'emw-dim' } : e) };
  }, [lit, session, selected, ghost, draft, growing, sizes, moved, target, glide]);

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    const measured = changes.filter(c => c.type === 'dimensions' && c.dimensions), dragged = changes.filter(c => c.type === 'position' && c.position);
    if (measured.length && !small.current) for (const c of measured) if (c.type === 'dimensions' && c.dimensions) tall.current.set(c.id, c.dimensions.height);
    if (measured.length) setSizes(old => { const next = new Map(old); for (const c of measured) if (c.type === 'dimensions' && c.dimensions) next.set(c.id, c.dimensions); return next; });
    if (dragged.length) setMoved(old => { const next = new Map(old); for (const c of dragged) if (c.type === 'position' && c.position) next.set(c.id, c.position); return next; });
  }, []);

  /* 只在换了一棵树、开始或结束生成、右侧开合时重新取景；生成过程中镜头不动 */
  const scene = `${session.id}|${narrow}|${compact}|${growing ? `${growing.id}` : session.directions.length}|${session.directions.filter(isMain).length}|${session.works.length}|${sizes.size > 0}`;
  const store = useStoreApi();
  /* 关掉右侧以后，镜头还留在刚才看的那一条附近 */
  const seen = useRef(selected); if (selected) seen.current = selected;
  const focus = growing && session.directions.some(d => d.id === growing.nodeId) ? growing.nodeId : ghost?.id ?? selected ?? seen.current;
  const latest = useRef({ target, sizes, focus, dense, compact, picked: selected });
  latest.current = { target, sizes, focus, dense, compact, picked: selected };
  const held = useRef(moved); held.current = moved;
  /* 这张卡整个露出来的镜头。外圈最宽的是论点拖在上面的时候，按那时候留 */
  const shown = useCallback((view: Viewport, id?: string): Viewport => {
    const { width, height, nodeLookup } = store.getState(), now = latest.current, node = id ? nodeLookup.get(id) : undefined, box = id ? now.target.get(id) : undefined;
    if (!id || !box || !width) return view;
    const at = held.current.get(id) ?? box, ring = 10, kid = node?.type !== 'emergence' || (node.data as DirectionData).depth > 0;
    const card = id === 'origin' ? { l: at.x + box.w / 2 - 62, t: at.y, r: at.x + box.w / 2 + 62, b: at.y + 138 }
      : { l: at.x - ring, t: at.y - ring - (kid ? 0 : 34), r: at.x + box.w + ring, b: at.y + (now.sizes.get(id)?.height ?? 90) + ring };
    const map = document.querySelector('[data-testid=direction-map]')!.getBoundingClientRect();
    const over = [...document.querySelectorAll('.emw-tree, .emw-mini, .emw-zoom')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0).map(r => ({ l: r.left - map.left, t: r.top - map.top, r: r.right - map.left, b: r.bottom - map.top }));
    return reveal(view, card, { width, height, below: now.dense ? 92 : 14, over });
  }, [store]);
  const show = useCallback((id: string) => { const view = flow.getViewport(), next = shown(view, id); if (next !== view) void flow.setViewport(next, { duration: isStill() ? 0 : 260 }); }, [flow, shown]);
  /* 按最终位置取景，不按滑到一半的位置。点「整理」就是要看整棵 */
  const frame = useCallback((all = false) => {
    const { width, height } = store.getState(), now = latest.current;
    if (!width || !now.target.size) return;
    const room = { width, height, card: cardSize(), dense: now.dense }, size = (id: string) => now.sizes.get(id)?.height;
    void flow.setViewport(all ? wholeView(now.target, size, room) : shown(openingView(now.target, size, room, now.compact, now.focus), now.picked), { duration: isStill() ? 0 : 420 });
  }, [flow, store, shown]);
  useEffect(() => {
    const timer = window.setTimeout(() => frame(), 120);
    return () => window.clearTimeout(timer);
  }, [scene, frame]);
  /* 手上拿着论点就追问它，没拿就打开它。点和键盘一样 */
  const take = (id: string, type?: string) => {
    if (type !== 'emergence' && type !== 'origin') return;
    if (armed) void probe(id, armed); else if (type === 'emergence') patch({ selected: id });
  };
  /* 换一条看，或者窗口变了：不重新取景，只挪够它露全的那一点。右侧刚打开的那一下由上面重新取景，它也会露全 */
  const was = useRef(narrow);
  useEffect(() => {
    const same = was.current === narrow; was.current = narrow;
    if (!same || !selected) return;
    const timer = window.setTimeout(() => show(selected), 60);
    return () => window.clearTimeout(timer);
  }, [selected, narrow, width, height, show]);
  /* 键盘走到没露全的卡上也一样。浏览器自己滚的那一下会被画布弹回去 */
  const seek = (event: ReactFocusEvent<HTMLElement>) => {
    const el = event.target as HTMLElement, pane = event.currentTarget, id = el.closest<HTMLElement>('.react-flow__node')?.dataset.id;
    if (id && el.matches(':focus-visible')) requestAnimationFrame(() => { pane.scrollTo(0, 0); show(id); });
  };
  const tidy = () => { setMoved(new Map()); frame(true); };

  return (
    <>
      <ReactFlow data-armed={armed ? '' : undefined} data-compact={compact || undefined} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} nodeDragThreshold={5}
        onNodeClick={(_, node) => take(node.id, node.type)} onFocus={seek} autoPanOnNodeFocus={false}
        onKeyDown={event => { const el = event.target as HTMLElement; if (event.key !== 'Enter' || !el.classList.contains('react-flow__node') || !el.dataset.id) return; const node = nodes.find(n => n.id === el.dataset.id); if (node?.type === 'origin' && !armed) patch({ selected: ORIGIN }); else take(el.dataset.id, node?.type); }}
        onPaneClick={() => patch({ selected: undefined })}
        minZoom={0.15} maxZoom={2} proOptions={{ hideAttribution: true }} nodesConnectable={false}
        panOnScroll panOnScrollSpeed={0.8} panOnDrag zoomOnScroll={false} zoomOnPinch zoomOnDoubleClick={false}
        zoomActivationKeyCode={['Meta', 'Control']} panActivationKeyCode="Space" selectionOnDrag={false}>
        <MiniMap position="top-right" pannable zoomable={false} ariaLabel="小地图" className="emw-mini" nodeBorderRadius={30} maskColor="var(--emw-mini-mask)"
          nodeColor={n => n.type === 'emergence' ? planetVar(session, (n.data as DirectionData).direction) : n.type === 'origin' ? 'var(--emw-core)' : 'var(--text-muted)'} />
      </ReactFlow>
      <TreeCard />
      {picked && session.canEdit && !armed && !probingRun(session) && <NodeBar direction={picked} />}
      <ArmedHint />
      <div className="emw-zoom" role="group" aria-label="画布">
        <button type="button" aria-label="缩小" onClick={() => void flow.zoomOut({ duration: isStill() ? 0 : 200 })}><Minus size={15} /></button>
        <button type="button" aria-label="放大" onClick={() => void flow.zoomIn({ duration: isStill() ? 0 : 200 })}><Plus size={15} /></button>
        <button type="button" data-testid="tidy" onClick={tidy}><Maximize size={14} aria-hidden />整理</button>
      </div>
    </>
  );
}
export function DirectionMap(props: { session: Session; narrow: boolean }) {
  return <ReactFlowProvider><div className="emw-map" data-testid="direction-map"><MapInner key={props.session.id} {...props} /></div></ReactFlowProvider>;
}
