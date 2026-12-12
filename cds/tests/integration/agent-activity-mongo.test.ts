import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoAgentActivityStore, type AgentActivityInput } from '../../src/services/agent-activity-store.js';

const uri = process.env.CDS_TEST_MONGO_URI;
if (!uri) console.log('[agent-activity-mongo] 没有 CDS_TEST_MONGO_URI，本机跳过；由 CDS CI 的 Agent Activity MongoDB 任务用真实数据库执行');

describe.skipIf(!uri)('读写记录存进真实 MongoDB', () => {
  const database = `cds_activity_${randomUUID().slice(0, 8)}`;
  let client: MongoClient, store: MongoAgentActivityStore;
  const impl = { id: 'project-key:impl', label: '实现智能体', kind: 'impl-agent' as const };
  const row = (patch: Partial<AgentActivityInput>): AgentActivityInput =>
    ({ projectId: 'p1', keyId: 'impl', actor: impl, kind: 'read', text: '读取了稿件', object: 'DSN-1 V1', designId: 'DSN-1', ok: true, ...patch });
  /** recent 不等写入队列；latest 会等，用它确保都落库了。 */
  const settled = async () => { await store.latest('p1'); };

  beforeAll(async () => {
    client = await new MongoClient(uri!).connect();
    store = await MongoAgentActivityStore.connect(uri!, database);
  });
  afterAll(async () => {
    await store?.close();
    await client?.db(database).dropDatabase();
    await client?.close();
  });

  it('索引都建成：14 天过期、合并唯一、按 Key 和稿件查询', async () => {
    const indexes = await client.db(database).collection('cds_agent_activity').indexes();
    expect(indexes.map(index => index.name).sort()).toEqual(['_id_', 'actor_recent', 'design_recent', 'key_recent', 'merge_bucket', 'ttl_at']);
    expect(indexes.find(index => index.name === 'ttl_at')).toMatchObject({ expireAfterSeconds: 14 * 86_400 });
  });

  it('同时重复读取合并成一条带次数，写入每次一条，轮询不盖住最近写入', async () => {
    store.record(row({ kind: 'write', text: '发布了稿件', ok: false }));
    store.record(row({ kind: 'write', text: '回复了反馈' }));
    store.record(row({ kind: 'write', text: '回复了反馈' }));
    for (let index = 0; index < 10; index++) store.record(row({}));
    await settled();
    const rows = await store.recent('p1', 'impl', 50);
    const reads = rows.filter(item => item.kind === 'read');
    // 正好跨过半小时边界时会分成两条，次数合计不变。
    expect(reads.length).toBeLessThanOrEqual(2);
    expect(reads.reduce((sum, item) => sum + item.count, 0)).toBe(10);
    expect(rows.filter(item => item.kind === 'write')).toHaveLength(3);
    expect(rows[0].at >= rows.at(-1)!.at).toBe(true);
    const latest = (await store.latest('p1')).get(impl.id)!;
    expect(latest.last).toMatchObject({ kind: 'write', text: '回复了反馈', actor: impl });
    expect(latest.activeAt).toBe(latest.last.at);
    expect(Object.keys(rows[0])).not.toContain('bucket');
  });

  it('报到后状态立刻更新，不受短时缓存影响', async () => {
    const before = (await store.latest('p1')).get(impl.id)!.activeAt!;
    await new Promise(resolve => setTimeout(resolve, 20));
    store.record(row({ kind: 'beat', text: '报到，还在做' }));
    expect((await store.latest('p1')).get(impl.id)!.activeAt! > before).toBe(true);
  });

  it('按项目和稿件隔开', async () => {
    store.record(row({ projectId: 'p2', text: '别的项目' }));
    store.record(row({ designId: 'DSN-2', object: 'DSN-2', text: '别的稿件', kind: 'write' }));
    await settled();
    await store.latest('p2');
    expect((await store.forDesign('p1', 'DSN-2', 20)).map(item => item.text)).toEqual(['别的稿件']);
    expect((await store.forDesign('p1', 'DSN-1', 20)).every(item => item.projectId === 'p1' && item.designId === 'DSN-1')).toBe(true);
    expect((await store.recent('p2', 'impl', 20)).map(item => item.text)).toEqual(['别的项目']);
  });
});
