import type { CdsState } from '../../src/types.js';
import { MongoSplitStateBackingStore } from '../../src/infra/state-store/mongo-split-store.js';
import { RealMongoSplitHandle } from '../../src/infra/state-store/mongo-split-handle.js';
import { MongoEngineeringPlanningStore, type EngineeringPlanningCommit } from '../../src/services/engineering-planning-store.js';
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

  it('restores the latest PRs at the requested revision using the Mongo projection without reading asset bytes', async () => {
    const planning = new MongoEngineeringPlanningStore(uri!, database);
    const projectId = 'planning-history';
    const repository = 'owner/project';
    const at = new Date(0).toISOString();
    const snapshot = (number: number, version: number) => ({
      number, repository, title: 'PR ' + number, url: 'https://github.com/' + repository + '/pull/' + number,
      state: 'open' as const, headSha: 'a'.repeat(40), headBranch: 'feature', author: 'user', openedAt: at, updatedAt: at,
      observation: { action: 'opened' }, decisionRefs: [], debtRefs: [],
      checks: { test: { id: version, action: 'completed', state: 'pass' as const } },
    });
    try {
      const commits: EngineeringPlanningCommit[] = Array.from({ length: 304 }, (_, i) => ({
        projectId, revision: i + 1, debts: [], decisions: [], plans: [], proposals: [], events: [],
        pullRequests: [snapshot(i % 150 + 1, i + 1)],
      }));
      commits[0].assets = [{ id: 'one', mime: 'image/png', base64: 'AQ==' }];
      commits[1].duplicateBaselineRevision = 1;
      commits[1].reportedDuplicatePairs = ['pair'];
      commits[2].request = { key: 'internal:3', internal: true };
      commits[300].pullRequests!.push(snapshot(2, 301));
      await client.db(database).collection('cds_engineering_planning_commits').insertMany([
        ...commits, { ...commits[0], projectId: 'other' },
      ]);
      const seen: EngineeringPlanningCommit[] = [];
      const earlier = await planning.scanPlanning(projectId, 301, row => seen.push(row));
      expect(seen).toHaveLength(301);
      expect(seen[0].assets).toEqual([{ id: 'one', mime: 'image/png' }]);
      expect(seen[1]).toMatchObject({ duplicateBaselineRevision: 1, reportedDuplicatePairs: ['pair'] });
      expect(seen[2].request).toEqual(commits[2].request);
      expect(seen.every((row, i) => row.revision === i + 1 && row.projectId === projectId && !row.pullRequests)).toBe(true);
      expect([...earlier.values()]).toEqual(Array.from({ length: 150 }, (_, i) => snapshot(i + 1, i < 2 ? 301 : 151 + i)));
      const latest = await planning.scanPlanning(projectId, undefined, () => {});
      expect(latest.get(repository + '#2')).toEqual(snapshot(2, 302));
      expect((await planning.read(projectId, 301)).map(row => row.revision)).toEqual([302, 303, 304]);
      expect(await planning.readAsset(projectId, 1, 'one')).toEqual(commits[0].assets[0]);
    } finally { await planning.close(); }
  });

  it('restores a pressured release window from split storage after a real connection change', async () => {
    const handle = new RealMongoSplitHandle({ uri: uri!, databaseName: database });
    const target = new MongoSplitStateBackingStore(handle);
    const at = new Date().toISOString();
    const logs = Array.from({ length: 500 }, (_, i) =>
      ({ seq: 761 + i, at, level: 'info', message: i + '日志'.repeat(45) }));
    const state = {
      projects: [], branches: {}, customEnv: { fixed: 'x'.repeat(12 * 1024 * 1024 - 64 * 1024) },
      releaseRuns: { a: { releaseId: 'a', projectId: 'p', targetId: 't', status: 'success',
        startedAt: at, commitSha: 'b'.repeat(40), seq: 1260, firstEventSeq: 761, logs } },
    } as unknown as CdsState;
    try {
      await target.init();
      target.save(state, [{ kind: 'global' }]);
      await target.flush();
      expect((await handle.globalCollection().findOne({ _id: 'global' }))!.state.releaseRuns!.a.logs).toHaveLength(20);
      expect(await handle.releaseLogWindowsCollection().countDocuments()).toBe(1);
    } finally { await handle.close(); }
    const reader = new RealMongoSplitHandle({ uri: uri!, databaseName: database });
    try {
      const reopened = new MongoSplitStateBackingStore(reader);
      await reopened.init();
      expect(reopened.load()!.releaseRuns!.a).toEqual(state.releaseRuns!.a);
    } finally { await reader.close(); }
  }, 30_000);


  it('项目最近使用时间只写入同项目同一有效密钥，轮换或撤销后不补建', async () => {
    const handle = new RealMongoSplitHandle({ uri: uri!, databaseName: database });
    await handle.connect();
    try {
      const col = client.db(database).collection<{ _id: string; doc: unknown; updatedAt: string }>('cds_projects');
      const at = '2026-12-17T14:00:00.000Z', now = '2026-12-18T14:00:00.000Z';
      const first = { id: 'key1', hash: 'fixture-a', expiresAt: '2027-01-01T00:00:00Z', expiryMode: 'fixed' };
      const next = { id: 'key2', hash: 'fixture-b' };
      const revoked = { id: 'key3', hash: 'fixture-c', revokedAt: at };
      const doc = { name: 'fixture', agentKeys: [next, first, revoked], envChangeLog: [{ op: 'set' }] };
      await col.insertMany(['use-a', 'use-b'].map(_id => ({ _id, doc, updatedAt: at })));
      const stamp = { id: first.id, hash: first.hash, lastUsedAt: now };
      expect(await handle.recordProjectKeyUse('use-a', stamp, now)).toBe(true);
      // Different elements of the array must not satisfy the id and hash predicates separately.
      expect(await handle.recordProjectKeyUse('use-a', { ...stamp, hash: next.hash }, at)).toBe(false);
      expect(await handle.recordProjectKeyUse('use-a', { ...stamp, id: revoked.id, hash: revoked.hash }, at)).toBe(false);
      expect(await handle.recordProjectKeyUse('absent', stamp, now)).toBe(false);
      expect(await col.countDocuments()).toBe(2);
      expect(await col.findOne({ _id: 'use-b' })).toEqual({ _id: 'use-b', doc, updatedAt: at });
      expect(await col.findOne({ _id: 'use-a' })).toEqual({
        _id: 'use-a', updatedAt: now, doc: { ...doc, agentKeys: [next, { ...first, lastUsedAt: now }, revoked] },
      });
    } finally { await handle.close(); }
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
