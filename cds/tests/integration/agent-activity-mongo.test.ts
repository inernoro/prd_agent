import { MongoDesignBoardStore } from '../../src/services/design-board-store.js';
import { MongoDesignWorkspaceStore } from '../../src/services/design-review-notices.js';
import { mongoReadMeter } from '../../src/services/mongo-read-meter.js';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoProjectRevisionStore } from '../../src/services/project-revision-store.js';
import type { CdsState } from '../../src/types.js';
import { MongoSplitStateBackingStore } from '../../src/infra/state-store/mongo-split-store.js';
import { RealMongoSplitHandle } from '../../src/infra/state-store/mongo-split-handle.js';
import { MongoEngineeringPlanningStore, type EngineeringPlanningCommit } from '../../src/services/engineering-planning-store.js';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { MongoSpeedStore } from '../../src/services/speed-store.js';
import { SpeedRecorder } from '../../src/services/speed-recorder.js';
import { SpeedService } from '../../src/services/speed.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

  it('validates every request from a covering index before reusing a project card checkpoint', async () => {
    const db = client.db(database);
    const name = 'cds_library_fixture';
    const projectId = 'library';
    const journal = db.collection(name);
    const cache = db.collection<{ _id: string; body: string; revision: number; expiresAt: Date }>(name + '_library_cache');
    const revisions = Array.from({ length: 2050 }, (_, i) => ({ projectId, revision: i + 1,
      request: { key: 'k' + i, fingerprint: 'r' + i }, assets: [{ id: 'ignored', base64: 'do not cache' }] }));
    await journal.insertMany([...revisions, { ...revisions[0], projectId: 'other' }]);
    const store = new MongoDesignWorkspaceStore(uri!, database, name);
    try {
      await store.saveLibrary('other', 1, () => { throw new Error('small history'); });
      await store.saveLibrary(projectId, revisions.length, () => 'summary');
      expect(await cache.countDocuments()).toBe(1);
      expect(await cache.findOne()).not.toHaveProperty('assets');
      expect((await cache.indexes()).some(index => index.expireAfterSeconds === 0)).toBe(true);
    } finally { await store.close(); }
    const restart = new MongoDesignWorkspaceStore(uri!, database, name);
    try {
      const revision = revisions.length;
      expect(await restart.loadLibrary('other')).toBeUndefined();
      expect(await restart.loadLibrary(projectId)).toEqual({ revision, body: 'summary' });
      const index = { projectId: 1, revision: 1, 'request.fingerprint': 1, 'request.key': 1 };
      const plan = await journal.find({ projectId, revision: { $gt: 0, $lte: revision } },
        { projection: { _id: 0, revision: 1, 'request.fingerprint': 1, 'request.key': 1 }, hint: index })
        .sort({ revision: 1 }).explain('executionStats');
      expect(plan.executionStats).toMatchObject({ nReturned: revision, totalDocsExamined: 0 });
      await journal.insertOne({ projectId, revision: revision + 1, request: { key: 'tail', fingerprint: 'tail' } });
      expect(await restart.loadLibrary(projectId)).toEqual({ revision, body: 'summary' });
      await journal.updateOne({ projectId, revision: 11 }, { $set: { 'request.fingerprint': 'changed' } });
      expect(await restart.loadLibrary(projectId)).toBeUndefined();
      await journal.updateOne({ projectId, revision: 11 }, { $set: { 'request.fingerprint': 'r10' } });
      await cache.updateOne({ _id: projectId }, { $set: { body: 'invalid' } });
      expect(await restart.loadLibrary(projectId)).toBeUndefined();
      await restart.saveLibrary(projectId, revision, () => 'summary');
      await journal.deleteOne({ projectId, revision: 1000 });
      await expect(restart.loadLibrary(projectId)).rejects.toThrow('Invalid library revision');
      await cache.updateOne({ _id: projectId }, { $set: { expiresAt: new Date(0) } });
      expect(await restart.loadLibrary(projectId)).toBeUndefined();
    } finally { await restart.close(); }
  });

  it('completes a progressing multi-batch proof even when consumption crosses the first 1.5 s', async () => {
    const db = client.db(database);
    const name = 'cds_library_progress';
    const projectId = 'multi-batch';
    const journal = db.collection(name);
    const revision = 11_971;
    await journal.insertMany(Array.from({ length: revision }, (_, i) => ({
      projectId, revision: i + 1, request: { key: 'key' + i, fingerprint: String(i) },
    })));
    // Exercise the actual driver deadline on getMore. Each batch arrives in
    // time. The consumer yields to other work between batches.
    const scan = mongoReadMeter.scan.bind(mongoReadMeter);
    const visits: number[] = [];
    const spy = vi.spyOn(mongoReadMeter, 'scan').mockImplementation(async (source, cursor, visit) => {
      if (source !== 'design-library-keys') return scan(source, cursor, visit);
      const index = visits.push(0) - 1;
      async function* busy() {
        for await (const item of cursor) {
          yield item;
          const seen = ++visits[index];
          if (index < 2 && seen <= 6144 && seen % 2048 === 0) await delay(520);
        }
      }
      return scan(source, busy(), visit);
    });
    const store = new MongoDesignWorkspaceStore(uri!, database, name);
    const next = new MongoDesignWorkspaceStore(uri!, database, name);
    try {
      await store.saveLibrary(projectId, revision, () => 'projection');
      await store.close();
      expect(await next.loadLibrary(projectId)).toEqual({ revision, body: 'projection' });
      expect(visits).toEqual([revision, revision]);
      await journal.updateOne({ projectId, revision: 6145 }, { $set: { 'request.key': 'different' } });
      expect(await next.loadLibrary(projectId)).toBeUndefined();
      expect(visits[2]).toBe(revision);
    } finally {
      spy.mockRestore();
      await Promise.all([store.close(), next.close()]);
    }
  }, 20_000);

  it('restores large card histories across restarts within the stored limit and rejects changed bytes', async () => {
    const db = client.db(database);
    const name = 'cds_library_large';
    const projectId = 'large';
    const n = 1030;
    await db.collection(name).insertMany(Array.from({ length: n }, (_, i) => ({ projectId, revision: i + 1,
      request: { key: 'key' + i, fingerprint: String(i) } })));
    const cache = db.collection<{ _id: string; body: string }>(name + '_library_cache');
    const body = JSON.stringify(Array.from({ length: n }, (_, i) => ({ version: i, note: '设计'.repeat(900) })));
    const limit = 4 * 1024 * 1024;
    expect(Buffer.byteLength(body)).toBeGreaterThan(limit);
    const store = new MongoDesignWorkspaceStore(uri!, database, name);
    try {
      await store.saveLibrary(projectId, n, () => body);
      const saved = await cache.findOne({ _id: projectId });
      expect(saved).not.toBeNull();
      expect(Buffer.byteLength(saved!.body)).toBeLessThanOrEqual(limit);
    } finally { await store.close(); }
    const next = new MongoDesignWorkspaceStore(uri!, database, name);
    try {
      const restore = async () => (await next.loadLibrary(projectId))?.body === body;
      expect(await restore()).toBe(true);
      await cache.updateOne({ _id: projectId }, { $set: { body: 'damaged' } });
      expect(await next.loadLibrary(projectId)).toBeUndefined();
    } finally { await next.close(); }
  });

  it('restores only live board bodies across batches and retains earlier handoffs and replay receipts', async () => {
    const name = 'cds_design_board_commits';
    const store = new MongoDesignBoardStore(uri!, database, name);
    const projectId = 'board-one';
    try {
      const commits = Array.from({ length: 70 }, (_, i) => ({
        projectId, revision: i + 1,
        request: { key: 'r' + i, fingerprint: String(i), result: { type: 'edit', boardId: 'b' + i },
          ...(i === 0 && { pendingBriefPromotion: { title: 'original' } }) },
        board: { id: 'b' + (i % 35), title: 'at' + (i + 1), frames: [{ html: '<p>content</p>' }] },
      }));
      const collection = client.db(database).collection(name);
      await collection.insertMany([
        ...[...commits].reverse(), { ...commits[0], projectId: 'other' },
        { projectId, revision: 71, deletedBoardId: 'b3', request: { key: 'del' } },
        { projectId, revision: 72, deletedBoardId: 'b6', request: { key: 'retire' } },
        { ...commits[3], revision: 73, request: { key: 'again' } },
      ]);
      const restored = await store.readCurrent(projectId);
      expect(restored.revision).toBe(73);
      expect(restored.requests.size).toBe(73);
      expect(restored.requests.get('r0')).toEqual(commits[0].request);
      expect(restored.boards.size).toBe(34);
      expect(restored.boards.get('b0')).toEqual(commits[35].board);
      expect(restored.boards.has('b6')).toBe(false);
      expect([...restored.boards.values()].at(-1)).toEqual(commits[3].board);
      const old: string[] = [];
      await store.forEachRevision(projectId, 0, 1, row => old.push(row.board!.title));
      expect(old).toEqual(['at1']);
      await collection.insertOne({ projectId, revision: 75, deletedBoardId: 'b1' });
      await expect(store.readCurrent(projectId)).rejects.toThrow(/revision/);
    } finally { await store.close(); }
  });

  it('keeps projected design notices in revision order and excludes workspace bodies', async () => {
    const design = new MongoDesignWorkspaceStore(uri!, database, 'cds_design_workspace_commits');
    const projectId = 'design-one';
    try {
      const commits = Array.from({ length: 68 }, (_, i) => ({
        projectId, revision: i + 1, request: { body: 'private' }, assets: [{ base64: 'private' }],
        ...(i % 3 ? { design: { id: 'one', version: { title: 'notice', version: i + 1, delivery: { body: 'private' } },
          reviewers: [{ id: 'actor', label: 'private' }], comment: { body: 'private' }, unfreeze: { version: 1, reason: 'private' },
          reviewRequested: false, frozen: 1, notifyReviewersAt: '2026-01-01T00:00:00Z' } } : {}),
      }));
      await client.db(database).collection('cds_design_workspace_commits').insertMany([
        ...commits.reverse(), { projectId: 'other', revision: 3 },
      ]);
      const seen: Array<{ projectId: string; revision: number }> = [];
      await design.readReviews(projectId, 2, row => seen.push(row));
      expect(seen).toHaveLength(66);
      expect(seen.every((row, i) => row.revision === i + 3 && row.projectId === projectId)).toBe(true);
      expect(seen[0]).toEqual({ projectId, revision: 3, design: { id: 'one',
        version: { version: 3, title: 'notice' }, reviewers: [{ id: 'actor' }], reviewRequested: false, frozen: 1,
        unfreeze: { version: 1 }, notifyReviewersAt: '2026-01-01T00:00:00Z' } });
      expect(seen[1]).toEqual({ projectId, revision: 4 });
      expect(JSON.stringify(seen)).not.toContain('private');
      const delta: typeof seen = [];
      await design.readReviewsMany(new Map([[projectId, 66], ['other', 2], ['empty', 0]]), row => delta.push(row));
      expect(delta.filter(r => r.projectId === projectId)).toEqual(seen.slice(-2));
      expect(delta.filter(r => r.projectId === 'other')).toEqual([{ projectId: 'other', revision: 3 }]);
      expect(delta).toHaveLength(3);
      expect(JSON.stringify(delta)).not.toContain('private');
    } finally { await design.close(); }
  });

  it('reads only the requested projects and observes an approver removal on the next batch', async () => {
    const access = new MongoProjectRevisionStore<{ projectId: string; revision: number; approverId: string | null }>(
      uri!, database, 'cds_preview_access_requests');
    const projects = Array.from({ length: 22 }, (_, i) => 'notice-' + i);
    try {
      expect((await access.readMany(projects)).size).toBe(0);
      for (const projectId of [projects[3], 'unrelated']) {
        await access.append({ projectId, revision: 1, approverId: 'one' });
      }
      const assigned = await access.readMany(projects);
      expect([...assigned.keys()]).toEqual([projects[3]]);
      expect(assigned.get(projects[3])?.[0].approverId).toBe('one');
      await access.append({ projectId: projects[3], revision: 2, approverId: null });
      expect((await access.readMany(projects)).get(projects[3])?.map(row => row.approverId)).toEqual(['one', null]);
    } finally { await access.close(); }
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

  it('接口耗时：两个进程同时写同一行也只累加，转发进程的行能补上项目，标准存得住', async () => {
    const db = client.db(database);
    const at = Date.UTC(2026, 11, 20, 4), now = () => at;
    const master = new MongoSpeedStore(() => db), forwarder = new MongoSpeedStore(() => db);
    master.branchInfo = id => ({ projectId: 'imp', branch: id, commit: 'abc' });
    const recorders = [new SpeedRecorder(master, now), new SpeedRecorder(forwarder, now)];
    for (const round of [1, 2]) {
      for (const r of recorders) for (let i = 0; i < 5; i++) r.observe({ layer: 'forwarder', method: 'GET', path: '/v1.0/List', status: 200, durationMs: 900 * round,
        branchId: 'main', response: { headers: { 'content-type': 'application/json' } } } as never);
      recorders[1].observe({ layer: 'forwarder', method: 'GET', path: '/only/forwarder', status: 200, durationMs: 10,
        branchId: 'main', response: { headers: { 'content-type': 'application/json' } } } as never);
      await Promise.all(recorders.map(r => r.flush()));
    }
    const day = await master.read({ from: at - 86_400_000, to: at + 86_400_000 });
    expect(day.map(d => [d.k, d.n, Object.values(d.h).reduce((a, b) => a + b, 0)]).sort()).toEqual([['GET /only/forwarder', 2, 2], ['GET /v1.0/List', 20, 20]]);
    const row = (await master.read({ from: at - 86_400_000, to: at + 86_400_000, keys: ['GET /v1.0/List'] }))[0];
    expect(row.last).toHaveLength(20);
    expect(row.last!.every(([t], i, all) => i === 0 || t >= all[i - 1][0])).toBe(true);
    recorders[0].observe({ layer: 'forwarder', method: 'GET', path: '/v1.0/List', status: 200, durationMs: 7, branchId: 'main', response: { headers: { 'content-type': 'application/json' } } } as never);
    expect(day.find(d => d.k === 'GET /only/forwarder')!.p).toBeUndefined();
    await master.adopt([{ id: 'main', projectId: 'imp', branch: 'main' }], at - 86_400_000);
    expect((await master.read({ from: at - 86_400_000, to: at + 86_400_000 })).map(d => d.p)).toEqual(['imp', 'imp']);
    const service = new SpeedService(master, () => [{ id: 'main', projectId: 'imp', branch: 'main' }], now);
    const state = async () => (await service.overview([{ id: 'imp', name: 'imp' }], true)).items.find(i => i.key === 'GET /v1.0/List')?.state;
    expect(await state()).toBe('slow');
    await service.setKind('imp', 'GET /v1.0/List', 'heavy');
    expect(await state()).toBe('ok');
    expect((await master.configs(['project:imp'])).get('project:imp')).toMatchObject({ kinds: { 'GET /v1.0/List': 'heavy' } });
    await vi.waitFor(async () => expect((await db.collection('cds_speed').indexes()).find(i => i.name === 'at_ttl')?.expireAfterSeconds).toBe(40 * 86_400));
    await Promise.all(recorders.map(r => r.close()));
  });
});
