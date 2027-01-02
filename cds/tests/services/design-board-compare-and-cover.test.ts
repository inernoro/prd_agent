import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesignWorkspaceRouter, normalizedDesignPath } from '../../src/routes/design-workspace.js';
import { DesignBoardService, InMemoryBoardRevisionStore } from '../../src/services/design-board.js';
import { DesignWorkspaceService, type DesignActor } from '../../src/services/design-workspace.js';
import {
  pickBoardCoverTarget,
  renderBoardReviewDocumentHtml,
  resolveBoardComparePairs,
  type DesignBoardFrame,
} from '../../src/shared/design-board.js';

const projectId = 'prd-agent';
const actor: DesignActor = {
  id: 'basic:admin',
  label: '管理员',
  kind: 'human',
  steward: true,
  permissions: ['read', 'write', 'propose', 'review', 'feedback', 'implementation'],
};

// Minimal valid 1x1 PNG padded past 64 bytes so cache validation accepts it
const FAKE_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(120, 0x41),
]);

function makeFrame(overrides: Partial<DesignBoardFrame> & { id: string; code: string; title: string }): DesignBoardFrame {
  return {
    file: `${overrides.code}.html`,
    x: 40,
    y: 40,
    width: 1440,
    height: 900,
    html: `<!doctype html><html><body><h1>${overrides.title}</h1></body></html>`,
    ...overrides,
  };
}

describe('新旧对比关系解析与真实封面目标选择', () => {
  it('显式 compareGroup + compareRole 精确成对，忽略顺序颠倒', () => {
    const frames = [
      makeFrame({
        id: 'f-after',
        code: '02-home',
        title: '首页改版',
        order: 2,
        compareGroup: 'home',
        compareRole: 'after',
        compareLabel: '首页去横线对比',
      }),
      makeFrame({
        id: 'f-before',
        code: '01-home',
        title: '首页现状',
        order: 1,
        compareGroup: 'home',
        compareRole: 'before',
        compareLabel: '首页去横线对比',
      }),
    ];
    const pairs = resolveBoardComparePairs(frames);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.source).toBe('explicit');
    expect(pairs[0]?.group).toBe('home');
    expect(pairs[0]?.label).toBe('首页去横线对比');
    expect(pairs[0]?.before.id).toBe('f-before');
    expect(pairs[0]?.after.id).toBe('f-after');
  });

  it('向后兼容旧版 *-before / *-after 代号与同行现状/改造标题，并对普通多方案草稿零误报', () => {
    const legacyContrast = [
      makeFrame({ id: 'b1', code: '01-canvas-before', title: '01 画布现状 Before', x: 60, y: 150 }),
      makeFrame({ id: 'a1', code: '02-canvas-after', title: '02 画布改造后 After', x: 1610, y: 150 }),
      makeFrame({ id: 'b2', code: '03-mobile-before', title: '03 移动端现状', x: 60, y: 1190, width: 375, height: 812 }),
      makeFrame({ id: 'a2', code: '04-mobile-after', title: '04 移动端改版后', x: 1610, y: 1190, width: 375, height: 812 }),
    ];
    const inferred = resolveBoardComparePairs(legacyContrast);
    expect(inferred).toHaveLength(2);
    expect(inferred[0]?.before.code).toBe('01-canvas-before');
    expect(inferred[0]?.after.code).toBe('02-canvas-after');
    expect(inferred[1]?.before.code).toBe('03-mobile-before');
    expect(inferred[1]?.after.code).toBe('04-mobile-after');

    const regularExploration = [
      makeFrame({ id: 'p1', code: '1a', title: '方案 A · 侧栏树', x: 60, y: 150 }),
      makeFrame({ id: 'p2', code: '1b', title: '方案 B · 卡片总览', x: 1610, y: 150 }),
      makeFrame({ id: 'p3', code: '1c', title: '方案 C · 极简流', x: 60, y: 1190 }),
    ];
    expect(resolveBoardComparePairs(regularExploration)).toHaveLength(0);
  });

  it('pickBoardCoverTarget 优先胜出帧、其次首组对照 50/50 封面、最后首屏主画面，并支持未展开 sheets', () => {
    const f1 = makeFrame({
      id: 'b1',
      code: '01-home-before',
      title: '现状',
      compareGroup: 'home',
      compareRole: 'before',
    });
    const f2 = makeFrame({
      id: 'a1',
      code: '02-home-after',
      title: '改版',
      compareGroup: 'home',
      compareRole: 'after',
    });

    const pairTarget = pickBoardCoverTarget({ frames: [f1, f2] });
    expect(pairTarget.kind).toBe('pair');

    const splitDoc = renderBoardReviewDocumentHtml(
      {
        id: 'BRD-SPLIT1',
        projectId,
        title: '对照草稿',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        author: { id: 'u', label: 'u' },
        defaultLayout: 'compare-2',
        deviceHint: '',
        frames: [f1, f2],
      },
      { format: 'png', coverMode: true },
    );
    expect(splitDoc.width).toBe(800);
    expect(splitDoc.height).toBe(500);
    expect(splitDoc.html).toContain('clip-path:inset(0 50% 0 0)');
    expect(splitDoc.html).toContain('clip-path:inset(0 0 0 50%)');

    const winnerTarget = pickBoardCoverTarget({ frames: [f1, f2], winnerFrameId: 'a1' });
    expect(winnerTarget.kind).toBe('single');
    if (winnerTarget.kind === 'single') {
      expect(winnerTarget.frame.id).toBe('a1');
    }

    const fromSheets = pickBoardCoverTarget({
      frames: [],
      activeSheetId: 'sheet-2',
      sheets: [
        {
          id: 'sheet-1',
          title: '首页',
          order: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          defaultLayout: 'grid',
          deviceHint: '',
          frames: [f1],
        },
        {
          id: 'sheet-2',
          title: '空白新纸',
          order: 2,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          defaultLayout: 'grid',
          deviceHint: '',
          frames: [],
        },
      ],
    });
    expect(fromSheets.kind).toBe('single');
  });
});

