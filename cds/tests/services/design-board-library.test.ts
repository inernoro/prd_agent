import { describe, expect, it, vi } from 'vitest';
import { DesignBoardService, InMemoryBoardRevisionStore, type DesignBoardStore } from '../../src/services/design-board.js';
import type { DesignActor } from '../../src/services/design-workspace.js';
import { ensureBoardSheets, materializeBoardWithSheets, type DesignBoardEntry, type DesignBoardFrame } from '../../src/shared/design-board.js';

const project = 'library';
const user: DesignActor = { id: 'reader', kind: 'human', label: '读者', permissions: ['read', 'write'] };
const at = '2026-12-28T00:00:00.000Z';
const frame = (code: string): DesignBoardFrame => ({
  id: code, code, title: code, file: code + '.html', x: 0, y: 0, width: 400, height: 800,
  html: '<h1>正文' + code + '</h1>' + '中'.repeat(120_000),
  comments: [{ id: 'c', label: user.label, actorId: user.id, body: '标注', createdAt: at,
    visualPatch: { tweaks: [], intentNote: 'private-patch' } }],
});
function entry(): DesignBoardEntry {
  const board: DesignBoardEntry = {
    id: 'BRD-ABCDEF', projectId: project, title: '草稿', author: { id: user.id, label: user.label },
    createdAt: at, updatedAt: at, deviceHint: 'mobile', defaultLayout: 'grid', frames: [],
    shares: [{ id: 's', tokenHash: 'private-hash', tokenPrefix: 'p', createdBy: { id: user.id, label: user.label }, createdAt: at, expiresAt: at }],
    activeSheetId: 'second',
    sheets: ['second', 'first'].map((id, i) => ({
      id, title: id, order: 2 - i, createdAt: at, updatedAt: at, deviceHint: 'mobile', defaultLayout: 'row',
      frames: [frame(id)], winnerFrameId: i ? 'gone' : id, lastChangedFrameCodes: [id],
    })),
  };
  return board;
}
function service(board: DesignBoardEntry) {
  const store: DesignBoardStore = {
    readCurrent: async () => ({ revision: 1, boards: new Map([[board.id, board]]), requests: new Map() }),
    read: async () => [], append: async () => false,
  };
  return new DesignBoardService(store);
}

describe('设计库草稿摘要', () => {
  it.each(['active', 'missing', 'legacy'])('%s 投影与详情的纸张、顺序、胜出屏、计数和预览一致', async mode => {
    const b = entry();
    if (mode === 'missing') b.activeSheetId = 'deleted';
    if (mode === 'legacy') { b.frames = [frame('old')]; delete b.sheets; delete b.activeSheetId; }
    const original = structuredClone(b);
    const full = materializeBoardWithSheets(b, ensureBoardSheets(b), b.activeSheetId);
    const svc = service(b);
    const [summary] = await svc.list(project, user, { summary: true });
    expect(summary).toMatchObject({ summaryProjection: true, activeSheetId: full.activeSheetId,
      sheetCount: full.sheetCount, totalFrameCount: full.totalFrameCount, sheetSummaries: full.sheetSummaries,
      defaultLayout: full.defaultLayout, deviceHint: full.deviceHint });
    expect(summary.winnerFrameId).toBe(full.winnerFrameId);
    expect(summary.sheets).toBeUndefined();
    expect(summary.frames[0]).toMatchObject({ id: full.frames[0].id, htmlOmitted: true,
      htmlBytes: Buffer.byteLength(full.frames[0].html!), previewMeta: expect.any(Object) });
    expect(JSON.stringify(summary)).not.toMatch(/private-|正文.{12}中{20}|<h1>/);
    expect(summary.shares![0].tokenHash).toBe('');
    summary.frames[0].comments![0].body = '篡改';
    summary.frames[0].previewMeta!.headings!.push('篡改');
    summary.author.label = '篡改';
    summary.shares![0].createdBy.label = '篡改';
    summary.sheetSummaries![0].title = '篡改';
    const again = await svc.list(project, user, { summary: true });
    expect(JSON.stringify(again)).not.toContain('篡改');
    expect((await svc.list(project, user))[0].frames[0].html).toEqual(full.frames[0].html);
    expect(b).toEqual(original);
  });
  it('冷读和复读都不深拷贝 HTML 或批注补丁', async () => {
    const svc = service(entry());
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      for (let n = 0; n < 2; n++) {
        const [row] = await svc.list(project, user, { summary: true });
        expect(row.frames[0].htmlBytes).toBeGreaterThan(300_000);
      }
      expect(clone.mock.calls.filter(([value]) => /private-patch|<h1>/.test(JSON.stringify(value))).length).toBe(0);
    } finally { clone.mockRestore(); }
  });
  it('写入来自另一个服务实例时立即看到新版本，读者权限逐次核验', async () => {
    const store = new InMemoryBoardRevisionStore();
    const reader = new DesignBoardService(store);
    const writer = new DesignBoardService(store);
    const { board } = await writer.create(project, user, { title: '协作', frames: [{ code: 'a', title: '首页', html: '<main>一</main>' }] });
    const read = async () => (await reader.list(project, user, { summary: true }))[0];
    const old = await read();
    await expect(reader.list(project, { ...user, permissions: [] }, { summary: true })).rejects.toThrow();
    await writer.upsertFrame(project, user, board.id, { code: 'a', html: '<main>第二版</main>', expectedRevision: board.revision });
    const next = await read();
    expect(next.revision).toBeGreaterThan(old.revision!);
    expect(next.frames[0].htmlBytes).toBeGreaterThan(old.frames[0].htmlBytes!);
  });
});
