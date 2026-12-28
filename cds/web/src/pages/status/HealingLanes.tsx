import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Circle, CircleDashed, CircleDot, CircleUserRound, Clock3, Layers2, ShieldAlert } from 'lucide-react';
import { reducedSurfaceMotion } from '@/lib/surfaceMotion';
import type { HealingLiveIssue } from '../../../../src/shared/healing';
import { lanes, issueTitle, orderLane, sameIssueDisplay, type Lane } from './healing-live';
import { sameWindow, spacerHeight, usePulseWindow, type PulseWindow } from './usePulseWindow';
import { number, sourcesByKey, statesByKey } from './HealingFlow';

const labels = { waiting: '待处理', running: '诊断中', done: '已诊断' };
const icons = { waiting: Circle, running: CircleDot, done: CheckCircle2 };
const empty = {
  waiting: '当前没有等待处理的问题',
  running: 'Agent 领取后会出现在这里',
  done: '完成诊断后可查看证据与建议',
};

type Slots = Map<string, HTMLDivElement>;
type Column = { lane: Lane; items: HealingLiveIssue[] };
type Position = { left: number; top: number; width: number; height: number; lane: Lane; visible: boolean };
type Move = { card: HTMLElement; last: Position; current: Position; issue: HealingLiveIssue };
type Arrival = { slot: HTMLDivElement; current: Position };

// React keeps one portal per issue, independent of its lane. Move the portal's
// container, keeping the real button, its event handlers and keyboard focus.
function placeSlots(stack: HTMLElement, items: HealingLiveIssue[], slots: Slots) {
  const desired = items.map(issue => slots.get(issue.id)!);
  const members = new Set<Element>(desired);
  let next = stack.firstElementChild;
  for (const slot of desired) {
    // Ignore outgoing cards until their next lane takes them.
    while (next && !members.has(next)) next = next.nextElementSibling;
    if (slot === next) {
      next = next.nextElementSibling;
    } else if (slot.isConnected && 'moveBefore' in stack && typeof stack.moveBefore === 'function') {
      stack.moveBefore(slot, next);
    } else {
      const focus = document.activeElement === slot.firstElementChild ? slot.firstElementChild as HTMLElement : null;
      stack.insertBefore(slot, next);
      focus?.focus({ preventScroll: true });
    }
  }
}

function useTransfers(columns: Column[], slots: Slots, areas: PulseWindow[], asOf: number, filters: string) {
  const previous = useRef<{ asOf: number; filters: string; areas: PulseWindow[]; cards: Map<string, Position> }>();
  const stop = useRef<(lane?: Lane) => void>();
  useLayoutEffect(() => () => {
    stop.current?.();
    stop.current = undefined;
  }, [asOf, filters]);
  useLayoutEffect(() => {
    const old = previous.current;
    if (!areas.length || document.hidden || reducedSurfaceMotion() || typeof Element.prototype.animate !== 'function') {
      stop.current?.();
      previous.current = undefined;
      return;
    }
    // Inserting at the head of a scrolled lane can trigger scroll anchoring.
    // Only end movements touching that lane. Other cards can finish their trips.
    if (old && old.areas !== areas) areas.forEach((area, i) => {
      if (!sameWindow(area, old.areas[i])) stop.current?.(lanes[i]);
    });
    const enabled = old && old.filters === filters && old.asOf < asOf && old.areas === areas;
    const cards = new Map<string, Position>();
    const moves: Move[] = [];
    const arrivals: Arrival[] = [];
    columns.forEach(({ lane, items }, i) => {
      const { first, end, top, left, height, width, stride } = areas[i];
      // Include neighbours just outside the clip so they slide into the gap.
      for (let j = Math.max(0, first - 2); j < Math.min(end + 2, items.length); j++) {
        const issue = items[j];
        const current = { left, top: top + j * stride, width, height, lane, visible: j >= first && j < end };
        cards.set(issue.id, current);
        if (!enabled) continue;
        const last = old.cards.get(issue.id);
        if (!last) {
          if (current.visible) arrivals.push({ slot: slots.get(issue.id)!, current });
          continue;
        }
        const eligible = last.lane === lane ? last.visible || current.visible : last.visible && current.visible;
        if (eligible && (last.lane !== lane || Math.abs(last.top - current.top) >= 2)) {
          const card = slots.get(issue.id)!.firstElementChild as HTMLElement;
          moves.push({ card, current, last, issue });
        }
      }
    });
    previous.current = { asOf, filters, areas, cards };
    if (moves.length) stop.current = animateMoves(moves, arrivals);
  }, [columns, slots, areas, asOf, filters]);
}

