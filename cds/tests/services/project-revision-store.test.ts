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
    try {
      expect(await store.read('project', after)).toEqual(revisions);
      expect(mongo.find).toHaveBeenLastCalledWith(
        { projectId: 'project', revision: { $gt: after } },
        { projection: { 'assets.base64': 0 } },
      );
      expect(cursor.sort).toHaveBeenCalledWith({ revision: 1 });
      expect(cursor.batchSize).toHaveBeenCalledTimes(1);
      expect(cursor.batchSize).toHaveBeenCalledWith(32);
    } finally {
      await store.close();
    }
  });
});
