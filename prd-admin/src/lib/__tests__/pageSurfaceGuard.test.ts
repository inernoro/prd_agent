/**
 * 页面不自带背景，也不整份订阅 store。
 *
 * 两件事都不会让页面报错：自带背景只会让一页看起来像另一个产品，
 * 整份订阅只会让无关的数据变化也带着整页重绘。所以靠扫源码拦。
 * 规则见 .claude/rules/admin-surface-hierarchy.md。
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === '_dev' ? [] : sources(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const FILES = sources(SRC).map((full) => ({
  file: path.relative(SRC, full).split(path.sep).join('/'),
  text: readFileSync(full, 'utf8'),
}));

/** 登录前的首页、对外分享页和组件陈列页不在管理后台的壳里，可以有自己的画面。 */
const OWN_SCENERY = new Set([
  'pages/home/LandingPage.tsx',
  'pages/ShareViewPage.tsx',
  'pages/ShortLinkRouter.tsx',
]);

describe('管理后台页面共用同一个面', () => {
  it('扫描范围不是空的', () => expect(FILES.length).toBeGreaterThan(500));

  it('后台页面不引用整页动画背景', () => {
    const offenders = FILES
      .filter(({ file, text }) => !OWN_SCENERY.has(file)
        && /from ['"][^'"]*\/(BlackHoleVortex|ParticleVortex|NightSkyBackground|StaticBackdrop)['"]/.test(text))
      .map(({ file }) => file);
    expect(offenders, '后台页面直接坐在外壳的背景上，不要再铺一层').toEqual([]);
  });

  it('页面里的分区不再各画一个盒子', () => {
    const offenders = FILES
      .filter(({ file, text }) => file.startsWith('pages/') && file.endsWith('.tsx') && /["'` ](?:surface|surface-raised)["'` ]/.test(
        text.replace(/surface surface-interactive/g, '').replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ''),
      ))
      .map(({ file }) => file);
    expect(offenders, '内容直接写在页面上；小块用 surface-inset，能点的卡用 GlassCard interactive，弹窗用 surface-popover').toEqual([]);
  });

  it('读 store 必须说清要哪几个字段', () => {
    const offenders = FILES
      .filter(({ text }) => /=\s*use[A-Z]\w*Store\(\s*\)/.test(text))
      .map(({ file }) => file);
    expect(offenders, '改成 useXStore((s) => s.field)，多个字段用 useShallow').toEqual([]);
  });
});
