import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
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

const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = resolve(dir, entry.name);
  if (entry.isDirectory()) return sourceFiles(full);
  return /\.(tsx?|css)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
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

  it('框架交互原语完整定义，全仓六类语法零外扩环与越界悬停高亮（R-11、R-14）', () => {
    const tokens = readFileSync(resolve(SRC, 'styles/tokens.css'), 'utf8');
    // 1. 权威内收边线原语 token 在明暗两套主题完整定义且全部使用 inset
    for (const edgeToken of ['--edge-subtle', '--edge-focus', '--edge-selected', '--edge-selected-soft']) {
      const defs = [...tokens.matchAll(new RegExp(`${edgeToken}:\\s*([^;]+);`, 'g'))].map((m) => m[1].trim());
      expect(defs.length, `${edgeToken} 必须在明暗两套主题分别定义`).toBeGreaterThanOrEqual(2);
      for (const def of defs) {
        expect(def, `${edgeToken} 必须向内绘制，禁止外扩环`).toContain('inset');
      }
    }
    const ringDefs = [...tokens.matchAll(/--ring-focus:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(ringDefs.length).toBeGreaterThanOrEqual(2);
    for (const def of ringDefs) {
      expect(
        def.includes('inset') || def.includes('var(--edge-focus)'),
        `--ring-focus 必须向内绘制或复用 var(--edge-focus)，当前为：${def}`,
      ).toBe(true);
    }

    // 2. surface.css 必须提供统一交互原语类（.surface-composer / .surface-selectable / .surface-thumb-hover）
    const surface = readFileSync(resolve(SRC, 'styles/surface.css'), 'utf8');
    expect(surface).toContain('.surface-composer');
    expect(surface).toContain('.surface-selectable');
    expect(surface).toContain('.surface-selectable--soft');
    expect(surface).toContain('.surface-thumb-hover');
    expect(surface).toMatch(/\.surface-selectable\[data-selected='true'\]::after[\s\S]*?\{[\s\S]*?var\(--edge-selected\)/);

    // 3. base.css 必须按输入模态隔离焦点环，且键盘焦点内收 -2px
    const base = readFileSync(resolve(SRC, 'styles/base.css'), 'utf8');
    expect(base).toContain('html[data-focus-modality="keyboard"] :focus-visible');
    expect(base).toContain('outline-offset: -2px;');
    expect(base).toContain('html[data-focus-modality="pointer"] :not(input):not(textarea):not(select):not([contenteditable]):focus-visible');

    const outwardCssRings: string[] = [];
    const positiveFocusOffsets: string[] = [];
    const outwardTwShadows: string[] = [];
    const outwardTwRings: string[] = [];
    const positiveTwOffsets: string[] = [];
    const inlineOutwardStateRings: string[] = [];
    const inlinePositiveOffsets: string[] = [];
    const jarringHoverBorders: string[] = [];
    let scanned = 0;

    // 仅允许明确的非表单交互画布装饰点（如涌现星体节点、数据散点气泡、步骤圆点）
    const CANVAS_DECORATION_SELECTOR = /(?:\.op-plot-point|\.video-demo__stages\s+li\.is-active\s+i|\.video-storyboard-progress__summary\s+li\.is-active\s+i|\.writing-tutorial\s+\.hl\.on)/;

    for (const file of sourceFiles(SRC)) {
      const name = relative(SRC, file).split(sep).join('/');
      if (OWN_LOOK.test(name)) continue;
      scanned += 1;
      const source = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

      // Class 1 & 4a: CSS 交互态外扩 box-shadow 环与正值 outline-offset
      if (name.endsWith('.css') || name.endsWith('.tsx')) {
        for (const match of source.matchAll(/([^{}@]+(?::focus|:hover|\[data-active|\[data-selected|\[aria-selected|\[aria-pressed|\[aria-checked|\.is-active|\.is-current|\.pa\.on|\.pa\.focus|\.tg\.on)[^{}@]*)\{([^{}]+)\}/g)) {
          const selector = match[1].trim().replace(/\s+/g, ' ');
          const body = match[2];
          if (/:focus/.test(selector) && /\boutline-offset\s*:\s*[1-9]\d*(?:\.\d+)?px/.test(body)) {
            positiveFocusOffsets.push(`${name}: ${selector}`);
          }
          if (CANVAS_DECORATION_SELECTOR.test(selector)) continue;
          for (const shadowDecl of body.matchAll(/box-shadow\s*:([^;]+)/g)) {
            const layers = shadowDecl[1].split(/,(?![^(]*\))/);
            for (const layer of layers) {
              if (!/\binset\b/.test(layer) && /\b0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+[1-9]/.test(layer)) {
                outwardCssRings.push(`${name}: ${selector} -> ${layer.trim()}`);
              }
            }
          }
        }
      }

      if (name.endsWith('.tsx') || name.endsWith('.ts')) {
        const lines = source.split('\n');
        for (const [idx, line] of lines.entries()) {
          const loc = `${name}:${idx + 1}`;
          // Class 2: Tailwind 任意外扩 shadow-[0_0_0_Npx_...]（无 inset_）
          if (/\bshadow-\[0_0_0_[1-9]/.test(line)) {
            outwardTwShadows.push(`${loc}: ${line.trim().slice(0, 100)}`);
          }
          // Class 3: Tailwind 外扩 ring-[12]（无 ring-inset）
          if (
            (/(?:^|[\s"'`])(?:(?:hover|group-hover|focus|focus-visible|focus-within|peer-focus[^:]*|data-\[[^\]]+\]):)?ring-[1-9]\d*(?=[\s"'`]|$)/.test(line))
            && !line.includes('ring-inset')
          ) {
            outwardTwRings.push(`${loc}: ${line.trim().slice(0, 100)}`);
          }
          // Class 4b: Tailwind 正值 outline-offset-[1-9]（排除负值 -outline-offset-*）
          if (/(?:^|[\s"'`])(?:(?:focus-visible|peer-focus-visible):)?outline-offset-[1-9]\d*(?=[\s"'`]|$)/.test(line)) {
            positiveTwOffsets.push(`${loc}: ${line.trim().slice(0, 100)}`);
          }
          // Class 4c: React 行内正值 outlineOffset
          if (/\boutlineOffset\s*:\s*(?:['"]?[1-9])/.test(line)) {
            inlinePositiveOffsets.push(`${loc}: ${line.trim().slice(0, 100)}`);
          }
          // Class 5: React 行内交互态条件外扩 boxShadow（选态/聚焦/闪烁，排除非画布/拓扑装饰节点）
          if (
            /\bboxShadow\s*:/.test(line)
            && /\?/.test(line)
            && /\b0\s+0\s+0\s+[1-9]/.test(line)
            && !/\binset\b/.test(line)
            && !/(AcceptanceEvidenceGraph|ProductGraphCanvas|TeamInsightsPanel|SendToPeerDialog|SyncCenterDialog)\.tsx$/.test(name)
          ) {
            inlineOutwardStateRings.push(`${loc}: ${line.trim().slice(0, 100)}`);
          }
          // Class 6: 刺眼的彩色 hover 边框高亮（R-11）
          if (
            /(?:hover|group-hover):border-\[(?:color:)?var\(--(?:border-focus|accent-primary|accent-gold)\)\]/.test(line)
            || /\.style\.borderColor\s*=\s*['"]var\(--(?:border-focus|accent-primary)/.test(line)
          ) {
            jarringHoverBorders.push(`${loc}: ${line.trim().slice(0, 100)}`);
          }
        }
      }
    }

    expect(scanned).toBeGreaterThan(300);
    expect(positiveFocusOffsets, 'CSS 焦点环禁止正值 outline-offset，改为 -2px 或内收边框').toEqual([]);
    expect(outwardCssRings, 'CSS 交互/选态禁止无 inset 外扩 box-shadow 环，改用 .surface-selectable 或 var(--edge-*)').toEqual([]);
    expect(outwardTwShadows, 'Tailwind 禁止外扩 shadow-[0_0_0_Npx]，改用 .surface-selectable 或 shadow-[inset_...]').toEqual([]);
    expect(outwardTwRings, 'Tailwind ring-* 必须带 ring-inset 或改用 .surface-selectable / .surface-thumb-hover').toEqual([]);
    expect(positiveTwOffsets, 'Tailwind 禁止正值 outline-offset-[1-9]，改用 -outline-offset-2').toEqual([]);
    expect(inlinePositiveOffsets, 'React 行内禁止正值 outlineOffset，改用负值或内收 inset boxShadow').toEqual([]);
    expect(inlineOutwardStateRings, 'React 行内交互态禁止外扩 boxShadow 环，改用 .surface-selectable 或 inset').toEqual([]);
    expect(jarringHoverBorders, '悬停禁止切到焦点色/主色边框（R-11），仅切换背景或使用 .surface-thumb-hover').toEqual([]);
  });
});
