import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { DesignBoardService, InMemoryBoardRevisionStore } from '../../src/services/design-board.js';
import type { DesignActor } from '../../src/services/design-workspace.js';

const projectId = 'prd-agent';
const humanActor: DesignActor = {
  id: 'basic:admin',
  label: '管理员',
  kind: 'human',
  steward: true,
  permissions: ['read', 'write', 'propose', 'review', 'feedback', 'implementation'],
};

// Valid 1x1 terracotta PNG for real-cover loading verification
const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('真实 Chromium E2E：方案 A+ 叠纸草稿卡、真实封面与新旧卷帘滑动针对比模式', () => {
  it('覆盖浅深双主题、移动端 375、真封面加载/兜底、普通草稿零误报与 0%-100% 防裁切卷帘拖动', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());

    // 1. 对照草稿（2 组显式对比：桌面 1440x900 + 移动 375x812）
    await svc.create(projectId, humanActor, {
      id: 'BRD-CNT001',
      title: '设计主页去横线与移动适配对照',
      defaultLayout: 'compare-2',
      frames: [
        {
          code: '01-home-before',
          title: '首页现状',
          width: 1440,
          height: 900,
          x: 60,
          y: 120,
          compareGroup: 'home',
          compareRole: 'before',
          compareLabel: '首页首屏 · 去横线对比',
          html: '<!doctype html><html><body style="margin:0;background:#ece6da;color:#1c1917;padding:32px;font-family:sans-serif"><h1>旧版首页现状</h1><p>多层重框</p></body></html>',
        },
        {
          code: '02-home-after',
          title: '首页改版',
          width: 1440,
          height: 900,
          x: 1610,
          y: 120,
          compareGroup: 'home',
          compareRole: 'after',
          compareLabel: '首页首屏 · 去横线对比',
          html: '<!doctype html><html><body style="margin:0;background:#ffffff;color:#1c1917;padding:32px;font-family:sans-serif"><h1>新版 Apple 叠纸卡</h1><p>清晰层次</p></body></html>',
        },
        {
          code: '03-mobile-before',
          title: '移动端现状',
          width: 375,
          height: 812,
          x: 60,
          y: 1160,
          compareGroup: 'mobile',
          compareRole: 'before',
          compareLabel: '移动端 375 · 卡片密度',
          html: '<!doctype html><html><body style="margin:0;background:#16181e;color:#f4f4f5;padding:20px;font-family:sans-serif"><h1>移动旧版</h1></body></html>',
        },
        {
          code: '04-mobile-after',
          title: '移动端新版',
          width: 375,
          height: 812,
          x: 600,
          y: 1160,
          compareGroup: 'mobile',
          compareRole: 'after',
          compareLabel: '移动端 375 · 卡片密度',
          html: '<!doctype html><html><body style="margin:0;background:#1d2028;color:#f4f4f5;padding:20px;font-family:sans-serif"><h1>移动新版</h1></body></html>',
        },
      ],
    });
    const sheet2Res = await svc.createSheet(projectId, humanActor, 'BRD-CNT001', {
      title: '更多页面 · AI 输入实景长标题对比',
    });
    await svc.upsertFrame(projectId, humanActor, 'BRD-CNT001', {
      sheetId: sheet2Res.sheet.id,
      code: '05-ai-before',
      title: 'AI 输入现状',
      width: 1440,
      height: 900,
      x: 60,
      y: 80,
      compareGroup: 'ai-input',
      compareRole: 'before',
      compareLabel: 'AI 输入实景对比',
      html: '<!doctype html><html><body style="margin:0;background:#f4f2ee;padding:24px"><h1>AI 输入现状</h1></body></html>',
    });
    await svc.upsertFrame(projectId, humanActor, 'BRD-CNT001', {
      sheetId: sheet2Res.sheet.id,
      code: '06-ai-after',
      title: 'AI 输入改造后',
      width: 1440,
      height: 900,
      x: 1610,
      y: 80,
      compareGroup: 'ai-input',
      compareRole: 'after',
      compareLabel: 'AI 输入实景对比',
      html: '<!doctype html><html><body style="margin:0;background:#faf8f4;padding:24px"><h1>AI 输入改造后</h1></body></html>',
    });
    await svc.update(projectId, humanActor, 'BRD-CNT001', { activeSheetId: 'sheet-1' });

    // 2. 普通非对照草稿（2 个独立方案 -> 不应显示卷帘对比按钮）
    await svc.create(projectId, humanActor, {
      id: 'BRD-REG002',
      title: '通知中心新方向探索',
      defaultLayout: 'grid',
      frames: [
        {
          code: '1a',
          title: '侧栏抽屉方案',
          width: 1280,
          height: 800,
          x: 40,
          y: 80,
          html: '<!doctype html><html><body style="margin:0;background:#fff;color:#111;padding:24px"><h1>侧栏抽屉通知流</h1></body></html>',
        },
        {
          code: '1b',
          title: '悬浮胶囊方案',
          width: 1280,
          height: 800,
          x: 1380,
          y: 80,
          html: '<!doctype html><html><body style="margin:0;background:#fff;color:#111;padding:24px"><h1>悬浮胶囊聚合通知</h1></body></html>',
        },
      ],
    });

    // 3. 空白草稿
    await svc.create(projectId, humanActor, {
      id: 'BRD-EMP003',
      title: '空白占位草稿',
      empty: true,
    });

    const css = (
      await Promise.all(
        [
          'web/src/index.css',
          'web/src/pages/engineering-planning/planning.css',
          'web/src/pages/design-workspace/design.css',
          'web/src/pages/design-workspace/design-library-layout.css',
          'web/src/pages/design-workspace/design-board.css',
        ].map(f => readFile(path.resolve(f), 'utf8')),
      )
    )
      .join('\n')
      .replace(/@tailwind\s+\w+;/g, '');

    const bundle = await build({
      stdin: {
        resolveDir: path.resolve('web'),
        loader: 'tsx',
        contents: `
          import { createRoot } from 'react-dom/client';
          import { Route, Routes } from 'react-router-dom';
          import { SurfaceRouter } from './src/components/layout/RouteMotion';
          import { ConsoleLayout } from './src/components/layout/AppShell';
          import { DesignWorkspacePage } from './src/pages/DesignWorkspacePage';
          createRoot(document.getElementById('root')!).render(
            <SurfaceRouter>
              <Routes>
                <Route element={<ConsoleLayout />}>
                  <Route path="/design" element={<DesignWorkspacePage />} />
                </Route>
              </Routes>
            </SurfaceRouter>
          );
        `,
      },
      alias: { '@': path.resolve('web/src') },
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
      loader: { '.css': 'empty', '.svg': 'dataurl' },
      jsx: 'automatic',
      bundle: true,
      write: false,
      format: 'esm',
      splitting: true,
      outdir: 'fixture',
      entryNames: 'app',
      chunkNames: '[name]-[hash]',
    });
    const scripts = new Map(bundle.outputFiles.map(file => ['/' + path.basename(file.path), file.contents]));

    const browser = await chromium.launch(
      process.env.CDS_CHROMIUM_PATH ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' },
    );
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const pageErrors: string[] = [];
      page.on('pageerror', err => pageErrors.push(err.message));

      await page.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        const pathname = url.pathname.replace(/^\/_cds\/api\//, '/api/');

        if (pathname === '/api/auth/status') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              enabled: true,
              mode: 'local',
              user: { id: 'owner-1', username: 'inernoro', name: 'inernoro', isSystemOwner: true },
              improvementAccess: true,
            }),
          });
        }
        if (pathname === '/api/instance-mode') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ previewInstance: false }) });
        }
        if (pathname === '/api/projects') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ projects: [{ id: projectId, name: 'MAP 平台' }] }),
          });
        }
        if (pathname === `/api/projects/${projectId}/design`) {
          const boards = await svc.list(projectId, humanActor, { summary: true });
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              projectId,
              revision: 1,
              permissions: {
                actorId: humanActor.id,
                read: true,
                write: true,
                review: true,
                feedback: true,
                implementation: true,
                steward: true,
              },
              designs: [],
              frameworks: [],
              requirements: [],
              ways: [],
              boards,
            }),
          });
        }
        if (pathname === `/api/projects/${projectId}/design/boards`) {
          const boards = await svc.list(projectId, humanActor, { summary: url.searchParams.get('view') === 'summary' });
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projectId, boards }) });
        }
        if (pathname === `/api/projects/${projectId}/design/boards/BRD-CNT001/cover`) {
          return route.fulfill({ status: 200, contentType: 'image/png', body: VALID_1X1_PNG });
        }
        if (pathname === `/api/projects/${projectId}/design/boards/BRD-REG002/cover`) {
          return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) });
        }
        const boardMatch = /^\/api\/projects\/[^/]+\/design\/boards\/(BRD-[A-Z0-9]+)$/.exec(pathname);
        if (boardMatch) {
          const board = await svc.get(projectId, humanActor, boardMatch[1]!);
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              projectId,
              board,
              actor: { actorId: humanActor.id, actorLabel: humanActor.label, human: true, steward: true, write: true },
            }),
          });
        }
        if (scripts.has(url.pathname)) {
          return route.fulfill({
            status: 200,
            contentType: 'application/javascript; charset=utf-8',
            body: Buffer.from(scripts.get(url.pathname)!),
          });
        }
        if (url.pathname === '/design') {
          return route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html data-theme="light"><head><style>${css}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
          });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });

      // --- 阶段 1：设计主页方案 A+ 叠纸草稿卡（浅色 + 深色） ---
      await page.goto(`http://127.0.0.1/design?project=${projectId}`);
      await page.getByTestId('board-card-BRD-CNT001').waitFor({ state: 'visible' });

      // 彻底移除旧版 4 格不可读假线框 SVG
      expect(await page.locator('.db-board-svg-thumb').count()).toBe(0);

      // 对照草稿：2 层叠纸 + 真实 PNG 封面加载成功 + 卷帘对比胶囊 + 右下角屏数胶囊
      const contrastThumb = page.getByTestId('board-stack-thumb-BRD-CNT001');
      await contrastThumb.locator('.db-paper-layer--back1').waitFor({ state: 'attached' });
      expect(await contrastThumb.locator('.db-paper-layer--back1').count()).toBe(1);
      expect(await contrastThumb.locator('.db-paper-layer--back2').count()).toBe(1);
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="board-stack-thumb-BRD-CNT001"] img.db-paper-cover-img') as HTMLImageElement | null;
        return Boolean(img && img.classList.contains('is-loaded') && img.naturalWidth > 0);
      });
      expect(await page.getByTestId('board-contrast-pill-BRD-CNT001').textContent()).toContain('卷帘对比 · 2 组');
      expect(await page.getByTestId('board-count-pill-BRD-CNT001').textContent()).toContain('2 张纸 · 6 屏');

      // 普通草稿：封面 404 时无破图，直接呈现中文 Editorial Sheet 标题，且无卷帘对比胶囊
      expect(await page.getByTestId('board-contrast-pill-BRD-REG002').count()).toBe(0);
      expect(await page.getByTestId('board-stack-thumb-BRD-REG002').textContent()).toContain('侧栏抽屉通知流');
      expect(await page.getByTestId('board-stack-thumb-BRD-EMP003').textContent()).toContain('空白草稿');

      // 切换深色主题检查无异常与层叠清晰
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
      });
      const darkRimShadow = await contrastThumb.locator('.db-paper-layer--back1').evaluate(el => getComputedStyle(el).boxShadow);
      expect(darkRimShadow).toContain('inset');

      // --- 阶段 2：普通非对照草稿打开 2D 画布，顶栏不得出现「卷帘对比」按钮 ---
      await page.goto(`http://127.0.0.1/design?project=${projectId}&board=BRD-REG002`);
      await page.getByTestId('board-open-present-btn').waitFor({ state: 'visible' });
      expect(await page.getByTestId('board-curtain-compare-btn').count()).toBe(0);

      // --- 阶段 3：对照草稿打开 2D 画布 -> 一键卷帘滑动针对比 + 0%/100% 防裁切校验 ---
      await page.goto(`http://127.0.0.1/design?project=${projectId}&board=BRD-CNT001`);
      await page.getByTestId('board-curtain-compare-btn').waitFor({ state: 'visible' });
      expect(await page.getByTestId('frame-compare-role-01-home-before').textContent()).toBe('旧版');
      expect(await page.getByTestId('frame-compare-role-02-home-after').textContent()).toBe('新版');
      expect(await page.getByTestId('frame-curtain-compare-btn-01-home-before').isVisible()).toBe(true);

      await page.getByTestId('board-curtain-compare-btn').click();
      await page.getByTestId('board-curtain-stage').waitFor({ state: 'visible' });
      expect(await page.getByTestId('present-mode-curtain').getAttribute('aria-pressed')).toBe('true');
      expect(await page.getByTestId('curtain-pct-readout').textContent()).toContain('旧 50% / 新 50%');

      // 校验「全旧/对半/全新」已归位于外置方向条（不塞在演示顶栏里造成切换抖动）
      expect(await page.getByTestId('present-desktop-topbar').locator('[data-testid="curtain-preset-group"]').count()).toBe(0);
      expect(await page.getByTestId('curtain-orient-bar').locator('[data-testid="curtain-preset-group"]').count()).toBe(1);

      // 测量顶栏各核心按钮横坐标：在「卷帘对比 <-> 逐屏放映」及「适应舞台 <-> 100%」切换下严禁横向跳位（<= 0.5px）
      const measureTopbarX = async () => {
        const ids = [
          'present-mode-slides',
          'present-mode-curtain',
          'present-scope-all',
          'present-scope-sheet',
          'present-sheet-switcher',
          'present-frame-counter',
          'present-vote-btn',
          'present-comment-btn',
          'present-winner-btn',
          'present-fit-toggle-btn',
          'present-copy-link-btn',
        ];
        const out: Record<string, number> = {};
        for (const id of ids) {
          const box = await page.getByTestId(id).boundingBox();
          expect(box).not.toBeNull();
          out[id] = box!.x;
        }
        return out;
      };
      const curtainTopbarX = await measureTopbarX();
      await page.getByTestId('present-mode-slides').click();
      expect(await page.getByTestId('board-curtain-stage').count()).toBe(0);
      const slidesTopbarX = await measureTopbarX();
      for (const [id, xBefore] of Object.entries(curtainTopbarX)) {
        expect(Math.abs(slidesTopbarX[id]! - xBefore), `按钮 ${id} 切换模式后发生横向位移`).toBeLessThanOrEqual(0.5);
      }
      await page.getByTestId('present-fit-toggle-btn').click();
      const zoomedTopbarX = await measureTopbarX();
      for (const [id, xBefore] of Object.entries(curtainTopbarX)) {
        expect(Math.abs(zoomedTopbarX[id]! - xBefore), `按钮 ${id} 切换缩放后发生横向位移`).toBeLessThanOrEqual(0.5);
      }
      await page.getByTestId('present-fit-toggle-btn').click();
      await page.getByTestId('present-mode-curtain').click();
      await page.getByTestId('board-curtain-stage').waitFor({ state: 'visible' });
      // 切换到长标题纸张 2，校验纸张切换器定宽锁位、全部 11 个按钮横坐标仍 <= 0.5px
      await page.getByTestId('present-sheet-switcher').click();
      await page.getByTestId(`present-sheet-option-${sheet2Res.sheet.id}`).click();
      const sheet2TopbarX = await measureTopbarX();
      for (const [id, xBefore] of Object.entries(curtainTopbarX)) {
        expect(Math.abs(sheet2TopbarX[id]! - xBefore), `切纸后按钮 ${id} 发生横向位移`).toBeLessThanOrEqual(0.5);
      }
      // 切回纸张 1 继续后续验证
      await page.getByTestId('present-sheet-switcher').click();
      await page.getByTestId('present-sheet-option-sheet-1').click();

      // 校验方向标识条严格在视口正上方，零遮挡
      const orientBox = await page.getByTestId('curtain-orient-bar').boundingBox();
      const vpBox = await page.locator('.db-curtain-viewport').boundingBox();
      expect(orientBox).not.toBeNull();
      expect(vpBox).not.toBeNull();
      expect(orientBox!.y + orientBox!.height).toBeLessThanOrEqual(vpBox!.y + 1);

      // 点击「全新 (0%)」并核查 42px 滑动针圆钮位于 clip-box 外部，0% 边缘完全不裁切
      await page.getByTestId('curtain-preset-after').click();
      expect(await page.getByTestId('curtain-pct-readout').textContent()).toContain('旧 0% / 新 100%');
      const afterClip0 = await page.getByTestId('curtain-after-layer').evaluate(el => getComputedStyle(el).clipPath);
      expect(afterClip0).toMatch(/inset\(0(?:px)? 0(?:px)? 0(?:px)? 0(?:%|px)?\)/);
      const knobAt0 = await page.getByTestId('board-curtain-knob').boundingBox();
      expect(knobAt0).not.toBeNull();
      expect(knobAt0!.width).toBeGreaterThanOrEqual(36);
      expect(knobAt0!.height).toBeGreaterThanOrEqual(36);
      const vpOverflow = await page.locator('.db-curtain-viewport').evaluate(el => getComputedStyle(el).overflow);
      expect(vpOverflow).toBe('visible');

      // 点击「全旧 (100%)」并核查 100% 边缘完全不裁切
      await page.getByTestId('curtain-preset-before').click();
      expect(await page.getByTestId('curtain-pct-readout').textContent()).toContain('旧 100% / 新 0%');
      const knobAt100 = await page.getByTestId('board-curtain-knob').boundingBox();
      expect(knobAt100).not.toBeNull();
      expect(knobAt100!.width).toBeGreaterThanOrEqual(36);

      // 真实鼠标拖动滑动针回中线附近（约 35%）
      await page.getByTestId('curtain-preset-half').click();
      const knobMid = await page.getByTestId('board-curtain-knob').boundingBox();
      await page.mouse.move(knobMid!.x + knobMid!.width / 2, knobMid!.y + knobMid!.height / 2);
      await page.mouse.down();
      await page.mouse.move(vpBox!.x + vpBox!.width * 0.35, knobMid!.y + knobMid!.height / 2, { steps: 6 });
      await page.mouse.up();
      const draggedVal = Number(await page.getByTestId('board-curtain-knob').getAttribute('aria-valuenow'));
      expect(draggedVal).toBeGreaterThanOrEqual(28);
      expect(draggedVal).toBeLessThanOrEqual(42);

      // 切到第 2 组（移动端 375x812），验证卷帘视口自动收窄为竖屏且方向条零遮挡
      await page.getByTestId('curtain-pair-tab-2').click();
      expect(await page.locator('.db-curtain-viewport').getAttribute('data-mobile-frame')).toBe('true');
      const mobVpBox = await page.locator('.db-curtain-viewport').boundingBox();
      expect(mobVpBox!.width).toBeLessThan(mobVpBox!.height);

      // 一键切换回「逐屏放映」再退出演示
      await page.getByTestId('present-mode-slides').click();
      expect(await page.getByTestId('board-curtain-stage').count()).toBe(0);

      // 窄桌面 960x720 + 100% 宽松尺度（16px 根字号）校验顶栏三区绝不重叠、不溢出
      await page.getByTestId('present-mode-curtain').click();
      await page.getByTestId('board-curtain-stage').waitFor({ state: 'visible' });
      await page.setViewportSize({ width: 960, height: 720 });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '16px';
      });
      const leadBox960 = await page.locator('.db-present-zone--lead').boundingBox();
      const centerBox960 = await page.locator('.db-present-zone--center').boundingBox();
      const actionsBox960 = await page.locator('.db-present-zone--actions').boundingBox();
      expect(leadBox960).not.toBeNull();
      expect(centerBox960).not.toBeNull();
      expect(actionsBox960).not.toBeNull();
      expect(leadBox960!.x + leadBox960!.width).toBeLessThanOrEqual(centerBox960!.x + 1);
      expect(centerBox960!.x + centerBox960!.width).toBeLessThanOrEqual(actionsBox960!.x + 1);
      expect(actionsBox960!.x + actionsBox960!.width).toBeLessThanOrEqual(960 + 1);
      // 768x720 临界窄桌面仍保留缩放切换按钮可用且三区零重叠
      await page.setViewportSize({ width: 768, height: 720 });
      expect(await page.getByTestId('present-fit-toggle-btn').isVisible()).toBe(true);
      const centerBox768 = await page.locator('.db-present-zone--center').boundingBox();
      const actionsBox768 = await page.locator('.db-present-zone--actions').boundingBox();
      expect(centerBox768!.x + centerBox768!.width).toBeLessThanOrEqual(actionsBox768!.x + 1);
      expect(actionsBox768!.x + actionsBox768!.width).toBeLessThanOrEqual(768 + 1);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });
      await page.setViewportSize({ width: 1440, height: 900 });

      await page.keyboard.press('Escape');
      await page.getByTestId('board-curtain-compare-btn').waitFor({ state: 'visible' });

      // --- 阶段 4：移动端 375x812 视口校验主页与卷帘对比无水平溢出 ---
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(`http://127.0.0.1/design?project=${projectId}`);
      await page.getByTestId('board-card-BRD-CNT001').waitFor({ state: 'visible' });
      const libOverflow375 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(libOverflow375).toBeLessThanOrEqual(2);

      await page.goto(`http://127.0.0.1/design?project=${projectId}&board=BRD-CNT001`);
      await page.getByTestId('board-curtain-compare-btn').waitFor({ state: 'visible' });
      await page.getByTestId('board-curtain-compare-btn').click();
      await page.getByTestId('board-curtain-stage').waitFor({ state: 'visible' });
      const curtainOverflow375 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(curtainOverflow375).toBeLessThanOrEqual(2);

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
