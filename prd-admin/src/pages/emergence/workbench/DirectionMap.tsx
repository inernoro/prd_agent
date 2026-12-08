import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent as ReactFocusEvent } from 'react';
import { getBezierPath, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow, useStore, useStoreApi, useUpdateNodeInternals, type Edge, type EdgeProps, type Node, type NodeChange, type NodeProps, type Viewport } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Check, Compass, Maximize, MessagesSquare, Minus, PencilLine, Plus, TriangleAlert } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { EmergenceDrive, EmergenceRef, EmergenceRun, EmergenceWork } from '@/services/contracts/emergence';
import ContextMenu from '@/components/ui/ContextMenu';
import { cracksOf, DRIVE_REGISTRY, foundOf, goalRefs, growingAt, isMain, kidsOf, nearestParent, openPairs, ORIGIN, parentsOf, STANCE_REGISTRY, toneVar, triedOf, WORK_LABEL, type Direction, type Session } from './model';
import { isStill } from './hero/motion';
import { ArmedHint } from './LensRail';
import { growingRun, probingRun, useSession, useWorkbench } from './store';
import { Score, StatusChip, useOpenWork, WorkThumb } from './pieces';
import { NodeBar } from './NodeBar';
import { Cracks, DreamFace, SplitFace } from './FlatArt';
import { DirectionFace, Planet, planetOf, Sun } from './Stars';
import { LANE, latestOpen, layoutTree, openingView, pathTo, reveal, shelfOf, wholeView, type Box } from './treeLayout';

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
const OriginNode = memo(function OriginNode({ data, selected }: NodeProps & { data: { title: string; turns: number; count: number; articles: number; own: boolean } }) {
  const patch = useWorkbench(state => state.patch), armed = useWorkbench(state => state.armed);
  const session = useSession(), states = cracksOf(session, session.origin?.id);
  return <div className="emw-origin"><Asking id={session.origin?.id} />
    <button type="button" className="emw-sun nodrag" data-testid="sun" aria-pressed={Boolean(selected)} aria-label={`目标和参考的 ${data.articles} 份材料`} onClick={event => { if (armed) return; event.stopPropagation(); patch({ selected: selected ? undefined : 'origin' }); }}><Sun large />{states.length > 0 && <i className="emw-tree-crack" data-left={states.includes('open') || undefined} aria-hidden="true" />}<span><b>{data.articles}</b>份材料</span></button>
    <div className="emw-origin-title"><DriveChip own={data.own} /><h2>{data.title}</h2></div>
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
type DirectionData = { direction: Direction; tones: string[]; /** 在正展开的那一支上 */ onPath: boolean };
/** 每一层都是同一种整卡：状态、依据、价值难度、要先弄清的事、说一句、继续探索。下面还有的写「往下 N 条」，点开就展开 */
const DirectionNode = memo(function DirectionNode({ id, data, selected }: NodeProps & { data: DirectionData }) {
  const lit = useLit(id);
  const session = useSession();
  const busy = useWorkbench(s => s.busy), { grow, patch } = useWorkbench.getState();
  const { direction: d, tones, onPath } = data;
  const run = growingRun(session), mine = run?.nodeId === d.id;
  const kids = kidsOf(session, d.id).length, tried = triedOf(session, d.id), failed = tried?.find(r => r.held === false);
  const explore = !kids && session.canEdit && <button type="button" className="nodrag" data-tour-id="emergence-explore-btn" disabled={busy || Boolean(run)} onClick={event => { event.stopPropagation(); void grow({ kind: 'explore', nodeId: d.id }); }} aria-label={`继续探索：${d.title}`}>{mine ? <MapSpinner size={13} /> : <Compass size={14} aria-hidden />}{mine ? '探索中' : '继续探索'}</button>;
  return <article className="emw-dir" data-planet={planetOf(session, d)} data-kind={d.kind} data-selected={selected || undefined} data-path={onPath || undefined}>
    <Dock type="target" side={Position.Top} style={d.kind ? { top: -34 } : { left: 50, top: -34 }} />
    <DirectionFace session={session} direction={d} lit={lit} /><Cracks states={cracksOf(session, d.id)} /><Asking id={d.id} />
    {d.kind ? <KindLabel session={session} direction={d} /> : <StatusChip direction={d} />}
    {d.stance && <small className="emw-stance" data-testid="stance" data-stance={d.stance} title={STANCE_REGISTRY[d.stance].hint}>{STANCE_REGISTRY[d.stance].label}</small>}
    <h3>{d.title}</h3><p>{d.description}</p>
    {tried ? <p className="emw-need" data-held={!failed}>{failed ? <TriangleAlert size={13} aria-hidden /> : <Check size={13} aria-hidden />}<span><b>{failed ? '试过，有问题' : '试过，没问题'}</b>{failed ? foundOf(failed) ?? failed.ask : `${tried.length} 件事都试过了`}</span></p>
      : d.unknown && <p className="emw-need"><TriangleAlert size={13} aria-hidden /><span><b>{d.kind ? '要先成立' : '要先弄清'}</b>{d.unknown}</span></p>}
    <div className="emw-scores"><Score label="价值" value={d.value} /><Score label="难度" value={d.difficulty} />{d.refs.length > 0 && <span className="emw-dots" title={`${d.refs.length} 段依据`}>{tones.map(t => <i key={t} style={{ background: t }} />)}<em>{d.refs.length} 段</em></span>}</div>
    {(session.canEdit || kids > 0) && <footer>
      {session.canEdit && <button type="button" className="nodrag" data-testid="add-note" onClick={event => { event.stopPropagation(); patch({ selected: d.id }); toComposer('note-text'); }}><PencilLine size={14} aria-hidden />{d.notes.length ? `带着 ${d.notes.length} 句` : '说一句'}</button>}
      {kids > 0 ? <span className="emw-down" data-testid="kid-count">往下 {kids} 条</span> : explore}
    </footer>}
    <Dock id="l" type="source" side={Position.Left} style={{ top: 104 }} /><Dock id="r" type="source" side={Position.Right} style={{ top: 104 }} />
    <Dock id="c" type="source" side={Position.Bottom} /><Dock id="b" type="source" side={Position.Bottom} style={spine} />
  </article>;
});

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
    <Dock type="target" side={Position.Top} style={d.kind ? { top: -34 } : { left: 50, top: -34 }} />
    <DreamFace /><small className="emw-kind" role="status">正在想第 {run.landed + 1} 条，共 {run.expected} 条</small>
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
  const mid = (sourceY + targetY) / 2;
  return <path d={`M${sourceX} ${sourceY}C${sourceX} ${mid} ${targetX} ${mid} ${targetX} ${targetY}`} className="emw-strand" pathLength={1} style={{ stroke: data!.color as string }} />;
}
const nodeTypes = { origin: OriginNode, slot: SlotNode, emergence: DirectionNode, shelf: ShelfNode, ghost: GhostNode };
const edgeTypes = { strand: StrandEdge, twig: TwigEdge, join: JoinEdge, branch: BranchEdge };

const tonesOf = (s: Session, refs: EmergenceRef[]) => { const all = [...new Set(refs.map(r => toneVar(s, r.materialId)))]; return all.length ? all : ['var(--border-default)']; };
const planetVar = (s: Session, d: Direction) => `var(--emw-planet-${planetOf(s, d)})`;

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
  /* 展开哪一支：点到哪条就是哪条，正在往下想的那条先展开，都没有就停在最近拆出来的那一层。关掉右侧也不收起 */
  const [chosen, setChosen] = useState(() => latestOpen(session));
  const exploring = growing?.kind === 'explore' ? growing.nodeId : undefined;
  useEffect(() => { if (selected && session.directions.some(d => d.id === selected)) setChosen(selected); }, [selected, session.directions]);
  useEffect(() => { if (exploring) setChosen(exploring); }, [exploring]);
  const open = exploring ?? chosen;
  /* 每一层都是完整的卡，放不下就按原大看一部分，往下拖 */
  const target = useMemo(() => layoutTree({ directions, works }, ghost, id => sizes.get(id)?.height, open), [directions, works, ghost, sizes, open]);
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
      return edges.push({ id: `${parent.id}>${d.id}`, source: shelf ? shelfOf(parent.id) : parent.id, ...(shelf ? {} : { sourceHandle: 'c' }), target: d.id, type: 'branch', data: { color: planetVar(session, parent) } });
    };
    const path = new Set(pathTo(session, open));
    for (const d of session.directions) {
      if (!target.has(d.id)) continue;
      nodes.push({ ...base(d.id), type: 'emergence', ariaLabel: d.title, selected: selected === d.id, data: { direction: d, tones: tonesOf(session, d.refs), onPath: path.has(d.id) } satisfies DirectionData });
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
    return { nodes, edges: edges.map(e => dark.has(e.target) ? { ...e, className: 'emw-dim' } : e) };
  }, [lit, session, selected, ghost, draft, growing, sizes, moved, target, glide, open]);

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    const measured = changes.filter(c => c.type === 'dimensions' && c.dimensions), dragged = changes.filter(c => c.type === 'position' && c.position);
    if (measured.length) setSizes(old => { const next = new Map(old); for (const c of measured) if (c.type === 'dimensions' && c.dimensions) next.set(c.id, c.dimensions); return next; });
    if (dragged.length) setMoved(old => { const next = new Map(old); for (const c of dragged) if (c.type === 'position' && c.position) next.set(c.id, c.position); return next; });
  }, []);

  /* 只在换了一棵树、开始或结束生成、右侧开合时重新取景；生成过程中镜头不动 */
  const scene = `${session.id}|${narrow}|${growing ? `${growing.id}` : session.directions.length}|${session.directions.filter(isMain).length}|${session.works.length}|${sizes.size > 0}`;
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
  const latest = useRef({ target, sizes, focus, dense, picked: selected });
  latest.current = { target, sizes, focus, dense, picked: selected };
  const held = useRef(moved); held.current = moved;
  /* 这张卡整个露出来的镜头。外圈最宽的是论点拖在上面的时候，按那时候留 */
  /** 一块地方整个露出来：离画布的边有空，不压在浮着的东西下面 */
  const bare = useCallback((view: Viewport, card: { l: number; t: number; r: number; b: number }) => {
    const { width, height } = store.getState(), map = document.querySelector('[data-testid=direction-map]')!.getBoundingClientRect();
    const over = [...document.querySelectorAll('.emw-tree, .emw-mini, .emw-zoom')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0).map(r => ({ l: r.left - map.left, t: r.top - map.top, r: r.right - map.left, b: r.bottom - map.top }));
    return reveal(view, card, { width, height, below: latest.current.dense ? 92 : 14, over });
  }, [store]);
  const shown = useCallback((view: Viewport, id?: string): Viewport => {
    const { width, nodeLookup } = store.getState(), now = latest.current, node = id ? nodeLookup.get(id) : undefined, box = id ? now.target.get(id) : undefined;
    if (!id || !box || !width) return view;
    const at = held.current.get(id) ?? box, ring = 10, planet = node?.type === 'emergence' || node?.type === 'ghost' ? 34 : 0;
    return bare(view, id === 'origin' ? { l: at.x + box.w / 2 - 62, t: at.y, r: at.x + box.w / 2 + 62, b: at.y + 138 }
      : { l: at.x - ring, t: at.y - ring - planet, r: at.x + box.w + ring, b: at.y + (now.sizes.get(id)?.height ?? 90) + ring });
  }, [store, bare]);
  /* 点开一张，先把它自己整个露出来；连下一层一起也放得下、它自己还露全，镜头就带上下一层。键盘走过去只露出那一张 */
  const show = useCallback((id: string, down = true) => {
    const view = flow.getViewport(), now = latest.current, at = now.target.get(id), height = (k: string) => now.sizes.get(k)?.height ?? 300;
    const row = !down || !at ? [] : kidsOf(session, id).filter(k => now.target.has(k.id)).map(k => ({ id: k.id, ...now.target.get(k.id)! }));
    const card = shown(view, id), both = row.length ? bare(card, { l: Math.min(at!.x, ...row.map(b => b.x)) - 10, t: at!.y - 44, r: Math.max(at!.x + at!.w, ...row.map(b => b.x + b.w)) + 10, b: Math.max(...row.map(b => b.y + height(b.id))) + 10 }) : card;
    const next = shown(both, id) === both ? both : card;
    if (next !== view) void flow.setViewport(next, { duration: isStill() ? 0 : 260 });
  }, [flow, shown, bare, session]);
  /* 按最终位置取景，不按滑到一半的位置。点「整理」就是要看整棵 */
  const frame = useCallback((all = false) => {
    const { width, height } = store.getState(), now = latest.current;
    if (!width || !now.target.size) return;
    const room = { width, height, card: cardSize(), dense: now.dense }, size = (id: string) => now.sizes.get(id)?.height;
    void flow.setViewport(all ? wholeView(now.target, size, room) : shown(openingView(now.target, size, room, now.focus), now.picked), { duration: isStill() ? 0 : 420 });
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
    if (id && el.matches(':focus-visible')) requestAnimationFrame(() => { pane.scrollTo(0, 0); show(id, false); });
  };
  const tidy = () => { setMoved(new Map()); frame(true); };

  return (
    <>
      <ReactFlow data-armed={armed ? '' : undefined} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange} nodeDragThreshold={5}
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
