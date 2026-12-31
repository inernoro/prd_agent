import { BSON } from 'mongodb';
import * as diagnostics from '../../../src/services/main-thread-diagnostics.js';
import policy from './policy.json';
import { describe, expect, it, vi } from 'vitest';
import { MongoSplitStateBackingStore } from '../../../src/infra/state-store/mongo-split-store.js';
import { StateService } from '../../../src/services/state.js';
import type { CdsState, DeploymentRun, Project } from '../../../src/types.js';
import { emptyState, FakeSplitHandle } from '../../helpers/split-mongo.js';

const MiB = 1024 ** 2;
const project = (id: string) => ({ id, name: id, slug: id, kind: 'git', createdAt: 't', updatedAt: 't' } as Project);
function deploy(state: CdsState, owner: string) {
  const id = 'run-' + owner;
  (state.deploymentRuns ??= {})[id] = { id, projectId: owner, branchId: owner, status: 'queued', events: [] } as unknown as DeploymentRun;
  return id;
}
async function fixture() {
  const handle = new FakeSplitHandle();
  const store = new MongoSplitStateBackingStore(handle);
  await store.init();
  const state = { ...emptyState(), projects: ['a', 'b', 'c'].map(project) };
  store.save(state);
  await store.flush();
  const reopen = async () => {
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    return cold.load()!;
  };
  return { handle, store, state, reopen };
}

