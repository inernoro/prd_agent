import { useState } from 'react';
import { useReactFlow, useStore } from '@xyflow/react';
import { ArrowUpRight, CornerLeftUp } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import type { EmergenceWorkKind } from '@/services/contracts/emergence';
import { moveOf, WORK_LABEL, type Direction } from './model';
import { OutletArt } from './FlatArt';
import { DirectionFace } from './Stars';
import { OUTLETS, WORK_REGISTRY } from '@/components/emergence/works';
import { useOpenWork } from './pieces';
import { Slide } from './Slide';
import { useSession, useWorkbench } from './store';

/** 一条方向能做成什么。做过的带一个点，再点就是打开它 */
export function Outlets({ direction: d }: { direction: Direction }) {
  const session = useSession();
  const make = useWorkbench(s => s.make), move = useWorkbench(s => s.move);
  const way = moveOf(session, d), up = session.directions.find(x => x.id === d.parentId);
  const open = useOpenWork();
  const [making, setMaking] = useState<EmergenceWorkKind>();
  const go = async (kind: EmergenceWorkKind) => {
    const had = session.works.find(w => w.nodeId === d.id && w.kind === kind);
    /* 做好的直接打开；没做好或被删的先问服务端要最新的那一件 */
    if (had && had.state !== 'draft' && had.state !== 'gone') return void open(had);
    setMaking(kind);
    const work = await make(d.id, kind);
    setMaking(undefined);
    if (!work) return;
    /* 存条目是一下子的事，人留在画布上；要换一个库，打开条目再换 */
    if (kind === 'knowledge') toast.success(work.stateLabel, '就挂在这条方向下面，点开可以换一个知识库'); else void open(work);
  };
  return <Slide className="emw-outlets" role="toolbar" aria-label={`把「${d.title}」做成什么`}>
    {OUTLETS.map(g => <span key={g.name} role="group" aria-label={g.name}>{g.kinds.map(kind => {
      const work = session.works.find(w => w.nodeId === d.id && w.kind === kind);
      return <button type="button" key={kind} data-testid={`make-${kind}`} data-made={work?.state} disabled={Boolean(making)} title={work ? `打开，${work.stateLabel}` : WORK_REGISTRY[kind].action} onClick={() => void go(kind)}>
        {making === kind ? <MapSpinner size={20} /> : <OutletArt kind={kind} />}{WORK_LABEL[kind]}</button>;
    })}</span>)}
    {way && up && <span role="group" aria-label="在树上的位置">{way === 'demote'
      ? <button type="button" data-testid="demote" title={`收回到「${up.title}」下面`} onClick={() => void move(d.id, false)}><CornerLeftUp size={20} aria-hidden />收回</button>
      : <button type="button" data-testid="promote" title="升为主方向，有自己的一列" onClick={() => void move(d.id, true)}><ArrowUpRight size={20} aria-hidden />升级</button>}</span>}
  </Slide>;
}

type Rect = { l: number; t: number; r: number; b: number };
const hit = (a: Rect, b: Rect) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.l, b.l)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.t, b.t));
const BAR_H = 62, FACE = 34;
/* 每个按钮 48，组间和两头的留白 */
const BAR_W = OUTLETS.reduce((n, g) => n + g.kinds.length * 48, 0) + (OUTLETS.length - 1) * 10 + 8;
/**
 * 点中一条方向，操作条就浮在它旁边，大小不随画布缩放。
 * 先试上面，再试下面，左中右各试一次。都会压住别的卡时，停到画布底部，并写上是哪一条。
 */
export function NodeBar({ direction }: { direction: Direction }) {
  const flow = useReactFlow(), session = useSession();
  const [vx, vy, zoom] = useStore(s => s.transform), width = useStore(s => s.width), height = useStore(s => s.height);
  /* 位置和高度都取画布上真实的那一份，拖动、让位时跟着走 */
  useStore(s => s.nodes);
  const nodes = flow.getNodes(), me = nodes.find(n => n.id === direction.id);
  const rect = (n: typeof nodes[number]): Rect => {
    const l = n.position.x * zoom + vx, t = n.position.y * zoom + vy, w = Number(n.style?.width ?? n.measured?.width ?? 0), face = n.type === 'emergence' && (n.data as { depth?: number }).depth === 0 ? FACE : 0;
    return { l, t: t - face * zoom, r: l + w * zoom, b: t + (n.measured?.height ?? 90) * zoom };
  };
  if (!me?.measured?.height || !width) return null;
  const own = rect(me), w = BAR_W + (moveOf(session, direction) ? 58 : 0), others = nodes.filter(n => n !== me).map(rect);
  /* 左上的说明、右上的小地图和「整理」在哪就避开哪：它们随窗口宽窄会挪、会收起 */
  const map = document.querySelector('[data-testid=direction-map]')?.getBoundingClientRect();
  const keep: Rect[] = !map ? [] : [...document.querySelectorAll('.emw-tree, .emw-mini, .emw-zoom')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0)
    .map(r => ({ l: r.left - map.left, t: r.top - map.top, r: r.right - map.left, b: r.bottom - map.top }));
  const spots = [own.t - BAR_H - 8, own.b + 8].flatMap((t, side) => [own.l - 6, (own.l + own.r - w) / 2, own.r - w + 6].map((x, i) => {
    const l = Math.max(8, Math.min(width - w - 8, x)), box = { l, t, r: l + w, b: t + BAR_H };
    const over = [...others, ...keep, own].reduce((n, o) => n + hit(box, o), 0), out = Math.max(0, 6 - t) + Math.max(0, t + BAR_H + 6 - height);
    return { l, t, side, over: over + out * w, cost: over + out * w + side * 260 + i * 40 };
  })).sort((a, b) => a.cost - b.cost);
  const at = spots[0], dock = at.over > 90;
  if (own.r < 0 || own.l > width || own.b < 0 || own.t > height) return null;
  return <div className="emw-bar" data-testid="node-bar" data-side={dock ? 'dock' : at.side ? 'below' : 'above'} key={`${direction.id}${dock}`} style={dock ? undefined : { width: w, transform: `translate(${Math.round(at.l)}px, ${Math.round(at.t)}px)` }}>
    <div>{dock && <strong><DirectionFace session={session} direction={direction} size={26} /><span>{direction.title}</span></strong>}<Outlets direction={direction} /></div></div>;
}
