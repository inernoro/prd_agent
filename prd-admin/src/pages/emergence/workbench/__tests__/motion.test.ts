// @vitest-environment jsdom
/** 这一页动不动只有一处判断：减少动态、没有显卡都先静着，点过「播放动效」就整页照常动 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let reduce = false, strict = false, drew = 0, renderer: string | undefined;
beforeEach(() => {
  vi.resetModules(); localStorage.clear(); reduce = strict = false; renderer = 'ANGLE (NVIDIA GeForce RTX 4060)';
  vi.stubGlobal('matchMedia', () => ({ matches: reduce, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  drew = 0;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((_: string, o?: { failIfMajorPerformanceCaveat?: boolean }) => {
    if (!renderer || (o?.failIfMajorPerformanceCaveat && strict)) return null;
    if (!o?.failIfMajorPerformanceCaveat) drew += 1;
    return { RENDERER: 1, getExtension: (name: string) => name.includes('debug') ? { UNMASKED_RENDERER_WEBGL: 2 } : { loseContext: vi.fn() }, getParameter: (key: number) => key === 2 ? renderer : 'WebKit WebGL' };
  }) as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('有显卡、没要求减少动态，就动', async () => {
  const m = await import('../hero/motion');
  expect([m.isStill(), m.hasWebGL()]).toEqual([false, true]);
});
it.each(['Google SwiftShader', 'llvmpipe (LLVM 15.0)', 'Microsoft Basic Render Driver'])('靠处理器画的（%s）只放静态图，不去建慢画布；点过才画，下次也记得', async (name) => {
  for (strict of [true, false]) {
    vi.resetModules(); localStorage.clear(); drew = 0; renderer = `ANGLE (${name})`;
    const m = await import('../hero/motion');
    expect([m.isStill(), m.onlyImage(), drew]).toEqual([true, true, 0]);
    m.allowMotion();
    expect([m.isStill(), m.onlyImage(), m.hasWebGL()]).toEqual([false, false, true]);
    vi.resetModules();
    expect((await import('../hero/motion')).onlyImage()).toBe(false);
  }
});
it('有显卡但要减少动态：画一张静帧，不是只放图', async () => {
  reduce = true;
  const m = await import('../hero/motion');
  expect([m.isStill(), m.onlyImage()]).toEqual([true, false]);
});
it('完全没有 WebGL：只放图，点过也不去画', async () => {
  renderer = undefined;
  const m = await import('../hero/motion');
  m.allowMotion();
  expect(m.hasWebGL()).toBe(false);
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
