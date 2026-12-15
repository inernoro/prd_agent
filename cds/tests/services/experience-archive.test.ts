import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExperienceArchive } from '../../src/services/experience-archive.js';
import type { EvidenceInput } from '../../src/shared/experience-diagnostics.js';

const mongo = vi.hoisted(() => ({
  connect: vi.fn(), close: vi.fn(), createIndex: vi.fn(), bulkWrite: vi.fn(), find: vi.fn(),
}));

vi.mock('mongodb', async (original) => ({
  ...await original<typeof import('mongodb')>(),
  MongoClient: class {
    connect = mongo.connect;
    close = mongo.close;
    db() { return { collection: () => mongo }; }
  },
}));

const createArchive = () => new ExperienceArchive('mongodb://127.0.0.1:27017', 'test');
const event = (digit: string): EvidenceInput => ({
  id: digit.repeat(32), clientBuild: 'a'.repeat(40), source: 'browser',
  sample: { kind: 'stream', stream: 'cds-events', phase: 'waiting', trace: 'f'.repeat(32),
    view: 'b'.repeat(32), browserAt: 1_700_000_000_000, openedMs: 201,
    firstFrameMs: null, parseMs: null, chars: null },
});

describe('浏览器测量证据归档', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mongo.connect.mockResolvedValue(undefined);
    mongo.close.mockResolvedValue(undefined);
  });

  it('重启后的重传保留原收据，冲突样本既不覆盖也不确认', async () => {
    const archive = createArchive();
    const first = event('1'), second = event('2');
    mongo.bulkWrite.mockResolvedValueOnce({ upsertedCount: 2 }).mockResolvedValueOnce({ upsertedCount: 0 });
    expect(await archive.append([first, second], 'before')).toEqual([first.id, second.id]);
    expect(mongo.createIndex).toHaveBeenCalledWith({ cursor: 1 }, { unique: true });
    const writes = mongo.bulkWrite.mock.calls[0][0];
    const stored = writes.map(({ updateOne: op }: any) => ({ ...op.filter, ...op.update.$setOnInsert }));
    expect(stored[0]).toMatchObject({ ...first, _id: first.id, receivedBuild: 'before' });
    expect(stored[0].cursor < stored[1].cursor).toBe(true);
    await archive.close();
    mongo.find.mockReturnValue({ toArray: async () => stored });
    const changed = { ...second, sample: { ...second.sample, browserAt: 1 } };
    expect(await archive.append([first, changed], 'after')).toEqual([first.id]);
    expect(mongo.bulkWrite.mock.calls[1][0][1]).toEqual({
      updateOne: { filter: { _id: second.id }, upsert: true, update: { $setOnInsert: expect.any(Object) } },
    });
    expect(mongo.connect).toHaveBeenCalledTimes(2);
    await archive.close();
  });

  it('索引、写入或重复收据确认失败时返回错误，后续可重新连接', async () => {
    const archive = createArchive();
    const write = () => archive.append([event('1')], 'build');
    mongo.createIndex.mockRejectedValueOnce(new Error('unavailable'));
    await expect(write()).rejects.toThrow('unavailable');
    expect(mongo.close).toHaveBeenCalledOnce();
    mongo.bulkWrite.mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ upsertedCount: 0 }).mockResolvedValueOnce({ upsertedCount: 1 });
    await expect(write()).rejects.toThrow('timeout');
    mongo.find.mockReturnValue({ toArray: async () => [] });
    await expect(write()).rejects.toThrow(/not yet visible/);
    expect(await write()).toEqual([event('1').id]);
    await archive.close();
  });

  it('按归档顺序分页，不把浏览器时钟当游标，拒绝非法分页参数', async () => {
    const archive = createArchive();
    await expect(archive.read('invalid')).rejects.toThrow(RangeError);
    await expect(archive.read(undefined, 501)).rejects.toThrow(RangeError);
    expect(mongo.connect).not.toHaveBeenCalled();
    const rows = ['1', '2'].map(id => ({ ...event(id), _id: id, cursor: '1700000000000-' + id.repeat(24) }));
    const cursor = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(1)) };
    mongo.find.mockReturnValue(cursor);
    const page = await archive.read(undefined, 1);
    expect(page).toEqual({ rows: [event('1')], next: rows[0].cursor });
    expect(cursor.sort).toHaveBeenCalledWith({ cursor: 1 });
    expect(cursor.limit).toHaveBeenCalledWith(2);
    expect(await archive.read(page.next, 1)).toEqual({ rows: [event('2')] });
    expect(mongo.find).toHaveBeenLastCalledWith({ cursor: { $gt: rows[0].cursor } });
    await archive.close();
  });
});
