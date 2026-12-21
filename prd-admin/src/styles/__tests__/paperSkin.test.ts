import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/** 纸张皮肤（.design/map-admin/rules.md R-11、R-29、R-30）。 */

const SRC = resolve(process.cwd(), 'src');
/** 保留自己样子的品牌页、海报、画布和已隐藏的旧页面，见设计标准第五节 */
const OWN_LOOK = /^(pages\/(library|bookshelf|home|weekly-poster|_dev|frontend-partner|ai-chat|arena|project-route-agent|lab-arena)|components\/(effects|weekly-poster|visual-agent))\//;

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = resolve(dir, entry.name);
  if (entry.isDirectory()) return files(full);
  return /\.(tsx|css)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
});

describe('纸张皮肤', () => {
  it('普通内容卡只换底色，悬停和按下都没有亮边、光晕和位移', () => {
    const css = readFileSync(resolve(SRC, 'styles/surface.css'), 'utf8');
    const base = css.match(/\.surface-interactive\s*\{([^}]+)\}/)?.[1];
    expect(base).toContain('border: 1px solid transparent');
    expect(base).toContain('box-shadow: none');
    for (const state of ['hover', 'active']) {
      const rule = css.split(`.surface-interactive:${state} {`)[1]?.split('}')[0];
      expect(rule).toContain('background-color:');
      expect(rule).not.toMatch(/border|shadow|transform|outline/);
    }
  });

  it('圆角只用六档，不写像素', () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of files(SRC)) {
      const name = relative(SRC, file).split(sep).join('/');
      if (OWN_LOOK.test(name)) continue;
      scanned += 1;
      const source = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const pattern = name.endsWith('.css')
        ? /border(?:-(?:top|bottom)-(?:left|right))?-radius:\s*([\d.]+)px/g
        : /\brounded(?:-(?:t|b|l|r|tl|tr|bl|br))?-\[([\d.]+)px\]/g;
      for (const match of source.matchAll(pattern)) if (Number(match[1]) > 3 && Number(match[1]) < 100) offenders.push(`${name}: ${match[0]}`);
    }
    expect(scanned).toBeGreaterThan(300);
    expect(offenders, '改用 rounded-* 或 var(--radius-*)').toEqual([]);
  });

  it('浅色主题就绪后，启动页底色让位给实际页面的底色', () => {
    const html = readFileSync(resolve(SRC, '../index.html'), 'utf8');
    const css = readFileSync(resolve(SRC, 'styles/tokens.css'), 'utf8');
    expect(html).toContain('background-color: var(--app-backdrop, #0a0a0c)');
    expect(css).toContain('--app-backdrop: var(--bg-base)');
    expect(css).toContain('--app-backdrop: var(--bg-paper)');
  });

  it('首屏在样式表前读取已有偏好，背景不再单独盖一层黑色', () => {
    const html = readFileSync(resolve(SRC, '../index.html'), 'utf8');
    const script = html.match(/<script id="boot-appearance">([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(html.indexOf(script!)).toBeLessThan(html.indexOf('rel="stylesheet"'));
    expect(html).toMatch(/#root:empty::before\s*\{[^}]*background: inherit/);
    const saved = (mode: string) => JSON.stringify({ state: { mode }, version: 0 });
    function boot(value: string | null, systemDark = false, pathname = '/login') {
      const dataset: { theme?: string } = {};
      runInNewContext(script!, {
        document: { documentElement: { dataset } },
        location: { pathname },
        localStorage: { getItem: (key: string) => {
          if (value === null) throw new Error('存储不可用');
          return key === 'map-mobile-theme-v2' ? value : null;
        } },
        window: { matchMedia: (query: string) => ({ matches: query === '(prefers-color-scheme: dark)' && systemDark }) },
      });
      return dataset.theme;
    }
    expect(boot(saved('light'), true)).toBe('light');
    expect(boot(saved('dark'))).toBeUndefined();
    expect(boot(saved('system'))).toBe('light');
    expect(boot(saved('system'), true)).toBeUndefined();
    for (const pref of [null, '', '{', saved('other')]) expect(boot(pref)).toBeUndefined();
    for (const path of ['/home', '/daily-post', '/daily-post/123']) expect(boot(saved('light'), false, path)).toBeUndefined();
  });

  it('桌面浅色复用 9% 原纹，手机和平板保留浅纹，暗色保留原有衰减', () => {
    const css = readFileSync(resolve(SRC, 'styles/tokens.css'), 'utf8');
    expect(css).toMatch(/--app-paper-grain: url\(.*opacity='\.09'/);
    expect(css).toMatch(/--app-paper-faint: url\(.*opacity='\.014'/);
    expect(css).toMatch(/\.app-aurora::before\s*\{[^}]*var\(--app-paper-grain\)[^}]*opacity: 0\.6;/);
    expect(css).toMatch(/\[data-theme="light"\] \.app-aurora\s*\{[^}]*background-image: var\(--app-paper-faint\)/);
    const desktop = css.split('@media screen and (min-width: 1024px)')[1];
    expect(desktop).toContain('--paper-canvas: #FEFEF9');
    expect(desktop).toContain('--paper-desk: #F5F7F0');
    expect(desktop).toContain('--text-muted: #3F4A42');
    expect(css).toMatch(/@media screen and \(min-width: 1024px\)\s*\{\s*\[data-theme="light"\] \.app-aurora\s*\{\s*background-image: var\(--app-paper-grain\)/);
  });

  it('首页山野白、工作页浅暖灰，卡片比工作页亮', () => {
    const tokens = readFileSync(resolve(SRC, 'styles/tokens.css'), 'utf8');
    const light = tokens.slice(tokens.indexOf('[data-theme="light"] {'));
    const rgb = (name: string) => {
      const hex = light.match(new RegExp(`--${name}: *#([0-9A-Fa-f]{6});`))![1];
      return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
    };
    // 两个页面底色按选定的样张逐通道核对，限制其余表面的偏色。
    expect(rgb('bg-paper')).toEqual([250, 249, 246]);
    expect(rgb('bg-base')).toEqual([241, 240, 236]);
    for (const name of ['bg-card', 'bg-elevated']) {
      const [r, , b] = rgb(name);
      expect(r - b, `--${name} 偏黄`).toBeLessThanOrEqual(4);
    }
    expect(rgb('bg-card')[1] - rgb('bg-base')[1], '卡片和页面拉不开').toBeGreaterThanOrEqual(10);
    const art = Number(/--media-art-filter:[^;]*brightness\(([\d.]+)\)/.exec(light)?.[1]);
    expect(art, '插画提亮后会和白纸糊在一起').toBeLessThan(1);
  });
});
