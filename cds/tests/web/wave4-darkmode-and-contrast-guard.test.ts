import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium, type Browser } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';
import { INITIAL_PROJECT_SELECTION, ProjectInventoryHeader } from '../../web/src/components/project/ProjectInventoryHeader.js';
import type { ProjectSummary } from '../../web/src/pages/ProjectListPage.js';

let sharedBrowser: Promise<Browser> | undefined;
afterAll(async () => {
  await sharedBrowser?.then(b => b.close());
});

function getBrowser() {
  return (sharedBrowser ??= chromium.launch({
    headless: true,
    ...(process.env.CDS_CHROMIUM_PATH ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' }),
  }));
}

function parseRgb(value: string): [number, number, number] {
  const m = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(parseRgb(fg));
  const l2 = relativeLuminance(parseRgb(bg));
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

describe('CDS Wave 4 dark-mode controls, topbar geometry, and 375px mobile guards', () => {
  it('omits redundant project count badge next to H1 while preserving single authoritative filter count', () => {
    const sampleProjects: ProjectSummary[] = [
      { id: 'p1', slug: 'p1', name: 'MAP', cloneStatus: 'ready', runningServiceCount: 2 },
      { id: 'p2', slug: 'p2', name: 'CDS', cloneStatus: 'ready', runningServiceCount: 1 },
    ];
    const html = renderToStaticMarkup(createElement(ProjectInventoryHeader, {
      projects: sampleProjects,
      targets: [],
      selection: INITIAL_PROJECT_SELECTION,
      onChange: () => {},
      environmentStatus: 'ready',
      canManageProjects: true,
      importOpen: false,
      onImport: () => {},
      onCreate: () => {},
      onManageAgentKeys: () => {},
    }));
    expect(html).toContain('<div class="cds-project-inventory-title"><h1>项目</h1></div>');
    expect(html).not.toContain('<h1>项目</h1><span>2</span>');
    expect(html).toContain('全部项目<span>2</span>');
  });

  it('verifies Present dark select, Canvas 1440px topbar non-overlap, Monitoring 375px 1-col + severity contrast, Projects & Reviews 375px layout', async () => {
    const cssFiles = [
      'web/src/index.css',
      'web/src/styles/cds-borderless-surface.css',
      'web/src/pages/design-workspace/design.css',
      'web/src/pages/design-workspace/design-board.css',
      'web/src/pages/status/monitor-workspace.css',
      'web/src/pages/code-reviews/review-design.css',
    ];
    const rawCss = (await Promise.all(cssFiles.map(file => readFile(path.resolve(file), 'utf-8'))))
      .join('\n')
      .replace(/@tailwind\s+\w+;/g, '');

    const browser = await getBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      // 1. Present Mode dark select + Canvas 1440px topbar overlap check
      await page.setContent(`<!doctype html><html data-theme="dark" class="dark"><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;box-sizing:border-box;}*,*::before,*::after{box-sizing:border-box;}${rawCss}</style></head><body>
        <main class="db-present-theater" style="position:relative;height:140px;">
          <header class="db-present-header">
            <div class="db-present-group db-present-brand-group">
              <strong>BRD-F3FAA1 · CDS 无横线对照画板</strong>
              <select data-testid="present-sheet-switcher" class="db-present-sheet-select">
                <option value="s6">第 4 波 · 项目/规划/监控/审查对照（6/6 · 8 屏）</option>
              </select>
            </div>
          </header>
        </main>
        <div class="dw-workspace" style="padding:16px;">
          <header class="db-canvas-topbar db-canvas-topbar--studio" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
            <div class="db-canvas-topbar-group db-canvas-topbar-group--lead" style="display:flex;align-items:center;gap:8px;min-width:0;">
              <div class="db-static-draft-title">
                <span class="db-static-draft-name">CDS 公共表面无横线全站改造对照画板</span>
                <code class="db-static-draft-id">BRD-F3FAA1</code>
              </div>
              <div class="db-sheet-popover-anchor">
                <button type="button" class="db-sheet-trigger db-sheet-trigger--active">
                  <span class="db-sheet-trigger-title">第 4 波 · 项目/规划/监控/审查对照 6/6</span>
                  <small class="db-sheet-index-hint">6/6</small>
                </button>
              </div>
              <button type="button" class="db-dock-btn db-dock-btn--outline db-all-trigger-btn">
                <span>全部稿件</span>
                <small class="db-sheet-index-hint">40</small>
              </button>
            </div>
            <div class="db-canvas-topbar-group" style="display:flex;align-items:center;gap:8px;flex:none;">
              <button type="button" class="db-dock-btn">自动整理</button>
              <button type="button" class="db-dock-btn">全屏演示</button>
              <button type="button" class="db-dock-btn">分享</button>
            </div>
          </header>
        </div>
        <div class="monitor-workspace" style="height:260px;">
          <div class="main" style="width:100%;">
            <div class="wsw"><div class="cat L2"><button class="ch"><span class="cn">MAP</span></button></div></div>
            <aside class="alw"><div class="al"><button class="ai bad"><span class="ai-gap"><b class="ai-a bad">1,940.1 h</b><span class="ai-e">预期 &lt;= 48 h</span><span class="ai-x bad">40.4×</span></span></button></div></aside>
          </div>
        </div>
      </body></html>`);

      const darkMetrics = await page.evaluate(() => {
        const sel = document.querySelector<HTMLSelectElement>('[data-testid="present-sheet-switcher"]')!;
        const selStyle = getComputedStyle(sel);
        const trigger = document.querySelector<HTMLElement>('.db-sheet-trigger')!;
        const allBtn = document.querySelector<HTMLElement>('.db-all-trigger-btn')!;
        const sev = document.querySelector<HTMLElement>('.monitor-workspace .ai-x.bad')!;
        const sevStyle = getComputedStyle(sev);
        return {
          selBg: selStyle.backgroundColor,
          selFg: selStyle.color,
          selScheme: selStyle.colorScheme,
          triggerRight: trigger.getBoundingClientRect().right,
          allBtnLeft: allBtn.getBoundingClientRect().left,
          sevBg: sevStyle.backgroundColor,
          sevFg: sevStyle.color,
        };
      });

      expect(darkMetrics.selScheme).toContain('dark');
      expect(darkMetrics.selBg).not.toBe('rgb(255, 255, 255)');
      expect(contrastRatio(darkMetrics.selFg, darkMetrics.selBg), 'Present dark select text contrast').toBeGreaterThanOrEqual(7);
      expect(darkMetrics.triggerRight, 'Sheet trigger must not overlap 全部稿件 button at 1440px').toBeLessThanOrEqual(darkMetrics.allBtnLeft + 0.5);
      expect(contrastRatio(darkMetrics.sevFg, darkMetrics.sevBg), 'Monitoring 40.4x badge dark contrast').toBeGreaterThanOrEqual(7);

      // Verify light-mode Monitoring hover & severity badge contrast
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'light';
        document.documentElement.classList.remove('dark');
      });
      const lightMetrics = await page.evaluate(() => {
        const sev = document.querySelector<HTMLElement>('.monitor-workspace .ai-x.bad')!;
        const sevStyle = getComputedStyle(sev);
        const cn = document.querySelector<HTMLElement>('.monitor-workspace .cn')!;
        return {
          sevBg: sevStyle.backgroundColor,
          sevFg: sevStyle.color,
          cnColor: getComputedStyle(cn).color,
        };
      });
      expect(contrastRatio(lightMetrics.sevFg, lightMetrics.sevBg), 'Monitoring 40.4x badge light contrast').toBeGreaterThanOrEqual(4.5);
      expect(lightMetrics.cnColor).not.toBe('rgb(255, 255, 255)');

      // 2. 375x812 Mobile Checks: Monitoring 1-col, Projects full-width subtitle + borderless card footer, Code Reviews inline tabs + history
      await page.setViewportSize({ width: 375, height: 812 });
      await page.setContent(`<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;box-sizing:border-box;}*,*::before,*::after{box-sizing:border-box;}${rawCss}</style></head><body>
        <div class="monitor-workspace" style="height:260px;">
          <div class="main">
            <section class="wsw"><div class="ws"><div class="layer Lg"><div class="cg"><div class="cat L2"><div class="cb2"><div class="cgrid" style="grid-template-columns:repeat(2,minmax(0,1fr));"><button class="it L2 ok"><span class="i-n"><span class="nm">MAP · 自检数据获取 · api</span></span></button><button class="it L2 ok"><span class="i-n"><span class="nm">MAP · 自检数据获取 · mongo</span></span></button></div></div></div></div></div></div></section>
          </div>
        </div>
        <div style="padding:16px;">
          <header class="cds-project-inventory-heading">
            <div class="cds-project-inventory-heading-main">
              <div class="cds-project-inventory-title"><h1>项目</h1></div>
              <p>管理项目、分支环境与部署。</p>
            </div>
            <div class="cds-project-inventory-actions"><button type="button">新建项目</button></div>
          </header>
          <article class="cds-project-card"><footer class="cds-project-card-footer"><span>production</span></footer></article>
        </div>
        <div class="cr-ui" style="padding:16px;">
          <div class="cr-filters">
            <div class="cr-segment" role="group">
              <button type="button" aria-pressed="true">源码审查<span class="cr-muted cr-num">1</span></button>
              <button type="button" aria-pressed="false">导入文档<span class="cr-muted cr-num">12</span></button>
              <button type="button" aria-pressed="false">全部<span class="cr-muted cr-num">13</span></button>
            </div>
            <select class="cr-input cr-filter-project"><option>全部项目</option></select>
            <select class="cr-input cr-filter-state"><option>全部状态</option></select>
            <label class="cr-search cr-filter-query"><input class="cr-input" placeholder="搜索" /></label>
            <button type="button" class="cr-button cr-button-ghost cr-end cr-history-pill"><span class="cr-history-label-full">历史执行</span><span class="cr-history-label-short">历史</span> · <span class="cr-num">525</span></button>
          </div>
        </div>
      </body></html>`);

      const mobileMetrics = await page.evaluate(() => {
        const tiles = Array.from(document.querySelectorAll<HTMLElement>('.monitor-workspace .cgrid > .it'));
        const tile1 = tiles[0].getBoundingClientRect();
        const tile2 = tiles[1].getBoundingClientRect();
        const sub = document.querySelector<HTMLElement>('.cds-project-inventory-heading p')!;
        const subRect = sub.getBoundingClientRect();
        const cardFoot = document.querySelector<HTMLElement>('.cds-project-card-footer')!;
        const seg = document.querySelector<HTMLElement>('.cr-filters > .cr-segment')!;
        const hist = document.querySelector<HTMLElement>('.cr-filters > .cr-history-pill')!;
        const segRect = seg.getBoundingClientRect();
        const histRect = hist.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          monitorSingleCol: tile2.top >= tile1.bottom - 1 && tile1.width > 280,
          projectSubFullWidth: subRect.width > 300,
          projectFootBorderTop: getComputedStyle(cardFoot).borderTopWidth,
          reviewsSameRow: Math.abs(segRect.top - histRect.top) < 8 && histRect.right <= 375 + 1,
          reviewsShortVisible: getComputedStyle(document.querySelector('.cr-history-label-short')!).display !== 'none',
        };
      });

      expect(mobileMetrics.overflow, '375px zero horizontal overflow').toBeLessThanOrEqual(1);
      expect(mobileMetrics.monitorSingleCol, 'Monitoring 375px auto density must render single full-width column').toBe(true);
      expect(mobileMetrics.projectSubFullWidth, 'Projects 375px subtitle must span full width').toBe(true);
      expect(mobileMetrics.projectFootBorderTop, 'Projects card footer must drop hairline border-top').toBe('0px');
      expect(mobileMetrics.reviewsSameRow, 'Code Reviews 375px history pill must sit inline with tabs row').toBe(true);
      expect(mobileMetrics.reviewsShortVisible, 'Code Reviews 375px history pill shows compact 历史 label').toBe(true);
    } finally {
      await page.close();
    }
  }, 20_000);
});
