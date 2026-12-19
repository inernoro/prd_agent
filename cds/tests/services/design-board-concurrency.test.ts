import { describe, expect, it } from 'vitest';
import { DesignBoardService, InMemoryBoardRevisionStore } from '../../src/services/design-board.js';
import type { DesignActor } from '../../src/services/design-workspace.js';
import { buildBoardZipBytes, toPortableDcHtml } from '../../src/shared/design-board.js';

const project = 'demo';
const one: DesignActor = { id: 'one', kind: 'human', label: '甲', steward: false, permissions: ['read', 'write'] };
const two: DesignActor = { ...one, id: 'two', label: '乙' };

async function fixture() {
  const store = new InMemoryBoardRevisionStore();
  const a = new DesignBoardService(store);
  const b = new DesignBoardService(store);
  const { board } = await a.create(project, one, {
    visibility: 'team', title: '协作', frames: [{ id: 'page', code: 'A', title: '首页', html: '<main>初稿</main>' }],
  });
  return { a, b, board, id: board.id, revision: board.revision! };
}

describe('画板协作', () => {
  it('两个工作区基于同一版改同一屏，只有先提交的生效，另一方须先合并', async () => {
    const { a, b, revision, id } = await fixture();
    const edits = ['甲', '乙'].map(label => ({ code: 'a', html: '<main>' + label + '</main>', expectedRevision: revision }));
    const results = await Promise.allSettled([
      a.upsertFrame(project, one, id, edits[0]),
      b.upsertFrame(project, two, id, edits[1]),
    ]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409, code: 'board_revision_conflict' } });
    const saved = await a.get(project, one, id);
    expect(saved.revision).toBe(revision + 1);
    expect(saved.frames[0].html).toBe(edits[results.findIndex(r => r.status === 'fulfilled')].html);
  });

  it('新增不同代号无需指定修订号，同名、同 ID 和整板覆盖不可跳过检查，原请求可以安全重放', async () => {
    const { a, b, revision, id, board } = await fixture();
    const body = { requestId: 'frame-edit-001', code: 'A', expectedRevision: revision, html: '<main>新稿</main>' };
    await a.upsertFrame(project, one, id, body);
    await b.upsertFrame(project, two, id, { code: 'B', html: '<p>另一个画框</p>' });
    const before = await a.get(project, one, id);
    expect((await a.upsertFrame(project, one, id, body)).reused).toBe(true);
    for (const selector of [{ code: 'a' }, { id: 'page' }]) {
      await expect(b.upsertFrame(project, two, id, { ...selector, title: '旧稿' }))
        .rejects.toMatchObject({ status: 409, code: 'board_revision_required' });
    }
    await expect(b.update(project, two, id, { frames: board.frames }))
      .rejects.toMatchObject({ status: 409, code: 'board_revision_required' });
    await expect(b.upsertFrame(project, two, id, { id: 'page', code: 'B', expectedRevision: before.revision }))
      .rejects.toMatchObject({ status: 409, code: 'board_frame_conflict' });
    expect(await b.get(project, two, id)).toEqual(before);
  });

  it.each(['dc', 'zip'])('旧 %s 回导不能覆盖队友已保存的修改，也不能用新修订号直接重试', async format => {
    const { a, b, revision, id, board } = await fixture();
    const offline = format === 'dc'
      ? { dcHtml: toPortableDcHtml(board) }
      : { zipBase64: Buffer.from(buildBoardZipBytes(board)).toString('base64') };
    const saved = await a.upsertFrame(project, one, id, { code: 'A', html: '<main>新稿</main>', expectedRevision: revision });
    for (const expectedRevision of [undefined, saved.board.revision]) {
      await expect(b.upsertFrame(project, two, id, { ...offline, expectedRevision }))
        .rejects.toMatchObject({ status: 409, code: 'board_revision_conflict' });
    }
    expect(await b.get(project, two, id)).toEqual(saved.board);
    const copy = await b.upsertFrame(project, two, id, { ...offline, mode: 'append' });
    expect(copy.board.frames).toHaveLength(2);
    expect(copy.board.frames[0]).toEqual(saved.board.frames[0]);
  });
});
