import { mongoReadMeter } from '../../src/services/mongo-read-meter.js';
import { describe, expect, it, vi } from 'vitest';
import { MongoProjectRevisionStore } from '../../src/services/project-revision-store.js';

const mongo = vi.hoisted(() => ({
  createIndex: vi.fn(),
  find: vi.fn(),
}));

vi.mock('mongodb', () => ({
  MongoClient: class {
    async connect() {}
    async close() {}
    db() { return { collection: () => mongo }; }
  },
}));

const createStore = () => new MongoProjectRevisionStore<{ projectId: string; revision: number }>(
  'mongodb://127.0.0.1:27017', 'test', 'revisions',
);

describe('Mongo 项目修订历史', () => {
  it.each([0, 41])('从版本 %s 续读时限制单批大小并返回全部修订', async (after) => {
    const revisions = Array.from({ length: 75 }, (_, i) => ({ projectId: 'project', revision: after + i + 1 }));
    const cursor = {
      sort: vi.fn().mockReturnThis(),
      batchSize: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValue(revisions),
    };
    mongo.find.mockReturnValue(cursor);
    const store = createStore();
    const read = vi.spyOn(mongoReadMeter, 'read');
    try {
      expect(await store.read('project', after)).toEqual(revisions);
      expect(mongo.find).toHaveBeenLastCalledWith(
        { projectId: 'project', revision: { $gt: after } },
        { projection: { 'assets.base64': 0 } },
      );
      expect(read).toHaveBeenCalledWith('revisions', cursor);
      expect(cursor.sort).toHaveBeenCalledWith({ revision: 1 });
      expect(cursor.batchSize).toHaveBeenCalledTimes(1);
      expect(cursor.batchSize).toHaveBeenCalledWith(32);
    } finally {
      read.mockRestore();
      await store.close();
    }
  });
});

describe('Mongo 项目历史流式读取', () => {
  it.each([undefined, 87])('顺序读取且不用 toArray，历史上界 %s', async (through) => {
    const rows = Array.from({ length: 85 }, (_, i) => ({ projectId: 'p', revision: i + 4 }));
    let closed = false;
    const cursor = {
      sort: vi.fn().mockReturnThis(), batchSize: vi.fn().mockReturnThis(),
      toArray: vi.fn(() => { throw new Error('materialized entire cursor'); }),
      async *[Symbol.asyncIterator]() {
        try { for (const row of rows) if (through === undefined || row.revision <= through) yield row; }
        finally { closed = true; }
      },
    };
    mongo.find.mockReturnValue(cursor);
    const store = createStore();
    const seen: number[] = [];
    try {
      await store.forEachRevision('p', 3, through, item => { seen.push(item.revision); });
      expect(mongo.find).toHaveBeenLastCalledWith({
        projectId: 'p', revision: through === undefined ? { $gt: 3 } : { $gt: 3, $lte: through },
      }, { projection: { 'assets.base64': 0 } });
      expect(seen).toEqual(rows.filter(r => through === undefined || r.revision <= through).map(r => r.revision));
      expect(cursor.sort).toHaveBeenCalledWith({ revision: 1 });
      expect(cursor.batchSize).toHaveBeenCalledWith(2048);
      expect(cursor.toArray).not.toHaveBeenCalled();
      expect(closed).toBe(true);
      closed = false;
      await expect(store.forEachRevision('p', 3, through, () => { throw new Error('stop'); })).rejects.toThrow('stop');
      expect(closed).toBe(true);
    } finally { await store.close(); }
  });
});

describe('跨项目通知批读', () => {
  it('按项目与修订号排列，空项目不额外查询，分片限定范围', async () => {
    const db = createStore();
    const cursor = { sort: vi.fn().mockReturnThis(), batchSize: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValueOnce([{ projectId: 'p0', revision: 1 }, { projectId: 'p0', revision: 2 }])
        .mockResolvedValueOnce([{ projectId: 'p64', revision: 1 }]) };
    mongo.find.mockClear().mockReturnValue(cursor);
    try {
      expect(await db.readMany([])).toEqual(new Map());
      const ids = Array.from({ length: 65 }, (_, i) => 'p' + i);
      const rows = await db.readMany([...ids, 'p0']);
      expect(mongo.find).toHaveBeenCalledTimes(2);
      expect(mongo.find.mock.calls.map(args => args[0].projectId.$in)).toEqual([ids.slice(0, 64), ['p64']]);
      expect(mongo.find.mock.calls[0][0].revision).toEqual({ $gt: 0 });
      expect(cursor.sort).toHaveBeenCalledWith({ projectId: 1, revision: 1 });
      expect(rows.get('p0')?.map(x => x.revision)).toEqual([1, 2]);
      expect(rows.get('p64')).toEqual([{ projectId: 'p64', revision: 1 }]);
      expect(cursor.batchSize).toHaveBeenCalledWith(32);
    } finally { await db.close(); }
  });
});
