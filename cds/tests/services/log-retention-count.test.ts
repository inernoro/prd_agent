import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpLogStore } from '../../src/services/http-log-store.js';
import { ServerEventLogStore } from '../../src/services/server-event-log-store.js';
import { mongoReadMeter } from '../../src/services/mongo-read-meter.js';

afterEach(() => { vi.restoreAllMocks(); });

function logs(total: number) {
  const cursor = {
    sort: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    toArray: vi.fn().mockResolvedValue([{ _id: 'old-a' }, { _id: 'old-b' }]),
  };
  const collection = {
    countDocuments: vi.fn().mockResolvedValue(total),
    find: vi.fn().mockReturnValue(cursor),
    deleteMany: vi.fn().mockResolvedValue({ deletedCount: 2 }),
  };
  return { collection, cursor };
}

for (const [name, Store] of [
  ['HTTP 日志计数', HttpLogStore],
  ['系统事件计数', ServerEventLogStore],
] as const) {
  describe(name, () => {
    const storeWith = (collection: ReturnType<typeof logs>['collection']) => {
      const store = new Store({ uri: 'mongodb://unused', maxDocuments: 1000 });
      return Object.assign(store as unknown as { pruneByCount(): Promise<void> }, { collection });
    };

    it.each([999, 1000, 1002])('精确统计 %i 条，只按原先时间顺序选择超出上限的 ID', async total => {
      const { collection, cursor } = logs(total);
      await storeWith(collection).pruneByCount();
      expect(collection.countDocuments).toHaveBeenCalledTimes(1);
      expect(collection.countDocuments).toHaveBeenCalledWith({}, { hint: '_id_' });
      if (total <= 1000) {
        expect(collection.find).not.toHaveBeenCalled();
        expect(collection.deleteMany).not.toHaveBeenCalled();
        return;
      }
      expect(collection.find).toHaveBeenCalledTimes(1);
      expect(collection.find).toHaveBeenCalledWith({}, { projection: { _id: 1 } });
      expect(cursor.sort).toHaveBeenCalledWith({ ts: 1 });
      expect(cursor.limit).toHaveBeenCalledWith(2);
      expect(collection.deleteMany).toHaveBeenCalledTimes(1);
      expect(collection.deleteMany).toHaveBeenCalledWith({ _id: { $in: ['old-a', 'old-b'] } });
    });

    it('计数出错时不重扫、不删数据，诊断仅记录耗时和失败次数', async () => {
      const { collection } = logs(1002);
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      collection.countDocuments.mockRejectedValueOnce(new Error('fixture-count-failure'));
      await storeWith(collection).pruneByCount();
      expect(warning).toHaveBeenCalledOnce();
      expect(collection.countDocuments).toHaveBeenCalledTimes(1);
      expect(collection.find).not.toHaveBeenCalled();
      expect(collection.deleteMany).not.toHaveBeenCalled();
      const snapshot = mongoReadMeter.snapshot();
      expect(snapshot.current.rows.find(r => r.name === name)).toMatchObject({ errors: 1, documents: 0 });
      expect(JSON.stringify(snapshot)).not.toContain('fixture-count-failure');
    });

    it.each(['count', 'ids'])('连接在 %s 期间切换时丢弃旧结果', async phase => {
      const { collection, cursor } = logs(1002);
      const next = logs(1002).collection;
      const store = storeWith(collection);
      if (phase === 'count') collection.countDocuments.mockImplementationOnce(async () => {
        store.collection = next;
        return 1002;
      });
      else cursor.toArray.mockImplementationOnce(async () => {
        store.collection = next;
        return [{ _id: 'old-a' }];
      });
      await store.pruneByCount();
      expect(collection.deleteMany).not.toHaveBeenCalled();
      expect(next.find).not.toHaveBeenCalled();
      expect(next.deleteMany).not.toHaveBeenCalled();
    });
  });
}
