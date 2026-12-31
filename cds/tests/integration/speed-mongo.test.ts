import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SpeedRecorder } from '../../src/services/speed-recorder.js';
import { MongoSpeedStore } from '../../src/services/speed-store.js';
import { SpeedService } from '../../src/services/speed.js';

const uri = process.env.CDS_TEST_MONGO_URI;
describe.skipIf(!uri)('持续优化 · 真实 MongoDB', () => {
  let client: MongoClient;
  let database: string;
  beforeEach(async () => {
    database = 'cds_speed_test_' + randomUUID().slice(0, 8);
    client = await new MongoClient(uri!).connect();
  });
  afterEach(async () => {
    await client.db(database).dropDatabase();
    await client.close();
  });

  it('一个接口当天只有报错时，页面、详情和报告照常打开', async () => {
    const branch = { id: 'imp-main', projectId: 'imp', branch: 'main' };
    const store = new MongoSpeedStore(() => client.db(database));
    store.branchInfo = id => id === branch.id ? branch : undefined;
    const recorder = new SpeedRecorder(store);
    const hit = (path: string, status: number, n: number) => { for (let i = 0; i < n; i++) recorder.observe({ layer: 'master-proxy', method: 'GET', path, status, durationMs: 900, branchId: branch.id,
      response: { headers: { 'content-type': 'application/json' }, bodyBytes: 100 } }); };
    try {
      hit('/api/broken', 503, 3);
      hit('/api/list', 200, 6);
      await recorder.flush();
      // 数据库里这一行没有直方图字段，这正是线上整页 503 的那种行。
      expect(await client.db(database).collection('cds_speed').findOne({ k: 'GET /api/broken' })).not.toHaveProperty('h');

      const service = new SpeedService(store, () => [branch]);
      const project = { id: 'imp', name: '标识中台' };
      const page = await service.overview([project], true);
      expect(page.items.map(i => [i.key, i.state])).toEqual([['GET /api/list', 'slow']]);
      expect((await service.detail(project, 'GET /api/list', true, 'https://cds.example.test')).item.now.n).toBe(6);
      expect(await service.report(project, 'https://cds.example.test')).toContain('/api/list');

      // 第二个网站的同名接口在真实数据库里也各记各的。
      for (let i = 0; i < 6; i++) recorder.observe({ layer: 'forwarder', method: 'GET', path: '/api/list', status: 200, durationMs: 90, branchId: branch.id, site: 'llmgw',
        response: { headers: { 'content-type': 'application/json' }, bodyBytes: 100 } });
      await recorder.flush();
      const split = await new SpeedService(store, () => [branch]).overview([{ ...project, sites: [{ id: 'llmgw', name: '网关' }] }], true);
      expect(split.systems.map(x => [x.id, x.visits])).toEqual([['imp', 6], ['imp~llmgw', 6]]);

      // 后来有了成功访问，从同一行接着累加。
      hit('/api/broken', 200, 6);
      await recorder.flush();
      const later = await new SpeedService(store, () => [branch]).overview([project], true);
      expect(later.items.map(i => i.key).sort()).toEqual(['GET /api/broken', 'GET /api/list', 'llmgw GET /api/list']);
    } finally { await recorder.close(false); }
  });
});
