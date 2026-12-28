import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { CheckCircle2, Circle, CircleDashed, CircleDot, CircleUserRound, Clock3, Layers2, ShieldAlert } from 'lucide-react';
import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import type { HealingLiveIssue } from '../../../../src/shared/healing';
import { lanes, issueTitle, orderLane } from './healing-live';
import { number, sourcesByKey, statesByKey } from './HealingFlow';

const labels = { waiting: '待处理', running: '诊断中', done: '已诊断' };
const icons = { waiting: Circle, running: CircleDot, done: CheckCircle2 };
const empty = {
  waiting: '当前没有等待处理的问题',
  running: 'Agent 领取后会出现在这里',
  done: '完成诊断后可查看证据与建议',
};

type Position = { left: number; top: number; width: number; height: number; stage: string; visible: boolean };

/** FLIP in board coordinates. An inert copy can cross the three independent scroll clips.
 * Only a new server snapshot can trigger a transfer. Never animate a filter or a resize. */
function useTransfers(asOf: number, filters: string) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<{ asOf: number; filters: string; width: number; height: number; cards: Map<string, Position> }>();
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const box = root.getBoundingClientRect();
    const old = previous.current;
    const cards = new Map<string, Position>();
    const animations: Animation[] = [];
    const copies: HTMLElement[] = [];
    const enabled = old && old.filters === filters && old.asOf < asOf && old.width === box.width && old.height === box.height
      && !document.hidden && !reducedSurfaceMotion() && typeof root.animate === 'function' && box.width > 0;
    let flying = 0;
    for (const column of root.querySelectorAll<HTMLElement>('.pulse-cards')) {
      const clip = column.getBoundingClientRect();
      for (const card of column.querySelectorAll<HTMLElement>('[data-issue]')) {
        const id = card.dataset.issue!;
        const rect = card.getBoundingClientRect();
        const visible = rect.top < clip.bottom && rect.bottom > clip.top && rect.bottom > 0 && rect.top < window.innerHeight;
        const current = { left: rect.left - box.left, top: rect.top - box.top,
          width: rect.width, height: rect.height, stage: card.dataset.stage!, visible };
        cards.set(id, current);
        const last = old?.cards.get(id);
        if (!enabled || !last?.visible || !visible) continue;
        const x = last.left - current.left;
        const y = last.top - current.top;
        if (Math.abs(x) < 2 && Math.abs(y) < 2) continue;
        if (last.stage === current.stage || Math.abs(x) < 2) {
          if (Math.abs(y) < rect.height * 3) animations.push(card.animate([
            { transform: `translateY(${y}px)` }, { transform: 'none' },
          ], { duration: 320, easing: 'cubic-bezier(.22,.8,.24,1)' }));
          continue;
        }
        if (flying++ >= 4) continue;
        const copy = card.cloneNode(true) as HTMLElement;
        copy.removeAttribute('data-issue');
        copy.setAttribute('aria-hidden', 'true');
        copy.inert = true;
        copy.classList.add('pulse-transfer');
        Object.assign(copy.style, { left: current.left + 'px', top: current.top + 'px',
          width: current.width + 'px', height: current.height + 'px' });
        root.appendChild(copy);
        copies.push(copy);
        // A fast local diagnosis may start and finish entirely between two polls.
        const through = last.stage === 'queued' && current.stage === 'diagnosed' && card.dataset.started === 'true';
        const timing: KeyframeAnimationOptions = {
          duration: through ? 1_100 : 780,
          // Leave room for the previous task to exit the running lane.
          delay: current.stage === 'diagnosing' ? 180 : 0,
          fill: 'backwards',
        };
        const travel = copy.animate([
          { transform: `translate(${x}px,${y}px)`, offset: 0 },
          { transform: `translate(${x * .5}px,${y * .5 - 10}px) scale(1.025) rotate(1deg)`, offset: .45 },
          ...(through ? [{ transform: `translate(${x * .47}px,${y * .47 - 10}px) scale(1.025) rotate(1deg)`, offset: .57 }] : []),
          { transform: 'none', offset: 1 },
        ], { ...timing, easing: 'cubic-bezier(.35,.2,.3,1)' });
        const reveal = card.animate([{ opacity: 0 }, { opacity: 1 }], { ...timing, easing: 'steps(1, end)' });
        animations.push(travel, reveal);
        travel.onfinish = () => copy.remove();
      }
    }
    previous.current = { asOf, filters, width: box.width, height: box.height, cards };
    const invalidate = () => { previous.current = undefined; };
    root.addEventListener('scroll', invalidate, true);
    return () => {
      root.removeEventListener('scroll', invalidate, true);
      for (const animation of animations) animation.cancel();
      for (const copy of copies) copy.remove();
    };
  }, [asOf, filters]);
  return ref;
}

