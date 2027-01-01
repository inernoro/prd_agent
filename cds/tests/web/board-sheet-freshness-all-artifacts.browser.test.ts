import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { DesignBoardService, InMemoryBoardRevisionStore } from '../../src/services/design-board.js';
import { toPortableDcHtml } from '../../src/shared/design-board.js';
import type { DesignActor } from '../../src/services/design-workspace.js';
import {
  collectUnseenSheetFrameCodes,
  detectBackgroundSheetUpdates,
  evaluateBoardSheetsFreshness,
  isBoardFrameFresh,
  markAllSheetsSeenInState,
  markSheetSeenInState,
} from '../../web/src/pages/design-workspace/boardSheetFreshness.js';

const projectId = 'prd-agent';
const humanActor: DesignActor = {
  id: 'basic:admin',
  label: '管理员',
  kind: 'human',
  steward: true,
  permissions: ['read', 'write', 'propose', 'review', 'feedback', 'implementation'],
};
const agentActor: DesignActor = {
  id: 'project-key:agent-1',
  label: 'antigravity-agent',
  kind: 'agent',
  steward: false,
  permissions: ['read', 'write', 'propose'],
};
const collaboratorActor: DesignActor = {
  id: 'basic:alice',
  label: '产品小明',
  kind: 'human',
  steward: false,
  permissions: ['read', 'write', 'propose', 'review', 'feedback'],
};

