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
      expect(cursor.batchSize).toHaveBeenCalledWith(32);
      expect(cursor.toArray).not.toHaveBeenCalled();
      expect(closed).toBe(true);
      closed = false;
      await expect(store.forEachRevision('p', 3, through, () => { throw new Error('stop'); })).rejects.toThrow('stop');
      expect(closed).toBe(true);
    } finally { await store.close(); }
  });
});