function animateMoves(moves: Move[], arrivals: Arrival[]) {
  const animations: { animation: Animation; from: Lane; to: Lane; land?: () => void }[] = [];
  const departures = new Map<Lane, number>();
  let transfers = 0;
  for (const { card, last, current, issue } of moves) {
    const x = last.left - current.left;
    const y = last.top - current.top;
    if (last.lane === current.lane || Math.abs(x) < 2 || transfers >= 4) continue;
    transfers++;
    // Keep a space for the real button while it travels outside the scroll clip.
    // The board is the nearest positioned ancestor, not an individual lane.
    const slot = card.parentElement!;
    slot.style.height = current.height + 'px';
    card.classList.add('pulse-transfer');
    Object.assign(card.style, { left: current.left + 'px', top: current.top + 'px',
      width: current.width + 'px' });
    const through = last.lane === 'waiting' && current.lane === 'done' && issue.startedAt != null;
    const delay = current.lane === 'running' ? 180 : 0;
    departures.set(last.lane, delay + 180);
    // A newly queued high-priority issue may take the exact vacated slot in
    // the same poll. Let the outgoing ticket clear it before filling the gap.
    const incoming = arrivals.find(a => a.current.lane === last.lane && a.current.top === last.top);
    if (incoming) {
      const animation = incoming.slot.animate([
        { visibility: 'hidden', opacity: 0, transform: 'translateY(.5rem)' },
        { visibility: 'visible', opacity: 1, transform: 'none' },
      ], { duration: 220, delay: delay + 240, fill: 'backwards', easing: 'ease-out' });
      animations.push({ animation, from: last.lane, to: last.lane });
    }
    const travel = card.animate([
      { transform: `translate(${x}px,${y}px)`, offset: 0 },
      { transform: `translate(${x * .5}px,${y * .5 - 10}px) scale(1.025) rotate(1deg)`, offset: .45 },
      ...(through ? [{ transform: `translate(${x * .47}px,${y * .47 - 10}px) scale(1.025) rotate(1deg)`, offset: .57 }] : []),
      { transform: 'none', offset: 1 },
    ], { duration: through ? 1_100 : 780, delay, fill: 'backwards', easing: 'cubic-bezier(.35,.2,.3,1)' });
    const land = () => {
      slot.style.removeProperty('height');
      card.classList.remove('pulse-transfer');
      for (const prop of ['left', 'top', 'width']) card.style.removeProperty(prop);
    };
    travel.onfinish = travel.oncancel = land;
    animations.push({ animation: travel, from: last.lane, to: current.lane, land });
  }
  for (const { card, last, current } of moves) {
    const y = last.top - current.top;
    if (last.lane !== current.lane || Math.abs(y) >= current.height * 3) continue;
    const animation = card.parentElement!.animate([
      { transform: `translateY(${y}px)` }, { transform: 'none' },
    ], { duration: 320, delay: y > 0 ? departures.get(current.lane) ?? 0 : 0,
      fill: 'backwards', easing: 'cubic-bezier(.22,.8,.24,1)' });
    animations.push({ animation, from: last.lane, to: current.lane });
  }
  return (lane?: Lane) => {
    for (const { animation, from, to, land } of animations) {
      if ((lane && lane !== from && lane !== to) || animation.playState === 'idle') continue;
      animation.onfinish = animation.oncancel = null;
      animation.cancel();
      land?.();
    }
  };
}

interface Props {
  rows: HealingLiveIssue[];
  asOf: number;
  filters: string;
  compact: boolean;
  highlight?: string;
  onHighlight: (id?: string) => void;
  onPick: (id: string) => void;
}

