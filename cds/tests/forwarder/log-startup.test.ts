import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HttpLogStore, type HttpLogRecord } from '../../src/services/http-log-store.js';

const db = vi.hoisted(() => ({
  connect: vi.fn(), close: vi.fn(), insertOne: vi.fn(), createIndex: vi.fn(),
  countDocuments: vi.fn(async () => 0),
}));
vi.mock('mongodb', () => ({
  MongoClient: class {
    connect = db.connect;
    close = db.close;
    db() { return { collection: () => db }; }
  },
}));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function sample(id: string, status = 200): Omit<HttpLogRecord, '_id' | 'ts'> {
  return {
    layer: 'forwarder', requestId: id, method: 'POST', path: '/fixture', status,
    durationMs: 10, outcome: status >= 400 ? 'server-error' : 'ok',
    request: { headers: { authorization: 'private-fixture' }, bodyPreview: '{"password":"private-fixture"}' },
    response: {},
  };
}

let store: HttpLogStore;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  db.connect.mockResolvedValue(undefined);
  db.createIndex.mockResolvedValue('ok');
  db.close.mockResolvedValue(undefined);
  store = new HttpLogStore({ uri: 'mongodb://fixture.invalid' });
});
afterEach(async () => {
  await store.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('转发器监听不等待日志库，关闭仍由同一个实例收尾', () => {
  const entry = readFileSync(new URL('../../src/forwarder-main.ts', import.meta.url), 'utf8');
  expect(entry).toContain('activeHttpLogStore?.startInBackground();');
  expect(entry).not.toContain('await activeHttpLogStore.init()');
  expect(entry).toContain('httpLogStore: activeHttpLogStore');
  expect(entry).toContain('activeHttpLogStore.close()');
});

it('断库时仍能查活动请求，首次连接恢复按原顺序补写脱敏样本，索引未完成也能写', async () => {
  const start = gate(), index = gate();
  db.connect.mockReturnValueOnce(start.wait);
  db.createIndex.mockReturnValueOnce(index.wait);
  store.startInBackground();
  store.startInBackground();
  const active = store.beginActive({ ...sample('running'), requestKind: 'user-traffic' });
  expect(store.findActive()[0].requestId).toBe('running');
  store.completeActive(active);
  const at = Date.now();
  store.record(sample('one'));
  store.record({ ...sample('filtered'), method: 'GET', path: '/healthz' });
  store.record(sample('two', 503));
  expect(db.connect).toHaveBeenCalledTimes(1);
  expect(db.insertOne).not.toHaveBeenCalled();
  try {
    await vi.advanceTimersByTimeAsync(30);
    start.open();
    await vi.advanceTimersByTimeAsync(0);
    store.record(sample('three'));
    await store.flush();
    const docs = db.insertOne.mock.calls.map(([doc]) => doc);
    expect(docs.map(v => v.requestId)).toEqual(['one', 'two', 'three']);
    expect(docs[0].ts.getTime()).toEqual(at);
    expect(JSON.stringify(docs)).not.toContain('private-fixture');
    expect(store.findActive()).toEqual([]);
  } finally { index.open(); }
});

it('首次连接失败后只安排一条重试，恢复不重放已入库的记录', async () => {
  db.connect.mockRejectedValueOnce(new Error('private-fixture'));
  store.startInBackground();
  store.record(sample('one'));
  await vi.advanceTimersByTimeAsync(999);
  expect(db.connect).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private-fixture');
  store.record(sample('two'));
  await vi.advanceTimersByTimeAsync(60001);
  expect(db.connect).toHaveBeenCalledTimes(2);
  expect(db.insertOne.mock.calls.map(([doc]) => doc.requestId)).toEqual(['one', 'two']);
});

it('冷启动压力有硬上限，按数量和字节数分别保留错误余量', async () => {
  store.startInBackground();
  for (let i = 0; i < 300; i++) store.record(sample(String(i)));
  for (let i = 0; i < 300; i++) store.record(sample('error-' + i, 500));
  await vi.advanceTimersByTimeAsync(0);
  const docs = db.insertOne.mock.calls.map(([doc]) => doc);
  expect(docs).toHaveLength(256);
  expect(docs.filter(doc => doc.status >= 400)).toHaveLength(64);
  expect(console.warn).toHaveBeenCalledTimes(1);
  await store.close();
  db.insertOne.mockClear();
  store.startInBackground();
  for (let i = 0; i < 300; i++) {
    const row = sample(String(i), i < 150 ? 200 : 503);
    row.request.bodyPreview = row.response.bodyPreview = 'x'.repeat(8192);
    store.record(row);
  }
  await vi.advanceTimersByTimeAsync(0);
  const big = db.insertOne.mock.calls.map(([doc]) => doc);
  expect(big.length).toBeLessThan(192);
  expect(big.reduce((bytes, doc) => bytes + Buffer.byteLength(JSON.stringify(doc)), 0)).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(big.some(doc => doc.status === 503)).toBe(true);
});

it('关闭取消退避，迟到的连接不写库也不重新打开', async () => {
  db.connect.mockRejectedValueOnce(new Error('fixture offline'));
  store.startInBackground();
  await vi.advanceTimersByTimeAsync(1);
  await store.close();
  await vi.advanceTimersByTimeAsync(60000);
  expect(db.connect).toHaveBeenCalledTimes(1);
  const slow = gate();
  db.connect.mockReturnValueOnce(slow.wait);
  store.startInBackground();
  store.record(sample('stop'));
  await store.close();
  slow.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(db.close).toHaveBeenCalledTimes(2);
  expect(db.createIndex).not.toHaveBeenCalled();
  expect(db.insertOne).not.toHaveBeenCalled();
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unsaved=1'));
});

it('索引卡住时关闭只等日志落库，旧索引迟到失败不会为新连接排重试', async () => {
  const index = gate(), insert = gate();
  db.createIndex.mockImplementationOnce(async () => {
    await index.wait;
    throw new Error('obsolete index');
  });
  db.insertOne.mockReturnValueOnce(insert.wait);
  store.startInBackground();
  store.record(sample('finish'));
  await vi.advanceTimersByTimeAsync(0);
  expect(db.createIndex).toHaveBeenCalled();
  expect(db.insertOne).toHaveBeenCalledTimes(1);
  let closed = false;
  const closing = store.close().then(() => { closed = true; });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(db.close).not.toHaveBeenCalled();
    insert.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(true);
    expect(db.close).toHaveBeenCalledTimes(1);
    store.startInBackground();
    await vi.advanceTimersByTimeAsync(0);
    const attempts = db.createIndex.mock.calls.length;
    index.open();
    await vi.advanceTimersByTimeAsync(60000);
    expect(db.createIndex).toHaveBeenCalledTimes(attempts);
    expect(console.warn).not.toHaveBeenCalled();
  } finally { insert.open(); index.open(); await closing; }
});
