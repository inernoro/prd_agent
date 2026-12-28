import { once } from 'node:events';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDesignWorkspaceRouter, normalizedDesignPath } from '../../src/routes/design-workspace.js';
import { createHumanProjectAccessMiddleware } from '../../src/middleware/human-project-access.js';
import {
  designProjectKeyOwnerUserId,
  resolveJointBoardProjectIds,
  resolveJointBoardStorageSlots,
} from '../../src/services/engineering-planning-access.js';
import { buildDesignReviewCandidatesList, projectKeyAllowsRequest, resolveApiLabel } from '../../src/server.js';
import { DesignBoardService, InMemoryBoardRevisionStore, type DesignBoardCommit } from '../../src/services/design-board.js';
import { handleDesignBoardMcpRpc } from '../../src/services/design-board-mcp.js';
import {
  DesignBoardMapImportService,
  createInMemoryMapImportAuditSink,
  isPrivateOrReservedIp,
} from '../../src/services/design-board-map-import.js';
import { crc32 } from '../../src/utils/zip.js';
import { designPngDimensions } from '../../src/services/design-package.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import {
  BOARD_FINE_PINCH_SENSITIVITY,
  BOARD_PINCH_MAX_STEP,
  MAX_PRESENT_ZOOM,
  MIN_PRESENT_ZOOM,
  alignNotesToFrames,
  applyJsonCanvasDocument,
  arrangeBoardFrames,
  cleanBoardSheetTitle,
  computeBoardPinchZoomStep,
  computeFrameMaxHeaderScale,
  computeNextPresentZoom,
  computeNextPresentZoomByRatio,
  defaultBoardSheetTitle,
  attachBoardDesignReferences,
  buildBoardFrameRuntimeBridge,
  buildBoardZipBytes,
  buildW3cDesignTokensJson,
  canActorManageBoardOwnership,
  canActorMutateBoard,
  classifyBoardWheelEvent,
  computeNextGridFramePosition,
  createBoardWheelStreamState,
  detectMacLikePlatform,
  ensureSafeRowVerticalClearance,
  extractBoardFramePreviewMeta,
  formatBoardVisualTweakPatch,
  isBoardVisibleInActorList,
  mergeParsedPortableBoards,
  parseBoardZipBytes,
  parsePortableDcHtml,
  renderBoardReviewDocumentHtml,
  resolveBoardSiblingFrameTarget,
  sourceBoardIdOfVersion,
  toJsonCanvasDocument,
  toPortableDcHtml,
  zipContainsDesignManifest,
  type DesignBoardEntry,
} from '../../src/shared/design-board.js';
import type { DesignEntry, DesignWorkspace } from '../../src/shared/design-workspace.js';
import { DesignBoardCanvas } from '../../web/src/pages/design-workspace/DesignBoardCanvas.js';
import { mergeServerMetaIntoPendingDraft } from '../../web/src/pages/DesignWorkspacePage.js';
import { DesignLibrary, designEntryUpdatedAt } from '../../web/src/pages/design-workspace/DesignLibrary.js';

const fromWeb = createRequire(path.resolve('web/package.json'));
const { MemoryRouter } = fromWeb('react-router-dom');

const EMOJI_OR_CIRCLED_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2139}\u{2460}-\u{2473}]/u;

const projectId = 'fixture-design-boards';
const writerActor: DesignActor = {
  kind: 'human',
  id: 'u-lin',
  label: '林岚',
  steward: false,
  permissions: ['read', 'write', 'propose'],
};
const otherWriterActor: DesignActor = {
  kind: 'human',
  id: 'u-zhou',
  label: '周牧',
  steward: false,
  permissions: ['read', 'write'],
};
const stewardActor: DesignActor = {
  kind: 'human',
  id: 'u-admin',
  label: '系统管理员',
  steward: true,
  permissions: ['read', 'write', 'approve'],
};
const readerActor: DesignActor = {
  kind: 'human',
  id: 'u-reader',
  label: '只读成员',
  steward: false,
  permissions: ['read'],
};

