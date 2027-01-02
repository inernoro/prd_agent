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

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('原生黑洞比例、15° 暖玻璃骨架与封面/纸叠舒展过渡', () => {
  it('源码契约：黑洞禁旋禁装饰、原生 56 帧精灵零额外 img、15° 扫光与纸叠舒展结束归零', async () => {
    const [gemSrc, indexCss, boardCss] = await Promise.all([
      readFile(path.resolve('web/src/components/brand/CdsGem.tsx'), 'utf8'),
      readFile(path.resolve('web/src/index.css'), 'utf8'),
      readFile(path.resolve('web/src/pages/design-workspace/design-board.css'), 'utf8'),
    ]);

    expect(gemSrc).toContain("import('./orbitSheet')");
    expect(gemSrc).toContain('cds-black-hole-sprite');
    expect(gemSrc).toContain('reducedSurfaceMotion()');
    expect(gemSrc).toContain('IntersectionObserver');
    expect(gemSrc).not.toContain('mark.append(img');

    const holeLoadBlock = indexCss.slice(
      indexCss.indexOf('@keyframes cds-hole-load'),
      indexCss.indexOf('@keyframes cds-hole-load') + 260,
    );
    expect(holeLoadBlock).toContain('@keyframes cds-hole-load');
    expect(holeLoadBlock).not.toContain('rotate(');

    expect(indexCss).toContain('@keyframes cds-loading-skeleton-sheen');
    expect(indexCss).toContain('linear-gradient(\n      105deg');

    const unfoldBlock = boardCss.slice(
      boardCss.indexOf('@keyframes db-paper-unfold'),
      boardCss.indexOf('@keyframes db-paper-unfold') + 300,
    );
    expect(unfoldBlock).toContain('transform: none;');
    expect(unfoldBlock).toContain('filter: none;');
  });

  it('真实 Chromium E2E：验证草稿顶栏防 1px 塌缩、无修饰大号原生动画黑洞、1:1 主页骨架、封面柔焦渐清与移动 375 零溢出', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());
    await svc.create(projectId, humanActor, {
      id: 'BRD-LOAD01',
      title: '加载过渡与黑洞比例验证草稿',
      defaultLayout: 'grid',
      frames: [
        {
          code: '01-home',
          title: '首屏方案',
          width: 1280,
          height: 800,
          x: 60,
          y: 100,
          html: '<!doctype html><html><body style="margin:0;background:#faf8f4;color:#1c1917;padding:32px;font-family:sans-serif"><h1>纸叠舒展帧 01</h1></body></html>',
        },
        {
          code: '02-detail',
          title: '详情方案',
          width: 1280,
          height: 800,
          x: 1420,
          y: 100,
          html: '<!doctype html><html><body style="margin:0;background:#ffffff;color:#1c1917;padding:32px;font-family:sans-serif"><h1>纸叠舒展帧 02</h1></body></html>',
        },
      ],
    });

    const orbitWebp = await readFile(path.resolve('web/src/components/brand/orbit.webp'));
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
    const scripts = new Map(bundle.outputFiles.map(file => ['/' + path.basename(file.path), Buffer.from(file.contents)]));

    const browser = await chromium.launch(
      process.env.CDS_CHROMIUM_PATH ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' },
    );

    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const pageErrors: string[] = [];
      page.on('pageerror', err => pageErrors.push(err.message));

      let holdBoardDetail = true;
      const boardDetailResolvers: Array<() => void> = [];
      let holdLibrary = false;
      const libraryResolvers: Array<() => void> = [];
      let holdCoverPng = true;
      const coverResolvers: Array<() => void> = [];
      const flush = (list: Array<() => void>) => {
        while (list.length) list.shift()?.();
      };

      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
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
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ previewInstance: false }),
          });
        }
        if (pathname === '/api/projects') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ projects: [{ id: projectId, name: 'MAP 平台' }] }),
          });
        }
        if (pathname === `/api/projects/${projectId}/design`) {
          if (holdLibrary) {
            await new Promise<void>(resolve => {
              libraryResolvers.push(resolve);
            });
          }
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
              systems: [{ id: 'map', name: 'MAP', modules: [] }],
              frameworks: [],
              requirements: [],
              ways: [],
              designs: [
                {
                  id: 'DSN-COVER1',
                  projectId,
                  comments: [],
                  runs: [],
                  versions: [
                    {
                      version: 26,
                      title: 'MAP 快速创作',
                      group: 'MAP · 创作',
                      sourceCommit: 'a'.repeat(40),
                      sha256: '1'.repeat(64),
                      prototypeId: 'art-proto-1',
                      createdAt: '2026-12-21T08:00:00Z',
                      publisher: { id: humanActor.id, label: '管理员' },
                      rationale: '',
                      screens: [{ id: 'main', name: '主界面', themes: ['dark', 'light'] }],
                      acceptance: [],
                      spec: {},
                      tags: [],
                      decisionIds: [],
                      resolves: {},
                      cover: { id: 'art-cover-light', sha256: 'a'.repeat(64), screenId: 'main', theme: 'light' },
                      coverDark: { id: 'art-cover-dark', sha256: 'b'.repeat(64), screenId: 'main', theme: 'dark' },
                    },
                  ],
                },
              ],
              boards,
              briefs: [],
              viewerState: { designs: {} },
            }),
          });
        }
        if (pathname === `/api/projects/${projectId}/design/boards`) {
          const boards = await svc.list(projectId, humanActor, { summary: true });
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ projectId, boards }),
          });
        }
        if (pathname === `/api/projects/${projectId}/design/boards/BRD-LOAD01`) {
          if (holdBoardDetail) {
            await new Promise<void>(resolve => {
              boardDetailResolvers.push(resolve);
            });
          }
          const board = await svc.get(projectId, humanActor, 'BRD-LOAD01');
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
        if (pathname.startsWith(`/api/projects/${projectId}/design/artifacts/`)) {
          if (holdCoverPng) {
            await new Promise<void>(resolve => {
              coverResolvers.push(resolve);
            });
          }
          return route.fulfill({ status: 200, contentType: 'image/png', body: VALID_1X1_PNG });
        }
        if (url.pathname.endsWith('orbit.webp')) {
          return route.fulfill({ status: 200, contentType: 'image/webp', body: orbitWebp });
        }
        if (scripts.has(url.pathname)) {
          return route.fulfill({
            status: 200,
            contentType: 'application/javascript; charset=utf-8',
            body: scripts.get(url.pathname),
          });
        }
        if (url.pathname === '/design') {
          return route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html data-theme="dark"><head><meta charset="UTF-8"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
          });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });

      // 1. 2D Board Studio Loading Skeleton (Desktop 1440 Dark -> Mobile 375 -> Handoff)
      await page.goto('http://cds.test/design?project=prd-agent&board=BRD-LOAD01', { waitUntil: 'domcontentloaded' });
      const studioSkeleton = page.getByTestId('board-studio-loading-skeleton');
      await studioSkeleton.waitFor({ state: 'visible' });

      // Wait for native 56-frame orbit.webp black-hole sprite to decode and activate
      await expect.poll(async () => {
        return page.evaluate(() => {
          const mark = document.querySelector('[data-testid="board-loading-status-badge"] .cds-logo-loader-mark') as HTMLElement | null;
          return {
            orbitActive: mark?.dataset.orbitActive ?? null,
            spriteCount: mark?.querySelectorAll('.cds-black-hole-sprite').length ?? 0,
            extraImgs: mark?.querySelectorAll('img').length ?? 0,
          };
        });
      }).toEqual({ orbitActive: 'true', spriteCount: 1, extraImgs: 0 });

      const desktopStudioMetrics = await page.evaluate(() => {
        const pills = Array.from(document.querySelectorAll('.db-board-loading-topbar .db-board-loading-pill'))
          .map(el => el.getBoundingClientRect())
          .filter(r => r.width > 0 || r.height > 0);
        const mark = document.querySelector('[data-testid="board-loading-status-badge"] .cds-logo-loader-mark') as HTMLElement | null;
        const markRect = mark?.getBoundingClientRect();
        const markStyle = mark ? getComputedStyle(mark) : null;
        const frames = Array.from(document.querySelectorAll('.db-board-loading-art')).map(el => el.getBoundingClientRect());
        const dock = document.querySelector('.db-board-loading-dock')?.getBoundingClientRect();
        return {
          pillCount: pills.length,
          minPillWidth: Math.min(...pills.map(p => p.width)),
          minPillHeight: Math.min(...pills.map(p => p.height)),
          markWidth: markRect?.width ?? 0,
          markHeight: markRect?.height ?? 0,
          markOutlineStyle: markStyle?.outlineStyle ?? '',
          markFilter: markStyle?.filter ?? '',
          frameCount: frames.length,
          row0Aligned: frames.length >= 2 && Math.abs(frames[0].top - frames[1].top) < 2 && frames[1].left > frames[0].left,
          dockVisible: Boolean(dock && dock.width > 120 && dock.height >= 36),
        };
      });

      expect(desktopStudioMetrics.pillCount).toBeGreaterThanOrEqual(7);
      expect(desktopStudioMetrics.minPillWidth).toBeGreaterThanOrEqual(28);
      expect(desktopStudioMetrics.minPillHeight).toBeGreaterThanOrEqual(26);
      expect(desktopStudioMetrics.markWidth).toBeGreaterThanOrEqual(42);
      expect(desktopStudioMetrics.markHeight).toBeGreaterThanOrEqual(42);
      expect(desktopStudioMetrics.markOutlineStyle).toBe('none');
      expect(desktopStudioMetrics.markFilter).toBe('none');
      expect(desktopStudioMetrics.frameCount).toBe(4);
      expect(desktopStudioMetrics.row0Aligned).toBe(true);
      expect(desktopStudioMetrics.dockVisible).toBe(true);

      // Mobile 375: 1-column stack, dock hidden, zero horizontal overflow
      await page.setViewportSize({ width: 375, height: 812 });
      const mobileStudioMetrics = await page.evaluate(() => {
        const frames = Array.from(document.querySelectorAll('.db-board-loading-art')).map(el => el.getBoundingClientRect());
        const dock = document.querySelector('.db-board-loading-dock') as HTMLElement | null;
        return {
          singleCol: frames.length >= 2 && frames[1].top > frames[0].bottom,
          dockDisplay: dock ? getComputedStyle(dock).display : 'none',
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(mobileStudioMetrics.singleCol).toBe(true);
      expect(mobileStudioMetrics.dockDisplay).toBe('none');
      expect(mobileStudioMetrics.overflowX).toBeLessThanOrEqual(1);

      // Release board detail -> smooth Paper Unfold transition to real 2D canvas
      await page.setViewportSize({ width: 1440, height: 900 });
      holdBoardDetail = false;
      flush(boardDetailResolvers);
      await page.getByTestId('board-frame-01-home').waitFor({ state: 'visible' });
      await expect.poll(async () => {
        return page.evaluate(() => {
          const vp = document.querySelector('[data-testid="board-frame-01-home"] .db-frame-viewport') as HTMLElement | null;
          if (!vp) return null;
          const st = getComputedStyle(vp);
          return { opacity: Number(st.opacity), filter: st.filter };
        });
      }).toEqual({ opacity: 1, filter: 'none' });

      // Toggling data-just-updated must NOT replay db-paper-unfold on .db-frame-viewport
      const replayedAfterUpdate = await page.evaluate(() => {
        const node = document.querySelector('[data-testid="board-frame-01-home"]') as HTMLElement | null;
        const vp = node?.querySelector('.db-frame-viewport') as HTMLElement | null;
        if (!node || !vp) return -1;
        node.setAttribute('data-just-updated', 'true');
        void vp.offsetWidth;
        node.removeAttribute('data-just-updated');
        void vp.offsetWidth;
        return vp.getAnimations().filter(a => (a as CSSAnimation).animationName === 'db-paper-unfold').length;
      });
      expect(replayedAfterUpdate).toBe(0);

      // 2. Present Mode Loading Skeleton
      holdBoardDetail = true;
      await page.goto('http://cds.test/design?project=prd-agent&board=BRD-LOAD01&mode=present&frame=01-home', { waitUntil: 'domcontentloaded' });
      const presentShell = page.getByTestId('board-present-loading-shell');
      await presentShell.waitFor({ state: 'visible' });
      const presentMarkWidth = await page.evaluate(() => {
        const mark = document.querySelector('[data-testid="board-present-loading-shell"] .cds-logo-loader-mark');
        return mark ? mark.getBoundingClientRect().width : 0;
      });
      expect(presentMarkWidth).toBeGreaterThanOrEqual(42);
      holdBoardDetail = false;
      flush(boardDetailResolvers);

      // 3. Design Library Skeleton (1:1 Left Rail + Stacked Paper Silhouettes) & Formal Cover Blur-to-Sharp Reveal
      holdLibrary = true;
      holdCoverPng = true;
      await page.goto('http://cds.test/design?project=prd-agent', { waitUntil: 'domcontentloaded' });
      const libSkeleton = page.locator('.dw-library-skeleton');
      await libSkeleton.waitFor({ state: 'visible' });

      const libSkeletonMetrics = await page.evaluate(() => {
        const rail = document.querySelector('.dw-library-skeleton .db-library-rail')?.getBoundingClientRect();
        const decks = document.querySelectorAll('.dw-library-skeleton .dw-skeleton-deck').length;
        const cards = document.querySelectorAll('.dw-library-skeleton .dw-design-card').length;
        const hasLegacyAttention = Boolean(document.querySelector('.dw-library-skeleton [aria-label="等你处理"]'));
        return { railWidth: rail?.width ?? 0, decks, cards, hasLegacyAttention };
      });
      expect(libSkeletonMetrics.railWidth).toBeGreaterThanOrEqual(200);
      expect(libSkeletonMetrics.decks).toBeGreaterThanOrEqual(3);
      expect(libSkeletonMetrics.cards).toBe(6);
      expect(libSkeletonMetrics.hasLegacyAttention).toBe(false);

      // Mobile 375 library skeleton zero overflow
      await page.setViewportSize({ width: 375, height: 812 });
      const mobileLibOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(mobileLibOverflow).toBeLessThanOrEqual(1);

      // Release library data, keep cover PNG pending -> verify Dark cover loader (ZERO 1px white box, 1 img only!)
      await page.setViewportSize({ width: 1440, height: 900 });
      holdLibrary = false;
      flush(libraryResolvers);

      const coverCard = page.getByTestId('design-card-DSN-COVER1');
      await coverCard.waitFor({ state: 'visible' });
      await coverCard.scrollIntoViewIfNeeded();

      const pendingCoverMetrics = await page.evaluate(() => {
        const card = document.querySelector('[data-testid="design-card-DSN-COVER1"]');
        if (!card) return null;
        const stage = card.querySelector('.dw-cover-stage');
        const loader = card.querySelector('.dw-cover-loader') as HTMLElement | null;
        const orb = card.querySelector('.dw-cover-loader .cds-logo-loader-mark') as HTMLElement | null;
        const imgs = card.querySelectorAll('.dw-thumb img');
        const imgStyle = imgs[0] ? getComputedStyle(imgs[0]) : null;
        const thumbRect = card.querySelector('.dw-thumb')?.getBoundingClientRect();
        const hitEl = thumbRect
          ? document.elementFromPoint(thumbRect.left + thumbRect.width / 2, thumbRect.top + thumbRect.height / 2)
          : null;
        return {
          state: stage?.getAttribute('data-cover-state'),
          imgCount: imgs.length,
          imgOpacity: imgStyle?.opacity,
          loaderOpacity: loader ? getComputedStyle(loader).opacity : null,
          orbWidth: orb ? orb.getBoundingClientRect().width : 0,
          hitInfo: hitEl ? `${hitEl.tagName}.${hitEl.className}` : 'null',
          hitIsCardCover: Boolean(hitEl?.closest('.dw-card-cover')),
        };
      });
      expect(pendingCoverMetrics).not.toBeNull();
      expect(pendingCoverMetrics!.state).toBe('loading');
      expect(pendingCoverMetrics!.imgCount).toBe(1);
      expect(pendingCoverMetrics!.imgOpacity).toBe('0');
      expect(pendingCoverMetrics!.loaderOpacity).toBe('1');
      expect(pendingCoverMetrics!.orbWidth).toBeGreaterThanOrEqual(30);
      expect(pendingCoverMetrics!.hitInfo).toContain('dw-card-cover');
      expect(pendingCoverMetrics!.hitIsCardCover).toBe(true);

      // Release cover PNG -> verify blur-to-sharp reveal completes smoothly and click target stays .dw-card-cover
      holdCoverPng = false;
      flush(coverResolvers);
      await expect.poll(async () => {
        return page.evaluate(() => {
          const card = document.querySelector('[data-testid="design-card-DSN-COVER1"]');
          const stage = card?.querySelector('.dw-cover-stage');
          const img = card?.querySelector('.dw-cover-img') as HTMLElement | null;
          const loader = card?.querySelector('.dw-cover-loader') as HTMLElement | null;
          const thumbRect = card?.querySelector('.dw-thumb')?.getBoundingClientRect();
          const hitEl = thumbRect
            ? document.elementFromPoint(thumbRect.left + thumbRect.width / 2, thumbRect.top + thumbRect.height / 2)
            : null;
          return {
            state: stage?.getAttribute('data-cover-state'),
            imgOpacity: img ? Number(getComputedStyle(img).opacity) : 0,
            imgFilter: img ? getComputedStyle(img).filter : '',
            loaderOpacity: loader ? Number(getComputedStyle(loader).opacity) : 1,
            hitIsCardCover: Boolean(hitEl?.closest('.dw-card-cover')),
          };
        });
      }).toEqual({ state: 'loaded', imgOpacity: 1, imgFilter: 'none', loaderOpacity: 0, hitIsCardCover: true });

      expect(pageErrors).toEqual([]);
      await context.close();
    } finally {
      await browser.close();
    }
  }, 60_000);
});