describe('草稿对照字段持久化与真实封面缓存 / 并发保护 / HTTP 路由', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('upsertFrame 持久化并支持显式清除 compareGroup/compareRole/compareLabel，list(summary) 产出 coverDigest', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());
    const created = await svc.create(projectId, actor, { title: '对照测试草稿', empty: true });
    const boardId = created.board.id;

    // 空白草稿无 coverDigest
    const emptyList = await svc.list(projectId, actor, { summary: true });
    expect(emptyList[0]?.coverDigest).toBeUndefined();

    await svc.upsertFrame(projectId, actor, boardId, {
      code: '01-before',
      title: '现状',
      html: '<!doctype html><html><body><h1>Before V1</h1></body></html>',
      compareGroup: 'Hero Panel',
      compareRole: 'before',
      compareLabel: '首页卡片对比',
    });
    await svc.upsertFrame(projectId, actor, boardId, {
      code: '02-after',
      title: '新版',
      html: '<!doctype html><html><body><h1>After V1</h1></body></html>',
      compareGroup: 'Hero Panel',
      compareRole: 'after',
      compareLabel: '首页卡片对比',
    });

    const loaded = await svc.get(projectId, actor, boardId);
    expect(loaded.frames[0]?.compareGroup).toBe('hero-panel');
    expect(loaded.frames[0]?.compareRole).toBe('before');
    expect(loaded.frames[0]?.compareLabel).toBe('首页卡片对比');
    expect(resolveBoardComparePairs(loaded.frames)).toHaveLength(1);

    const list1 = await svc.list(projectId, actor, { summary: true });
    const digest1 = list1[0]?.coverDigest;
    expect(digest1).toMatch(/^[a-f0-9]{16}$/);

    // 修改画面 HTML 后 digest 必须变更
    await svc.upsertFrame(projectId, actor, boardId, {
      code: '02-after',
      html: '<!doctype html><html><body><h1>After V2 Changed</h1></body></html>',
      compareGroup: null,
      compareRole: '',
      compareLabel: '',
      expectedRevision: loaded.revision,
    });
    const updated = await svc.get(projectId, actor, boardId);
    expect(updated.frames[1]?.compareGroup).toBeUndefined();
    expect(updated.frames[1]?.compareRole).toBeUndefined();
    expect(updated.frames[1]?.compareLabel).toBeUndefined();

    const list2 = await svc.list(projectId, actor, { summary: true });
    expect(list2[0]?.coverDigest).toMatch(/^[a-f0-9]{16}$/);
    expect(list2[0]?.coverDigest).not.toBe(digest1);
  });

  it('封面接口支持内存 LRU + 磁盘缓存 + singleflight 去重 + ETag 304 + 路径别名 /drafts/:id/cover', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'cds-board-cover-'));
    tempDirs.push(cacheDir);
    const store = new InMemoryBoardRevisionStore();
    let releaseRender!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseRender = resolve;
    });
    const renderSnapshot = vi.fn(async (_board, opts) => {
      expect(opts.coverMode).toBe(true);
      await gate;
      return FAKE_PNG;
    });

    const boardService = new DesignBoardService(store, {
      renderSnapshot,
      coverCacheDir: cacheDir,
    });
    const created = await boardService.create(projectId, actor, {
      title: '封面缓存测试',
      frames: [
        { code: '01-before', title: '现状', html: '<!doctype html><html><body>Before</body></html>' },
        { code: '02-after', title: '改版', html: '<!doctype html><html><body>After</body></html>' },
      ],
    });
    const boardId = created.board.id;
    const summary = (await boardService.list(projectId, actor, { summary: true }))[0]!;
    expect(summary.coverDigest).toBeTruthy();

    // 4 路并发同时请求同一封面 -> singleflight 合并为 1 次 Chromium 调用
    const pending = [
      boardService.renderBoardCoverPng(projectId, actor, boardId),
      boardService.renderBoardCoverPng(projectId, actor, boardId),
      boardService.renderBoardCoverPng(projectId, actor, boardId),
      boardService.renderBoardCoverPng(projectId, actor, boardId),
    ];
    releaseRender();
    const settled = await Promise.all(pending);
    expect(renderSnapshot).toHaveBeenCalledTimes(1);
    expect(settled.every(r => r.status === 'ok')).toBe(true);

    // 新建服务实例（冷内存），应直接命中磁盘缓存，不再调用 renderSnapshot
    const renderSnapshotCold = vi.fn(async () => FAKE_PNG);
    const coldService = new DesignBoardService(store, {
      renderSnapshot: renderSnapshotCold,
      coverCacheDir: cacheDir,
    });
    const diskHit = await coldService.renderBoardCoverPng(projectId, actor, boardId);
    expect(diskHit.status).toBe('ok');
    expect(renderSnapshotCold).toHaveBeenCalledTimes(0);

    // HTTP 路由 + 别名 + ETag 304 + immutable
    expect(normalizedDesignPath(`/api/projects/${projectId}/design/boards/${boardId}/cover`)).toBe(
      '/api/projects/:projectId/design/boards/:boardId/cover',
    );
    expect(normalizedDesignPath(`/api/projects/${projectId}/design/drafts/${boardId}/cover`)).toBe(
      '/api/projects/:projectId/design/boards/:boardId/cover',
    );

    const app = express();
    const workspaceService = new DesignWorkspaceService();
    app.use(
      '/api',
      createDesignWorkspaceRouter({
        service: workspaceService,
        boards: coldService,
        resolveAccess: () => actor,
      }),
    );

    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const res = await fetch(`${origin}/api/projects/${projectId}/design/drafts/${boardId}/cover?v=${summary.coverDigest}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('image/png');
      expect(res.headers.get('cache-control')).toContain('immutable');
      expect(res.headers.get('etag')).toBe(`"${summary.coverDigest}"`);

      const notMod = await fetch(`${origin}/api/projects/${projectId}/design/boards/${boardId}/cover?v=${summary.coverDigest}`, {
        headers: { 'If-None-Match': `"${summary.coverDigest}"` },
      });
      expect(notMod.status).toBe(304);
    } finally {
      server.close();
    }
  });

  it('未注入隔离渲染器时返回 404 unavailable，绝不回落宿主机 Playwright', async () => {
    const boardService = new DesignBoardService(new InMemoryBoardRevisionStore());
    const created = await boardService.create(projectId, actor, {
      title: '无渲染器兜底',
      frames: [{ code: '01-home', title: '首页', html: '<!doctype html><html><body>Home</body></html>' }],
    });
    const app = express();
    app.use(
      '/api',
      createDesignWorkspaceRouter({
        service: new DesignWorkspaceService(),
        boards: boardService,
        resolveAccess: () => actor,
      }),
    );
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const res = await fetch(`${origin}/api/projects/${projectId}/design/boards/${created.board.id}/cover`);
      expect(res.status).toBe(404);
    } finally {
      server.close();
    }
  });
});
