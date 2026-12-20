import { MongoDesignBoardStore } from '../../src/services/design-board-store.js';
import { describe, expect, it, vi } from 'vitest';
import { DesignBoardService, InMemoryBoardRevisionStore, type DesignBoardCommit } from '../../src/services/design-board.js';
import type { DesignActor } from '../../src/services/design-workspace.js';

const actor: DesignActor = { id: 'one', kind: 'human', label: '甲', permissions: ['read', 'write'], steward: false };
const input = { title: '初稿', visibility: 'team', requestId: 'original' };
async function seed() {
  const store = new InMemoryBoardRevisionStore();
  const writer = new DesignBoardService(store);
  const { board } = await writer.create('p', actor, input);
  const [first] = await store.read('p', 0);
  const change = (revision: number): DesignBoardCommit => ({
    ...first, revision, request: { ...first.request, key: 'next-' + revision },
    board: { ...first.board!, revision, title: '修订' + revision },
  });
  return { store, first, change, id: board.id };
}
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

describe('画板恢复期间的并发访问', () => {
  it('同项目冷读一次，后到者补读首个游标截止后的提交，不阻塞其他项目', async () => {
    const { store, first, change } = await seed();
    const reader = new DesignBoardService(store);
    const hold = latch();
    const read = vi.spyOn(store, 'read').mockImplementationOnce(async () => { await hold.wait; return [first]; });
    const slow = reader.list('p', actor);
    await store.append(change(2));
    const followers = Array.from({ length: 10 }, () => reader.list('p', actor));
    expect(await reader.list('q', actor)).toEqual([]);
    hold.open();
    await slow;
    for (const list of await Promise.all(followers)) expect(list[0].title).toBe('修订2');
    expect(read.mock.calls.filter(([id, n]) => id === 'p' && n === 0)).toHaveLength(1);
    expect((await reader.create('p', actor, input)).reused).toBe(true);
  });

  it('慢的增量返回不能覆盖另一读者已看到的新版，也不能把它的请求回执丢掉', async () => {
    const { store, change } = await seed();
    const reader = new DesignBoardService(store);
    await reader.list('p', actor);
    const hold = latch();
    const read = vi.spyOn(store, 'read').mockImplementationOnce(async () => { await hold.wait; return [change(2)]; });
    const slow = reader.list('p', actor);
    await store.append(change(2));
    await store.append(change(3));
    expect((await reader.list('p', actor))[0].title).toBe('修订3');
    hold.open();
    expect((await slow)[0].title).toBe('修订3');
    await reader.list('p', actor);
    expect(read.mock.calls.at(-1)).toEqual(['p', 3]);
  });

  it.each(['gap', 'foreign', 'repeat'])('不发布损坏的增量，下一次从完整版本重读 %s', async which => {
    const { store, change } = await seed();
    const reader = new DesignBoardService(store);
    await reader.list('p', actor);
    const broken = which === 'foreign' ? { ...change(3), projectId: 'q' } : change(which === 'gap' ? 4 : 2);
    const read = vi.spyOn(store, 'read').mockResolvedValueOnce([change(2), broken]);
    await expect(reader.list('p', actor)).rejects.toThrow(/revision/i);
    expect((await reader.list('p', actor))[0].title).toBe('初稿');
    expect(read.mock.calls.at(-1)).toEqual(['p', 1]);
  });

  it('空画板无需读取设计稿，仍检查项目读取权限，冷读失败后可重新加载', async () => {
    const { store } = await seed();
    const readDesigns = vi.fn(async () => []);
    const reader = new DesignBoardService(store, { readDesigns });
    const read = vi.spyOn(store, 'read').mockRejectedValueOnce(new Error('interrupted'));
    await expect(reader.list('q', { ...actor, permissions: [] })).rejects.toMatchObject({ status: 404 });
    expect(read).not.toHaveBeenCalled();
    await expect(reader.list('q', actor)).rejects.toThrow('interrupted');
    expect(await reader.list('q', actor)).toEqual([]);
    expect(readDesigns).not.toHaveBeenCalled();
    expect(await reader.list('p', actor)).toHaveLength(1);
    expect(readDesigns).toHaveBeenCalledOnce();
  });
});

describe('MongoDB 画板冷读', () => {
  function prepare(index: unknown[], bodies: unknown[]) {
    const find = vi.fn((filter, options) => {
      const rows = options.projection['board.id'] ? index : bodies;
      return {
        sort() { return this; },
        batchSize() { return this; },
        async *[Symbol.asyncIterator]() {
          for (const row of rows) {
            if (row instanceof Error) throw row;
            yield row;
          }
        },
      };
    });
    const store = new MongoDesignBoardStore('unused', 'test', 'cds_design_board_commits');
    Object.defineProperty(store, 'collection', { value: async () => ({ find }) });
    return { store, find };
  }

  it('索引不返回画板正文，按项目和具体版本读取，保留删除和重新创建的顺序及全部回执', async () => {
    const { first, change, id } = await seed();
    const second = change(2);
    second.board!.id = 'BRD-OTHER';
    const deleted = { ...change(3), board: undefined, deletedBoardId: id };
    const again = change(4);
    const rows = [first, second, deleted, again];
    const { store, find } = prepare(rows, [again, second]);
    const snapshot = await store.readCurrent('p');
    expect(snapshot.revision).toBe(4);
    expect([...snapshot.boards.keys()]).toEqual(['BRD-OTHER', id]);
    expect([...snapshot.requests.values()]).toEqual(rows.map(row => row.request));
    expect(find).toHaveBeenCalledTimes(2);
    expect(find.mock.calls[0][1].projection).toEqual({ _id: 0, projectId: 1, revision: 1, request: 1, deletedBoardId: 1, 'board.id': 1 });
    expect(find.mock.calls[1][0]).toEqual({ projectId: 'p', revision: { $in: [2, 4] } });
    expect(snapshot.boards.get(id)?.title).toBe('修订4');
  });

  it.each(['gap', 'duplicate', 'missing', 'wrong-id', 'foreign', 'cut'])('冷读失败不缓存半个画板项目，下一次完整恢复 %s', async which => {
    const { first, change } = await seed();
    const index = which === 'gap' ? [first, change(3)] : [first];
    const body = which === 'foreign' ? { ...first, projectId: 'q' }
      : which === 'wrong-id' ? { ...first, board: { ...first.board, id: 'BRD-X' } } : first;
    const bodies: unknown[] = which === 'missing' ? [] : [body];
    if (which === 'duplicate') bodies.push(first);
    if (which === 'cut') bodies.push(new Error('cursor interrupted'));
    const { store, find } = prepare(index, bodies);
    const reader = new DesignBoardService(store);
    await expect(reader.list('p', actor)).rejects.toThrow();
    index.splice(1);
    bodies.splice(0, bodies.length, first);
    expect((await reader.list('p', actor))[0].id).toBe(first.board!.id);
    expect(find.mock.calls.filter(call => call[1].projection['board.id'])).toHaveLength(2);
  });
});
