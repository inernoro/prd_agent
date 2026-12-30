import { useLayoutEffect, useState, type CSSProperties } from 'react';
import { ViewportPortal } from '@xyflow/react';
import type { EmergenceRun } from '@/services/contracts/emergence';
import { kidsOf, type Direction, type Session } from './model';
import { DirectionFace, planetOf } from './Stars';
import { branchSeat, shelfOf, ROW_GAP, type Box, type BranchPlan } from './treeLayout';
import './branchFlight.css';

type Batch = BranchPlan & { known: Set<string> };
type Point = { x: number; y: number };

/** 只记录当前这次探索。最后一个方向常和结束事件一起抵达，留到星球落稳再收掉空位。 */
export function useBranchPlan(run: EmergenceRun | undefined, directions: Direction[]) {
  const [plan, setPlan] = useState<Batch>();
  const parent = run?.kind === 'explore' ? run.nodeId : undefined;
  const id = run?.id, count = run?.expected;
  useLayoutEffect(() => {
    if (parent && id) {
      if (id !== plan?.id) setPlan({
        id, parent, expected: Math.min(3, Math.max(count || 1, 1)),
        known: new Set(kidsOf({ directions },parent,id).map(d => d.id)),
      });
    } else if (plan) {
      if (id || !directions.some(d => d.runId === plan.id)) { setPlan(undefined); return; }
      const end = window.setTimeout(() => setPlan(undefined), 1720);
      return () => clearTimeout(end);
    }
  }, [id, parent, count, plan, directions]);
  return plan;
}

export function branchCurve(start: Point, end: Point, out?: Point, into?: Point) {
  const mid = (start.y + end.y) / 2;
  if (!out && !into) return `C${start.x} ${mid} ${end.x} ${mid} ${end.x} ${end.y}`;
  const bend = end.y - ROW_GAP / 2;
  return (out ? `V${out.y}H${out.x}` : '') + `V${into?.y ?? bend}H${into?.x ?? end.x}`
    + (into ? `V${bend}H${end.x}` : '') + `V${end.y}`;
}

type Props = {
  plan: Batch; session: Session; run?: EmergenceRun; boxes: Map<string, Box>;
  sizes: ReadonlyMap<string, { height: number }>; moved: ReadonlyMap<string, Point>;
};

/** 和 React Flow 共用一张画布。起点为父卡行星的圆心，沿卡片外侧到出线口，再沿真实分支落入子卡。 */
export function BranchFlight({ plan, session, run, boxes, sizes, moved }: Props) {
  const parent = session.directions.find(d => d.id === plan.parent), box = boxes.get(plan.parent);
  if (!box || !parent) return null;
  const here = moved.get(parent.id) ?? box;
  const shelf = shelfOf(parent.id), tail = boxes.has(shelf) ? shelf : parent.id;
  const foot = boxes.get(tail)!, placed = moved.get(tail) ?? foot;
  const dock = { x: placed.x + foot.w / 2, y: placed.y + (sizes.get(tail)?.height ?? 300) };
  const left = here.x - 10;
  const source = `M${here.x + 31} ${here.y + 28} Q${left} ${here.y + 28} ${left} ${here.y + 72}`
    + `V${dock.y - 34} Q${left} ${dock.y + 6} ${left + 46} ${dock.y + 6} H${dock.x - 16} Q${dock.x} ${dock.y + 6} ${dock.x} ${dock.y + 12}`;
  const kids = kidsOf(session, parent.id, plan.id);
  const writing = run?.id === plan.id ? boxes.get(branchSeat(plan.id,kids.length)) : undefined;
  const childPath = (dest: Box, id?: string) => {
    const at = id && moved.has(id) ? moved.get(id)! : dest;
    const turns = !moved.has(parent.id) && !moved.has(shelf) && (!id || !moved.has(id));
    return source + branchCurve(dock, { x: at.x + 31, y: at.y }, turns ? box.out : undefined, turns ? dest.into : undefined) + 'v28';
  };
  return <ViewportPortal>
    <div className="emw-branch-fx" style={{ '--source': `var(--emw-planet-${planetOf(session,parent)})` } as CSSProperties} aria-hidden="true">
      {writing && <div key={kids.length} className="emw-bud" style={{ left: writing.x + 31, top: writing.y + 28 }}>
        <i /><span>{run?.draftTitle || `正在探索第 ${kids.length + 1} 个方向`}</span>
      </div>}
      {writing && <div className="emw-stream" key={`stream-${kids.length}`}>
        <svg width="1" height="1">
          <path d={childPath(writing)} pathLength={1} />
          <path d={childPath(writing)} pathLength={1} />
        </svg>
        <div className="emw-bud-light" style={{ offsetPath: `path("${childPath(writing)}")` }} />
      </div>}
      {kids.filter(d => !plan.known.has(d.id)).map((kid, index) => {
        const dest = boxes.get(kid.id);
        if (!dest) return null;
        const path = childPath(dest,kid.id);
        return <div className="emw-branch-flight" key={kid.id} data-child={kid.id}
          style={{ '--wait': `${index * 110}ms`, '--route': `path("${path}")`, '--tint': `var(--emw-planet-${planetOf(session,kid)})` } as CSSProperties}>
          <svg width="1" height="1"><path d={path} pathLength={1} /><path d={path} pathLength={1} /></svg>
          <div className="emw-branch-seed"><DirectionFace session={session} direction={kid} size={28} /></div>
        </div>;
      })}
    </div>
  </ViewportPortal>;
}