interface Props {
  rows: HealingLiveIssue[];
  asOf: number;
  filters: string;
  compact: boolean;
  highlight?: string;
  onHighlight: (id?: string) => void;
  onPick: (issue: HealingLiveIssue) => void;
}

function stageLabel(row: HealingLiveIssue) {
  if (row.state === 'queued' && row.attempts) return '等待重试';
  if (row.state === 'diagnosed' && row.lastSuccessAt && row.lastSuccessAt > row.lastSeenAt) return '后续成功';
  return statesByKey[row.state];
}

const Ticket = memo(function Ticket({ issue, active, onPick, onHighlight }: Pick<Props, 'onHighlight' | 'onPick'> & {
  issue: HealingLiveIssue; active: boolean;
}) {
  const { state, source, priority, count, id, branchId, projectId } = issue;
  const Icon = { queued: Circle, diagnosing: CircleDashed, diagnosed: CheckCircle2,
    watching: Clock3, 'needs-human': ShieldAlert }[state];
  const name = issueTitle(issue);
  const context = branchId || projectId || 'CDS 全局';
  return <button className="pulse-ticket" data-issue={id} data-stage={state} data-active={active}
    data-started={issue.startedAt != null} onClick={() => onPick(issue)}
    title={`${name} · ${context} · ${stageLabel(issue)} · 共 ${number(count)} 次`}
    onPointerEnter={() => onHighlight(id)} onPointerLeave={() => onHighlight()}
    onFocus={() => onHighlight(id)} onBlur={() => onHighlight()}>
    <span className="pulse-ticket-top"><code>{id.slice(0, 8)}</code><span>{context}</span>
      <i data-source={source} aria-hidden="true" /></span>
    <strong><Icon size={14} /><span>{name}</span></strong>
    <span className="pulse-ticket-bottom">
      <b data-rank={priority}>P{priority}</b>
      <span className="pulse-kind" data-source={source}>{sourcesByKey[source]}</span>
      <span><Layers2 size={12} />{number(count)}</span>
      <span className="pulse-outcome">{stageLabel(issue)}</span>
    </span>
  </button>;
});

export function HealingLanes({ rows, asOf, filters, compact, highlight, ...actions }: Props) {
  const ref = useTransfers(asOf, filters);
  const columns = useMemo(() => lanes.map(lane => ({ lane, items: orderLane(lane, rows) })), [rows]);
  return <div ref={ref} className="pulse-lanes" data-compact={compact}>
    {columns.map(({ lane, items }) => {
      const Icon = icons[lane];
      return <section className="pulse-lane" data-lane={lane} key={lane} aria-label={labels[lane]}>
        <h2><Icon size={15} />{labels[lane]} <b>{number(items.length)}</b>
          {lane === 'running' && <CircleUserRound className="pulse-agent" aria-label="只读 Agent" size={15} />}</h2>
        <div className="pulse-cards">
          {items.map(issue => <Ticket key={issue.id} issue={issue} active={highlight === issue.id} {...actions} />)}
          {!items.length && <p className="pulse-empty">{empty[lane]}</p>}
        </div>
      </section>;
    })}
  </div>;
}
