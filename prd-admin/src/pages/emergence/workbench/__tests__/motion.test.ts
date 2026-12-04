// @vitest-environment jsdom
/** 这一页动不动只有一处判断：减少动态、没有显卡都先静着，点过「播放动效」就整页照常动 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let reduce = false, renderer: string | undefined;
beforeEach(() => {
  vi.resetModules(); localStorage.clear(); reduce = false; renderer = 'ANGLE (NVIDIA GeForce RTX 4060)';
  vi.stubGlobal('matchMedia', () => ({ matches: reduce, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => renderer && { RENDERER: 1, getExtension: (name: string) => name.includes('debug') ? { UNMASKED_RENDERER_WEBGL: 2 } : { loseContext: vi.fn() }, getParameter: (key: number) => key === 2 ? renderer : 'WebKit WebGL' }) as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('有显卡、没要求减少动态，就动', async () => {
  const m = await import('../hero/motion');
  expect([m.isStill(), m.hasWebGL()]).toEqual([false, true]);
});
it.each(['Google SwiftShader', 'llvmpipe (LLVM 15.0)', 'Microsoft Basic Render Driver'])('靠处理器画的（%s）先给静帧，画面还在，点过就动，下次也记得', async (name) => {
  renderer = `ANGLE (${name})`;
  const m = await import('../hero/motion');
  expect([m.isStill(), m.hasWebGL()]).toEqual([true, true]);
  m.allowMotion();
  expect(m.isStill()).toBe(false);
  vi.resetModules();
  expect((await import('../hero/motion')).isStill()).toBe(false);
});
it('浏览器不让存，点了也管这一次', async () => {
  reduce = true;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('满了'); });
  const m = await import('../hero/motion');
  expect(m.isStill()).toBe(true);
  m.allowMotion();
  expect(m.isStill()).toBe(false);
});
it('涌现里没有第二处自己判断减少动态', () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const at = join(dir, name); return statSync(at).isDirectory() ? name === '__tests__' ? [] : walk(at) : [at]; });
  const files = ['src/pages/emergence', 'src/components/emergence'].flatMap(walk).filter((f) => /\.(ts|tsx|css)$/.test(f));
  expect(files.filter((f) => readFileSync(f, 'utf8').includes('prefers-reduced-motion')).map((f) => basename(f))).toEqual(['motion.ts']);
});
