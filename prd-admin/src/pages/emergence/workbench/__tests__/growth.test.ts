// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { arrivalTimes, destination, directionArc, ease, growthLayout, orbitProgress } from '../hero/growth';

describe('首页星球长成方向树', () => {
  it('三条同帧到达也依次出现，迟到的结果不会补演或抢跑', () => {
    const roots = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const born = new Map<string, number>();
    expect(arrivalTimes([], born, 500)).toEqual([]);
    const [a, b, c] = arrivalTimes(roots, born, 650);
    expect(a).toBeGreaterThan(1900);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(arrivalTimes(roots, born, 8500)).toEqual([a, b, c]);
    born.clear();
    expect(arrivalTimes(roots.slice(0, 1), born, 5100)).toEqual([5100]);
    expect(arrivalTimes(roots.slice(0, 2), born, 12000)).toEqual([5100, 12000]);
    expect(born.has('c')).toBe(false);
  });

  it('先吸入再移动，旧汇聚的起落节奏不变', () => {
    expect(orbitProgress(.26, true)).toBe(0);
    expect(orbitProgress(.6)).toBe(1);
    expect(orbitProgress(.6, true)).toBeLessThan(.5);
    expect(orbitProgress(1, true)).toBe(1);
    const xs = Array.from({ length: 101 }, (_, i) => orbitProgress(i / 100, true));
    expect([...xs].sort((a,b) => a - b)).toEqual(xs);
  });

  it.each([[375, 580], [390, 736], [801, 680], [1850, 1050]])('在 %i x %i 留出问题和三条方向的位置', (w,h) => {
    const { core, caption, spots } = growthLayout(w, h, w < 768);
    expect(core.y + core.r).toBeLessThan(caption.y);
    expect(spots.every(p => p.y > caption.y && p.x > 0 && p.x < w && p.y < h * .8)).toBe(true);
    expect(spots[0].x).toBeLessThan(spots[1].x);
    expect(spots[1].x).toBeLessThan(spots[2].x);
  });

  it.each([[320, 490], [390, 690], [795, 680], [1500, 810], [2100, 661]])('在 %i x %i 先突出原话，侧翼行星绕开长问题并保持在屏内', (w,h) => {
    const phone = w < 768;
    const idle = growthLayout(w,h,phone,0);
    const open = growthLayout(w,h,phone);
    expect(idle.core.y).toBeGreaterThan(open.core.y);
    expect(idle.caption.y - idle.core.y - idle.core.r).toBeGreaterThan(45);
    const font = phone ? 19 : Math.min(h * .04, 32);
    const titleWidth = Math.min(w * .66, 28 * font);
    const titleHeight = font * 1.42 * (h < 550 ? 1 : 2);
    const size = phone ? 40 : Math.min(76, h * .088);
    for (const side of [-1, 1]) {
      for (let age = 0; age <= 780; age += 10) {
        const { core, caption, spots } = growthLayout(w,h,phone,ease(0,880,side < 0 ? age : age + 800));
        const t = ease(0,780,age);
        const p = directionArc(core, core.r, spots[side+1], side, w, titleWidth, size, phone)(t);
        const dx = Math.max(0, Math.abs(p.x - caption.x) - titleWidth / 2);
        const dy = Math.max(0, Math.abs(p.y - caption.y) - titleHeight / 2);
        const r = size * (.15 + .85*t) / 2;
        expect(Math.hypot(dx,dy)).toBeGreaterThan(r);
        expect(Math.min(p.x,w-p.x)).toBeGreaterThan(r);
        if (t === 1) expect(p).toEqual(spots[side+1]);
      }
    }
  });

  it('使用真实卡片的位置和节点 ID 对齐，保留侧栏和顶部工具栏的偏移', () => {
    const main = document.createElement('main');
    main.className = 'emw';
    main.innerHTML = `<div class="emw-core"></div><div class="emw-canvas">
      <div class="emw-origin"><div class="emw-sun"><span class="emw-star"></span></div>
      <div class="emw-origin-title"><h2></h2></div></div>
      <article data-testid="direction-card" data-id="b"><span class="emw-face"></span><h3></h3></article>
      <article data-testid="direction-card" data-id="a"><span class="emw-face"></span><h3></h3></article>
      <h2 class="emw-list-origin"></h2>
      <button data-testid="direction-item" data-id="a"><span class="emw-planet"></span><strong></strong></button></div>`;
    const canvas = main.querySelector<HTMLElement>('.emw-canvas')!;
    expect(destination(canvas,['a'],false)).toBeUndefined();
    main.getBoundingClientRect = () => new DOMRect(70, 25, 1280, 800);
    for (const n of main.querySelectorAll('*')) n.getBoundingClientRect = () => new DOMRect(100,180,100,30);
    canvas.getBoundingClientRect = () => new DOMRect(70, 81, 1280, 744);
    canvas.querySelector('.emw-star')!.getBoundingClientRect = () => new DOMRect(635, 95, 50, 50);
    canvas.querySelector('[data-id="a"] .emw-face')!.getBoundingClientRect = () => new DOMRect(560,515,40,40);
    const landing = destination(canvas,['a','b'],false)!;
    expect(landing.sun).toEqual({ x: 590, y: 95, width: 50 });
    expect(landing.cards.map(c => [c.planet.x,c.planet.y])).toEqual([[510,510],[80,170]]);
    expect(destination(canvas,['a','b','c'],false)).toBeUndefined();
    main.querySelector('.emw-core')!.getBoundingClientRect = () => new DOMRect(400, 91, 30, 30);
    expect(destination(canvas,['a'],true)?.sun).toEqual({ x: 345, y: 81, width: 30 });
  });
});