describe('CDS Design Freeform Board (FigJam + Open Standards) Contract', () => {
  let directory: string;
  let server: Server;
  let api: string;
  let currentActor: DesignActor;
  let boardStore: FileProjectRevisionStore<DesignBoardCommit>;
  let workspaceService: DesignWorkspaceService;
  let boardService: DesignBoardService;
  let mapAuditSink: ReturnType<typeof createInMemoryMapImportAuditSink>;

  beforeEach(async () => {
    currentActor = writerActor;
    directory = await mkdtemp(path.join(tmpdir(), 'cds-design-boards-'));
    const wsStore = new FileProjectRevisionStore<DesignWorkspaceCommit>(path.join(directory, 'ws'));
    boardStore = new FileProjectRevisionStore<DesignBoardCommit>(path.join(directory, 'boards'));
    mapAuditSink = createInMemoryMapImportAuditSink();
    boardService = new DesignBoardService(boardStore, {
      now: () => new Date('2026-12-14T10:00:00.000Z'),
      knownProjects: () => [projectId],
      readDesigns: (pid, actor) => workspaceService.designEntries(pid, actor),
      allowedAgentFolders: (pid, actor) => workspaceService.allowedFoldersForAgent(pid, actor),
      promoteBrief: (pid, actor, input) => workspaceService.promoteBoardFrameBrief(pid, actor, input),
      renderSnapshot: async (board, options) => {
        const htmlDigest = createHash('sha256')
          .update(board.frames.map(f => `${f.id}:${f.html ?? ''}`).join('|'))
          .digest();
        if (options.format === 'pdf') {
          const text = `%PDF-1.4\n%digest:${htmlDigest.toString('hex')}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
          return Buffer.from(text, 'ascii');
        }
        const width = 560;
        const height = 400;
        const stride = width * 4 + 1;
        const scan = Buffer.alloc(stride * height);
        for (let y = 0; y < height; y++) {
          scan[y * stride] = 0;
          for (let x = 0; x < width; x++) {
            const p = y * stride + 1 + x * 4;
            scan[p] = htmlDigest[(x + y) % 32];
            scan[p + 1] = options.background === 'dots' ? 240 : 255;
            scan[p + 2] = htmlDigest[(x * 3 + y) % 32];
            scan[p + 3] = 255;
          }
        }
        const makeChunk = (type: string, data: Buffer) => {
          const out = Buffer.alloc(12 + data.length);
          out.writeUInt32BE(data.length, 0);
          out.write(type, 4, 4, 'ascii');
          data.copy(out, 8);
          out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
          return out;
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(width, 0);
        ihdr.writeUInt32BE(height, 4);
        ihdr[8] = 8;
        ihdr[9] = 6;
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          makeChunk('IHDR', ihdr),
          makeChunk('IDAT', deflateSync(scan)),
          makeChunk('IEND', Buffer.alloc(0)),
        ]);
      },
    });
    workspaceService = new DesignWorkspaceService(wsStore, {
      boards: boardService,
      now: () => new Date('2026-12-14T10:00:00.000Z'),
    });

    const app = express();
    app.use(
      '/api',
      createDesignWorkspaceRouter({
        service: workspaceService,
        boards: boardService,
        mapImport: new DesignBoardMapImportService({
          auditSink: mapAuditSink,
          allowLocalHttp: true,
        }),
        serverEventLogStore: mapAuditSink,
        knownProjects: () => [projectId],
        reviewCandidates: async pid =>
          buildDesignReviewCandidatesList(
            [
              { id: 'github:inernoro', status: 'active', isSystemOwner: true, githubLogin: 'inernoro' },
              { id: 'u-inactive', status: 'disabled', isSystemOwner: true, username: 'disabled-owner' },
            ],
            pid,
            () => false,
            null,
          ),
        resolveAccess: (_req, project) => (project === projectId ? currentActor : null),
      }),
    );
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing server address');
    api = `http://127.0.0.1:${addr.port}/api/projects/${projectId}/design`;
  });

  afterEach(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('registers segment-safe Chinese API labels and normalized paths for all draft & sheet endpoints', () => {
    const cases: Array<[string, string, string, string]> = [
      ['GET', '/projects/:projectId/design/boards', '/projects/prd-agent/design/boards', '列出设计草稿'],
      ['POST', '/projects/:projectId/design/boards', '/projects/prd-agent/design/boards', '创建设计草稿'],
      ['GET', '/projects/:projectId/design/boards/:boardId', '/projects/prd-agent/design/boards/BRD-9F2A', '读取设计草稿'],
      ['PUT', '/projects/:projectId/design/boards/:boardId', '/projects/prd-agent/design/boards/BRD-9F2A', '更新设计草稿'],
      ['DELETE', '/projects/:projectId/design/boards/:boardId', '/projects/prd-agent/design/boards/BRD-9F2A', '删除设计草稿'],
      ['GET', '/projects/:projectId/design/drafts', '/projects/prd-agent/design/drafts', '列出设计草稿'],
      ['POST', '/projects/:projectId/design/drafts', '/projects/prd-agent/design/drafts', '创建设计草稿'],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/merge',
        '/projects/prd-agent/design/boards/BRD-9F2A/merge',
        '合并设计草稿',
      ],
      [
        'GET',
        '/projects/:projectId/design/boards/:boardId/sheets',
        '/projects/prd-agent/design/boards/BRD-9F2A/sheets',
        '读取草稿纸张',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/sheets',
        '/projects/prd-agent/design/boards/BRD-9F2A/sheets',
        '新增草稿纸张',
      ],
      [
        'PUT',
        '/projects/:projectId/design/boards/:boardId/sheets/:sheetId',
        '/projects/prd-agent/design/boards/BRD-9F2A/sheets/sheet-2',
        '更新草稿纸张',
      ],
      [
        'DELETE',
        '/projects/:projectId/design/boards/:boardId/sheets/:sheetId',
        '/projects/prd-agent/design/boards/BRD-9F2A/sheets/sheet-2',
        '删除草稿纸张',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/frames',
        '/projects/prd-agent/design/boards/BRD-9F2A/frames',
        '写入草稿画面',
      ],
      [
        'DELETE',
        '/projects/:projectId/design/boards/:boardId/frames/:frameId',
        '/projects/prd-agent/design/boards/BRD-9F2A/frames/1b',
        '删除草稿画面',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/notes',
        '/projects/prd-agent/design/boards/BRD-9F2A/notes',
        '写入草稿便签',
      ],
      [
        'DELETE',
        '/projects/:projectId/design/boards/:boardId/notes/:noteId',
        '/projects/prd-agent/design/boards/BRD-9F2A/notes/note-1',
        '删除草稿便签',
      ],
      [
        'DELETE',
        '/projects/:projectId/design/boards/:boardId/edges/:edgeId',
        '/projects/prd-agent/design/boards/BRD-9F2A/edges/edge-1',
        '删除草稿连线',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/frames/:frameId/decide',
        '/projects/prd-agent/design/boards/BRD-9F2A/frames/1b/decide',
        '拍板草稿方案',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/shares',
        '/projects/prd-agent/design/boards/BRD-9F2A/shares',
        '创建草稿分享',
      ],
      [
        'DELETE',
        '/projects/:projectId/design/boards/:boardId/shares/:shareId',
        '/projects/prd-agent/design/boards/BRD-9F2A/shares/BSH-1A2B',
        '吊销草稿分享',
      ],
      [
        'GET',
        '/projects/:projectId/design/boards/:boardId/export',
        '/projects/prd-agent/design/boards/BRD-9F2A/export',
        '导出设计草稿',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards-mcp',
        '/projects/prd-agent/design/boards-mcp',
        '调用草稿 MCP',
      ],
      [
        'POST',
        '/projects/:projectId/design/drafts-mcp',
        '/projects/prd-agent/design/drafts-mcp',
        '调用草稿 MCP',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/map-import',
        '/projects/prd-agent/design/boards/map-import',
        '导入托管网页',
      ],
      [
        'GET',
        '/projects/:projectId/design/boards/:boardId/versions',
        '/projects/prd-agent/design/boards/BRD-9F2A/versions',
        '读取草稿版本',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/versions',
        '/projects/prd-agent/design/boards/BRD-9F2A/versions',
        '标记草稿版本',
      ],
      [
        'POST',
        '/projects/:projectId/design/boards/:boardId/versions/:version/rollback',
        '/projects/prd-agent/design/boards/BRD-9F2A/versions/2/rollback',
        '回滚草稿版本',
      ],
      [
        'GET',
        '/public/design-boards/:token',
        '/public/design-boards/9f2a4c187e05a1b2c3d4e5f607189900',
        '访问公开草稿',
      ],
    ];

    for (const [method, expressPattern, runtimePath, expectedLabel] of cases) {
      expect(resolveApiLabel(method, expressPattern)).toBe(expectedLabel);
      expect(resolveApiLabel(method, runtimePath)).toBe(expectedLabel);
    }

    expect(normalizedDesignPath('/api/projects/prd-agent/design/boards')).toBe(
      '/api/projects/:projectId/design/boards',
    );
    expect(normalizedDesignPath('/api/projects/prd-agent/design/boards/map-import')).toBe(
      '/api/projects/:projectId/design/boards/map-import',
    );
    expect(normalizedDesignPath('/api/projects/prd-agent/design/boards/BRD-9F2A/versions')).toBe(
      '/api/projects/:projectId/design/boards/:boardId/versions',
    );
    expect(normalizedDesignPath('/api/projects/prd-agent/design/boards/BRD-9F2A/versions/2/rollback')).toBe(
      '/api/projects/:projectId/design/boards/:boardId/versions/:version/rollback',
    );
    expect(normalizedDesignPath('/_cds/api/projects/prd-agent/design/boards/BRD-9F2A')).toBe(
      '/api/projects/:projectId/design/boards/:boardId',
    );
    expect(normalizedDesignPath('/api/projects/prd-agent/design/boards/BRD-9F2A/frames')).toBe(
      '/api/projects/:projectId/design/boards/:boardId/frames',
    );
    expect(normalizedDesignPath('/api/projects/prd-agent/design/boards/BRD-9F2A/export?format=canvas')).toBe(
      '/api/projects/:projectId/design/boards/:boardId/export',
    );
  });

  it('supports board CRUD, requestId idempotency, summary HTML omission without drag data loss, and permission/secret guards', async () => {
    const reqId = randomUUID();
    const sampleHtmlA = '<!doctype html><html><head><title>方向一</title></head><body><main>工作队列优先</main></body></html>';
    const createRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: reqId,
        id: 'BRD-9F2A',
        title: 'MAP 移动端首页四方向探索画板',
        scope: { systemId: 'map', moduleId: 'mobile-home' },
        defaultLayout: 'row',
        frames: [
          {
            id: 'f-1a',
            code: '1a',
            title: '基准：现状 1:1 还原',
            file: '1a-baseline.html',
            x: 32,
            y: 24,
            width: 375,
            height: 640,
            html: sampleHtmlA,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdPayload = await createRes.json();
    expect(createdPayload.reused).toBe(false);
    expect(createdPayload.board.id).toBe('BRD-9F2A');

    // Idempotent retry with same requestId returns 200 reused: true
    const retryRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: reqId,
        id: 'BRD-9F2A',
        title: 'MAP 移动端首页四方向探索画板',
        scope: { systemId: 'map', moduleId: 'mobile-home' },
        defaultLayout: 'row',
        frames: [
          {
            id: 'f-1a',
            code: '1a',
            title: '基准：现状 1:1 还原',
            file: '1a-baseline.html',
            x: 32,
            y: 24,
            width: 375,
            height: 640,
            html: sampleHtmlA,
          },
        ],
      }),
    });
    expect(retryRes.status).toBe(200);
    expect((await retryRes.json()).reused).toBe(true);

    // Upsert 2nd frame via POST /boards/:id/frames
    const frameRes = await fetch(`${api}/boards/BRD-9F2A/frames`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: '1b',
        title: '方向一：今天的工作队列',
        file: '1b-queue.html',
        width: 375,
        height: 640,
        html: '<!doctype html><html><body><h1>今天有 3 件事在等你</h1></body></html>',
      }),
    });
    expect(frameRes.status).toBe(201);
    const afterUpsert = (await frameRes.json()).board as DesignBoardEntry;
    expect(afterUpsert.frames).toHaveLength(2);
    expect(afterUpsert.frames[1].code).toBe('1b');

    // Summary projection omits heavy HTML, and dragging a summarized frame preserves stored HTML!
    const wsSummaryRes = await fetch(`${api}?view=summary`);
    expect(wsSummaryRes.status).toBe(200);
    const wsSummary = (await wsSummaryRes.json()) as DesignWorkspace;
    expect(wsSummary.boards).toHaveLength(1);
    expect(wsSummary.boards![0].frames[0].html).toBeUndefined();
    expect(wsSummary.boards![0].frames[0].htmlOmitted).toBe(true);

    // Simulate UI dragging summarized frame (without html field) to new coordinates
    const movedSummary = {
      ...wsSummary.boards![0],
      frames: wsSummary.boards![0].frames.map((f, idx) => (idx === 0 ? { ...f, x: 120, y: 64 } : f)),
    };
    const putRes = await fetch(`${api}/boards/BRD-9F2A`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(movedSummary),
    });
    expect(putRes.status).toBe(200);

    // Reload from a brand-new DesignBoardService instance on the same FileProjectRevisionStore
    const reloadedService = new DesignBoardService(boardStore);
    const reloaded = await reloadedService.get(projectId, writerActor, 'BRD-9F2A');
    expect(reloaded.frames[0].x).toBe(120);
    expect(reloaded.frames[0].y).toBe(64);
    expect(reloaded.frames[0].html).toBe(sampleHtmlA);

    // Secret guard rejects embedded credentials
    const secretRes = await fetch(`${api}/boards/BRD-9F2A/frames`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: '1z',
        title: '泄露测试',
        html: '<div>AI_ACCESS_KEY=secret_live_token_123456</div>',
      }),
    });
    expect(secretRes.status).toBe(422);

    // Project-scoped board permissions (画板随项目走 · 拥有项目就是拥有画板权限):
    // 1. Read-only project actor (no design:write) CAN create, view, and collaborate on ALL project boards,
    //    while promoting to a formal DesignEntry requirement STILL requires design:write (403).
    currentActor = readerActor;
    const readerPersonalRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'BRD-READ01', title: '前端成员项目协作画板' }),
    });
    expect(readerPersonalRes.status).toBe(201);
    const readerPersonal = (await readerPersonalRes.json()).board as DesignBoardEntry;
    expect(readerPersonal.visibility).toBe('team');

    // Every project member sees ALL boards of the project (both BRD-READ01 and BRD-9F2A)!
    const readerList = (await (await fetch(`${api}/boards`)).json()).boards as DesignBoardEntry[];
    expect(readerList.map(b => b.id)).toEqual(expect.arrayContaining(['BRD-READ01', 'BRD-9F2A']));

    // Project member can directly read & collaborate on BRD-9F2A via project permission
    const directReadRes = await fetch(`${api}/boards/BRD-9F2A`);
    expect(directReadRes.status).toBe(200);
    const collaborateBoardRes = await fetch(`${api}/boards/BRD-9F2A`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '登录流程多方案对比（项目成员协同修订）' }),
    });
    expect(collaborateBoardRes.status).toBe(200);

    // Reader can select winner on project board, while promote-requirement to formal DesignEntry still strictly requires design:write
    const readerWinnerRes = await fetch(`${api}/boards/BRD-READ01/frames/${encodeURIComponent('方案 A')}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'select-winner' }),
    });
    expect(readerWinnerRes.status).toBe(201);
    const readerPromoteRes = await fetch(`${api}/boards/BRD-READ01/frames/${encodeURIComponent('方案 A')}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'promote-requirement' }),
    });
    expect(readerPromoteRes.status).toBe(403);
    expect((await readerPromoteRes.json()).error).toBe('design_write_required');

    // Clean up temporary board BRD-READ01
    const readerDeleteOwn = await fetch(`${api}/boards/BRD-READ01`, { method: 'DELETE' });
    expect(readerDeleteOwn.status).toBe(200);

    // Fellow project members (otherWriterActor & readerActor) all enjoy project-wide board visibility and sharing
    currentActor = otherWriterActor;
    const sharedList = (await (await fetch(`${api}/boards`)).json()).boards as DesignBoardEntry[];
    expect(sharedList.map(b => b.id)).toEqual(['BRD-9F2A']);

    const allowedTeamShare = await fetch(`${api}/boards/BRD-9F2A/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresInHours: 24 }),
    });
    expect(allowedTeamShare.status).toBe(201);

    // Dynamic design reference (tags: ['board:BRD-...']) automatically treats a personal board as team-editable on server mutations
    const dynService = new DesignBoardService(new InMemoryBoardRevisionStore(), {
      readDesigns: async () => [
        {
          id: 'DSN-99AA01',
          projectId,
          comments: [],
          runs: [],
          versions: [
            {
              version: 1,
              title: '引用个人画板的正式稿',
              sourceCommit: 'c'.repeat(40),
              sha256: '2'.repeat(64),
              prototypeId: 'p-1',
              createdAt: '2026-12-17T00:00:00.000Z',
              publisher: { id: 'u-lin', label: '林岚' },
              note: '关联画板: BRD-DYN1',
              screens: [],
              acceptance: [],
              rationale: '',
              spec: {},
              tags: ['board:BRD-DYN1'],
              decisionIds: [],
              resolves: {},
            },
          ],
        },
      ],
    });
    await dynService.create(projectId, writerActor, { id: 'BRD-DYN1', title: '被正式稿动态引用的画板' });
    const dynUpdated = await dynService.update(projectId, otherWriterActor, 'BRD-DYN1', {
      title: '团队成员协同修订被正式稿引用的画板',
    });
    expect(dynUpdated.board.title).toBe('团队成员协同修订被正式稿引用的画板');

    currentActor = stewardActor;
    const okDelete = await fetch(`${api}/boards/BRD-9F2A`, { method: 'DELETE' });
    expect(okDelete.status).toBe(200);
    expect((await (await fetch(`${api}/boards`)).json()).boards).toEqual([]);
  });

  it('round-trips Portable .dc.html, JSON Canvas Spec 1.0, and W3C DTCG 2025.10 tokens losslessly', async () => {
    const html1 = '<!doctype html><html><head><title>方案A</title></head><body><button data-quote="a&quot;b">点击交互</button><script>window.__ok = 1;</script></body></html>';
    const html2 = '<!doctype html><html><head><title>方案B</title></head><body><section>宽屏矩阵对比 · 中文无损</section></body></html>';

    const createRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'BRD-4C18',
        title: 'LLMGW 网关实时遥测双方案画板',
        frames: [
          { id: 'gw-a', code: '方案 A', title: '双栏调用链审计', file: 'gw-a.html', x: 32, y: 24, width: 520, height: 420, html: html1 },
          { id: 'gw-b', code: '方案 B', title: '拓扑降级热力台', file: 'gw-b.html', x: 580, y: 40, width: 520, height: 420, html: html2 },
        ],
      }),
    });
    expect(createRes.status).toBe(201);

    // 1. Portable .dc.html export & lossless import into a new board
    const dcRes = await fetch(`${api}/boards/BRD-4C18/export?format=dc-html`);
    expect(dcRes.status).toBe(200);
    const dcPayload = await dcRes.json();
    expect(dcPayload.filename).toBe('BRD-4C18.dc.html');
    expect(dcPayload.content).toContain('cds-board-format');
    expect(dcPayload.content).toContain('id="json-canvas-manifest"');

    const parsed = parsePortableDcHtml(dcPayload.content, 'BRD-4C18.dc.html');
    expect(parsed.isDcHtml).toBe(true);
    expect(parsed.frames).toHaveLength(2);
    expect(parsed.frames[0].html).toBe(html1);
    expect(parsed.frames[1].html).toBe(html2);
    expect(parsed.frames[1].x).toBe(580);

    // Single-frame export
    const singleRes = await fetch(`${api}/boards/BRD-4C18/export?format=dc-html&frame=${encodeURIComponent('方案 B')}`);
    expect(singleRes.status).toBe(200);
    const singlePayload = await singleRes.json();
    expect(singlePayload.content).toBe(html2);

    // 2. JSON Canvas Spec 1.0 export & spatial apply
    const canvasRes = await fetch(`${api}/boards/BRD-4C18/export?format=canvas`);
    expect(canvasRes.status).toBe(200);
    const canvasPayload = await canvasRes.json();
    expect(canvasPayload.filename).toBe('BRD-4C18.canvas');
    const canvasDoc = JSON.parse(canvasPayload.content);
    expect(canvasDoc.nodes).toHaveLength(2);
    expect(canvasDoc.nodes[0]).toMatchObject({
      id: 'gw-a',
      type: 'file',
      file: 'frames/gw-a.html',
      x: 32,
      y: 24,
      width: 520,
      height: 420,
      x_cds: { boardId: 'BRD-4C18', code: '方案 A', sandbox: 'allow-scripts' },
    });

    const boardObj = (await (await fetch(`${api}/boards/BRD-4C18`)).json()).board as DesignBoardEntry;
    canvasDoc.nodes[0].x = 96;
    canvasDoc.nodes[0].y = 112;
    const repositioned = applyJsonCanvasDocument(boardObj, canvasDoc);
    expect(repositioned.frames[0].x).toBe(96);
    expect(repositioned.frames[0].y).toBe(112);

    // 3. W3C DTCG 2025.10 tokens.json export
    const tokensRes = await fetch(`${api}/boards/BRD-4C18/export?format=tokens`);
    expect(tokensRes.status).toBe(200);
    const tokensDoc = JSON.parse((await tokensRes.json()).content);
    expect(tokensDoc.$schema).toBe('https://tr.designtokens.org/format/');
    expect(tokensDoc.color.canvas.boardAccent.$type).toBe('color');
    expect(buildW3cDesignTokensJson(boardObj).dimension).toBeDefined();
    expect(toJsonCanvasDocument(boardObj).edges).toEqual([]);
    const portableHtml = toPortableDcHtml(boardObj);
    expect(portableHtml).toContain('data-artboard-id="方案 A"');
    expect(portableHtml).toContain('overscroll-behavior:none');
    expect(portableHtml).toContain('touch-action:none');
    expect(portableHtml).toContain('user-select:none');
    expect(portableHtml).toContain('class="frame-shield"');
    expect(portableHtml).toContain('id="grid-layer"');
    expect(portableHtml).toContain('class="brand-id"');
    expect(portableHtml).toContain('class="frame-dot"');
    expect(portableHtml).not.toContain('按住任意位置拖移 · 双击画面进入交互');
    expect(portableHtml).toContain('setPointerCapture');
    expect(portableHtml).toContain('inertiaRaf');
    const roundtripParsed = parsePortableDcHtml(portableHtml);
    expect(roundtripParsed.isDcHtml).toBe(true);
    expect(roundtripParsed.frames[0].html).not.toContain('data-cds-portable-bridge');
  });

  it('renders Figma + FigJam mixed library, light cross-references, sandboxed HTML canvas, and Present mode with zero emojis', async () => {
    const boardA: DesignBoardEntry = {
      id: 'BRD-7E05',
      projectId,
      title: 'CDS 分支拓扑早期三方案草图画板',
      scope: { systemId: 'cds', moduleId: 'branches' },
      createdAt: '2026-12-14T08:00:00.000Z',
      updatedAt: '2026-12-14T09:00:00.000Z',
      author: { id: 'u-lin', label: '林岚' },
      defaultLayout: 'row',
      deviceHint: '3 张桌面宽屏 HTML',
      frames: [
        {
          id: 'cds-1a',
          code: '1a',
          title: '树状拓扑草图',
          file: '1a-tree.html',
          x: 32,
          y: 24,
          width: 480,
          height: 400,
          html: '<!doctype html><html><body><div>沙箱内真实 HTML</div></body></html>',
        },
        {
          id: 'cds-1b',
          code: '1b',
          title: '泳道矩阵草图',
          file: '1b-lanes.html',
          x: 536,
          y: 24,
          width: 480,
          height: 400,
          template: 'cds-lanes',
        },
      ],
    };

    const designDraft: DesignEntry = {
      id: 'DSN-88B310',
      projectId,
      scope: { systemId: 'cds', moduleId: 'branches' },
      reviewRequested: true,
      comments: [],
      runs: [],
      versions: [
        {
          version: 1,
          title: 'CDS 分支预览 · 树状拓扑正式验收稿',
          sourceCommit: 'a'.repeat(40),
          sha256: '1'.repeat(64),
          prototypeId: 'proto-1',
          createdAt: '2026-12-14T09:30:00.000Z',
          publisher: { id: 'u-lin', label: '林岚' },
          note: '收敛自早期画板探索（关联画板: BRD-7E05）',
          screens: [],
          acceptance: [],
          rationale: '',
          spec: {},
          tags: ['board:BRD-7E05'],
          decisionIds: [],
          resolves: {},
          framework: 'FW-CDS-UI',
          frameworkVersion: 3,
        },
      ],
    };

    expect(sourceBoardIdOfVersion(designDraft.versions[0].note, designDraft.versions[0].tags)).toBe('BRD-7E05');
    const linkedBoards = attachBoardDesignReferences([boardA], [designDraft]);
    expect(linkedBoards[0].referencedByDesignId).toBe('DSN-88B310');

    const mockWorkspace: DesignWorkspace = {
      projectId,
      designs: [designDraft],
      boards: linkedBoards,
      frameworks: [
        {
          id: 'FW-CDS-UI',
          projectId,
          versions: [
            {
              version: 3,
              title: 'CDS 公共界面框架',
              sourceCommit: 'b'.repeat(40),
              at: '2026-12-14T00:00:00.000Z',
              by: 'u-lin',
              material: {},
            },
          ],
        },
      ],
      systems: [
        {
          id: 'cds',
          name: 'CDS 交付控制台',
          framework: 'FW-CDS-UI',
          modules: [{ id: 'branches', name: '分支拓扑' }],
        },
      ],
      permissions: {
        write: true,
        review: true,
        steward: true,
        actorId: 'u-lin',
      },
    };

    // 1. Mixed Library ("all") shows Attention section, Design card with "引自画板 BRD-7E05", and Board card with "被 DSN-88B310 引用"
    const allLibraryHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace: mockWorkspace,
          boards: linkedBoards,
          kindFilter: 'all',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(allLibraryHtml).toContain('等你处理');
    expect(allLibraryHtml).toContain('引自草稿 BRD-7E05');
    expect(allLibraryHtml).toContain('被 DSN-88B310 引用');
    expect(allLibraryHtml).toContain('1 份设计稿 · 1 份草稿');
    expect(allLibraryHtml).not.toContain('db-board-tag');

    // 1b. All project boards render in unified chronological stream AND inside their assigned folder (zero separate team/user isolation rail!)
    const personalBoardB: DesignBoardEntry = {
      ...boardA,
      id: 'BRD-PERS9',
      title: '项目共享探索画板（随项目走）',
      visibility: 'personal',
      ownerId: 'u-lin',
      ownerLabel: '林岚',
      referencedByDesignId: undefined,
      referencedByDesignIds: undefined,
    };
    const withPersonalHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace: mockWorkspace,
          boards: [...linkedBoards, personalBoardB],
          kindFilter: 'all',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(withPersonalHtml).toContain('data-testid="section-all-flat"');
    expect(withPersonalHtml).not.toContain('data-testid="section-teams-bar"');
    expect(withPersonalHtml).not.toContain('data-testid="space-pill-personal"');
    expect(withPersonalHtml).toContain('项目共享探索画板（随项目走）');
    // Folder count in folders wall includes ALL boards assigned to that folder (1 design + 2 project boards)
    const withPersonalFoldersHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace: mockWorkspace,
          boards: [...linkedBoards, personalBoardB],
          kindFilter: 'all',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '', view: 'folders' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(withPersonalFoldersHtml).toContain('1 份设计稿 · 2 份草稿');

    // 1c. Pending visibility toggle is preserved when an older in-flight PUT response merges back, while decide (promote-requirement) applies server team promotion
    const pendingWithdrawn: DesignBoardEntry = { ...personalBoardB, visibility: 'personal', revision: 2 };
    const stalePutServerResp: DesignBoardEntry = { ...personalBoardB, visibility: 'team', revision: 3 };
    expect(mergeServerMetaIntoPendingDraft(pendingWithdrawn, stalePutServerResp, 'put').visibility).toBe('personal');
    expect(mergeServerMetaIntoPendingDraft(pendingWithdrawn, stalePutServerResp, 'decide').visibility).toBe('team');

    // 2. Filtering "board" hides "等你处理" while showing boards
    const boardOnlyHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace: mockWorkspace,
          boards: linkedBoards,
          kindFilter: 'board',
          query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(boardOnlyHtml).not.toContain('data-testid="section-attention"');
    expect(boardOnlyHtml).toContain('CDS 分支拓扑早期三方案草图画板');

    // 3. 2D Board Canvas renders sandbox="allow-scripts" iframe for raw HTML frames and light reference chip
    const canvasHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignBoardCanvas, {
          projectId,
          boards: linkedBoards,
          activeBoard: linkedBoards[0],
          presentMode: false,
          panel: '',
          onSelectBoard: () => {},
          onOpenPanel: () => {},
          onTogglePresent: () => {},
          onBackToLibrary: () => {},
          onOpenDesign: () => {},
          onUpdateBoard: () => {},
        }),
      ),
    );
    expect(canvasHtml).toContain('sandbox="allow-scripts"');
    expect(canvasHtml).toContain('data-testid="board-canvas-topbar"');
    expect(canvasHtml).toContain('class="db-canvas-grid-layer"');
    expect(canvasHtml).not.toContain('class="db-board-editorial-head"');
    expect(canvasHtml).not.toContain('class="db-float-top-row"');
    expect(canvasHtml).toContain('data-testid="board-back-library-btn"');
    expect(canvasHtml).toContain('data-testid="board-static-title"');
    expect(canvasHtml).toContain('data-testid="board-sheet-switcher"');
    expect(canvasHtml).toContain('data-testid="board-all-artifacts-btn"');
    expect(canvasHtml).not.toContain('data-testid="board-switcher"');
    expect(canvasHtml).not.toContain('data-testid="board-open-versions-btn"');
    expect(canvasHtml).toContain('data-testid="layout-preset-grid"');
    expect(canvasHtml).toContain('data-testid="board-import-html-btn"');
    expect(canvasHtml).toContain('data-testid="board-open-spec-btn"');
    expect(canvasHtml).toContain('交互与摆位');
    expect(canvasHtml).toContain('data-testid="board-zoom-menu-trigger"');
    expect(canvasHtml).toContain('2 张 HTML');

    // 4. Board-internal Present mode renders frame counter, step controls & inline decision actions (赞同 / 简评 / 拍板)
    const presentHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignBoardCanvas, {
          projectId,
          boards: linkedBoards,
          activeBoard: linkedBoards[0],
          initialFrameCode: '1b',
          presentMode: true,
          canWrite: true,
          panel: '',
          onSelectBoard: () => {},
          onOpenPanel: () => {},
          onTogglePresent: () => {},
          onOpenDesign: () => {},
          onUpdateBoard: () => {},
        }),
      ),
    );
    expect(presentHtml).toContain('data-testid="present-filmstrip"');
    expect(presentHtml).toContain('data-testid="present-vote-btn"');
    expect(presentHtml).toContain('data-testid="present-comment-btn"');
    expect(presentHtml).toContain('data-testid="present-winner-btn"');
    expect(presentHtml).toContain('db-present-nav-arrow--prev');
    expect(presentHtml).toContain('db-present-nav-arrow--next');
    expect(presentHtml).toContain('data-reel-state="past"');
    expect(presentHtml).toContain('data-reel-state="current"');
    expect(presentHtml).not.toContain('class="db-present-tabs"');
    expect(presentHtml).toContain('2 / 2');

    // 5. Source files strictly zero emojis
    for (const rel of [
      'src/shared/design-board.ts',
      'src/services/design-board.ts',
      'src/services/design-board-mcp.ts',
      'src/services/design-board-map-import.ts',
      'web/src/pages/design-workspace/AgentAssistBar.tsx',
      'web/src/pages/design-workspace/DesignBoardCanvas.tsx',
      'web/src/pages/design-workspace/DesignLibrary.tsx',
      'web/src/pages/design-workspace/design-board.css',
    ]) {
      const content = await readFile(path.resolve(rel), 'utf8');
      expect(EMOJI_OR_CIRCLED_RE.test(content), `${rel} must contain zero emojis`).toBe(false);
    }
  });

  it('supports H (real ZIP/PNG/PDF exports + ZIP round-trip), I (notes + edges), J (voting + winner -> formal requirement), K (revocable public share tokens), and L (MCP 2025-03-26 JSON-RPC)', async () => {
    const baseOrigin = api.replace(`/api/projects/${projectId}/design`, '');

    // 1. L: Create board & push frames + notes + edges through Standard MCP JSON-RPC 2.0
    const mcpInitRes = await fetch(`${api}/boards-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'vitest', version: '1.0' } },
      }),
    });
    expect(mcpInitRes.status).toBe(200);
    const mcpInit = await mcpInitRes.json();
    expect(mcpInit.result.protocolVersion).toBe('2025-03-26');
    expect(mcpInit.result.serverInfo.name).toBe('cds-design-drafts');

    const mcpNotif = await fetch(`${api}/boards-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(mcpNotif.status).toBe(202);

    const mcpToolsRes = await fetch(`${api}/boards-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const mcpTools = (await mcpToolsRes.json()).result.tools as Array<{ name: string }>;
    expect(mcpTools.map(t => t.name)).toEqual([
      'cds_draft_list',
      'cds_draft_get',
      'cds_draft_create',
      'cds_draft_update',
      'cds_draft_delete',
      'cds_draft_merge',
      'cds_draft_sheet_list',
      'cds_draft_sheet_create',
      'cds_draft_sheet_update',
      'cds_draft_sheet_delete',
      'cds_draft_put_frame',
      'cds_draft_replace_frames',
      'cds_draft_delete_frame',
      'cds_draft_decide_frame',
      'cds_draft_put_note',
      'cds_draft_delete_note',
      'cds_draft_pull_winner',
      'cds_draft_fidelity_check',
      'cds_framework_list',
      'cds_framework_get_template',
      'cds_framework_validate',
    ]);

    const mcpCreateRes = await fetch(`${api}/boards-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'cds_board_create',
          arguments: {
            title: '国际终态全链路验证画板',
            frames: [
              {
                code: '1a',
                title: '现状宫格基准',
                file: '1a-base.html',
                width: 375,
                height: 640,
                html: '<!doctype html><html><body><h1>基准宫格 1a</h1></body></html>',
              },
            ],
          },
        },
      }),
    });
    const createdInfo = JSON.parse((await mcpCreateRes.json()).result.content[0].text);
    const boardId = createdInfo.boardId as string;
    expect(boardId).toMatch(/^BRD-/);

    // Push 1b with Claude-Design-style note (definition / approach / tradeoff) + flow edge from 1a!
    const mcpPutRes = await fetch(`${api}/boards-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'cds_board_put_frame',
          arguments: {
            boardId,
            code: '1b',
            title: '今日工作队列方案',
            file: '1b-queue.html',
            width: 375,
            height: 640,
            html: '<!doctype html><html><body><h1>今日工作队列 1b</h1></body></html>',
            connectFrom: '1a',
            edgeLabel: '队列重构演进',
            note: {
              title: '1b 方案说明卡',
              definition: '首屏聚焦今日待处理事项',
              approach: '主队列占首屏 1/3，应用收进底栏',
              tradeoff: '低频入口退至二线',
              color: 'violet',
            },
          },
        },
      }),
    });
    const putInfo = JSON.parse((await mcpPutRes.json()).result.content[0].text);
    expect(putInfo.frameCount).toBe(2);
    expect(putInfo.noteCount).toBe(1);
    expect(putInfo.edgeCount).toBe(1);
    expect(createdInfo.revision).toBe(1);
    expect(putInfo.revision).toBe(2);
    expect(mcpTools.find(t => t.name === 'cds_draft_put_frame')).toMatchObject({
      inputSchema: { properties: { expectedRevision: { type: 'integer', minimum: 1 } } },
    });
    const editFrame = async (expectedRevision: number) => {
      const res = await fetch(`${api}/boards-mcp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 5, method: 'tools/call',
          params: { name: 'cds_board_put_frame', arguments: {
            boardId, code: '1a', title: '现状宫格基准', html: '<main>基准宫格 1a</main>', expectedRevision,
          } },
        }),
      });
      return (await res.json()).result;
    };
    const stale = await editFrame(createdInfo.revision);
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain('board_revision_conflict');
    expect(JSON.parse((await editFrame(putInfo.revision)).content[0].text).revision).toBe(3);

    // 2. J-轻: Vote, leave 1-line comment, mark 1b as winner, and promote to formal DesignRequirement!
    currentActor = readerActor;
    const voteRes = await fetch(`${api}/boards/${boardId}/frames/1b/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'vote',
        comment: '首屏待办队列主次非常清晰，赞同采用 1b',
      }),
    });
    expect(voteRes.status).toBe(201);
    const afterVote = (await voteRes.json()).board as DesignBoardEntry;
    const frame1b = afterVote.frames.find(f => f.code === '1b')!;
    expect(frame1b.votes).toHaveLength(1);
    expect(frame1b.comments?.[0].body).toContain('赞同采用 1b');

    currentActor = writerActor;
    const promoteRes = await fetch(`${api}/boards/${boardId}/frames/1b/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'promote-requirement',
        designKey: 'mobile-home/today-queue-v1',
        title: 'MAP 移动端首页 · 今日工作队列正式稿需求',
      }),
    });
    expect(promoteRes.status).toBe(201);
    const afterPromote = (await promoteRes.json()).board as DesignBoardEntry;
    expect(afterPromote.winnerFrameId).toBe(frame1b.id);
    expect(afterPromote.promotedDesignKey).toBe('mobile-home/today-queue-v1');

    // Verify formal DesignRequirement actually landed in DesignWorkspace & DesignIntake!
    const intakeRes = await fetch(`${api}/intake`);
    expect(intakeRes.status).toBe(200);
    const intake = await intakeRes.json();
    const promotedReq = intake.requirements.find(
      (r: { designKey: string }) => r.designKey === 'mobile-home/today-queue-v1',
    );
    expect(promotedReq).toBeDefined();
    expect(promotedReq.requirements).toContain(`关联草稿: ${boardId}`);

    // Pull winner via MCP tool
    const mcpPullRes = await fetch(`${api}/boards-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'cds_board_pull_winner', arguments: { boardId } },
      }),
    });
    const pulledWinner = JSON.parse((await mcpPullRes.json()).result.content[0].text);
    expect(pulledWinner.isWinner).toBe(true);
    expect(pulledWinner.frame.code).toBe('1b');
    expect(pulledWinner.note.definition).toBe('首屏聚焦今日待处理事项');

    // 3. H: Real binary exports (.zip, 2x PNG, multi-page PDF) + .zip lossless import into a new board!
    const zipDownloadRes = await fetch(`${api}/boards/${boardId}/export?format=zip&download=true`);
    expect(zipDownloadRes.status).toBe(200);
    expect(zipDownloadRes.headers.get('content-type')).toContain('application/zip');
    const zipBuf = Buffer.from(await zipDownloadRes.arrayBuffer());
    expect(zipBuf.subarray(0, 4).toString('hex')).toBe('504b0304'); // PKZIP magic header

    // Import that exact .zip into a brand-new board and verify frames + notes + edges + winner survive!
    const reimportRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'BRD-ZIP1',
        zipBase64: zipBuf.toString('base64'),
      }),
    });
    expect(reimportRes.status).toBe(201);
    const reimported = (await reimportRes.json()).board as DesignBoardEntry;
    expect(reimported.frames).toHaveLength(2);
    expect(reimported.notes).toHaveLength(1);
    expect(reimported.notes?.[0].definition).toBe('首屏聚焦今日待处理事项');
    expect(reimported.edges).toHaveLength(1);
    expect(reimported.winnerFrameId).toBe(frame1b.id);

    // Real 2x PNG binary validation (passes designPngDimensions!)
    const pngRes = await fetch(`${api}/boards/${boardId}/export?format=png&bg=dots&download=true`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('content-type')).toContain('image/png');
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    const dims = designPngDimensions(pngBuf);
    expect(dims).toBeDefined();
    expect(dims!.width).toBeGreaterThanOrEqual(520);
    expect(dims!.height).toBeGreaterThanOrEqual(380);

    // Real multi-page PDF binary validation (%PDF- header & %%EOF trailer)
    const pdfRes = await fetch(`${api}/boards/${boardId}/export?format=pdf&download=true`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toContain('application/pdf');
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfBuf.toString('ascii')).toContain('%%EOF');

    // 4. K: Expiring & Revocable Signed Public Read-Only Share Link (/api/public/design-boards/:token)
    const shareCreateRes = await fetch(`${api}/boards/${boardId}/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresInHours: 72, label: '飞书产品周会外发链接' }),
    });
    expect(shareCreateRes.status).toBe(201);
    const sharePayload = await shareCreateRes.json();
    expect(sharePayload.token).toMatch(/^[a-f0-9]{32}$/);
    expect(sharePayload.share.tokenHash).toBe(''); // Never leaks hash to client
    expect(sharePayload.sharePath).toBe(`/b/${sharePayload.token}`);

    // Unauthenticated visitor (even when currentActor has NO project access) can read public board via token!
    const savedActor = currentActor;
    currentActor = null as unknown as DesignActor;
    const pubRes = await fetch(`${baseOrigin}/api/public/design-boards/${sharePayload.token}`);
    expect(pubRes.status).toBe(200);
    const pubData = await pubRes.json();
    expect(pubData.board.id).toBe(boardId);
    expect(pubData.board.shares).toBeUndefined(); // Strips share records
    expect(pubData.board.frames[1].votes[0].actorId).toBe('voter-1'); // Scrubs internal actor IDs
    expect(pubData.board.notes).toHaveLength(1);

    // Owner revokes the share link -> public access immediately returns 410 Gone!
    currentActor = savedActor;
    const revokeRes = await fetch(
      `${api}/boards/${boardId}/shares/${sharePayload.share.id}`,
      { method: 'DELETE' },
    );
    expect(revokeRes.status).toBe(200);

    currentActor = null as unknown as DesignActor;
    const revokedPubRes = await fetch(`${baseOrigin}/api/public/design-boards/${sharePayload.token}`);
    expect(revokedPubRes.status).toBe(410);

    // 5. Review regressions: share idempotent replay keeps token, single-frame dc.html scopes notes, stale snapshot rejected with 409, empty array clears notes/edges, unavailable renderer returns 503, and scoped publish key reaches MCP/decide/shares
    currentActor = savedActor;
    const shareReqId = randomUUID();
    const shareFirst = await (
      await fetch(`${api}/boards/${boardId}/shares`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: shareReqId, expiresInHours: 24 }),
      })
    ).json();
    const shareReplay = await (
      await fetch(`${api}/boards/${boardId}/shares`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: shareReqId, expiresInHours: 24 }),
      })
    ).json();
    expect(shareReplay.reused).toBe(true);
    expect(shareReplay.token).toBe(shareFirst.token);
    expect(shareReplay.sharePath).toBe(`/b/${shareFirst.token}`);

    // Single-frame public share HTML (/b/:token?frame=) only includes notes linked to that frame
    const boardForSingle = await boardService.get(projectId, writerActor, boardId);
    const single1aHtml = toPortableDcHtml(boardForSingle, { singleFrameSelector: '1a', readOnlyShare: true });
    expect(single1aHtml).not.toContain('首屏聚焦今日待处理事项');
    const single1bHtml = toPortableDcHtml(boardForSingle, { singleFrameSelector: '1b', readOnlyShare: true });
    expect(single1bHtml).toContain('首屏聚焦今日待处理事项');

    // Stale board snapshot with outdated revision is rejected with 409 instead of deleting concurrent agent frame
    const staleSnapshot = {
      ...boardForSingle,
      revision: (boardForSingle.revision ?? 2) - 1,
      frames: [boardForSingle.frames[0]],
    };
    const stalePut = await fetch(`${api}/boards/${boardId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(staleSnapshot),
    });
    expect(stalePut.status).toBe(409);
    expect((await boardService.get(projectId, writerActor, boardId)).frames).toHaveLength(2);

    // Deleting the last note and last edge via empty arrays persists deletion
    const latestBoard = await boardService.get(projectId, writerActor, boardId);
    const clearNotesEdgesRes = await fetch(`${api}/boards/${boardId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...latestBoard, notes: [], edges: [] }),
    });
    expect(clearNotesEdgesRes.status).toBe(200);
    const afterClear = await boardService.get(projectId, writerActor, boardId);
    expect(afterClear.notes).toBeUndefined();
    expect(afterClear.edges).toBeUndefined();

    // Unavailable headless renderer returns actionable 503 instead of fabricated placeholder PNG/PDF
    const noRendererService = new DesignBoardService(boardStore, {
      renderSnapshot: async () => null,
    });
    await expect(
      noRendererService.exportBoard(projectId, writerActor, boardId, 'png'),
    ).rejects.toMatchObject({ status: 503, code: 'board_export_renderer_unavailable' });
    await expect(
      noRendererService.exportBoard(projectId, writerActor, boardId, 'pdf'),
    ).rejects.toMatchObject({ status: 503, code: 'board_export_renderer_unavailable' });

    // Non-collaboration project keys (both designAccess: 'publish' AND plain project rw keys without designAccess) permit boards & boards-mcp without requiring design-publish application, while formal design packages remain restricted to designAccess === 'publish'
    const jointSiblingId = 'map-joint-sibling';
    const mockProjects = [
      { id: projectId, agentKeyCollaboration: false, githubRepoFullName: 'inernoro/prd_agent', createdAt: '2026-01-01T00:00:00Z' },
      { id: jointSiblingId, agentKeyCollaboration: false, gitRepoUrl: 'https://github.com/inernoro/prd_agent.git', createdAt: '2026-02-01T00:00:00Z' },
      { id: 'other-unrelated-repo', agentKeyCollaboration: false, githubRepoFullName: 'other/unrelated', createdAt: '2026-03-01T00:00:00Z' },
    ];
    const mockState = {
      getProject: (id: string) => mockProjects.find(p => p.id === id),
      getProjects: () => mockProjects,
    } as never;
    const publishKey = {
      keyId: 'key-design-pub',
      projectId,
      designAccess: 'publish',
    } as never;
    const plainProjectKey = {
      keyId: 'key-project-rw',
      projectId,
      projectAccess: 'rw',
    } as never;
    const jointSiblingKey = {
      keyId: 'key-joint-sibling-rw',
      projectId: jointSiblingId,
      projectAccess: 'rw',
    } as never;
    const unrelatedRepoKey = {
      keyId: 'key-unrelated-rw',
      projectId: 'other-unrelated-repo',
      projectAccess: 'rw',
    } as never;
    for (const [method, reqPath] of [
      ['GET', `/api/projects/${projectId}/design/boards`],
      ['POST', `/api/projects/${projectId}/design/boards`],
      ['POST', `/api/projects/${projectId}/design/boards/map-import`],
      ['PUT', `/api/projects/${projectId}/design/boards/${boardId}`],
      ['POST', `/api/projects/${projectId}/design/boards/${boardId}/frames`],
      ['PUT', `/api/projects/${projectId}/design/boards/${boardId}/frames`],
      ['DELETE', `/api/projects/${projectId}/design/boards/${boardId}/frames/1a`],
      ['GET', `/api/projects/${projectId}/design/boards/${boardId}/versions`],
      ['POST', `/api/projects/${projectId}/design/boards/${boardId}/versions`],
      ['POST', `/api/projects/${projectId}/design/boards/${boardId}/versions/1/rollback`],
      ['POST', `/api/projects/${projectId}/design/boards-mcp`],
      ['POST', `/api/projects/${projectId}/design/boards/${boardId}/frames/1b/decide`],
      ['POST', `/api/projects/${projectId}/design/boards/${boardId}/shares`],
      ['DELETE', `/api/projects/${projectId}/design/boards/${boardId}/shares/BSH-1A2B`],
    ] as const) {
      expect(
        projectKeyAllowsRequest({ method, path: reqPath, query: {} } as never, publishKey, mockState),
        `publishKey ${method} ${reqPath}`,
      ).toBe(true);
      expect(
        projectKeyAllowsRequest({ method, path: reqPath, query: {} } as never, plainProjectKey, mockState),
        `plainProjectKey ${method} ${reqPath}`,
      ).toBe(true);
      expect(
        projectKeyAllowsRequest({ method, path: reqPath, query: {} } as never, jointSiblingKey, mockState),
        `jointSiblingKey ${method} ${reqPath}`,
      ).toBe(true);
      expect(
        projectKeyAllowsRequest({ method, path: reqPath, query: {} } as never, unrelatedRepoKey, mockState),
        `unrelatedRepoKey ${method} ${reqPath}`,
      ).toBe(false);
    }
    expect(
      projectKeyAllowsRequest(
        { method: 'POST', path: `/api/projects/${projectId}/design/packages`, query: {} } as never,
        jointSiblingKey,
        mockState,
      ),
    ).toBe(false);

    // Scoped human members (granted either target project OR same-repo joint project) pass createHumanProjectAccessMiddleware on /design/boards* & /boards-mcp, while cross-project formal /design/packages and unrelated projects are blocked
    const scopedHumanState = {
      getProject: (id: string) =>
        [
          { id: projectId, kind: 'git', githubRepoFullName: 'inernoro/prd_agent' },
          { id: jointSiblingId, kind: 'git', gitRepoUrl: 'https://github.com/inernoro/prd_agent.git' },
          { id: 'other-unrelated-repo', kind: 'git', githubRepoFullName: 'other/unrelated' },
        ].find(p => p.id === id),
      getProjects: () => [
        { id: projectId, kind: 'git', githubRepoFullName: 'inernoro/prd_agent' },
        { id: jointSiblingId, kind: 'git', gitRepoUrl: 'https://github.com/inernoro/prd_agent.git' },
        { id: 'other-unrelated-repo', kind: 'git', githubRepoFullName: 'other/unrelated' },
      ],
      getHumanAccessRecoveries: () => ({}),
      getPrincipal: () => ({ id: 'human:u-joint', status: 'active' }),
      getProjectGrants: () => [{ principalId: 'human:u-joint', projectId: jointSiblingId }],
    } as never;
    const humanAccessMw = createHumanProjectAccessMiddleware(scopedHumanState);
    const runScopedMw = (method: string, reqPath: string, reqBody: Record<string, unknown> = {}) => {
      let calledNext = false;
      let statusSent = 200;
      humanAccessMw(
        {
          method,
          path: reqPath,
          query: {},
          body: reqBody,
          cdsSession: { id: 'sess-joint' },
          cdsUser: { id: 'u-joint', username: 'joint_member', status: 'active', isSystemOwner: false },
        } as never,
        {
          locals: {},
          status(c: number) {
            statusSent = c;
            return this;
          },
          json() {
            return this;
          },
          write() {
            return true;
          },
          end() {},
        } as never,
        () => {
          calledNext = true;
        },
      );
      return { calledNext, statusSent };
    };
    expect(runScopedMw('GET', `/api/projects/${projectId}/design/boards`).calledNext).toBe(true);
    expect(runScopedMw('PUT', `/api/projects/${projectId}/design/boards/${boardId}`, { projectId }).calledNext).toBe(true);
    expect(runScopedMw('PUT', `/api/projects/${projectId}/design/boards/${boardId}/frames`).calledNext).toBe(true);
    expect(runScopedMw('DELETE', `/api/projects/${projectId}/design/boards/${boardId}/frames/1a`).calledNext).toBe(true);
    expect(runScopedMw('POST', `/api/projects/${projectId}/design/boards-mcp`).calledNext).toBe(true);
    expect(runScopedMw('POST', `/api/projects/${projectId}/design/packages`).calledNext).toBe(false);
    expect(runScopedMw('GET', `/api/projects/other-unrelated-repo/design/boards`).calledNext).toBe(false);
    expect(
      projectKeyAllowsRequest(
        { method: 'POST', path: `/api/projects/${projectId}/design/packages`, query: {} } as never,
        plainProjectKey,
        mockState,
      ),
    ).toBe(false);
    expect(
      projectKeyAllowsRequest(
        { method: 'POST', path: `/api/projects/${projectId}/design/packages`, query: {} } as never,
        publishKey,
        mockState,
      ),
    ).toBe(true);

    // 6. Round-2 regressions: starter frame CJK slug normalization, colon/slash requestId hashing, retry after transient promoteBrief error, and concurrent createShare CAS replay
    const promotedPayloads: Array<{ requestId: string; designKey: string }> = [];
    let shouldFailFirstPromotion = true;
    const flakyPromotionService = new DesignBoardService(new InMemoryBoardRevisionStore(), {
      promoteBrief: async (proj, act, payload) => {
        expect(payload.requestId).toMatch(/^[A-Za-z0-9_.-]+$/);
        expect(payload.designKey).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/);
        if (shouldFailFirstPromotion) {
          shouldFailFirstPromotion = false;
          throw new Error('transient workspace store outage');
        }
        promotedPayloads.push({ requestId: payload.requestId, designKey: payload.designKey });
        return workspaceService.promoteBoardFrameBrief(proj, act, payload);
      },
    });
    const starterCreated = await flakyPromotionService.create(projectId, writerActor, {
      title: '默认双画框升级测试',
      frames: [
        { code: '方案 A', title: '默认方案甲', html: '<main>甲</main>', width: 375, height: 812 },
        { code: '方案 B', title: '默认方案乙', html: '<main>乙</main>', width: 375, height: 812 },
      ],
    });
    const complexReqId = 'req:promote/starter-a#1';
    await expect(
      flakyPromotionService.decideFrame(projectId, writerActor, starterCreated.board.id, '方案 A', {
        action: 'promote-requirement',
        requestId: complexReqId,
      }),
    ).rejects.toThrow('transient workspace store outage');
    expect(promotedPayloads).toHaveLength(0);

    // Retry with same requestId replays receipt AND retries unfinished promoteBrief
    const retriedPromotion = await flakyPromotionService.decideFrame(
      projectId,
      writerActor,
      starterCreated.board.id,
      '方案 A',
      {
        action: 'promote-requirement',
        requestId: complexReqId,
      },
    );
    expect(retriedPromotion.reused).toBe(true);
    expect(promotedPayloads).toHaveLength(1);
    expect(promotedPayloads[0].designKey).toBe(`design-board/${starterCreated.board.id.toLowerCase()}-a`);

    // Concurrent createShare where second caller loses first CAS append and replays winner receipt
    const baseStore = new InMemoryBoardRevisionStore();
    let interceptOnce = true;
    let concurrentService!: DesignBoardService;
    let nestedResultPromise: ReturnType<DesignBoardService['createShare']> | undefined;
    const racingStore = {
      read: (proj: string, after: number) => baseStore.read(proj, after),
      append: async (commit: Parameters<InMemoryBoardRevisionStore['append']>[0]) => {
        if (interceptOnce && commit.request.result.type === 'board.share.create') {
          interceptOnce = false;
          // Simulate another concurrent caller with the exact same requestId winning the commit first
          nestedResultPromise = concurrentService.createShare(projectId, writerActor, commit.request.result.boardId, {
            requestId: 'concurrent-share-req',
            expiresInHours: 12,
          });
          await nestedResultPromise;
          return false; // Outer caller loses CAS on attempt 0 and must replay on attempt 1
        }
        return baseStore.append(commit);
      },
    };
    concurrentService = new DesignBoardService(racingStore);
    const raceBoard = await concurrentService.create(projectId, writerActor, {
      title: '并发分享回放校验',
      frames: [{ code: '1a', title: '主画面', html: '<main>并发校验</main>' }],
    });
    const loserReplay = await concurrentService.createShare(projectId, writerActor, raceBoard.board.id, {
      requestId: 'concurrent-share-req',
      expiresInHours: 12,
    });
    const winnerResult = await nestedResultPromise!;
    expect(winnerResult.reused).toBe(false);
    expect(loserReplay.reused).toBe(true);
    expect(loserReplay.token).toBe(winnerResult.token);
    expect(loserReplay.share.id).toBe(winnerResult.share.id);
    const resolvedPublic = await concurrentService.resolvePublicShare(loserReplay.token, [projectId]);
    expect(resolvedPublic.board.id).toBe(raceBoard.board.id);

    // 7. Round-3 regressions: duplicate ZIP filenames preserve distinct HTML, >120KB deflate ZIP decompresses without deadlock, >3600px board snapshot scales without clipping, frame-scoped exports exclude unrelated frames/notes/edges, and expired shares free MAX_BOARD_SHARES quota
    const dupZipBoard = await concurrentService.create(projectId, writerActor, {
      title: '同名画框与单帧导出隔离校验',
      frames: [
        { code: '1a', title: '甲方案', file: 'index.html', html: '<style>:root{--alpha-color:#112233;}</style><main>ALPHA_UNIQUE_BODY</main>', x: 40, y: 200, width: 480, height: 640 },
        { code: '1b', title: '乙方案', file: 'index.html', html: '<style>:root{--beta-color:#445566;}</style><main>BETA_UNIQUE_BODY</main>', x: 560, y: 200, width: 480, height: 640 },
      ],
      notes: [
        { id: 'note-alpha', title: '甲说明', definition: '仅关联甲方案', linkedFrameId: '', x: 40, y: 20, width: 480, height: 140 },
        { id: 'note-beta', title: '乙说明', definition: '仅关联乙方案', linkedFrameId: '', x: 560, y: 20, width: 480, height: 140 },
      ],
    });
    const createdFrames = dupZipBoard.board.frames;
    const withLinkedNotes = await concurrentService.update(projectId, writerActor, dupZipBoard.board.id, {
      expectedRevision: dupZipBoard.board.revision,
      notes: [
        { id: 'note-alpha', title: '甲说明', definition: '仅关联甲方案', linkedFrameId: createdFrames[0].id, x: 40, y: 20, width: 480, height: 140 },
        { id: 'note-beta', title: '乙说明', definition: '仅关联乙方案', linkedFrameId: createdFrames[1].id, x: 560, y: 20, width: 480, height: 140 },
      ],
      edges: [{ id: 'edge-ab', fromNode: createdFrames[0].id, toNode: createdFrames[1].id, label: '跳转' }],
    });
    const dupZipBytes = buildBoardZipBytes(withLinkedNotes.board);
    const reimportedDup = await parseBoardZipBytes(dupZipBytes);
    expect(reimportedDup.frames).toHaveLength(2);
    expect(reimportedDup.frames[0].html).toContain('ALPHA_UNIQUE_BODY');
    expect(reimportedDup.frames[1].html).toContain('BETA_UNIQUE_BODY');

    // Frame-scoped canvas, tokens, and zip exports strictly exclude other frames, notes, and cross-frame edges
    const scopedCanvasExport = await concurrentService.exportBoard(projectId, writerActor, dupZipBoard.board.id, 'canvas', '1a');
    expect(scopedCanvasExport.content).toContain('甲说明');
    expect(scopedCanvasExport.content).not.toContain('乙说明');
    expect(scopedCanvasExport.content).not.toContain('edge-ab');

    const scopedTokensExport = await concurrentService.exportBoard(projectId, writerActor, dupZipBoard.board.id, 'tokens', '1a');
    expect(scopedTokensExport.content).toContain('#112233');
    expect(scopedTokensExport.content).not.toContain('#445566');

    const scopedZipExport = await concurrentService.exportBoard(projectId, writerActor, dupZipBoard.board.id, 'zip', '1a');
    const parsedScopedZip = await parseBoardZipBytes(new Uint8Array(scopedZipExport.bytes!));
    expect(parsedScopedZip.frames).toHaveLength(1);
    expect(parsedScopedZip.notes ?? []).toHaveLength(1);
    expect(parsedScopedZip.notes?.[0].definition).toBe('仅关联甲方案');
    expect(parsedScopedZip.edges ?? []).toHaveLength(0);

    // >120KB Deflate-compressed ZIP entry parses without stream backpressure deadlock
    const largeHtml = `<!doctype html><html><body>${'<section>LARGE_DEFLATE_BLOCK_0123456789</section>\n'.repeat(3200)}</body></html>`;
    const rawLargeBytes = Buffer.from(largeHtml, 'utf8');
    expect(rawLargeBytes.length).toBeGreaterThan(120 * 1024);
    const compressedLarge = deflateRawSync(rawLargeBytes);
    const entryName = Buffer.from('frames/large.html', 'utf8');
    const crc = crc32(rawLargeBytes);
    const localHeader = Buffer.alloc(30 + entryName.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8); // method 8 = Deflate
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedLarge.length, 18);
    localHeader.writeUInt32LE(rawLargeBytes.length, 22);
    localHeader.writeUInt16LE(entryName.length, 26);
    entryName.copy(localHeader, 30);
    const centralHeader = Buffer.alloc(46 + entryName.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedLarge.length, 20);
    centralHeader.writeUInt32LE(rawLargeBytes.length, 24);
    centralHeader.writeUInt16LE(entryName.length, 28);
    centralHeader.writeUInt32LE(0, 42);
    entryName.copy(centralHeader, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralHeader.length, 12);
    eocd.writeUInt32LE(localHeader.length + compressedLarge.length, 16);
    const deflatedZip = Buffer.concat([localHeader, compressedLarge, centralHeader, eocd]);
    const parsedLarge = await parseBoardZipBytes(new Uint8Array(deflatedZip));
    expect(parsedLarge.frames).toHaveLength(1);
    expect(parsedLarge.frames[0].html.length).toBe(largeHtml.length);

    // Oversized >3600px 10-frame board snapshot scales down proportionally to fit 3600px without clipping frame 10
    const wideBoard: DesignBoardEntry = {
      ...withLinkedNotes.board,
      frames: Array.from({ length: 10 }, (_, idx) => ({
        id: `wf-${idx + 1}`,
        code: `1${String.fromCharCode(97 + idx)}`,
        title: `宽画板第${idx + 1}屏`,
        file: `wf-${idx + 1}.html`,
        x: 40 + idx * 510,
        y: 80,
        width: 480,
        height: 640,
        html: `<main>FRAME_${idx + 1}</main>`,
      })),
    };
    const renderedWide = renderBoardReviewDocumentHtml(wideBoard, { background: 'dots' });
    expect(renderedWide.width).toBe(3600);
    expect(renderedWide.html).toContain('transform:scale(');
    expect(renderedWide.html).toContain('FRAME_10');

    // Expired shares do not permanently exhaust MAX_BOARD_SHARES (30)
    let clockMs = Date.parse('2026-12-15T00:00:00.000Z');
    const expiryService = new DesignBoardService(new InMemoryBoardRevisionStore(), {
      now: () => new Date(clockMs),
    });
    const expiryBoard = await expiryService.create(projectId, writerActor, {
      title: '过期分享配额释放校验',
      frames: [{ code: '1a', title: '主画面', html: '<main>配额校验</main>' }],
    });
    for (let i = 0; i < 30; i++) {
      await expiryService.createShare(projectId, writerActor, expiryBoard.board.id, { expiresInHours: 1 });
    }
    await expect(
      expiryService.createShare(projectId, writerActor, expiryBoard.board.id, { expiresInHours: 1 }),
    ).rejects.toMatchObject({ status: 422, code: 'board_too_many_shares' });
    // Advance clock past 1 hour so the 30 shares expire -> creating a new share now succeeds
    clockMs += 2 * 3600 * 1000;
    const afterExpiry = await expiryService.createShare(projectId, writerActor, expiryBoard.board.id, {
      expiresInHours: 24,
    });
    expect(afterExpiry.token).toMatch(/^[a-f0-9]{32}$/);

    // 8. Round-4 regressions: canvas import enforces secret & limit validation, bundle upsert preserves matching frame codes with distinct IDs, and oversized >2MiB deflated ZIP entry is rejected with 413
    await expect(
      expiryService.update(projectId, writerActor, expiryBoard.board.id, {
        expectedRevision: (await expiryService.get(projectId, writerActor, expiryBoard.board.id)).revision,
        canvas: {
          nodes: [
            {
              id: 'secret-note',
              type: 'text',
              text: '泄露密钥 AI_ACCESS_KEY=secret_leak_value_123456',
              x: 0,
              y: 0,
              width: 300,
              height: 120,
            },
          ],
          edges: [],
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'board_secret_rejected' });

    const targetDefaultBoard = await expiryService.create(projectId, writerActor, {
      title: '目标默认画板',
      frames: [{ id: 'brd-target-a', code: '方案 A', title: '既有甲方案', html: '<main>EXISTING_TARGET_A</main>' }],
    });
    const otherDefaultBoard = await expiryService.create(projectId, writerActor, {
      title: '外部导入画板',
      frames: [{ id: 'brd-other-a', code: '方案 A', title: '外部甲方案', html: '<main>IMPORTED_OTHER_A</main>' }],
    });
    const otherDcHtml = toPortableDcHtml(otherDefaultBoard.board);
    const mergedBundle = await expiryService.upsertFrame(projectId, writerActor, targetDefaultBoard.board.id, {
      dcHtml: otherDcHtml,
    });
    expect(mergedBundle.board.frames).toHaveLength(2);
    expect(mergedBundle.board.frames[0].html).toContain('EXISTING_TARGET_A');
    expect(mergedBundle.board.frames[1].code).toBe('方案 A-2');
    expect(mergedBundle.board.frames[1].html).toContain('IMPORTED_OTHER_A');

    // Oversized >2MiB uncompressed deflate entry inside tiny compressed ZIP rejected with 413
    const bombRaw = Buffer.alloc(2.5 * 1024 * 1024, 0x41);
    const bombComp = deflateRawSync(bombRaw);
    expect(bombComp.length).toBeLessThan(16 * 1024);
    const bombName = Buffer.from('frames/bomb.html', 'utf8');
    const bombCrc = crc32(bombRaw);
    const bombLocal = Buffer.alloc(30 + bombName.length);
    bombLocal.writeUInt32LE(0x04034b50, 0);
    bombLocal.writeUInt16LE(20, 4);
    bombLocal.writeUInt16LE(0x0800, 6);
    bombLocal.writeUInt16LE(8, 8);
    bombLocal.writeUInt32LE(bombCrc, 14);
    bombLocal.writeUInt32LE(bombComp.length, 18);
    bombLocal.writeUInt32LE(0, 22); // Spoofed 0 header hint to test streaming byte counter enforcement
    bombLocal.writeUInt16LE(bombName.length, 26);
    bombName.copy(bombLocal, 30);
    const bombCentral = Buffer.alloc(46 + bombName.length);
    bombCentral.writeUInt32LE(0x02014b50, 0);
    bombCentral.writeUInt16LE(20, 4);
    bombCentral.writeUInt16LE(20, 6);
    bombCentral.writeUInt16LE(0x0800, 8);
    bombCentral.writeUInt16LE(8, 10);
    bombCentral.writeUInt32LE(bombCrc, 16);
    bombCentral.writeUInt32LE(bombComp.length, 20);
    bombCentral.writeUInt32LE(0, 24); // Spoofed 0 central directory hint
    bombCentral.writeUInt16LE(bombName.length, 28);
    bombCentral.writeUInt32LE(0, 42);
    bombName.copy(bombCentral, 46);
    const bombEocd = Buffer.alloc(22);
    bombEocd.writeUInt32LE(0x06054b50, 0);
    bombEocd.writeUInt16LE(1, 8);
    bombEocd.writeUInt16LE(1, 10);
    bombEocd.writeUInt32LE(bombCentral.length, 12);
    bombEocd.writeUInt32LE(bombLocal.length + bombComp.length, 16);
    const bombZip = Buffer.concat([bombLocal, bombComp, bombCentral, bombEocd]);
    await expect(
      expiryService.create(projectId, writerActor, {
        title: '压缩炸弹拦截校验',
        zipBase64: bombZip.toString('base64'),
      }),
    ).rejects.toMatchObject({ status: 413, code: 'board_zip_too_large' });

    // 9. Round-5 regressions: /b/:token redacts in normalizedDesignPath, >4MiB multi-frame PUT succeeds via router, canvas sanitization remaps dotted IDs across notes/edges/winner, and bundle upsert remaps generic frame-1-1a IDs + 32-char colliding codes
    expect(normalizedDesignPath('/b/0123456789abcdef0123456789abcdef?frame=1a')).toBe('/b/:token');
    expect(normalizedDesignPath('/_cds/b/0123456789abcdef0123456789abcdef')).toBe('/b/:token');

    // Router PUT /boards/:boardId accepts >4MiB aggregate board snapshots (e.g. nine 490KiB frames)
    const heavyBoardCreated = await boardService.create(projectId, writerActor, {
      title: '九帧大体积保存测试',
      frames: Array.from({ length: 9 }, (_, idx) => ({
        id: `hf-${idx + 1}`,
        code: `1${String.fromCharCode(97 + idx)}`,
        title: `大画面 ${idx + 1}`,
        html: `<!doctype html><html><body>${'H'.repeat(490 * 1024)}</body></html>`,
      })),
    });
    const heavyPutRes = await fetch(`${api}/boards/${heavyBoardCreated.board.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...heavyBoardCreated.board, title: '九帧大体积保存成功' }),
    });
    expect(heavyPutRes.status).toBe(200);

    // Canvas import with dotted node IDs preserves linkedFrameId, edges, and winnerFrameId after ID sanitization
    const dottedCanvasBoard = await expiryService.create(projectId, writerActor, {
      title: '带点节点 ID 拓扑重映射校验',
      frames: [
        { id: 'frame.alpha.1', code: '1a', title: '甲', html: '<main>A</main>' },
        { id: 'frame.beta.2', code: '1b', title: '乙', html: '<main>B</main>' },
      ],
      canvas: {
        nodes: [
          {
            id: 'frame.alpha.1',
            type: 'file',
            file: 'frames/a.html',
            label: '甲',
            x: 20,
            y: 180,
            width: 400,
            height: 500,
            x_cds: { boardId: 'BRD-DOTS', code: '1a', sandbox: 'allow-scripts', winner: true },
          },
          {
            id: 'frame.beta.2',
            type: 'file',
            file: 'frames/b.html',
            label: '乙',
            x: 460,
            y: 180,
            width: 400,
            height: 500,
            x_cds: { boardId: 'BRD-DOTS', code: '1b', sandbox: 'allow-scripts' },
          },
          {
            id: 'note.alpha.doc',
            type: 'text',
            text: '### 甲便签\n- **定义**：校验带点 ID 重映射',
            x: 20,
            y: 20,
            width: 400,
            height: 140,
            x_cds: { linkedFrameId: 'frame.alpha.1' },
          },
        ],
        edges: [{ id: 'edge.1', fromNode: 'frame.alpha.1', toNode: 'frame.beta.2', label: '连线' }],
      },
    });
    const cleanAlphaId = dottedCanvasBoard.board.frames[0].id;
    const cleanBetaId = dottedCanvasBoard.board.frames[1].id;
    expect(dottedCanvasBoard.board.winnerFrameId).toBe(cleanAlphaId);
    expect(dottedCanvasBoard.board.notes?.[0].linkedFrameId).toBe(cleanAlphaId);
    expect(dottedCanvasBoard.board.edges?.[0].fromNode).toBe(cleanAlphaId);
    expect(dottedCanvasBoard.board.edges?.[0].toNode).toBe(cleanBetaId);

    // Server bundle upsert with colliding generic IDs (frame-1-1a) and 32-char colliding codes appends remapped copies without overwriting
    const maxLenCode = 'c'.repeat(32);
    const baseGeneric = await expiryService.create(projectId, writerActor, {
      title: '通用ID基线画板',
      frames: [{ id: 'frame-1-1a', code: maxLenCode, title: '原画面', html: '<main>ORIG_GENERIC</main>' }],
      notes: [{ id: 'note-1', title: '原便签', definition: '保留原便签', linkedFrameId: 'frame-1-1a', x: 0, y: 0, width: 300, height: 120 }],
    });
    const incomingGeneric = await expiryService.create(projectId, writerActor, {
      title: '外部同ID画板',
      frames: [{ id: 'frame-1-1a', code: maxLenCode, title: '新画面', html: '<main>NEW_GENERIC</main>' }],
      notes: [{ id: 'note-1', title: '新便签', definition: '关联新画面', linkedFrameId: 'frame-1-1a', x: 0, y: 0, width: 300, height: 120 }],
      edges: [{ id: 'e-self', fromNode: 'note-1', toNode: 'frame-1-1a' }],
    });
    const upsertedGeneric = await expiryService.upsertFrame(projectId, writerActor, baseGeneric.board.id, {
      dcHtml: toPortableDcHtml(incomingGeneric.board),
    });
    expect(upsertedGeneric.board.frames).toHaveLength(2);
    expect(upsertedGeneric.board.frames[0].html).toContain('ORIG_GENERIC');
    expect(upsertedGeneric.board.frames[1].html).toContain('NEW_GENERIC');
    expect(upsertedGeneric.board.frames[1].id).not.toBe(upsertedGeneric.board.frames[0].id);
    expect(upsertedGeneric.board.frames[1].code).not.toBe(upsertedGeneric.board.frames[0].code);
    expect(upsertedGeneric.board.frames[1].code.length).toBeLessThanOrEqual(32);
    expect(upsertedGeneric.board.notes).toHaveLength(2);
    expect(upsertedGeneric.board.notes?.[1].linkedFrameId).toBe(upsertedGeneric.board.frames[1].id);
    expect(upsertedGeneric.board.edges?.[0].fromNode).toBe(upsertedGeneric.board.notes?.[1].id);
    expect(upsertedGeneric.board.edges?.[0].toNode).toBe(upsertedGeneric.board.frames[1].id);

    // 10. Round-6 regressions: concurrent cds_board_put_note MCP calls retry via expectedRevision without lost updates, and same-board .dc.html/.zip round-trip re-import updates frames & notes in place (even at 40-frame capacity)
    const mcpRaceBoard = await boardService.create(projectId, writerActor, {
      title: 'MCP 并发便签写入校验',
      frames: [
        { id: 'mcp-f1', code: '1a', title: '甲', html: '<main>MCP_A</main>' },
        { id: 'mcp-f2', code: '1b', title: '乙', html: '<main>MCP_B</main>' },
      ],
    });
    const [mcpNoteResA, mcpNoteResB, mcpNoteResC] = await Promise.all([
      fetch(`${api}/boards-mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'race-a',
          method: 'tools/call',
          params: {
            name: 'cds_board_put_note',
            arguments: {
              boardId: mcpRaceBoard.board.id,
              note: { title: '甲说明', definition: '并发写入甲', linkedFrameId: '1a' },
              edge: { fromFrameCode: '1a', toFrameCode: '1b', label: '并发演进' },
            },
          },
        }),
      }),
      fetch(`${api}/boards-mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'race-b',
          method: 'tools/call',
          params: {
            name: 'cds_board_put_note',
            arguments: {
              boardId: mcpRaceBoard.board.id,
              note: { title: '乙说明', definition: '并发写入乙', linkedFrameId: '1b' },
            },
          },
        }),
      }),
      fetch(`${api}/boards-mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'race-c',
          method: 'tools/call',
          params: {
            name: 'cds_board_put_note',
            arguments: {
              boardId: mcpRaceBoard.board.id,
              note: { title: '独立总览便签', definition: '无关联独立便签' },
            },
          },
        }),
      }),
    ]);
    for (const res of [mcpNoteResA, mcpNoteResB, mcpNoteResC]) {
      expect(res.status).toBe(200);
      const rpcJson = (await res.json()) as { result?: { isError?: boolean } };
      expect(rpcJson.result?.isError).toBe(false);
    }
    const afterMcpRace = await boardService.get(projectId, writerActor, mcpRaceBoard.board.id);
    expect(afterMcpRace.notes).toHaveLength(3);
    expect(afterMcpRace.notes?.map(n => n.title).sort()).toEqual(['乙说明', '独立总览便签', '甲说明']);
    expect(afterMcpRace.edges).toHaveLength(1);
    expect(afterMcpRace.edges?.[0].label).toBe('并发演进');
    const updateNote = async (expectedRevision?: number) => {
      const result = await fetch(`${api}/boards-mcp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 'note-revision', method: 'tools/call',
          params: { name: 'cds_board_put_note', arguments: {
            boardId: mcpRaceBoard.board.id, expectedRevision, note: { title: '甲修订', linkedFrameId: '1a' },
            edge: { fromFrameCode: '1a', toFrameCode: '1b', label: '合并修改' },
          } },
        }),
      });
      return (await result.json()).result;
    };
    expect((await updateNote()).content[0].text).toContain('board_revision_required');
    expect((await updateNote(afterMcpRace.revision)).isError).toBe(false);
    expect((await updateNote(afterMcpRace.revision)).content[0].text).toContain('board_revision_conflict');
    const reread = await boardService.get(projectId, writerActor, mcpRaceBoard.board.id);
    expect(reread.notes).toHaveLength(3);
    expect(reread.notes?.find(n => n.title === '甲修订')?.definition).toBe('并发写入甲');
    expect(reread.edges?.[0].label).toBe('合并修改');

    // Same-board round-trip re-import via .dc.html and .zip updates matching frames/notes in place without duplicating (even at 40-frame cap)
    const full40Created = await expiryService.create(projectId, writerActor, {
      title: '四十帧满载往返同步画板',
      frames: Array.from({ length: 40 }, (_, idx) => ({
        id: `rt-f-${idx + 1}`,
        code: `f${idx + 1}`,
        title: `画面 ${idx + 1}`,
        html: `<main>ORIG_RT_${idx + 1}</main>`,
      })),
      notes: [
        {
          id: 'rt-note-1',
          title: '首帧便签',
          definition: '初始定义',
          linkedFrameId: 'rt-f-1',
          x: 32,
          y: 20,
          width: 360,
          height: 140,
        },
      ],
    });
    const editedForDc: DesignBoardEntry = {
      ...full40Created.board,
      frames: full40Created.board.frames.map((f, idx) =>
        idx === 0 ? { ...f, title: '画面 1 已离线修订', html: '<main>UPDATED_VIA_DCHTML_1</main>' } : f,
      ),
      notes: [{ ...full40Created.board.notes![0], definition: '离线便携文件修订后的定义' }],
    };
    const sameBoardDcHtml = toPortableDcHtml(editedForDc);
    expect(parsePortableDcHtml(sameBoardDcHtml).sourceBoardId).toBe(full40Created.board.id);
    const reimportedDc = await expiryService.upsertFrame(projectId, writerActor, full40Created.board.id, {
      dcHtml: sameBoardDcHtml,
    });
    expect(reimportedDc.board.frames).toHaveLength(40);
    expect(reimportedDc.board.frames[0].title).toBe('画面 1 已离线修订');
    expect(reimportedDc.board.frames[0].html).toContain('UPDATED_VIA_DCHTML_1');
    expect(reimportedDc.board.notes).toHaveLength(1);
    expect(reimportedDc.board.notes?.[0].definition).toBe('离线便携文件修订后的定义');

    const editedForZip: DesignBoardEntry = {
      ...reimportedDc.board,
      frames: reimportedDc.board.frames.map((f, idx) =>
        idx === 39 ? { ...f, title: '画面 40 ZIP 同步', html: '<main>UPDATED_VIA_ZIP_40</main>' } : f,
      ),
    };
    const sameBoardZipBytes = buildBoardZipBytes(editedForZip);
    expect((await parseBoardZipBytes(sameBoardZipBytes)).sourceBoardId).toBe(full40Created.board.id);
    const reimportedZip = await expiryService.upsertFrame(projectId, writerActor, full40Created.board.id, {
      zipBase64: Buffer.from(sameBoardZipBytes).toString('base64'),
    });
    expect(reimportedZip.board.frames).toHaveLength(40);
    expect(reimportedZip.board.frames[39].title).toBe('画面 40 ZIP 同步');
    expect(reimportedZip.board.frames[39].html).toContain('UPDATED_VIA_ZIP_40');
    // Unedited fragment frames (e.g. frame 2) preserve their original fragment HTML source instead of wrapped srcDoc
    expect(reimportedZip.board.frames[1].html).toBe('<main>ORIG_RT_2</main>');
    expect(reimportedZip.board.notes).toHaveLength(1);

    // 11. Round-7 regressions: >12MiB aggregate board snapshot rejected with 413 before 16MiB BSON cap, canvas-less mixed ZIP not misidentified as same board, code rename + reuse does not overwrite renamed frame, clearing optional fields/template/winner survives round-trip, and unedited template-only frames keep html undefined
    const round7Board = await expiryService.create(projectId, writerActor, {
      title: '同源重导入可选字段清空与改名复用校验',
      frames: [
        { id: 'r7-tpl', code: '1a', title: '模板画面', template: 'cds-tree' },
        { id: 'r7-frag', code: '1b', title: '片段画面', html: '<main>R7_FRAGMENT</main>', template: 'cds-lanes' },
      ],
      notes: [
        {
          id: 'r7-note',
          title: '待清空可选字段便签',
          definition: '保留定义',
          tradeoff: '即将清空的代价',
          linkedFrameId: 'r7-tpl',
          x: 32,
          y: 20,
          width: 360,
          height: 140,
        },
      ],
      edges: [{ id: 'r7-edge', fromNode: 'r7-tpl', toNode: 'r7-frag', label: '即将清空的连线标签' }],
    });
    await expiryService.decideFrame(projectId, writerActor, round7Board.board.id, '1a', {
      action: 'select-winner',
      winner: true,
    });
    const beforeClear = await expiryService.get(projectId, writerActor, round7Board.board.id);
    expect(beforeClear.winnerFrameId).toBe('r7-tpl');
    expect(beforeClear.frames[0].html).toBeUndefined();

    // Offline edit: rename r7-tpl code 1a -> 1x, add brand-new frame reusing freed code 1a, clear template on r7-frag, clear note.tradeoff & unlink note, clear edge.label, and unset winnerFrameId
    const offlineEdited: DesignBoardEntry = {
      ...beforeClear,
      winnerFrameId: undefined,
      frames: [
        { ...beforeClear.frames[0], code: '1x', title: '模板画面已改代号' },
        { ...beforeClear.frames[1], template: undefined },
        {
          id: 'r7-brand-new',
          code: '1a',
          title: '复用原 1a 代号的新画面',
          file: 'new-1a.html',
          x: 1120,
          y: 204,
          width: 480,
          height: 400,
          html: '<main>BRAND_NEW_REUSING_1A</main>',
        },
      ],
      notes: [
        {
          ...beforeClear.notes![0],
          tradeoff: undefined,
          linkedFrameId: undefined,
        },
      ],
      edges: [{ id: 'r7-edge', fromNode: 'r7-tpl', toNode: 'r7-frag' }],
    };
    const r7Zip = buildBoardZipBytes(offlineEdited);
    const afterR7Zip = await expiryService.upsertFrame(projectId, writerActor, round7Board.board.id, {
      zipBase64: Buffer.from(r7Zip).toString('base64'),
    });
    expect(afterR7Zip.board.frames).toHaveLength(3);
    expect(afterR7Zip.board.frames[0].id).toBe('r7-tpl');
    expect(afterR7Zip.board.frames[0].code).toBe('1x');
    expect(afterR7Zip.board.frames[0].title).toBe('模板画面已改代号');
    // Unedited template-only frame keeps html undefined and template cds-tree
    expect(afterR7Zip.board.frames[0].html).toBeUndefined();
    expect(afterR7Zip.board.frames[0].template).toBe('cds-tree');
    // Cleared template on r7-frag stays cleared
    expect(afterR7Zip.board.frames[1].template).toBeUndefined();
    // Newly added frame reusing freed code 1a is appended without overwriting r7-tpl
    expect(afterR7Zip.board.frames[2].code).toBe('1a');
    expect(afterR7Zip.board.frames[2].html).toContain('BRAND_NEW_REUSING_1A');
    // Cleared note.tradeoff, unlinked linkedFrameId, cleared edge.label, and unset winnerFrameId all persist
    expect(afterR7Zip.board.winnerFrameId).toBeUndefined();
    expect(afterR7Zip.board.notes?.[0].tradeoff).toBeUndefined();
    expect(afterR7Zip.board.notes?.[0].linkedFrameId).toBeUndefined();
    expect(afterR7Zip.board.edges?.[0].label).toBeUndefined();

    // Canvas-less ZIP containing README/dc.html from round7Board plus an unrelated plain HTML file is NOT treated as same-board reimport
    const mixedFiles: Array<[string, Buffer]> = [
      ['README.md', Buffer.from(`# ${round7Board.board.id} · 混合无清单包\n`, 'utf8')],
      ['exported.dc.html', Buffer.from(toPortableDcHtml(afterR7Zip.board), 'utf8')],
      ['extra.html', Buffer.from('<!doctype html><html><title>独立页面</title><body>EXTRA_PLAIN</body></html>', 'utf8')],
    ];
    const mixedLocal: Buffer[] = [];
    const mixedCentral: Buffer[] = [];
    let mixedOffset = 0;
    for (const [name, data] of mixedFiles) {
      const nb = Buffer.from(name, 'utf8');
      const c = crc32(data);
      const loc = Buffer.alloc(30 + nb.length);
      loc.writeUInt32LE(0x04034b50, 0);
      loc.writeUInt16LE(20, 4);
      loc.writeUInt16LE(0x0800, 6);
      loc.writeUInt16LE(0, 8);
      loc.writeUInt32LE(c, 14);
      loc.writeUInt32LE(data.length, 18);
      loc.writeUInt32LE(data.length, 22);
      loc.writeUInt16LE(nb.length, 26);
      nb.copy(loc, 30);
      const cen = Buffer.alloc(46 + nb.length);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE(20, 4);
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(0, 10);
      cen.writeUInt32LE(c, 16);
      cen.writeUInt32LE(data.length, 20);
      cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(nb.length, 28);
      cen.writeUInt32LE(mixedOffset, 42);
      nb.copy(cen, 46);
      mixedLocal.push(loc, data);
      mixedCentral.push(cen);
      mixedOffset += loc.length + data.length;
    }
    const mixedCentralSize = mixedCentral.reduce((s, b) => s + b.length, 0);
    const mixedEocd = Buffer.alloc(22);
    mixedEocd.writeUInt32LE(0x06054b50, 0);
    mixedEocd.writeUInt16LE(mixedFiles.length, 8);
    mixedEocd.writeUInt16LE(mixedFiles.length, 10);
    mixedEocd.writeUInt32LE(mixedCentralSize, 12);
    mixedEocd.writeUInt32LE(mixedOffset, 16);
    const mixedZipBytes = new Uint8Array(Buffer.concat([...mixedLocal, ...mixedCentral, mixedEocd]));
    const parsedMixedZip = await parseBoardZipBytes(mixedZipBytes);
    expect(parsedMixedZip.sourceBoardId).toBeUndefined();

    // Aggregate board snapshot exceeding 12 MiB cap is rejected with 413 board_total_size_exceeded before reaching 16 MiB BSON limit
    const capBoard = await expiryService.create(projectId, writerActor, {
      title: '单文档聚合体积上限校验',
      frames: Array.from({ length: 25 }, (_, idx) => ({
        id: `cap-${idx + 1}`,
        code: `c${idx + 1}`,
        title: `接近上限帧 ${idx + 1}`,
        html: `<!doctype html><html><body>${'M'.repeat(490 * 1024)}</body></html>`,
      })),
    });
    await expect(
      expiryService.upsertFrame(projectId, writerActor, capBoard.board.id, {
        code: 'c26',
        title: '超出12MiB阈值帧',
        html: `<!doctype html><html><body>${'M'.repeat(490 * 1024)}</body></html>`,
      }),
    ).rejects.toMatchObject({ status: 413, code: 'board_total_size_exceeded' });

    // 12. Round-8 regressions: ZIP with missing frame HTML file or omitted x_cds.template key preserves stored HTML and template without wiping them
    const legacyZipBoard = await expiryService.create(projectId, writerActor, {
      title: '缺省模板字段与缺失HTML文件保真校验',
      frames: [
        { id: 'lz-tpl', code: '1a', title: '既有模板画面', file: 'tpl.html', template: 'cds-tree' },
        { id: 'lz-html', code: '1b', title: '既有源码画面', file: 'custom.html', html: '<main>KEEP_STORED_HTML</main>' },
      ],
    });
    const canvasWithoutTemplateOrHtmlFile = JSON.stringify({
      nodes: [
        {
          id: 'lz-tpl',
          type: 'file',
          file: 'frames/tpl.html',
          label: '1a · 既有模板画面（旧版无 template 字段）',
          x: 40,
          y: 120,
          width: 480,
          height: 400,
          x_cds: { boardId: legacyZipBoard.board.id, code: '1a', sandbox: 'allow-scripts' },
        },
        {
          id: 'lz-html',
          type: 'file',
          file: 'frames/missing-file.html',
          label: '1b · 既有源码画面（ZIP 未附带 HTML 文件）',
          x: 560,
          y: 120,
          width: 480,
          height: 400,
          x_cds: { boardId: legacyZipBoard.board.id, code: '1b', sandbox: 'allow-scripts' },
        },
      ],
      edges: [],
    });
    const canvasNameBytes = Buffer.from('board.canvas', 'utf8');
    const canvasDataBytes = Buffer.from(canvasWithoutTemplateOrHtmlFile, 'utf8');
    const canvasCrc = crc32(canvasDataBytes);
    const canvasLoc = Buffer.alloc(30 + canvasNameBytes.length);
    canvasLoc.writeUInt32LE(0x04034b50, 0);
    canvasLoc.writeUInt16LE(20, 4);
    canvasLoc.writeUInt16LE(0x0800, 6);
    canvasLoc.writeUInt16LE(0, 8);
    canvasLoc.writeUInt32LE(canvasCrc, 14);
    canvasLoc.writeUInt32LE(canvasDataBytes.length, 18);
    canvasLoc.writeUInt32LE(canvasDataBytes.length, 22);
    canvasLoc.writeUInt16LE(canvasNameBytes.length, 26);
    canvasNameBytes.copy(canvasLoc, 30);
    const canvasCen = Buffer.alloc(46 + canvasNameBytes.length);
    canvasCen.writeUInt32LE(0x02014b50, 0);
    canvasCen.writeUInt16LE(20, 4);
    canvasCen.writeUInt16LE(20, 6);
    canvasCen.writeUInt16LE(0x0800, 8);
    canvasCen.writeUInt16LE(0, 10);
    canvasCen.writeUInt32LE(canvasCrc, 16);
    canvasCen.writeUInt32LE(canvasDataBytes.length, 20);
    canvasCen.writeUInt32LE(canvasDataBytes.length, 24);
    canvasCen.writeUInt16LE(canvasNameBytes.length, 28);
    canvasCen.writeUInt32LE(0, 42);
    canvasNameBytes.copy(canvasCen, 46);
    const canvasEocd = Buffer.alloc(22);
    canvasEocd.writeUInt32LE(0x06054b50, 0);
    canvasEocd.writeUInt16LE(1, 8);
    canvasEocd.writeUInt16LE(1, 10);
    canvasEocd.writeUInt32LE(canvasCen.length, 12);
    canvasEocd.writeUInt32LE(canvasLoc.length + canvasDataBytes.length, 16);
    const legacyZipBuf = Buffer.concat([canvasLoc, canvasDataBytes, canvasCen, canvasEocd]);
    const afterLegacyZip = await expiryService.upsertFrame(projectId, writerActor, legacyZipBoard.board.id, {
      expectedRevision: legacyZipBoard.board.revision,
      zipBase64: legacyZipBuf.toString('base64'),
    });
    expect(afterLegacyZip.board.frames[0].template).toBe('cds-tree');
    expect(afterLegacyZip.board.frames[0].html).toBeUndefined();
    expect(afterLegacyZip.board.frames[1].html).toBe('<main>KEEP_STORED_HTML</main>');

    // 13. Mixed-dimension grid layout avoids column/row overlap, and PNG/PDF rendered review documents include freeform note.text
    const mixedGrid = arrangeBoardFrames(
      [
        { id: 'mg-1', code: '1a', title: '桌面宽屏', file: 'a.html', x: 0, y: 0, width: 760, height: 820 },
        { id: 'mg-2', code: '1b', title: '移动窄屏', file: 'b.html', x: 0, y: 0, width: 375, height: 400 },
        { id: 'mg-3', code: '1c', title: '次排左屏', file: 'c.html', x: 0, y: 0, width: 375, height: 500 },
      ],
      'grid',
    );
    expect(mixedGrid[1].x).toBeGreaterThanOrEqual(mixedGrid[0].x + mixedGrid[0].width + 28);
    expect(mixedGrid[2].y).toBeGreaterThanOrEqual(mixedGrid[0].y + mixedGrid[0].height + 84);

    // 13b. Grid, Row, and Freeform presets produce three unmistakably distinct, zero-overlap 2D distributions
    const fourteenDesktopSeeds: DesignBoardFrame[] = Array.from({ length: 14 }, (_, idx) => ({
      id: `preset-${idx + 1}`,
      code: `${String(idx + 1).padStart(2, '0')}-screen`,
      title: `画面 ${idx + 1}`,
      file: `${idx + 1}.html`,
      x: 0,
      y: 0,
      width: 1280,
      height: 800,
    }));
    const arrangedGrid14 = arrangeBoardFrames(fourteenDesktopSeeds, 'grid');
    const arrangedRow14 = arrangeBoardFrames(fourteenDesktopSeeds, 'row');
    const arrangedFree14 = arrangeBoardFrames(fourteenDesktopSeeds, 'freeform');

    const spanWidth = (list: DesignBoardFrame[]) =>
      Math.max(...list.map(f => f.x + f.width)) - Math.min(...list.map(f => f.x));
    const spanHeight = (list: DesignBoardFrame[]) =>
      Math.max(...list.map(f => f.y + f.height)) - Math.min(...list.map(f => f.y));

    // Row is a strict single horizontal filmstrip
    expect(new Set(arrangedRow14.map(f => f.y)).size).toBe(1);
    expect(spanWidth(arrangedRow14)).toBeGreaterThan(17000);

    // Grid is a strict aligned 3x5 orthogonal matrix
    expect(new Set(arrangedGrid14.map(f => f.x)).size).toBe(3);
    expect(new Set(arrangedGrid14.map(f => f.y)).size).toBe(5);

    // Freeform (适屏铺满) is a strictly orthogonal, sequential widescreen-filling matrix (wider column count than Grid's 3 cols on 16:9, narrower on 9:16 portrait, zero Y stagger, zero scrambled order)
    expect(new Set(arrangedFree14.map(f => f.x)).size).toBe(5);
    expect(new Set(arrangedFree14.map(f => f.y)).size).toBe(3);
    expect(arrangedFree14[0].y).toBe(arrangedFree14[1].y);
    expect(arrangedFree14[1].y).toBe(arrangedFree14[4].y);
    expect(arrangedFree14.map(f => f.code)).toEqual(fourteenDesktopSeeds.map(f => f.code));
    for (let i = 1; i < arrangedFree14.length; i += 1) {
      const prev = arrangedFree14[i - 1]!;
      const cur = arrangedFree14[i]!;
      expect(cur.y > prev.y || (cur.y === prev.y && cur.x > prev.x)).toBe(true);
    }

    // 9:16 portrait viewport adapts to fewer columns (2x7) and explicit `order` overrides scrambled upload order
    const portraitFree14 = arrangeBoardFrames(fourteenDesktopSeeds, 'freeform', false, undefined, 9 / 16);
    expect(new Set(portraitFree14.map(f => f.x)).size).toBe(2);
    const scrambledOrderFrames = arrangeBoardFrames(
      [
        { id: 'ord-3', code: 'screen-end', order: 3, title: '第三屏', file: '3.html', x: 0, y: 0, width: 390, height: 844 },
        { id: 'ord-1', code: 'screen-start', order: 1, title: '第一屏', file: '1.html', x: 0, y: 0, width: 390, height: 844 },
        { id: 'ord-2', code: 'screen-mid', order: 2, title: '第二屏', file: '2.html', x: 0, y: 0, width: 390, height: 844 },
      ],
      'freeform',
    );
    expect(scrambledOrderFrames.map(f => f.id)).toEqual(['ord-1', 'ord-2', 'ord-3']);

    // Zero bounding-box overlap across all pairs in freeform (including mixed desktop + mobile widths)
    const mixedFree = arrangeBoardFrames(
      [
        ...fourteenDesktopSeeds.slice(0, 5),
        { id: 'mf-mob-1', code: 'm1', title: '移动 1', file: 'm1.html', x: 0, y: 0, width: 375, height: 812 },
        { id: 'mf-mob-2', code: 'm2', title: '移动 2', file: 'm2.html', x: 0, y: 0, width: 375, height: 660 },
      ],
      'freeform',
      true,
    );
    for (let i = 0; i < mixedFree.length; i += 1) {
      for (let j = i + 1; j < mixedFree.length; j += 1) {
        const a = mixedFree[i];
        const b = mixedFree[j];
        const separatedX = a.x + a.width + 24 <= b.x || b.x + b.width + 24 <= a.x;
        const separatedY = a.y + a.height + 80 <= b.y || b.y + b.height + 80 <= a.y;
        expect(separatedX || separatedY).toBe(true);
      }
    }

    // Tall linked sticky notes (up to 900px) in freeform & grid never collide with upper frames after alignNotesToFrames
    const sevenSeeds = fourteenDesktopSeeds.slice(0, 7);
    const tallNotes = [
      {
        id: 'tall-note-5',
        title: '长篇方案评审说明',
        text: '900px 高度便签',
        linkedFrameId: sevenSeeds[4].id,
        x: 0,
        y: 0,
        width: 1280,
        height: 900,
      },
    ];
    for (const mode of ['freeform', 'grid'] as const) {
      const arrangedWithTall = arrangeBoardFrames(sevenSeeds, mode, true, tallNotes);
      const alignedTallNotes = alignNotesToFrames(arrangedWithTall, tallNotes)!;
      for (const note of alignedTallNotes) {
        expect(note.y).toBeGreaterThanOrEqual(16);
        for (const frame of arrangedWithTall) {
          if (frame.id === note.linkedFrameId) continue;
          const sepX = frame.x + frame.width + 16 <= note.x || note.x + note.width + 16 <= frame.x;
          const sepY = frame.y + frame.height + 64 <= note.y || note.y + note.height + 16 <= frame.y;
          expect(sepX || sepY).toBe(true);
        }
      }
    }

    // Clean sheet naming: default is '纸张 N' only when unnamed; redundant '纸张 N · ' / '第 N 张 · ' prefixes are stripped from custom titles
    expect(defaultBoardSheetTitle(0)).toBe('纸张 1');
    expect(defaultBoardSheetTitle(1)).toBe('纸张 2');
    expect(cleanBoardSheetTitle('', 0)).toBe('纸张 1');
    expect(cleanBoardSheetTitle('第 2 张纸', 1)).toBe('纸张 2');
    expect(cleanBoardSheetTitle('纸张 2/2 · 第二张纸 · 双栏分屏优化', 1)).toBe('第二张纸 · 双栏分屏优化'.replace(/^第二张纸\s*·\s*/, ''));
    expect(cleanBoardSheetTitle('第二张纸 · 双栏分屏优化', 1)).toBe('双栏分屏优化');
    expect(cleanBoardSheetTitle('第 2 张 · 极简监控方案', 1)).toBe('极简监控方案');
    expect(cleanBoardSheetTitle('双栏分屏优化', 1)).toBe('双栏分屏优化');

    // Low overview zoom (14% minimum counter-scale clamp) never causes counter-scaled frame headers or decision bars to collide, while preserving generous inter-row breathing room
    expect(arrangedFree14[5].y - (arrangedFree14[0].y + arrangedFree14[0].height)).toBeGreaterThanOrEqual(240);
    expect(arrangedFree14[5].y - (arrangedFree14[0].y + arrangedFree14[0].height)).toBeLessThanOrEqual(280);

    // Non-destructive cramped row clearance normalizer pushes cramped Row 2 down while leaving Row 1 y untouched,
    // preserves uneven side-by-side horizontal rows without splitting them, and respects ignoreFrameIds for manual drags
    const crampedTwoRows = ensureSafeRowVerticalClearance([
      { id: 'cr-1', code: '01-a', title: '第一排左', file: '1.html', x: 60, y: 60, width: 1280, height: 800 },
      { id: 'cr-2', code: '02-b', title: '第二排左', file: '2.html', x: 60, y: 960, width: 1280, height: 800 },
    ]);
    expect(crampedTwoRows[0]!.y).toBe(60);
    expect(crampedTwoRows[1]!.y).toBeGreaterThanOrEqual(60 + 800 + 256);

    const unevenHorizontalRow = ensureSafeRowVerticalClearance([
      { id: 'uh-1', code: '01-left', title: '左侧画框', file: '1.html', x: 40, y: 256, width: 1280, height: 800 },
      { id: 'uh-2', code: '02-right', title: '右侧错落画框', file: '2.html', x: 1340, y: 340, width: 1280, height: 800 },
    ]);
    expect(unevenHorizontalRow.map(f => f.y)).toEqual([256, 340]);

    const manualDragPreserved = ensureSafeRowVerticalClearance(
      [
        { id: 'md-1', code: '01-a', title: '第一排', file: '1.html', x: 60, y: 60, width: 1280, height: 800 },
        { id: 'md-2', code: '02-b', title: '用户手拖位置', file: '2.html', x: 60, y: 980, width: 1280, height: 800 },
      ],
      new Set(['md-2']),
    );
    expect(manualDragPreserved[1]!.y).toBe(980);

    // zipContainsDesignManifest reads ZIP central directory accurately even when >64 KiB HTML precedes design.json,
    // and never false-positives on HTML body text mentioning "design.json"
    const buildStoredZip = (entries: Array<{ name: string; content: string }>): Uint8Array => {
      const enc = new TextEncoder();
      const locals: Uint8Array[] = [];
      const centrals: Uint8Array[] = [];
      let offset = 0;
      for (const item of entries) {
        const nameBytes = enc.encode(item.name);
        const dataBytes = enc.encode(item.content);
        const sum = crc32(Buffer.from(dataBytes));
        const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint32(14, sum, true);
        lv.setUint32(18, dataBytes.length, true);
        lv.setUint32(22, dataBytes.length, true);
        lv.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        local.set(dataBytes, 30 + nameBytes.length);
        locals.push(local);

        const central = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint32(16, sum, true);
        cv.setUint32(20, dataBytes.length, true);
        cv.setUint32(24, dataBytes.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint32(42, offset, true);
        central.set(nameBytes, 46);
        centrals.push(central);
        offset += local.length;
      }
      const cdSize = centrals.reduce((acc, c) => acc + c.length, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, entries.length, true);
      ev.setUint16(10, entries.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, offset, true);
      const total = offset + cdSize + eocd.length;
      const out = new Uint8Array(total);
      let cursor = 0;
      for (const b of [...locals, ...centrals, eocd]) {
        out.set(b, cursor);
        cursor += b.length;
      }
      return out;
    };
    const bigHtmlBeforeManifestZip = buildStoredZip([
      { name: 'prototype/index.html', content: `<!doctype html><html><body>${'A'.repeat(80_000)}</body></html>` },
      { name: 'design.json', content: '{"title":"Formal After 80KB"}' },
    ]);
    expect(zipContainsDesignManifest(bigHtmlBeforeManifestZip)).toBe(true);
    const nestedRootManifestZip = buildStoredZip([
      { name: 'pkg-v2/screens/home.html', content: '<!doctype html><html><body>Home</body></html>' },
      { name: 'pkg-v2/design.json', content: '{"title":"Nested Formal"}' },
    ]);
    expect(zipContainsDesignManifest(nestedRootManifestZip)).toBe(true);
    const draftZipMentioningManifestInBody = buildStoredZip([
      { name: 'frames/01-demo.html', content: '<!doctype html><html><body>无需 design.json 即可预览</body></html>' },
    ]);
    expect(zipContainsDesignManifest(draftZipMentioningManifestInBody)).toBe(false);

    // mergeParsedPortableBoards remaps colliding frame/note/edge IDs across multiple .dc.html or draft ZIP bundles so notes and edges stay bound to their own bundle's frames
    const mergedPortable = mergeParsedPortableBoards([
      {
        title: '草稿甲',
        isDcHtml: true,
        winnerFrameId: 'frame-1-index',
        frames: [
          { id: 'frame-1-index', code: '1a', title: '甲首屏', file: 'index.html', x: 40, y: 260, width: 1280, height: 800, html: '<main>A1</main>' },
          { id: 'frame-2-detail', code: '1b', title: '甲详情', file: 'detail.html', x: 1380, y: 260, width: 1280, height: 800, html: '<main>A2</main>' },
        ],
        notes: [{ id: 'note-1', title: '甲便签', linkedFrameId: 'frame-1-index', x: 40, y: 60, width: 1280, height: 150 }],
        edges: [{ id: 'edge-1', fromNode: 'frame-1-index', toNode: 'frame-2-detail', label: '甲流转' }],
      },
      {
        title: '草稿乙',
        isDcHtml: true,
        frames: [
          { id: 'frame-1-index', code: '1a', title: '乙首屏', file: 'index.html', x: 40, y: 260, width: 1280, height: 800, html: '<main>B1</main>' },
          { id: 'frame-2-detail', code: '1c', title: '乙第三屏', file: '1c.html', x: 1380, y: 260, width: 1280, height: 800, html: '<main>B2</main>' },
        ],
        notes: [{ id: 'note-1', title: '乙便签', linkedFrameId: 'frame-1-index', x: 40, y: 60, width: 1280, height: 150 }],
        edges: [{ id: 'edge-1', fromNode: 'frame-1-index', toNode: 'frame-2-detail', label: '乙流转' }],
      },
    ]);
    expect(new Set(mergedPortable.frames.map(f => f.id)).size).toBe(4);
    expect(new Set(mergedPortable.frames.map(f => f.code)).size).toBe(4);
    // 乙包碰撞的 1a 不会抢占后续画框已声明的 1c，乙包第二屏保留原始 code '1c'
    expect(mergedPortable.frames[3]!.code).toBe('1c');
    expect(mergedPortable.notes[0]!.linkedFrameId).toBe(mergedPortable.frames[0]!.id);
    expect(mergedPortable.notes[1]!.linkedFrameId).toBe(mergedPortable.frames[2]!.id);
    expect(mergedPortable.edges[1]!.fromNode).toBe(mergedPortable.frames[2]!.id);
    expect(mergedPortable.edges[1]!.toNode).toBe(mergedPortable.frames[3]!.id);
    for (const list of [arrangedFree14, arrangedGrid14]) {
      for (const zoom of [0.14, 0.25, 0.5, 1]) {
        const invZ = Math.abs(zoom - 1) > 0.01 ? 1 / Math.max(0.14, Math.min(2.2, zoom)) : 1;
        const renderedBoxes = list.map(f => {
          const maxHs = computeFrameMaxHeaderScale(f.width);
          const hs = Math.min(invZ, maxHs);
          const headerAndGap = (1.5 + 0.375) * 16 * hs;
          return {
            x1: f.x,
            x2: f.x + f.width,
            y1: f.y,
            y2: f.y + headerAndGap + f.height,
          };
        });
        for (let i = 0; i < renderedBoxes.length; i += 1) {
          for (let j = i + 1; j < renderedBoxes.length; j += 1) {
            const a = renderedBoxes[i];
            const b = renderedBoxes[j];
            const sepX = a.x2 + 16 <= b.x1 || b.x2 + 16 <= a.x1;
            const sepY = a.y2 + 16 <= b.y1 || b.y2 + 16 <= a.y1;
            expect(sepX || sepY).toBe(true);
          }
        }
      }
    }

    const freeformNoteBoard: DesignBoardEntry = {
      ...legacyZipBoard.board,
      notes: [
        {
          id: 'fn-1',
          title: '自由文本便签',
          text: 'FREEFORM_CANVAS_NOTE_BODY_VISIBLE',
          linkedFrameId: legacyZipBoard.board.frames[0].id,
          x: 40,
          y: 20,
          width: 360,
          height: 120,
        },
      ],
    };
    expect(renderBoardReviewDocumentHtml(freeformNoteBoard, { format: 'png' }).html).toContain(
      'FREEFORM_CANVAS_NOTE_BODY_VISIBLE',
    );
    expect(renderBoardReviewDocumentHtml(freeformNoteBoard, { format: 'pdf' }).html).toContain(
      'FREEFORM_CANVAS_NOTE_BODY_VISIBLE',
    );

    // 14. Promoting a board & frame whose combined titles exceed 180 chars truncates default requirement title cleanly within 180-char contract
    const longTitleBoard = await boardService.create(projectId, writerActor, {
      title: '长标题画板'.repeat(24), // 120 chars (within 160-char board title cap)
      frames: [
        {
          code: '1a',
          title: '长标题探索方案'.repeat(16), // 112 chars (within 160-char frame title cap)
          html: '<main>LONG_PROMOTE</main>',
        },
      ],
    });
    const longPromoteRes = await boardService.decideFrame(
      projectId,
      writerActor,
      longTitleBoard.board.id,
      '1a',
      { action: 'promote-requirement' },
    );
    expect(longPromoteRes.board.promotedDesignKey).toBeTruthy();
    const afterLongPromoteWs = await workspaceService.workspace(projectId, writerActor);
    const promotedBrief = afterLongPromoteWs.requirements.find(
      r => r.designKey === longPromoteRes.board.promotedDesignKey,
    );
    expect(promotedBrief).toBeDefined();
    expect(promotedBrief!.title.length).toBeLessThanOrEqual(180);
  }, 30_000);

  it('runs newcomer CLI full chain (frameworks -> template -> validate -> create personal board -> upload html/dc.html/zip -> download 6 formats -> visibility team) without design-publish permission', async () => {
    // Verify designProjectKeyOwnerUserId prefers human:<userId> principalId, then issuedByAccountId, ignoring notificationHandoff and createdBy/claimedBy labels
    expect(
      designProjectKeyOwnerUserId({
        id: 'k0',
        label: 'Device Bound Key',
        hash: 'h',
        scope: 'rw',
        createdAt: '2026-12-17T00:00:00Z',
        principalId: 'human:u-zhou',
        issuedByAccountId: 'u-admin',
      }),
    ).toBe('u-zhou');
    expect(
      designProjectKeyOwnerUserId({
        id: 'k1',
        label: 'Key 1',
        hash: 'h',
        scope: 'rw',
        createdAt: '2026-12-17T00:00:00Z',
        createdBy: 'github-login-not-account-id',
        claimedBy: 'operator-login-not-account-id',
        issuedByAccountId: 'u-lin',
        notificationHandoff: {
          accountId: 'u-admin',
          previousAccountId: 'u-lin',
          byAccountId: 'u-admin',
          reason: 'oncall',
          at: '2026-12-17T01:00:00Z',
        },
      }),
    ).toBe('u-lin');
    expect(
      designProjectKeyOwnerUserId({
        id: 'k2',
        label: 'Key 2',
        hash: 'h',
        scope: 'rw',
        createdAt: '2026-12-17T00:00:00Z',
        createdBy: 'github-login-not-account-id',
      }),
    ).toBeUndefined();

    // Simulate a standard project-key Agent actor WITHOUT designAccess='publish' (only 'read' on design workspace, verified issuedByAccountId='u-lin')
    const newcomerAgentActor: DesignActor = {
      kind: 'agent',
      id: 'project-key:newcomer-demo-key',
      label: 'Newcomer CLI Agent',
      ownerUserId: 'u-lin',
      steward: false,
      permissions: ['read'],
    };
    currentActor = newcomerAgentActor;

    const baseOrigin = api.replace(`/api/projects/${projectId}/design`, '');
    const cliPath = path.resolve(process.cwd(), '../.claude/skills/cds/cli/cdscli.py');
    const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    const pythonCmd =
      candidates.find(cmd => spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0) ?? 'python3';
    const execFileAsync = promisify(execFile);
    const workDir = await mkdtemp(path.join(tmpdir(), 'cds-newcomer-board-cli-'));

    const runCli = async (...cliArgs: string[]) => {
      try {
        const { stdout } = await execFileAsync(pythonCmd, [cliPath, ...cliArgs], {
          cwd: workDir,
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          env: {
            ...process.env,
            CDS_HOST: baseOrigin,
            CDS_PROJECT_ID: projectId,
            CDS_PROJECT_KEY: 'cdsp_newcomer_regular_key',
            AI_ACCESS_KEY: '',
          },
        });
        return JSON.parse(stdout) as { ok: boolean; data: Record<string, any> };
      } catch (err: any) {
        throw new Error(`CLI failed (${cliArgs.join(' ')}): ${err?.stdout ?? ''}\n${err?.stderr ?? err?.message ?? ''}`);
      }
    };

    try {
      // 1. Discover frameworks
      const fwRes = await runCli('design', 'board', 'frameworks');
      expect(fwRes.ok).toBe(true);
      expect(fwRes.data.frameworks.some((f: any) => f.id === 'FW-CDS-UI')).toBe(true);

      // 2. Pull authoritative framework HTML starter template
      const html1aPath = path.join(workDir, '1a-baseline.html');
      const tplRes = await runCli(
        'design',
        'board',
        'template',
        '--framework',
        'FW-CDS-UI',
        '--title',
        '服务健康与证书巡检台',
        '--out',
        html1aPath,
      );
      expect(tplRes.data.frameworkId).toBe('FW-CDS-UI');
      expect(tplRes.data.bytes).toBeGreaterThan(1000);

      // 3. Validate starter template against 9-gate framework compliance validator
      const valRes = await runCli(
        'design',
        'board',
        'validate',
        '--framework',
        'FW-CDS-UI',
        '--file',
        html1aPath,
        '--strict',
      );
      expect(valRes.data.passed).toBe(true);
      expect(valRes.data.errorCount).toBe(0);

      // 4. Create project-shared empty board (zero design-publish permission required! 画板随项目走)
      const createdRes = await runCli(
        'design',
        'board',
        'create',
        '--title',
        '服务健康与证书巡检台 Demo',
        '--layout',
        'row',
        '--empty',
      );
      const boardId = createdRes.data.board.id as string;
      expect(boardId).toMatch(/^BRD-/);
      expect(createdRes.data.board.visibility).toBe('team');
      expect(createdRes.data.board.ownerId).toBe('u-lin');
      expect(createdRes.data.board.frames).toHaveLength(0);

      // Verify project-wide shared visibility: all members and project keys of the project see project boards!
      await boardService.create(
        projectId,
        { kind: 'agent', id: 'project-key:legacy-anon-key', label: 'Legacy Agent', permissions: ['read'] },
        { title: '无归属旧版智能体草稿', empty: true },
      );
      currentActor = writerActor;
      const ownerBoards = (await (await fetch(`${api}/boards`)).json()).boards as DesignBoardEntry[];
      expect(ownerBoards.map(b => b.id)).toContain(boardId);
      currentActor = otherWriterActor;
      const colleagueBoards = (await (await fetch(`${api}/boards`)).json()).boards as DesignBoardEntry[];
      expect(colleagueBoards.map(b => b.id)).toContain(boardId);
      currentActor = stewardActor;
      const stewardBoards = (await (await fetch(`${api}/boards`)).json()).boards as DesignBoardEntry[];
      expect(stewardBoards.length).toBeGreaterThanOrEqual(2);
      currentActor = newcomerAgentActor;

      // 5. Upload frame 1a (.html) with structured sticky note
      const put1a = await runCli(
        'design',
        'board',
        'put-frame',
        boardId,
        '--code',
        '1a',
        '--title',
        '基准巡检视图',
        '--file',
        html1aPath,
        '--width',
        '1280',
        '--height',
        '800',
        '--definition',
        '统一汇总实例探针与证书剩余有效期',
        '--approach',
        '单栏高密度表格配顶部异常筛选胶囊',
        '--tradeoff',
        '详情日志需点开右侧抽屉查看',
      );
      expect(put1a.data.board.frames).toHaveLength(1);
      expect(put1a.data.board.notes).toHaveLength(1);
      const editArgs = ['design', 'board', 'put-frame', boardId, '--code', '1a', '--file', html1aPath, '--title', '基准巡检视图'];
      await expect(runCli(...editArgs)).rejects.toThrow(/board_revision_required.*--expected-revision/);
      const base = await runCli('design', 'board', 'show', boardId);
      const edit = [...editArgs, '--expected-revision', String(base.data.board.revision)];
      expect((await runCli(...edit)).data.board.revision).toBe(base.data.board.revision + 1);
      await expect(runCli(...edit)).rejects.toThrow(/board_revision_conflict/);

      // 6. Download all 6 formats (.dc.html, .zip, .canvas, .tokens.json, png, pdf)
      const formats: Array<[string, string]> = [
        ['dc-html', 'export.dc.html'],
        ['zip', 'export.zip'],
        ['canvas', 'export.canvas'],
        ['tokens', 'export.tokens.json'],
        ['png', 'export.png'],
        ['pdf', 'export.pdf'],
      ];
      for (const [fmt, filename] of formats) {
        const dest = path.join(workDir, filename);
        const exp = await runCli('design', 'board', 'export', boardId, '--format', fmt, '--out', dest);
        expect(exp.data.bytes).toBeGreaterThan(20);
        const st = await stat(dest);
        expect(st.size).toBe(exp.data.bytes);
      }

      // 7. Round-trip upload .zip into a second personal board
      const zipCreated = await runCli(
        'design',
        'board',
        'create',
        '--title',
        'ZIP 回导校验画板',
        '--zip',
        path.join(workDir, 'export.zip'),
      );
      expect(zipCreated.data.board.frames).toHaveLength(1);

      // 8. Toggle board visibility to team and back to personal via CLI
      const teamVis = await runCli('design', 'board', 'visibility', boardId, '--set', 'team');
      expect(teamVis.data.board.visibility).toBe('team');
      const personalVis = await runCli('design', 'board', 'visibility', boardId, '--set', 'personal');
      expect(personalVis.data.board.visibility).toBe('personal');
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('counter-scales zoomed-out frame captions, compiles clean runtime inspector bridge JS, and persists 2000-char Agent CSS tweak patches', async () => {
    const bridgeMarkup = buildBoardFrameRuntimeBridge('__cdsPortableBridge', 'frm-1a');
    const bridgeScriptMatch = /<script\s+data-cds-portable-bridge>([\s\S]*?)<\/script>/i.exec(bridgeMarkup);
    expect(bridgeScriptMatch).not.toBeNull();
    // Validate generated runtime inspector script is 100% syntactically valid JavaScript
    expect(() => new Function(bridgeScriptMatch![1])).not.toThrow();

    const patchText = formatBoardVisualTweakPatch({
      boardId: 'BRD-0C03B1',
      frameCode: '1a',
      frameTitle: '1a · 现状基准 · 单表全宽巡检与侧滑抽屉',
      tweaks: [
        {
          elId: 'el-1',
          selector: 'header.bar > button.cta',
          tag: 'button',
          textLabel: '新增巡检域名',
          base: { fontSize: 13, fontWeight: 500, borderRadius: 8, padX: 12, padY: 6, offsetX: 0, offsetY: 0 },
          current: { fontSize: 14, fontWeight: 700, borderRadius: 14, padX: 16, padY: 8, offsetX: 0, offsetY: -2 },
          changedProps: ['fontSize', 'fontWeight', 'borderRadius', 'padX', 'padY', 'offsetY'],
        },
        {
          elId: 'el-2',
          selector: 'div.kpi-grid > div.card:nth-of-type(1)',
          tag: 'div',
          textLabel: '纳管巡检域名 6',
          base: { fontSize: 12, fontWeight: 400, borderRadius: 12, padX: 14, padY: 12, offsetX: 0, offsetY: 0 },
          current: { fontSize: 12, fontWeight: 600, borderRadius: 16, padX: 18, padY: 14, offsetX: 2, offsetY: 0 },
          changedProps: ['fontWeight', 'borderRadius', 'padX', 'padY', 'offsetX'],
        },
      ],
      intentNote: '主操作按钮视觉重心上提，首排巡检指标卡圆角与外层视口对齐并拉开内距呼吸感',
    });

    expect(patchText).toContain('[视觉微调补丁 · BRD-0C03B1 / 1a 现状基准 · 单表全宽巡检与侧滑抽屉]');
    expect(patchText).toContain('`header.bar > button.cta` ("新增巡检域名")');
    expect(patchText).toContain('font-weight: 700 (原 500)');
    expect(patchText).toContain('border-radius: 14px (原 8px)');
    expect(patchText).toContain('translate: 0px -2px');
    expect(patchText).toContain('设计意图: 主操作按钮视觉重心上提');
    expect(patchText.length).toBeGreaterThan(400);
    expect(EMOJI_OR_CIRCLED_RE.test(patchText)).toBe(false);

    // Verify >400 char multi-element visual tweak patch persists cleanly into frame.comments via decide endpoint
    const createdRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '元素微调与缩小题注可读性测试画板',
        frames: [
          {
            id: 'f-wide-1a',
            code: '1a',
            title: '1a · 现状基准 · 单表全宽巡检与侧滑抽屉',
            file: '1a.html',
            x: 40,
            y: 56,
            width: 1280,
            height: 840,
            html: '<!doctype html><html><body><button class="cta">新增巡检域名</button></body></html>',
          },
        ],
      }),
    });
    expect(createdRes.status).toBe(201);
    const createdBoard = ((await createdRes.json()) as { board: DesignBoardEntry }).board;

    const decideRes = await fetch(`${api}/boards/${createdBoard.id}/frames/f-wide-1a/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'comment', comment: patchText }),
    });
    expect(decideRes.status).toBe(201);
    const updatedBoard = ((await decideRes.json()) as { board: DesignBoardEntry }).board;
    expect(updatedBoard.frames[0].comments?.[0]?.body).toBe(patchText);

    // Verify portable .dc.html includes counter-scaled --inv-z / --max-hs, #tweak-capsule, #hud-pill, clean-title, and compiles valid viewer script
    const dcHtml = toPortableDcHtml(updatedBoard, { readOnlyShare: true });
    expect(dcHtml).toContain('--inv-z:1');
    expect(dcHtml).toContain('--max-hs:');
    expect(dcHtml).toContain('data-clean-title="现状基准 · 单表全宽巡检与侧滑抽屉"');
    expect(dcHtml).toContain('id="tweak-capsule"');
    expect(dcHtml).toContain('id="hud-pill"');
    expect(dcHtml).toContain('批注 1');
    expect(bridgeMarkup).toContain('isUniqueSelector');
    expect(bridgeMarkup).toContain('parseTranslatePair');
    expect(EMOJI_OR_CIRCLED_RE.test(dcHtml)).toBe(false);

    const viewerScripts = [...dcHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    expect(viewerScripts.length).toBeGreaterThanOrEqual(1);
    for (const m of viewerScripts) {
      expect(() => new Function(m[1])).not.toThrow();
    }

    const reparsed = parsePortableDcHtml(dcHtml);
    expect(reparsed.frames[0].html).toBe(
      '<!doctype html><html><body><button class="cta">新增巡检域名</button></body></html>',
    );
  });

  it('guards srcdoc prototype anchor/form clicks from white-screen iframe navigation and resolves sibling frame jumps cleanly', () => {
    const boardBridge = buildBoardFrameRuntimeBridge('__cdsBoardBridge', 'frame-6-1e', 'data-cds-board-bridge');
    const scriptMatch = /<script\s+data-cds-board-bridge>([\s\S]*?)<\/script>/i.exec(boardBridge);
    expect(scriptMatch).not.toBeNull();
    expect(() => new Function(scriptMatch![1])).not.toThrow();
    expect(boardBridge).toContain('proto-nav');
    expect(boardBridge).toContain('attributeOldValue:true');
    expect(boardBridge).toContain('arrow-step');

    const brd03Frames = [
      { id: 'frame-1-1a', code: '1a', file: 'v3-1a-models.html', title: 'A3 · 上游模型' },
      { id: 'frame-2-1b', code: '1b', file: 'v2-1b-overview.html', title: 'A2 · 概览' },
      { id: 'frame-3-1c', code: '1c', file: 'v2-1c-keys.html', title: 'A2 · 接入密钥' },
      { id: 'frame-6-1e', code: '1e', file: 'v3-1e-models-detail.html', title: 'A3 · 上游模型 · 详情' },
      { id: 'frame-10-1i', code: '1i', file: 'v3-1i-providers.html', title: 'A3 · 供应方 · 密钥一览' },
    ];

    // Unimplemented nav placeholder ("公开模型") keeps current frame 1e without hijacking to another frame
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'placeholder',
        href: '#',
        label: '公开模型',
        isNav: true,
      }),
    ).toBeNull();

    // Sibling nav items ("概览", "接入密钥", "供应方 2", "上游模型 125") resolve to their matching frames
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'placeholder',
        href: '#',
        label: '概览',
        isNav: true,
      }),
    ).toEqual({ kind: 'switch', frame: brd03Frames[1] });
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'placeholder',
        href: '#',
        label: '接入密钥',
        isNav: true,
      }),
    ).toEqual({ kind: 'switch', frame: brd03Frames[2] });
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'placeholder',
        href: '#',
        label: '供应方 2',
        isNav: true,
      }),
    ).toEqual({ kind: 'switch', frame: brd03Frames[4] });
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'placeholder',
        href: '#',
        label: '上游模型 125',
        isNav: true,
      }),
    ).toEqual({ kind: 'switch', frame: brd03Frames[0] });

    // Explicit file / query / data-frame links resolve regardless of isNav
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'route',
        href: './v2-1b-overview.html',
        label: '返回概览',
        isNav: false,
      }),
    ).toEqual({ kind: 'switch', frame: brd03Frames[1] });
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'route',
        href: '/design?frame=1c',
        label: '去密钥',
        isNav: false,
      }),
    ).toEqual({ kind: 'switch', frame: brd03Frames[2] });
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'placeholder',
        href: '#',
        frameHint: '1e',
        label: '当前',
        isNav: false,
      }),
    ).toEqual({ kind: 'current', frame: brd03Frames[3] });

    // Non-navigation inline link inside a detail drawer does not hijack sibling frame switching by label
    expect(
      resolveBoardSiblingFrameTarget(brd03Frames, 'frame-6-1e', {
        navKind: 'placeholder',
        href: '#',
        label: '概览',
        isNav: false,
      }),
    ).toBeNull();
  });

  it('verifies V2 12-item overhaul: admin vs inernoro personal isolation, team spaces, folder rename/dissolve + agent folder guard, view=all search, 2-row grid coordinate preservation, mini framework spec, board versions/rollback, and MAP Web Hosting import with §12 response audit', async () => {
    const adminSteward: DesignActor = {
      kind: 'human',
      id: 'basic:admin',
      label: 'admin',
      steward: true,
      permissions: ['read', 'write', 'approve'],
    };
    const inernoroSteward: DesignActor = {
      kind: 'human',
      id: 'github:inernoro',
      label: 'inernoro',
      steward: true,
      permissions: ['read', 'write', 'approve'],
    };

    // 1. Project-wide shared board permissions between admin and inernoro (画板随项目走 · 拥有项目就是拥有权限)
    currentActor = adminSteward;
    const adminPersonalRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '项目共享探索画板',
        frames: [
          { code: '01-overview', order: 1, title: '核心计费面板', html: '<!doctype html><html><body style="background:#111827;color:#f9fafb"><h1>计费总览</h1></body></html>', width: 1280, height: 800 },
          { code: '02-drawer', order: 2, title: '账单明细抽屉', html: '<!doctype html><html><body style="background:#faf9f5;color:#1c1917"><h1>账单抽屉</h1></body></html>', width: 1280, height: 800 },
          { code: '03-alert', order: 3, title: '额度告警配置', html: '<!doctype html><html><body style="background:#ffffff;color:#1c1917"><h1>告警阈值</h1></body></html>', width: 1280, height: 800 },
          { code: '04-audit', order: 4, title: '导出审计回执', html: '<!doctype html><html><body style="background:#f4f2ec;color:#1c1917"><h1>审计导出</h1></body></html>', width: 1280, height: 800 },
        ],
      }),
    });
    expect(adminPersonalRes.status).toBe(201);
    const adminBoard = ((await adminPersonalRes.json()) as { board: DesignBoardEntry }).board;
    expect(adminBoard.visibility).toBe('team');
    expect(adminBoard.defaultLayout).toBe('grid');
    expect(adminBoard.frames[0].y).toBe(adminBoard.frames[1].y);
    expect(adminBoard.frames[2].y).toBeGreaterThan(adminBoard.frames[0].y + 800);
    expect(adminBoard.frames[2].x).toBe(adminBoard.frames[0].x);

    // Switch to inernoro: immediately sees AND can edit adminBoard via project permission!
    expect(isBoardVisibleInActorList(adminBoard, inernoroSteward)).toBe(true);
    expect(canActorMutateBoard(adminBoard, inernoroSteward)).toBe(true);
    expect(canActorManageBoardOwnership(adminBoard, inernoroSteward)).toBe(true);

    currentActor = inernoroSteward;
    const inernoroListBefore = ((await (await fetch(`${api}/boards`)).json()) as { boards: DesignBoardEntry[] }).boards;
    expect(inernoroListBefore.some(b => b.id === adminBoard.id)).toBe(true);

    // 2. Folder creation, rename, dissolve, while Agent is blocked from inventing arbitrary new folders
    const folderCreateRes = await fetch(`${api}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: randomUUID(),
        type: 'folder.create',
        name: '计费重构专栏',
      }),
    });
    expect(folderCreateRes.status).toBe(201);

    const wsAfterOrg = (await (await fetch(`${api}?view=summary`)).json()) as DesignWorkspace;
    expect(wsAfterOrg.libraryOrganization?.folders).toContain('计费重构专栏');

    // Agent attempts to create a board with an unapproved arbitrary folder -> folder is stripped to undefined (outer root)!
    const rogueAgent: DesignActor = {
      kind: 'agent',
      id: 'project-key:rogue-folder-agent',
      label: 'Builder Agent',
      ownerUserId: 'github:inernoro',
      steward: false,
      permissions: ['read'],
    };
    currentActor = rogueAgent;
    const agentBoardRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '智能体生成的网关探索画板',
        group: '智能体私造乱建文件夹_禁止入库',
        frames: [{ code: '01-gateway', title: '网关列表', html: '<main>AGENT_HTML</main>' }],
      }),
    });
    expect(agentBoardRes.status).toBe(201);
    const agentBoard = ((await agentBoardRes.json()) as { board: DesignBoardEntry }).board;
    expect(agentBoard.group).toBeUndefined();
    expect(agentBoard.ownerId).toBe('github:inernoro');

    // Move board into the newly created Folder
    currentActor = inernoroSteward;
    const moveTeamRes = await fetch(`${api}/boards/${adminBoard.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group: '计费重构专栏',
      }),
    });
    expect(moveTeamRes.status).toBe(200);
    const sharedTeamBoard = ((await moveTeamRes.json()) as { board: DesignBoardEntry }).board;
    expect(sharedTeamBoard.visibility).toBe('team');
    expect(sharedTeamBoard.group).toBe('计费重构专栏');

    currentActor = inernoroSteward;
    const inernoroListAfterShare = ((await (await fetch(`${api}/boards?view=summary`)).json()) as { boards: DesignBoardEntry[] }).boards;
    const summaryShared = inernoroListAfterShare.find(b => b.id === adminBoard.id);
    expect(summaryShared).toBeDefined();

    // Item 7: Summary board preserves rich previewMeta extracted from real HTML (dark/light colors, headings) even when htmlOmitted is true!
    expect(summaryShared!.frames[0].htmlOmitted).toBe(true);
    expect(summaryShared!.frames[0].previewMeta?.dark).toBe(true);
    expect(summaryShared!.frames[0].previewMeta?.headings).toContain('计费总览');
    expect(extractBoardFramePreviewMeta(adminBoard.frames[1]).headings).toContain('账单抽屉');

    // Rename folder -> updates both libraryOrganization.folders and board.group!
    const renameFolderRes = await fetch(`${api}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: randomUUID(),
        type: 'folder.rename',
        from: '计费重构专栏',
        to: '商业化计费中心',
      }),
    });
    expect(renameFolderRes.status).toBe(201);
    expect((await boardService.get(projectId, inernoroSteward, adminBoard.id)).group).toBe('商业化计费中心');

    // Dissolve folder -> moves board back to outer root without deleting board!
    const dissolveFolderRes = await fetch(`${api}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: randomUUID(),
        type: 'folder.dissolve',
        name: '商业化计费中心',
      }),
    });
    expect(dissolveFolderRes.status).toBe(201);
    expect((await boardService.get(projectId, inernoroSteward, adminBoard.id)).group).toBeUndefined();

    // 3. Item 9: Preserving custom dragged coordinates when appending new frames
    currentActor = adminSteward;
    const customPosBoard = await boardService.update(projectId, adminSteward, adminBoard.id, {
      expectedRevision: (await boardService.get(projectId, adminSteward, adminBoard.id)).revision,
      frames: adminBoard.frames.map((f, idx) =>
        idx === 0 ? { ...f, x: 188, y: 144 } : f,
      ),
    });
    expect(customPosBoard.board.frames[0].x).toBe(188);
    expect(customPosBoard.board.frames[0].y).toBe(144);
    const nextSlot = computeNextGridFramePosition(customPosBoard.board.frames, { width: 1280, height: 800 });
    expect(nextSlot.x).toBeGreaterThanOrEqual(40);

    // 4. Item 11: Board Versions (tag V1 -> mutate & tag V2 -> read ?version=1 -> manual rollback to V1 + MCP version tools)
    const v1TagRes = await fetch(`${api}/boards/${adminBoard.id}/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '双排定稿初版', note: '锁定四屏双排坐标' }),
    });
    expect(v1TagRes.status).toBe(201);
    const afterV1 = ((await v1TagRes.json()) as { board: DesignBoardEntry }).board;
    expect(afterV1.versions).toHaveLength(1);
    expect(afterV1.versions![0].version).toBe(1);
    expect(afterV1.versions![0].label).toBe('双排定稿初版');

    // Append frame 1e with --base-version 1 and tagVersion: '五屏扩展版'
    const put1eRes = await fetch(`${api}/boards/${adminBoard.id}/frames`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseVersion: 1,
        code: '1e',
        title: '新增发票申领页',
        html: '<main>INVOICE_V2</main>',
        tagVersion: '五屏扩展版',
      }),
    });
    expect(put1eRes.status).toBe(201);
    const afterV2 = ((await put1eRes.json()) as { board: DesignBoardEntry }).board;
    expect(afterV2.frames).toHaveLength(5);
    // Custom coordinate (188, 144) on frame 1a was strictly preserved!
    expect(afterV2.frames[0].x).toBe(188);
    expect(afterV2.frames[0].y).toBe(144);
    expect(afterV2.versions).toHaveLength(2);
    expect(afterV2.versions![1].version).toBe(2);

    // Read historical V1 snapshot via GET /boards/:id?version=1
    const readV1Snap = ((await (await fetch(`${api}/boards/${adminBoard.id}?version=1`)).json()) as { board: DesignBoardEntry }).board;
    expect(readV1Snap.frames).toHaveLength(4);

    // Roll back to V1 via REST API -> restores 4 frames & exact coordinates while preserving both V1 & V2 version records!
    const rollbackRes = await fetch(`${api}/boards/${adminBoard.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: '回退发票实验页' }),
    });
    expect(rollbackRes.status).toBe(201);
    const afterRollback = ((await rollbackRes.json()) as { board: DesignBoardEntry }).board;
    expect(afterRollback.frames).toHaveLength(4);
    expect(afterRollback.frames[0].x).toBe(188);
    expect(afterRollback.versions).toHaveLength(2);

    // Verify MCP cds_board_list_versions tool
    const mcpVerRes = await fetch(`${api}/boards-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: { name: 'cds_board_list_versions', arguments: { boardId: adminBoard.id } },
      }),
    });
    expect(mcpVerRes.status).toBe(200);
    const mcpVerJson = await mcpVerRes.json();
    expect(JSON.stringify(mcpVerJson.result)).toContain('双排定稿初版');

    // 5. Item 1, 4, 10, 11, 12 UI SSR verification (view=all global search, CompositionSearchInput, Mini Framework Spec, Versions & MAP Import dialogs)
    const wsForSsr = await workspaceService.workspace(projectId, inernoroSteward);
    const flatAllHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignLibrary, {
          workspace: wsForSsr,
          boards: summaryShared ? [summaryShared] : [],
          kindFilter: 'all',
          query: { search: '计费', group: '', status: '', tag: '', framework: '', system: '', module: '', view: 'all', team: '' },
          onChange: () => {},
          mode: 'cards',
          viewer: { designs: {}, briefs: {} },
          frameworkList: false,
          onFramework: () => {},
          onReview: () => {},
          onLarge: () => {},
        }),
      ),
    );
    expect(flatAllHtml).toContain('data-testid="design-library-search-input"');
    expect(flatAllHtml).toContain('data-testid="view-mode-all"');
    expect(flatAllHtml).toContain('data-testid="section-all-flat"');
    expect(flatAllHtml).toContain('项目共享探索画板');

    const miniSpecHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignBoardCanvas, {
          projectId,
          boards: [afterRollback],
          activeBoard: afterRollback,
          presentMode: false,
          panel: 'spec',
          onSelectBoard: () => {},
          onOpenPanel: () => {},
          onTogglePresent: () => {},
          onBackToLibrary: () => {},
          onOpenDesign: () => {},
          onUpdateBoard: () => {},
        }),
      ),
    );
    expect(miniSpecHtml).toContain('data-testid="board-spec-dialog"');
    expect(miniSpecHtml).toContain('data-testid="mini-spec-copy-prompt-btn"');
    expect(miniSpecHtml).toContain('data-testid="mini-spec-fw-FW-MAP-ADMIN"');
    expect(miniSpecHtml).toContain('data-testid="live-json-canvas-manifest"');

    const importDialogHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignBoardCanvas, {
          projectId,
          boards: [afterRollback],
          activeBoard: afterRollback,
          presentMode: false,
          panel: 'import',
          onSelectBoard: () => {},
          onOpenPanel: () => {},
          onTogglePresent: () => {},
          onBackToLibrary: () => {},
          onOpenDesign: () => {},
          onUpdateBoard: () => {},
        }),
      ),
    );
    expect(importDialogHtml).toContain('data-testid="board-import-dialog"');
    expect(importDialogHtml).toContain('data-testid="import-tab-map"');

    // 6. Item 12 & AGENTS.md §12: Real HTTP mock MAP Web Hosting server + sanitized external response audit verification!
    const mockMapApp = express();
    const secretMapKey = 'sk-ak-supersecretkey9876543210abcdef';
    const secretShareToken = 'wp_tok_secret998877665544';
    mockMapApp.get('/api/open/web-pages/pages', (req, res) => {
      if (req.header('authorization') !== `Bearer ${secretMapKey}`) {
        res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: '无效密钥' } });
        return;
      }
      res.json({
        success: true,
        data: {
          total: 1,
          items: [
            {
              id: 'site-proto-01',
              title: 'MAP 托管 · 智能客服工作台原型',
              folder: '客服中心',
              tags: ['prototype'],
            },
          ],
        },
      });
    });
    mockMapApp.get('/api/open/web-pages/pages/:siteId', (req, res) => {
      res.json({
        success: true,
        data: {
          siteId: req.params.siteId,
          title: 'MAP 托管 · 智能客服工作台原型',
          url: '/local-assets/sites/site-proto-01/index.html',
        },
      });
    });
    mockMapApp.get('/api/open/web-pages/pages/:siteId/content', (req, res) => {
      if (req.params.siteId === 'site-empty-broken') {
        res.json({ success: true, data: { siteId: 'site-empty-broken', html: '   ' } });
        return;
      }
      res.json({
        success: true,
        data: {
          siteId: req.params.siteId,
          contentVersion: 3,
          html: '<!doctype html><html><head><title>智能客服工作台</title></head><body><main>MAP_HOSTED_OPEN_API_HTML</main></body></html>',
        },
      });
    });
    mockMapApp.get('/api/web-pages/shares/view/multi-share-tok', (_req, res) => {
      res.json({
        success: true,
        data: {
          title: 'MAP 多页分享合集',
          shareType: 'collection',
          sites: [
            { id: 'multi-a', title: '多页分享 A' },
            { id: 'multi-b', title: '多页分享 B' },
          ],
        },
      });
    });
    mockMapApp.get('/api/web-pages/shares/view/multi-share-tok/content', (req, res) => {
      const siteId = String(req.query.siteId || 'multi-a');
      res.json({
        success: true,
        data: {
          siteId,
          title: siteId === 'multi-b' ? '多页分享 B' : '多页分享 A',
          contentType: 'text/html',
          html: `<!doctype html><html><body><main>MULTI_SHARE_${siteId.toUpperCase()}_HTML</main></body></html>`,
        },
      });
    });
    mockMapApp.get('/api/web-pages/shares/view/gateway-bad-html', (_req, res) => {
      res
        .status(502)
        .type('text/html')
        .send('<html><body>502 Bad Gateway: Gateway route not configured (Bearer secret-gw-token-999)</body></html>');
    });
    mockMapApp.get('/api/web-pages/shares/view/:token', (req, res) => {
      if (req.params.token !== secretShareToken || req.query.password !== 'pass888') {
        res.status(403).json({ success: false, error: { code: 'INVALID_PASSWORD', message: '提取码错误' } });
        return;
      }
      res.json({
        success: true,
        data: {
          title: 'MAP 分享合集 · 移动端扫码流',
          shareType: 'collection',
          sites: [{ id: 'share-site-a', title: '扫码入库首屏' }],
        },
      });
    });
    mockMapApp.get('/api/web-pages/shares/view/:token/content', (_req, res) => {
      res.json({
        success: true,
        data: {
          siteId: 'share-site-a',
          title: '扫码入库首屏',
          contentType: 'text/html',
          siteUrl: '/local-assets/sites/share-site-a/index.html',
          html: '<!doctype html><html><head><meta name="viewport" content="width=390"></head><body><main>MAP_SHARE_LINK_IMPORTED_HTML</main></body></html>',
        },
      });
    });

    const mockMapServer = mockMapApp.listen(0, '127.0.0.1');
    await once(mockMapServer, 'listening');
    const mapAddr = mockMapServer.address();
    if (!mapAddr || typeof mapAddr === 'string') throw new Error('Missing mock MAP server address');
    const mockMapOrigin = `http://127.0.0.1:${mapAddr.port}`;

    try {
      // 6a. List hosted pages via sk-ak-* key
      const listPagesRes = await fetch(`${api}/boards/map-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-map-list-1',
          action: 'list-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
        }),
      });
      expect(listPagesRes.status).toBe(200);
      const listedJson = await listPagesRes.json();
      expect(listedJson.items).toHaveLength(1);
      expect(listedJson.items[0].siteId).toBe('site-proto-01');

      // 6b. Import hosted page directly onto existing board (preserving existing frame 1a coordinate 188,144!)
      const importPageRes = await fetch(`${api}/boards/map-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-map-import-open-1',
          action: 'import-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
          siteIds: ['site-proto-01'],
          titlesById: { 'site-proto-01': 'MAP 托管 · 智能客服工作台原型' },
          boardId: adminBoard.id,
        }),
      });
      expect(importPageRes.status).toBe(200);
      const importedOpenJson = await importPageRes.json();
      expect(importedOpenJson.importedCount).toBe(1);
      expect(importedOpenJson.board.frames).toHaveLength(5);
      expect(importedOpenJson.board.frames[0].x).toBe(188);
      expect(importedOpenJson.board.frames[4].html).toContain('MAP_HOSTED_OPEN_API_HTML');
      expect(importedOpenJson.board.frames[4].html).toContain(
        `<base href="${mockMapOrigin}/local-assets/sites/site-proto-01/index.html">`,
      );

      // Retrying the exact same requestId replays idempotently without adding duplicate frames
      const retryOpenRes = await fetch(`${api}/boards/map-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-map-import-open-1',
          action: 'import-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
          siteIds: ['site-proto-01'],
          titlesById: { 'site-proto-01': 'MAP 托管 · 智能客服工作台原型' },
          boardId: adminBoard.id,
        }),
      });
      expect(retryOpenRes.status).toBe(200);
      const retryOpenJson = await retryOpenRes.json();
      expect(retryOpenJson.reused).toBe(true);
      expect(retryOpenJson.board.frames).toHaveLength(5);

      // Even a fresh DesignBoardMapImportService instance (simulating process restart / cache eviction) replays from persisted DesignBoardStore receipt!
      const freshRestartedImporter = new DesignBoardMapImportService({
        auditSink: mapAuditSink,
        allowLocalHttp: true,
      });
      const crossInstanceReplay = await freshRestartedImporter.execute(projectId, adminSteward, boardService, {
        requestId: 'req-map-import-open-1',
        action: 'import-pages',
        mapOrigin: mockMapOrigin,
        apiKey: secretMapKey,
        siteIds: ['site-proto-01'],
        titlesById: { 'site-proto-01': 'MAP 托管 · 智能客服工作台原型' },
        boardId: adminBoard.id,
      });
      expect(crossInstanceReplay.reused).toBe(true);
      expect((crossInstanceReplay.board as DesignBoardEntry).frames).toHaveLength(5);

      // 6c. Import via MAP /s/wp/<token> share link with password
      const importShareRes = await fetch(`${api}/boards/map-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-map-import-share-1',
          action: 'import-share',
          shareUrl: `${mockMapOrigin}/s/wp/${secretShareToken}`,
          password: 'pass888',
          boardId: adminBoard.id,
        }),
      });
      expect(importShareRes.status).toBe(200);
      const importedShareJson = await importShareRes.json();
      expect(importedShareJson.board.frames).toHaveLength(6);
      expect(importedShareJson.board.frames[5].html).toContain('MAP_SHARE_LINK_IMPORTED_HTML');
      expect(importedShareJson.board.frames[5].html).toContain(
        `<base href="${mockMapOrigin}/local-assets/sites/share-site-a/index.html">`,
      );

      // 6d. Failure & field-level whitespace diagnostic case (site-empty-broken returns whitespace-only html)
      const brokenRes = await fetch(`${api}/boards/map-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-map-broken-whitespace-1',
          action: 'import-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
          siteIds: ['site-empty-broken'],
        }),
      });
      expect(brokenRes.status).toBe(502);

      // 6e. AGENTS.md §12 Verification: Query ServerEventLogSink back to prove sanitized response evidence & local verdict are persisted and zero secrets leaked!
      const auditRecords = await mapAuditSink.findRecent({
        projectId,
        source: 'map-webpage-import-audit',
        limit: 20,
      });
      expect(auditRecords.length).toBeGreaterThanOrEqual(5);

      const serializedAudit = JSON.stringify(auditRecords);
      expect(serializedAudit).not.toContain(secretMapKey);
      expect(serializedAudit).not.toContain(secretShareToken);
      expect(serializedAudit).not.toContain('pass888');

      const brokenAudit = auditRecords.find(r => r.operationId === 'req-map-broken-whitespace-1');
      expect(brokenAudit).toBeDefined();
      expect(brokenAudit!.requestId).toBe('req-map-broken-whitespace-1:1');
      expect(brokenAudit!.severity).toBe('warn');
      expect((brokenAudit!.details as Record<string, any>)?.localDecision).toBe('missing_html_content');
      expect((brokenAudit!.details as Record<string, any>)?.fieldDiagnostics?.['data.html']?.state).toBe('whitespace');

      const successAudit = auditRecords.find(r => r.requestId === 'req-map-import-open-1:1');
      expect(successAudit).toBeDefined();
      expect(successAudit!.operationId).toBe('req-map-import-open-1');
      expect(successAudit!.severity).toBe('info');
      expect((successAudit!.details as Record<string, any>)?.localDecision).toBe('success');
      expect((successAudit!.details as Record<string, any>)?.fieldDiagnostics?.['data.html']?.state).toBe('valid');
      expect(typeof (successAudit!.details as Record<string, any>)?.responseSha256).toBe('string');

      // 7. Review regression guards:
      // 7a. Missing persistent auditSink rejects 503 map_audit_unavailable before calling upstream
      currentActor = adminSteward;
      const noAuditImporter = new DesignBoardMapImportService({ auditSink: null, allowLocalHttp: true });
      await expect(
        noAuditImporter.execute(projectId, adminSteward, boardService, {
          action: 'list-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
        }),
      ).rejects.toMatchObject({ status: 503, code: 'map_audit_unavailable' });

      // 7b. Mapped IPv6 hex (::ffff:7f00:1), NAT64 well-known & RFC 8215 local-use 64:ff9b:1::/48, and 6to4 private addresses are strictly blocked
      expect(isPrivateOrReservedIp('::ffff:7f00:1')).toBe(true);
      expect(isPrivateOrReservedIp('[::ffff:0a00:1]')).toBe(true);
      expect(isPrivateOrReservedIp('64:ff9b::7f00:1')).toBe(true);
      expect(isPrivateOrReservedIp('64:ff9b:1::5db8:d822')).toBe(true);
      expect(isPrivateOrReservedIp('64:ff9b::5db8:d822')).toBe(false);
      expect(isPrivateOrReservedIp('2002:7f00:1::')).toBe(true);
      expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);

      // 7c. Batch multi-page import onto a 39-frame board fails atomically at 40-frame cap without partial write
      const nearFullBoard = (
        await boardService.create(projectId, adminSteward, {
          title: '39 帧边界原子性测试画板',
          frames: Array.from({ length: 39 }, (_, idx) => ({
            code: `F${idx + 1}`,
            title: `帧 ${idx + 1}`,
            html: '<main>ok</main>',
          })),
        })
      ).board;
      const overflowImportRes = await fetch(`${api}/boards/map-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: 'req-map-atomic-overflow',
          action: 'import-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
          siteIds: ['site-proto-01', 'site-proto-01'],
          boardId: nearFullBoard.id,
        }),
      });
      expect(overflowImportRes.status).toBe(422);
      const afterOverflowBoard = await boardService.get(projectId, adminSteward, nearFullBoard.id);
      expect(afterOverflowBoard.frames).toHaveLength(39);

      // 7d. Portable .dc.html put-frame with tagVersion records version snapshot & returns result.version
      const latestAdminBoard = await boardService.get(projectId, adminSteward, adminBoard.id);
      const dcBundleContent = toPortableDcHtml(latestAdminBoard);
      const bundleTagRes = await fetch(`${api}/boards/${adminBoard.id}/frames`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'bundle',
          title: '便携整包快照',
          file: 'admin.dc.html',
          html: dcBundleContent,
          tagVersion: '便携包回归版',
        }),
      });
      expect(bundleTagRes.status).toBe(201);
      const bundleTagJson = await bundleTagRes.json();
      expect(typeof bundleTagJson.result.version).toBe('number');
      expect(bundleTagJson.board.versions.some((v: { label: string }) => v.label === '便携包回归版')).toBe(true);

      // 7e. Project-wide collaboration + Joint Project single-slot sharing (`如果是联合项目就都享有、占一个即可`) + MCP `cds_board_replace_frames` clean V1 -> V2 version replacement without canvas pile-up
      const boundAgentCreateActor: DesignActor = {
        id: 'agent:key-bound-99',
        label: '绑定智能体',
        kind: 'agent',
        ownerUserId: inernoroSteward.id,
        permissions: ['read'],
      };
      const boundAgentLaterActor: DesignActor = {
        id: 'agent:key-bound-99',
        label: '绑定智能体',
        kind: 'agent',
        permissions: ['read'],
      };
      const regularMember: DesignActor = {
        id: 'human:regular-peer',
        label: '普通协作成员',
        kind: 'human',
        steward: false,
        permissions: ['read', 'write'],
      };
      const boundBoard = (
        await boardService.create(projectId, boundAgentCreateActor, {
          title: '项目级智能体协作画板',
          frames: Array.from({ length: 15 }, (_, idx) => ({
            code: `${String(idx + 1).padStart(2, '0')}-screen`,
            order: idx + 1,
            title: `第 ${idx + 1} 屏`,
            width: 1440,
            height: 900,
            html: `<main>V1_${idx + 1}</main>`,
          })),
          defaultLayout: 'row',
        })
      ).board;
      // Wide 15-frame row (> 22,000px) never clamps or stacks tail frames at x=16000!
      expect(boundBoard.frames[14]!.x).toBeGreaterThan(20000);
      expect(boundBoard.frames[14]!.x).toBeGreaterThan(boundBoard.frames[13]!.x + 1400);
      for (const peer of [boundAgentLaterActor, adminSteward, inernoroSteward, regularMember]) {
        expect(isBoardVisibleInActorList(boundBoard, peer)).toBe(true);
        expect(canActorMutateBoard(boundBoard, peer)).toBe(true);
      }

      // V1 -> V2 full replacement via replaceFrames: auto-snapshots V1 (15 frames) into versions in a single atomic commit, supports requestId + expectedRevision idempotent replay, and replaces active canvas cleanly with V2's 3 frames (zero V1+V2 pile-up!)
      const preReplaceRevision = boundBoard.revision;
      const replaceV2Input = {
        requestId: 'req-replace-v2-idempotent-1',
        expectedRevision: preReplaceRevision,
        defaultLayout: 'grid',
        tagVersion: 'V2 围绕速度标准重构',
        frames: [
          { code: '01-speed-map', order: 1, title: '速度标准总览', width: 1280, height: 800, html: '<main>V2_1</main>' },
          { code: '02-sla-rule', order: 2, title: '部门阈值裁决', width: 1280, height: 800, html: '<main>V2_2</main>' },
          { code: '03-mobile', order: 3, title: '手机巡检 9:16', width: 390, height: 844, html: '<main>V2_3</main>' },
        ],
      };
      const replacedV2 = await boardService.replaceFrames(projectId, boundAgentLaterActor, boundBoard.id, replaceV2Input);
      expect(replacedV2.reused).toBe(false);
      expect(replacedV2.board.frames).toHaveLength(3);
      expect(replacedV2.board.frames.map(f => f.code)).toEqual(['01-speed-map', '02-sla-rule', '03-mobile']);
      expect(replacedV2.board.versions).toHaveLength(2);
      expect(replacedV2.board.versions?.[0]?.frameCount).toBe(15);
      expect(replacedV2.board.versions?.[1]?.frameCount).toBe(3);
      // Retrying the exact same replaceFrames call with same requestId + original expectedRevision replays cleanly without 409
      const replayedReplaceV2 = await boardService.replaceFrames(projectId, boundAgentLaterActor, boundBoard.id, replaceV2Input);
      expect(replayedReplaceV2.reused).toBe(true);
      expect(replayedReplaceV2.board.versions).toHaveLength(2);
      const v1Historical = await boardService.get(projectId, regularMember, boundBoard.id, undefined, 1);
      expect(v1Historical.frames).toHaveLength(15);

      // Single frame deletion via deleteFrame + MCP cds_board_delete_frame omitting arrangeLayout still reflows
      const afterDeleteSingle = await boardService.deleteFrame(projectId, regularMember, boundBoard.id, '03-mobile', {
        arrangeLayout: true,
      });
      expect(afterDeleteSingle.board.frames.map(f => f.code)).toEqual(['01-speed-map', '02-sla-rule']);

      // Joint Project (`联合项目`): stable repo:<repoKey> storage slot survives removal of first project, preserves legacy sibling V1 snapshots & handoffs even when commitRevision collides, and cold-restart readCurrent preserves tombstones
      let activeJointProjects = [
        { id: 'prd-agent-main', githubRepoFullName: 'inernoro/prd_agent', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'map-joint-proj', gitRepoUrl: 'git@github.com:inernoro/prd_agent.git', createdAt: '2026-02-01T00:00:00Z' },
        { id: 'cds-joint-proj', gitRepoUrl: 'https://github.com/inernoro/prd_agent', createdAt: '2026-03-01T00:00:00Z' },
        { id: 'isolated-other-repo', githubRepoFullName: 'other/isolated', createdAt: '2026-04-01T00:00:00Z' },
      ];
      const dynamicJointState = {
        getProject: (id: string) => activeJointProjects.find(p => p.id === id),
        getProjects: () => activeJointProjects,
      } as never;
      expect(resolveJointBoardProjectIds(dynamicJointState, 'map-joint-proj')).toEqual([
        'prd-agent-main',
        'map-joint-proj',
        'cds-joint-proj',
      ]);
      expect(resolveJointBoardStorageSlots(dynamicJointState, 'map-joint-proj')).toEqual([
        'repo:inernoro/prd_agent',
        'prd-agent-main',
        'map-joint-proj',
        'cds-joint-proj',
      ]);

      // Seed a legacy board + V1 tag + promote-requirement handoff at revision 2 in sibling store 'map-joint-proj' BEFORE joint repo pooling
      const jointMemStore = new InMemoryBoardRevisionStore();
      const legacyPrePoolSvc = new DesignBoardService(jointMemStore, {
        promoteBrief: async () => undefined,
      });
      const legacySiblingCreated = await legacyPrePoolSvc.create('map-joint-proj', regularMember, {
        id: 'BRD-LEGACY01',
        title: '历史遗留槽位画板',
        tagVersion: 'V1 遗留初稿',
        frames: [{ id: 'leg-f1', code: '01-legacy', order: 1, title: '遗留首屏', html: '<main>LEGACY_V1</main>' }],
      });
      // Strip storeProjectId on the legacy V1 tag to simulate pre-upgrade persisted tag
      const rawLegacyCommits = await jointMemStore.read('map-joint-proj', 0);
      expect(rawLegacyCommits).toHaveLength(1);
      await legacyPrePoolSvc.decideFrame('map-joint-proj', adminSteward, legacySiblingCreated.board.id, '01-legacy', {
        action: 'promote-requirement',
        designKey: 'design-board/legacy-v1',
        title: '遗留拍板转需求',
      });
      const legacyUneditedBoard = await legacyPrePoolSvc.create('map-joint-proj', regularMember, {
        id: 'BRD-UNEDIT01',
        title: '从未二次编辑的历史兄弟槽位画板',
        tagVersion: 'V1 原封未动',
        frames: [{ code: '01-unedit', title: '未编辑首屏', html: '<main>UNEDITED_V1</main>' }],
      });
      const legacyDeleteTarget = await legacyPrePoolSvc.create('cds-joint-proj', regularMember, {
        id: 'BRD-TOMBST01',
        title: '待跨槽位删除且冷启动不复活画板',
        frames: [{ code: '01-del', title: '待删', html: '<main>DEL</main>' }],
      });

      // Custom store wrapper exposing readCurrent (matching MongoDesignBoardStore cold-start path)
      const coldReadCurrentStore = {
        read: (pid: string, after: number) => jointMemStore.read(pid, after),
        append: (commit: DesignBoardCommit) => jointMemStore.append(commit),
        async readCurrent(pid: string) {
          const rows = await jointMemStore.read(pid, 0);
          const boards = new Map<string, DesignBoardEntry>();
          const deletedBoardIds = new Set<string>();
          const boardCommitLocations = new Map<string, { storeProjectId: string; commitRevision: number }>();
          const requests = new Map<string, DesignBoardCommit['request']>();
          let revision = 0;
          for (const r of rows) {
            revision = r.revision;
            if (r.request?.key) requests.set(r.request.key, r.request);
            if (r.deletedBoardId) {
              boards.delete(r.deletedBoardId);
              boardCommitLocations.delete(r.deletedBoardId);
              deletedBoardIds.add(r.deletedBoardId);
            } else if (r.board) {
              boards.set(r.board.id, structuredClone(r.board));
              boardCommitLocations.set(r.board.id, { storeProjectId: pid, commitRevision: r.revision });
              deletedBoardIds.delete(r.board.id);
            }
          }
          return { revision, boards, requests, deletedBoardIds, boardCommitLocations };
        },
      };

      const jointBoardService = new DesignBoardService(coldReadCurrentStore, {
        resolveJointProjectIds: pid => resolveJointBoardStorageSlots(dynamicJointState, pid),
      });
      const createdFromMapJoint = await jointBoardService.create('map-joint-proj', regularMember, {
        title: '联合项目共享画板（只占一份存储）',
        frames: [{ code: '01-home', order: 1, title: '联合首页', html: '<main>JOINT</main>' }],
      });
      // Storage deduplication + lazy canonical backfill: legacy boards are backfilled into canonical 'repo:inernoro/prd_agent', zero duplicate commits under 'prd-agent-main'!
      expect((await jointMemStore.read('repo:inernoro/prd_agent', 0)).length).toBeGreaterThanOrEqual(4);
      expect((await jointMemStore.read('prd-agent-main', 0)).length).toBe(0);

      // Edit legacySiblingCreated via 'prd-agent-main'
      await jointBoardService.upsertFrame('prd-agent-main', adminSteward, legacySiblingCreated.board.id, {
        code: '02-canonical-added',
        title: '主槽位新增屏',
        html: '<main>CANONICAL_NEW</main>',
      });
      // Reading V1 of BRD-LEGACY01 still finds the exact 1-frame V1 snapshot from 'map-joint-proj', and handoff revision 2 still resolves!
      const legacyV1Snap = await jointBoardService.get('cds-joint-proj', inernoroSteward, 'BRD-LEGACY01', undefined, 1);
      expect(legacyV1Snap.frames.map(f => f.code)).toEqual(['01-legacy']);
      const legacyHandoff = await jointBoardService.handoffSnapshot('prd-agent-main', adminSteward, 'BRD-LEGACY01', 2);
      expect(legacyHandoff.frame.code).toBe('01-legacy');

      // Delete legacy sibling board BRD-TOMBST01, then simulate cold server restart AND removal of BOTH 'prd-agent-main' AND 'map-joint-proj' (where BRD-UNEDIT01 lived without ever being manually edited!):
      // 1) deleted board stays deleted (no resurrection from 'cds-joint-proj'!)
      // 2) even unedited BRD-UNEDIT01 + its V1 snapshot + BRD-LEGACY01 handoff remain 100% intact after 'map-joint-proj' is deleted!
      await jointBoardService.remove('prd-agent-main', adminSteward, legacyDeleteTarget.board.id);
      activeJointProjects = activeJointProjects.filter(p => p.id !== 'prd-agent-main' && p.id !== 'map-joint-proj');
      const coldRestartedJointService = new DesignBoardService(coldReadCurrentStore, {
        resolveJointProjectIds: pid => resolveJointBoardStorageSlots(dynamicJointState, pid),
      });
      const survivingIds = (await coldRestartedJointService.list('cds-joint-proj', inernoroSteward)).map(b => b.id).sort();
      expect(survivingIds).toEqual(['BRD-LEGACY01', legacyUneditedBoard.board.id, createdFromMapJoint.board.id].sort());
      const survivingUneditedV1 = await coldRestartedJointService.get('cds-joint-proj', inernoroSteward, legacyUneditedBoard.board.id, undefined, 1);
      expect(survivingUneditedV1.frames.map(f => f.code)).toEqual(['01-unedit']);
      const survivingHandoffAfterProjectDelete = await coldRestartedJointService.handoffSnapshot('cds-joint-proj', adminSteward, 'BRD-LEGACY01', 2);
      expect(survivingHandoffAfterProjectDelete.frame.code).toBe('01-legacy');
      expect(await coldRestartedJointService.list('isolated-other-repo', adminSteward)).toEqual([]);

      // Ownerless agent board inside a renamed folder stays ownerless
      await workspaceService.command(projectId, inernoroSteward, {
        type: 'folder.create',
        requestId: 'req-mk-agent-folder',
        name: '智能体归档前目录',
      });
      const orphanAgentBoard = (
        await boardService.create(projectId, boundAgentLaterActor, {
          title: '无归属人智能体草稿',
          group: '智能体归档前目录',
        })
      ).board;
      expect(orphanAgentBoard.ownerId).toBeUndefined();
      await workspaceService.command(projectId, inernoroSteward, {
        type: 'folder.rename',
        requestId: 'req-mv-agent-folder',
        fromGroup: '智能体归档前目录',
        toGroup: '智能体归档后目录',
      });
      await boardService.renameGroupAcrossBoards(projectId, inernoroSteward, '智能体归档前目录', '智能体归档后目录');
      const afterFolderRenameOrphan = await boardService.get(projectId, inernoroSteward, orphanAgentBoard.id);
      expect(afterFolderRenameOrphan.group).toBe('智能体归档后目录');
      expect(afterFolderRenameOrphan.ownerId).toBeUndefined();

      // Recreating unreferenced old folder name '智能体归档前目录' clears stale alias so new items stay in it
      await workspaceService.command(projectId, inernoroSteward, {
        type: 'folder.create',
        requestId: 'req-recreate-old-folder',
        name: '智能体归档前目录',
      });
      const wsAfterRecreate = await workspaceService.workspace(projectId, inernoroSteward);
      expect(wsAfterRecreate.libraryOrganization?.folders).toContain('智能体归档前目录');
      expect(wsAfterRecreate.libraryOrganization?.folderAliases?.['智能体归档前目录']).toBeUndefined();

      // Multi-page share import without siteIds replayed across shared store instances recovers exact original frames even after later board edits
      const sharedStore = new InMemoryBoardRevisionStore();
      const boardSvcA = new DesignBoardService(sharedStore);
      const boardSvcB = new DesignBoardService(sharedStore);
      const importerA = new DesignBoardMapImportService({ auditSink: mapAuditSink, allowLocalHttp: true });
      const importerB = new DesignBoardMapImportService({ auditSink: mapAuditSink, allowLocalHttp: true });
      const multiTargetBoard = (
        await boardSvcA.create(projectId, inernoroSteward, {
          title: '跨实例多页分享回执验证画板',
        })
      ).board;
      const firstMultiImport = await importerA.execute(projectId, inernoroSteward, boardSvcA, {
        requestId: 'req-multi-share-replay-1',
        action: 'import-share',
        shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
        boardId: multiTargetBoard.id,
      });
      expect(firstMultiImport.importedCount).toBe(2);
      expect((firstMultiImport.frames as Array<{ html: string }>).map(f => f.html)).toEqual([
        expect.stringContaining('MULTI_SHARE_MULTI-A_HTML'),
        expect.stringContaining('MULTI_SHARE_MULTI-B_HTML'),
      ]);
      // Append an unrelated frame C afterwards on boardSvcA
      await boardSvcA.upsertFrame(projectId, inernoroSteward, multiTargetBoard.id, {
        code: '9z',
        title: '后续追加无关画面',
        html: '<main>UNRELATED_LATER_FRAME</main>',
      });
      // Replay exact same multi-page share import on cold second instance (boardSvcB + importerB)
      const replayedMultiImport = await importerB.execute(projectId, inernoroSteward, boardSvcB, {
        requestId: 'req-multi-share-replay-1',
        action: 'import-share',
        shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
        boardId: multiTargetBoard.id,
      });
      expect(replayedMultiImport.reused).toBe(true);
      expect(replayedMultiImport.importedCount).toBe(2);
      const replayedMultiFrames = replayedMultiImport.frames as Array<{ html: string; sourceSiteId?: string }>;
      expect(replayedMultiFrames).toHaveLength(2);
      expect(replayedMultiFrames.map(f => f.sourceSiteId)).toEqual(['multi-a', 'multi-b']);
      expect(replayedMultiFrames[0]!.html).toContain('MULTI_SHARE_MULTI-A_HTML');
      expect(replayedMultiFrames[1]!.html).toContain('MULTI_SHARE_MULTI-B_HTML');
      expect(JSON.stringify(replayedMultiFrames)).not.toContain('UNRELATED_LATER_FRAME');
      // And replayed board reflects the live board (retaining frame 9z) rather than regressing to a stale snapshot!
      expect((replayedMultiImport.board as DesignBoardEntry).frames.some(f => f.code === '9z')).toBe(true);

      // Client-supplied __persistedFingerprint cannot bypass update requestId conflict detection nor collide with map-import namespace
      await boardSvcA.update(projectId, inernoroSteward, multiTargetBoard.id, {
        requestId: 'req-multi-share-replay-1',
        title: '同 requestId 但属于普通画板更新命名空间',
        __persistedFingerprint: 'spoofed-fp',
      });
      await expect(
        boardSvcA.update(projectId, inernoroSteward, multiTargetBoard.id, {
          requestId: 'req-multi-share-replay-1',
          title: '篡改标题企图伪造指纹绕过冲突校验',
          __persistedFingerprint: 'spoofed-fp',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'board_request_conflict' });

      // Invalid or >8 siteIds in import-pages and import-share reject cleanly with 400 invalid_site_ids without partial import or board rewrite
      const revBeforeInvalid = (await boardSvcA.get(projectId, inernoroSteward, multiTargetBoard.id)).revision;
      await expect(
        importerA.execute(projectId, inernoroSteward, boardSvcA, {
          action: 'import-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
          siteIds: ['site-proto-01', '../bad-id'],
          boardId: multiTargetBoard.id,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_site_ids' });
      await expect(
        importerA.execute(projectId, inernoroSteward, boardSvcA, {
          action: 'import-share',
          shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
          siteIds: ['../bad-id'],
          boardId: multiTargetBoard.id,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_site_ids' });
      await expect(
        importerA.execute(projectId, inernoroSteward, boardSvcA, {
          action: 'import-share',
          shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
          siteIds: ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9'],
          boardId: multiTargetBoard.id,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_site_ids' });
      expect((await boardSvcA.get(projectId, inernoroSteward, multiTargetBoard.id)).revision).toBe(revBeforeInvalid);

      // Non-JSON 502 HTML upstream error preserves sanitized bounded rawBodyPreview in audit sink
      await expect(
        importerA.execute(projectId, inernoroSteward, boardSvcA, {
          requestId: 'req-gw-502-html',
          action: 'inspect-share',
          shareUrl: `${mockMapOrigin}/s/wp/gateway-bad-html`,
        }),
      ).rejects.toMatchObject({ status: 502, code: 'map_invalid_response' });
      const gwAuditRows = await mapAuditSink.findRecent({
        projectId,
        source: 'map-webpage-import-audit',
        limit: 5,
      });
      const gwHtmlAudit = gwAuditRows.find(
        r => (r.details as Record<string, unknown>)?.businessRequestId === 'req-gw-502-html',
      );
      expect(gwHtmlAudit).toBeDefined();
      const gwDetails = gwHtmlAudit!.details as Record<string, unknown>;
      expect(gwDetails.parseState).toBe('json-parse-failed');
      expect(String(gwDetails.rawBodyPreview)).toContain('Gateway route not configured');
      expect(String(gwDetails.rawBodyPreview)).toMatch(/Bearer (?:\*\*\*\[masked\]\*\*\*|\[redacted\])/);
      expect(String(gwDetails.rawBodyPreview)).not.toContain('secret-gw-token-999');
      expect(String(gwDetails.snapshot)).toContain('Gateway route not configured');

      // Deleting and recreating multiTargetBoard with the same ID rejects stale import replay with 409
      await new Promise(resolve => setTimeout(resolve, 10));
      await boardSvcA.remove(projectId, inernoroSteward, multiTargetBoard.id);
      await boardSvcA.create(projectId, inernoroSteward, {
        id: multiTargetBoard.id,
        title: '同编号重建的新一代画板',
      });
      await expect(
        importerB.execute(projectId, inernoroSteward, boardSvcB, {
          requestId: 'req-multi-share-replay-1',
          action: 'import-share',
          shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
          boardId: multiTargetBoard.id,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'board_request_conflict' });

      // mergeServerMetaIntoPendingDraft('import') preserves concurrent local edits while appending newly imported frames
      const localEditedDraft: DesignBoardEntry = {
        ...adminBoard,
        title: '并发本地改名保留',
        revision: 4,
        frames: adminBoard.frames.map((f, idx) => (idx === 0 ? { ...f, x: 777, y: 555 } : f)),
      };
      const serverImportedSnapshot: DesignBoardEntry = {
        ...adminBoard,
        revision: 5,
        frames: [
          ...adminBoard.frames,
          {
            id: 'frame-m99',
            code: 'M99',
            title: '并发导入新画面',
            file: 'm99.html',
            x: 1200,
            y: 80,
            width: 1280,
            height: 800,
            html: '<main>M99</main>',
          },
        ],
      };
      const mergedConcurrent = mergeServerMetaIntoPendingDraft(localEditedDraft, serverImportedSnapshot, 'import', true);
      expect(mergedConcurrent.title).toBe('并发本地改名保留');
      expect(mergedConcurrent.revision).toBe(5);
      expect(mergedConcurrent.frames[0]!.x).toBe(777);
      expect(mergedConcurrent.frames.some(f => f.id === 'frame-m99')).toBe(true);

      // Even when a local frame collides on code ('M99') with a newly imported frame, mergeServerMetaIntoPendingDraft keeps both frames
      const localCodeCollisionDraft: DesignBoardEntry = {
        ...localEditedDraft,
        frames: [
          ...localEditedDraft.frames,
          {
            id: 'frame-local-user',
            code: 'M99',
            title: '用户本地新建同名编码画面',
            file: 'local-m99.html',
            x: 320,
            y: 80,
            width: 390,
            height: 760,
            html: '<main>LOCAL_M99</main>',
          },
        ],
      };
      const mergedCodeCollision = mergeServerMetaIntoPendingDraft(
        localCodeCollisionDraft,
        serverImportedSnapshot,
        'import',
        true,
      );
      expect(mergedCodeCollision.frames.some(f => f.id === 'frame-local-user' && f.code === 'M99')).toBe(true);
      expect(mergedCodeCollision.frames.some(f => f.id === 'frame-m99' && f.code === 'M99-2')).toBe(true);

      // Dissolving a folder that contained a design and later recreating a folder with the same name keeps the old design pinned to outer root
      const dissolveWsStore = new FileProjectRevisionStore<DesignWorkspaceCommit>(path.join(directory, 'ws-dissolve'));
      await dissolveWsStore.append({
        projectId,
        revision: 1,
        request: { key: 'seed:1', fingerprint: 'seed:1', result: { type: 'design.publish', designId: 'DSN-DISSOLVE01', version: 1 } },
        design: {
          id: 'DSN-DISSOLVE01',
          version: {
            version: 1,
            title: '曾归属解散目录的历史稿件',
            group: '解散复用专栏',
            createdAt: '2026-12-18T10:00:00.000Z',
            sourceCommit: '0123456789abcdef0123456789abcdef01234567',
            sha256: 'a'.repeat(64),
            publisher: { id: inernoroSteward.id, label: inernoroSteward.label, kind: 'person' },
            rationale: '测试解散目录后重建同名目录',
            screens: [{ id: 'home', name: '首屏', viewport: 'desktop' }],
            spec: {},
            acceptance: [],
          },
        },
        libraryOrganization: { folders: ['解散复用专栏'] },
      });
      const dissolveWsSvc = new DesignWorkspaceService(dissolveWsStore);
      await dissolveWsSvc.command(projectId, inernoroSteward, {
        type: 'folder.dissolve',
        requestId: 'req-dissolve-reuse-1',
        group: '解散复用专栏',
      });
      await dissolveWsSvc.command(projectId, inernoroSteward, {
        type: 'folder.create',
        requestId: 'req-dissolve-reuse-2',
        name: '解散复用专栏',
      });
      const wsAfterDissolveRecreate = await dissolveWsSvc.workspace(projectId, inernoroSteward);
      const pinnedOldDesign = wsAfterDissolveRecreate.designs.find(d => d.id === 'DSN-DISSOLVE01');
      expect(pinnedOldDesign?.groupOverride).toBeNull();

      // Preview-only recentReceipts cache enforces per-actor cap (4 entries) so repeated unique requestIds cannot accumulate unbounded memory
      for (let i = 1; i <= 6; i++) {
        await importerA.execute(projectId, inernoroSteward, boardSvcA, {
          requestId: `req-preview-cap-${i}`,
          action: 'import-share',
          shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
        });
      }
      const replayLatestPreview = await importerA.execute(projectId, inernoroSteward, boardSvcA, {
        requestId: 'req-preview-cap-6',
        action: 'import-share',
        shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
      });
      expect(replayLatestPreview.reused).toBe(true);
      const replayEvictedPreview = await importerA.execute(projectId, inernoroSteward, boardSvcA, {
        requestId: 'req-preview-cap-1',
        action: 'import-share',
        shareUrl: `${mockMapOrigin}/s/wp/multi-share-tok`,
      });
      expect(replayEvictedPreview.reused).toBeUndefined();

      // Default DesignBoardMapImportService (without explicit allowLocalHttp) blocks local HTTP origins even when NODE_ENV !== 'production'
      const defaultSecureImporter = new DesignBoardMapImportService({ auditSink: mapAuditSink });
      await expect(
        defaultSecureImporter.execute(projectId, inernoroSteward, boardSvcA, {
          action: 'list-pages',
          mapOrigin: mockMapOrigin,
          apiKey: secretMapKey,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'insecure_map_origin' });

      // Read-only human viewer (without 'write' or steward) is rejected with 403 on folder/team organization mutations
      await expect(
        workspaceService.command(projectId, readerActor, {
          type: 'folder.create',
          requestId: 'req-readonly-folder-blocked',
          name: '只读成员越权建目录',
        }),
      ).rejects.toMatchObject({ status: 403 });

      // 7. Board #tags persistence + team.rename / team.delete synchronization across boards
      currentActor = inernoroSteward;
      const createTeamRes = await fetch(`${api}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'team.create',
          requestId: 'req-team-create-rail',
          teamId: 'team-rail-ux',
          label: '体验精修组',
        }),
      });
      expect(createTeamRes.status).toBe(201);

      const taggedBoardRes = await fetch(`${api}/boards`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '带标签与团队归属的画板',
          visibility: 'team',
          teamId: 'team-rail-ux',
          teamLabel: '体验精修组',
          tags: ['#移动端', '  双排布局 ', '移动端', 'board:BRD-INTERNAL'],
        }),
      });
      expect(taggedBoardRes.status).toBe(201);
      const taggedBoard = (await taggedBoardRes.json()).board as DesignBoardEntry;
      expect(taggedBoard.tags).toEqual(['移动端', '双排布局']);
      expect(taggedBoard.teamId).toBe('team-rail-ux');
      expect(taggedBoard.teamLabel).toBe('体验精修组');

      // Update board tags (including comma+space+#, lowercase 'n' English tags, newline delimiter, and mixed casing) and verify workspace summary retains tags
      const updatedTagsRes = await fetch(`${api}/boards/${taggedBoard.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: taggedBoard.revision,
          tags: '#网页托管风格, #frontend, #design\n#Mobile, #网页托管风格',
        }),
      });
      expect(updatedTagsRes.status).toBe(200);
      const updatedTaggedBoard = (await updatedTagsRes.json()).board as DesignBoardEntry;
      expect(updatedTaggedBoard.tags).toEqual(['网页托管风格', 'frontend', 'design', 'Mobile']);

      const wsWithTags = await (await fetch(api)).json();
      const listedTaggedBoard = (wsWithTags.boards as DesignBoardEntry[]).find(b => b.id === taggedBoard.id);
      expect(listedTaggedBoard?.tags).toEqual(['网页托管风格', 'frontend', 'design', 'Mobile']);

      // Renaming team updates teamLabel across boards in that team, and replaying an older requestId never overwrites newer authoritative team state
      const renameTeamRes = await fetch(`${api}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'team.rename',
          requestId: 'req-team-rename-rail',
          teamId: 'team-rail-ux',
          label: '核心体验设计组',
        }),
      });
      expect(renameTeamRes.status).toBe(201);
      const afterTeamRename = (await (await fetch(api)).json()).boards as DesignBoardEntry[];
      expect(afterTeamRename.find(b => b.id === taggedBoard.id)?.teamLabel).toBe('核心体验设计组');

      const renameTeamSecondRes = await fetch(`${api}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'team.rename',
          requestId: 'req-team-rename-rail-2',
          teamId: 'team-rail-ux',
          label: '平台设计委员会',
        }),
      });
      expect(renameTeamSecondRes.status).toBe(201);
      const replayStaleRenameRes = await fetch(`${api}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'team.rename',
          requestId: 'req-team-rename-rail',
          teamId: 'team-rail-ux',
          label: '核心体验设计组',
        }),
      });
      expect(replayStaleRenameRes.status).toBe(200);
      const afterStaleReplay = (await (await fetch(api)).json()).boards as DesignBoardEntry[];
      expect(afterStaleReplay.find(b => b.id === taggedBoard.id)?.teamLabel).toBe('平台设计委员会');

      // Deleting team clears stale teamId/teamLabel on boards while keeping visibility='team' (no ghost team resurrection)
      const deleteTeamRes = await fetch(`${api}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'team.delete',
          requestId: 'req-team-delete-rail',
          teamId: 'team-rail-ux',
        }),
      });
      expect(deleteTeamRes.status).toBe(201);
      const afterTeamDeleteWs = await (await fetch(api)).json();
      const boardAfterTeamDelete = (afterTeamDeleteWs.boards as DesignBoardEntry[]).find(b => b.id === taggedBoard.id);
      expect(boardAfterTeamDelete?.visibility).toBe('team');
      expect(boardAfterTeamDelete?.teamId).toBeUndefined();
      expect(boardAfterTeamDelete?.teamLabel).toBeUndefined();

      // SSR verification for MAP Web-Hosting-inspired Left Rail, Conclusion Headline & unified #Tag filtering on boards
      const wsForRail = await workspaceService.workspace(projectId, inernoroSteward);
      const railHtml = renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(DesignLibrary, {
            workspace: wsForRail,
            boards: [boardAfterTeamDelete!],
            kindFilter: 'all',
            query: { search: '', group: '', status: '', tag: '#mobile', framework: '', system: '', module: '', view: '', team: '' },
            onChange: () => {},
            mode: 'cards',
            viewer: { designs: {}, briefs: {} },
            frameworkList: false,
            onFramework: () => {},
            onReview: () => {},
            onLarge: () => {},
            onPatchBoard: () => {},
            command: async () => true,
          }),
        ),
      );
      expect(railHtml).toContain('data-testid="design-library-rail"');
      expect(railHtml).toContain('data-testid="design-library-headline"');
      expect(railHtml).toContain('data-testid="rail-tag-网页托管风格"');
      expect(railHtml).toContain(`data-testid="board-card-${taggedBoard.id}"`);
      expect(railHtml).toContain(`data-testid="board-tag-input-${taggedBoard.id}"`);
      expect(EMOJI_OR_CIRCLED_RE.test(railHtml)).toBe(false);

      // 8. Default "非文件夹-全部" chronological stream: view='' renders ALL designs & boards across all folders flat by true latest updatedAt descending with ZERO folder cards
      const baseVer = {
        version: 1,
        title: '模板稿件',
        sourceCommit: '0123456789abcdef0123456789abcdef01234567',
        sha256: 'a'.repeat(64),
        prototypeId: 'proto-flat-01',
        createdAt: '2026-12-01T08:00:00.000Z',
        publisher: { id: inernoroSteward.id, label: inernoroSteward.label },
        screens: [{ id: 'home', name: '首屏', route: '/design', viewport: 'desktop' as const, themes: ['light' as const], impl: null }],
        acceptance: [],
        rationale: '验证非文件夹全部最新更新流',
        spec: {},
        tags: ['体验'],
        decisionIds: [],
        resolves: {},
      };
      const designOldCreatedButJustUpdated: DesignEntry = {
        id: 'DSN-FLAT-TOP-01',
        projectId,
        reviewRequested: false,
        recordAt: '2026-12-20T15:45:00.000Z',
        versions: [
          {
            ...baseVer,
            version: 1,
            title: '早期创建但刚刚有评审活动的稿件',
            group: '深层目录甲',
            createdAt: '2026-12-01T08:00:00.000Z',
          },
        ],
        comments: [],
        runs: [],
      };
      const designMidCreated: DesignEntry = {
        id: 'DSN-FLAT-MID-02',
        projectId,
        reviewRequested: false,
        versions: [
          {
            ...baseVer,
            version: 1,
            title: '昨天发布的另一目录稿件',
            group: '深层目录乙',
            createdAt: '2026-12-19T12:00:00.000Z',
          },
        ],
        comments: [],
        runs: [],
      };
      const designUnfiledOldest: DesignEntry = {
        id: 'DSN-FLAT-ROOT-03',
        projectId,
        reviewRequested: false,
        groupOverride: null,
        versions: [
          {
            ...baseVer,
            version: 1,
            title: '外层根目录未归档稿件',
            group: undefined,
            createdAt: '2026-12-10T09:00:00.000Z',
          },
        ],
        comments: [],
        runs: [],
      };
      const boardSecondNewest: DesignBoardEntry = {
        ...boardAfterTeamDelete!,
        id: 'BRD-FLAT-02',
        title: '今天下午更新的自由画板',
        group: '深层目录丙',
        updatedAt: '2026-12-20T14:20:00.000Z',
      };
      expect(designEntryUpdatedAt(designOldCreatedButJustUpdated)).toBe('2026-12-20T15:45:00.000Z');

      const multiFolderWs: DesignWorkspace = {
        ...wsForRail,
        designs: [designUnfiledOldest, designMidCreated, designOldCreatedButJustUpdated],
      };
      const renderLibraryView = (queryPatch: Partial<{ view: string; group: string; team: string; tag: string; search: string; focus: string; system: string; module: string }>, customWs?: DesignWorkspace) =>
        renderToStaticMarkup(
          createElement(
            MemoryRouter,
            null,
            createElement(DesignLibrary, {
              workspace: customWs ?? multiFolderWs,
              boards: [boardSecondNewest],
              kindFilter: 'all',
              query: {
                search: queryPatch.search ?? '',
                group: queryPatch.group ?? '',
                status: '',
                tag: queryPatch.tag ?? '',
                framework: '',
                system: queryPatch.system ?? '',
                module: queryPatch.module ?? '',
                view: queryPatch.view ?? '',
                team: queryPatch.team ?? '',
                focus: queryPatch.focus ?? '',
              },
              onChange: () => {},
              mode: 'cards',
              viewer: { designs: {}, briefs: {} },
              frameworkList: false,
              onFramework: () => {},
              onReview: () => {},
              onLarge: () => {},
              onPatchBoard: () => {},
              command: async () => true,
            }),
          ),
        );

      const defaultAllHtml = renderLibraryView({ view: '' });
      expect(defaultAllHtml).toContain('data-testid="section-all-flat"');
      expect(defaultAllHtml).toContain('data-testid="all-flat-grid"');
      expect(defaultAllHtml).not.toContain('data-testid="rail-folder-all"');
      expect(defaultAllHtml).not.toContain('data-testid="rail-system-all"');
      expect(defaultAllHtml).not.toContain('class="db-contributor-stack"');
      expect(defaultAllHtml).not.toContain('class="dw-folder dw-surface"');
      expect(defaultAllHtml).not.toContain('data-testid="section-folders"');
      // Inline folder chips preserve folder context on every filed card without hiding cards in folders
      expect(defaultAllHtml).toContain('data-testid="design-folder-chip-DSN-FLAT-TOP-01"');
      expect(defaultAllHtml).toContain('data-testid="board-folder-chip-BRD-FLAT-02"');
      expect(defaultAllHtml).toContain('data-testid="design-folder-chip-DSN-FLAT-MID-02"');
      expect(defaultAllHtml).not.toContain('data-testid="design-folder-chip-DSN-FLAT-ROOT-03"');

      // Verify strict descending chronological order across all 4 items from 3 folders + outer root:
      // 1) DSN-FLAT-TOP-01 (recordAt 12-20 15:45) -> 2) BRD-FLAT-02 (updatedAt 12-20 14:20) -> 3) DSN-FLAT-MID-02 (12-19 12:00) -> 4) DSN-FLAT-ROOT-03 (12-10 09:00)
      const orderedCardTitles = Array.from(
        defaultAllHtml.matchAll(/class="dw-card-title"[^>]*>([^<]+)</g),
        m => m[1],
      );
      expect(orderedCardTitles).toEqual([
        '早期创建但刚刚有评审活动的稿件',
        '今天下午更新的自由画板',
        '昨天发布的另一目录稿件',
        '外层根目录未归档稿件',
      ]);

      // Unfiled root filter (__root__) returns only outer-root unfiled items and unpresses view-mode-all
      const rootOnlyHtml = renderLibraryView({ group: '__root__' });
      const rootTitles = Array.from(rootOnlyHtml.matchAll(/class="dw-card-title"[^>]*>([^<]+)</g), m => m[1]);
      expect(rootTitles).toEqual(['外层根目录未归档稿件']);
      expect(rootOnlyHtml).toContain('data-testid="view-mode-all" aria-pressed="false"');

      // Explicit view='folders' switches to visual folder cards wall, excludes personal unfiled boards from shared outer root, and falls back to flat filtered results when search/filters are active
      const personalUnfiledBoard: DesignBoardEntry = {
        ...boardSecondNewest,
        id: 'BRD-PERS-UNFILED',
        title: '仅本人可见未归档私密画板',
        visibility: 'personal',
        ownerId: inernoroSteward.id,
        group: undefined,
      };
      const foldersWallHtml = renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(DesignLibrary, {
            workspace: multiFolderWs,
            boards: [boardSecondNewest, personalUnfiledBoard],
            kindFilter: 'all',
            query: { search: '', group: '', status: '', tag: '', framework: '', system: '', module: '', view: 'folders', team: '' },
            onChange: () => {},
            mode: 'cards',
            viewer: { designs: {}, briefs: {} },
            frameworkList: false,
            onFramework: () => {},
            onReview: () => {},
            onLarge: () => {},
          }),
        ),
      );
      expect(foldersWallHtml).toContain('data-testid="section-folders"');
      expect(foldersWallHtml).toContain('data-testid="folder-card-深层目录甲"');
      expect(foldersWallHtml).toContain('data-testid="folder-card-深层目录乙"');
      expect(foldersWallHtml).toContain('data-testid="folder-card-深层目录丙"');
      expect(foldersWallHtml).toContain('data-testid="section-outer-root-items"');
      expect(foldersWallHtml).toContain('仅本人可见未归档私密画板');

      const foldersWithSearchMissHtml = renderLibraryView({ view: 'folders', search: '完全不存在的关键词999' });
      expect(foldersWithSearchMissHtml).not.toContain('data-testid="section-folders"');
      expect(foldersWithSearchMissHtml).toContain('没有找到匹配的设计稿或草稿');

      // Left-rail Attention Reminders (关注与提醒) + Chronological Time Buckets + Multi-Signal MAP/CDS/LLMGW System Categorization
      expect(defaultAllHtml).toContain('data-testid="rail-attention-section"');
      expect(defaultAllHtml).not.toContain('data-testid="rail-focus-all"');
      expect(defaultAllHtml).toContain('data-testid="rail-focus-mine"');
      expect(defaultAllHtml).toContain('data-testid="rail-focus-changes"');
      expect(defaultAllHtml).toContain('data-testid="rail-focus-today"');
      expect(defaultAllHtml).toContain('class="db-time-bucket"');

      const reviewForMeDesign: DesignEntry = {
        ...designMidCreated,
        id: 'DSN-MAP-CREATE-01',
        designKey: 'map/quick-creation',
        scope: undefined,
        reviewRequested: true,
        reviewers: [{ id: inernoroSteward.id, label: inernoroSteward.label, kind: 'person' }],
        versions: [
          {
            ...baseVer,
            version: 2,
            title: 'MAP 快速创作交互定稿',
            framework: 'FW-MAP-ADMIN',
            group: 'MAP · 创作',
            createdAt: new Date().toISOString(),
          },
        ],
      };
      const mapWebHostingUnscoped: DesignEntry = {
        ...designUnfiledOldest,
        id: 'DSN-MAP-HOSTING-02',
        designKey: 'map/web-hosting-list',
        scope: undefined,
        groupOverride: undefined,
        versions: [
          {
            ...baseVer,
            version: 1,
            title: '网页托管 · 资产库列表重排',
            framework: 'FW-MAP-ADMIN',
            group: 'MAP · 网页托管',
            createdAt: '2026-12-15T10:00:00.000Z',
          },
        ],
      };
      const llmgwUnscoped: DesignEntry = {
        ...designUnfiledOldest,
        id: 'DSN-LLMGW-03',
        designKey: 'llmgw/console-a3',
        scope: undefined,
        groupOverride: undefined,
        versions: [
          {
            ...baseVer,
            version: 1,
            title: 'LLMGW 控制台调性定稿',
            framework: 'FW-LLMGW',
            group: 'LLMGW 控制台',
            createdAt: '2026-12-14T10:00:00.000Z',
          },
        ],
      };
      const categorizedWs: DesignWorkspace = {
        ...multiFolderWs,
        systems: [
          { id: 'cds', name: 'CDS', framework: 'FW-CDS-UI', modules: [{ id: 'design', name: '设计', framework: 'FW-CDS-UI' }] },
          { id: 'map', name: 'MAP', framework: 'FW-MAP-ADMIN', modules: [{ id: 'web-hosting', name: '网页托管', framework: 'FW-MAP-ADMIN' }] },
        ],
        designs: [designOldCreatedButJustUpdated, reviewForMeDesign, mapWebHostingUnscoped, llmgwUnscoped],
      };

      // 1) focus='mine' surfaces items waiting on the current user with mention overlay pill
      const focusMineHtml = renderLibraryView({ focus: 'mine' }, categorizedWs);
      expect(focusMineHtml).toContain('data-testid="mention-pill-DSN-MAP-CREATE-01"');
      expect(focusMineHtml).toContain('待你评审');
      const focusMineTitles = Array.from(focusMineHtml.matchAll(/class="dw-card-title"[^>]*>([^<]+)</g), m => m[1]);
      expect(focusMineTitles).toEqual(['MAP 快速创作交互定稿']);

      // 2) focus='changes' surfaces items with 1:1 visible dynamic pills on every card, hides static already-read items, and scopes batch-mark-read strictly to current filter
      const focusChangesHtml = renderLibraryView({ focus: 'changes' }, categorizedWs);
      expect(focusChangesHtml).toContain('MAP 快速创作交互定稿');
      expect(focusChangesHtml).toContain('早期创建但刚刚有评审活动的稿件');
      expect(focusChangesHtml).toContain('data-has-dynamic="true"');
      expect(focusChangesHtml).not.toContain('aria-label="所属系统"');

      const scopedMarkHtml = renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(DesignLibrary, {
            workspace: categorizedWs,
            boards: [
              {
                ...boardSecondNewest,
                id: 'BRD-CDS-TODAY',
                scope: { systemId: 'cds', moduleId: 'design' },
                updatedAt: new Date().toISOString(),
              },
            ],
            kindFilter: 'all',
            query: {
              search: '',
              group: '',
              status: '',
              tag: '',
              framework: '',
              system: 'map',
              module: '',
              view: '',
              team: '',
              focus: 'changes',
            },
            onChange: () => {},
            mode: 'cards',
            viewer: {
              firstVisitAt: '2026-12-01T00:00:00.000Z',
              designs: {
                'DSN-MAP-HOSTING-02': { version: 1 },
              },
              briefs: {},
            },
            viewedBoards: {},
            onMarkAllChangesRead: () => {},
            frameworkList: false,
            onFramework: () => {},
            onReview: () => {},
            onLarge: () => {},
          }),
        ),
      );
      // Only DSN-MAP-CREATE-01 is unread inside system='map' (BRD-CDS-TODAY belongs to 'cds' and DSN-MAP-HOSTING-02 is already read)
      expect(scopedMarkHtml).toContain('data-testid="mark-all-changes-read-btn"');
      expect(scopedMarkHtml).toContain('未读动态标为已读 (1)');
      expect(scopedMarkHtml).not.toContain('BRD-CDS-TODAY');

      // Once DSN-MAP-CREATE-01 V2 is read, it stays in focus='changes' as an active review item ('待你评审'), while the batch-unread button disappears
      const alreadyReadActionableHtml = renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(DesignLibrary, {
            workspace: categorizedWs,
            boards: [],
            kindFilter: 'all',
            query: {
              search: '',
              group: '',
              status: '',
              tag: '',
              framework: '',
              system: 'map',
              module: '',
              view: '',
              team: '',
              focus: 'changes',
            },
            onChange: () => {},
            mode: 'cards',
            viewer: {
              firstVisitAt: '2026-12-01T00:00:00.000Z',
              designs: {
                'DSN-MAP-CREATE-01': { version: 2 },
                'DSN-MAP-HOSTING-02': { version: 1 },
              },
              briefs: {},
            },
            viewedBoards: {},
            onMarkAllChangesRead: () => {},
            frameworkList: false,
            onFramework: () => {},
            onReview: () => {},
            onLarge: () => {},
          }),
        ),
      );
      expect(alreadyReadActionableHtml).toContain('MAP 快速创作交互定稿');
      expect(alreadyReadActionableHtml).not.toContain('data-testid="mark-all-changes-read-btn"');

      // 3) System categorization resolves unscoped MAP designs into MAP (and derived/matched MAP modules) + auto-supplements LLMGW
      const mapSystemHtml = renderLibraryView({ system: 'map' }, categorizedWs);
      expect(mapSystemHtml).toContain('data-testid="rail-systems-section"');
      expect(mapSystemHtml).toContain('data-testid="rail-system-map"');
      expect(mapSystemHtml).toContain('data-testid="rail-system-llmgw"');
      expect(mapSystemHtml).toContain('data-testid="rail-submodules-map"');
      expect(mapSystemHtml).toContain('data-testid="rail-module-map-web-hosting"');
      expect(mapSystemHtml).toContain('data-testid="rail-module-map-quick-creation"');
      const mapTitles = Array.from(mapSystemHtml.matchAll(/class="dw-card-title"[^>]*>([^<]+)</g), m => m[1]);
      expect(mapTitles).toEqual(['MAP 快速创作交互定稿', '网页托管 · 资产库列表重排']);

      const mapCreationModuleHtml = renderLibraryView({ system: 'map', module: 'quick-creation' }, categorizedWs);
      const mapCreationTitles = Array.from(mapCreationModuleHtml.matchAll(/class="dw-card-title"[^>]*>([^<]+)</g), m => m[1]);
      expect(mapCreationTitles).toEqual(['MAP 快速创作交互定稿']);

      const llmgwSystemHtml = renderLibraryView({ system: 'llmgw' }, categorizedWs);
      const llmgwTitles = Array.from(llmgwSystemHtml.matchAll(/class="dw-card-title"[^>]*>([^<]+)</g), m => m[1]);
      expect(llmgwTitles).toEqual(['LLMGW 控制台调性定稿']);

      expect(EMOJI_OR_CIRCLED_RE.test(defaultAllHtml)).toBe(false);
      expect(EMOJI_OR_CIRCLED_RE.test(foldersWallHtml)).toBe(false);
      expect(EMOJI_OR_CIRCLED_RE.test(mapSystemHtml)).toBe(false);
    } finally {
      await new Promise<void>(resolve => mockMapServer.close(() => resolve()));
    }
  });

  it('supports multi-sheet Draft CRUD, topicKey single-draft deduplication, lossless duplicate-draft merge, /drafts alias, and system-owner reviewer candidates', async () => {
    // 1. Create Draft via /drafts alias with topicKey
    const round1Res = await fetch(`${api}/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '订单工作台交互探索',
        topicKey: 'order-workbench-conv-01',
        sheetTitle: '初稿方案',
        frames: [
          {
            code: '1a',
            title: '订单单表基准',
            file: '1a.html',
            width: 1280,
            height: 800,
            html: '<!doctype html><html><body><h1>订单基准 1a</h1></body></html>',
          },
        ],
      }),
    });
    expect(round1Res.status).toBe(201);
    const round1Body = (await round1Res.json()) as {
      board: DesignBoardEntry;
      dedupedByTopic?: boolean;
    };
    const primaryDraftId = round1Body.board.id;
    expect(round1Body.dedupedByTopic).toBeFalsy();
    expect(round1Body.board.sheetCount).toBe(1);
    expect(round1Body.board.sheets?.[0]?.title).toBe('初稿方案');

    // 2. Second create with SAME topicKey reuses the existing draft & appends a new Sheet instead of creating a duplicate draft!
    const round2Res = await fetch(`${api}/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '订单工作台第二轮双栏演进',
        topicKey: 'order-workbench-conv-01',
        sheetTitle: '双栏优化方案',
        frames: [
          {
            code: '2a',
            title: '双栏联动方案',
            file: '2a.html',
            width: 1280,
            height: 800,
            html: '<!doctype html><html><body><h1>双栏联动 2a</h1></body></html>',
          },
          {
            code: '2b',
            title: '移动端巡检抽屉',
            file: '2b.html',
            width: 390,
            height: 844,
            html: '<!doctype html><html><body><h1>移动端 2b</h1></body></html>',
          },
        ],
      }),
    });
    expect(round2Res.status).toBe(200);
    const round2Body = (await round2Res.json()) as {
      board: DesignBoardEntry;
      dedupedByTopic?: boolean;
    };
    expect(round2Body.dedupedByTopic).toBe(true);
    expect(round2Body.board.id).toBe(primaryDraftId);
    expect(round2Body.board.sheetCount).toBe(2);
    expect(round2Body.board.totalFrameCount).toBe(3);
    expect(round2Body.board.frames.map(f => f.code)).toEqual(['2a', '2b']);

    // 3. Sheet CRUD (list, create, rename/activate, delete) + ?sheet= non-mutating read
    const sheetsListRes = await fetch(`${api}/drafts/${primaryDraftId}/sheets`);
    expect(sheetsListRes.status).toBe(200);
    const sheetsList = (await sheetsListRes.json()) as {
      activeSheetId: string;
      sheets: Array<{ id: string; title: string; frameCount: number }>;
    };
    expect(sheetsList.sheets).toHaveLength(2);
    const firstSheetId = sheetsList.sheets[0]!.id;
    const secondSheetId = sheetsList.sheets[1]!.id;

    const readSheet1Res = await fetch(`${api}/drafts/${primaryDraftId}?sheet=${encodeURIComponent(firstSheetId)}`);
    expect(readSheet1Res.status).toBe(200);
    const readSheet1 = (await readSheet1Res.json()) as { board: DesignBoardEntry };
    // ?sheet= projects sheet-1 frames and sets viewedSheetId/sheetId WITHOUT mislabeling stored activeSheetId (sheet-2)
    expect(readSheet1.board.activeSheetId).toBe(secondSheetId);
    expect(readSheet1.board.viewedSheetId).toBe(firstSheetId);
    expect(readSheet1.board.sheetId).toBe(firstSheetId);
    expect(readSheet1.board.frames.map(f => f.code)).toEqual(['1a']);

    // Saving a ?sheet= projected board writes back to sheet-1 without clobbering active sheet-2
    const putProjectedRes = await fetch(`${api}/drafts/${primaryDraftId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...readSheet1.board,
        frames: readSheet1.board.frames.map(f => ({ ...f, title: '订单单表基准（已修）' })),
      }),
    });
    expect(putProjectedRes.status).toBe(200);
    const afterProjectedPut = ((await putProjectedRes.json()) as { board: DesignBoardEntry }).board;
    expect(afterProjectedPut.activeSheetId).toBe(secondSheetId);
    expect(afterProjectedPut.frames.map(f => f.code)).toEqual(['2a', '2b']);
    expect(afterProjectedPut.sheets?.find(s => s.id === firstSheetId)?.frames[0]?.title).toBe('订单单表基准（已修）');

    // Simultaneous root frames edit + activeSheetId switch applies frames to previous active sheet-2, NOT destination sheet-1
    const switchAndSaveRes = await fetch(`${api}/drafts/${primaryDraftId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: afterProjectedPut.revision,
        frames: afterProjectedPut.frames.map(f =>
          f.code === '2a' ? { ...f, title: '双栏联动方案（保存并切纸）' } : f,
        ),
        activeSheetId: firstSheetId,
      }),
    });
    expect(switchAndSaveRes.status).toBe(200);
    const afterSwitchAndSave = ((await switchAndSaveRes.json()) as { board: DesignBoardEntry }).board;
    expect(afterSwitchAndSave.activeSheetId).toBe(firstSheetId);
    expect(afterSwitchAndSave.frames.map(f => f.code)).toEqual(['1a']);
    expect(afterSwitchAndSave.sheets?.find(s => s.id === secondSheetId)?.frames.find(f => f.code === '2a')?.title).toBe(
      '双栏联动方案（保存并切纸）',
    );

    // Switch back to secondSheetId and verify empty topicKey reuse opens a fresh sheet when active sheet already has frames
    await fetch(`${api}/drafts/${primaryDraftId}/sheets/${secondSheetId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activate: true }),
    });
    const round3EmptyCreateRes = await fetch(`${api}/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '订单工作台第三轮探索（先建纸后推帧）',
        topicKey: 'order-workbench-conv-01',
      }),
    });
    expect(round3EmptyCreateRes.status).toBe(200);
    const round3EmptyBody = (await round3EmptyCreateRes.json()) as { board: DesignBoardEntry; dedupedByTopic?: boolean };
    expect(round3EmptyBody.dedupedByTopic).toBe(true);
    expect(round3EmptyBody.board.sheetCount).toBe(3);
    expect(round3EmptyBody.board.frames).toHaveLength(0);
    const emptyRound3SheetId = round3EmptyBody.board.activeSheetId!;
    // Retrying empty create with topicKey + sheetTitle while active sheet is still empty reuses the active sheet without adding duplicate blank sheets
    const round3RetryEmptyRes = await fetch(`${api}/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '订单工作台第三轮探索（重试幂等）',
        topicKey: 'order-workbench-conv-01',
        sheetTitle: '第三轮空纸重命名幂等',
      }),
    });
    expect(round3RetryEmptyRes.status).toBe(200);
    const round3RetryBody = (await round3RetryEmptyRes.json()) as { board: DesignBoardEntry };
    expect(round3RetryBody.board.sheetCount).toBe(3);
    expect(round3RetryBody.board.activeSheetId).toBe(emptyRound3SheetId);
    await fetch(`${api}/drafts/${primaryDraftId}/sheets/${emptyRound3SheetId}`, { method: 'DELETE' });

    // Copying fromSheetId while supplying additional frames merges both, mints distinct frame IDs per sheet, and remaps note/edge references
    const copyWithExtraRes = await fetch(`${api}/drafts/${primaryDraftId}/sheets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '复制首纸并追加 1b',
        fromSheetId: firstSheetId,
        activate: false,
        frames: [
          {
            id: 'incoming-1b-temp',
            code: '1b',
            title: '首纸衍生对比 1b',
            file: '1b.html',
            width: 1280,
            height: 800,
            html: '<!doctype html><html><body><h1>1b</h1></body></html>',
          },
        ],
        notes: [
          {
            id: 'incoming-note-1b',
            title: '1b 说明',
            definition: '测试补充画框便签引用重映射',
            linkedFrameId: 'incoming-1b-temp',
          },
        ],
        edges: [
          {
            id: 'incoming-edge-1',
            fromNode: '1a',
            toNode: 'incoming-1b-temp',
          },
        ],
      }),
    });
    expect(copyWithExtraRes.status).toBe(201);
    const copiedExtraBody = (await copyWithExtraRes.json()) as {
      board: DesignBoardEntry;
      sheet: {
        id: string;
        frames: Array<{ id: string; code: string }>;
        notes?: Array<{ linkedFrameId?: string }>;
        edges?: Array<{ fromNode: string; toNode: string }>;
      };
    };
    expect(copiedExtraBody.sheet.frames.map(f => f.code)).toEqual(['1a', '1b']);
    const orig1aId = copiedExtraBody.board.sheets?.find(s => s.id === firstSheetId)?.frames[0]?.id;
    const copied1aId = copiedExtraBody.sheet.frames[0]?.id;
    const copied1bId = copiedExtraBody.sheet.frames[1]?.id;
    expect(copied1aId).not.toBe(orig1aId);
    expect(copiedExtraBody.sheet.notes?.at(-1)?.linkedFrameId).toBe(copied1bId);
    expect(copiedExtraBody.sheet.edges?.at(-1)?.fromNode).toBe(copied1aId);
    expect(copiedExtraBody.sheet.edges?.at(-1)?.toNode).toBe(copied1bId);
    // Deciding frame on firstSheetId with explicit sheetId writes comment only to firstSheetId, never to copied sheet
    const decideOnFirstRes = await fetch(
      `${api}/drafts/${primaryDraftId}/frames/${encodeURIComponent(orig1aId!)}/decide`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'comment', sheetId: firstSheetId, comment: '仅写在第一张纸 1a 上' }),
      },
    );
    expect(decideOnFirstRes.status).toBe(201);
    const afterDecideBoard = ((await decideOnFirstRes.json()) as { board: DesignBoardEntry }).board;
    expect(
      afterDecideBoard.sheets?.find(s => s.id === firstSheetId)?.frames[0]?.comments?.[0]?.body,
    ).toBe('仅写在第一张纸 1a 上');
    expect(
      afterDecideBoard.sheets?.find(s => s.id === copiedExtraBody.sheet.id)?.frames[0]?.comments ?? [],
    ).toHaveLength(0);
    await fetch(`${api}/drafts/${primaryDraftId}/sheets/${copiedExtraBody.sheet.id}`, { method: 'DELETE' });

    const addBlankSheetRes = await fetch(`${api}/drafts/${primaryDraftId}/sheets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '第三张试验纸', activate: false }),
    });
    expect(addBlankSheetRes.status).toBe(201);
    const addedSheetBody = (await addBlankSheetRes.json()) as {
      board: DesignBoardEntry;
      sheet: { id: string; title: string };
    };
    expect(addedSheetBody.board.sheetCount).toBe(3);
    const thirdSheetId = addedSheetBody.sheet.id;

    const renameSheetRes = await fetch(`${api}/drafts/${primaryDraftId}/sheets/${thirdSheetId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '第三张已改名纸张', activate: true }),
    });
    expect(renameSheetRes.status).toBe(200);
    const renamedBody = (await renameSheetRes.json()) as { board: DesignBoardEntry };
    expect(renamedBody.board.activeSheetId).toBe(thirdSheetId);
    expect(renamedBody.board.sheets?.find(s => s.id === thirdSheetId)?.title).toBe('第三张已改名纸张');

    const deleteThirdRes = await fetch(`${api}/drafts/${primaryDraftId}/sheets/${thirdSheetId}`, {
      method: 'DELETE',
    });
    expect(deleteThirdRes.status).toBe(200);
    const afterDeleteSheet = (await deleteThirdRes.json()) as { board: DesignBoardEntry };
    expect(afterDeleteSheet.board.sheetCount).toBe(2);
    expect(afterDeleteSheet.board.activeSheetId).toBe(secondSheetId);

    // 4. Lossless duplicate-draft merge via MCP (/drafts-mcp -> cds_draft_merge with deleteSource=true)
    const dupRes = await fetch(`${api}/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '历史遗留重复草稿 V4',
        frames: [
          {
            code: '4a',
            title: '遗留终稿画面',
            file: '4a.html',
            width: 1280,
            height: 800,
            html: '<!doctype html><html><body><h1>遗留终稿 4a</h1></body></html>',
          },
        ],
      }),
    });
    expect(dupRes.status).toBe(201);
    const dupBoardId = ((await dupRes.json()) as { board: DesignBoardEntry }).board.id;

    const mcpMergeRes = await fetch(`${api}/drafts-mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: {
          name: 'cds_draft_merge',
          arguments: {
            draftId: primaryDraftId,
            sourceDraftId: dupBoardId,
            deleteSource: true,
          },
        },
      }),
    });
    expect(mcpMergeRes.status).toBe(200);
    const mcpMergePayload = JSON.parse((await mcpMergeRes.json()).result.content[0].text) as {
      draftId: string;
      sheetCount: number;
      totalFrameCount: number;
      deletedSourceBoardId?: string;
    };
    expect(mcpMergePayload.draftId).toBe(primaryDraftId);
    expect(mcpMergePayload.sheetCount).toBe(3);
    expect(mcpMergePayload.totalFrameCount).toBe(4);
    expect(mcpMergePayload.deletedSourceBoardId).toBe(dupBoardId);

    const checkDeletedDup = await fetch(`${api}/drafts/${dupBoardId}`);
    expect(checkDeletedDup.status).toBe(404);

    // 5. Figma-style multi-sheet Draft card & Studio sheets dialog SSR assertions
    const finalGetRes = await fetch(`${api}/drafts/${primaryDraftId}`);
    const finalDraft = ((await finalGetRes.json()) as { board: DesignBoardEntry }).board;
    const sheetsDialogHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(DesignBoardCanvas, {
          projectId,
          boards: [finalDraft],
          activeBoard: finalDraft,
          presentMode: false,
          canWrite: true,
          panel: 'sheets',
          onSelectBoard: () => {},
          onOpenPanel: () => {},
          onTogglePresent: () => {},
          onOpenDesign: () => {},
          onUpdateBoard: () => {},
        }),
      ),
    );
    expect(sheetsDialogHtml).toContain('data-testid="board-static-title"');
    expect(sheetsDialogHtml).toContain('data-testid="board-sheet-switcher"');
    expect(sheetsDialogHtml).toContain('data-testid="board-all-artifacts-btn"');
    expect(sheetsDialogHtml).not.toContain('data-testid="board-switcher"');
    expect(sheetsDialogHtml).toContain('data-testid="board-sheets-dialog"');
    expect(sheetsDialogHtml).toContain('初稿方案');
    expect(sheetsDialogHtml).toContain('双栏优化方案');
    expect(sheetsDialogHtml).not.toContain('data-testid="board-versions-dialog"');

    // 6. Reviewers endpoint includes systemAccount / system owners so 设置稿件评审人 never shows empty list
    const reviewersRes = await fetch(`${api}/reviewers`);
    expect(reviewersRes.status).toBe(200);
    const reviewersData = (await reviewersRes.json()) as {
      projectId: string;
      reviewers: Array<{ id: string; label: string }>;
    };
    expect(reviewersData.projectId).toBe(projectId);
    expect(reviewersData.reviewers).toEqual([{ id: 'github:inernoro', label: 'inernoro' }]);
    // 7. Apple Mac Trackpad vs Physical Notched Mouse Wheel Gesture Classifier + Safari Pinch Bridge
    expect(detectMacLikePlatform({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe(true);
    expect(detectMacLikePlatform({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe(false);

    // 7a. Fast straight-vertical MacBook trackpad two-finger swipe (deltaX === 0, ramping deltaY 4 -> 18 -> 40 -> 88 -> 52 -> 14)
    // MUST stay 100% locked in 2D pan on every single frame (including deltaY=40 where wheelDeltaY=-120 and deltaY=88 >= 48)
    const macStream = createBoardWheelStreamState();
    const verticalTrackpadFrames = [
      { deltaY: 4, wheelDeltaY: -12, t: 100 },
      { deltaY: 18, wheelDeltaY: -54, t: 108 },
      { deltaY: 40, wheelDeltaY: -120, t: 116 },
      { deltaY: 88, wheelDeltaY: -264, t: 124 },
      { deltaY: 80, wheelDeltaY: -240, t: 132 },
      { deltaY: 52, wheelDeltaY: -156, t: 144 },
      { deltaY: 14, wheelDeltaY: -42, t: 160 },
    ];
    for (const frame of verticalTrackpadFrames) {
      const res = classifyBoardWheelEvent(
        {
          deltaX: 0,
          deltaY: frame.deltaY,
          deltaMode: 0,
          wheelDeltaY: frame.wheelDeltaY,
          timeStamp: frame.t,
          isMac: true,
        },
        macStream,
        'auto',
      );
      expect(res.action).toBe('pan');
      expect(res.source).toBe('trackpad');
      expect(res.panDx).toBe(0);
      expect(res.panDy).toBe(frame.deltaY);
    }

    // 7b. Instant hard flick on Mac trackpad starting at deltaY=62 (wheelDeltaY=-186, non-120 multiple) -> immediate pan
    const hardFlickStream = createBoardWheelStreamState();
    const hardFlickRes = classifyBoardWheelEvent(
      { deltaX: 0, deltaY: 62, deltaMode: 0, wheelDeltaY: -186, timeStamp: 1000, isMac: true },
      hardFlickStream,
      'auto',
    );
    expect(hardFlickRes.action).toBe('pan');
    expect(hardFlickRes.source).toBe('trackpad');

    // 7c. Two-finger pinch on Mac trackpad (ctrlKey: true) or Cmd+scroll (metaKey: true) -> smooth zoom
    const pinchRes = classifyBoardWheelEvent(
      { deltaX: 0, deltaY: -4.5, deltaMode: 0, ctrlKey: true, timeStamp: 1030, isMac: true },
      macStream,
      'auto',
    );
    expect(pinchRes.action).toBe('zoom');
    expect(pinchRes.source).toBe('pinch');
    expect(pinchRes.zoomSensitivity).toBeCloseTo(BOARD_FINE_PINCH_SENSITIVITY, 4);

    // Fine Mac trackpad pinch step & Present mode multiplier bounds [0.5, 3]
    expect(computeBoardPinchZoomStep(-4, 0)).toBeCloseTo(4 * BOARD_FINE_PINCH_SENSITIVITY, 4);
    expect(computeBoardPinchZoomStep(-200, 0)).toBe(BOARD_PINCH_MAX_STEP);
    expect(computeBoardPinchZoomStep(200, 0)).toBe(-BOARD_PINCH_MAX_STEP);
    expect(computeNextPresentZoom(1, -10, 0)).toBeGreaterThan(1.1);
    expect(computeNextPresentZoom(MAX_PRESENT_ZOOM, -100, 0)).toBe(MAX_PRESENT_ZOOM);
    expect(computeNextPresentZoom(MIN_PRESENT_ZOOM, 100, 0)).toBe(MIN_PRESENT_ZOOM);
    expect(computeNextPresentZoomByRatio(1, 1.4)).toBeCloseTo(1.4, 4);
    expect(computeNextPresentZoomByRatio(2.5, 2)).toBe(MAX_PRESENT_ZOOM);
    expect(computeNextPresentZoomByRatio(0.6, 0.5)).toBe(MIN_PRESENT_ZOOM);

    const cmdScrollRes = classifyBoardWheelEvent(
      { deltaX: 0, deltaY: -22, deltaMode: 0, metaKey: true, timeStamp: 1045, isMac: true },
      macStream,
      'auto',
    );
    expect(cmdScrollRes.action).toBe('zoom');
    expect(cmdScrollRes.source).toBe('pinch');

    // 7d. Physical notched mouse wheel from rest (deltaMode=0, deltaX=0, deltaY=100, wheelDeltaY=-120) -> zoom
    const mouseStream = createBoardWheelStreamState();
    const mouseZoomRes = classifyBoardWheelEvent(
      { deltaX: 0, deltaY: 100, deltaMode: 0, wheelDeltaY: -120, timeStamp: 2000, isMac: false },
      mouseStream,
      'auto',
    );
    expect(mouseZoomRes.action).toBe('zoom');
    expect(mouseZoomRes.source).toBe('mouse');

    // Shift + physical mouse wheel -> horizontal pan
    const shiftMousePanRes = classifyBoardWheelEvent(
      { deltaX: 0, deltaY: 100, deltaMode: 0, shiftKey: true, wheelDeltaY: -120, timeStamp: 2050, isMac: false },
      mouseStream,
      'auto',
    );
    expect(shiftMousePanRes.action).toBe('pan');
    expect(shiftMousePanRes.panDx).toBe(100);
    expect(shiftMousePanRes.panDy).toBe(0);

    // Firefox line-mode notched wheel (deltaMode=1) -> zoom
    const ffMouseStream = createBoardWheelStreamState();
    const ffZoomRes = classifyBoardWheelEvent(
      { deltaX: 0, deltaY: 3, deltaMode: 1, timeStamp: 3000, isMac: true },
      ffMouseStream,
      'auto',
    );
    expect(ffZoomRes.action).toBe('zoom');
    expect(ffZoomRes.source).toBe('mouse');
    expect(ffZoomRes.normY).toBe(54);

    // Explicit trackpad & mouse mode locks
    expect(
      classifyBoardWheelEvent(
        { deltaX: 0, deltaY: 120, deltaMode: 0, wheelDeltaY: -120, timeStamp: 4000, isMac: false },
        createBoardWheelStreamState(),
        'trackpad',
      ).action,
    ).toBe('pan');
    expect(
      classifyBoardWheelEvent(
        { deltaX: 0, deltaY: 14, deltaMode: 0, wheelDeltaY: -42, timeStamp: 4100, isMac: true },
        createBoardWheelStreamState(),
        'mouse',
      ).action,
    ).toBe('zoom');

    // SSR & portable HTML contain input-mode button and Safari gesture* pinch support
    expect(sheetsDialogHtml).toContain('data-testid="board-input-mode-btn"');
    const bridgeMarkup = buildBoardFrameRuntimeBridge('__cdsBoardBridge', 'f-1');
    expect(bridgeMarkup).toContain('safari-pinch');
    expect(bridgeMarkup).toContain('lastClientX');
    expect(bridgeMarkup).toContain('safariPinchActive');
    expect(bridgeMarkup).toContain('overscroll-behavior:none');
    const portableMarkup = toPortableDcHtml(finalDraft);
    expect(portableMarkup).toContain('gesturechange');
    expect(portableMarkup).toContain('safari-pinch');

    // 8. Subagent trial ergonomics polish:
    // 8a. /api/design/mcp and /api/projects/:projectId/design/mcp normalize to boards-mcp and serve MCP tools via HTTP
    expect(normalizedDesignPath('/api/design/mcp')).toBe('/api/projects/:projectId/design/boards-mcp');
    expect(normalizedDesignPath('/api/projects/prd-agent/design/mcp')).toBe('/api/projects/:projectId/design/boards-mcp');
    expect(resolveApiLabel('POST', '/api/design/mcp')).toBe('调用草稿 MCP');
    expect(resolveApiLabel('POST', '/api/projects/prd-agent/design/mcp')).toBe('调用草稿 MCP');
    const serverOrigin = new URL(api).origin;
    const projMcpAliasRes = await fetch(`${api}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 801, method: 'tools/list' }),
    });
    expect(projMcpAliasRes.status).toBe(200);
    const globalMcpAliasRes = await fetch(`${serverOrigin}/api/design/mcp?projectId=${encodeURIComponent(projectId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 802, method: 'tools/list' }),
    });
    expect(globalMcpAliasRes.status).toBe(200);

    // 8b. cds_draft_get defaults to single-sheet compact payload (no duplicate sheets[] raw HTML bloat), with includeAllSheets opt-in
    const testHumanActor: DesignActor = {
      id: 'human:inernoro',
      label: 'inernoro',
      kind: 'human',
      permissions: ['read', 'write'],
    };
    const compactGetRpc = await handleDesignBoardMcpRpc(projectId, testHumanActor, boardService, {
      jsonrpc: '2.0',
      id: 81,
      method: 'tools/call',
      params: { name: 'cds_draft_get', arguments: { draftId: primaryDraftId, sheetId: firstSheetId } },
    });
    const compactGetObj = JSON.parse((compactGetRpc.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text);
    expect(compactGetObj.sheets).toBeUndefined();
    expect(Array.isArray(compactGetObj.sheetSummaries)).toBe(true);
    expect(compactGetObj.frames.length).toBeGreaterThan(0);

    const fullGetRpc = await handleDesignBoardMcpRpc(projectId, testHumanActor, boardService, {
      jsonrpc: '2.0',
      id: 82,
      method: 'tools/call',
      params: { name: 'cds_draft_get', arguments: { draftId: primaryDraftId, includeAllSheets: true } },
    });
    const fullGetObj = JSON.parse((fullGetRpc.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text);
    expect(Array.isArray(fullGetObj.sheets)).toBe(true);

    // 8c. upsertNote on a 1280x800 desktop frame at y=60 shifts frame down to keep note y >= 48 and aligns width=1280, plus edge endpoint rebinding
    const noteAlignDraft = await boardService.create(projectId, {
      id: 'agent:key-1',
      label: 'MAP Trial Key',
      kind: 'impl-agent',
      permissions: ['read'],
      ownerUserId: '887766554433221100ffeeddccbbaa99',
    }, {
      title: '便签正坐标与宽度对齐验证',
      empty: true,
    });
    expect(noteAlignDraft.board.ownerLabel).toBe('MAP Trial Key');
    await boardService.upsertFrame(projectId, testHumanActor, noteAlignDraft.board.id, {
      code: 'desk-1',
      title: '桌面一',
      width: 1280,
      height: 800,
      html: '<!doctype html><html><body>Desk 1</body></html>',
    });
    await boardService.upsertFrame(projectId, testHumanActor, noteAlignDraft.board.id, {
      code: 'desk-2',
      title: '桌面二',
      width: 1280,
      height: 800,
      html: '<!doctype html><html><body>Desk 2</body></html>',
    });
    await boardService.upsertFrame(projectId, testHumanActor, noteAlignDraft.board.id, {
      code: 'desk-3',
      title: '桌面三',
      width: 1280,
      height: 800,
      html: '<!doctype html><html><body>Desk 3</body></html>',
    });
    const afterNoteAttach = await boardService.upsertNote(projectId, testHumanActor, noteAlignDraft.board.id, {
      note: { title: '桌面方案说明', definition: '主从双栏', linkedFrameId: 'desk-1' },
      edge: { id: 'flow-main', fromFrameCode: 'desk-1', toFrameCode: 'desk-2', label: '初版指向二' },
    });
    const attachedNote = afterNoteAttach.board.notes?.[0]!;
    expect(attachedNote.y).toBeGreaterThanOrEqual(40);
    expect(attachedNote.width).toBe(1280);
    // Partial update by noteId without repeating linkedFrameId preserves width=1280 & positive y, and edge update by id rebinds endpoints
    const afterNoteUpdate = await boardService.upsertNote(projectId, testHumanActor, noteAlignDraft.board.id, {
      expectedRevision: afterNoteAttach.board.revision,
      note: { id: attachedNote.id, color: 'violet' },
      edge: { id: 'flow-main', fromFrameCode: 'desk-1', toFrameCode: 'desk-3', label: '改绑指向三' },
    });
    expect(afterNoteUpdate.board.notes?.[0]?.width).toBe(1280);
    expect(afterNoteUpdate.board.notes?.[0]?.y).toBeGreaterThanOrEqual(40);
    const desk3Frame = afterNoteUpdate.board.frames.find(f => f.code === 'desk-3')!;
    expect(afterNoteUpdate.board.edges?.[0]?.toNode).toBe(desk3Frame.id);
  });
});
