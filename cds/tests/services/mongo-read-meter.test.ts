import { expect, it, vi } from 'vitest';
import { MongoReadMeter } from '../../src/services/mongo-read-meter.js';

it.each(['design-library-keys', 'design-library'])('%s 小行不需要每 32 条停一次，仍按耗时让出主线程', async source => {
  let now = 0, seen = 0;
  const callbacks: number[] = [];
  const meter = new MongoReadMeter(() => now);
  const rows = { async *[Symbol.asyncIterator]() { for (let i = 1; i <= 518; i++) yield i; } };
  await meter.scan(source, rows, row => {
    seen = row;
    if (row === 1 || row === 257 || row === 262) setImmediate(() => {
      callbacks.push(seen);
      now += 7;
    });
    if (row === 261) now += 1;
  });
  expect(callbacks).toEqual([256, 261, 517]);
  expect(meter.snapshot().current.rows[0]).toMatchObject({
    documents: 518, totalMs: 22, streamYields: 3, streamYieldMs: 21, count: 1, errors: 0,
  });
});

it('在下一分钟失败时保留已让出的次数和等待，连续读不会继承上一次耗时', async () => {
  let now = 59_999;
  const meter = new MongoReadMeter(() => now);
  const rows = { async *[Symbol.asyncIterator]() { for (let i = 1; i <= 34; i++) yield i; } };
  const stop = new Error('end');
  await expect(meter.scan('design-reviews', rows, row => {
    if (row === 1) setImmediate(() => { now += 12.15; });
    if (row === 33) throw stop;
  })).rejects.toBe(stop);
  await meter.read('design-reviews', { toArray: async () => ['ok'] });
  const result = meter.snapshot();
  expect(result.previous?.rows).toEqual([]);
  expect(result.active).toHaveLength(0);
  for (const frame of [result.startup, result.current]) {
    expect(frame.rows[0]).toMatchObject({ documents: 34, count: 2, errors: 1,
      streamYields: 1, streamYieldMs: 12.2, totalMs: 12.2 });
  }
});

it('网络批次与 CPU 切片独立，满 32 行或耗时 4 毫秒先响应其他请求', async () => {
  let now = 0;
  const meter = new MongoReadMeter(() => now);
  let received = 0, buffered = 0;
  const cursor = {
    bufferedCount: vi.fn(() => buffered),
    async *[Symbol.asyncIterator]() {
      for (const size of [2048, 37, 1]) {
        for (let i = 0; i < size; i++) {
          buffered = size - i - 1;
          yield ++received;
        }
      }
    },
  };
  const other: number[] = [];
  await meter.scan('cds_design_workspace_commits', cursor, n => {
    if (n === 1 || n === 33) setImmediate(() => other.push(received));
    if (n === 34) now += 4;
  });
  expect(other).toEqual([32, 34]);
  expect(cursor.bufferedCount).toHaveBeenCalledTimes(3);
  expect(meter.snapshot().current.rows[0]).toMatchObject({
    count: 1, streamBatches: 3, documents: 2086, maxDocuments: 2086, errors: 0,
  });
});

it('中途失败也只计已消费的非空批，不把普通读当成流式批次', async () => {
  const meter = new MongoReadMeter(() => 0);
  const rows = { bufferedCount: () => 0, async *[Symbol.asyncIterator]() { yield 1; yield 2; yield 3; } };
  await expect(meter.scan('design-reviews', rows, row => {
    if (row === 2) throw new Error('stop');
  })).rejects.toThrow('stop');
  await meter.read('design-reviews', { toArray: async () => [1, 2] });
  await meter.scan('design-reviews', { async *[Symbol.asyncIterator]() {} }, () => {});
  expect(meter.snapshot().startup.rows[0]).toMatchObject({ count: 3, streamBatches: 2, documents: 4, errors: 1 });
});

