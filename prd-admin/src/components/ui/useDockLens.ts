import { useLayoutEffect, useRef } from 'react';

/** 镜片只在四个页面入口间移动。中间的插槽可能由当前页面替换，始终交给它自己处理。 */
export function useDockLens(pathname: string) {
  const railRef = useRef<HTMLDivElement>(null);
  const sync = useRef<(pending?: HTMLButtonElement) => void>();

  useLayoutEffect(() => {
    const rail = railRef.current!;
    const lens = rail.querySelector<HTMLElement>('.mobile-dock-marker')!;
    const tabs = Array.from(rail.querySelectorAll<HTMLButtonElement>('.mobile-dock-tab'));
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let centers: number[] = [];
    let width = 0, track = 0;
    let x = 0, target = 0, velocity = 0, press = 0;
    let frame = 0, last = 0;
    let gesture: { id: number; start: number; offset: number; moved: boolean; left: number } | null = null;
    let skipClick = false;

    function draw() {
      const stretch = Math.min(.16, Math.abs(velocity) / width * .009);
      lens.style.transform = `translate3d(${x - width / 2}px,0,0) scale(${1 + stretch + press * .055},${1 - stretch * .65 + press * .055})`;
      lens.style.setProperty('--glint', `${(x / track - .13) * 42 + press * 11}deg`);
      tabs.forEach((tab, i) => tab.toggleAttribute('data-under-lens', Math.abs(x - centers[i]) < width / 2));
    }

    function step(now: number) {
      frame = 0;
      const dt = Math.max(.001, Math.min(.032, (now - last) / 1000));
      last = now;
      const down = gesture ? 1 : 0;
      // 跟手时收紧弹簧，松手后放松阻尼。分步积分使低帧率下也能稳定停住。
      for (let i = 0; i < 4; i++) {
        velocity += ((target - x) * (down ? 2100 : 610) - velocity * (down ? 80 : 34)) * dt / 4;
        x += velocity * dt / 4;
      }
      press += (down - press) * (1 - Math.exp(-dt * 19));
      if (Math.abs(target - x) > .04 || Math.abs(velocity) > .15 || Math.abs(down - press) > .002) {
        frame = requestAnimationFrame(step);
      } else {
        x = target;
        velocity = 0;
        press = down;
      }
      draw();
    }

    function move(to: number | undefined, immediate = false) {
      if (to == null || !width) {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        lens.hidden = true;
        tabs.forEach(tab => tab.removeAttribute('data-under-lens'));
        return;
      }
      target = to;
      if (lens.hidden || immediate || reduced?.matches) {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        lens.hidden = false;
        x = target;
        velocity = press = 0;
        draw();
      } else if (!frame) {
        last = performance.now() - 8;
        frame = requestAnimationFrame(step);
      }
    }

    const active = () => tabs.findIndex(tab => tab.hasAttribute('aria-current'));
    function measure() {
      const box = rail.getBoundingClientRect();
      track = box.width;
      width = tabs[0].getBoundingClientRect().width;
      lens.style.width = `${width}px`;
      centers = tabs.map(tab => tab.getBoundingClientRect().left - box.left + width / 2);
      gesture = null;
      move(centers[active()], true);
    }

    function down(e: PointerEvent) {
      if (!e.isPrimary || e.button !== 0 || gesture || !width) return;
      skipClick = false;
      const tab = (e.target as Element).closest<HTMLButtonElement>('.mobile-dock-tab');
      if (!tab) return;
      const left = rail.getBoundingClientRect().left;
      const index = tabs.indexOf(tab);
      gesture = { id: e.pointerId, start: e.clientX, left, moved: false,
        offset: index === active() ? e.clientX - left - centers[index] : 0 };
      tab.setPointerCapture(e.pointerId);
      move(centers[index]);
    }
    function drag(e: PointerEvent) {
      if (!gesture || gesture.id !== e.pointerId) return;
      if (!gesture.moved && Math.abs(e.clientX - gesture.start) < 5) return;
      gesture.moved = true;
      move(Math.max(centers[0], Math.min(centers[centers.length - 1], e.clientX - gesture.left - gesture.offset)));
    }
    function finish(e: PointerEvent) {
      if (!gesture || gesture.id !== e.pointerId) return;
      const moved = gesture.moved;
      gesture = null;
      skipClick = moved;
      // 先复位取消或抽屉类手势。真正切页的点击会立即指定目标，不等懒加载结束。
      const released = target;
      move(centers[active()]);
      if (moved && e.type === 'pointerup') {
        const next = centers.reduce((best, c, i) => Math.abs(c - released) < Math.abs(centers[best] - released) ? i : best, 0);
        // 共用点击入口的路由、首页抽屉及权限逻辑。取消和拖回原位不重触发当前页面。
        if (next !== active()) tabs[next].click();
      }
    }
    function click(e: MouseEvent) {
      if (!skipClick || !e.detail) return;
      skipClick = false;
      e.preventDefault();
      e.stopPropagation();
    }

    sync.current = pending => {
      gesture = null;
      move(centers[pending ? tabs.indexOf(pending) : active()]);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(rail);
    rail.addEventListener('pointerdown', down);
    rail.addEventListener('pointermove', drag);
    rail.addEventListener('pointerup', finish);
    rail.addEventListener('pointercancel', finish);
    rail.addEventListener('lostpointercapture', finish);
    rail.addEventListener('click', click, true);
    return () => {
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      rail.removeEventListener('pointerdown', down);
      rail.removeEventListener('pointermove', drag);
      rail.removeEventListener('pointerup', finish);
      rail.removeEventListener('pointercancel', finish);
      rail.removeEventListener('lostpointercapture', finish);
      rail.removeEventListener('click', click, true);
    };
  }, []);

  useLayoutEffect(() => sync.current?.(), [pathname]);
  return { railRef, select: (tab: HTMLButtonElement) => sync.current?.(tab) };
}
