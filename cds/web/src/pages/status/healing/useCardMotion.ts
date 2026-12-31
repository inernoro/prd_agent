import { useEffect, useLayoutEffect, useRef } from 'react';

type Position = { x: number; y: number; lane: string; height: number; width: number };
/** Track position by incident, not row. The moving element is only a visual clone; state has already advanced. */
export function useCardMotion(signature: string, animate: boolean, follow?: string) {
  const flights = useRef(new Map<string, HTMLButtonElement>());
  const clear = () => {
    for (const el of flights.current.values()) el.remove();
    flights.current.clear();
  };
  const root = useRef<HTMLDivElement>(null);
  const previous = useRef(new Map<string, Position>());
  useEffect(() => {
    const host = root.current;
    if (!host) return;
    const reset = () => {
      previous.current.clear();
      clear();
      host.querySelectorAll('button[data-case]').forEach(button => button.getAnimations().forEach(a => a.cancel()));
    };
    host.addEventListener('scroll', reset, true);
    window.addEventListener('resize', reset);
    return () => { clear(); host.removeEventListener('scroll', reset, true); window.removeEventListener('resize', reset); };
  }, []);
  useLayoutEffect(() => {
    const host = root.current;
    if (!host || !Element.prototype.animate) return;
    const old = previous.current;
    const cards = Array.from(host.querySelectorAll<HTMLButtonElement>('button[data-case]'));
    // Only fly between visible columns. Let CSS decide when the board stacks vertically.
    if (!animate || matchMedia('(prefers-reduced-motion: reduce)').matches || getComputedStyle(host).display !== 'grid') {
      old.clear();
      clear();
      for (const el of cards) el.getAnimations().forEach(a => a.cancel());
      return;
    }
    const floor = host.getBoundingClientRect();
    const next = new Map<string, Position>();
    for (const el of cards) {
      const container = el.parentElement!;
      const lane = container.getBoundingClientRect();
      next.set(el.dataset.case!, { lane: el.dataset.phase!, width: el.offsetWidth, height: el.offsetHeight,
        x: lane.left - floor.left + el.offsetLeft, y: lane.top - floor.top + el.offsetTop - container.scrollTop });
    }
    previous.current = next;
    if (!old.size) return;
    for (const [key, ghost] of flights.current) {
      if (!next.has(key) || !ghost.isConnected) { ghost.remove(); flights.current.delete(key); }
    }
    for (const el of cards) {
      const id = el.dataset.case!;
      const from = old.get(id), to = next.get(id)!;
      if (to.y > floor.height + 1 || to.y < 0) continue;
      if (!from || from.lane === to.lane) {
        const offset = !from ? -12 : from.y - to.y;
        if (!offset) continue;
        const ghost = flights.current.get(id);
        const moving = ghost ?? el;
        // When a new ticket enters above the destination during a flight, move the landing slot too.
        if (ghost) ghost.style.top = to.y + 'px';
        const dy = offset + parseFloat(getComputedStyle(moving).translate.split(' ')[1] ?? '0');
        moving.animate([{ translate: '0px ' + dy + 'px' }, { translate: '0px 0px' }],
          { duration: 270, easing: 'cubic-bezier(.19,.68,.24,1)' });
        if (!from) el.animate([{ opacity: .12 }, { opacity: 1 }], { duration: 260 });
        continue;
      }
      // Never invent a flight from an off-screen card, or stack two incoming flights on one slot.
      if (from.lane === 'restored' || to.lane === 'waiting' || (follow && follow !== id)
          || from.y < 0 || from.y > floor.height - from.height / 2
          || Array.from(flights.current.values()).some(el => el.dataset.phase === to.lane)) {
        el.animate([{ opacity: .1 }, { opacity: 1 }], { duration: 290 });
        continue;
      }
      const ghost = el.cloneNode(true) as HTMLButtonElement;
      ghost.removeAttribute('data-case');
      ghost.tabIndex = -1;
      ghost.inert = true;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.classList.add('mh-flight');
      Object.assign(ghost.style, { top: to.y + 'px', left: to.x + 'px', width: to.width + 'px', height: to.height + 'px' });
      host.appendChild(ghost);
      flights.current.set(id, ghost);
      const dx = from.x - to.x, dy = from.y - to.y;
      const duration = follow ? 745 : 620;
      const flight = ghost.animate([
        { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(1)', opacity: .9, offset: 0 },
        { transform: 'translate(' + (dx * .80) + 'px,' + (dy * .9 - 8) + 'px) scale(1.023) rotate(-1.3deg)', opacity: 1, offset: .22 },
        { transform: 'translate(' + (dx * .25) + 'px,' + (dy * .36 - 6) + 'px) scale(1.036) rotate(1.65deg)', offset: .7 },
        { transform: 'translate(0, 0) scale(1)', opacity: .98, offset: 1 },
      ], { duration, easing: 'cubic-bezier(.32,.03,.3,1)' });
      el.animate([{ opacity: 0 }, { opacity: 0, offset: .85 }, { opacity: 1 }], { duration });
      flight.onfinish = flight.oncancel = () => {
        if (flights.current.get(id) === ghost) flights.current.delete(id);
        ghost.remove();
      };
    }
  }, [signature, animate, follow]);
  return root;
}