function stageLabel(row: HealingLiveIssue) {
  if (row.state === 'queued' && row.attempts) return '等待重试';
  if (row.state === 'diagnosed' && row.lastSuccessAt && row.lastSuccessAt > row.lastSeenAt) return '后续成功';
  return statesByKey[row.state];
}

const Ticket = memo(function Ticket({ issue, active, onPick, onHighlight, slots, spacer }: Pick<Props, 'onHighlight' | 'onPick'> & {
  issue: HealingLiveIssue; active: boolean; slots: Slots; spacer?: number;
}) {
  const { state, source, priority, count, id, branchId, projectId } = issue;
  const [slot] = useState(() => document.createElement('div'));
  useLayoutEffect(() => {
    slot.className = 'pulse-slot';
    slots.set(id, slot);
    return () => { slots.delete(id); slot.remove(); };
  }, [id, slot, slots]);
  const Icon = { queued: Circle, diagnosing: CircleDashed, diagnosed: CheckCircle2,
    watching: Clock3, 'needs-human': ShieldAlert }[state];
  const name = issueTitle(issue);
  const context = branchId || projectId || 'CDS 全局';
  return createPortal(<button className="pulse-ticket" data-issue={id} data-stage={state} data-active={active}
    style={spacer ? { height: spacer } : undefined} onClick={() => onPick(id)}
    aria-label={spacer ? `${id.slice(0, 8)} ${context} ${name} P${priority} ${sourcesByKey[source]} ${number(count)} ${stageLabel(issue)}` : undefined}
    title={`${name} · ${context} · ${stageLabel(issue)} · 共 ${number(count)} 次`}
    onPointerEnter={() => onHighlight(id)} onPointerLeave={() => onHighlight()}
    onFocus={() => onHighlight(id)} onBlur={() => onHighlight()}>
    {!spacer && <>
      <span className="pulse-ticket-top"><code>{id.slice(0, 8)}</code><span>{context}</span>
        <i data-source={source} aria-hidden="true" /></span>
      <strong><Icon size={14} /><span>{name}</span></strong>
      <span className="pulse-ticket-bottom">
        <b data-rank={priority}>P{priority}</b>
        <span className="pulse-kind" data-source={source}>{sourcesByKey[source]}</span>
        <span><Layers2 size={12} />{number(count)}</span>
        <span className="pulse-outcome">{stageLabel(issue)}</span>
      </span>
    </>}
  </button>, slot);
}, (a, b) => a.slots === b.slots && a.onHighlight === b.onHighlight && a.onPick === b.onPick
  && a.spacer === b.spacer && a.active === b.active && sameIssueDisplay(a.issue, b.issue));

export function HealingLanes({ rows, asOf, filters, compact, highlight, ...actions }: Props) {
  const [slots] = useState<Slots>(() => new Map());
  const columns = useMemo(() => lanes.map(lane => ({ lane, items: orderLane(lane, rows) })), [rows]);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const stacks = ref.current!.querySelectorAll<HTMLElement>('.pulse-stack');
    columns.forEach(({ items }, i) => placeSlots(stacks[i], items, slots));
  }, [columns, slots]);
  const areas = usePulseWindow(ref, '.pulse-cards', !!rows.length, compact);
  useTransfers(columns, slots, areas, asOf, filters);
  return <div ref={ref} className="pulse-lanes" data-compact={compact}>
    {columns.map(({ lane, items }) => {
      const Icon = icons[lane];
      return <section className="pulse-lane" data-lane={lane} key={lane} aria-label={labels[lane]}>
        <h2><Icon size={15} />{labels[lane]} <b>{number(items.length)}</b>
          {lane === 'running' && <CircleUserRound className="pulse-agent" aria-label="只读 Agent" size={15} />}</h2>
        <div className="pulse-cards">
          <div className="pulse-stack" />
          {!items.length && <p className="pulse-empty">{empty[lane]}</p>}
        </div>
      </section>;
    })}
    {columns.flatMap(({ items }, i) => items.map((issue, index) => <Ticket key={issue.id} issue={issue}
      slots={slots} spacer={spacerHeight(areas[i], index)} active={highlight === issue.id} {...actions} />))}
  </div>;
}
