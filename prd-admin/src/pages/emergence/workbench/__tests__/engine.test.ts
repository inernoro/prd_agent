// @vitest-environment jsdom
/** 首页主视觉的循环：减少动态时不转，切走就停，离开时全部放掉 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GLSL_COMMON, Runner } from '../hero/engine';
import type { Fx, Layout, Signals } from '../hero/types';

const lose = vi.hoisted(() => vi.fn());
vi.mock('ogl', () => ({ Renderer: class { dpr = 1; width = 0; height = 0; gl = { getExtension: () => ({ loseContext: lose }), readPixels: vi.fn() }; setSize(w: number, h: number) { this.width = w; this.height = h; } } }));

let frames: FrameRequestCallback[], now = 0, fx: { [K in 'frame' | 'dispose']: ReturnType<typeof vi.fn> };
const step = (n = 1, ms = 16) => { for (let i = 0; i < n; i++) { now += ms; const run = frames; frames = []; run.forEach(f => f(now)); } };
const layout = { w: 100, h: 100 } as Layout;
const make = (still: boolean, canvas = document.createElement('canvas')) => new Runner({ canvas, still, layout: () => layout, signals: () => ({}) as Signals, create: () => fx as unknown as Fx, onLost: vi.fn() });
beforeEach(() => {
  frames = []; now = 0; lose.mockClear(); fx = { frame: vi.fn(), dispose: vi.fn() };
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => { frames.push(f); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => { frames = []; });
});
afterEach(() => { vi.unstubAllGlobals(); Object.defineProperty(document, 'hidden', { value: false, configurable: true }); });

it('静帧只画一张，没有循环；状态变了再画一张', () => {
  const runner = make(true);
  step(30);
  expect(fx.frame).toHaveBeenCalledTimes(1);
  expect(frames).toHaveLength(0);
  runner.invalidate(); step(30);
  expect(fx.frame).toHaveBeenCalledTimes(2);
  runner.dispose();
});
it('动着的时候一直画；切到别的页就停，回来接着画', () => {
  const runner = make(false);
  step(10);
  expect(fx.frame).toHaveBeenCalledTimes(10);
  const hide = (hidden: boolean) => { Object.defineProperty(document, 'hidden', { value: hidden, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); };
  hide(true); step(10);
  expect(fx.frame).toHaveBeenCalledTimes(10);
  hide(false); step(5);
  expect(fx.frame).toHaveBeenCalledTimes(15);
  runner.dispose();
});
it('离开以后不再画，显卡资源和监听都放掉', () => {
  const runner = make(false);
  step(3); runner.dispose(); step(10);
  expect(fx.frame).toHaveBeenCalledTimes(3);
  expect(fx.dispose).toHaveBeenCalledTimes(1);
  expect(lose).toHaveBeenCalledTimes(1);
  document.dispatchEvent(new Event('visibilitychange')); runner.invalidate();
  expect(frames).toHaveLength(0);
});
it('一帧画得太久就降分辨率，画得快再升回去', () => {
  const runner = make(false), dpr = () => runner.stage.renderer.dpr;
  let cost = 30, clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += cost / 1));
  step(1); const full = dpr();
  step(100);
  expect(dpr()).toBeLessThan(full);
  cost = 1; const low = dpr(); step(1200);
  expect(dpr()).toBeGreaterThan(low);
  vi.restoreAllMocks(); runner.dispose();
});
it('画布的底色就是系统深色的页面底，拼在一起看不出边', () => {
  /* 涌现页用系统的深色岛，页面底就是 tokens.css 第一处 --bg-base（深色档） */
  const night = readFileSync('src/styles/tokens.css', 'utf8').match(/--bg-base: #([0-9a-fA-F]{6});/)![1].toLowerCase(), want = [0, 2, 4].map(i => parseInt(night.slice(i, i + 2), 16) / 255);
  const have = GLSL_COMMON.match(/const vec3 BG = vec3\(([^)]+)\)/)![1].split(',').map(Number);
  have.forEach((v, i) => expect(v).toBeCloseTo(want[i], 3));
  expect(readFileSync('scripts/bake-emergence-core.mjs', 'utf8'), '静态图减掉的底色也是它').toContain(`bg = [${want.map(v => Math.round(v * 255)).join(', ')}]`);
});
