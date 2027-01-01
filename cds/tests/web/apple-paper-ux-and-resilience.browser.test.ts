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

describe('真实 Chromium E2E：左轨 502 自愈、演示零历史污染与确定返回、小地图视口拖拽与 Ctrl+Z 撤销', () => {
  it('覆盖 4 项功能闭环与数字序号/左栏视觉回归', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());
    await svc.create(projectId, humanActor, {
      id: 'BRD-E2E901',
      title: 'Apple 纸张悬浮与交互 E2E 校验',
      defaultLayout: 'compare-2',
      frames: [
        { code: '01-canvas-before', title: '01 浅色现状 Before', width: 1440, height: 900, x: 40, y: 56, html: '<!doctype html><html><body><h1>Frame 1</h1></body></html>' },
        { code: '02-canvas-after', title: '2 分钟快速上手', width: 1440, height: 900, x: 1560, y: 56, html: '<!doctype html><html><body><h1>Frame 2</h1></body></html>' },
        { code: '03-dark-before', title: '03 深色现状 Before', width: 1440, height: 900, x: 40, y: 1080, html: '<!doctype html><html><body><h1>Frame 3</h1></body></html>' },
        { code: '04-dark-after', title: '04 深色改版 After', width: 375, height: 812, x: 1560, y: 1080, html: '<!doctype html><html><body><h1>Frame 4</h1></body></html>' },
      ],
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

      let authCalls = 0;

      await page.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        const pathname = url.pathname.replace(/^\/_cds\/api\//, '/api/');

        if (pathname === '/api/auth/status') {
          authCalls += 1;
          // First request fails with 502 (simulating CDS restart window); second recovers with full owner session
          if (authCalls === 1) {
            return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'restarting' }) });
          }
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              enabled: true,
              mode: 'local',
              logoutEndpoint: '/api/auth/logout',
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
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ projectId, boards }),
          });
        }
        if (pathname === `/api/projects/${projectId}/design/boards/BRD-E2E901`) {
          if (req.method() === 'GET') {
            const board = await svc.get(projectId, humanActor, 'BRD-E2E901');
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
          if (req.method() === 'PUT') {
            const updated = await svc.update(projectId, humanActor, 'BRD-E2E901', JSON.parse(req.postData() ?? '{}'));
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ projectId, board: updated.board }),
            });
          }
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

      // 1. Open Design Library: first /api/auth/status returns 502 -> ShellChrome auto-retries and self-heals left rail!
      await page.goto(`http://127.0.0.1/design?project=${projectId}`);
      await page.locator('.db-library-rail').waitFor();

      await expect.poll(() => authCalls, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
      await page.locator('.cds-rail a[aria-label="发布中心"]').waitFor({ timeout: 5000 });
      await page.locator('.cds-rail a[aria-label="感知"]').waitFor({ timeout: 5000 });
      await page.locator('.cds-rail a[aria-label="CDS 系统设置"]').waitFor({ timeout: 5000 });

      // Verify upgraded left rail geometry (232px column, >= 36px rows)
      const railBox = await page.locator('.db-library-rail').boundingBox();
      const railItemBox = await page.locator('.db-library-rail .db-rail-item').first().boundingBox();
      expect(railBox!.width).toBeGreaterThanOrEqual(220);
      expect(railItemBox!.height).toBeGreaterThanOrEqual(34);

      // 2. Click into draft BRD-E2E901 -> enter Present -> switch slides twice -> exit Present -> click < 返回
      await page.locator('[data-surface-card="board:BRD-E2E901"]').click();
      await page.getByTestId('board-frame-01-canvas-before').waitFor();

      // Verify human numeric index ("01", NOT raw slug "01-canvas-before")
      // AND verify natural leading single-digit title ("2 分钟快速上手") is preserved without stripping "2 "
      const badgeText = await page.locator('[data-testid="board-frame-01-canvas-before"] .db-frame-code').textContent();
      const badgeCodeAttr = await page.locator('[data-testid="board-frame-01-canvas-before"] .db-frame-code').getAttribute('data-frame-code');
      const titleText = await page.locator('[data-testid="board-frame-01-canvas-before"] .db-frame-title').textContent();
      const naturalNumTitle = await page.locator('[data-testid="board-frame-02-canvas-after"] .db-frame-title').textContent();
      expect(badgeText?.trim()).toBe('01');
      expect(badgeCodeAttr).toBe('01-canvas-before');
      expect(titleText?.trim()).toBe('浅色现状 Before');
      expect(naturalNumTitle?.trim()).toBe('2 分钟快速上手');

      // 2a. Zero horizontal shift when selecting/activating a frame (no jumping dot before "01")
      // AND inline top-right icon toolbar aligns vertically with header row (not floating sky-high!)
      const frame1Handle = page.locator('[data-testid="board-frame-01-canvas-before"] .db-frame-handle');
      const frame1Title = page.locator('[data-testid="board-frame-01-canvas-before"] .db-frame-title');
      const frame1TitleXBefore = (await frame1Title.boundingBox())!.x;
      await frame1Handle.hover();
      await page.getByTestId('frame-interact-btn-01-canvas-before').click();
      await page.waitForTimeout(80);
      const frame1TitleXInteractive = (await frame1Title.boundingBox())!.x;
      expect(Math.abs(frame1TitleXInteractive - frame1TitleXBefore)).toBeLessThan(0.5);
      // Exit interactive mode back to clean select state
      await page.keyboard.press('Escape');
      await page.waitForTimeout(60);

      // Verify top-right action bar is inline in flex flow (aligned vertically AND never overlaps title container!)
      await frame1Handle.hover();
      const handleBox = (await frame1Handle.boundingBox())!;
      const titleGroupBox = (await frame1Handle.locator('> .dw-row').first().boundingBox())!;
      const actionsBox = (await frame1Handle.locator('.db-frame-handle-actions').boundingBox())!;
      const handleCenterY = handleBox.y + handleBox.height / 2;
      const actionsCenterY = actionsBox.y + actionsBox.height / 2;
      expect(Math.abs(actionsCenterY - handleCenterY)).toBeLessThan(8);
      expect(titleGroupBox.x + titleGroupBox.width).toBeLessThanOrEqual(actionsBox.x + 1);

      // Verify universal buttons are icon-only (zero Chinese label clutter) while 拍板 CTA keeps icon + label
      expect((await page.getByTestId('frame-tweak-btn-01-canvas-before').textContent())?.trim()).toBe('');
      expect((await page.getByTestId('frame-interact-btn-01-canvas-before').textContent())?.trim()).toBe('');
      expect((await page.getByTestId('frame-link-btn-01-canvas-before').textContent())?.trim()).toBe('');
      expect((await page.getByTestId('frame-focus-btn-01-canvas-before').textContent())?.trim()).toBe('');
      expect((await page.getByTestId('frame-vote-btn-01-canvas-before').textContent())?.trim()).toBe('');
      expect((await page.getByTestId('frame-comment-btn-01-canvas-before').textContent())?.trim()).toBe('');
      expect((await page.getByTestId('frame-edit-btn-01-canvas-before').textContent())?.trim()).toBe('');
      expect((await page.getByTestId('frame-winner-btn-01-canvas-before').textContent())?.trim()).toBe('拍板');

      // 2b. Viewport preset cycling includes original 1440px + exposes 1-click restore + Ctrl+Z undo!
      await frame1Handle.hover();
      await page.getByTestId('frame-viewport-btn-01-canvas-before').click();
      await expect
        .poll(async () => (await page.getByTestId('frame-viewport-btn-01-canvas-before').textContent())?.trim())
        .toBe('768×900');
      await page.getByTestId('frame-reset-size-btn-01-canvas-before').waitFor();
      // Even at 768px zoomed out with the restore button visible, the action bar MUST NOT overflow the frame width!
      const frame1Box768 = (await page.getByTestId('board-frame-01-canvas-before').boundingBox())!;
      const actionsBox768 = (await frame1Handle.locator('.db-frame-handle-actions').boundingBox())!;
      expect(actionsBox768.x + actionsBox768.width).toBeLessThanOrEqual(frame1Box768.x + frame1Box768.width + 1);
      await page.getByTestId('frame-reset-size-btn-01-canvas-before').click();
      await expect
        .poll(async () => (await page.getByTestId('frame-viewport-btn-01-canvas-before').textContent())?.trim())
        .toBe('1440×900');
      // Cycle again and verify Ctrl+Z also restores 1440×900!
      await page.getByTestId('frame-viewport-btn-01-canvas-before').click();
      await expect
        .poll(async () => (await page.getByTestId('frame-viewport-btn-01-canvas-before').textContent())?.trim())
        .toBe('768×900');
      await page.keyboard.press('Control+z');
      await expect
        .poll(async () => (await page.getByTestId('frame-viewport-btn-01-canvas-before').textContent())?.trim())
        .toBe('1440×900');

      // 2c. Edit modal restore button appears immediately when editing width on a pristine frame (before save!)
      await page.locator('[data-testid="board-frame-02-canvas-after"] .db-frame-handle').hover();
      await page.getByTestId('frame-edit-btn-02-canvas-after').click();
      const widthInput = page.locator('[role="dialog"] input[type="number"]').first();
      await widthInput.fill('900');
      await page.getByTestId('edit-modal-reset-size-btn').waitFor();
      await page.getByTestId('edit-modal-reset-size-btn').click();
      expect(await widthInput.inputValue()).toBe('1440');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(80);

      const histBeforePresent = await page.evaluate(() => window.history.length);
      await page.getByTestId('board-open-present-btn').click();
      await page.getByTestId('present-next-btn').waitFor();
      await page.getByTestId('present-next-btn').click();
      await page.waitForTimeout(80);
      await page.getByTestId('present-next-btn').click();
      await page.waitForTimeout(80);
      const histAfterSlides = await page.evaluate(() => window.history.length);
      // Zero zombie history entries from slide switching or Present toggle!
      expect(histAfterSlides).toBe(histBeforePresent);

      // Exit Present -> click top-left < 返回 -> MUST land on Design Library, NEVER back in Present!
      await page.getByTestId('present-exit-btn').click();
      await page.getByTestId('board-back-library-btn').waitFor();
      await page.getByTestId('board-back-library-btn').click();
      await page.locator('.db-library-rail').waitFor();
      expect(page.url()).not.toContain('mode=present');
      expect(page.url()).not.toContain('board=BRD-E2E901');

      // 3. Re-enter board -> test Minimap live viewport indicator & continuous pointer drag
      await page.locator('[data-surface-card="board:BRD-E2E901"]').click();
      await page.getByTestId('board-frame-01-canvas-before').waitFor();

      await page.getByTestId('board-minimap-toggle').click();
      const mmPanel = page.getByTestId('board-minimap-panel');
      const mmViewport = page.getByTestId('board-minimap-viewport');
      await mmViewport.waitFor();

      // Zoom to 100% via Ctrl+0 so viewport box is smaller than whole world
      await page.keyboard.press('Control+0');
      await page.waitForTimeout(260);
      const vpBeforeDrag = await mmViewport.evaluate(el => ({
        x: Number(el.getAttribute('x')),
        y: Number(el.getAttribute('y')),
      }));
      const worldBeforeDrag = await page.locator('.db-canvas-world').evaluate(el => el.style.transform);

      // Drag continuously across minimap from top-left toward bottom-right
      const mmBox = (await mmPanel.boundingBox())!;
      await page.mouse.move(mmBox.x + 28, mmBox.y + 24);
      await page.mouse.down();
      await page.mouse.move(mmBox.x + mmBox.width - 28, mmBox.y + mmBox.height - 22, { steps: 6 });
      const worldMidDrag = await page.locator('.db-canvas-world').evaluate(el => el.style.transform);
      const vpMidDrag = await mmViewport.evaluate(el => ({
        x: Number(el.getAttribute('x')),
        y: Number(el.getAttribute('y')),
      }));
      await page.mouse.up();

      // Camera & minimap viewport indicator MUST move mid-drag (not wait for mouseup!)
      expect(worldMidDrag).not.toBe(worldBeforeDrag);
      expect(Math.hypot(vpMidDrag.x - vpBeforeDrag.x, vpMidDrag.y - vpBeforeDrag.y)).toBeGreaterThan(10);

      // 4. Accidental frame drag -> floating Undo HUD + Ctrl+Z exact coordinate restore!
      await page.keyboard.press('Shift+1');
      await page.waitForTimeout(260);
      const frame1 = page.getByTestId('board-frame-01-canvas-before');
      const origPos = await frame1.evaluate(el => ({ left: el.style.left, top: el.style.top }));
      const hBox = (await frame1.locator('.db-frame-handle').boundingBox())!;
      await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(hBox.x + hBox.width / 2 + 120, hBox.y + hBox.height / 2 + 80, { steps: 5 });
      await page.mouse.up();

      await page.getByTestId('board-undo-toast').waitFor();
      await page.getByTestId('board-dock-undo-btn').waitFor();
      const movedPos = await frame1.evaluate(el => ({ left: el.style.left, top: el.style.top }));
      expect(movedPos.left).not.toBe(origPos.left);

      // Press Ctrl+Z -> snaps straight back to exact original (left, top) AND clears server manualPos lock!
      await page.keyboard.press('Control+z');
      await expect.poll(async () => frame1.evaluate(el => ({ left: el.style.left, top: el.style.top }))).toEqual(origPos);
      await expect
        .poll(async () => {
          const b = await svc.get(projectId, humanActor, 'BRD-E2E901');
          return b.frames.find(f => f.code === '01-canvas-before')?.manualPos ?? false;
        })
        .toBe(false);

      // 5. Verify Ctrl+Z inside a contenteditable element does NOT hijack canvas undo
      await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(hBox.x + hBox.width / 2 + 90, hBox.y + hBox.height / 2 + 40, { steps: 4 });
      await page.mouse.up();
      const movedPos2 = await frame1.evaluate(el => ({ left: el.style.left, top: el.style.top }));
      expect(movedPos2.left).not.toBe(origPos.left);
      await page.evaluate(() => {
        const ce = document.createElement('div');
        ce.id = 'e2e-ce-test';
        ce.contentEditable = 'true';
        ce.textContent = 'editing';
        document.body.appendChild(ce);
        ce.focus();
      });
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(80);
      expect(await frame1.evaluate(el => ({ left: el.style.left, top: el.style.top }))).toEqual(movedPos2);
      await page.evaluate(() => document.getElementById('e2e-ce-test')?.remove());

      // 5b. Entering and exiting Present mode MUST preserve undo history for the same sheet
      await page.getByTestId('board-open-present-btn').click();
      await page.getByTestId('present-exit-btn').waitFor();
      await page.getByTestId('present-exit-btn').click();
      await page.getByTestId('board-frame-01-canvas-before').waitFor();
      await page.keyboard.press('Control+z');
      await expect.poll(async () => frame1.evaluate(el => ({ left: el.style.left, top: el.style.top }))).toEqual(origPos);

      // 6. Auto-layout then Undo restores layout preference, keeps frames visible, and preserves selected frame
      await page.locator('[data-testid="board-frame-03-dark-before"] .db-frame-handle').click();
      await page.getByTestId('board-layout-menu-trigger').click();
      await page.getByTestId('layout-preset-row').click();
      await page.waitForTimeout(200);
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(260);
      const selectedAfterLayoutUndo = await page
        .locator('[data-testid="board-frame-03-dark-before"]')
        .getAttribute('data-selected');
      expect(selectedAfterLayoutUndo).toBe('true');
      const visibleAfterLayoutUndo = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('.db-frame-node')).some(el => {
          const r = el.getBoundingClientRect();
          return r.right > 20 && r.left < window.innerWidth - 20 && r.bottom > 20 && r.top < window.innerHeight - 20;
        }),
      );
      expect(visibleAfterLayoutUndo).toBe(true);

      // 6b. External board update while unmounted MUST invalidate stale undo history (never overwrite newer coordinates!)
      // First push a fresh undo item via drag/layout, then return to library and mutate the board externally.
      await page.getByTestId('board-layout-menu-trigger').click();
      await page.getByTestId('layout-preset-row').click();
      await page.waitForTimeout(200);
      await page.getByTestId('board-back-library-btn').click();
      await page.locator('.db-library-rail').waitFor();
      const latestBoard = await svc.get(projectId, humanActor, 'BRD-E2E901');
      await svc.update(projectId, humanActor, 'BRD-E2E901', {
        expectedRevision: latestBoard.revision,
        frames: latestBoard.frames.map((f, idx) => (idx === 0 ? { ...f, x: 777, y: 222, manualPos: true } : f)),
      });
      await page.locator('[data-surface-card="board:BRD-E2E901"]').click();
      await page.getByTestId('board-frame-01-canvas-before').waitFor();
      await expect.poll(async () => frame1.evaluate(el => el.style.left)).toBe('777px');
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(160);
      expect(await frame1.evaluate(el => el.style.left)).toBe('777px');

      // 7. Filtered All-Artifacts overview keeps canonical sheet index ("03", NOT renumbered to "01")
      await page.getByTestId('board-all-artifacts-btn').click();
      await page.getByTestId('all-artifacts-search').fill('深色现状');
      const filteredBadge = await page
        .locator('[data-testid="all-artifacts-card-sheet-1-03-dark-before"] .db-all-frame-index')
        .textContent();
      expect(filteredBadge?.trim()).toBe('03');

      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