describe('独立草稿顶栏减法、稿纸新旧与 Agent 改动感知，以及「全部稿件」全景总览回归验证', () => {
  it('后端稿纸元信息按实际改动写入 updatedBy/lastChangeSummary，且未改动纸张时间不被串改；前端新旧/已读游标算法闭环', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());
    const created = await svc.create(projectId, humanActor, {
      id: 'BRD-FRESH1',
      title: '多稿纸协同演进草稿',
      sheetTitle: '首轮结构方案',
      defaultLayout: 'compare-2',
      frames: [
        { code: '01-home', title: '首页现状', width: 1440, height: 900, html: '<!doctype html><html><body><h1>Home</h1></body></html>' },
      ],
    });
    const sheet1UpdatedAtBefore = created.board.sheets![0]!.updatedAt;
    expect(created.board.sheets![0]!.updatedBy?.kind).toBe('human');
    expect(created.board.sheets![0]!.lastChangeSummary).toContain('创建草稿');

    // Wait 15ms so timestamps are strictly ordered
    await new Promise(resolve => setTimeout(resolve, 15));

    // Agent creates sheet-2 without activating, then upserts a frame on sheet-2
    const s2Created = await svc.createSheet(projectId, agentActor, 'BRD-FRESH1', {
      title: '发布中心去横线对照',
      defaultLayout: 'compare-2',
      activate: false,
      frames: [
        { code: '01-rel', title: '发布中心现状', width: 1440, height: 900, html: '<!doctype html><html><body><h1>Release</h1></body></html>' },
      ],
    });
    expect(s2Created.sheet.updatedBy?.kind).toBe('agent');
    expect(s2Created.sheet.lastChangeSummary).toContain('Agent');
    // Sheet 1 timestamp must remain untouched!
    expect(s2Created.board.sheets![0]!.updatedAt).toBe(sheet1UpdatedAtBefore);

    await new Promise(resolve => setTimeout(resolve, 15));
    const afterAgentPush = await svc.upsertFrame(projectId, agentActor, 'BRD-FRESH1', {
      sheetId: s2Created.sheet.id,
      activateSheet: false,
      code: '02-rel-after',
      title: '发布中心改版后',
      width: 1440,
      height: 900,
      html: '<!doctype html><html><body><h1>Release After</h1></body></html>',
    });
    const s2After = afterAgentPush.board.sheets!.find(s => s.id === s2Created.sheet.id)!;
    expect(s2After.updatedBy?.kind).toBe('agent');
    expect(s2After.lastChangeSummary).toContain('02-rel-after');
    expect(s2After.lastChangedFrameCodes).toEqual(['02-rel-after']);
    expect(afterAgentPush.board.sheets![0]!.updatedAt).toBe(sheet1UpdatedAtBefore);

    // listSheets summary endpoint includes updatedBy, lastChangeSummary, lastChangedFrameCodes
    const sheetList = await svc.listSheets(projectId, humanActor, 'BRD-FRESH1');
    const s2Summary = sheetList.sheets.find(s => s.id === s2Created.sheet.id)!;
    expect(s2Summary.updatedBy?.kind).toBe('agent');
    expect(s2Summary.lastChangeSummary).toContain('02-rel-after');
    expect(s2Summary.lastChangedFrameCodes).toContain('02-rel-after');

    // Pure freshness + unread closure checks
    const initialSeen = markSheetSeenInState(
      { baselineAt: sheet1UpdatedAtBefore, seenBySheet: {} },
      'sheet-1',
      sheet1UpdatedAtBefore,
    );
    const evalBeforeRead = evaluateBoardSheetsFreshness(
      afterAgentPush.board.sheets!,
      'sheet-1',
      initialSeen,
      humanActor.id,
    );
    expect(evalBeforeRead.newestSheetId).toBe(s2Created.sheet.id);
    expect(evalBeforeRead.unseenOtherCount).toBe(1);
    expect(evalBeforeRead.byId[s2Created.sheet.id]?.unseen).toBe(true);
    expect(evalBeforeRead.byId[s2Created.sheet.id]?.byAgent).toBe(true);
    expect(evalBeforeRead.byId['sheet-1']?.unseen).toBe(false);

    // Background diff detects Agent change on sheet-2 while viewing sheet-1
    const bgNotices = detectBackgroundSheetUpdates(
      created.board.sheets!,
      afterAgentPush.board.sheets!,
      'sheet-1',
      humanActor.id,
    );
    expect(bgNotices).toHaveLength(1);
    expect(bgNotices[0]!.sheetId).toBe(s2Created.sheet.id);
    expect(bgNotices[0]!.byAgent).toBe(true);

    // Mark all read clears all unread badges
    const clearedSeen = markAllSheetsSeenInState(initialSeen, afterAgentPush.board.sheets!);
    const evalAfterClear = evaluateBoardSheetsFreshness(
      afterAgentPush.board.sheets!,
      'sheet-1',
      clearedSeen,
      humanActor.id,
    );
    expect(evalAfterClear.unseenOtherCount).toBe(0);
    expect(evalAfterClear.byId[s2Created.sheet.id]?.unseen).toBe(false);
    expect(
      isBoardFrameFresh(
        s2After,
        s2After.frames.find(f => f.code === '02-rel-after')!,
        evalAfterClear.byId[s2Created.sheet.id],
        humanActor.id,
      ),
    ).toBe(false);
    // Mark-all baseline uses server sheet timestamp rather than client wall clock
    expect(clearedSeen.baselineAt).toBe(s2After.updatedAt);

    // Regression (Codex 5062811205): bulk update > 8 frames preserves ALL changed codes & stamps all frames
    await new Promise(resolve => setTimeout(resolve, 15));
    const bulkFrames = Array.from({ length: 10 }, (_, i) => ({
      code: `f-${String(i + 1).padStart(2, '0')}`,
      title: `批量画面 ${i + 1}`,
      width: 1440,
      height: 900,
      html: `<!doctype html><html><body><h1>Bulk ${i + 1}</h1></body></html>`,
    }));
    const bulkRes = await svc.replaceFrames(projectId, agentActor, 'BRD-FRESH1', {
      sheetId: s2Created.sheet.id,
      activateSheet: false,
      frames: bulkFrames,
    });
    const s2Bulk = bulkRes.board.sheets!.find(s => s.id === s2Created.sheet.id)!;
    expect(s2Bulk.lastChangedFrameCodes).toHaveLength(10);
    expect(s2Bulk.lastChangedFrameCodes).toContain('f-10');
    expect(s2Bulk.frames.every(f => f.updatedBy?.kind === 'agent')).toBe(true);
    const s2SummaryBulk = (await svc.listSheets(projectId, humanActor, 'BRD-FRESH1')).sheets.find(
      s => s.id === s2Created.sheet.id,
    )!;
    expect(s2SummaryBulk.lastChangedFrameCodes).toHaveLength(10);

    // Regression (Bugbot 5062812376): replaceFrames with per-frame note / sheetTitle change does NOT stamp unchanged frames
    const frameUpdatedAtBeforeNoteEdit = s2Bulk.frames[0]!.updatedAt;
    await new Promise(resolve => setTimeout(resolve, 15));
    const noteOnlyRes = await svc.replaceFrames(projectId, collaboratorActor, 'BRD-FRESH1', {
      sheetId: s2Created.sheet.id,
      activateSheet: false,
      sheetTitle: '发布中心去横线对照（补便签）',
      frames: s2Bulk.frames.map((f, idx) =>
        idx === 0 ? { ...f, note: { title: '仅改便签', text: '不动任何画框内容' } } : f,
      ),
    });
    const s2AfterNoteOnly = noteOnlyRes.board.sheets!.find(s => s.id === s2Created.sheet.id)!;
    expect(s2AfterNoteOnly.updatedBy?.id).toBe(collaboratorActor.id);
    expect(s2AfterNoteOnly.lastChangedFrameCodes).toBeUndefined();
    expect(s2AfterNoteOnly.frames[0]!.updatedAt).toBe(frameUpdatedAtBeforeNoteEdit);
    expect(s2AfterNoteOnly.frames[0]!.updatedBy?.kind).toBe('agent');

    // Regression (Codex 5062811208): dcHtml bundle import stamps sheet & frame freshness provenance
    await new Promise(resolve => setTimeout(resolve, 15));
    const portableBundle = toPortableDcHtml({
      ...noteOnlyRes.board,
      id: 'BRD-EXT99',
      frames: [
        {
          id: 'imp-1',
          code: 'imp-01',
          title: '导入画面',
          file: 'imp-01.html',
          x: 0,
          y: 0,
          width: 1440,
          height: 900,
          html: '<!doctype html><html><body><h1>Imported</h1></body></html>',
        },
      ],
    });
    const bundleImportRes = await svc.upsertFrame(projectId, agentActor, 'BRD-FRESH1', {
      sheetId: s2Created.sheet.id,
      activateSheet: false,
      mode: 'append',
      dcHtml: portableBundle,
    });
    const s2AfterBundle = bundleImportRes.board.sheets!.find(s => s.id === s2Created.sheet.id)!;
    expect(s2AfterBundle.updatedBy?.kind).toBe('agent');
    expect(s2AfterBundle.lastChangedFrameCodes).toContain('imp-01');
    const impFrame = s2AfterBundle.frames.find(f => f.code === 'imp-01')!;
    expect(impFrame.updatedBy?.kind).toBe('agent');

    // Regression (Codex 5062923398): sequential upserts A then B followed by note-only edit keep BOTH A and B unseen against viewer's seen cursor, while older already-seen frames stay quiet
    const seenAtBeforeSeq = markSheetSeenInState(
      { baselineAt: sheet1UpdatedAtBefore, seenBySheet: {} },
      s2Created.sheet.id,
      s2AfterBundle.updatedAt,
    );
    await new Promise(resolve => setTimeout(resolve, 15));
    await svc.upsertFrame(projectId, agentActor, 'BRD-FRESH1', {
      sheetId: s2Created.sheet.id,
      activateSheet: false,
      code: 'seq-a',
      title: '连续更新 A',
      width: 1440,
      height: 900,
      html: '<!doctype html><html><body><h1>Seq A</h1></body></html>',
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    const afterSeqB = await svc.upsertFrame(projectId, agentActor, 'BRD-FRESH1', {
      sheetId: s2Created.sheet.id,
      activateSheet: false,
      code: 'seq-b',
      title: '连续更新 B',
      width: 1440,
      height: 900,
      html: '<!doctype html><html><body><h1>Seq B</h1></body></html>',
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    const s2BeforeTrailingNote = afterSeqB.board.sheets!.find(s => s.id === s2Created.sheet.id)!;
    const afterTrailingNote = await svc.replaceFrames(projectId, collaboratorActor, 'BRD-FRESH1', {
      sheetId: s2Created.sheet.id,
      activateSheet: false,
      sheetTitle: '发布中心（连续更新后补便签）',
      frames: s2BeforeTrailingNote.frames.map((f, idx) =>
        idx === 0 ? { ...f, note: { title: '补充说明', text: '不改动任何画面' } } : f,
      ),
    });
    const seqEval = evaluateBoardSheetsFreshness(
      afterTrailingNote.board.sheets!,
      'sheet-1',
      seenAtBeforeSeq,
      humanActor.id,
    );
    const s2SeqFinal = afterTrailingNote.board.sheets!.find(s => s.id === s2Created.sheet.id)!;
    const s2SeqMeta = seqEval.byId[s2Created.sheet.id]!;
    expect(s2SeqMeta.unseen).toBe(true);
    expect(isBoardFrameFresh(s2SeqFinal, s2SeqFinal.frames.find(f => f.code === 'seq-a')!, s2SeqMeta, humanActor.id)).toBe(true);
    expect(isBoardFrameFresh(s2SeqFinal, s2SeqFinal.frames.find(f => f.code === 'seq-b')!, s2SeqMeta, humanActor.id)).toBe(true);
    expect(isBoardFrameFresh(s2SeqFinal, s2SeqFinal.frames.find(f => f.code === 'imp-01')!, s2SeqMeta, humanActor.id)).toBe(false);
    expect(collectUnseenSheetFrameCodes(s2SeqFinal, s2SeqMeta, humanActor.id)).toEqual(['seq-a', 'seq-b']);

    // Regression (Bugbot 5062948024 + 5062948032 + Codex 5062970204): sequential collaborator reviews on two frames keep BOTH unread
    const seenAfterSeq = markSheetSeenInState(seenAtBeforeSeq, 'sheet-1', sheet1UpdatedAtBefore);
    await new Promise(resolve => setTimeout(resolve, 15));
    await svc.upsertFrame(projectId, humanActor, 'BRD-FRESH1', {
      sheetId: 'sheet-1',
      activateSheet: false,
      code: '02-home-second',
      title: '首页次屏',
      width: 1440,
      height: 900,
      html: '<!doctype html><html><body><h1>Home 2</h1></body></html>',
    });
    const s1AfterSecond = (await svc.get(projectId, humanActor, 'BRD-FRESH1')).sheets!.find(s => s.id === 'sheet-1')!;
    const seenS1Both = markSheetSeenInState(seenAfterSeq, 'sheet-1', s1AfterSecond.updatedAt);
    await new Promise(resolve => setTimeout(resolve, 15));
    await svc.decideFrame(projectId, collaboratorActor, 'BRD-FRESH1', '01-home', { action: 'vote' });
    await new Promise(resolve => setTimeout(resolve, 15));
    const afterSecondVote = await svc.decideFrame(projectId, collaboratorActor, 'BRD-FRESH1', '02-home-second', {
      action: 'vote',
    });
    const reviewEval = evaluateBoardSheetsFreshness(
      afterSecondVote.board.sheets!,
      s2Created.sheet.id,
      seenS1Both,
      humanActor.id,
    );
    const s1Reviewed = afterSecondVote.board.sheets!.find(s => s.id === 'sheet-1')!;
    const s1Meta = reviewEval.byId['sheet-1']!;
    expect(s1Meta.unseen).toBe(true);
    expect(isBoardFrameFresh(s1Reviewed, s1Reviewed.frames.find(f => f.code === '01-home')!, s1Meta, humanActor.id)).toBe(true);
    expect(isBoardFrameFresh(s1Reviewed, s1Reviewed.frames.find(f => f.code === '02-home-second')!, s1Meta, humanActor.id)).toBe(true);

    // Regression (Codex 5062970201): viewer renames unread background sheet from popover without opening it -> Agent's unseen frames stay unread!
    await new Promise(resolve => setTimeout(resolve, 15));
    const renamedWhileUnread = await svc.updateSheet(projectId, humanActor, 'BRD-FRESH1', s2Created.sheet.id, {
      title: '发布中心（后台改名未点开）',
      activate: false,
    });
    const evalAfterSelfRename = evaluateBoardSheetsFreshness(
      renamedWhileUnread.board.sheets!,
      'sheet-1',
      seenAtBeforeSeq,
      humanActor.id,
    );
    const s2Renamed = renamedWhileUnread.board.sheets!.find(s => s.id === s2Created.sheet.id)!;
    const s2RenamedMeta = evalAfterSelfRename.byId[s2Created.sheet.id]!;
    expect(s2RenamedMeta.unseen).toBe(true);
    expect(s2RenamedMeta.byAgent).toBe(true);
    expect(isBoardFrameFresh(s2Renamed, s2Renamed.frames.find(f => f.code === 'seq-a')!, s2RenamedMeta, humanActor.id)).toBe(true);
    expect(isBoardFrameFresh(s2Renamed, s2Renamed.frames.find(f => f.code === 'imp-01')!, s2RenamedMeta, humanActor.id)).toBe(false);
  });

  it('真实 Chromium E2E：独立草稿静默标题改名、后台 Agent 改其他稿纸实时提示与闭环消点、富稿纸浮层排序与「全部稿件」全景总览（含 680x900 / 375x812）', async () => {
    const svc = new DesignBoardService(new InMemoryBoardRevisionStore());
    const created = await svc.create(projectId, humanActor, {
      id: 'BRD-NAV99',
      title: 'CDS 无横线重构总草稿',
      sheetTitle: '首页与左轨减法',
      defaultLayout: 'compare-2',
      referencedByDesignId: 'DSN-9662CF0F',
      frames: [
        {
          code: '01-home-before',
          title: '首页现状',
          width: 1440,
          height: 900,
          html: '<!doctype html><html><body style="margin:0;padding:40px;font-family:sans-serif"><h1>Home Before</h1><button id="demo-toggle" type="button" style="padding:18px 28px;font-size:20px" onclick="var c=(Number(this.dataset.c||0)+1);this.dataset.c=c;this.textContent=\'已交互 \'+c+\' 次\'">未点击</button></body></html>',
        },
        { code: '02-home-after', title: '首页改版', width: 1440, height: 900, html: '<!doctype html><html><body><h1>Home After</h1></body></html>' },
      ],
      notes: [
        { title: '首轮减法原则', definition: '去掉左轨通高竖线', approach: '用 18px 留白分组', tradeoff: '弱化硬边界' },
      ],
    });
    const sheet2 = await svc.createSheet(projectId, humanActor, 'BRD-NAV99', {
      title: '发布中心去横线',
      defaultLayout: 'compare-2',
      activate: false,
      frames: [
        { code: '01-rel-before', title: '发布现状', width: 1440, height: 900, html: '<!doctype html><html><body><h1>Rel Before</h1></body></html>' },
        { code: '02-rel-after', title: '发布改版', width: 1440, height: 900, html: '<!doctype html><html><body><h1>Rel After</h1></body></html>' },
      ],
      notes: [
        { title: '发布主按钮收敛', definition: '仅主目标保留炽橙 CTA', approach: '次目标改为无描边浅底', tradeoff: '更聚焦主路径' },
      ],
    });
    const sheet3 = await svc.createSheet(projectId, humanActor, 'BRD-NAV99', {
      title: '移动端适配方案',
      defaultLayout: 'grid',
      activate: false,
      frames: [
        { code: '01-mob', title: '移动端首屏', width: 375, height: 812, html: '<!doctype html><html><body><h1>Mobile Home</h1></body></html>' },
      ],
    });
    await svc.decideFrame(projectId, humanActor, 'BRD-NAV99', '02-home-after', {
      action: 'select-winner',
    });
    await svc.createShare(projectId, humanActor, 'BRD-NAV99', {
      label: '外部审阅只读链接',
      expiresInHours: 168,
    });
    expect(created.board.id).toBe('BRD-NAV99');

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
              designs: [
                {
                  id: 'DSN-9662CF0F',
                  projectId,
                  designKey: 'cds-borderless',
                  versions: [{ version: 2, title: 'CDS 无横线表面体系正式稿', status: 'reviewing', createdAt: '2026-12-25T10:00:00Z' }],
                },
              ],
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
        if (pathname === `/api/projects/${projectId}/design/boards/BRD-NAV99`) {
          if (req.method() === 'GET') {
            const board = await svc.get(projectId, humanActor, 'BRD-NAV99');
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
            const updated = await svc.update(projectId, humanActor, 'BRD-NAV99', JSON.parse(req.postData() || '{}'));
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ projectId, board: updated.board }),
            });
          }
        }
        const sheetUpdateMatch = /^\/api\/projects\/prd-agent\/design\/boards\/BRD-NAV99\/sheets\/([^/]+)$/.exec(pathname);
        if (sheetUpdateMatch && req.method() === 'PUT') {
          const updated = await svc.updateSheet(
            projectId,
            humanActor,
            'BRD-NAV99',
            decodeURIComponent(sheetUpdateMatch[1]!),
            JSON.parse(req.postData() || '{}'),
          );
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ projectId, board: updated.board, sheet: updated.sheet }),
          });
        }
        if (pathname === '/design') {
          return route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<!doctype html><html data-theme="light"><head><style>${cssContent}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
          });
        }
        const asset = scripts.get(pathname);
        if (asset) {
          return route.fulfill({ status: 200, contentType: 'application/javascript', body: Buffer.from(asset) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      });

      await page.goto('http://127.0.0.1/design?project=prd-agent&board=BRD-NAV99');
      await page.getByTestId('board-canvas-topbar').waitFor();
      await page.getByTestId('board-frame-01-home-before').waitFor();

      // 0. Desktop topbar CTA hierarchy: 「演示」 is sole far-right primary button, 「导出」 lives inside '...' popover
      const ctaAudit = await page.evaluate(() => {
        const presentBtn = document.querySelector<HTMLElement>('[data-testid="board-open-present-btn"]')!;
        const moreTrigger = document.querySelector<HTMLElement>('[data-testid="board-more-tools-trigger"]')!;
        const exportBtn = document.querySelector<HTMLElement>('[data-testid="board-open-export-btn"]')!;
        const inPopover = Boolean(exportBtn.closest('[data-testid="board-more-tools-popover"]'));
        return {
          presentPrimary: presentBtn.classList.contains('db-u-btn--primary'),
          presentText: presentBtn.textContent?.trim() ?? '',
          moreVisible: window.getComputedStyle(moreTrigger).display !== 'none' && moreTrigger.getBoundingClientRect().width > 0,
          exportInPopover: inPopover,
          exportHiddenBeforeOpen: exportBtn.getBoundingClientRect().width === 0,
          presentToRightOfMore: presentBtn.getBoundingClientRect().left >= moreTrigger.getBoundingClientRect().right - 1,
        };
      });
      expect(ctaAudit).toEqual({
        presentPrimary: true,
        presentText: '演示',
        moreVisible: true,
        exportInPopover: true,
        exportHiddenBeforeOpen: true,
        presentToRightOfMore: true,
      });
      await page.getByTestId('board-more-tools-trigger').click();
      await page.getByTestId('board-open-export-btn').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.getByTestId('board-open-export-btn').waitFor({ state: 'hidden' });

      // 0b. 2D Canvas gesture vs single-click interaction:
      // Dragging on frame shield pans canvas WITHOUT activating frame interaction;
      // single-clicking frame shield activates interaction immediately so inner iframe button works!
      const f1Shield = page.locator('[data-testid="board-frame-01-home-before"] .db-frame-hit-shield');
      await f1Shield.waitFor({ state: 'visible' });
      const shieldBox = (await f1Shield.boundingBox())!;
      const startX = shieldBox.x + shieldBox.width * 0.5;
      const startY = shieldBox.y + shieldBox.height * 0.5;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX + 36, startY + 20, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(80);
      expect(await page.getByTestId('board-frame-01-home-before').getAttribute('data-interactive')).toBeNull();
      expect(await page.getByTestId('board-interact-banner').count()).toBe(0);

      // Single-click (no drag) immediately right after inertia pan clears data-moving & activates single-frame interaction
      const shieldBox2 = (await f1Shield.boundingBox())!;
      await page.mouse.click(shieldBox2.x + shieldBox2.width * 0.5, shieldBox2.y + shieldBox2.height * 0.5);
      await page.getByTestId('board-interact-banner').waitFor({ state: 'visible' });
      expect(await page.getByTestId('board-frame-01-home-before').getAttribute('data-interactive')).toBe('true');
      expect(await f1Shield.count()).toBe(0);
      const afterActivateMetrics = await page.evaluate(() => {
        const st = document.querySelector<HTMLElement>('.db-canvas-stage')!;
        const ifr = document.querySelector<HTMLIFrameElement>('[data-testid="board-frame-01-home-before"] iframe.db-frame-iframe')!;
        return {
          stageMoving: st.getAttribute('data-moving'),
          iframePointerEvents: getComputedStyle(ifr).pointerEvents,
        };
      });
      expect(afterActivateMetrics).toEqual({
        stageMoving: null,
        iframePointerEvents: 'auto',
      });
      // Click actual rendered pixel coordinates of #demo-toggle inside the CSS-scaled iframe (real mouse hit-test)
      const clickInsideScaledIframe = async (iframeSelector: string, innerSelector: string) => {
        const frameLoc = page.frameLocator(iframeSelector);
        await frameLoc.locator(innerSelector).waitFor({ state: 'visible' });
        await page.evaluate(
          () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        );
        const localRect = await frameLoc.locator(innerSelector).evaluate(el => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        });
        const pt = await page.evaluate(
          ({ sel, lr }) => {
            const ifr = document.querySelector<HTMLIFrameElement>(sel)!;
            const ir = ifr.getBoundingClientRect();
            const scaleX = ir.width / Math.max(1, ifr.clientWidth);
            const scaleY = ir.height / Math.max(1, ifr.clientHeight);
            return {
              x: ir.left + (lr.left + lr.width / 2) * scaleX,
              y: ir.top + (lr.top + lr.height / 2) * scaleY,
            };
          },
          { sel: iframeSelector, lr: localRect },
        );
        await page.mouse.click(pt.x, pt.y);
      };
      const canvasFrameLoc = page.frameLocator('[data-testid="board-frame-01-home-before"] iframe.db-frame-iframe');
      // Regression (Bugbot 5117215379 & 5117215383): clicking inside an interactive iframe closes an open '...' tools menu,
      // and iframe-forwarded Escape closes the open '...' menu first without prematurely exiting frame interaction!
      await page.getByTestId('board-more-tools-trigger').click();
      await page.getByTestId('board-open-export-btn').waitFor({ state: 'visible' });
      await clickInsideScaledIframe('[data-testid="board-frame-01-home-before"] iframe.db-frame-iframe', '#demo-toggle');
      await expect.poll(() => canvasFrameLoc.locator('#demo-toggle').textContent()).toBe('已交互 1 次');
      await page.getByTestId('board-open-export-btn').waitFor({ state: 'hidden' });

      await page.getByTestId('board-more-tools-trigger').click();
      await page.getByTestId('board-open-export-btn').waitFor({ state: 'visible' });
      await page.evaluate(() => {
        window.postMessage({ __cdsBoardBridge: true, kind: 'escape' }, '*');
      });
      await page.getByTestId('board-open-export-btn').waitFor({ state: 'hidden' });
      expect(await page.getByTestId('board-frame-01-home-before').getAttribute('data-interactive')).toBe('true');

      // Next Escape exits canvas interaction cleanly and restores hit shield
      await page.keyboard.press('Escape');
      await page.getByTestId('board-interact-banner').waitFor({ state: 'detached' });
      await f1Shield.waitFor({ state: 'visible' });

      // 0c. Enter Present mode from topbar primary CTA: 「退出演示」 primary label + immediate first-click interactivity!
      await page.getByTestId('board-open-present-btn').click();
      await page.getByTestId('present-desktop-topbar').waitFor();
      expect((await page.getByTestId('present-exit-btn').textContent())?.trim()).toBe('退出演示');
      expect(await page.locator('.db-present-theater .db-frame-hit-shield').count()).toBe(0);
      const presentFrameLoc = page.frameLocator('.db-present-theater iframe.db-frame-iframe');
      await clickInsideScaledIframe('.db-present-theater iframe.db-frame-iframe', '#demo-toggle');
      await expect.poll(() => presentFrameLoc.locator('#demo-toggle').textContent()).toBe('已交互 1 次');
      // Also verify 960px Present topbar fits 「退出演示」 with zero horizontal overflow
      await page.setViewportSize({ width: 960, height: 760 });
      await page.waitForTimeout(80);
      const present960 = await page.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        exitText: document.querySelector('[data-testid="present-exit-btn"]')?.textContent?.trim() ?? '',
      }));
      expect(present960).toEqual({ overflowX: false, exitText: '退出演示' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(60);
      // Exit Present via primary 「退出演示」 button -> back to 2D canvas cleanly
      await page.getByTestId('present-exit-btn').click();
      await page.getByTestId('board-canvas-topbar').waitFor();
      await page.getByTestId('board-frame-01-home-before').waitFor();

      // 1. No redundant first draft-switcher dropdown; calm static title supports inline rename
      expect(await page.getByTestId('board-switcher').count()).toBe(0);
      expect(await page.getByTestId('board-static-title').textContent()).toContain('CDS 无横线重构总草稿');
      await page.getByTestId('board-static-title').dblclick();
      await page.getByTestId('board-static-title-input').fill('临时取消标题');
      await page.getByTestId('board-static-title-input').press('Escape');
      expect(await page.getByTestId('board-static-title').textContent()).toContain('CDS 无横线重构总草稿');
      expect((await svc.get(projectId, humanActor, 'BRD-NAV99')).title).toBe('CDS 无横线重构总草稿');

      await page.getByTestId('board-static-title').dblclick();
      await page.getByTestId('board-static-title-input').fill('CDS 无横线重构 · 已改名');
      await page.getByTestId('board-static-title-input').press('Enter');
      await expect.poll(() => page.getByTestId('board-static-title').textContent()).toContain('CDS 无横线重构 · 已改名');
      await expect
        .poll(async () => (await svc.get(projectId, humanActor, 'BRD-NAV99')).title)
        .toBe('CDS 无横线重构 · 已改名');
      await page.waitForTimeout(80);

      // 2. Simulate external Agent updating sheet-2 while user is viewing sheet-1 -> triggers unread dot + floating toast
      await new Promise(resolve => setTimeout(resolve, 25));
      await svc.upsertFrame(projectId, agentActor, 'BRD-NAV99', {
        sheetId: sheet2.sheet.id,
        activateSheet: false,
        code: '03-rel-agent-new',
        title: 'Agent 补画定时发布页',
        width: 1440,
        height: 900,
        html: '<!doctype html><html><body><h1>Agent New</h1></body></html>',
      });
      // Fire visibilitychange so board polling runs immediately instead of waiting 6s
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

      await page.getByTestId('board-sheet-unread-badge').waitFor();
      expect(await page.getByTestId('board-sheet-unread-badge').textContent()).toContain('1 页有更新');
      await page.getByTestId('board-agent-update-toast').waitFor();
      expect(await page.getByTestId('board-agent-update-toast').textContent()).toContain('Agent');

      // 3. Open Rich Sheet Popover: verify newest-first ordering puts Agent-updated sheet-2 first, toggle order sort
      await page.getByTestId('board-sheet-switcher').click();
      await page.getByTestId('board-sheet-popover').waitFor();
      const sheetMenu = page.getByTestId('board-sheet-popover');
      expect(await sheetMenu.getAttribute('data-cds-anchored-popover')).toBe('');
      const lightBackground = await sheetMenu.evaluate(el => getComputedStyle(el).backgroundColor);
      expect(lightBackground).not.toBe('rgba(0, 0, 0, 0)');
      const recentOrderIds = await page.locator('[data-testid^="sheet-popover-item-"]').evaluateAll(els =>
        els.map(e => e.getAttribute('data-testid')),
      );
      expect(recentOrderIds[0]).toBe(`sheet-popover-item-${sheet2.sheet.id}`);
      expect(
        await page.getByTestId(`sheet-popover-item-${sheet2.sheet.id}`).getAttribute('data-unseen'),
      ).toBe('true');

      await page.getByTestId('sheet-popover-sort-order').click();
      const seqOrderIds = await page.locator('[data-testid^="sheet-popover-item-"]').evaluateAll(els =>
        els.map(e => e.getAttribute('data-testid')),
      );
      expect(seqOrderIds).toEqual([
        'sheet-popover-item-sheet-1',
        `sheet-popover-item-${sheet2.sheet.id}`,
        `sheet-popover-item-${sheet3.sheet.id}`,
      ]);
      // Close popover via Escape, then click toast "去查看" -> jumps to sheet-2, clears unread badge, pulses updated frame!
      await page.keyboard.press('Escape');
      await page.getByTestId('agent-update-toast-jump').click();
      await page.getByTestId('board-frame-03-rel-agent-new').waitFor();
      expect(await page.getByTestId('board-sheet-unread-badge').count()).toBe(0);
      expect(await page.getByTestId('board-agent-update-toast').count()).toBe(0);
      expect(
        await page.getByTestId('board-frame-03-rel-agent-new').getAttribute('data-just-updated'),
      ).toBe('true');

      // 4. Open 「全部稿件」 All-Artifacts Overview: covers all 3 sheets (6 frames), notes, linked DSN-9662CF0F & share!
      await page.getByTestId('board-all-artifacts-btn').click();
      await page.getByTestId('board-all-artifacts-view').waitFor();
      expect(await page.getByTestId('all-artifacts-linked-strip').textContent()).toContain('DSN-9662CF0F');
      expect(await page.getByTestId('all-artifacts-linked-strip').textContent()).toContain('对外只读分享');
      expect(await page.locator('[data-testid^="all-artifacts-card-"]').count()).toBe(6);

      // Regression (Bugbot 5062812358): clicking "返回当前稿纸" closes overview instead of opening popover
      expect(await page.getByTestId('board-sheet-switcher').textContent()).toContain('返回当前稿纸');
      await page.getByTestId('board-sheet-switcher').click();
      expect(await page.getByTestId('board-all-artifacts-view').count()).toBe(0);
      expect(await page.getByTestId('board-sheet-popover').count()).toBe(0);

      // Re-open overview for remaining checks
      await page.getByTestId('board-all-artifacts-btn').click();
      await page.getByTestId('board-all-artifacts-view').waitFor();

      // Regression (Bugbot 5062812364): searching note text on default "全部画面" tab surfaces matching notes
      await page.getByTestId('all-artifacts-search').fill('去掉左轨通高竖线');
      await page.getByTestId('all-artifacts-search-notes-sec').waitFor();
      expect(await page.getByTestId('all-artifacts-search-notes-sec').textContent()).toContain('首轮减法原则');
      await page.getByTestId('all-artifacts-search').fill('');

      // Regression (Bugbot 5062812379 + 5062812385): while overview hides current sheet-2, Agent updating sheet-2
      // shows visible toast over overview AND keeps sheet-2 marked unseen instead of silently clearing it!
      await new Promise(resolve => setTimeout(resolve, 25));
      await svc.upsertFrame(projectId, agentActor, 'BRD-NAV99', {
        sheetId: sheet2.sheet.id,
        activateSheet: false,
        code: '04-rel-hidden-agent',
        title: '总览期间后台补画',
        width: 1440,
        height: 900,
        html: '<!doctype html><html><body><h1>Hidden Active Update</h1></body></html>',
      });
      // Also simulate human collaborator updating sheet-3 -> badge must NOT claim "Agent 刚改" (Bugbot 5062812360)
      await new Promise(resolve => setTimeout(resolve, 25));
      const latestForCollab = await svc.get(projectId, collaboratorActor, 'BRD-NAV99');
      await svc.upsertFrame(projectId, collaboratorActor, 'BRD-NAV99', {
        sheetId: sheet3.sheet.id,
        activateSheet: false,
        expectedRevision: latestForCollab.revision,
        code: '01-mob',
        title: '移动端首屏（协作者更新）',
        width: 375,
        height: 812,
        html: '<!doctype html><html><body><h1>Mobile Updated By Alice</h1></body></html>',
      });
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

      await page.getByTestId('board-agent-update-toast').waitFor({ state: 'visible' });
      expect(await page.getByTestId('board-sheet-unread-badge').textContent()).toContain('2 页有更新');
      expect(
        await page.getByTestId(`all-artifacts-fresh-badge-${sheet3.sheet.id}-01-mob`).textContent(),
      ).toBe('刚更新');
      expect(
        await page.getByTestId(`all-artifacts-fresh-badge-${sheet2.sheet.id}-04-rel-hidden-agent`).textContent(),
      ).toBe('Agent 刚改');
      await page.getByTestId('agent-update-toast-dismiss').click();

      // Filter by Notes tab (cross-sheet notes)
      await page.getByTestId('all-artifacts-tab-notes').click();
      expect(await page.getByTestId('all-artifacts-notes-list').textContent()).toContain('首轮减法原则');
      expect(await page.getByTestId('all-artifacts-notes-list').textContent()).toContain('发布主按钮收敛');

      // Filter by Linked formal artifacts tab
      await page.getByTestId('all-artifacts-tab-linked').click();
      expect(await page.getByTestId('all-artifacts-linked-list').textContent()).toContain('DSN-9662CF0F');
      expect(await page.getByTestId('all-artifacts-linked-list').textContent()).toContain('外部审阅只读链接');

      // Filter by All -> verify real scaled HTML thumbnails mount in 「全部稿件」, then launch cross-sheet Present (1/7)!
      await page.getByTestId('all-artifacts-tab-all').click();
      await page.locator('[data-testid="board-all-artifacts-view"] iframe.db-live-thumb-iframe').first().waitFor();
      expect(
        await page.locator('[data-testid="board-all-artifacts-view"] iframe.db-live-thumb-iframe').count(),
      ).toBeGreaterThan(0);

      // Click topbar 「演示」 while in 「全部稿件」 -> must launch cross-sheet continuous Present (1 / 7, NOT 1 / 2!)
      await page.getByTestId('board-open-present-btn').click();
      await page.getByTestId('present-frame-counter').waitFor();
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('1 / 7');
      expect(await page.getByTestId('present-scope-all').getAttribute('aria-pressed')).toBe('true');
      // Bottom filmstrip mounts real miniature HTML iframes (no blank white squares)
      await page.locator('[data-testid="present-filmstrip"] iframe.db-live-thumb-iframe').first().waitFor();
      expect(
        await page.locator('[data-testid="present-filmstrip"] iframe.db-live-thumb-iframe').count(),
      ).toBeGreaterThan(0);
      // Advance across sheet boundary: sheet-1 (2 frames) -> 3rd & 4th frame inside sheet-2 cleanly!
      await page.getByTestId('present-next-btn').click();
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('2 / 7');
      await page.getByTestId('present-next-btn').click();
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('3 / 7');
      expect(await page.getByTestId('present-sheet-switcher').getAttribute('data-sheet-id')).toBe(sheet2.sheet.id);
      // The desktop picker stays anchored outside the filtered header and above the stage.
      await page.getByTestId('present-sheet-switcher').click();
      const sheetPopover = page.getByTestId('present-sheet-popover');
      await sheetPopover.getByRole('option').first().click({ trial: true });
      const sheetGeometry = await sheetPopover.evaluate(panel => {
        const rect = panel.getBoundingClientRect();
        const anchor = document.querySelector('[data-testid="present-sheet-switcher"]')!.getBoundingClientRect();
        return {
          fixed: getComputedStyle(panel).position === 'fixed',
          below: rect.top >= anchor.bottom,
          inside: rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth,
          centered: Math.abs((rect.left + rect.right - anchor.left - anchor.right) / 2) <= 1,
        };
      });
      expect(sheetGeometry).toEqual({ fixed: true, below: true, inside: true, centered: true });
      await page.keyboard.press('Escape');
      expect(await page.getByTestId('present-sheet-popover').count()).toBe(0);
      await page.getByTestId('present-sheet-switcher').click();
      await page.getByTestId(`present-sheet-option-${sheet3.sheet.id}`).click();
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('7 / 7');
      await page.getByTestId('present-sheet-switcher').click();
      await page.getByTestId(`present-sheet-option-${sheet2.sheet.id}`).click();
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('3 / 7');
      await page.getByTestId('present-next-btn').click();
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('4 / 7');
      // Natural Chinese label 「当前」 (no awkward 「本纸」) + zero scrollbar height jump on scope toggle
      expect((await page.getByTestId('present-scope-sheet').textContent())?.trim()).toBe('当前');
      const reelMetricsAll = await page.evaluate(() => {
        const dock = document.querySelector<HTMLElement>('[data-testid="present-filmstrip"]');
        const track = dock?.querySelector<HTMLElement>('.db-present-reel-track');
        const sepLabel = dock?.querySelector<HTMLElement>('.db-present-reel-sheet-sep-label');
        const sepStyle = sepLabel ? getComputedStyle(sepLabel) : null;
        return {
          dockHeight: dock ? dock.getBoundingClientRect().height : 0,
          scrollbarThickness: track ? track.offsetHeight - track.clientHeight : -1,
          sepDisplay: sepStyle?.display ?? '',
          sepEllipsis: sepStyle?.textOverflow ?? '',
        };
      });
      expect(reelMetricsAll.scrollbarThickness).toBe(0);
      expect(reelMetricsAll.sepDisplay).toBe('block');
      expect(reelMetricsAll.sepEllipsis).toBe('ellipsis');

      // Narrow from 「全部」 to 「当前」 while on sheet-2's 2nd frame (sheet-2 has 4 frames) -> must stay on 2 / 4 & zero height bounce!
      await page.getByTestId('present-scope-sheet').click();
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-testid="present-scope-sheet"]');
        const counter = document.querySelector('[data-testid="present-frame-counter"]');
        return btn?.getAttribute('aria-pressed') === 'true' && (counter?.textContent ?? '').includes('2 / 4');
      });
      const reelHeightSheet = await page.evaluate(() => {
        const dock = document.querySelector<HTMLElement>('[data-testid="present-filmstrip"]');
        return dock ? dock.getBoundingClientRect().height : 0;
      });
      expect(Math.abs(reelMetricsAll.dockHeight - reelHeightSheet)).toBeLessThanOrEqual(0.5);
      // Bridge message arrow-step from focused iframe must update activePresentKey cleanly (2 / 4 -> 1 / 4)
      await page.evaluate(() => {
        window.postMessage({ __cdsBoardBridge: true, kind: 'arrow-step', key: 'ArrowLeft' }, '*');
      });
      await page.waitForFunction(() =>
        (document.querySelector('[data-testid="present-frame-counter"]')?.textContent ?? '').includes('1 / 4'),
      );
      // Expanding back to 「全部」 keeps us on sheet-2's 1st frame (3 / 7)
      await page.getByTestId('present-scope-all').click();
      await page.waitForFunction(() => {
        const btn = document.querySelector('[data-testid="present-scope-all"]');
        const counter = document.querySelector('[data-testid="present-frame-counter"]');
        return btn?.getAttribute('aria-pressed') === 'true' && (counter?.textContent ?? '').includes('3 / 7');
      });
      // Exit Present -> returns directly back to 「全部稿件」 instead of losing overview context!
      await page.getByTestId('present-exit-btn').click();
      await page.getByTestId('board-all-artifacts-view').waitFor();

      // Search -> single deduplicated topbar present button reflects total cross-sheet frames (7) AND launches from the filtered match (7 / 7, sheet-3)!
      await page.getByTestId('all-artifacts-search').fill('移动端首屏');
      expect(await page.locator('[data-testid^="all-artifacts-card-"]').count()).toBe(1);
      expect(await page.getByTestId('all-artifacts-present-btn').count()).toBe(0);
      expect(await page.getByTestId('board-open-present-btn').textContent()).toContain('7 屏');
      await page.getByTestId('board-open-present-btn').click();
      await page.getByTestId('present-frame-counter').waitFor();
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('7 / 7');
      expect(await page.getByTestId('present-sheet-switcher').getAttribute('data-sheet-id')).toBe(sheet3.sheet.id);
      await page.getByTestId('present-exit-btn').click();
      await page.getByTestId('board-all-artifacts-view').waitFor();
      await page.getByTestId('all-artifacts-search').fill('移动端首屏');
      await page.getByTestId(`all-artifacts-card-${sheet3.sheet.id}-01-mob`).click();
      await page.getByTestId('board-frame-01-mob').waitFor();
      expect(await page.getByTestId('board-all-artifacts-view').count()).toBe(0);

      // 4b. Narrow desktop (960x760): overflow '...' collapses low-freq tools so draft title stays readable (never collapsed to 2 chars!)
      await page.setViewportSize({ width: 960, height: 760 });
      await page.waitForTimeout(100);
      const narrow960 = await page.evaluate(() => {
        const titleEl = document.querySelector<HTMLElement>('[data-testid="board-static-title"]')!;
        const moreEl = document.querySelector<HTMLElement>('[data-testid="board-more-tools-trigger"]')!;
        return {
          titleWidth: Math.round(titleEl.getBoundingClientRect().width),
          moreVisible: window.getComputedStyle(moreEl).display !== 'none' && moreEl.getBoundingClientRect().width > 0,
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      expect(narrow960.overflowX).toBe(false);
      expect(narrow960.moreVisible).toBe(true);
      expect(narrow960.titleWidth).toBeGreaterThan(100);

      // 5. Mobile (375x812): zero redundant dropdown, zero horizontal overflow, clean 2-row topbar + single-row non-overlapping Present header!
      await page.setViewportSize({ width: 375, height: 812 });
      await page.getByTestId('board-mobile-topbar').waitFor();
      await page.waitForTimeout(120);
      const mobileCheck = await page.evaluate(() => ({
        hasOldDraftDropdown: document.querySelectorAll('[data-testid="board-switcher"]').length > 0,
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        hasAllBtn: document.querySelectorAll('[data-testid="board-all-artifacts-btn"]').length === 1,
        hasSheetBtn: document.querySelectorAll('[data-testid="board-sheet-switcher"]').length === 1,
        hasMoreBtn: document.querySelectorAll('[data-testid="board-mobile-more-btn"]').length === 1,
      }));
      expect(mobileCheck).toEqual({
        hasOldDraftDropdown: false,
        overflowX: false,
        hasAllBtn: true,
        hasSheetBtn: true,
        hasMoreBtn: true,
      });

      // Verify Mobile Present mode header has zero physical overlap and opens Bottom Sheet on center pill tap
      await page.getByTestId('board-open-present-btn').click();
      await page.getByTestId('present-mobile-topbar').waitFor();
      const mobilePresentAudit = await page.evaluate(() => {
        const hdr = document.querySelector<HTMLElement>('[data-testid="present-mobile-topbar"]')!;
        const exitRect = hdr.querySelector<HTMLElement>('[data-testid="present-exit-btn"]')!.getBoundingClientRect();
        const centerRect = hdr.querySelector<HTMLElement>('[data-testid="present-sheet-switcher"]')!.getBoundingClientRect();
        const voteRect = hdr.querySelector<HTMLElement>('[data-testid="present-vote-btn"]')!.getBoundingClientRect();
        return {
          hdrHeight: Math.round(hdr.getBoundingClientRect().height),
          noOverlapLeftCenter: exitRect.right <= centerRect.left + 1,
          noOverlapCenterRight: centerRect.right <= voteRect.left + 1,
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      expect(mobilePresentAudit).toEqual({
        hdrHeight: expect.any(Number),
        noOverlapLeftCenter: true,
        noOverlapCenterRight: true,
        overflowX: false,
      });
      expect(mobilePresentAudit.hdrHeight).toBeLessThanOrEqual(54);
      // Verify clicking controls INSIDE mobile present bottom sheet actually fires (not dismissed early by desktop mousedown listener!)
      await page.getByTestId('present-sheet-switcher').click();
      await page.getByTestId('present-mobile-sheet').waitFor();
      expect(await page.getByTestId('present-mobile-sheet').getByRole('listbox').evaluate(list =>
        list.parentElement?.classList.contains('db-mobile-bottom-sheet') &&
        getComputedStyle(list).position === 'static' && list.scrollWidth <= list.clientWidth,
      )).toBe(true);
      await page.getByTestId('present-scope-all').click();
      await page.waitForFunction(() =>
        (document.querySelector('[data-testid="present-scope-all"]')?.getAttribute('aria-pressed') ?? '') === 'true',
      );
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('7 / 7');
      await page.locator('[data-testid="present-mobile-sheet"] [role="option"]').first().click();
      expect(await page.getByTestId('present-mobile-sheet').count()).toBe(0);
      expect(await page.getByTestId('present-frame-counter').textContent()).toContain('1 / 7');
      await page.getByTestId('present-sheet-switcher').click();
      await page.getByTestId('present-mobile-sheet').waitFor();
      await page.keyboard.press('Escape');
      expect(await page.getByTestId('present-mobile-sheet').count()).toBe(0);
      await page.getByTestId('present-exit-btn').click();
      await page.getByTestId('board-mobile-topbar').waitFor();

      await page.locator('html').evaluate(el => el.setAttribute('data-theme', 'dark'));
      await page.getByTestId('board-sheet-switcher').click();
      await sheetMenu.waitFor();
      const mobileSheet = await sheetMenu.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return {
          inside: rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight,
          rect: rect.toJSON(),
          boxSizing: getComputedStyle(el).boxSizing,
          background: getComputedStyle(el).backgroundColor,
        };
      });
      expect(mobileSheet.inside, JSON.stringify(mobileSheet)).toBe(true);
      expect(mobileSheet.background).not.toBe('rgba(0, 0, 0, 0)');
      expect(mobileSheet.background).not.toBe(lightBackground);
      await page.getByTestId('sheet-popover-sort-order').click();
      await page.keyboard.press('Escape');
      await sheetMenu.waitFor({ state: 'detached' });
      expect(await page.getByTestId('board-sheet-switcher').evaluate(el => el === document.activeElement)).toBe(true);

      // Regression (Bugbot 5062857187): mobile overview switcher returns to canvas instead of opening popover
      await page.getByTestId('board-all-artifacts-btn').click();
      await page.getByTestId('board-all-artifacts-view').waitFor();
      expect(await page.getByTestId('board-sheet-switcher').textContent()).toContain('返回当前稿纸');
      await page.getByTestId('board-sheet-switcher').click();
      expect(await page.getByTestId('board-all-artifacts-view').count()).toBe(0);
      expect(await page.getByTestId('board-sheet-popover').count()).toBe(0);

      expect(pageErrors).toEqual([]);
      await context.close();
    } finally {
      await browser.close();
    }
  }, 45_000);
});