it('跨窗口的慢读按结束时刻记录，保留启动窗口，不重复拉取或保存正文', async () => {
  let now = 59_900;
  const meter = new MongoReadMeter(() => now);
  const rows = [{ query: 'private-value' }, { query: 'private-record' }];
  let resolve!: (v: typeof rows) => void;
  const cursor = { toArray: vi.fn(() => new Promise<typeof rows>(done => { resolve = done; })) };
  const pending = meter.read('cds_design_workspace_commits', cursor);
  expect(meter.snapshot().active).toEqual([{ name: '设计稿修订', count: 1 }]);
  now = 60_100;
  resolve(rows);
  expect(await pending).toBe(rows);
  expect(cursor.toArray).toHaveBeenCalledTimes(1);
  const first = meter.snapshot();
  expect(first.current.rows).toEqual([{name: '设计稿修订', count: 1, totalMs: 200, maxMs: 200, documents: 2, maxDocuments: 2, errors: 0}]);
  expect(first.active).toEqual([]);
  expect(first.previous?.rows).toEqual([]);
  now = 120_000;
  await meter.read('cds_design_workspace_commits', { toArray: async () => [] });
  const next = meter.snapshot();
  expect(next.previous?.rows).toEqual(first.current.rows);
  expect(next.startup.rows).toEqual(first.current.rows);
  expect(next.startup.durationMs).toBe(120_000);
  expect(next.current.rows[0].documents).toBe(0);
  expect(JSON.stringify(next)).not.toMatch(/private|cds_design/);
  next.startup.rows[0].count = 9;
  now = 400_000;
  expect(meter.snapshot().startup.rows[0].count).toBe(1);
  expect(meter.snapshot().previous?.rows).toEqual([]);
});

it('失败保留原错误，未知来源固定归组，热点统计不输出集合、查询或异常文本', async () => {
  const meter = new MongoReadMeter(() => 300);
  const error = new Error('private-error');
  await expect(meter.read('private', { toArray: () => { throw error; } })).rejects.toBe(error);
  await expect(meter.read('constructor', { toArray: async () => { throw error; } })).rejects.toBe(error);
  for (let i = 0; i < 128; i++) {
    await meter.read('private-' + i, { toArray: async () => [{}, {}] });
  }
  expect(meter.snapshot().current.rows).toMatchObject([{name:'其他集合', count:130, documents:256, maxDocuments:2, errors:2}]);
  expect(meter.snapshot().active).toHaveLength(0);
  expect(JSON.stringify(meter.snapshot())).not.toMatch(/constructor|private/);
});

it('并发独立结束，运行中的计数和单次最大值互不覆盖', async () => {
  let now = 0;
  const meter = new MongoReadMeter(() => now);
  let stop!: () => void;
  const hold = new Promise<void>(resolve => { stop = resolve; });
  const a = meter.read('cds_branches', { toArray: async () => { await hold; return Array(3); } });
  const b = meter.read('cds_branches', { toArray: async () => [1] });
  expect(meter.snapshot().active[0].count).toBe(2);
  now = 10;
  await b;
  expect(meter.snapshot().active[0].count).toBe(1);
  now = 30;
  stop();
  await a;
  expect(meter.snapshot().current.rows).toMatchObject([{name:'分支状态', totalMs:40, maxMs:30, count:2, documents:4, maxDocuments:3}]);
});

it('流式读取按实际到达的行数计量，中断也能结清活跃读数', async () => {
  const meter = new MongoReadMeter(() => 2000);
  let closed = false;
  async function* rows() {
    try {
      for (let i = 0; i < 80; i++) yield i;
    } finally { closed = true; }
  }
  await expect(meter.scan('design-reviews', rows(), row => {
    if (row === 40) throw new Error('partial');
  })).rejects.toThrow('partial');
  expect(closed).toBe(true);
  expect(meter.snapshot()).toMatchObject({ active: [], startup: { rows: [
    { name: '设计评审通知', documents: 41, maxDocuments: 41, count: 1, errors: 1 },
  ] } });
});