describe('持久化架构验收', () => {
  it('设备协作只绑定原凭据，使用时间更新不改变范围，移除后不保留孤立引用', async () => {
    const { state, store, handle, reopen } = await fixture();
    const credential = { id: 'uc-a', principalId: 'human:a', hash: 'fixture', createdAt: 'a', expiresAt: 'b',
      memberScoped: true as const, projectCollaboration: true as const, lastUsedAt: 'c' };
    state.userCredentials = [credential];
    store.save(state);
    await store.flush();
    credential.lastUsedAt = 'd';
    store.save(state, [{ kind: 'global', globalChange: 'accessTimes' }]);
    await store.flush();
    const raw = handle.global.docs.get('global')!.state;
    expect(raw.userCredentials![0]).not.toHaveProperty('projectCollaboration');
    expect((await reopen()).userCredentials).toEqual([credential]);
    raw.userCredentials![0].id = 'uc-wrong';
    await expect(reopen()).rejects.toThrow(/inconsistent CDS history/);
    state.userCredentials = [];
    store.save(state);
    await store.flush();
    expect(handle.global.docs.get('global')!.state).not.toHaveProperty('historyV1.deviceBindings');
    expect((await reopen()).userCredentials).toEqual([]);
  });


  const audit = (id: string) => ({
    id, at: 't', actor: 'test', branchId: 'test', action: 'save', scope: 'project', result: 'ok',
  } as const);

  it('局部快照与分区编码分别计时，私有分区共用标签，读回仍保持隔离', async () => {
    const { state, store, reopen } = await fixture();
    const label = 'private-actor-canary';
    const first = { id: 'one', payload: { branches: [label] } };
    const secret = { id: 'private', composeYaml: label };
    Object.assign(state.projects![0], { envChangeLog: [{ id: label }] });
    Object.assign(state, { configSnapshots: [first], pendingImports: [secret],
      peerPairingCodes: [], releasePreflights: { [label]: { id: label } }, [label]: [] });
    const record = vi.spyOn(diagnostics, 'recordMainThreadBreakdown');
    try {
      store.save(state, [{ kind: 'projects', id: 'a' }, { kind: 'global' }]);
      await store.flush();
      const initial = record.mock.calls;
      const labels = initial.map(([name]) => name);
      expect(labels.filter(name => name.startsWith('state.snapshot.slice.')).sort()).toEqual([
        'state.snapshot.slice.global', 'state.snapshot.slice.projects',
      ]);
      for (const item of ['configSnapshots', 'envChangeLog', 'releasePreflights']) {
        expect(labels.filter(name => name === 'state.history.' + item)).toHaveLength(1);
      }
      expect(labels.filter(name => name === 'state.history.private')).toHaveLength(2);
      expect(JSON.stringify(initial)).not.toMatch(/private-actor-canary|pendingImports|peerPairingCodes|composeYaml/);
      for (const [name, ms, bytes] of initial) {
        if (name.startsWith('state.history.')) {
          expect(Number.isFinite(ms) && ms >= 0).toBe(true);
          expect(bytes ?? 0).toBe(0);
        }
      }
      record.mockClear();
      state.nextPortIndex++;
      store.save(state, [{ kind: 'global' }]);
      await store.flush();
      expect(record.mock.calls.some(([name]) => name === 'state.history.envChangeLog')).toBe(false);
      expect(record.mock.calls.some(([name]) => name === 'state.history.configSnapshots')).toBe(true);
      const saved = await reopen();
      expect(saved.configSnapshots).toEqual([first]);
      expect(saved.pendingImports).toEqual([secret]);
      expect(saved.projects![0].envChangeLog).toEqual([{ id: label }]);
      expect(saved.nextPortIndex).toBe(state.nextPortIndex);
    } finally {
      record.mockRestore();
    }
  });

  it('主控全局历史合读不串字段或私有数据，重复值与增量保存不丢', async () => {
    const { handle, store, state, reopen } = await fixture();
    const publicKeys = ['globalEnvironmentChangeLog', 'configSnapshots', 'dbLedger', 'destructiveOps',
      'codeReviewTasks', 'acceptanceReports', 'taskAccessRequests', 'agentRequestHistory', 'indexApplyAudits', 'mcpMonitorAudits',
      'resourceCloneTasks', 'infraMaintenanceJobs', 'legacyDataCases'];
    const values = Object.fromEntries(publicKeys.map((name, i) => [name,
      i === 1 ? [{ id: name, payload: 'x'.repeat(18 * 256 * 1024) }] : [{ id: name }, { id: name }]]));
    const privateLists = { pendingImports: [{ id: 'a', composeYaml: 'private-marker' }], peerPairingCodes: [] };
    Object.assign(state, values, privateLists);
    store.save(state);
    await store.flush();
    const calls: number[] = [];
    const hidden: number[] = [];
    let inflight = 0;
    for (const [collection, histogram] of [[handle.history, calls], [handle.auth, hidden]] as const) {
      const find = collection.find.bind(collection);
      vi.spyOn(collection, 'find').mockImplementation((filter?: { _id?: { $in?: string[] } }) => ({
        toArray: async () => {
          expect(++inflight).toBe(1);
          try {
            const ids = filter?._id?.$in ?? [];
            expect(ids.every(id => collection.docs.has(id))).toBe(true);
            histogram.push(ids.length);
            await Promise.resolve();
            return await find(filter).toArray();
          } finally { inflight--; }
        },
      }));
    }
    const saved = await reopen();
    for (const [name, rows] of Object.entries({ ...values, ...privateLists })) {
      expect((saved as any)[name]).toEqual(rows);
    }
    expect(Math.max(...calls, ...hidden)).toBeLessThanOrEqual(16);
    expect(calls.length).toBeLessThanOrEqual(7);
    expect(hidden.length).toBeLessThanOrEqual(2);
    expect(JSON.stringify([...handle.history.docs.values()])).not.toContain('private-marker');
    const updated = [...values.configSnapshots, { id: 'later' }];
    Object.assign(saved, { configSnapshots: updated });
    const incremental = new MongoSplitStateBackingStore(handle);
    await incremental.init();
    incremental.save(saved);
    await incremental.flush();
    const latest = await reopen();
    for (const [name, rows] of Object.entries({ ...values, ...privateLists, configSnapshots: updated })) {
      expect((latest as any)[name]).toEqual(rows);
    }
  });

  it('主控全局历史同批读取失败不发布残缺快照，下一次独立加载仍能恢复', async () => {
    const { handle, store, state, reopen } = await fixture();
    const values = { configSnapshots: [{ id: 'one' }], dbLedger: [{ id: 'two' }] };
    Object.assign(state, values);
    store.save(state);
    await store.flush();
    const error = new Error('test-history-transport');
    const read = vi.spyOn(handle.history, 'find').mockImplementationOnce(() => ({
      toArray: async () => { throw error; },
    }));
    const failed = new MongoSplitStateBackingStore(handle);
    await expect(failed.init()).rejects.toBe(error);
    expect(failed.load()).toBeNull();
    read.mockRestore();
    expect(await reopen()).toMatchObject(values);
  });

  it('同批的全局字段指针互换或缺页均不能通过校验', async () => {
    for (const kind of ['swap', 'missing']) {
      const { handle, store, state, reopen } = await fixture();
      Object.assign(state, { configSnapshots: [{ id: 'one' }], dbLedger: [{ id: 'two' }] });
      store.save(state);
      await store.flush();
      const refs = (handle.global.docs.get('global')!.state as any).historyV1;
      if (kind === 'swap') [refs.configSnapshots, refs.dbLedger] = [refs.dbLedger, refs.configSnapshots];
      else handle.history.docs.delete(refs.configSnapshots);
      await expect(reopen()).rejects.toThrow(/Incomplete or inconsistent/);
    }
  });

  it('冷启动把同批项目历史合读，按所有者与字段校验，空页和重复记录不串项目', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const projects = Array.from({ length: 33 }, (_, i) => ({
      ...project('owner-' + i),
      previewAddressAudit: [audit('event-' + i), audit('event-' + i)],
      identityHistory: [],
    }));
    store.save({ ...emptyState(), projects });
    await store.flush();
    const expected = structuredClone(projects);
    const sizes: number[] = [];
    let reads = 0;
    let peak = 0;
    vi.spyOn(handle.history, 'find').mockImplementation((filter?: { _id?: { $in?: string[] } }) => ({
      toArray: async () => {
        const ids = filter?._id?.$in ?? [];
        sizes.push(ids.length);
        peak = Math.max(peak, ++reads);
        await Promise.resolve();
        reads--;
        return ids.map(id => structuredClone(handle.history.docs.get(id)!)).reverse();
      },
    }));
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    expect(cold.load()!.projects).toStrictEqual(expected);
    expect(peak).toBe(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(16);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(33 * 3);
    expect(sizes.length).toBeLessThanOrEqual(9);
    expect(cold.startupStages.map(row => row.name)).toEqual(expect.arrayContaining(['mongo-global-history', 'mongo-project-history']));
  });

  it('同批的错项目指针和缺页只隔离所属项目，不能影响后续读写', async () => {
    const { handle, store, state } = await fixture();
    for (const item of state.projects) {
      item.previewAddressAudit = [audit(item.id)];
    }
    store.save(state);
    await store.flush();
    const root = (id: string) => (handle.projects.docs.get(id)!.doc as { historyV1: { previewAddressAudit: string } }).historyV1;
    root('a').previewAddressAudit = root('c').previewAddressAudit;
    const [page] = JSON.parse(handle.history.docs.get(root('b').previewAddressAudit)!.body);
    handle.history.docs.delete(page);
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    const reopened = cold.load()!;
    const [a, b, c] = reopened.projects!;
    for (const row of [a, b]) {
      expect(row.paused).toBe(true);
      expect(row.previewAddressAudit).toBeUndefined();
      expect(row).not.toHaveProperty('historyV1');
      await expect(cold.flush(row.id)).rejects.toThrow('CDS history');
    }
    expect(c.previewAddressAudit).toEqual([audit('c')]);
    expect(c.paused).not.toBe(true);
    c.name = 'still writable';
    cold.save(reopened, [{ kind: 'projects', id: c.id }]);
    await cold.flush(c.id);
    expect(handle.projects.docs.get(c.id)!.doc.name).toBe(c.name);
    expect(handle.projects.docs.get('a')!.doc).toHaveProperty('historyV1');
  });

  it('同批长历史分页不超限，顺序恢复并保留后续增量保存', async () => {
    const { handle, store, state, reopen } = await fixture();
    for (const [i, owner] of state.projects.entries()) {
      owner.envChangeLog = [{ ts: 't', op: 'set', keys: [owner.id.repeat(i ? 120 : 17 * 256 * 1024)] }];
      owner.previewAddressAudit = [audit(owner.id)];
    }
    const expected = structuredClone(state.projects);
    store.save(state);
    await store.flush();
    const calls: number[] = [];
    vi.spyOn(handle.history, 'find').mockImplementation((filter?: { _id?: { $in?: string[] } }) => ({
      toArray: async () => {
        const ids = [...new Set(filter?._id?.$in ?? [])];
        calls.push(filter?._id?.$in?.length ?? 0);
        return ids.map(id => structuredClone(handle.history.docs.get(id)!)).reverse();
      },
    }));
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    const current = cold.load()!;
    expect(current.projects).toStrictEqual(expected);
    expect(Math.max(...calls)).toBe(16);
    current.projects![2].previewAddressAudit!.push(audit('next'));
    cold.save(current, [{ kind: 'projects', id: 'c' }]);
    await cold.flush('c');
    expect((await reopen()).projects).toStrictEqual(current.projects);
  });

  it('数据库传输失败会终止整次恢复，不能误报为项目缺页', async () => {
    const { handle, store, state } = await fixture();
    for (const item of state.projects) item.identityHistory = [];
    store.save(state);
    await store.flush();
    const failure = new Error('test history transport offline');
    vi.spyOn(handle.history, 'find').mockReturnValueOnce({ toArray: async () => { throw failure; } });
    const cold = new MongoSplitStateBackingStore(handle);
    await expect(cold.init()).rejects.toBe(failure);
    expect(cold.startupStages).toEqual([]);
  });

  it('空库首批让出执行权时，不能删除后来已单独确认的新项目', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = { ...emptyState(), projects: Array.from({ length: 128 }, (_, i) => project(String(i))) };
    store.save(state);
    const first = store.flush();
    state.projects.push(project('c'));
    store.save(state, [{ kind: 'projects', id: 'c' }]);
    await store.flush('c');
    expect(handle.projects.docs.has('c')).toBe(true);
    await first;
    await store.flush();
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    expect(cold.load()!.projects).toHaveLength(129);
    expect(cold.load()!.projects).toContainEqual(expect.objectContaining({ id: 'c' }));
  });

  it('四类历史超过 MongoDB 上限时，核心记录保持有界，变更后可完整读回', async () => {
    const { store, state, handle, reopen } = await fixture();
    const large = '测😀'.repeat(100_000);
    const conn = { type: 'remote', host: 'db.invalid', port: 27017, database: 'sample' } as const;
    const history = {
      configSnapshots: [{ id: 'snapshot', payload: { customEnv: { example: large.repeat(25) }, branchConfigs: {} } }],
      dataMigrations: Array.from({ length: 260 }, (_, i) => ({ id: 'task-' + i, source: conn, target: conn, log: 'm'.repeat(65_536) })),
      globalEnvironmentChangeLog: [{ ts: 't', keys: ['example'] }],
    };
    const addresses = Array.from({ length: 800 }, (_, i) => ({
      id: 'address-' + i, before: { addresses: Array.from({ length: 100 }, (_, j) => ({
        branchId: 'branch-' + j, url: 'https://example.invalid/' + i + '/' + 'a'.repeat(170),
      })) },
    }));
    Object.assign(state, history);
    Object.assign(state.projects[0], { envChangeLog: [{ ts: 't', keys: ['key'] }], previewAddressAudit: addresses });
    expect(BSON.calculateObjectSize(state.projects[0])).toBeGreaterThan(16 * MiB);
    expect(BSON.calculateObjectSize(history)).toBeGreaterThan(32 * MiB);
    store.save(state);
    await store.flush();
    const staged = handle.history.bulkWrites.length;
    state.projects[0].name = 'changed';
    state.nextPortIndex++;
    store.save(state, [{ kind: 'projects', id: 'a' }, { kind: 'global' }]);
    await store.flush();
    expect(handle.history.bulkWrites).toHaveLength(staged);
    for (const doc of [handle.global.docs.get('global')!, handle.projects.docs.get('a')!]) {
      expect(BSON.calculateObjectSize(doc)).toBeLessThan(4096);
    }
    for (const doc of handle.history.docs.values()) expect(BSON.calculateObjectSize(doc)).toBeLessThan(MiB);
    const saved = await reopen();
    expect(saved.projects![0].name).toBe('changed');
    expect(saved.nextPortIndex).toBe(state.nextPortIndex);
    expect(JSON.stringify(saved.projects![0].previewAddressAudit) === JSON.stringify(addresses)).toBe(true);
    expect(saved.projects![0].envChangeLog).toEqual(state.projects[0].envChangeLog);
    expect(saved.configSnapshots?.[0]?.payload).toEqual(history.configSnapshots[0].payload);
    expect(saved.globalEnvironmentChangeLog).toEqual(history.globalEnvironmentChangeLog);
    expect(JSON.stringify(saved.dataMigrations) === JSON.stringify(history.dataMigrations)).toBe(true);
    expect(saved).not.toHaveProperty('historyV1');
  }, 45_000);

  it('评审、报告、发布批次与更名历史只保留引用，剩余账本跨页后也能冷读', async () => {
    const { handle, state, store, reopen } = await fixture();
    const text = '测'.repeat(60_000);
    const entries = Array.from({ length: 100 }, (_, i) => ({ id: String(i), details: text }));
    const ledger = 'x'.repeat(280_000);
    const endpoint = { type: 'remote', host: 'example.invalid', password: 'synthetic' };
    Object.assign(state, {
      codeReviewTasks: entries, acceptanceReports: entries, taskAccessRequests: entries, pendingImports: [{ composeYaml: 'private-marker' }],
      releaseBatches: { batch: { id: 'batch', targets: [], note: text } }, releasePreflights: {},
      releaseRuns: { run: { releaseId: 'run', logs: [], details: ledger } },
      scheduledJobRuns: [{ id: 'job', details: ledger }],
      peerPairingCodes: [], dbLedger: [], destructiveOps: [], indexApplyAudits: [], mcpMonitorAudits: [],
      globalEnvironmentChangeLog: [], configSnapshots: [], agentRequestHistory: [], resourceCloneTasks: [],
      infraMaintenanceJobs: [], legacyDataCases: [], dataMigrations: [{ id: 'm', source: endpoint, target: endpoint }],
    });
    Object.assign(state.projects[0], { identityHistory: entries });
    store.save(state);
    await store.flush();
    const raw = handle.global.docs.get('global')!;
    const { historyV1 } = raw.state as { historyV1?: Record<string, string> };
    expect(Object.keys(historyV1!)).toHaveLength(21);
    expect(BSON.calculateObjectSize({ ...historyV1, releaseRunOverflow: '0'.repeat(64), deviceBindings: '0'.repeat(64) }))
      .toBeLessThanOrEqual(policy['Stored.historyV1'].maxBytes);
    expect(BSON.calculateObjectSize(raw)).toBeLessThan(4096);
    expect(BSON.calculateObjectSize(handle.projects.docs.get('a')!)).toBeLessThan(4096);
    for (const part of handle.history.docs.values()) expect(part.body).not.toContain('private-marker');
    const cold = await reopen();
    expect(cold.projects![0].identityHistory).toHaveLength(100);
    expect(cold.codeReviewTasks).toHaveLength(100);
    expect(cold.acceptanceReports).toHaveLength(100);
    expect(cold.taskAccessRequests).toHaveLength(100);
    expect(cold.pendingImports![0]).toHaveProperty('composeYaml', 'private-marker');
    expect(cold.releaseRuns!.run).toHaveProperty('details', ledger);
    expect(cold.scheduledJobRuns![0]).toHaveProperty('details', ledger);
    expect(cold.releaseBatches!.batch).toHaveProperty('note', text);
  }, 45_000);

  it('导入只允许一个写入者，中断后的部分文档既不能启动也不能再次覆盖', async () => {
    const handle = new FakeSplitHandle();
    const first = new MongoSplitStateBackingStore(handle);
    const second = new MongoSplitStateBackingStore(handle);
    await Promise.all([first.init(), second.init()]);
    const state = { ...emptyState(), projects: [project('a')] };
    let release!: () => void;
    handle.projects.bulkWriteGate = new Promise(resolve => { release = resolve; });
    handle.projects.failNextBulkWrite = Error('interrupted');
    const importing = first.seedIfEmpty(state);
    try {
      await vi.waitFor(() => expect(handle.projects.bulkWriteGate).toBeNull());
      await expect(second.seedIfEmpty(state)).rejects.toThrow(/Incomplete initial/);
      await expect(new MongoSplitStateBackingStore(handle).init()).rejects.toThrow(/Incomplete initial/);
    } finally { release(); }
    await expect(importing).rejects.toThrow('interrupted');
    await expect(new MongoSplitStateBackingStore(handle).init()).rejects.toThrow(/Incomplete initial/);
    const clean = new FakeSplitHandle();
    const stores = [new MongoSplitStateBackingStore(clean), new MongoSplitStateBackingStore(clean)];
    await Promise.all(stores.map(s => s.init()));
    const results = await Promise.allSettled(stores.map(s => s.seedIfEmpty(state)));
    expect(results.filter(r => r.status === 'fulfilled' && r.value)).toHaveLength(1);
    expect(clean.history.docs.has('initial-import')).toBe(false);
    expect(clean.projects.docs.size).toBe(1);
  });

  it('部分批次中断后先对全部活动排序，再按项目保留最近 200 条并清掉旧记录', async () => {
    const { handle } = await fixture();
    for (let i = 201; i >= 1; i--) {
      const at = '2026-01-01';
      const _id = 'a__' + at + '__a:' + i;
      handle.activityLogs.docs.set(_id, { _id, projectId: 'a', at, doc: { id: 'a:' + i, at, type: 'deploy' } as never });
    }
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    const state = cold.load()!;
    expect(state.activityLogs!.a[0].id).toBe('a:2');
    expect(state.activityLogs!.a.at(-1)?.id).toBe('a:201');
    cold.save(state);
    await cold.flush();
    expect(handle.activityLogs.docs.size).toBe(200);
  });

  it('A 持续拒写时 B 和 C 能拿到回执，A、全量等待与健康状态保留失败', async () => {
    const { handle, store, state, reopen } = await fixture();
    const original = handle.projects.bulkWrite.bind(handle.projects);
    let attempts = 0;
    vi.spyOn(handle.projects, 'bulkWrite').mockImplementation(async ops => {
      if (JSON.stringify(ops).includes('oversized')) {
        attempts++;
        throw Object.assign(new Error('oversized'), { code: 10334 });
      }
      return original(ops);
    });
    state.projects[0].name = 'oversized';
    Object.assign(state.projects[0], { previewAddressAudit: [{ note: 'x'.repeat(MiB) }] });
    store.save(state, [{ kind: 'projects', id: 'a' }]);
    await expect(store.flush()).rejects.toThrow('oversized');
    for (const owner of ['b', 'c']) {
      state.projects.find(p => p.id === owner)!.name += ' edited';
      const id = deploy(state, owner);
      store.save(state);
      await store.flushDeploymentRun(id);
      await store.flush(owner);
      await expect(store.flush('a')).rejects.toThrow('oversized');
      await expect(store.flush()).rejects.toThrow('oversized');
      expect(await store.isHealthy()).toBe(false);
      expect((await reopen()).deploymentRuns?.[id]?.projectId).toBe(owner);
    }
    expect(attempts).toBe(1);
    expect(handle.history.bulkWrites).toHaveLength(1);
    const id = deploy(state, 'a');
    await expect(store.flushDeploymentRun(id)).rejects.toThrow('oversized');
    expect(handle.deploymentRuns.docs.has(id)).toBe(false);
    state.projects[0].name = 'repaired';
    delete state.deploymentRuns![id];
    store.save(state);
    await store.flush();
    expect(await store.isHealthy()).toBe(true);
    expect((await reopen()).projects!.map(p => p.name)).toEqual(['repaired', 'b edited', 'c edited']);
    expect(handle.deploymentRuns.docs.has(id)).toBe(false);
  });

  it('B 的相同部署回执仍在途中也不能让整库导入跳过 A 的异常', async () => {
    const { handle, state, store } = await fixture();
    handle.projects.failNextBulkWrite = Object.assign(Error('oversized'), { code: 10334 });
    state.projects[0].name = 'oversized';
    store.save(state, [{ kind: 'projects', id: 'a' }]);
    await expect(store.flush('a')).rejects.toThrow('oversized');
    const write = handle.deploymentRuns.replaceOne.bind(handle.deploymentRuns);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = vi.spyOn(handle.deploymentRuns, 'replaceOne').mockImplementationOnce(async (...args) => {
      await gate;
      return write(...args);
    });
    const confirmation = store.flushDeploymentRun(deploy(state, 'b'));
    try {
      await vi.waitFor(() => expect(held).toHaveBeenCalled());
      await expect(store.forceFullSave(state)).rejects.toThrow('oversized');
    } finally {
      release();
      await confirmation;
    }
  });

  it('共享配置超限后停止定时重试，相同失败持续可见，修复后恢复', async () => {
    const { handle, store, state, reopen } = await fixture();
    const write = vi.spyOn(handle.global, 'replaceOne')
      .mockRejectedValueOnce(Object.assign(Error('oversized'), { code: 10334 }));
    Object.assign(state, { configSnapshots: [{ id: 'first' }] });
    vi.useFakeTimers();
    try {
      store.save(state);
      await expect(store.flush()).rejects.toThrow('oversized');
      await vi.advanceTimersByTimeAsync(25_000);
      store.save(state);
      await expect(store.flush('b')).rejects.toThrow('oversized');
      expect(write).toHaveBeenCalledTimes(1);
      expect(handle.history.bulkWrites).toHaveLength(1);
      state.nextPortIndex++;
      store.save(state);
      await store.flush();
      expect((await reopen()).nextPortIndex).toBe(state.nextPortIndex);
    } finally { vi.useRealTimers(); }
  });

  it('A 挂起时 B 独立完成，涉及共享端口的失败仍会阻止 B 切换', async () => {
    const { handle, store, state } = await fixture();
    let release!: () => void;
    handle.projects.bulkWriteGate = new Promise(resolve => { release = resolve; });
    state.projects[0].name += ' blocked';
    store.save(state, [{ kind: 'projects', id: 'a' }]);
    const all = store.flush();
    try {
      state.projects[1].name += ' ready';
      const id = deploy(state, 'b');
      store.save(state, [{ kind: 'projects', id: 'b' }]);
      await store.flushDeploymentRun(id);
      await store.flush('b');
      expect(handle.projects.docs.get('b')?.doc.name).toBe('b ready');
      expect(handle.projects.docs.get('a')?.doc.name).toBe('a');
      expect(handle.deploymentRuns.docs.has(id)).toBe(true);
      vi.spyOn(handle.global, 'replaceOne').mockRejectedValueOnce(new Error('port allocator'));
      state.nextPortIndex++;
      store.save(state, [{ kind: 'global' }]);
      await expect(store.flush('b')).rejects.toThrow('port allocator');
    } finally { release(); await all; await store.flush(); }
  });

  it.each([false, true])('旧项目删除在途时复用分支 ID，旧写失败重试也不能擦除新记录，故障=%s', async fail => {
    const { handle, store, state, reopen } = await fixture();
    const id = 'b-main';
    const branch = { id, projectId: 'a', branch: 'b-main', worktreePath: '/unused',
      createdAt: 't', status: 'idle' as const, services: {} };
    state.branches[id] = branch;
    store.save(state);
    await store.flush();
    let release!: () => void;
    handle.branches.bulkWriteGate = new Promise(resolve => { release = resolve; });
    if (fail) handle.branches.failNextBulkWrite = new Error('old delete');
    delete state.branches[id];
    store.save(state, [{ kind: 'branches', id }]);
    const removed = store.flush('a').then(() => null, error => error);
    state.branches[id] = { ...branch, projectId: 'b', branch: 'main' };
    store.save(state, [{ kind: 'branches', id }]);
    const created = store.flush('b');
    await new Promise(resolve => setImmediate(resolve));
    expect(handle.branches.docs.get(id)?.projectId).toBe('a');
    release();
    expect(Boolean(await removed)).toBe(fail);
    await created;
    await store.flush();
    expect((await reopen()).branches[id].projectId).toBe('b');
  });

  it('历史写入中断保留旧指针，丢失确认后回到旧值也要重写', async () => {
    const { handle, store, state, reopen } = await fixture();
    const save = async (id: string) => {
      Object.assign(state.projects[0], { previewAddressAudit: [{ id }] });
      store.save(state, [{ kind: 'projects', id: 'a' }]);
      await store.flush();
    };
    await save('v1');
    handle.history.failNextBulkWrite = new Error('stage');
    await expect(save('v2')).rejects.toThrow('stage');
    expect((await reopen()).projects![0].previewAddressAudit![0].id).toBe('v1');
    const original = handle.projects.bulkWrite.bind(handle.projects);
    vi.spyOn(handle.projects, 'bulkWrite').mockImplementationOnce(async ops => {
      await original(ops);
      throw new Error('lost acknowledgement');
    });
    await expect(save('v2')).rejects.toThrow('lost acknowledgement');
    expect((await reopen()).projects![0].previewAddressAudit![0].id).toBe('v2');
    await save('v1');
    expect((await reopen()).projects![0].previewAddressAudit![0].id).toBe('v1');
    handle.history.docs.clear();
    const broken = new MongoSplitStateBackingStore(handle);
    await broken.init();
    const service = new StateService('/tmp/unused-quarantine.json', undefined, broken);
    service.load();
    const current = service.getState() as CdsState;
    expect(current.projects![0].paused).toBe(true);
    expect(current.projects![0]).not.toHaveProperty('historyV1');
    current.projects![1].name = 'unaffected';
    broken.save(current);
    await broken.flushStartup();
    await service.ensureStorageInstanceId();
    expect(await broken.isHealthy()).toBe(false);
    await expect(broken.flush()).rejects.toThrow('CDS history');
    await expect(broken.flush('a')).rejects.toThrow('CDS history');
    await expect(broken.flushDeploymentRun(deploy(current, 'a'))).rejects.toThrow('CDS history');
    const independent = deploy(current, 'b');
    service.save([{ kind: 'deploymentRuns', id: independent }]);
    await service.flushDeploymentRun(independent);
    await broken.flush('b');
    expect(handle.projects.docs.get('a')!.doc).toHaveProperty('historyV1');
    expect(handle.projects.docs.get('b')!.doc.name).toBe('unaffected');
  });

  it('首轮只有 B 的活动记录搬迁成功时，重开合并两份来源且 A 可以补写', async () => {
    const { handle } = await fixture();
    const legacy = { a: [{ id: 'a:1', at: '2026-01-01' }], b: [{ id: 'b:1', at: '2026-01-01' }] };
    Object.assign(handle.global.docs.get('global')!.state, { activityLogs: legacy });
    const first = new MongoSplitStateBackingStore(handle);
    await first.init();
    handle.activityLogs.failNextBulkWrite = new Error('a failed');
    first.save(first.load()!);
    await expect(first.flush()).rejects.toThrow('a failed');
    expect(handle.activityLogs.docs.size).toBe(1);
    const second = new MongoSplitStateBackingStore(handle);
    await second.init();
    expect(second.load()!.activityLogs).toEqual(legacy);
    second.save(second.load()!);
    await second.flush();
    expect(handle.activityLogs.docs.size).toBe(2);
    expect(handle.global.docs.get('global')!.state.activityLogs).toBeUndefined();
    await first.close();
  });

  it('写回失败的私有分块在下次确认后回收，回收失败会告警并重试', async () => {
    const { store, state, handle, reopen } = await fixture();
    const onCleanup = vi.fn();
    store.onHistoryCleanup = onCleanup;
    const source = { type: 'remote', host: 'db.invalid', port: 27017 };
    Object.assign(state, { dataMigrations: [{ id: 't', source, target: source, credentialsEncrypted: { ciphertext: 'synthetic' } }] });
    vi.spyOn(handle.global, 'replaceOne').mockRejectedValueOnce(new Error('commit failed'));
    store.save(state);
    await expect(store.flush()).rejects.toThrow('commit failed');
    expect(handle.auth.docs.size).toBeGreaterThan(0);
    state.dataMigrations = [];
    handle.auth.failNextBulkWrite = new Error('cleanup interrupted');
    store.save(state, [{ kind: 'global' }]);
    await store.flush();
    expect(onCleanup).toHaveBeenCalledWith('global', true);
    expect((await reopen()).dataMigrations).toEqual([]);
    store.save(state, [{ kind: 'global' }]);
    await store.flush();
    expect(handle.auth.docs.size).toBe(0);
    expect(onCleanup).toHaveBeenLastCalledWith('global', false);
  });

  it('待执行任务携带的密封凭据也不能重新填满全局文档', async () => {
    const { handle, store, state, reopen } = await fixture();
    const source = { type: 'remote', host: 'db.invalid', port: 27017 };
    const records = Array.from({ length: 1024 }, (_, n) => ({ id: String(n), source, target: source, status: 'pending',
      credentialsEncrypted: { ciphertext: 'synthetic-' + n + '-'.repeat(16_384) },
    }));
    Object.assign(state, { dataMigrations: records });
    store.save(state);
    await store.flush();
    expect(BSON.calculateObjectSize(handle.global.docs.get('global')!)).toBeLessThan(4096);
    expect(JSON.stringify([...handle.history.docs.values()])).not.toContain('synthetic-');
    expect((await reopen()).dataMigrations!.at(-1)?.credentialsEncrypted).toEqual(records.at(-1)!.credentialsEncrypted);
    state.dataMigrations = [];
    store.save(state);
    await store.flush();
    expect(handle.auth.docs.size).toBe(0);
  }, 30_000);

  it('旧读者补写的默认空数组不能掩盖分块历史，非空冲突保留两边并拒绝覆盖', async () => {
    const { handle, state, store, reopen } = await fixture();
    Object.assign(state, { dataMigrations: [], configSnapshots: [{ id: 'saved' }] });
    store.save(state);
    await store.flush();
    const shared = handle.global.docs.get('global')!.state;
    Object.assign(shared, { dataMigrations: [], configSnapshots: [] });
    expect((await reopen()).configSnapshots).toEqual([{ id: 'saved' }]);
    Object.assign(shared, { configSnapshots: [{ id: 'other' }] });
    await expect(reopen()).rejects.toThrow(/history/);
    expect(shared).toMatchObject({ configSnapshots: [{ id: 'other' }], historyV1: expect.anything() });
  });

  it('旧内联记录与导入同样投影，迁移凭据留在当前版本，清除后不能从分块找回', async () => {
    const { handle, state, reopen } = await fixture();
    Object.assign(handle.projects.docs.get('a')!.doc, { envChangeLog: [{ ts: 'legacy' }] });
    const imported = await reopen();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const source = { type: 'remote', host: 'fixture', port: 1234, database: 'db', password: 'synthetic-password' };
    Object.assign(imported, { dataMigrations: [{ id: 'm', source, target: source, log: source.password }], historyV1: { configSnapshots: 'spoofed' } });
    await store.forceFullSave(imported);
    expect(handle.projects.docs.get('a')!.doc.envChangeLog).toBeUndefined();
    expect(JSON.stringify([...handle.history.docs.values()])).not.toContain('synthetic-password');
    const cold = await reopen();
    expect(cold.projects![0].envChangeLog).toEqual([{ ts: 'legacy' }]);
    expect(cold.dataMigrations![0].source.password).toBe(source.password);
    expect(cold.dataMigrations![0].log).not.toContain(source.password);
    store.save(state);
    await store.flush();
    expect(handle.auth.docs.size).toBe(0);
    expect(JSON.stringify([...handle.global.docs.values()])).not.toContain('synthetic-password');
    expect((await reopen()).dataMigrations).toBeUndefined();
  });
});
