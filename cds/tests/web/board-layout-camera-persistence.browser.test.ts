import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import {
  arrangeBoardFrames,
  clampBoardCameraToContent,
  evaluateBoardCameraVisibility,
  hasPathologicalAgentCoordinates,
  type DesignBoardEntry,
  type DesignBoardFrame,
} from '../../src/shared/design-board.js';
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
const agentActor: DesignActor = {
  id: 'project-key:demo',
  label: 'demo-agent',
  kind: 'agent',
  steward: false,
  permissions: ['read', 'write', 'propose'],
};

describe('CDS 设计草稿结构化排布预设、人类坐标原位刷新与永不越界黑屏回归验证', () => {
  it('智能体漏传坐标、乱传重叠/两万像素离群坐标及删帧留洞时自动按 2x2 / 4x4 结构化网格归一化，同时严格保护人类手工锁定坐标', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());

    // 1. 2x2 双列对比（compare-2）：智能体完全不传 x/y 或乱传 (0,0) 重叠坐标，自动排成严格 2 列矩阵
    const createdCompare = await svc.create(projectId, agentActor, {
      title: '双列前后对照草稿',
      defaultLayout: 'compare-2',
      frames: [
        { code: '01-before', title: '现状 A', width: 1440, height: 900, x: 0, y: 0, html: '<html><body>1</body></html>' },
        { code: '02-after', title: '改版 A', width: 1440, height: 900, x: 0, y: 0, html: '<html><body>2</body></html>' },
        { code: '03-before', title: '现状 B', width: 1440, height: 900, x: 0, y: 0, html: '<html><body>3</body></html>' },
        { code: '04-after', title: '改版 B', width: 1440, height: 900, x: 0, y: 0, html: '<html><body>4</body></html>' },
      ],
    });
    const cmpFrames = createdCompare.board.frames;
    expect(cmpFrames).toHaveLength(4);
    expect(cmpFrames[0]!.x).toBe(40);
    expect(cmpFrames[1]!.x).toBe(1536);
    expect(cmpFrames[0]!.y).toBe(cmpFrames[1]!.y);
    expect(cmpFrames[2]!.x).toBe(40);
    expect(cmpFrames[3]!.x).toBe(1536);
    expect(cmpFrames[2]!.y).toBe(cmpFrames[3]!.y);
    expect(cmpFrames[2]!.y).toBeGreaterThan(cmpFrames[0]!.y + 900);

    // 2. 在 freeform / grid-4 纸张上智能体逐帧 put-frame 不传 x/y：按 4 列折行，绝不 maxX + 28 飞出两万像素
    const created4x4 = await svc.create(projectId, agentActor, {
      title: '4x4 全览草稿',
      defaultLayout: 'grid-4',
      empty: true,
    });
    let latestBoard = created4x4.board;
    for (let i = 1; i <= 8; i += 1) {
      const up = await svc.upsertFrame(projectId, agentActor, latestBoard.id, {
        code: `0${i}-screen`,
        order: i,
        title: `画面 ${i}`,
        width: 1280,
        height: 800,
        html: `<html><body>screen-${i}</body></html>`,
      });
      latestBoard = up.board;
    }
    const xs4 = [...new Set(latestBoard.frames.map(f => f.x))];
    const ys4 = [...new Set(latestBoard.frames.map(f => f.y))];
    expect(xs4.length).toBe(4);
    expect(ys4.length).toBe(2);
    expect(Math.max(...xs4)).toBeLessThan(6000);

    // 3. 删帧空洞自愈：当删除前排画框导致剩余画框出现左上角大空洞或离群孤岛时，自动重排归位；但人类 manualPos 锁定的画板绝不擅动
    const outlierFrames: DesignBoardFrame[] = [
      { id: 'f-drop', code: '4a', title: '待删首帧', file: '4a.html', x: 40, y: 256, width: 1600, height: 1000, html: '<html>a</html>' },
      { id: 'f-5a', code: '5a', title: '原孤悬右上角', file: '5a.html', x: 21999, y: 256, width: 1600, height: 1000, html: '<html>5a</html>' },
      { id: 'f-5b', code: '5b', title: '第二排首帧', file: '5b.html', x: 40, y: 3142, width: 1600, height: 1000, html: '<html>5b</html>' },
      { id: 'f-5c', code: '5c', title: '第二排次帧', file: '5c.html', x: 1696, y: 3142, width: 1600, height: 1000, html: '<html>5c</html>' },
    ];
    expect(hasPathologicalAgentCoordinates(outlierFrames.slice(1), 'freeform')).toBe(true);

    const holeBoard = await svc.create(projectId, humanActor, {
      title: '测试删帧空洞',
      defaultLayout: 'grid-4',
      empty: true,
    });
    // Human explicitly pins custom positions (even close vertical gap < 256px and custom X)
    const humanSaved = await svc.update(projectId, humanActor, holeBoard.board.id, {
      revision: holeBoard.board.revision,
      frames: [
        { id: 'h-1', code: 'h1', title: '人类摆位 1', file: 'h1.html', x: 120, y: 90, width: 1280, height: 800, manualPos: true, html: '<html>1</html>' },
        { id: 'h-2', code: 'h2', title: '人类紧贴摆位 2', file: 'h2.html', x: 140, y: 960, width: 1280, height: 800, manualPos: true, html: '<html>2</html>' },
        { id: 'h-3', code: 'h3', title: '待删帧', file: 'h3.html', x: 2200, y: 90, width: 1280, height: 800, manualPos: true, html: '<html>3</html>' },
      ],
    });
    expect(humanSaved.board.frames[1]!.manualPos).toBe(true);
    const afterHumanDelete = await svc.deleteFrame(projectId, humanActor, holeBoard.board.id, 'h3');
    expect(afterHumanDelete.board.frames.find(f => f.code === 'h1')).toMatchObject({ x: 120, y: 90, manualPos: true });
    expect(afterHumanDelete.board.frames.find(f => f.code === 'h2')).toMatchObject({ x: 140, y: 960, manualPos: true });

    // 智能体通过 upsertFrame 更新 HTML 并原样回传相同 x/y 时，绝不解除人类 manualPos 锁定
    const afterAgentHtmlEcho = await svc.upsertFrame(projectId, agentActor, holeBoard.board.id, {
      expectedRevision: afterHumanDelete.board.revision,
      code: 'h1',
      x: 120,
      y: 90,
      html: '<html>1-updated-by-agent</html>',
    });
    expect(afterAgentHtmlEcho.board.frames.find(f => f.code === 'h1')).toMatchObject({
      x: 120,
      y: 90,
      manualPos: true,
    });

    // 4. 格式化清除 manualPos 锁定：人类手工摆位后执行 compare-2 格式化保存，服务端 manualPos 必须彻底清空
    const formattedAfterPin = await svc.update(projectId, humanActor, holeBoard.board.id, {
      revision: afterAgentHtmlEcho.board.revision,
      defaultLayout: 'compare-2',
      frames: arrangeBoardFrames(afterAgentHtmlEcho.board.frames, 'compare-2'),
    });
    expect(formattedAfterPin.board.frames.every(f => f.manualPos === undefined)).toBe(true);

    // 5. row 单行排布追加第 7、第 8 帧时不折行，严格续接在单行右侧末尾
    const rowBoard = await svc.create(projectId, agentActor, {
      title: '单行流式草稿',
      defaultLayout: 'row',
      empty: true,
    });
    let latestRowBoard = rowBoard.board;
    for (let i = 1; i <= 8; i += 1) {
      const up = await svc.upsertFrame(projectId, agentActor, latestRowBoard.id, {
        code: `r${i}`,
        title: `单行 ${i}`,
        width: 375,
        height: 660,
        html: `<html><body>row-${i}</body></html>`,
      });
      latestRowBoard = up.board;
    }
    expect(new Set(latestRowBoard.frames.map(f => f.y)).size).toBe(1);
    for (let i = 1; i < latestRowBoard.frames.length; i += 1) {
      expect(latestRowBoard.frames[i]!.x).toBeGreaterThan(
        latestRowBoard.frames[i - 1]!.x + latestRowBoard.frames[i - 1]!.width,
      );
    }

    // 6. 部分画框带显式坐标、部分画框漏传 x/y 时：保留显式坐标画框不动，仅给漏传画框分配无重叠空位
    const partialBoard = await svc.create(projectId, agentActor, {
      title: '部分显式坐标草稿',
      defaultLayout: 'grid-4',
      frames: [
        { code: 'p1', title: '固定 1', x: 180, y: 120, width: 1280, height: 800, html: '<html>p1</html>' },
        { code: 'p2', title: '固定 2', x: 1620, y: 120, width: 1280, height: 800, html: '<html>p2</html>' },
        { code: 'p3', title: '漏传坐标 3', width: 1280, height: 800, html: '<html>p3</html>' },
      ],
    });
    expect(partialBoard.board.frames.find(f => f.code === 'p1')).toMatchObject({ x: 180, y: 120 });
    expect(partialBoard.board.frames.find(f => f.code === 'p2')).toMatchObject({ x: 1620, y: 120 });
    const p3 = partialBoard.board.frames.find(f => f.code === 'p3')!;
    expect(p3.x >= 1620 + 1280 || p3.y >= 120 + 800).toBe(true);

    // 7. 历史 freeform 草稿（无 manualPos）删除单帧时不擅自重排其余画框的既有坐标
    const legacyFreeform = await svc.create(projectId, humanActor, {
      title: '历史自由摆位草稿',
      defaultLayout: 'freeform',
      arrangeLayout: false,
      frames: [
        { code: 'leg1', title: '旧帧 1', x: 100, y: 100, width: 800, height: 600, html: '<html>1</html>' },
        { code: 'leg2', title: '旧叠放帧 2', x: 260, y: 180, width: 800, height: 600, html: '<html>2</html>' },
        { code: 'leg3', title: '待删旧帧 3', x: 6400, y: 100, width: 800, height: 600, html: '<html>3</html>' },
      ],
    });
    const afterLegacyDel = await svc.deleteFrame(projectId, humanActor, legacyFreeform.board.id, 'leg3');
    expect(afterLegacyDel.board.frames.find(f => f.code === 'leg1')).toMatchObject({ x: 100, y: 100 });
    expect(afterLegacyDel.board.frames.find(f => f.code === 'leg2')).toMatchObject({ x: 260, y: 180 });

    // Pure math checks for arrangeBoardFrames & clampBoardCameraToContent & evaluateBoardCameraVisibility
    const arranged2 = arrangeBoardFrames(afterHumanDelete.board.frames, 'compare-2');
    expect(arranged2.every(f => f.manualPos === undefined)).toBe(true);

    const emptyVoidVis = evaluateBoardCameraVisibility({ x: 180, y: -40, zoom: 0.27 }, 1440, 860, outlierFrames.slice(1));
    expect(emptyVoidVis.hasVisibleFrame).toBe(false);
    expect(emptyVoidVis.visibleFrameCount).toBe(0);

    const clamped = clampBoardCameraToContent({ x: -999999, y: -999999, zoom: 0.5 }, 1440, 860, arranged2);
    expect(clamped.x).toBeGreaterThan(-5000);
    expect(clamped.y).toBeGreaterThan(-5000);

    // 8. 逐帧 put-frame 交替上传桌面宽屏 (1440x900) 与手机超长屏 (375x2300) 时：同行 Y 必须严格对齐，零阶梯错位
    const mixed4x4 = await svc.create(projectId, agentActor, {
      title: '4x4 长短混排逐帧追加测试',
      defaultLayout: 'grid-4',
      empty: true,
    });
    let latestMixed = mixed4x4.board;
    for (let i = 1; i <= 9; i += 1) {
      const isTallMob = i === 7 || i === 8;
      const up = await svc.upsertFrame(projectId, agentActor, latestMixed.id, {
        code: `m0${i}`,
        order: i,
        title: `混排 ${i}`,
        width: isTallMob ? 375 : 1440,
        height: isTallMob ? 2300 : 900,
        html: `<html><body>m${i}</body></html>`,
      });
      latestMixed = up.board;
    }
    const mixedXs = [...new Set(latestMixed.frames.map(f => f.x))];
    const mixedYs = [...new Set(latestMixed.frames.map(f => f.y))].sort((a, b) => a - b);
    expect(mixedXs).toHaveLength(4);
    expect(mixedYs).toHaveLength(3);
    expect(mixedYs[1]! - mixedYs[0]!).toBeLessThan(1300);

    // 9. L 形摆位（首帧拖到右侧 x=9013, y=56，末帧在左侧 x=1536, y=8204）向右下空白角极端拖拽平移时，仍至少保留 1 帧可见
    const lShapeFrames: DesignBoardFrame[] = [
      { id: 'l1', code: 'g01', title: '右远帧', file: 'g01.html', x: 9013, y: 56, width: 1440, height: 900, manualPos: true },
      { id: 'l2', code: 'g16', title: '下远帧', file: 'g16.html', x: 1536, y: 8204, width: 1440, height: 900 },
    ];
    const lClamped = clampBoardCameraToContent({ x: -8000, y: -3800, zoom: 0.0691 }, 1440, 900, lShapeFrames);
    const lVis = evaluateBoardCameraVisibility({ x: lClamped.x, y: lClamped.y, zoom: 0.0691 }, 1440, 900, lShapeFrames);
    expect(lVis.hasVisibleFrame).toBe(true);
    expect(lVis.visibleFrameCount).toBeGreaterThanOrEqual(1);

    // 10. 边缘已可见概览镜头与远端独立便签镜头均 0 偏移放行，且顶部极限钳位点与可见性判据严格代数一致
    const edgeCam = { x: 24 + 64 - (9013 + 1440) * 0.5, y: 16 + 64 - (56 + 900) * 0.5, zoom: 0.5 };
    expect(evaluateBoardCameraVisibility(edgeCam, 1440, 900, lShapeFrames).hasVisibleFrame).toBe(true);
    expect(clampBoardCameraToContent(edgeCam, 1440, 900, lShapeFrames)).toEqual({ x: edgeCam.x, y: edgeCam.y });

    const farNotes = [{ x: 18000, y: 500, width: 360, height: 220 }];
    const noteCam = { x: 400 - 18000 * 1, y: 300 - 500 * 1, zoom: 1 };
    expect(clampBoardCameraToContent(noteCam, 1440, 900, lShapeFrames, farNotes)).toEqual({ x: noteCam.x, y: noteCam.y });
    expect(evaluateBoardCameraVisibility(noteCam, 1440, 900, lShapeFrames, farNotes).hasVisibleFrame).toBe(true);
  });

  it('真实浏览器 E2E：6.4MB 大草稿盲镜头防黑屏自愈、4x4 格式化轻量秒存刷新保持，以及人类拖到初始视口外并原位刷新 100% 恢复', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());
    const bigHtmlPadding = '<!-- ' + 'X'.repeat(390_000) + ' -->';

    // Build 16-frame 6.4 MB board replicating BRD-1EAC59's exact broken coordinates (5a at x=21999, 5b..5q at y=3142)
    const created = await svc.create(projectId, humanActor, {
      id: 'BRD-1EAC59',
      title: 'CDS 持续优化 · 项目性能',
      defaultLayout: 'freeform',
      empty: true,
    });
    const brokenFrames: DesignBoardFrame[] = [
      {
        id: 'frame-15-5a',
        code: '5a',
        title: '5a 概览（浅色）',
        file: '5a.html',
        x: 21999,
        y: 256,
        width: 1600,
        height: 1000,
        html: `<!doctype html><html><body><h1>5a</h1>${bigHtmlPadding}</body></html>`,
      },
      ...Array.from({ length: 15 }, (_, idx) => {
        const code = `5${String.fromCharCode(98 + idx)}`;
        const isMob = idx >= 11 && idx <= 13;
        const isUltraWide = idx === 14;
        return {
          id: `frame-${16 + idx}-${code}`,
          code,
          title: `${code} 画面`,
          file: `${code}.html`,
          x: idx === 14 ? 21999 : 40 + idx * 1656,
          y: 3142,
          width: isMob ? 375 : isUltraWide ? 2560 : 1600,
          height: isMob ? 2400 : isUltraWide ? 1440 : 1000,
          html: `<!doctype html><html><body><h1>${code}</h1>${bigHtmlPadding}</body></html>`,
        };
      }),
    ];
    await svc.update(projectId, humanActor, created.board.id, {
      revision: created.board.revision,
      frames: brokenFrames,
    });

    const cssContent = (
      await Promise.all(
        [
          'web/src/index.css',
          'web/src/pages/engineering-planning/planning.css',
          'web/src/pages/design-workspace/design.css',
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
          import { BrowserRouter } from 'react-router-dom';
          import { DesignWorkspacePage } from './src/pages/DesignWorkspacePage';
          createRoot(document.getElementById('root')!).render(
            <BrowserRouter>
              <DesignWorkspacePage />
            </BrowserRouter>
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
      const putPayloadSizes: number[] = [];
      const pageErrors: string[] = [];
      page.on('pageerror', err => pageErrors.push(err.message));

      await page.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        const pathname = url.pathname.replace(/^\/_cds\/api\//, '/api/');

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
        if (pathname === `/api/projects/${projectId}/design/boards/BRD-1EAC59`) {
          if (req.method() === 'GET') {
            const board = await svc.get(projectId, humanActor, 'BRD-1EAC59');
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
            const rawBody = req.postData() ?? '{}';
            putPayloadSizes.push(Buffer.byteLength(rawBody, 'utf8'));
            try {
              const updated = await svc.update(projectId, humanActor, 'BRD-1EAC59', JSON.parse(rawBody));
              return route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ projectId, board: updated.board }),
              });
            } catch (err) {
              const status =
                err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number'
                  ? (err as { status: number }).status
                  : 500;
              return route.fulfill({
                status,
                contentType: 'application/json',
                body: JSON.stringify({ error: err instanceof Error ? err.message : 'update_failed' }),
              });
            }
          }
        }
        if (pathname.startsWith('/api/')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        }
        const script = scripts.get(url.pathname);
        if (script) {
          return route.fulfill({ contentType: 'text/javascript', body: Buffer.from(script) });
        }
        return route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><style>html,body,#root{margin:0;width:100%;height:100%;overflow:hidden;}${cssContent}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
        });
      });

      // Seed the exact blind 27% localStorage camera pointing into the (0..6000, 0..3000) empty void BEFORE opening!
      await page.goto('http://127.0.0.1/seed');
      await page.evaluate(() => {
        window.localStorage.setItem(
          'cds-board-camera:prd-agent:BRD-1EAC59:sheet-1',
          JSON.stringify({ x: 180, y: -40, zoom: 0.27 }),
        );
      });

      // 1. Open BRD-1EAC59 -> must NOT stay on an empty black screen; must auto-discard blind camera and show frames!
      await page.goto('http://127.0.0.1/design?project=prd-agent&board=BRD-1EAC59');
      await page.getByTestId('board-frame-5a').waitFor();

      const countFramesInViewport = () =>
        page.evaluate(() => {
          const nodes = Array.from(document.querySelectorAll<HTMLElement>('.db-frame-node'));
          return nodes.filter(el => {
            const r = el.getBoundingClientRect();
            return r.right > 20 && r.left < window.innerWidth - 20 && r.bottom > 20 && r.top < window.innerHeight - 20;
          }).length;
        });

      await expect.poll(countFramesInViewport).toBeGreaterThan(0);

      // 2. Open bottom-dock layout menu and click "4×4" -> immediately sends lightweight (< 15 KB instead of 6.4 MB!) PUT, then page.reload() keeps 4x4 grid!
      await page.getByTestId('board-layout-menu-trigger').click();
      await page.getByTestId('layout-preset-grid-4').click();
      await expect.poll(() => putPayloadSizes.length).toBeGreaterThanOrEqual(1);
      expect(putPayloadSizes[0]!).toBeLessThan(15_000);

      const savedAfterFormat = await svc.get(projectId, humanActor, 'BRD-1EAC59');
      expect(savedAfterFormat.defaultLayout).toBe('grid-4');
      expect(savedAfterFormat.frames.every(f => (f.html?.length ?? 0) > 390_000)).toBe(true);

      await page.reload();
      await page.getByTestId('board-frame-5a').waitFor();
      await expect.poll(countFramesInViewport).toBe(16);

      const grid4Coords = await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll<HTMLElement>('.db-frame-node'));
        const xs = [...new Set(nodes.map(n => parseInt(n.style.left, 10)))];
        const ys = [...new Set(nodes.map(n => parseInt(n.style.top, 10)))];
        return { xs, ys };
      });
      expect(grid4Coords.xs).toHaveLength(4);
      expect(grid4Coords.ys).toHaveLength(4);

      // 3. Human drags Frame 5a far outside the initial screen (and pans camera to view 5a there), then refreshes (page.reload()):
      //    Both the frame's exact { x, y } AND the human's off-origin camera { x, y, zoom } must restore 100% verbatim!
      const handle5a = page.locator('[data-testid="board-frame-5a"] .db-frame-handle');
      const hBox = (await handle5a.boundingBox())!;
      await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
      await page.mouse.down();
      // At ~12% overview zoom, dragging 420 screen pixels right & 110 screen pixels down moves ~3500 world px right (outside original grid!)
      await page.mouse.move(hBox.x + hBox.width / 2 + 420, hBox.y + hBox.height / 2 + 110, { steps: 8 });
      await page.mouse.up();

      await expect.poll(() => putPayloadSizes.length).toBeGreaterThanOrEqual(2);
      expect(putPayloadSizes[putPayloadSizes.length - 1]!).toBeLessThan(15_000);

      // Double-click 5a's header to focus camera directly onto 5a's new out-of-grid position
      const overviewZoom = await page.locator('.db-canvas-world').evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a);
      await handle5a.dblclick();
      // 等聚焦实际完成，立即核对同一帧的恢复点，不给保存额外的等待时间。
      await page.waitForFunction(previous => {
        const stage = document.querySelector('.db-canvas-stage');
        const world = stage?.querySelector('.db-canvas-world');
        return world && !stage?.hasAttribute('data-moving') && new DOMMatrix(getComputedStyle(world).transform).a > previous;
      }, overviewZoom);

      const beforeReloadState = await page.evaluate(() => {
        const node = document.querySelector<HTMLElement>('[data-testid="board-frame-5a"]')!;
        const world = document.querySelector<HTMLElement>('.db-canvas-world')!;
        const rect = node.getBoundingClientRect();
        const matrix = new DOMMatrix(world.style.transform);
        return {
          saved: JSON.parse(localStorage.getItem('cds-board-camera:prd-agent:BRD-1EAC59:sheet-1') ?? 'null'),
          shown: { x: Math.round(matrix.e), y: Math.round(matrix.f), zoom: Number(matrix.a.toFixed(4)) },
          left: node.style.left,
          top: node.style.top,
          worldTransform: world.style.transform,
          rectLeft: Math.round(rect.left),
          rectTop: Math.round(rect.top),
        };
      });

      expect(beforeReloadState.saved).toEqual(beforeReloadState.shown);
      // Reload browser!
      await page.reload();
      await page.getByTestId('board-frame-5a').waitFor();
      await page.waitForTimeout(120);

      const afterReloadState = await page.evaluate(() => {
        const node = document.querySelector<HTMLElement>('[data-testid="board-frame-5a"]')!;
        const world = document.querySelector<HTMLElement>('.db-canvas-world')!;
        const rect = node.getBoundingClientRect();
        return {
          left: node.style.left,
          top: node.style.top,
          worldTransform: world.style.transform,
          rectLeft: Math.round(rect.left),
          rectTop: Math.round(rect.top),
          inViewport: rect.right > 40 && rect.left < window.innerWidth - 40 && rect.bottom > 40 && rect.top < window.innerHeight - 40,
        };
      });

      expect(afterReloadState.left).toBe(beforeReloadState.left);
      expect(afterReloadState.top).toBe(beforeReloadState.top);
      expect(Math.abs(afterReloadState.rectLeft - beforeReloadState.rectLeft)).toBeLessThanOrEqual(2);
      expect(Math.abs(afterReloadState.rectTop - beforeReloadState.rectTop)).toBeLessThanOrEqual(2);
      expect(afterReloadState.inViewport).toBe(true);

      // 4. Instant reload (<10ms after mouseup, BEFORE 80ms debounce fires) still persists via pagehide keepalive PUT!
      const h2Box = (await page.locator('[data-testid="board-frame-5a"] .db-frame-handle').boundingBox())!;
      await page.mouse.move(h2Box.x + h2Box.width / 2, h2Box.y + h2Box.height / 2);
      await page.mouse.down();
      await page.mouse.move(h2Box.x + h2Box.width / 2 + 95, h2Box.y + h2Box.height / 2 + 45, { steps: 4 });
      await page.mouse.up();
      const instantPosBeforeReload = await page.evaluate(() => {
        const node = document.querySelector<HTMLElement>('[data-testid="board-frame-5a"]')!;
        return { left: node.style.left, top: node.style.top };
      });
      // Immediately reload without waiting for 80ms debounce!
      await page.reload();
      await page.getByTestId('board-frame-5a').waitFor();
      const instantPosAfterReload = await page.evaluate(() => {
        const node = document.querySelector<HTMLElement>('[data-testid="board-frame-5a"]')!;
        return { left: node.style.left, top: node.style.top };
      });
      expect(instantPosAfterReload).toEqual(instantPosBeforeReload);
      const savedAfterDrag = await svc.get(projectId, humanActor, 'BRD-1EAC59');
      expect(savedAfterDrag.frames.find(f => f.code === '5a')?.manualPos).toBe(true);

      // 在缩放动画途中按下并松开抓手（中键），未平移也应提交手势接管时的镜头。
      const now = Date.now();
      await page.clock.install({ time: now });
      await page.clock.pauseAt(now + 1000);
      await page.keyboard.press('Shift+Digit1');
      await page.clock.runFor(80);
      expect(await page.locator('.db-canvas-stage').getAttribute('data-moving')).toBe('true');
      const interrupted = await page.locator('.db-canvas-world').evaluate(el => {
        const m = new DOMMatrix((el as HTMLElement).style.transform);
        return { x: Math.round(m.e), y: Math.round(m.f), zoom: Number(m.a.toFixed(4)) };
      });
      const stage = (await page.locator('.db-canvas-stage').boundingBox())!;
      await page.mouse.click(stage.x + stage.width / 2, stage.y + stage.height / 2, { button: 'middle' });
      expect(await page.locator('.db-canvas-stage').getAttribute('data-moving')).toBeNull();
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cds-board-camera:prd-agent:BRD-1EAC59:sheet-1') ?? 'null')))
        .toEqual(interrupted);
      await page.clock.resume();

      // 4b. Clicking "2×2" after manual drag explicitly clears manualPos on the server and persists after reload
      await page.getByTestId('board-layout-menu-trigger').click();
      await page.getByTestId('layout-preset-compare-2').click();
      await expect.poll(async () => (await svc.get(projectId, humanActor, 'BRD-1EAC59')).defaultLayout).toBe('compare-2');
      const savedAfterReformat = await svc.get(projectId, humanActor, 'BRD-1EAC59');
      expect(savedAfterReformat.frames.every(f => f.manualPos === undefined)).toBe(true);

      // 5. Extreme panning attempt (dragging stage 15,000px away) is softly clamped so content never leaves the screen completely
      await page.keyboard.press('Shift+Digit1');
      await page.waitForTimeout(260);
      await page.getByRole('button', { name: '抓手' }).click();
      for (let swipe = 0; swipe < 6; swipe += 1) {
        await page.mouse.move(1200, 450);
        await page.mouse.down();
        await page.mouse.move(60, 50, { steps: 5 });
        await page.mouse.up();
      }
      await page.waitForTimeout(150);
      const visibleAfterExtremePan = await countFramesInViewport();
      expect(visibleAfterExtremePan).toBeGreaterThan(0);

      // 6. Folded narrow desktop window (680x900) & mobile phone (375x812) proportional scaling + unfold recovery
      // Tag 5a's iframe DOM node before crossing the 768px breakpoint to verify React preserves the exact iframe instance!
      await page.evaluate(() => {
        const el = document.querySelector<HTMLIFrameElement>('[data-testid="board-frame-5a"] iframe.db-frame-iframe');
        if (el) el.dataset.preservedInstance = 'yes';
      });
      await page.setViewportSize({ width: 680, height: 900 });
      await page.getByTestId('board-mobile-topbar').waitFor();
      await page.waitForTimeout(160);
      const preservedOnFold = await page.evaluate(
        () =>
          document.querySelector<HTMLIFrameElement>('[data-testid="board-frame-5a"] iframe.db-frame-iframe')
            ?.dataset.preservedInstance,
      );
      expect(preservedOnFold).toBe('yes');

      const foldedAudit = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="board-mobile-topbar"]')!;
        const barStyle = window.getComputedStyle(bar);
        const presentBtn = bar.querySelector<HTMLElement>('[data-testid="board-open-present-btn"]')!;
        const moreBtn = bar.querySelector<HTMLElement>('[data-testid="board-mobile-more-btn"]')!;
        const sheetBtn = bar.querySelector<HTMLElement>('[data-testid="board-sheet-switcher"]')!;
        const allBtn = bar.querySelector<HTMLElement>('[data-testid="board-all-artifacts-btn"]')!;
        const rPre = presentBtn.getBoundingClientRect();
        const rMore = moreBtn.getBoundingClientRect();
        const rSheet = sheetBtn.getBoundingClientRect();
        const rAll = allBtn.getBoundingClientRect();

        const stage = document.querySelector<HTMLElement>('.db-canvas-stage')!;
        const stageRect = stage.getBoundingClientRect();
        const f5a = document.querySelector<HTMLElement>('[data-testid="board-frame-5a"]')!;
        const f5aHandle = f5a.querySelector<HTMLElement>('.db-frame-handle')!;
        const f5aVp = f5a.querySelector<HTMLElement>('.db-frame-viewport--mobile-scaled')!;
        const f5aInner = f5a.querySelector<HTMLElement>('.db-frame-mobile-scale-inner')!;
        const f5aIframe = f5a.querySelector<HTMLIFrameElement>('iframe.db-frame-iframe')!;
        const f5aVpRect = f5aVp.getBoundingClientRect();

        const f5m = document.querySelector<HTMLElement>('[data-testid="board-frame-5m"]')!;
        const f5mVp = f5m.querySelector<HTMLElement>('.db-frame-viewport--mobile-scaled')!;
        const f5mBox = f5m.querySelector<HTMLElement>('.db-frame-mobile-scale-box')!;
        const f5mIframe = f5m.querySelector<HTMLIFrameElement>('iframe.db-frame-iframe')!;
        const f5mVpRect = f5mVp.getBoundingClientRect();
        const f5mBoxRect = f5mBox.getBoundingClientRect();

        return {
          barBorderBottom: barStyle.borderBottomWidth,
          actionsSameRow:
            Math.abs(rPre.top - rMore.top) <= 2 && Math.abs(rSheet.top - rAll.top) <= 2,
          actionsRightEdge: Math.round(Math.max(rMore.right, rAll.right)),
          docOverflowX: document.documentElement.scrollWidth > window.innerWidth,
          f5aHandleFontPx: parseFloat(window.getComputedStyle(f5aHandle).fontSize),
          f5aVpW: Math.round(f5aVpRect.width),
          f5aVpH: Math.round(f5aVpRect.height),
          f5aRatio: f5aVpRect.height / Math.max(1, f5aVpRect.width),
          f5aInnerW: f5aInner.style.width,
          f5aInnerH: f5aInner.style.height,
          f5aInnerTransform: f5aInner.style.transform,
          f5aIframeClientW: f5aIframe.clientWidth,
          f5aIframeClientH: f5aIframe.clientHeight,
          f5mBoxW: Math.round(f5mBoxRect.width),
          f5mVpClientW: f5mVp.clientWidth,
          f5mVpH: Math.round(f5mVpRect.height),
          f5mScrollable: f5mVp.getAttribute('data-mobile-scrollable'),
          f5mIframePointerEvents: window.getComputedStyle(f5mIframe).pointerEvents,
          f5mCenterDelta: Math.abs(
            (f5mVpRect.left + f5mVpRect.right) / 2 - (stageRect.left + stageRect.right) / 2,
          ),
        };
      });

      expect(foldedAudit.barBorderBottom).toBe('0px');
      expect(foldedAudit.actionsSameRow).toBe(true);
      expect(foldedAudit.actionsRightEdge).toBeLessThanOrEqual(680);
      expect(foldedAudit.docOverflowX).toBe(false);
      expect(foldedAudit.f5aHandleFontPx).toBeLessThanOrEqual(16);
      // 1600x1000 desktop artboard must preserve exact 16:10 ratio (NOT crushed 540px!)
      expect(foldedAudit.f5aVpW).toBeLessThanOrEqual(652);
      expect(foldedAudit.f5aVpH).toBeLessThan(430);
      expect(Math.abs(foldedAudit.f5aRatio - 1000 / 1600)).toBeLessThan(0.02);
      expect(foldedAudit.f5aInnerW).toBe('1600px');
      expect(foldedAudit.f5aInnerH).toBe('1000px');
      expect(foldedAudit.f5aInnerTransform).toMatch(/^scale\(0\.\d+\)$/);
      expect(foldedAudit.f5aIframeClientW).toBe(1600);
      expect(foldedAudit.f5aIframeClientH).toBe(1000);
      // 375x2400 mobile tall artboard stays centered at 375px content width (never clipped by classic scrollbar) & allows wheel/touch scroll
      expect(foldedAudit.f5mBoxW).toBe(375);
      expect(foldedAudit.f5mVpClientW).toBeGreaterThanOrEqual(375);
      expect(foldedAudit.f5mVpH).toBe(820);
      expect(foldedAudit.f5mScrollable).toBe('true');
      expect(foldedAudit.f5mIframePointerEvents).toBe('none');
      expect(foldedAudit.f5mCenterDelta).toBeLessThanOrEqual(3);

      // Verify wheel scroll directly over capped tall frame actually scrolls its 820px viewport!
      const f5mVpLoc = page.locator('[data-testid="board-frame-5m"] .db-frame-viewport--mobile-scaled');
      await f5mVpLoc.scrollIntoViewIfNeeded();
      const f5mBoxLive = (await f5mVpLoc.boundingBox())!;
      await page.mouse.move(f5mBoxLive.x + f5mBoxLive.width / 2, f5mBoxLive.y + 120);
      const beforeWheel = await f5mVpLoc.evaluate(el => el.scrollTop);
      await page.mouse.wheel(0, 360);
      // Wheel dispatch can finish before the compositor scrolls. Observe the
      // same frame moving from its initial position, without another input.
      await expect.poll(() => f5mVpLoc.evaluate(el => el.scrollTop)).toBeGreaterThan(Math.max(0, beforeWheel));

      // 6b. Clicking per-frame "全屏" in narrow mode opens Present theater on that exact frame
      await page.getByTestId('frame-present-btn-5a').click();
      await page.locator('[data-board-screen="present"]').waitFor();
      await page.keyboard.press('Escape');
      await page.getByTestId('board-mobile-topbar').waitFor();

      // 6c. Narrow mobile phone (375x812): zero horizontal overflow, cohesive actions row, crisp scaled frames
      await page.setViewportSize({ width: 375, height: 812 });
      await page.waitForTimeout(160);
      const phoneAudit = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="board-mobile-topbar"]')!;
        const rPre = bar.querySelector<HTMLElement>('[data-testid="board-open-present-btn"]')!.getBoundingClientRect();
        const rMore = bar.querySelector<HTMLElement>('[data-testid="board-mobile-more-btn"]')!.getBoundingClientRect();
        const rSheet = bar.querySelector<HTMLElement>('[data-testid="board-sheet-switcher"]')!.getBoundingClientRect();
        const rAll = bar.querySelector<HTMLElement>('[data-testid="board-all-artifacts-btn"]')!.getBoundingClientRect();
        const f5aVp = document
          .querySelector<HTMLElement>('[data-testid="board-frame-5a"] .db-frame-viewport--mobile-scaled')!
          .getBoundingClientRect();
        const f5mVp = document
          .querySelector<HTMLElement>('[data-testid="board-frame-5m"] .db-frame-viewport--mobile-scaled')!
          .getBoundingClientRect();
        const f5pVp = document
          .querySelector<HTMLElement>('[data-testid="board-frame-5p"] .db-frame-viewport--mobile-scaled')!
          .getBoundingClientRect();
        return {
          docOverflowX: document.documentElement.scrollWidth > window.innerWidth,
          actionsSameRow:
            Math.abs(rPre.top - rMore.top) <= 2 && Math.abs(rSheet.top - rAll.top) <= 2,
          actionsRightEdge: Math.round(Math.max(rMore.right, rAll.right)),
          f5aVpW: Math.round(f5aVp.width),
          f5aRatio: f5aVp.height / Math.max(1, f5aVp.width),
          f5mVpW: Math.round(f5mVp.width),
          f5mVpH: Math.round(f5mVp.height),
          f5pVpW: Math.round(f5pVp.width),
          f5pRatio: f5pVp.height / Math.max(1, f5pVp.width),
        };
      });
      expect(phoneAudit.docOverflowX).toBe(false);
      expect(phoneAudit.actionsSameRow).toBe(true);
      expect(phoneAudit.actionsRightEdge).toBeLessThanOrEqual(375);
      expect(phoneAudit.f5aVpW).toBeLessThanOrEqual(355);
      expect(Math.abs(phoneAudit.f5aRatio - 1000 / 1600)).toBeLessThan(0.025);
      expect(phoneAudit.f5mVpW).toBeLessThanOrEqual(355);
      expect(phoneAudit.f5mVpH).toBe(820);
      // 2560x1440 ultra-wide artboard must also scale cleanly below 0.15 into 375px phone without clipping
      expect(phoneAudit.f5pVpW).toBeLessThanOrEqual(355);
      expect(Math.abs(phoneAudit.f5pRatio - 1440 / 2560)).toBeLessThan(0.025);

      // 6d. Unfolding back to desktop (1440x900) seamlessly restores 2D studio canvas with visible frames and preserves iframe instance
      await page.evaluate(() => {
        const el = document.querySelector<HTMLIFrameElement>('[data-testid="board-frame-5a"] iframe.db-frame-iframe');
        if (el) el.dataset.preservedUnfold = 'yes';
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByTestId('board-canvas-topbar').waitFor();
      await page.waitForTimeout(160);
      const desktopAfterUnfold = await countFramesInViewport();
      expect(desktopAfterUnfold).toBeGreaterThan(0);
      const preservedOnUnfold = await page.evaluate(
        () =>
          document.querySelector<HTMLIFrameElement>('[data-testid="board-frame-5a"] iframe.db-frame-iframe')
            ?.dataset.preservedUnfold,
      );
      expect(preservedOnUnfold).toBe('yes');

      expect(pageErrors).toEqual([]);

      await context.close();
    } finally {
      await browser.close();
    }
  }, 40_000);
});
