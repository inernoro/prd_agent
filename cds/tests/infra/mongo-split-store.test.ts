import { buildReleaseLogSnapshot } from '../../src/services/release-log-buffer.js';
import { resumeMaintenanceDeploys, SelfUpdateDeferredError } from '../../src/services/webhook-maintenance-retry.js';
import { stuckDeploySaveHints } from '../../src/services/async-stuck-deploy-reconciler.js';
import { applyDockerStop, saveBranchStop } from '../../src/services/docker-lifecycle-state.js';
import { ExecutorRegistry } from '../../src/scheduler/executor-registry.js';
import type { StoredAcceptanceTask } from '../../src/acceptance-types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcceptanceTaskService } from '../../src/services/acceptance-tasks.js';
import { ReportVideoBackfill, videoInventory } from '../../src/services/report-video-backfill.js';
import { describe, expect, it, vi } from 'vitest';
import { MongoSplitStateBackingStore, type GlobalUpdate, type ISplitMongoHandle } from '../../src/infra/state-store/mongo-split-store.js';
import { StateHistory } from '../../src/infra/state-store/state-history.js';
import type { BranchEntry, CdsState, DeploymentRun, DeploymentVersion, GithubWebhookDelivery, Project, ProjectActivityLog, SelfUpdateRecord, PersistedDeploymentIntent } from '../../src/types.js';
import { getExperienceSamples } from '../../src/services/experience-diagnostics.js';
import { MAX_DEPLOYMENT_RUNS_PER_PROJECT, StateService } from '../../src/services/state.js';
import { WorktreeService, CURRENT_WORKTREE_LAYOUT_VERSION } from '../../src/services/worktree.js';
import { reconcileStaleDeployDispatches } from '../../src/services/deploy-dispatch-reconciler.js';
import { SchedulerService } from '../../src/services/scheduler.js';
import { DeploymentRunService } from '../../src/services/deployment-run.js';
import { BranchOperationCoordinator } from '../../src/services/branch-operation-coordinator.js';
import { captureDeploymentInput } from '../../src/services/deployment-input.js';
import { readDeploymentIntent } from '../../src/services/deployment-intent.js';
import { BSON } from 'mongodb';

import { emptyState, FakeSplitCollection, FakeSplitHandle } from '../helpers/split-mongo.js';

async function coldState(handle: FakeSplitHandle) {
  const reopened = new MongoSplitStateBackingStore(handle);
  await reopened.init();
  return reopened.load()!;
}

function makeRun(id: string, branchId: string, updatedAt = '2026-07-21T00:00:01.000Z'): DeploymentRun {
  return {
    id,
    projectId: 'prd-agent',
    branchId,
    trigger: 'webhook',
    status: 'building',
    phase: 'build',
    seq: 1,
    firstEventSeq: 1,
    startedAt: '2026-07-21T00:00:00.000Z',
    updatedAt,
    events: [{
      seq: 1,
      at: updatedAt,
      phase: 'build',
      level: 'info',
      status: 'building',
      message: 'building',
    }],
  };
}

function makeDelivery(id: string, receivedAt: string): GithubWebhookDelivery {
  return {
    id,
    receivedAt,
    durationMs: 12,
    event: 'push',
    signatureValid: true,
    dispatchAction: 'deploy',
    branchId: 'branch-a',
  };
}

function makeActivityLog(projectId: string, seq: number, at: string): ProjectActivityLog {
  return { id: `${projectId}:${seq}`, at, type: 'deploy' } as ProjectActivityLog;
}

class PatchHandle extends FakeSplitHandle {
  updates: GlobalUpdate[] = [];
  waitForUpdate?: Promise<void>;
  loseReceipt = false;

  async updateGlobal(filter: { _id: string; updatedAt: string }, update: GlobalUpdate): Promise<boolean> {
    this.updates.push(update);
    await this.waitForUpdate;
    const doc = this.global.docs.get(filter._id);
    if (!doc || doc.updatedAt !== filter.updatedAt) return false;
    // 按驱动的 BSON 编码读回，禁止路径穿过根字段，也不能把原对象直接留在假库中。
    const wire = BSON.deserialize(BSON.serialize(update)) as GlobalUpdate;
    for (const [path, value] of Object.entries(wire.$set)) {
      if (path === 'updatedAt') doc.updatedAt = String(value);
      else {
        expect(path).toMatch(/^state\.[a-zA-Z][a-zA-Z0-9_]*$/);
        Object.assign(doc.state, { [path.slice(6)]: value });
      }
    }
    for (const path of Object.keys(wire.$unset || {})) Reflect.deleteProperty(doc.state, path.slice(6));
    if (this.loseReceipt) throw new Error('lost acknowledgement');
    return true;
  }
}

class WindowHandle extends PatchHandle {
  windows = new FakeSplitCollection<{ _id: string; text: string }>();
  releaseLogWindowsCollection() { return this.windows; }
}

function windowFixture() {
  const state = emptyState();
  state.customEnv = { FIXED: 'x'.repeat(12 * 1024 * 1024 - 64 * 1024) };
  const at = '2026-12-18T10:00:00.000Z';
  state.releaseRuns = { a: {
    releaseId: 'a', projectId: 'p', targetId: 't', status: 'success', startedAt: at,
    commitSha: 'a'.repeat(40), seq: 1260, firstEventSeq: 761,
    logs: Array.from({ length: 500 }, (_, i) =>
      ({ seq: 761 + i, at, level: 'info', message: i + '日志'.repeat(45) })),
  } } as unknown as CdsState['releaseRuns'];
  return state;
}

describe('bounded release log windows survive global pressure', () => {
  async function reopen(handle: WindowHandle) {
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    return store.load()!.releaseRuns!.a;
  }

  function pressureFixture() {
    const state = windowFixture();
    state.customEnv = { FIXED: 'x'.repeat(12 * 1024 * 1024) };
    const template = state.releaseRuns!.a;
    state.releaseRuns = Object.fromEntries(Array.from({ length: 13 }, (_, i) => {
      const releaseId = 'saved-' + i;
      return [releaseId, { ...template, releaseId, startedAt: new Date(Date.UTC(2026, 11, 1 + i)).toISOString(),
        logs: i === 0 ? [] : template.logs.slice(-5), seq: i === 0 ? 0 : template.seq,
        firstEventSeq: i === 0 ? 1 : 1256,
        previousReleaseId: i > 0 ? 'saved-' + (i - 1) : undefined }];
    }));
    return state;
  }

  async function reboot(handle: WindowHandle) {
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = store.load()!;
    expect(state).not.toHaveProperty('releaseRunOverflow');
    return { store, state };
  }

  it.each(['global', 'full', 'import'])('keeps entire release records and log references beyond the emergency budget via %s', async mode => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const original = pressureFixture();
    if (mode === 'import') await store.forceFullSave(original);
    else {
      store.save(original, mode === 'full' ? undefined : [{ kind: 'global' }]);
      await store.flush();
    }
    const stored = handle.global.docs.get('global')!.state;
    expect(Object.keys(stored.releaseRuns!)).toHaveLength(3);
    const first = await reboot(handle);
    expect(first.state.releaseRuns).toEqual(original.releaseRuns);
    first.state.defaultBranch = 'elsewhere';
    first.store.save(first.state, [{ kind: 'global' }]);
    await first.store.flush();
    const next = await reboot(handle);
    expect(next.state.releaseRuns).toEqual(original.releaseRuns);
    // A real retention decision must still remove a record. A smaller snapshot can move data back inline.
    delete next.state.releaseRuns!['saved-4'];
    next.state.customEnv = {};
    next.store.save(next.state, [{ kind: 'global' }]);
    await next.store.flush();
    expect(handle.global.docs.get('global')!.state).not.toHaveProperty('releaseRunOverflow');
    expect((await reboot(handle)).state.releaseRuns).toEqual(next.state.releaseRuns);
    expect(handle.windows.docs.size).toBe(0);
  });

  it('keeps the old release index on a failed spill and the new one after a lost acknowledgement', async () => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = pressureFixture();
    const save = () => { store.save(state, [{ kind: 'global' }]); return store.flush(); };
    await save();
    const before = structuredClone(state.releaseRuns);
    state.releaseRuns!['saved-1'].logs[0].message = 'changed';
    handle.windows.failNextBulkWrite = new Error('unavailable');
    await expect(save()).rejects.toThrow('unavailable');
    expect((await reboot(handle)).state.releaseRuns).toEqual(before);
    await save();
    const count = handle.windows.docs.size;
    handle.loseReceipt = true;
    state.releaseRuns!['saved-1'].logs[0].message = 'after retry';
    await expect(save()).rejects.toThrow('lost acknowledgement');
    expect((await reboot(handle)).state.releaseRuns).toEqual(state.releaseRuns);
    expect(handle.windows.docs.size).toBeGreaterThan(count);
    handle.loseReceipt = false;
    await save();
    expect(handle.windows.docs.size).toBe(count);
  });

  it('retains a damaged record reference across a write to another project and retries on restart', async () => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = pressureFixture();
    await store.forceFullSave(state);
    const index = handle.global.docs.get('global')!.state.releaseRunOverflow!;
    const key = index['saved-1'] + ':0';
    const saved = handle.windows.docs.get(key)!;
    handle.windows.docs.set(key, { _id: key, text: handle.windows.docs.get(index['saved-2'] + ':0')!.text });
    const degraded = await reboot(handle);
    expect(degraded.state.releaseRuns!['saved-1']).toBeUndefined();
    expect(degraded.state.releaseRuns!['saved-2']).toEqual(state.releaseRuns!['saved-2']);
    degraded.state.customEnv = { OTHER: 'ok' };
    degraded.store.save(degraded.state, [{ kind: 'global' }]);
    await degraded.store.flush();
    expect(handle.global.docs.get('global')!.state.releaseRunOverflow).toEqual({ 'saved-1': index['saved-1'] });
    handle.windows.docs.set(key, saved);
    expect((await reboot(handle)).state.releaseRuns).toEqual(state.releaseRuns);
  });

  it('does not import inaccessible references from the previous state or trust a supplied index', async () => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    await store.forceFullSave(pressureFixture());
    const original = handle.global.docs.get('global')!.state.releaseRunOverflow!;
    const find = handle.windows.find;
    handle.windows.find = () => { throw new Error('read interrupted'); };
    const next = await reboot(handle);
    handle.windows.find = find;
    const clean = { ...emptyState(), releaseRunOverflow: original };
    await next.store.forceFullSave(clean);
    expect(handle.global.docs.get('global')!.state).not.toHaveProperty('releaseRunOverflow');
    expect((await reboot(handle)).state.releaseRuns).toBeUndefined();
  });

  it.each(['global', 'full', 'import'])('keeps 761..1260 across %s, unrelated writes and two restarts', async mode => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = windowFixture();
    if (mode === 'import') await store.forceFullSave(state);
    else {
      store.save(state, mode === 'global' ? [{ kind: 'global' }] : undefined);
      await store.flush();
    }
    const original = structuredClone(state.releaseRuns!.a);
    const persisted = handle.global.docs.get('global')!.state;
    expect(Buffer.byteLength(JSON.stringify(persisted))).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(persisted.releaseRuns!.a.logs).toHaveLength(20);
    const next = new MongoSplitStateBackingStore(handle);
    await next.init();
    const current = next.load()!;
    expect(current.releaseRuns!.a).toEqual(original);
    expect(buildReleaseLogSnapshot(current.releaseRuns!.a, 760)).toMatchObject({ firstEventSeq: 761, truncated: false });
    expect(buildReleaseLogSnapshot(current.releaseRuns!.a, 759).truncated).toBe(true);
    current.customEnv!.OTHER = 'ok';
    next.save(current, [{ kind: 'global' }]);
    await next.flush();
    expect(handle.windows.bulkWrites).toHaveLength(1);
    expect(await reopen(handle)).toEqual(original);
    delete current.releaseRuns!.a;
    next.save(current, [{ kind: 'global' }]);
    await next.flush();
    expect(handle.windows.docs.size).toBe(0);
    expect(await reopen(handle)).toBeUndefined();
  });

  it('心跳保存不再编码装不下的整份发布史，重启后也能复用已核实的分片', async () => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const original = windowFixture();
    original.releaseRuns!.a.logs[0].message = '开头'.repeat(50_000);
    await store.forceFullSave(original);
    const next = await reboot(handle);
    const run = next.state.releaseRuns!.a;
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      next.state.nextPortIndex++;
      next.store.save(next.state, [{ kind: 'global' }]);
      await next.store.flush();
      expect(stringify.mock.calls.some(([v]) => v === run.logs || v === next.state.releaseRuns)).toBe(false);
    } finally {
      stringify.mockRestore();
    }
    expect(handle.windows.bulkWrites).toHaveLength(1);
    expect(await reopen(handle)).toEqual(original.releaseRuns!.a);

    // 序号、尾行和数组引用全都不变，任意旧行或发布身份改变也必须重新持久化。
    for (const edit of [
      () => { run.logs[2].phase = 'rollback'; },
      () => { run.logs[0].message = '开头'.repeat(49_999) + '末尾'; },
      () => { run.commitSha = 'b'.repeat(40); },
    ]) {
      edit();
      next.store.save(next.state, [{ kind: 'global' }]);
      await next.store.flush();
      expect(await reopen(handle)).toEqual(run);
      expect(handle.windows.docs.size).toBe(1);
    }
  });

  it.each([false, true])('分片回收后恢复同一数组不能引用已删除的版本，排队写入 %s', async queued => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    await store.forceFullSave(windowFixture());
    const next = await reboot(handle);
    const { state } = next;
    const original = state.releaseRuns!.a;
    const save = () => { next.store.save(state, [{ kind: 'global' }]); return next.store.flush(); };
    // 重启后的首次保存先写完整文档，拿到确认版本后下一次才会走带版本的增量写。
    state.nextPortIndex++;
    await save();
    expect(handle.updates).toHaveLength(0);
    let release!: () => void;
    if (queued) handle.waitForUpdate = new Promise(resolve => { release = resolve; });
    delete state.releaseRuns!.a;
    const remove = save();
    if (queued) await vi.waitFor(() => expect(handle.updates).toHaveLength(1));
    else {
      await remove;
      expect(handle.windows.docs.size).toBe(0);
    }
    state.releaseRuns!.a = original;
    const restore = save();
    if (queued) release();
    await Promise.all([remove, restore]);
    expect(handle.windows.docs.size).toBe(1);
    expect(await reopen(handle)).toEqual(original);
  });

  it.each(['import', 'global'])('repairs unreadable window parts with a complete %s snapshot even when the new pointer is identical', async mode => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = windowFixture();
    await store.forceFullSave(state);
    handle.windows.docs.clear();
    const repair = new MongoSplitStateBackingStore(handle);
    await repair.init();
    const current = repair.load()!;
    expect(current.releaseRuns!.a.logs).toHaveLength(20);
    repair.save(current, [{ kind: 'global' }]);
    await repair.flush();
    expect(handle.windows.docs.size).toBe(0);
    current.releaseRuns!.a = structuredClone(state.releaseRuns!.a);
    if (mode === 'import') await repair.forceFullSave(current);
    else {
      repair.save(current, [{ kind: 'global' }]);
      await repair.flush();
    }
    const restored = await reopen(handle);
    expect(restored.logs).toHaveLength(500);
    expect(restored).toEqual(state.releaseRuns!.a);
    const next = new MongoSplitStateBackingStore(handle);
    await next.init();
    next.save(next.load()!, [{ kind: 'global' }]);
    await next.flush();
    expect(await reopen(handle)).toEqual(state.releaseRuns!.a);
  });

  it('keeps long messages even when the row count fits, and splits large Unicode payloads', async () => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = windowFixture();
    const run = state.releaseRuns!.a;
    run.logs = run.logs.slice(-1);
    run.firstEventSeq = 1260;
    run.logs[0].message = '𠀀'.repeat(620000);
    store.save(state, [{ kind: 'global' }]);
    await store.flush();
    expect(handle.windows.docs.size).toBe(2);
    expect((await reopen(handle)).logs).toEqual(run.logs);
  });

  it.each(['corrupt', 'missing', 'wrong project', 'read error'])('isolates one %s window and keeps its pointer across an unrelated update', async kind => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = windowFixture();
    await store.forceFullSave(state);
    const saved = structuredClone(handle.windows.docs);
    const row = handle.global.docs.get('global')!.state.releaseRuns!.a;
    const find = handle.windows.find;
    if (kind === 'corrupt') [...handle.windows.docs.values()][0].text = '[]';
    if (kind === 'missing') handle.windows.docs.clear();
    if (kind === 'wrong project') row.projectId = 'other';
    if (kind === 'read error') handle.windows.find = () => { throw new Error('IO'); };
    const next = new MongoSplitStateBackingStore(handle);
    await next.init();
    const current = next.load()!;
    expect(current.releaseRuns!.a.logs).toHaveLength(20);
    expect(current.releaseRuns!.a).not.toHaveProperty('logWindowRef');
    current.customEnv!.OTHER = 'ok';
    next.save(current, [{ kind: 'global' }]);
    await next.flush();
    handle.windows.docs = saved;
    handle.windows.find = find;
    handle.global.docs.get('global')!.state.releaseRuns!.a.projectId = 'p';
    expect(await reopen(handle)).toEqual(state.releaseRuns!.a);
  });

  it('commits data before the pointer, and releases only superseded windows after acknowledgement', async () => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = windowFixture();
    const save = () => { store.save(state, [{ kind: 'global' }]); return store.flush(); };
    await save();
    const original = structuredClone(state.releaseRuns!.a);
    state.releaseRuns!.a.logs[0].message = 'changed before inline tail';
    handle.windows.failNextBulkWrite = new Error('window unavailable');
    await expect(save()).rejects.toThrow('window unavailable');
    expect(await reopen(handle)).toEqual(original);
    await save();
    expect(await reopen(handle)).toEqual(state.releaseRuns!.a);
    expect(handle.windows.docs.size).toBe(1);
    handle.loseReceipt = true;
    state.releaseRuns!.a.logs[1].message = 'other change';
    await expect(save()).rejects.toThrow('lost acknowledgement');
    expect(handle.windows.docs.size).toBe(2);
    expect(await reopen(handle)).toEqual(state.releaseRuns!.a);
    handle.loseReceipt = false;
    await save();
    expect(handle.windows.docs.size).toBe(1);
  });

  it('does not split small states or read all stored windows', async () => {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = windowFixture();
    state.customEnv = {};
    await store.forceFullSave(state);
    expect(await reopen(handle)).toEqual(state.releaseRuns!.a);
    expect(handle.windows.findCalls).toBe(0);
    expect(handle.windows.docs.size).toBe(0);
  });
});


async function globalFixture() {
  const handle = new PatchHandle();
  const store = new MongoSplitStateBackingStore(handle);
  await store.init();
  const state = emptyState();
  state.customEnv = { nested: '原值' };
  state.scheduledJobRuns = [];
  const save = () => { store.save(state, [{ kind: 'global' }]); return store.flush(); };
  await save();
  expect(handle.global.replaceWrites).toHaveLength(1);
  return { handle, store, state, save, doc: () => handle.global.docs.get('global')! };
}

describe('global 文档按确认过的根字段写入', () => {
  const firstSeen = '2026-01-01T10:00:00.000Z';
  const extended = '2027-04-04T10:00:00.000Z';

  async function accessFixture() {
    const handle = new WindowHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = new StateService('/unused/state.json', undefined, store);
    state.load();
    state.addPrincipal({ id: 'human', kind: 'human', name: 'one', status: 'active', createdAt: firstSeen, lastSeenAt: firstSeen });
    state.addUserCredential({ id: 'cred', principalId: 'human', hash: 'fixture', createdAt: firstSeen, expiresAt: firstSeen, lastUsedAt: firstSeen });
    state.addGlobalAgentKey({ id: 'global', label: 'test', scope: 'rw', hash: 'fixture', createdAt: firstSeen, lastUsedAt: firstSeen });
    state.getState().acceptanceReports = [{ id: 'r', title: '旧验收', format: 'html', storage: 'object',
      objectKey: 'r.html', sizeBytes: 123, createdAt: firstSeen, updatedAt: firstSeen, verdict: 'pass' }];
    state.save([{ kind: 'global' }]);
    await state.flush();
    handle.updates = [];
    return { handle, store, state };
  }

  it('已确认的同长访问续期不投影无关历史，合批后冷读主体、用户凭据、全局密钥均为新值', async () => {
    const { handle, store, state } = await accessFixture();
    const project = vi.spyOn(StateHistory.prototype, 'project');
    try {
      state.touchPrincipalSeen('human');
      state.touchUserCredential('cred', extended);
      state.touchGlobalAgentKeyLastUsed('global');
      await state.flush();
      expect(project).not.toHaveBeenCalled();
      expect(handle.updates).toHaveLength(1);
      expect(Object.keys(handle.updates[0].$set).sort()).toEqual(['state.globalAgentKeys', 'state.principals', 'state.userCredentials', 'updatedAt']);
      const read = await coldState(handle);
      expect(read.principals).toEqual(state.getState().principals);
      expect(read.userCredentials).toEqual(state.getState().userCredentials);
      expect(read.globalAgentKeys).toEqual(state.getState().globalAgentKeys);
      expect(read.acceptanceReports).toEqual(state.getState().acceptanceReports);
      expect(read.userCredentials?.[0].expiresAt).toBe(extended);
      expect(read.principals?.[0].lastSeenAt).not.toBe(firstSeen);
      expect(read.globalAgentKeys?.[0].lastUsedAt).not.toBe(firstSeen);
    } finally { project.mockRestore(); await store.close(); }
  });

  it.each(['first', 'last', 'full'])('访问时间和历史原地修改同批时，%s 普通写声明优先', async order => {
    const { handle, store, state } = await accessFixture();
    if (order === 'last') state.touchUserCredential('cred', extended);
    state.getState().acceptanceReports![0].title = '同一对象的新内容';
    state.save(order === 'full' ? undefined : [{ kind: 'global' }]);
    if (order !== 'last') state.touchUserCredential('cred', extended);
    await state.flush();
    const read = await coldState(handle);
    expect(read.acceptanceReports?.[0].title).toBe('同一对象的新内容');
    expect(read.userCredentials?.[0].expiresAt).toBe(extended);
    await store.close();
  });

  it('新增时间戳会改变字节预算，必须走正常全局投影', async () => {
    const { store, state } = await accessFixture();
    state.addPrincipal({ id: 'new', kind: 'human', name: 'two', status: 'active', createdAt: firstSeen });
    await state.flush();
    const project = vi.spyOn(StateHistory.prototype, 'project');
    try {
      state.touchPrincipalSeen('new');
      await state.flush();
      expect(project).toHaveBeenCalledOnce();
    } finally { project.mockRestore(); await store.close(); }
  });

  it('访问写在途时回到旧值仍持久化，回执丢失后重新对账', async () => {
    const { state, store, handle } = await accessFixture();
    let resume!: () => void;
    handle.waitForUpdate = new Promise(resolve => { resume = resolve; });
    state.touchUserCredential('cred', extended);
    const first = state.flush();
    state.touchUserCredential('cred', firstSeen);
    const second = state.flush();
    resume();
    await Promise.all([first, second]);
    expect(handle.updates[0].$set['state.userCredentials']).toMatchObject([{ expiresAt: extended }]);
    expect((await coldState(handle)).userCredentials?.[0].expiresAt).toBe(firstSeen);
    handle.loseReceipt = true;
    state.touchUserCredential('cred', extended);
    await expect(state.flush()).rejects.toThrow('lost acknowledgement');
    handle.loseReceipt = false;
    state.touchUserCredential('cred', firstSeen);
    await state.flush();
    expect((await coldState(handle)).userCredentials?.[0].expiresAt).toBe(firstSeen);
    await store.close();
  });

  it.each([false, true])('慢全局保存只记录触发最宽范围的调用位置，普通写在前为 %s', async first => {
    const { state, store } = await accessFixture();
    const before = new Set(getExperienceSamples());
    const clock = vi.spyOn(performance, 'now');
    let t = performance.now();
    clock.mockImplementation(() => t += 60);
    try {
      const general = () => state.addPrincipal({ id: 'opaque-id', kind: 'human', name: 'SENSITIVE_TEST_NAME', status: 'active', createdAt: firstSeen });
      Object.assign(state.getState(), { opaqueFieldName: 'opaque-value' });
      if (first) general();
      state.touchPrincipalSeen('human');
      state.recordDeployDuration('opaque-project', 'release', 1250);
      if (!first) general();
      await state.flush();
      state.recordDeployDuration('opaque-project', 'release', 1300);
      await state.flush();
      state.touchUserCredential('cred', extended);
      await state.flush();
    } finally { clock.mockRestore(); await store.close(); }
    const added = getExperienceSamples().filter(x => !before.has(x));
    const samples = added.filter(x => x.kind === 'global-snapshot');
    expect(samples.map(x => [x.scope, x.projection, x.outcome])).toEqual([
      ['general', 'rebuild', 'patch'], ['runtime', 'reuse-eligible', 'patch'], ['accessTimes', 'timestamps', 'patch'],
    ]);
    expect(samples[0].caller.join(' ')).toContain('addPrincipal');
    expect(samples[1].caller).toEqual([]);
    expect(samples[2].caller).toEqual([]);
    expect([...samples[0].groups].sort()).toEqual(['access', 'other']);
    expect(samples[2].groups).toEqual(['access']);
    expect(samples.every(x => x.cloneMs >= 50)).toBe(true);
    expect(JSON.stringify(samples)).not.toMatch(/opaque|SENSITIVE_TEST_NAME|fixture|[\\/]/);
    expect(added.filter(x => x.kind === 'state-snapshot')).toHaveLength(0);
  });

  it('运行记录重用多页验收报告，后续普通更新仍逐页落库并保留未变的内容', async () => {
    const { state, store, handle } = await accessFixture();
    const reports = state.getState().acceptanceReports!;
    reports[0].title = '跨页正文'.repeat(80000);
    reports.push({ ...reports[0], id: 'b', title: '未改动' });
    state.save([{ kind: 'global' }]);
    await state.flush();
    const reads = vi.spyOn(reports, Symbol.iterator);
    try {
      state.recordDeployDuration('p', 'release', 1250);
      state.touchPrincipalSeen('human');
      await state.flush();
      expect(reads).not.toHaveBeenCalled();
      const read = await coldState(handle);
      expect(read.acceptanceReports?.[0].title).toBe(reports[0].title);
      expect(read.deployDurationSamples).toEqual(state.getState().deployDurationSamples);
      expect(read.principals).toEqual(state.getState().principals);
    } finally { reads.mockRestore(); }
    reports[0].title = '已更新';
    state.recordDeployDuration('p', 'release', 1130);
    state.save([{ kind: 'global' }]);
    await state.flush();
    expect((await coldState(handle)).acceptanceReports).toEqual(reports);
    await store.close();
  });

  it('尚未到攒批阈值的发布尾部不能在访问时间更新中丢失', async () => {
    const { state, store, handle } = await accessFixture();
    state.addReleaseRun({ releaseId: 'r', projectId: 'p', branchId: 'unused', commitSha: 'a'.repeat(40),
      artifact: { type: 'branch-preview', commitSha: 'a'.repeat(40), branchId: 'unused', branchName: 'main' },
      targetId: 'target', planId: 'plan', status: 'running', startedAt: firstSeen, logs: [], seq: 0 });
    state.appendReleaseRunLog('r', { level: 'info', message: 'first', at: firstSeen });
    await state.flush();
    state.appendReleaseRunLog('r', { level: 'info', message: 'pending', at: '2026-01-01T10:00:00.100Z' });
    state.touchUserCredential('cred', extended);
    await state.flush();
    const read = await coldState(handle);
    expect(read.releaseRuns?.r.logs.map(x => x.message)).toEqual(['first', 'pending']);
    expect(read.userCredentials?.[0].expiresAt).toBe(extended);
    await store.close();
  });

  it('验收报告视频标记经版本检查落库，冷读仅多出 hasVideo，已有报告和其他字段不变', async () => {
    const handle = new PatchHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const at = '2026-11-10T06:02:03.000Z';
    const body = '<video src="walkthrough.webm"></video>';
    const report = { id: 'legacy', title: '旧验收', format: 'html' as const, storage: 'object' as const,
      objectKey: 'legacy.html', sizeBytes: Buffer.byteLength(body), createdAt: at, updatedAt: at, verdict: 'pass' as const };
    const known = { ...report, id: 'existing', objectKey: 'existing.html', hasVideo: false };
    store.save({ ...emptyState(), acceptanceReports: structuredClone([report, known]) });
    await store.flush();
    const state = new StateService('/unused/state.json', undefined, store);
    state.load();
    state.setReportObjectStore({ isConfigured: () => true, get: async () => body, put: vi.fn(), remove: vi.fn() });
    state.save();
    await state.flush();
    handle.updates.length = 0;
    const replaced = handle.global.replaceWrites.length;
    const stored = handle.global.docs.get('global')!.state;
    expect(stored).not.toHaveProperty('acceptanceReports');
    const history = structuredClone((stored as { historyV1: Record<string, string> }).historyV1);
    expect(history.acceptanceReports).toMatch(/^[a-f0-9]{64}$/);
    const readback = new MongoSplitStateBackingStore(handle);
    try {
      const plan = videoInventory(state, null, '', 1);
      expect(plan.missing).toBe(1);
      await new ReportVideoBackfill(state).apply(null, plan.candidates, new AbortController().signal);
      expect(handle.global.replaceWrites).toHaveLength(replaced);
      expect(handle.updates).toHaveLength(1);
      const patch = handle.updates[0].$set;
      expect(Object.keys(patch).sort()).toEqual(['state.historyV1', 'updatedAt']);
      expect(patch['state.historyV1']).toStrictEqual({ ...history, acceptanceReports: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(patch['state.historyV1']).not.toEqual(history);
      expect(handle.updates[0].$unset).toBeUndefined();
      await readback.init();
      expect(readback.load()!.acceptanceReports).toStrictEqual([{ ...report, hasVideo: true }, known]);
    } finally {
      await readback.close();
      await store.close();
    }
  });

  it('只发变化字段，删除使用 unset，更新与旧值都不受异步期间的 live 变化影响', async () => {
    const { handle, state, save, doc } = await globalFixture();
    await save();
    expect(handle.updates).toHaveLength(0);
    state.customEnv.nested = '确认时刻';
    delete state.scheduledJobRuns;
    const writing = save();
    state.customEnv.nested = '未保存';
    await writing;
    expect(handle.updates).toEqual([{
      $set: { 'state.customEnv': { nested: '确认时刻' }, updatedAt: expect.any(String) },
      $unset: { 'state.scheduledJobRuns': '' },
    }]);
    expect(doc().state.customEnv.nested).toBe('确认时刻');
    expect(Object.hasOwn(doc().state, 'scheduledJobRuns')).toBe(false);
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    const loaded = reopened.load()!;
    expect(loaded.customEnv.nested).toBe('确认时刻');
    // 从库中重建的默认值不能直接作为增量基准。
    loaded.nextPortIndex++;
    reopened.save(loaded, [{ kind: 'global' }]);
    await reopened.flush();
    expect(handle.global.replaceWrites).toHaveLength(2);
    expect(handle.updates).toHaveLength(1);
  });

  it('写入在途时连续 flush，从 A 改成 B 又回到 A，必须等待真实落库', async () => {
    const { handle, state, save, doc } = await globalFixture();
    let release!: () => void;
    handle.waitForUpdate = new Promise(resolve => { release = resolve; });
    state.nextPortIndex = 1;
    const first = save();
    expect(handle.updates).toHaveLength(1);
    state.nextPortIndex = 0;
    const second = save();
    release();
    await Promise.all([first, second]);
    expect(doc().state.nextPortIndex).toBe(0);
    expect(handle.global.replaceWrites).toHaveLength(2);
  });

  it.each(['lost', 'missing', 'stale'])('未确认的 %s 写不能报成功，恢复时即便值回滚也得重新对账', async fault => {
    const { handle, state, save, doc } = await globalFixture();
    if (fault === 'lost') handle.loseReceipt = true;
    if (fault === 'missing') handle.global.docs.clear();
    if (fault === 'stale') doc().updatedAt = 'other';
    state.nextPortIndex = 1;
    await expect(save()).rejects.toThrow(fault === 'lost' ? 'lost acknowledgement' : 'version mismatch');
    if (fault === 'lost') expect(doc().state.nextPortIndex).toBe(1);
    handle.loseReceipt = false;
    state.nextPortIndex = 0;
    await save();
    expect(doc().state.nextPortIndex).toBe(0);
    expect(handle.global.replaceWrites).toHaveLength(2);
    state.nextPortIndex = 2;
    await save();
    expect(doc().state.nextPortIndex).toBe(2);
    expect(handle.updates).toHaveLength(2);
  });

  it('字段名不能拼成路径，未知根键回到整份替换', async () => {
    const { handle, state, save, doc } = await globalFixture();
    Object.assign(state, { 'customEnv.nested': 'literal' });
    await save();
    expect(handle.updates).toHaveLength(0);
    expect(doc().state.customEnv.nested).toBe('原值');
    expect(handle.global.replaceWrites).toHaveLength(2);
  });
});

describe('MongoSplitStateBackingStore', () => {
  it.each(['full', 'hint'] as const)('yields during large %s diffs without mixing live writes into the frozen batch', async mode => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = emptyState();
    state.projects = Array.from({ length: 260 }, (_, i) => ({ id: String(i), name: 'before' } as Project));
    store.save(state, mode === 'hint' ? [{ kind: 'projects' }] : undefined);
    const tick = new Promise<number>(resolve => setImmediate(() => {
      state.projects![259].name = 'after';
      resolve(handle.projects.bulkWrites.length);
    }));
    await store.flush();
    expect(await tick).toBe(0);
    expect(handle.projects.bulkWrites).toHaveLength(1);
    expect(handle.projects.docs.get('259')!.doc.name).toBe('before');
    store.save(state, [{ kind: 'projects' }]);
    await store.flush();
    expect(handle.projects.bulkWrites[1]).toHaveLength(1);
    expect(handle.projects.docs.get('259')!.doc.name).toBe('after');
  });

  it('leaves the legacy source intact if a split history write fails on the first scoped save', async () => {
    const handle = new FakeSplitHandle();
    const at = '2026-07-08T01:00:00.000Z';
    const state = emptyState();
    state.selfUpdateHistory = [{ ts: at, branch: 'main', fromSha: 'a', toSha: 'b', trigger: 'manual', status: 'success' }];
    state.githubWebhookDeliveries = [makeDelivery('legacy-1', at)];
    state.activityLogs = { p: [makeActivityLog('p', 9, at)] };
    handle.global.docs.set('global', { _id: 'global', state, updatedAt: 't' });
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    handle.activityLogs.failNextBulkWrite = new Error('unavailable');
    store.save(store.load()!, [{ kind: 'branches', id: 'other' }]);
    await expect(store.flush()).rejects.toThrow('unavailable');
    expect(handle.global.replaceWrites).toHaveLength(0);
    await store.flush();
    expect(handle.global.docs.get('global')!.state.activityLogs).toBeUndefined();
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    expect(cold.load()!.selfUpdateHistory).toMatchObject([{ ts: at }]);
    expect(cold.load()!.githubWebhookDeliveries).toMatchObject([{ id: 'legacy-1' }]);
    expect(cold.load()!.activityLogs?.p).toMatchObject([{ id: 'p:9' }]);
  });

  it('records the unscoped caller for a full snapshot and leaves a hinted save partial', async () => {
    const store = new MongoSplitStateBackingStore(new FakeSplitHandle());
    await store.init();
    const state = emptyState();
    function triggerUnscopedSave() { store.save(state); }
    triggerUnscopedSave();
    await store.flush();
    const samples = () => getExperienceSamples().filter(sample => sample.kind === 'state-snapshot');
    const full = samples().at(-1);
    expect(full).toMatchObject({ reason: 'unscoped-save' });
    expect(full?.caller).toEqual(expect.arrayContaining([expect.stringContaining('triggerUnscopedSave')]));
    store.save(state, [{ kind: 'global' }]);
    await store.flush();
    expect(samples().at(-1)).toEqual(full);
  });

  it('persists a peer branch receipt when the project rotates its oldest deployment', async () => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    const at = '2026-07-20T12:00:00.000Z';
    seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
    seed.branches.old = { id: 'old', projectId: 'prd-agent', branch: 'feature/old', worktreePath: '/unused',
      status: 'idle', createdAt: at, services: {}, lastDeploymentRunId: 'prior', currentVersionId: 'v' };
    seed.branches.peer = { id: 'peer', projectId: 'prd-agent', branch: 'feature/peer', worktreePath: '/unused2',
      status: 'idle', createdAt: at, services: {} };
    seed.deploymentRuns = { prior: { ...makeRun('prior', 'old'), startedAt: at,
      versionId: 'v', status: 'running', phase: 'complete', finishedAt: at } };
    store.save(seed); await store.flush();
    const state = new StateService('/tmp/cds-rotation-unused/state.json', undefined, store);
    state.load();
    await state.flush();
    try {
      for (let i = 0; i < MAX_DEPLOYMENT_RUNS_PER_PROJECT; i++) {
        state.addDeploymentRun({ ...makeRun('new-' + i, 'peer'), status: 'running', phase: 'complete' });
      }
      await state.flush();
      const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
      try {
        const durable = reopened.load()!;
        expect(durable.deploymentRuns?.prior).toBeUndefined();
        expect(durable.branches.old.previewRunReceipt).toMatchObject({ id: 'prior', versionId: 'v', branchId: 'old' });
        expect(durable.branches.old.previewRunReceipt).not.toHaveProperty('events');
        expect(durable.branches.peer.previewRunReceipt).toBeUndefined();
      } finally { await reopened.close(); }
    } finally { await store.close(); }
  });

  it.each(['normal', 'pending-partial', 'pending-full'] as const)('persists branch removal and its related state without dropping %s writes', async mode => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    const at = '2026-07-21T00:00:00.000Z';
    seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
    seed.branches.b = { id: 'b', projectId: 'prd-agent', branch: 'feature/remove', worktreePath: '/unused',
      status: 'idle', createdAt: at, services: {} };
    seed.branches.other = { ...seed.branches.b, id: 'other', branch: 'feature/other' };
    seed.defaultBranch = 'b';
    seed.deploymentRuns = { keep: makeRun('keep', 'other') };
    seed.githubWebhookDeliveries = [makeDelivery('prior', at)];
    store.save(seed); await store.flush();
    const state = new StateService('/tmp/cds-remove-unused/state.json', undefined, store);
    state.load();
    state.updateProject('prd-agent', { previewAddresses: {
      'feature/remove': { customSubdomain: 'retiring' }, 'feature/other': { customSubdomain: 'unchanged' },
    } });
    for (const branchId of ['b', 'other']) {
      state.upsertUptimeMonitor({ id: branchId, name: branchId, kind: 'health-json', enabled: true,
        projectId: 'prd-agent', boundBranchId: branchId, url: 'https://service.test/health', createdAt: at, updatedAt: at });
    }
    state.getState().logs.b = [];
    state.save(); await state.flush();
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      if (mode !== 'normal') {
        state.getBranch('other')!.status = 'running';
        state.save(mode === 'pending-full' ? undefined : [{ kind: 'branches', id: 'other' }]);
      }
      state.appendActivityLog('prd-agent', { type: 'branch-deleted', branchId: 'b', branchName: 'feature/remove', actor: 'test' });
      state.removeLogs('b');
      expect(state.removeBranch('b')).toEqual(['b']);
      await state.flush();
      expect(clones.mock.calls.filter(([v]) => v === state.getState())).toHaveLength(mode === 'pending-full' ? 1 : 0);
      clones.mockRestore();
      const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
      try {
        const durable = reopened.load()!;
        expect(durable.branches.b).toBeUndefined();
        expect(durable.branches.other.status).toBe(mode === 'normal' ? 'idle' : 'running');
        expect(durable.defaultBranch).toBeNull();
        expect(durable.logs.b).toBeUndefined();
        const project = durable.projects!.find(p => p.id === 'prd-agent')!;
        expect(project.previewAddresses).toEqual({ 'feature/other': { customSubdomain: 'unchanged' } });
        expect(project.previewAddressAudit?.at(-1)).toMatchObject({ branchId: 'b', action: 'release' });
        expect(durable.uptimeMonitors?.b).toBeUndefined();
        expect(durable.uptimeMonitors?.other?.boundBranchId).toBe('other');
        expect(durable.activityLogs?.['prd-agent']?.at(-1)).toMatchObject({ type: 'branch-deleted', branchId: 'b' });
        expect(durable.deploymentRuns?.keep.branchId).toBe('other');
        expect(durable.githubWebhookDeliveries?.[0]?.id).toBe('prior');
      } finally { await reopened.close(); }
    } finally { clones.mockRestore(); await store.close(); }
  });

  it.each(['accepted', 'deferred', 'ambiguous', 'claimed', 'obsolete', 'pending-full'] as const)(
    'maintenance webhook %s checkpoints only the affected branch and keeps unrelated writes', async mode => {
      const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
      await store.init();
      const seed = emptyState();
      const createdAt = '2026-07-21T00:00:00.000Z';
      seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
      seed.branches.b = { id: 'b', projectId: 'prd-agent', branch: 'feature/retry', worktreePath: '/unused',
        status: 'idle', createdAt, services: {}, githubCommitSha: mode === 'obsolete' ? 'new' : 'abc',
        lastDeployDispatchCommitSha: 'abc', lastDeployDispatchStatus: 'failed', lastDeployDispatchSource: 'webhook',
        maintenanceDeferredDeploy: { commitSha: 'abc', createdAt, attempts: 0, claimed: mode === 'claimed' } };
      seed.branches.other = { id: 'other', projectId: 'prd-agent', branch: 'feature/other', worktreePath: '/unused',
        status: 'idle', createdAt, services: {} };
      seed.deploymentRuns = { keep: makeRun('keep', 'other') };
      seed.githubWebhookDeliveries = [makeDelivery('prior', createdAt)];
      store.save(seed); await store.flush();
      const state = new StateService('/tmp/cds-maintenance-unused/state.json', undefined, store);
      state.load(); await state.flush();
      const readDurable = async () => {
        const reader = new MongoSplitStateBackingStore(handle);
        await reader.init();
        try { return reader.load()!; } finally { await reader.close(); }
      };
      const clones = vi.spyOn(globalThis, 'structuredClone');
      try {
        state.getBranch('other')!.status = 'running';
        state.save(mode === 'pending-full' ? undefined : [{ kind: 'branches', id: 'other' }]);
        const claims: unknown[] = [];
        await resumeMaintenanceDeploys(state, {
          now: () => Date.parse(createdAt) + 60_000, draining: () => false,
          dispatch: async () => {
            claims.push((await readDurable()).branches.b.maintenanceDeferredDeploy);
            if (mode === 'deferred') throw new SelfUpdateDeferredError('draining');
            if (mode === 'ambiguous') throw new Error('timeout');
          },
        });
        const sends = mode !== 'claimed' && mode !== 'obsolete';
        expect(claims).toEqual(sends ? [{ commitSha: 'abc', createdAt, attempts: 1, claimed: true }] : []);
        const durable = await readDurable();
        const branch = durable.branches.b;
        expect(branch.lastDeployDispatchStatus).toBe(mode === 'accepted' || mode === 'pending-full' ? 'accepted'
          : mode === 'deferred' ? 'queued' : mode === 'obsolete' ? undefined : 'failed');
        expect(branch.maintenanceDeferredDeploy).toEqual(mode === 'deferred'
          ? { commitSha: 'abc', createdAt, attempts: 1, claimed: false } : undefined);
        expect(durable.branches.other.status).toBe('running');
        expect(durable.deploymentRuns?.keep.branchId).toBe('other');
        expect(durable.githubWebhookDeliveries?.[0]?.id).toBe('prior');
        expect(clones.mock.calls.filter(([value]) => value === state.getState())).toHaveLength(mode === 'pending-full' ? 1 : 0);
      } finally { clones.mockRestore(); await store.close(); }
    });

  it.each(['touch-only', 'pending-global-hint', 'pending-full'] as const)('scheduler access persists only its branch while preserving %s work', async mode => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
    seed.branches.b = { id: 'b', projectId: 'prd-agent', branch: 'feature/touch', worktreePath: '/unused',
      status: 'running', createdAt: '2026-07-21T00:00:00.000Z', services: {} };
    seed.branches.other = { ...seed.branches.b, id: 'other', branch: 'feature/other' };
    seed.deploymentRuns = Object.fromEntries(Array.from({ length: 20 }, (_, i) => {
      const run = makeRun(`unrelated-${i}`, 'other'); run.events[0].message = 'history'.repeat(1024); return [run.id, run];
    }));
    seed.githubWebhookDeliveries = Array.from({ length: 20 }, (_, i) => makeDelivery(`delivery-${i}`, '2026-07-21T00:00:01.000Z'));
    store.save(seed); await store.flush();
    const state = new StateService('/tmp/cds-touch-unused/state.json', undefined, store);
    state.load(); await state.flush();
    const observedAt = Date.parse('2026-07-21T00:01:00.000Z');
    const scheduler = new SchedulerService(state, { enabled: true, maxHotBranches: 3,
      idleTTLSeconds: 900, tickIntervalSeconds: 60, pinnedBranches: [] }, { now: () => observedAt });
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      if (mode !== 'touch-only') {
        state.allocatePort(10000);
        state.save(mode === 'pending-global-hint' ? [{ kind: 'global' }] : undefined);
      }
      scheduler.touch('b'); await state.flush();
      // A real complete state copy also includes unrelated large run/webhook history.
      // A pending full save keeps its original broad durability obligation.
      expect(clones.mock.calls.filter(([value]) => value === state.getState()))
        .toHaveLength(mode === 'pending-full' ? 1 : 0);
      clones.mockRestore();
      const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
      try {
        const durable = reopened.load()!;
        expect(durable.branches.b.lastAccessedAt).toBe(new Date(observedAt).toISOString());
        expect(durable.branches.other.lastAccessedAt).toBeUndefined();
        expect(durable.nextPortIndex).toBe(mode === 'touch-only' ? 0 : 1);
        expect(Object.keys(durable.deploymentRuns || {})).toHaveLength(20);
        expect(durable.deploymentRuns?.['unrelated-0']?.events[0].message).toBe('history'.repeat(1024));
        expect(durable.githubWebhookDeliveries).toHaveLength(20);
      } finally { await reopened.close(); }
    } finally { clones.mockRestore(); scheduler.stop(); await store.close(); }
  });

  it.each(['scoped', 'pending-full'] as const)('boot heat and image claims preserve %s state across reopen', async mode => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
    const running: BranchEntry = { id: 'b', projectId: 'prd-agent', branch: 'main', worktreePath: '/unused',
      status: 'running', createdAt: '2026-07-21T00:00:00.000Z', services: {} };
    seed.branches = { b: running, cold: { ...running, id: 'cold', branch: 'cold', heatState: 'cold' },
      idle: { ...running, id: 'idle', branch: 'idle', status: 'idle' }, another: { ...running, id: 'another', branch: 'another' } };
    seed.deploymentRuns = Object.fromEntries(Array.from({ length: 20 }, (_, i) => {
      const run = makeRun('kept-' + i, 'cold'); run.events[0].message = 'history'.repeat(1024); return [run.id, run];
    }));
    store.save(seed); await store.flush();
    const state = new StateService('/tmp/cds-boot-unused/state.json', undefined, store);
    state.load(); await state.flush();
    const scheduler = new SchedulerService(state, { enabled: true, maxHotBranches: 3,
      idleTTLSeconds: 900, tickIntervalSeconds: 60, pinnedBranches: [] });
    const clones = vi.spyOn(globalThis, 'structuredClone');
    const saves = vi.spyOn(state, 'save');
    try {
      state.getState().buildProfiles.push({ id: 'web', projectId: 'prd-agent', name: 'web',
        dockerImage: 'node', workDir: '.', containerPort: 8080 } as CdsState['buildProfiles'][number]);
      state.getState().infraServices.push({ id: 'db', projectId: 'prd-agent', status: 'running' } as CdsState['infraServices'][number]);
      if (mode === 'pending-full') state.save();
      state.save([{ kind: 'global' }]);
      scheduler.restoreRunningHeat();
      expect(saves).toHaveBeenLastCalledWith(expect.arrayContaining([
        { kind: 'branches', id: 'b' }, { kind: 'branches', id: 'another' },
      ]));
      saves.mockClear();
      scheduler.restoreRunningHeat();
      expect(saves).not.toHaveBeenCalled();
      state.updateBranchGithubMeta('b', { ciTargetSha: 'a'.repeat(40), ciImageStatus: 'ready' });
      state.save([{ kind: 'branches', id: 'b' }]);
      await state.flush();
      expect(clones.mock.calls.filter(([v]) => v === state.getState())).toHaveLength(mode === 'scoped' ? 0 : 1);
      clones.mockRestore();
      const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
      try {
        const durable = reopened.load()!;
        expect(durable.branches.b).toMatchObject({ heatState: 'hot', ciTargetSha: 'a'.repeat(40), ciImageStatus: 'ready' });
        expect(durable.branches.b.lastAccessedAt).toBeUndefined();
        expect(durable.branches.another.heatState).toBe('hot');
        expect(durable.branches.cold.heatState).toBe('cold');
        expect(durable.branches.idle.heatState).toBeUndefined();
        expect(durable.buildProfiles).toContainEqual(expect.objectContaining({ id: 'web' }));
        expect(durable.infraServices).toContainEqual(expect.objectContaining({ id: 'db', status: 'running' }));
        expect(Object.keys(durable.deploymentRuns ?? {})).toHaveLength(20);
        for (const run of Object.values(durable.deploymentRuns ?? {})) expect(run.events[0].message).toBe('history'.repeat(1024));
      } finally { await reopened.close(); }
    } finally { saves.mockRestore(); clones.mockRestore(); scheduler.stop(); await store.close(); }
  });

  it.each([false, true])('分支移除记录只更新全局字段，保留别名、历史及待写全量 pending=%s', async pending => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    seed.deploymentRuns = { prior: makeRun('prior', 'b') };
    store.save(seed); await store.flush();
    const state = new StateService('/unused/state.json', undefined, store);
    state.load(); await state.flush();
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      if (pending) {
        state.getState().nextPortIndex = 271;
        state.save();
      }
      const removed = { previewSlug: 'app-test', branch: 'test', branchId: 'b', projectId: 'proj',
        reason: 'merged' as const, removedAt: '2026-12-15T00:00:00.000Z', prNumber: 42 };
      state.recordRemovedBranch(removed);
      state.recordRemovedBranch({ ...removed, branchId: 'canonical', removedAt: '2026-12-15T00:00:01.000Z' });
      state.recordRemovedBranch({ ...removed, reason: 'abandoned', removedAt: '2026-12-15T00:00:02.000Z' });
      await state.flush();
      expect(clones.mock.calls.filter(([obj]) => obj === state.getState())).toHaveLength(pending ? 1 : 0);
      const reopened = new MongoSplitStateBackingStore(handle);
      await reopened.init();
      try {
        const result = reopened.load()!;
        expect(result.removedBranches?.['app-test']).toMatchObject({
          branchId: 'b', aliases: ['canonical'], prNumber: 42, reason: 'merged',
        });
        expect(result.deploymentRuns?.prior.id).toBe('prior');
        if (pending) expect(result.nextPortIndex).toBe(271);
      } finally { await reopened.close(); }
    } finally { clones.mockRestore(); await store.close(); }
  });

  it.each([false, true])('容器停止只持久化所属分支、统计和活动，保留待写全量 pending=%s', async pending => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
    seed.branches.b = { id: 'b', projectId: 'prd-agent', branch: 'main', worktreePath: '/unused',
      status: 'running', createdAt: '2026-07-21T00:00:00.000Z', services: {
        api: { profileId: 'api', status: 'running', hostPort: 9051, containerName: 'api-main' },
        web: { profileId: 'web', status: 'running', hostPort: 9052, containerName: 'web-main' },
      } };
    seed.deploymentRuns = { prior: makeRun('prior', 'b') };
    store.save(seed); await store.flush();
    const state = new StateService('/unused/state.json', undefined, store);
    state.load(); await state.flush();
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      if (pending) {
        state.getState().nextPortIndex = 271;
        state.save();
      }
      const oom = { branchId: 'b', profileId: 'api', containerName: 'api-main', action: 'oom', oomKilled: true, attrs: {} };
      expect(applyDockerStop(state, { ...oom, containerName: 'stale' })).toBeUndefined();
      expect(applyDockerStop(state, oom)?.classified.unexpected).toBe(true);
      expect(applyDockerStop(state, { ...oom, action: 'die' })).toBeUndefined();
      await state.flush();
      expect(handle.branches.docs.get('b')?.doc.status).toBe('running');
      expect(handle.branches.docs.get('b')?.doc.services.web.status).toBe('running');
      expect(handle.branches.docs.get('b')?.doc.services.api.status).toBe('error');
      const final = applyDockerStop(state, { ...oom, profileId: 'web', containerName: 'web-main' });
      expect(final?.branch.status).toBe('error');
      await state.flush();
      expect(clones.mock.calls.filter(([obj]) => obj === state.getState())).toHaveLength(pending ? 1 : 0);
      const reopened = new MongoSplitStateBackingStore(handle);
      await reopened.init();
      try {
        const result = reopened.load()!;
        expect(result.branches.b).toMatchObject({ status: 'error', stopCount: 2, lastStopReason: final!.classified.reason });
        expect(result.projects.find(project => project.id === 'prd-agent')?.stopCount).toBe(2);
        expect(result.activityLogs?.['prd-agent'].filter(row => row.type === 'crash')).toHaveLength(2);
        expect(result.deploymentRuns?.prior.id).toBe('prior');
        if (pending) expect(result.nextPortIndex).toBe(271);
      } finally { await reopened.close(); }
    } finally { clones.mockRestore(); await store.close(); }
  });

  it('卡住恢复按分支去重，镜像落后时同时保留告警和旧部署历史', async () => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    const now = '2026-07-21T00:00:00.000Z';
    for (const id of ['a', 'b']) {
      seed.branches[id] = { id, projectId: 'default', branch: id, worktreePath: '/unused',
        status: 'building', createdAt: now, services: {} };
    }
    seed.deploymentRuns = { prior: makeRun('prior', 'a') };
    store.save(seed); await store.flush();
    const state = new StateService('/unused/state.json', undefined, store);
    state.load(); await state.flush();
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      const changes = [
        { kind: 'service-status-finalized', branchId: 'a' },
        { kind: 'branch-status-finalized', branchId: 'a' },
      ] as const;
      expect(stuckDeploySaveHints(changes)).toEqual([{ kind: 'branches', id: 'a' }]);
      state.getBranch('a')!.status = 'error';
      state.getBranch('b')!.ciImageError = 'outdated';
      state.appendLog('b', { type: 'build', startedAt: now, status: 'error', events: [] });
      const hints = stuckDeploySaveHints([...changes, { kind: 'express-head-divergence', branchId: 'b' }]);
      expect(hints).toEqual([{ kind: 'branches', id: 'a' }, { kind: 'branches', id: 'b' }, { kind: 'global' }]);
      state.save(hints);
      await state.flush();
      expect(clones.mock.calls.filter(([obj]) => obj === state.getState())).toHaveLength(0);
      const reopened = new MongoSplitStateBackingStore(handle);
      await reopened.init();
      try {
        const result = reopened.load()!;
        expect(result.branches.a.status).toBe('error');
        expect(result.branches.b.ciImageError).toBe('outdated');
        expect(result.logs.b.at(-1)?.status).toBe('error');
        expect(result.deploymentRuns?.prior.id).toBe('prior');
      } finally { await reopened.close(); }
    } finally { clones.mockRestore(); await store.close(); }
  });

  it.each(['scheduler', 'local-stop'] as const)('%s 提交分支、统计、活动和容器日志归档，不复制部署历史', async source => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
    seed.branches.b = { id: 'b', projectId: 'prd-agent', branch: 'main', worktreePath: '/unused',
      status: 'running', createdAt: '2026-07-21T00:00:00.000Z', services: {} };
    seed.deploymentRuns = { prior: makeRun('prior', 'b') };
    store.save(seed); await store.flush();
    const state = new StateService('/unused/state.json', undefined, store);
    state.load(); await state.flush();
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      const branch = state.getBranch('b')!;
      branch.status = 'idle';
      state.incrementBranchStat('b', 'stopCount');
      state.appendActivityLog('prd-agent', { type: 'stop', actor: 'scheduler', branchId: 'b' });
      state.appendContainerLogArchive('b', { projectId: 'prd-agent', profileId: 'web', source: 'scheduler-stop',
        masked: true, logs: 'log from cooling' });
      saveBranchStop(state, branch, source);
      await state.flush();
      expect(clones.mock.calls.filter(([obj]) => obj === state.getState())).toHaveLength(0);
      const reopened = new MongoSplitStateBackingStore(handle);
      await reopened.init();
      try {
        const result = reopened.load()!;
        expect(result.branches.b).toMatchObject({ status: 'idle', stopCount: 1 });
        expect(result.projects.find(project => project.id === 'prd-agent')?.stopCount).toBe(1);
        expect(result.activityLogs?.['prd-agent'].at(-1)?.type).toBe('stop');
        expect(result.containerLogArchives?.b[0].logs).toBe('log from cooling');
        expect(result.deploymentRuns?.prior.id).toBe('prior');
      } finally { await reopened.close(); }
    } finally { clones.mockRestore(); await store.close(); }
  });

  it.each([false, true])('执行器注册、心跳、失联和移除只保存关联实体，不吞掉待写全量变更 pending=%s', async pending => {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    // 这条回归验证远程心跳的持久化。显式声明原归属，避免依赖心跳隐式接管本机分支。
    const owner = 'remote';
    seed.branches.kept = { id: 'kept', branch: 'kept', executorId: owner, worktreePath: '/unused', status: 'idle', services: {},
      createdAt: '2026-07-21T00:00:00Z', projectId: 'default' };
    seed.deploymentRuns = { retained: makeRun('retained', 'kept') };
    store.save(seed); await store.flush();
    const state = new StateService('/tmp/cds-registry-unused/state.json', undefined, store);
    state.load(); await state.flush();
    const registry = new ExecutorRegistry(state);
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      if (pending) {
        state.getState().nextPortIndex = 137;
        state.save();
      }
      const local = registry.registerEmbeddedMaster(9900, 'demo');
      await state.flush();
      const node = registry.register({ id: owner, host: 'localhost', port: 9901,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 2 } });
      await state.flush();
      const load = { memoryUsedMB: 13, cpuPercent: 5 };
      const branches = { kept: { status: 'running', services: {} }, fresh: { status: 'idle', services: {} } };
      expect(registry.heartbeat(node.id, { load, branches })).toBe(true);
      await state.flush();
      expect(handle.branches.docs.get('kept')?.doc.status).toBe('running');
      expect(handle.branches.docs.get('kept')?.doc.executorId).toBe(owner);
      expect(handle.branches.docs.get('fresh')?.doc.executorId).toBe(node.id);
      state.getExecutor(node.id)!.lastHeartbeat = new Date(Date.now() - 3_600_000).toISOString();
      registry['checkHealth']();
      await state.flush();
      expect(handle.global.docs.get('global')?.state.executors?.remote.status).toBe('offline');
      registry.remove(node.id);
      await state.flush();
      expect(clones.mock.calls.filter(([v]) => v === state.getState())).toHaveLength(pending ? 1 : 0);
      const reopened = new MongoSplitStateBackingStore(handle);
      await reopened.init();
      try {
        const result = reopened.load()!;
        if (pending) expect(result.nextPortIndex).toBe(137);
        expect(result.executors?.[local.id]?.role).toBe('embedded');
        expect(result.executors?.remote).toBeUndefined();
        expect(result.branches.kept.status).toBe('error');
        expect(result.branches.fresh.status).toBe('error');
        expect(result.deploymentRuns?.retained?.id).toBe('retained');
      } finally { await reopened.close(); }
    } finally { clones.mockRestore(); registry.stopHealthChecks(); await store.close(); }
  });

  it('persists migration, dispatch recovery, reports and alarm receipts without cloning unrelated history', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-scoped-notifications-'));
    const base = path.join(dir, 'worktrees'), legacy = path.join(base, 'preview');
    fs.mkdirSync(legacy, { recursive: true });
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    seed.branches.b = { id: 'b', branch: 'preview', worktreePath: legacy, status: 'idle', services: {},
      createdAt: '2026-07-21T00:00:00Z', lastDeployDispatchAt: '2026-07-21T00:01:00Z', lastDeployDispatchStatus: 'dispatching' };
    seed.deploymentRuns = { kept: makeRun('kept', 'b') };
    store.save(seed); await store.flush();
    const state = new StateService(path.join(dir, 'state.json'), dir, store);
    state.load(); await state.flush();
    const clones = vi.spyOn(globalThis, 'structuredClone'), saves = vi.spyOn(state, 'save');
    try {
      expect(WorktreeService.migrateStoredLayout(base, state)).toBe(1);
      await state.flush();
      saves.mockClear();
      expect(WorktreeService.migrateStoredLayout(base, state)).toBe(0);
      expect(saves).not.toHaveBeenCalled();
      const record = await state.createAcceptanceReportAsync({ title: 'initial', format: 'md', content: 'first' });
      await state.flush();
      await state.updateAcceptanceReportAsync(record.id, { title: 'updated', content: 'second' });
      await state.flush();
      state.upsertAlarmChannel({ id: 'receipt', name: 'receipt', kind: 'bark', enabled: true, projects: [],
        events: ['business-down'], createdAt: 1, updatedAt: 2 });
      await state.flush();
      expect(reconcileStaleDeployDispatches(state, { now: new Date('2026-07-21T01:00:00Z') })).toHaveLength(1);
      await state.flush();
      expect(clones.mock.calls.some(([v]) => v === state.getState())).toBe(false);
      expect(saves).not.toHaveBeenCalledWith();
      const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
      try {
        const durable = reopened.load()!;
        expect(durable.worktreeLayoutVersion).toBe(CURRENT_WORKTREE_LAYOUT_VERSION);
        expect(durable.branches.b).toMatchObject({ worktreePath: path.join(base, 'default', 'preview'),
          lastDeployDispatchStatus: 'interrupted' });
        expect(durable.logs.b.at(-1)?.events[0]?.step).toBe('webhook-dispatch');
        expect(durable.acceptanceReports).toContainEqual(expect.objectContaining({ id: record.id, title: 'updated' }));
        expect(durable.alarmChannels?.[0]?.id).toBe('receipt');
        expect(durable.deploymentRuns?.kept?.id).toBe('kept');
      } finally { await reopened.close(); }
    } finally {
      saves.mockRestore(); clones.mockRestore(); await store.close(); fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function acceptedRunFixture() {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle); await store.init();
    const seed = emptyState(); seed.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD' } as Project];
    seed.branches.b = { id: 'b', projectId: 'prd-agent', branch: 'main', worktreePath: '/unused', status: 'idle', createdAt: new Date().toISOString(), services: {} };
    store.save(seed); await store.flush();
    const state = new StateService('/tmp/cds-receipt-unused/state.json', undefined, store); state.load(); await state.flush();
    const runs = new DeploymentRunService(state), coordinator = new BranchOperationCoordinator();
    coordinator.begin({ projectId: 'prd-agent', branchId: 'b', kind: 'deploy', trigger: 'manual' });
    const request = { projectId: 'prd-agent', branchId: 'b', kind: 'deploy' as const, trigger: 'webhook' as const,
      commitPinned: true, commitSha: 'b'.repeat(40), configHash: 'cfg' };
    const decision = coordinator.begin(request);
    const input = captureDeploymentInput(state.getBranch('b')!, [], { TOKEN: 'synthetic-receipt-secret' }); input.configHash = 'cfg';
    const begin = () => runs.begin({ projectId: 'prd-agent', branchId: 'b', trigger: 'webhook', initialStatus: 'queued',
      operationId: decision.operationId, operationGeneration: decision.generation, commitSha: request.commitSha, configHash: 'cfg', executionInput: { request, input } });
    return { handle, store, state, runs, begin };
  }

  it.each(['global', 'other-run'])('自己的配对run保存成功后%s失败仍确认原受理，未保存变更继续对账', async (failure) => {
    const { handle, store, state, begin } = await acceptedRunFixture();
    let restoreUnrelatedFailure = () => {};
    if (failure === 'global') {
      (state.getState() as any).nextPortIndex = 123; state.save([{ kind: 'global' }]);
      vi.spyOn(handle.global, 'replaceOne').mockRejectedValueOnce(new Error('unrelated global failed'));
    } else {
      state.addDeploymentRun(makeRun('unrelated-run', 'b'));
      const unrelatedError = new Error('unrelated run failed');
      // 故障持续到本次 flush 结算；显式恢复后再核对原恢复断言，不绑定重试次数。
      const unrelatedWrite = vi.spyOn(handle.deploymentRuns, 'bulkWrite')
        .mockRejectedValue(unrelatedError);
      restoreUnrelatedFailure = () => unrelatedWrite.mockRestore();
    }
    const run = await begin();
    expect(handle.deploymentRuns.docs.get(run.id)?.executionIntent?.runId).toBe(run.id);
    try {
      await expect(store.flush()).rejects.toThrow(failure === 'global' ? 'unrelated global failed' : 'unrelated run failed');
    } finally {
      restoreUnrelatedFailure();
    }
    const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
    const afterRestart = new StateService('/tmp/cds-receipt-unused/reopen.json', undefined, reopened); afterRestart.load();
    const restored = new DeploymentRunService(afterRestart).restoreQueued(new BranchOperationCoordinator());
    expect(restored.map((r) => r.id)).toEqual([run.id]);
    await afterRestart.flush();
    state.save([{ kind: 'deploymentRuns', id: run.id }]); await state.flush();
    if (failure === 'global') expect(handle.global.docs.get('global')?.state.nextPortIndex).toBe(123);
    else expect(handle.deploymentRuns.docs.has('unrelated-run')).toBe(true);
  });

  it.each([false, true])('配对run保存后global仍挂起时已确认受理，不等待无关状态写入：全局依赖反例=%s', async waitForGlobal => {
    const { handle, state, begin } = await acceptedRunFixture();
    (state.getState() as any).nextPortIndex = 123; state.save([{ kind: 'global' }]);
    let release!: () => void, started!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const original = handle.global.replaceOne.bind(handle.global);
    vi.spyOn(handle.global, 'replaceOne').mockImplementationOnce(async (...args) => { started(); await hold; return original(...args); });
    let accepted = false;
    const run = begin().then(async value => {
      // 反例只在夹具边界增加真实全局依赖，检验判据能够拒绝它；不修改生产实现。
      if (waitForGlobal) await state.flush();
      accepted = true; return value;
    });
    let turn: ReturnType<typeof setImmediate> | undefined;
    try {
      await entered;
      // 断言受理不依赖仍未释放的全局写入，不约束内部 Promise continuation 层数。
      const completed = await Promise.race([run.then(() => true), new Promise<boolean>(resolve => {
        turn = setImmediate(() => resolve(false));
      })]);
      expect(completed).toBe(!waitForGlobal);
      expect(accepted).toBe(!waitForGlobal);
    } finally { if (turn) clearImmediate(turn); release(); await run; await state.flush(); }
  });

  it('前置分支写入失败不得确认或持久保存部署意图', async () => {
    const { handle, state, begin } = await acceptedRunFixture();
    handle.branches.failNextBulkWrite = new Error('branch failed before own write');
    await expect(begin()).rejects.toThrow('branch failed before own write');
    expect([...handle.deploymentRuns.docs.values()].some((doc) => doc.executionIntent)).toBe(false);
    // 调用方取消未受理记录，下一次恢复写入时不引入待执行的私有输入。
    const run = state.getDeploymentRuns()[0]; new DeploymentRunService(state).cancel(run.id, '受理失败');
    await state.flush();
  });

  it('没有新业务操作时失败状态仍在五秒内重试，未恢复期间健康检查失败', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    try {
      await store.init(); const state = emptyState(); state.nextPortIndex = 123;
      vi.spyOn(handle.global, 'replaceOne').mockRejectedValueOnce(new Error('transient global failure'));
      store.save(state); await expect(store.flush()).rejects.toThrow('transient global failure');
      expect(await store.isHealthy()).toBe(false);
      await vi.advanceTimersByTimeAsync(4999); expect(handle.global.docs.has('global')).toBe(false);
      await vi.advanceTimersByTimeAsync(1); expect(handle.global.docs.get('global')?.state.nextPortIndex).toBe(123);
      expect(await store.isHealthy()).toBe(true); await store.close();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['flush', 'retrySuccess'], ['close', 'retrySuccess'],
    ['flush', 'retryFailure'], ['close', 'retryFailure'],
  ] as const)('同失败代次%s等待本次真实写终态再结算：%s', async (method, retryOutcome) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    const firstError = new Error('first global write failed');
    const retryError = retryOutcome === 'retryFailure' ? new Error('retry global write failed') : undefined;
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const writes: Promise<void>[] = [];
    let attempted: Promise<{ error: unknown }> | undefined;
    const original = handle.global.replaceOne.bind(handle.global);
    const close = vi.spyOn(handle, 'close');
    const replace = vi.spyOn(handle.global, 'replaceOne')
      .mockRejectedValueOnce(firstError)
      .mockImplementationOnce((...args) => {
        const writing = (async () => {
          started();
          await gate;
          if (retryError) throw retryError;
          await original(...args);
        })();
        writes.push(writing);
        return writing;
      });
    try {
      await store.init();
      const state = emptyState(); state.nextPortIndex = 123;
      store.save(state);
      await expect(store.flush()).rejects.toBe(firstError);
      expect(await store.isHealthy()).toBe(false);
      expect(replace).toHaveBeenCalledTimes(1);
      expect(handle.global.docs.has('global')).toBe(false);

      // 不再 save，也不推进五秒时钟；重试仍属于原失败代次和同一 handle。
      let settled = false;
      attempted = (method === 'close' ? store.close() : store.flush()).then(
        () => { settled = true; return { error: undefined }; },
        (error: unknown) => { settled = true; return { error }; },
      );
      await entered;
      // 只让已排入的 Promise continuation 收束，不等待或触发重试定时器。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(replace).toHaveBeenCalledTimes(2);
      expect(writes).toHaveLength(1);
      expect.soft(settled).toBe(false);
      expect.soft(close).not.toHaveBeenCalled();
      expect(await store.isHealthy()).toBe(false);

      release();
      const writeError = await writes[0].then(() => undefined, (error: unknown) => error);
      expect(writeError).toBe(retryError);
      const result = await attempted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (retryError) {
        expect.soft(result.error).toBe(retryError);
        expect(await store.isHealthy()).toBe(false);
        expect(handle.global.docs.has('global')).toBe(false);
      } else {
        expect.soft(result.error).toBeUndefined();
        expect(await store.isHealthy()).toBe(true);
        expect(handle.global.docs.get('global')?.state.nextPortIndex).toBe(123);
      }
      expect(close).toHaveBeenCalledTimes(method === 'close' ? 1 : 0);
    } finally {
      release();
      await Promise.allSettled([...writes, ...(attempted ? [attempted] : [])]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      // 本例独占 fake clock；清理不再 flush，避免制造第三次写掩盖结算结果。
      vi.clearAllTimers();
      await handle.close();
      replace.mockRestore(); close.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([false, true])('写入确认连接中断时精确多数读取匹配=%s，不能借不相同的旧记录确认', async (matches) => {
    const { handle, state, begin } = await acceptedRunFixture();
    const original = handle.deploymentRuns.replaceOne.bind(handle.deploymentRuns);
    const write = vi.spyOn(handle.deploymentRuns, 'replaceOne').mockImplementationOnce(async (filter, doc, options) => {
      if (matches) await original(filter, BSON.deserialize(BSON.serialize(doc, { ignoreUndefined: options?.ignoreUndefined ?? false })) as typeof doc);
      throw new Error('write acknowledgement lost');
    });
    const read = vi.spyOn(handle.deploymentRuns, 'findOne');
    if (matches) {
      const run = await begin(); expect(handle.deploymentRuns.docs.get(run.id)?.doc.status).toBe('queued');
      expect(write.mock.calls[0][2]).toEqual({ upsert: true, writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 }, maxTimeMS: 5000, timeoutMS: 5000, ignoreUndefined: true });
    } else {
      await expect(begin()).rejects.toThrow('write acknowledgement lost');
      const run = state.getDeploymentRuns()[0]; new DeploymentRunService(state).cancel(run.id, '受理失败');
    }
    expect(read.mock.calls[0][1]).toEqual({ readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000, timeoutMS: 5000 });
    await state.flush();
  });

  it.each(['ordinary', 'reload', 'roundtrip', 'import'])('关键确认不能沿用%s普通写入或本地读取的内容缓存', async (mode) => {
    const { handle, store, state, runs, begin } = await acceptedRunFixture();
    const run = await begin();
    let target = state;
    if (mode === 'ordinary' || mode === 'reload') {
      runs.cancel(run.id, 'stop'); await state.flush();
      if (mode === 'reload') {
        const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
        target = new StateService('/tmp/cds-receipt-unused/cold.json', undefined, reopened); target.load(); await target.flush();
      }
    } else if (mode === 'roundtrip') {
      const original = structuredClone(run);
      state.updateDeploymentRun(run.id, (value) => { value.phase = 'ordinary'; }); await state.flush();
      state.updateDeploymentRun(run.id, (value) => { Object.assign(value, original); }); await state.flush();
    } else await store.forceFullSave(state.getState() as CdsState);
    const write = vi.spyOn(handle.deploymentRuns, 'replaceOne').mockRejectedValue(new Error('majority write unavailable'));
    const read = vi.spyOn(handle.deploymentRuns, 'findOne').mockResolvedValue(null);
    try {
      await expect(target.flushDeploymentRun(run.id)).rejects.toThrow('majority write unavailable');
      expect(write).toHaveBeenCalled();
      expect(write.mock.calls[0][2]?.writeConcern).toEqual({ w: 'majority', j: true, wtimeoutMS: 5000 });
      expect(read.mock.calls[0][1]?.readConcern).toEqual({ level: 'majority' });
    } finally { write.mockRestore(); read.mockRestore(); target.save([{ kind: 'deploymentRuns', id: run.id }]); await target.flush(); }
  });

  it('普通写入在途时发起关键确认，普通确认完成也不能免去多数写入', async () => {
    const { handle, state, runs, begin } = await acceptedRunFixture(); const run = await begin();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const original = handle.deploymentRuns.bulkWrite.bind(handle.deploymentRuns);
    const ordinary = vi.spyOn(handle.deploymentRuns, 'bulkWrite').mockImplementationOnce(async (...args) => { entered(); await gate; return original(...args); });
    const critical = vi.spyOn(handle.deploymentRuns, 'replaceOne');
    runs.cancel(run.id, 'stop'); const background = state.flush(); await reached;
    const confirmation = state.flushDeploymentRun(run.id);
    try {
      release(); await background; await confirmation;
      expect(critical).toHaveBeenCalledTimes(1);
      expect(critical.mock.calls[0][2]?.writeConcern).toEqual({ w: 'majority', j: true, wtimeoutMS: 5000 });
      expect(handle.deploymentRuns.docs.get(run.id)?.doc.status).toBe('cancelled');
    } finally { release(); await confirmation.catch(() => {}); ordinary.mockRestore(); critical.mockRestore(); await state.flush(); }
  });

  it('已经确认且没有新的部署变更时重复确认复用凭据，无关全局保存不使其失效', async () => {
    const { handle, state, begin } = await acceptedRunFixture(); const run = await begin();
    const critical = vi.spyOn(handle.deploymentRuns, 'replaceOne');
    (state.getState() as any).nextPortIndex += 1; state.save([{ kind: 'global' }]); await state.flush();
    await state.flushDeploymentRun(run.id); await state.flushDeploymentRun(run.id);
    expect(critical).not.toHaveBeenCalled();
  });

  it('迟到关键写入不能用旧代次缓存确认其间发生的新变更，即使最终内容相同', async () => {
    const { handle, state, begin } = await acceptedRunFixture(); const run = await begin();
    state.updateDeploymentRun(run.id, (value) => { value.phase = 'confirmed-content'; });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const original = handle.deploymentRuns.replaceOne.bind(handle.deploymentRuns);
    const critical = vi.spyOn(handle.deploymentRuns, 'replaceOne').mockImplementationOnce(async (...args) => { entered(); await gate; return original(...args); });
    const first = state.flushDeploymentRun(run.id); await reached;
    try {
      state.updateDeploymentRun(run.id, (value) => { value.phase = 'intermediate-content'; });
      state.updateDeploymentRun(run.id, (value) => { value.phase = 'confirmed-content'; });
      release(); await first;
      await state.flushDeploymentRun(run.id);
      expect(critical).toHaveBeenCalledTimes(2);
      expect(handle.deploymentRuns.docs.get(run.id)?.doc.phase).toBe('confirmed-content');
    } finally { release(); await first.catch(() => {}); critical.mockRestore(); await state.flush(); }
  });

  it('导入开始后迟到的旧关键确认不能确认原凭据，后续必须重新多数写入', async () => {
    const { handle, store, state, begin } = await acceptedRunFixture(); const run = await begin();
    state.updateDeploymentRun(run.id, (value) => { value.phase = 'before-import'; });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const original = handle.deploymentRuns.replaceOne.bind(handle.deploymentRuns);
    const critical = vi.spyOn(handle.deploymentRuns, 'replaceOne').mockImplementationOnce(async (...args) => { entered(); await gate; return original(...args); });
    const outcome = state.flushDeploymentRun(run.id).then(() => null, (error: unknown) => error); await reached;
    try {
      await store.forceFullSave(state.getState() as CdsState);
      release(); expect(await outcome).toBeInstanceOf(Error);
      await state.flushDeploymentRun(run.id);
      expect(critical).toHaveBeenCalledTimes(2);
    } finally { release(); await outcome; critical.mockRestore(); await state.flush(); }
  });

  it('其他任务普通更新不撤销已确认原任务的凭据', async () => {
    const { handle, state, begin } = await acceptedRunFixture(); const run = await begin();
    state.addDeploymentRun(makeRun('other-run', 'b')); await state.flush();
    const critical = vi.spyOn(handle.deploymentRuns, 'replaceOne');
    state.updateDeploymentRun('other-run', (value) => { value.phase = 'ordinary-other'; }); await state.flush();
    await state.flushDeploymentRun(run.id);
    expect(critical).not.toHaveBeenCalled();
  });

  it('真实BSON序列化后普通任务更新仍保留可恢复的完整配对输入', async () => {
    const { handle, state, runs, begin } = await acceptedRunFixture();
    const replace = handle.deploymentRuns.replaceOne.bind(handle.deploymentRuns);
    vi.spyOn(handle.deploymentRuns, 'replaceOne').mockImplementation(async (filter, doc, options) =>
      replace(filter, BSON.deserialize(BSON.serialize(doc, { ignoreUndefined: options?.ignoreUndefined ?? false })) as typeof doc));
    const bulk = handle.deploymentRuns.bulkWrite.bind(handle.deploymentRuns);
    vi.spyOn(handle.deploymentRuns, 'bulkWrite').mockImplementation(async (ops, options) => bulk(ops.map((op: any) =>
      op.replaceOne ? { replaceOne: { ...op.replaceOne, replacement: BSON.deserialize(BSON.serialize(op.replaceOne.replacement, { ignoreUndefined: options?.ignoreUndefined ?? false })) } } : op)));
    const run = await begin();
    runs.append(run.id, { phase: 'waiting', level: 'info', status: 'queued', message: 'still waiting' }); await state.flush();
    const persisted = handle.deploymentRuns.docs.get(run.id)!;
    expect(persisted.doc.seq).toBe(2); expect(persisted.doc.profileId).toBeUndefined();
    expect(readDeploymentIntent(persisted.doc, persisted.executionIntent!).configuredEnv.TOKEN).toBe('synthetic-receipt-secret');
  });

  it('私有部署输入与run同一实体增量落盘和恢复，不进入global或公开run', async () => {
    const handle = new FakeSplitHandle(); const store = new MongoSplitStateBackingStore(handle); await store.init();
    const state = emptyState(); const run = makeRun('input-run', 'b'); run.status = 'queued';
    state.deploymentRuns = { [run.id]: run };
    const intent: PersistedDeploymentIntent = { schema: 1, inputDigest: 'digest', runId: run.id, operationId: 'original', generation: 2, admissionGeneration: 2,
      request: { branchId: 'b', projectId: 'prd-agent', kind: 'deploy', trigger: 'webhook' }, inputPayload: 'private-before' };
    state.deploymentIntents = { [run.id]: intent };
    store.save(state); await store.flush();
    expect(handle.deploymentRuns.docs.get(run.id)?.executionIntent).toEqual(intent);
    expect(JSON.stringify(handle.deploymentRuns.docs.get(run.id)?.doc)).not.toContain('private-before');
    expect((handle.global.docs.get('global')?.state as any).deploymentIntents).toBeUndefined();
    const count = handle.deploymentRuns.bulkWrites.length;
    intent.inputPayload = 'private-after'; store.save(state, [{ kind: 'deploymentRuns', id: run.id }]); await store.flush();
    expect(handle.deploymentRuns.bulkWrites).toHaveLength(count + 1);
    expect(handle.deploymentRuns.docs.get(run.id)?.executionIntent?.inputPayload).toBe('private-after');
    const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
    expect(reopened.load()?.deploymentIntents?.[run.id]?.inputPayload).toBe('private-after');
    delete state.deploymentIntents[run.id]; run.status = 'failed'; store.save(state, [{ kind: 'deploymentRuns', id: run.id }]); await store.flush();
    expect(handle.deploymentRuns.docs.get(run.id)?.executionIntent).toBeUndefined();
  });

  it('persists deployment runs outside the global document and reloads them', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.deploymentRuns = {
      'dr-1': {
        id: 'dr-1',
        projectId: 'prd-agent',
        branchId: 'main',
        trigger: 'webhook',
        status: 'building',
        phase: 'build',
        seq: 1,
        firstEventSeq: 1,
        startedAt: '2026-07-10T00:00:00.000Z',
        updatedAt: '2026-07-10T00:00:01.000Z',
        events: [{
          seq: 1,
          at: '2026-07-10T00:00:01.000Z',
          phase: 'build',
          level: 'info',
          status: 'building',
          message: 'building',
        }],
      },
    };
    store.save(state);
    await store.flush();

    expect((handle.global.docs.get('global')!.state as CdsState).deploymentRuns).toBeUndefined();
    expect(handle.deploymentRuns.docs.get('dr-1')?.doc.events).toHaveLength(1);

    const reloaded = new MongoSplitStateBackingStore(handle);
    await reloaded.init();
    expect(reloaded.load()?.deploymentRuns?.['dr-1'].events[0].message).toBe('building');
  });

  it('persists immutable deployment versions outside the global document and reloads them', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.deploymentVersions = {
      'dv-1': {
        id: 'dv-1',
        projectId: 'prd-agent',
        branchId: 'main',
        commitSha: 'abcdef1234567',
        configHash: 'config-hash',
        profiles: [],
        migrations: [],
        capabilities: [],
        createdByRunId: 'dr-1',
        createdAt: '2026-07-10T00:00:00.000Z',
      },
    };
    store.save(state);
    await store.flush();

    expect((handle.global.docs.get('global')!.state as CdsState).deploymentVersions).toBeUndefined();
    expect(handle.deploymentVersions.docs.get('dv-1')?.doc.commitSha).toBe('abcdef1234567');

    const reloaded = new MongoSplitStateBackingStore(handle);
    await reloaded.init();
    expect(reloaded.load()?.deploymentVersions?.['dv-1'].configHash).toBe('config-hash');
  });

  it('persists branch deletion with a single branch delete operation instead of full collection rewrites', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
      b: { id: 'b', projectId: 'prd-agent', branch: 'b', worktreePath: '/b', services: {}, status: 'idle', createdAt: 't' },
      c: { id: 'c', projectId: 'prd-agent', branch: 'c', worktreePath: '/c', services: {}, status: 'idle', createdAt: 't' },
    };
    store.save(state);
    await store.flush();

    handle.global.replaceWrites = [];
    handle.projects.bulkWrites = [];
    handle.branches.bulkWrites = [];
    handle.projects.findCalls = 0;
    handle.branches.findCalls = 0;

    const afterDelete = structuredClone(state);
    delete afterDelete.branches.b;
    store.save(afterDelete);
    await store.flush();

    expect(handle.global.replaceWrites).toHaveLength(0);
    expect(handle.projects.bulkWrites).toHaveLength(0);
    expect(handle.projects.findCalls).toBe(0);
    expect(handle.branches.findCalls).toBe(0);
    expect(handle.branches.bulkWrites).toHaveLength(1);
    expect(handle.branches.bulkWrites[0]).toEqual([{ deleteOne: { filter: { _id: 'b' } } }]);
    expect(handle.branches.docs.has('b')).toBe(false);
    expect(handle.branches.docs.has('a')).toBe(true);
    expect(handle.branches.docs.has('c')).toBe(true);
  });

  it('seedIfEmpty performs a full write even though it primes the cache', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
    };

    await expect(store.seedIfEmpty(state)).resolves.toBe(true);
    expect(handle.global.docs.has('global')).toBe(true);
    expect(handle.projects.docs.has('prd-agent')).toBe(true);
    expect(handle.branches.docs.has('a')).toBe(true);
  });

  it('strips runtime-derived executor.runningContainers from the persisted global doc', async () => {
    // 回归 PR #871 Codex P2：写入合并把 structuredClone 推迟到 tick 末，broadcastState
    // （onSave 监听器）会在那之前把派生字段 runningContainers 戳到 live state 上。
    // 持久化投影必须剥掉它，瞬态 runtime 数据不得落库。
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.executors = {
      node1: {
        id: 'node1',
        capacity: { maxBranches: 4, memoryMB: 8192, cpuCores: 4 },
        load: { memoryUsedMB: 0, cpuPercent: 0 },
        labels: [],
        branches: ['a', 'b'],
        runningContainers: 7,
        lastHeartbeat: 't',
        registeredAt: 't',
        role: 'embedded',
      },
    } as unknown as typeof state.executors;
    store.save(state);
    await store.flush();

    const persisted = handle.global.docs.get('global') as { state: { executors?: Record<string, { runningContainers?: number }> } };
    expect(persisted.state.executors?.node1).toBeDefined();
    expect(persisted.state.executors?.node1.runningContainers).toBeUndefined();
  });

  it('coalesces queued snapshots so a delete is not delayed by stale branch updates', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
    };
    store.save(state);
    await store.flush();

    handle.branches.bulkWrites = [];
    let release!: () => void;
    handle.branches.bulkWriteGate = new Promise<void>((resolve) => { release = resolve; });

    const building = structuredClone(state);
    building.branches.a.status = 'building';
    store.save(building);

    const running = structuredClone(building);
    running.branches.a.status = 'running';
    store.save(running);

    const deleted = structuredClone(running);
    delete deleted.branches.a;
    store.save(deleted);

    const flushed = store.flush();
    release();
    await flushed;

    expect(handle.branches.docs.has('a')).toBe(false);
    // 写入合并（2026-06-21）：building/running/deleted 三次同步 save 落在同一个
    // 事件循环 tick，被合并成对最终态 deleted 的唯一一次落盘——中间态 upsert 完全
    // 跳过。故只剩一次 bulkWrite，且就是那条 delete（比旧版的 2 次更省，delete 更不被拖延）。
    expect(handle.branches.bulkWrites).toHaveLength(1);
    expect(handle.branches.bulkWrites[0]).toEqual([{ deleteOne: { filter: { _id: 'a' } } }]);
  });

  it('coalesces a synchronous burst of saves into a single global write (event-loop relief)', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    store.save(state);
    await store.flush();

    handle.global.replaceWrites = [];
    // 模拟部署日志 append 风暴 / 调和器遍历：同一个 tick 内连续 50 次 save。
    // 旧实现每次都同步 structuredClone(整个 state) + 排队落盘；新实现只在 tick 末
    // 克隆一次、落盘一次。
    for (let i = 0; i < 50; i++) {
      const next = structuredClone(state);
      next.customEnv = { _global: { BURST_SEQ: String(i) } };
      store.save(next);
    }
    await store.flush();

    // 50 次同步 save → 全局文档只写一次（合并），不是 50 次。
    expect(handle.global.replaceWrites).toHaveLength(1);
  });

  it('does not clone every tick while a Mongo write is in flight', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
    };
    store.save(state);
    await store.flush();

    let release!: () => void;
    handle.branches.bulkWriteGate = new Promise<void>((resolve) => { release = resolve; });
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    const callsBefore = cloneSpy.mock.calls.length;

    state.branches.a.status = 'building';
    store.save(state);
    const firstFlush = store.flush();
    await new Promise<void>((resolve) => setImmediate(resolve));

    for (let i = 0; i < 8; i++) {
      state.branches.a.updatedAt = `tick-${i}`;
      store.save(state);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    // Only the snapshot already being persisted may be cloned. The eight later
    // ticks remain as one dirty live reference until the blocked write finishes.
    expect(cloneSpy.mock.calls.length - callsBefore).toBe(1);

    release();
    await firstFlush;
    await store.flush();
    expect(handle.branches.docs.get('a')?.doc.updatedAt).toBe('tick-7');
    cloneSpy.mockRestore();
  });

  it('batches saves arriving in different ticks without postponing the first dirty deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    const state = emptyState();
    try {
      await store.init();
      for (let i = 0; i < 20; i++) {
        state.nextPortIndex = i;
        store.save(state);
        expect(store.load()?.nextPortIndex).toBe(i);
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(handle.global.replaceWrites).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(handle.global.replaceWrites).toHaveLength(1);
      expect(handle.global.docs.get('global')?.state.nextPortIndex).toBe(19);
      await store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes immediately and cancels an old batch deadline before scheduling new changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    const state = emptyState();
    try {
      await store.init();
      state.nextPortIndex = 1;
      store.save(state);
      await vi.advanceTimersByTimeAsync(4_000);
      await store.flush();
      expect(handle.global.docs.get('global')?.state.nextPortIndex).toBe(1);
      state.nextPortIndex = 2;
      store.save(state);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(handle.global.replaceWrites).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(handle.global.replaceWrites).toHaveLength(2);
      expect(handle.global.docs.get('global')?.state.nextPortIndex).toBe(2);
      await store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('upgrades a queued partial to full when the in-flight write fails (Codex P1, PR #1213)', async () => {
    // 场景:partial A 在写库途中失败,期间又有 partial B 排队。旧行为:finally
    // 立即把 B 以 partial 落库 → persistedGeneration 越过失败代次,flush() 谎报
    // 成功,而 A 的变更缺失,要等下一次无关 save 才被全量对账补回。修复后:B 在
    // catch 里被就地升级为全量快照,落库即找回 A 丢失的变更,无需第三次 save。
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
    };
    store.save(state);
    await store.flush();

    // 让 A 的 branches 写挂在 gate 上,放行后抛错。
    let release: () => void = () => undefined;
    handle.branches.bulkWriteGate = new Promise<void>((resolve) => { release = resolve; });
    handle.branches.failNextBulkWrite = new Error('in-flight write boom');

    const a = structuredClone(state);
    a.branches.a.status = 'building';
    store.save(a, [{ kind: 'branches', id: 'a' }]);
    const flushA = store.flush();
    flushA.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve)); // A 入写管线,挂在 gate

    // A 在途期间,B(只点名 projects)排队为 partial。
    const b = structuredClone(a);
    b.projects[0].name = 'PRD Agent Renamed';
    store.save(b, [{ kind: 'projects', id: 'prd-agent' }]);
    await new Promise((resolve) => setImmediate(resolve)); // B 的 takeSnapshot 入队

    release(); // A 写失败 → catch 应把排队中的 B 升级为全量
    await expect(flushA).rejects.toThrow('in-flight write boom');
    await store.flush(); // 等 B(已升级全量)落库

    // 关键断言:A 丢失的分支状态由 B 的全量落库直接找回,不需要任何后续 save。
    expect(handle.branches.docs.get('a')?.doc.status).toBe('building');
    expect(handle.projects.docs.get('prd-agent')?.doc.name).toBe('PRD Agent Renamed');
  });

  it('does not leave flush hanging when a write fails before flush is awaited', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
    };
    handle.branches.failNextBulkWrite = new Error('mongo bulk write failed');
    store.save(state);
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(store.flush()).rejects.toThrow('mongo bulk write failed');
  });

  it('bounds log-like global state so a single mongo document cannot grow without limit', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.logs = {
      'branch-a': Array.from({ length: 8 }, (_, index) => ({
        type: 'build',
        startedAt: `t-${index}`,
        status: 'completed',
        events: Array.from({ length: 8 }, () => ({
          step: 'line',
          status: 'info',
          chunk: 'x'.repeat(20 * 1024),
        })),
        containerLogSnapshots: [{
          profileId: 'api',
          containerName: 'c',
          logs: 'y'.repeat(64 * 1024),
        }],
      })),
    };
    state.containerLogArchives = {
      'branch-a': Array.from({ length: 8 }, (_, index) => ({
        id: `archive-${index}`,
        ts: `t-${index}`,
        profileId: 'api',
        containerName: 'c',
        logs: 'z'.repeat(64 * 1024),
      })),
    };
    state.selfUpdateHistory = Array.from({ length: 30 }, (_, index) => ({
      ts: `t-${index}`,
      branch: 'main',
      fromSha: 'a',
      toSha: 'b',
      trigger: 'manual',
      status: 'failed',
      error: 'e'.repeat(64 * 1024),
      steps: Array.from({ length: 40 }, () => ({ ts: 't', level: 'info', text: 's'.repeat(16 * 1024) })),
    }));

    store.save(state);
    await store.flush();

    const global = handle.global.docs.get('global')!.state;
    expect(global.logs['branch-a']).toHaveLength(5);
    expect(global.logs['branch-a'][0].events).toHaveLength(5);
    expect(Buffer.byteLength(global.logs['branch-a'][0].events[0].chunk || '', 'utf8')).toBeLessThanOrEqual(4 * 1024);
    expect(global.containerLogArchives['branch-a']).toHaveLength(3);
    expect(Buffer.byteLength(global.containerLogArchives['branch-a'][0].logs, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    expect(global.selfUpdateHistory).toBeUndefined();
    expect(handle.selfUpdateHistory.docs.size).toBe(20);
    const firstHistory = [...handle.selfUpdateHistory.docs.values()][0].doc;
    expect(firstHistory.steps).toHaveLength(25);
    expect(Buffer.byteLength(firstHistory.steps?.[0].text || '', 'utf8')).toBeLessThanOrEqual(2 * 1024);
    expect(Buffer.byteLength(JSON.stringify(global), 'utf8')).toBeLessThan(2 * 1024 * 1024);
  });

  /*
   * Codex #1471 P1。定时任务运行史同属「诊断/历史」，也整段嵌在 global 文档里，
   * 但 compact 的阶梯此前对它视而不见——运行史一旦把文档顶过上限，走完整条阶梯
   * 也压不下来，global 文档就此写不进去，连分支/项目的后续变更一起丢。
   * 这里只放运行史（别的诊断字段留空），确保压下去的功劳只能来自它。
   * 红绿闭环：把 compact 里那段 scheduledJobRuns 删掉，本用例报文档仍超 12MiB。
   */
  it('compacts scheduled job runs so run history alone cannot make the doc unflushable', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.scheduledJobRuns = Array.from({ length: 4000 }, (_, i) => ({
      id: `run-${i}`,
      jobId: 'job',
      projectId: 'demo',
      trigger: 'schedule' as const,
      status: 'success' as const,
      queuedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      log: 'L'.repeat(8 * 1024),
    }));

    store.save(state);
    await store.flush();

    const global = handle.global.docs.get('global')!.state;
    expect(Buffer.byteLength(JSON.stringify(global), 'utf8')).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(global.scheduledJobRuns).toBeUndefined();
    // 留下来的必须是最新的那些（越新越该留）
    const kept = (await coldState(handle)).scheduledJobRuns || [];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(4000);
    expect(kept[0].id).toBe('run-3999');
  });

  /*
   * Codex #1471 P2（第二十一轮）。这道兜底原本按全局新旧砍，会在**落库那一刻**
   * 把低频活任务的历史整段抹掉，而且抹掉就回不来了——state 层刚按任务保住的东西，
   * 在这里又被全局排序推翻。同一个「第二道闸抵消第一道闸」的形状，这是第三次。
   * 红绿闭环：把 takeFairScheduledRuns 换回全局 sort+slice，本用例报低频任务 0 条。
   */
  it('compaction keeps per-job history instead of a global newest-first slice', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.scheduledJobs = ['rare', 'h0', 'h1', 'h2'].map((id) => ({
      id: `job_${id}`, projectId: 'demo', name: id, enabled: true,
      schedule: { type: 'daily', timeOfDay: '02:00' },
      actions: [], createdAt: 't', updatedAt: 't',
    })) as any;
    // 低频活任务：3 条，且是全场最早的
    state.scheduledJobRuns = [
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `rare-${i}`, jobId: 'job_rare', projectId: 'demo', trigger: 'schedule' as const,
        status: 'success' as const, queuedAt: new Date(Date.UTC(2026, 0, 1, i)).toISOString(),
      })),
      // 三个高频任务各 1500 条大日志，必然把文档顶过上限
      ...[0, 1, 2].flatMap((h) => Array.from({ length: 1500 }, (_, i) => ({
        id: `h${h}-${i}`, jobId: `job_h${h}`, projectId: 'demo', trigger: 'schedule' as const,
        status: 'success' as const,
        queuedAt: new Date(Date.UTC(2026, 0, 5) + (h * 1500 + i) * 1000).toISOString(),
        log: 'H'.repeat(4 * 1024),
      }))),
    ];

    store.save(state);
    await store.flush();

    const global = handle.global.docs.get('global')!.state;
    expect(Buffer.byteLength(JSON.stringify(global), 'utf8')).toBeLessThanOrEqual(12 * 1024 * 1024);
    const kept = (await coldState(handle)).scheduledJobRuns || [];
    expect(kept.filter((r: { jobId: string }) => r.jobId === 'job_rare').length,
      '低频活任务的历史在落库时被全局排序抹掉了').toBe(3);
  });

  // 2026-12-05 正式环境：文档里别的内容本来就超限，运行史被一路收到 0 条，
  // 每次重启后任务页只剩重启之后的那一两条。
  it('别的内容已经超限时，现存任务仍留下最近 20 次的结果', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = emptyState();
    state.customEnv = { _global: { BIG: 'x'.repeat(13 * 1024 * 1024) } } as any;
    state.scheduledJobs = [{ id: 'live', projectId: 'demo', name: 'live', enabled: true, schedule: { type: 'daily', timeOfDay: '02:00' }, actions: [], createdAt: 't', updatedAt: 't' }] as any;
    state.scheduledJobRuns = ['live', 'deleted'].flatMap((jobId) => Array.from({ length: 40 }, (_, i) => ({
      id: `${jobId}-${i}`, jobId, projectId: 'demo', trigger: 'schedule' as const, status: 'failed' as const,
      queuedAt: new Date(Date.UTC(2026, 0, 1, i)).toISOString(), log: 'L'.repeat(4096), error: 'E'.repeat(2000),
      steps: [{ index: 1, name: '拉取', type: 'http' as const, status: 'failed' as const, error: 'E'.repeat(2000) }],
    })));
    store.save(state);
    await store.flush();
    const kept = handle.global.docs.get('global')!.state.scheduledJobRuns || [];
    expect(kept.map((run: { id: string }) => run.id)).toEqual(Array.from({ length: 20 }, (_, i) => `live-${39 - i}`));
    expect(kept[0]).toMatchObject({ status: 'failed', steps: [{ name: '拉取', status: 'failed' }] });
    expect(kept[0].log).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThan(20 * 1024);
  });

  it('compacts aggregate diagnostic state below the mongo single-document limit', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    for (let i = 0; i < 260; i++) {
      const branchId = `branch-${String(i).padStart(3, '0')}`;
      state.logs[branchId] = [{
        type: 'build',
        startedAt: `t-${i}`,
        status: 'completed',
        events: Array.from({ length: 6 }, () => ({
          step: 'line',
          status: 'info',
          chunk: 'x'.repeat(20 * 1024),
        })),
        containerLogSnapshots: [{
          profileId: 'api',
          containerName: 'c',
          logs: 'y'.repeat(64 * 1024),
        }],
      }];
      state.containerLogArchives = state.containerLogArchives || {};
      state.containerLogArchives[branchId] = Array.from({ length: 3 }, (_, index) => ({
        id: `${branchId}:archive-${index}`,
        ts: `t-${index}`,
        profileId: 'api',
        containerName: 'c',
        logs: 'z'.repeat(64 * 1024),
      }));
    }
    state.serviceDeployments = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [
      `dep-${index}`,
      {
        id: `dep-${index}`,
        projectId: 'prd-agent',
        hostId: 'host',
        status: 'running',
        seq: 80,
        startedAt: `t-${index}`,
        logs: Array.from({ length: 80 }, () => ({
          at: 't',
          level: 'info',
          message: 'd'.repeat(16 * 1024),
        })),
      },
    ])) as any;

    store.save(state);
    await store.flush();

    const global = handle.global.docs.get('global')!.state;
    expect(Buffer.byteLength(JSON.stringify(global), 'utf8')).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(Object.keys(global.logs || {}).length).toBeLessThan(260);
    expect(Object.keys(global.containerLogArchives || {}).length).toBeLessThan(260);
  });

  it('measures unchanged UTF-8 data once across multiple history compaction tiers', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = emptyState();
    const payload = '测x"\\'.repeat(1_540_000);
    state.customEnv = { PAYLOAD: payload };
    state.containerLogArchives = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`preview-${i}`, [{
      id: `archive-${i}`, ts: '2026-12-05T00:00:00Z', profileId: 'api', containerName: 'fixture', logs: 'a'.repeat(65_000),
    }]]));
    const stringify = vi.spyOn(JSON, 'stringify');
    let unchangedPayloadSerializations = 0;
    try {
      store.save(state, [{ kind: 'global' }]);
      await store.flush();
      unchangedPayloadSerializations = stringify.mock.calls.filter(([value]) =>
        value?.PAYLOAD === payload || value?.customEnv?.PAYLOAD === payload || value === payload).length;
    } finally {
      stringify.mockRestore();
    }
    const persisted = handle.global.docs.get('global')!.state;
    expect(persisted.customEnv.PAYLOAD).toBe(payload);
    expect(Object.keys(persisted.containerLogArchives || {})).toHaveLength(10);
    expect(Buffer.byteLength(JSON.stringify(persisted), 'utf8')).toBeLessThanOrEqual(12 * 1024 * 1024);
    // 预算检查和落库比较必须复用同一次编码，不管经历了几档历史压缩。
    expect(unchangedPayloadSerializations).toBe(1);
  });

  it('历史表复用预算编码，重启后特殊键与转义字符不应产生额外写入', async () => {
    const handle = new PatchHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = emptyState();
    const keys = ['9', '2', '__proto__', '多字节"键', 'constructor', 'x\n𠀀'];
    state.logs = Object.fromEntries(keys.map(id => [id, [{
      id, events: [{ log: '保留"键\n𠀀' + id }],
    }]])) as any;
    const spy = vi.spyOn(JSON, 'stringify');
    try {
      store.save(state, [{ kind: 'global' }]);
      await store.flush();
      expect(spy.mock.calls.some(([v]) => typeof v === 'object' && v?.['2'] && v?.['9'])).toBe(false);
    } finally {
      spy.mockRestore();
    }
    const saved = handle.global.docs.get('global')!.state;
    expect(Object.keys(saved.logs)).toEqual(Object.keys(state.logs));
    for (const id of keys) expect(saved.logs[id][0].events[0].log).toBe(state.logs[id][0].events[0].log);
    state.logs['__proto__'][0].events[0].log = '更新';
    store.save(state, [{ kind: 'global' }]);
    await store.flush();
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    const next = reopened.load()!;
    expect(next.logs['__proto__'][0].events[0].log).toBe('更新');
    const writes = handle.global.replaceWrites.length;
    reopened.save(next, [{ kind: 'global' }]);
    await reopened.flush();
    expect(handle.global.replaceWrites).toHaveLength(writes);
  });

  it('大日志只编码尾部，结果与整行转 UTF-8 再截取逐字节相同', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = emptyState();
    const lines = [
      'A'.repeat(4096), 'B'.repeat(4097), '测'.repeat(5000), '𠀀'.repeat(5000),
      ...Array.from({ length: 10 }, (_, i) => '大日志'.repeat(9000) + '𠀀'.repeat(3) + 'x'.repeat(4045 + i)),
      '多字节'.repeat(20000) + '\ud800'.repeat(2) + 'x'.repeat(4050),
    ];
    state.serviceDeployments = {
      sample: { id: 'sample', projectId: 'p', hostId: 'h', status: 'running', startedAt: 't', seq: 1,
        logs: lines.map(message => ({ at: 't', level: 'info', message })) },
    };
    store.save(state, [{ kind: 'global' }]);
    await store.flush();
    const saved = handle.global.docs.get('global')!.state.serviceDeployments!.sample;
    expect(saved.logs.map(l => l.message)).toEqual(lines.map(line => {
      const buffer = Buffer.from(line);
      if (buffer.length <= 4096) return line;
      const prefix = `[cds persisted tail: original ${buffer.length} bytes]\n`;
      const budget = 4096 - Buffer.byteLength(prefix);
      let tail = buffer.subarray(-budget).toString('utf8');
      while (Buffer.byteLength(tail) > budget) tail = tail.slice(1);
      return prefix + tail;
    }));
  });

  it('按容量读取操作、容器和部署历史的尾部，保留原始键序', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    // 剩余约 64 KiB，三类记录的最近五组能放下，最近十组放不下。
    const state = emptyState();
    state.customEnv = { FIXED: 'a'.repeat(12 * 1024 * 1024 - 64 * 1024) };
    const seen = { events: 0, archives: 0, deployments: 0 };
    const keys = [...Array.from({ length: 180 }, (_, i) => 'branch-' + i), '中文"键', '__proto__', 'constructor'];
    const events = '事'.repeat(600);
    const archive = 'a'.repeat(4_000);
    const message = 'm'.repeat(4_000);
    state.logs = Object.fromEntries(keys.map(id => [id, [{ id, get events() {
      seen.events++;
      return [{ log: events }];
    } }]])) as any;
    state.containerLogArchives = Object.fromEntries(keys.map(id => [id, [{ id, get logs() {
      seen.archives++;
      return archive;
    } }]])) as any;
    state.serviceDeployments = Object.fromEntries(keys.map(id => [id, { id, get logs() {
      seen.deployments++;
      return [{ message }];
    } }])) as any;
    store.save(state, [{ kind: 'global' }]);
    await store.flush();
    const saved = handle.global.docs.get('global')!.state;
    for (const group of [saved.logs, saved.containerLogArchives, saved.serviceDeployments]) {
      expect(Object.keys(group!)).toEqual(keys.slice(-5));
    }
    expect(saved.logs['__proto__'][0].events[0].log).toBe(events);
    expect(saved.containerLogArchives!['constructor'][0].logs).toBe(archive);
    expect(saved.serviceDeployments!['中文"键'].logs[0].message).toBe(message);
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThanOrEqual(12 * 1024 * 1024);
    // 每条记录中的 getter 可能在拷贝和截断时各访问一次。未入预算的长前缀不应被读。
    expect(seen.events).toBeLessThan(90);
    expect(seen.archives).toBeLessThan(45);
    expect(seen.deployments).toBeLessThan(30);
    expect(Object.keys(state.logs)).toEqual(keys);
  });



  it('keeps batch receipts and referenced release evidence when diagnostic state is compacted', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = emptyState();
    state.releaseRuns = Object.fromEntries(Array.from({ length: 260 }, (_, index) => [
      `rel-${index}`, { releaseId: `rel-${index}`, projectId: 'p1', targetId: 'target-a',
        status: 'success', startedAt: `t-${index}`, commitSha: String(index), logs: [] },
    ])) as any;
    state.releaseBatches = { batch: { id: 'batch', status: 'interrupted', requests: { 'start-request': { action: 'start' } },
      targets: [{ previousReleaseId: 'rel-0', runId: 'rel-1', rollbackRunId: 'rel-2', attempts: [{ runId: 'rel-3' }] }] } } as any;
    state.logs = Object.fromEntries(Array.from({ length: 260 }, (_, index) => [String(index), [{ type: 'build',
      startedAt: 't', status: 'completed', events: Array.from({ length: 6 }, () => ({
        step: 'log', status: 'info', chunk: 'x'.repeat(20 * 1024) })),
      containerLogSnapshots: [{ profileId: 'api', containerName: 'c', logs: 'y'.repeat(64 * 1024) }] }]])) as any;
    store.save(state);
    await store.flush();
    const persisted = handle.global.docs.get('global')!.state;
    expect(Buffer.byteLength(JSON.stringify(persisted))).toBeLessThanOrEqual(12 * 1024 * 1024);
    for (const runId of ['rel-0', 'rel-1', 'rel-2', 'rel-3']) expect(persisted.releaseRuns?.[runId]).toBeDefined();
    expect(persisted.releaseBatches).toBeUndefined();
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    expect(reopened.load()?.releaseBatches?.batch.status).toBe('interrupted');
    expect(reopened.load()?.releaseBatches?.batch.requests['start-request']).toEqual({ action: 'start' });
  });

  it.each(['global', 'full'] as const)('keeps release receipts through the zero-log tier and restarts (%s)', async (mode) => {
    const handle = new FakeSplitHandle();
    const state = emptyState();
    const at = (i: number) => new Date(Date.UTC(2026, 11, 17, 0, i)).toISOString();
    // 58 份批次证据之外还有一笔失败发布。剩余 48 KiB 能放下账本，放不下每笔一行日志。
    state.customEnv = { FIXED: 'x'.repeat(12 * 1024 * 1024 - 48 * 1024) };
    const ids = Array.from({ length: 59 }, (_, i) => 'release-' + i);
    state.releaseBatches = { batch: { targets: [{ runId: ids[0], attempts: ids.slice(0, 58).map(runId => ({ runId })) }] } } as any;
    state.releaseRuns = Object.fromEntries(ids.map((releaseId, i) => {
      const seq = i === 58 ? 83734 : 48;
      const logs = Array.from({ length: 20 }, (_, j) =>
        ({ seq: seq - 19 + j, at: at(i), level: 'info', message: 'x'.repeat(1024) }));
      return [releaseId, { releaseId, targetId: 'target', projectId: 'p', branchId: 'b', commitSha: 'a'.repeat(40),
        status: i === 58 ? 'failed' : 'success', startedAt: at(i), finishedAt: at(i + 1), seq, logs,
        firstEventSeq: seq - 19, requestId: 'request-' + i, error: i === 58 ? 'fixture failure' : undefined }];
    })) as any;
    let current = state;
    for (let restart = 0; restart < 3; restart++) {
      const store = new MongoSplitStateBackingStore(handle);
      await store.init();
      store.save(current, mode === 'global' ? [{ kind: 'global' }] : undefined);
      await store.flush();
      const persisted = handle.global.docs.get('global')!.state;
      expect(Object.keys(persisted.releaseRuns ?? {}).sort()).toEqual([...ids].sort());
      expect(Buffer.byteLength(JSON.stringify(persisted))).toBeLessThanOrEqual(12 * 1024 * 1024);
      const reopened = new MongoSplitStateBackingStore(handle);
      await reopened.init();
      current = reopened.load()!;
      const failed = current.releaseRuns![ids[58]];
      expect(failed).toMatchObject({ status: 'failed', seq: 83734, requestId: 'request-58', error: 'fixture failure' });
      expect(buildReleaseLogSnapshot(failed, 83733)).toEqual({ firstEventSeq: 83735, logs: [], truncated: true });
      expect(buildReleaseLogSnapshot(failed, 83734).truncated).toBe(false);
      expect(current.releaseRuns![ids[0]].logs).toHaveLength(0);
    }
    expect(state.releaseRuns![ids[58]].logs).toHaveLength(20);
    expect(state.releaseRuns![ids[58]].firstEventSeq).toBe(83715);
  });

  it.each([[104, 5], [32, 1]])('retains all failures with %i KiB spare and a tail of %i', async (spare, tail) => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = emptyState();
    state.customEnv = { FIXED: 'x'.repeat(12 * 1024 * 1024 - spare * 1024) };
    state.releaseRuns = Object.fromEntries(Array.from({ length: 14 }, (_, i) => {
      const releaseId = 'failed-' + i;
      return [releaseId, { releaseId, targetId: 'prod', status: 'failed', seq: 99,
        startedAt: new Date(i * 1000).toISOString(),
        logs: Array.from({ length: 20 }, (_, j) => ({ seq: 80 + j, message: 'x'.repeat(1024) })) }];
    })) as any;
    store.save(state);
    await store.flush();
    const persisted = handle.global.docs.get('global')!.state;
    expect(Object.keys(persisted.releaseRuns ?? {})).toHaveLength(14);
    const first = persisted.releaseRuns!['failed-0'];
    expect(first.logs).toHaveLength(tail);
    expect(first.firstEventSeq).toBe(100 - tail);
    expect(first.logs.at(-1)?.seq).toBe(99);
    expect(Buffer.byteLength(JSON.stringify(persisted))).toBeLessThanOrEqual(12 * 1024 * 1024);
  });


  it('keeps what every environment is running, and the version it can return to, across repeated compactions', async () => {
    const handle = new FakeSplitHandle();
    const at = (day: number) => new Date(Date.UTC(2026, 10, day)).toISOString();
    const run = (releaseId: string, targetId: string, status: string, day: number) => [releaseId, {
      releaseId, projectId: 'p1', targetId, status, startedAt: at(day), commitSha: releaseId, logs: [],
    }];
    const state = emptyState();
    // 事故形状：早先的批次记录受保护、条数多，生产环境的发布晚于它们，但不在任何批次里。
    const batch = Array.from({ length: 40 }, (_, index) => run(`batch-${index}`, 'batch-target', 'success', 1 + index % 10));
    state.releaseRuns = Object.fromEntries([...batch,
      run('prod-old', 'prod', 'success', 11), run('prod-previous', 'prod', 'success', 12),
      run('prod-current', 'prod', 'success', 13),
      ...Array.from({ length: 12 }, (_, index) => run(`prod-failed-${index}`, 'prod', 'failed', 14 + index)),
      run('customer-only', 'customer', 'success', 2), run('in-flight', 'other', 'running', 3)]) as any;
    // 固定字段已单独超预算。紧急保留仍须留下最新失败及直接引用，不能沿整个链无限展开。
    state.releaseRuns!['prod-failed-11'].previousReleaseId = 'prod-failed-4';
    state.releaseRuns!['prod-failed-4'].previousReleaseId = 'prod-failed-2';
    state.releaseBatches = { batch: { id: 'batch', status: 'completed', targets: [{ runId: 'batch-0', attempts: batch.map(([id]) => ({ runId: id })) }] } } as any;
    const fixed = 'x'.repeat(13 * 1024 * 1024);
    (state as any).customEnv = { _global: { HUGE: fixed } };
    let current = state;
    // 丢失发生在「存下来、重启、再存一次」之间，只存一次看不出来。
    for (let restart = 0; restart < 3; restart++) {
      const store = new MongoSplitStateBackingStore(handle);
      await store.init();
      store.save(current);
      await store.flush();
      const reopened = new MongoSplitStateBackingStore(handle);
      await reopened.init();
      current = reopened.load()!;
      const kept = Object.keys(current.releaseRuns || {});
      expect(kept).toEqual(expect.arrayContaining(['prod-current', 'prod-previous', 'customer-only', 'in-flight']));
      expect(kept).not.toContain('prod-old');
      expect(kept).toEqual(expect.arrayContaining(['prod-failed-11', 'prod-failed-4']));
      expect(kept).not.toContain('prod-failed-2');
    }
  });

  it('moves webhook deliveries and activity logs into split collections and round-trips them on init', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.githubWebhookDeliveries = [
      makeDelivery('d1', '2026-07-09T01:00:00.000Z'),
      makeDelivery('d2', '2026-07-09T02:00:00.000Z'),
    ];
    state.activityLogs = {
      'prd-agent': [
        makeActivityLog('prd-agent', 1, '2026-07-09T01:00:00.000Z'),
        makeActivityLog('prd-agent', 2, '2026-07-09T02:00:00.000Z'),
      ],
      other: [makeActivityLog('other', 1, '2026-07-09T03:00:00.000Z')],
    };
    store.save(state);
    await store.flush();

    // global doc 不再携带两类日志字段——追加日志不再重写整份 global 文档。
    const global = handle.global.docs.get('global')!.state;
    expect(global.githubWebhookDeliveries).toBeUndefined();
    expect(global.activityLogs).toBeUndefined();
    expect(handle.webhookDeliveries.docs.size).toBe(2);
    expect(handle.activityLogs.docs.size).toBe(3);

    // 新实例 init() 从 split collection 重建，顺序与写入时一致。
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    const reloaded = reopened.load()!;
    expect((reloaded.githubWebhookDeliveries || []).map((d) => d.id)).toEqual(['d1', 'd2']);
    expect((reloaded.activityLogs?.['prd-agent'] || []).map((l) => l.id)).toEqual(['prd-agent:1', 'prd-agent:2']);
    expect((reloaded.activityLogs?.other || []).map((l) => l.id)).toEqual(['other:1']);
  });

  it.each(['full', 'hint'] as const)('migrates legacy fields before global cleanup on the first %s save', async mode => {
    // 升级首启：旧 global doc 里还嵌着两类日志，新 collection 为空——零迁移脚本，
    // init() 直接回退读 legacy 字段，首次落盘即完成剥离。
    const handle = new FakeSplitHandle();
    const legacyRest = {
      ...emptyState(),
      githubWebhookDeliveries: [makeDelivery('legacy-1', '2026-07-08T01:00:00.000Z')],
      selfUpdateHistory: [{ ts: '2026-07-08T01:00:00.000Z', branch: 'main', fromSha: 'a', toSha: 'b', trigger: 'manual', status: 'success' }],
      activityLogs: { 'prd-agent': [makeActivityLog('prd-agent', 9, '2026-07-08T01:00:00.000Z')] },
    } as Omit<CdsState, 'projects' | 'branches'>;
    delete (legacyRest as Partial<CdsState>).projects;
    delete (legacyRest as Partial<CdsState>).branches;
    handle.global.docs.set('global', { _id: 'global', state: legacyRest, updatedAt: 't' });

    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const loaded = store.load()!;
    expect((loaded.githubWebhookDeliveries || []).map((d) => d.id)).toEqual(['legacy-1']);
    expect((loaded.activityLogs?.['prd-agent'] || []).map((l) => l.id)).toEqual(['prd-agent:9']);

    // 首次 save 后：legacy 字段从 global doc 剥离，数据落到 split collection。
    store.save(structuredClone(loaded), mode === 'hint' ? [{ kind: 'branches', id: 'other' }] : undefined);
    await store.flush();
    const global = handle.global.docs.get('global')!.state;
    expect(global.githubWebhookDeliveries).toBeUndefined();
    expect(global.activityLogs).toBeUndefined();
    expect(handle.webhookDeliveries.docs.size).toBe(1);
    expect(handle.activityLogs.docs.size).toBe(1);
    const cold = new MongoSplitStateBackingStore(handle);
    await cold.init();
    expect(cold.load()!.selfUpdateHistory).toMatchObject([{ fromSha: 'a', toSha: 'b' }]);
    expect(cold.load()!.activityLogs?.['prd-agent']).toMatchObject([{ id: 'prd-agent:9' }]);
    expect(cold.load()!.githubWebhookDeliveries).toMatchObject([{ id: 'legacy-1' }]);
  });

  it('appends one activity log without rewriting the global doc and evicts overflow with deleteOne', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.activityLogs = {
      'prd-agent': [
        makeActivityLog('prd-agent', 1, '2026-07-09T01:00:00.000Z'),
        makeActivityLog('prd-agent', 2, '2026-07-09T02:00:00.000Z'),
      ],
    };
    store.save(state);
    await store.flush();

    handle.global.replaceWrites = [];
    handle.activityLogs.bulkWrites = [];

    // 内存 ring buffer 淘汰最旧一条 + 追加一条（StateService 侧行为的最小重现）。
    const next = structuredClone(state);
    next.activityLogs = {
      'prd-agent': [
        makeActivityLog('prd-agent', 2, '2026-07-09T02:00:00.000Z'),
        makeActivityLog('prd-agent', 3, '2026-07-09T03:00:00.000Z'),
      ],
    };
    store.save(next);
    await store.flush();

    // 全局文档零写入；活动流 collection 一次 bulkWrite：新增 1 条 + 淘汰 deleteOne 1 条。
    expect(handle.global.replaceWrites).toHaveLength(0);
    expect(handle.activityLogs.bulkWrites).toHaveLength(1);
    const ops = handle.activityLogs.bulkWrites[0] as Array<{ replaceOne?: unknown; deleteOne?: { filter: { _id: string } } }>;
    expect(ops.filter((op) => op.replaceOne)).toHaveLength(1);
    const deletes = ops.filter((op) => op.deleteOne);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].deleteOne!.filter._id).toContain('prd-agent:1');
    expect(handle.activityLogs.docs.size).toBe(2);
  });

  async function hotMutatorFixture() {
    const handle = new FakeSplitHandle(), store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const seed = emptyState();
    seed.projects = [{ id: 'p', slug: 'p', name: 'P', kind: 'git', createdAt: 't', updatedAt: 't',
      agentKeys: [{ id: 'key', label: 'test', hash: 'unused', createdAt: 't' }] } as Project];
    seed.globalAgentKeys = [{ id: 'global-key', label: 'test', hash: 'unused', createdAt: 't' } as never];
    seed.cdsConnections = { partner: { id: 'partner', name: 'Partner', partnerKind: 'map', status: 'active', scopes: [], createdAt: 't' } };
    seed.uptimeMonitors = { monitor: { id: 'monitor', name: 'Monitor', kind: 'functional', enabled: true, createdAt: 't', updatedAt: 't' } };
    seed.deploymentRuns = { unrelated: makeRun('unrelated', 'unused') };
    seed.deploymentRuns.unrelated.events![0].message = 'large-unrelated-log'.repeat(60000);
    store.save(seed); await store.flush();
    const state = new StateService('/tmp/cds-hot-mutator-unused/state.json', undefined, store);
    state.load(); await state.flush();
    handle.branches.bulkWrites = []; handle.deploymentRuns.bulkWrites = [];
    return { handle, store, state };
  }

  it.each(['imports', 'requests'] as const)('审批队列 %s 的提交、处理和保留期清理不复制分支与部署记录', async kind => {
    const { handle, state, store } = await hotMutatorFixture();
    const persistedBefore = handle.deploymentRuns.docs.get('unrelated')!.doc.events![0].message;
    expect(persistedBefore).toBeTruthy();
    const old = '2000-01-01T00:00:00.000Z';
    const recent = new Date().toISOString();
    const base = { projectId: 'p', agentName: 'agent', purpose: 'test', status: 'pending' } as const;
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const prune = () => kind === 'imports' ? state.prunePendingImports(86_400_000) : state.pruneAccessRequests(86_400_000);
    try {
      for (const id of ['pending', 'old', 'recent', 'undated']) {
        if (kind === 'imports') state.addPendingImport({ ...base, id, submittedAt: old, composeYaml: 'name: test',
          summary: { addedProfiles: [], addedInfra: [], addedEnvKeys: [] } });
        else state.addAccessRequest({ ...base, id, createdAt: old, pollTokenHash: 'fixture' });
      }
      await state.flush();
      for (const id of ['old', 'recent', 'undated']) {
        const change = { status: 'rejected' as const, ...(id === 'undated' ? {} : { decidedAt: id === 'recent' ? recent : old }) };
        if (kind === 'imports') state.updatePendingImport(id, change);
        else state.updateAccessRequest(id, change);
      }
      await state.flush();
      expect(prune()).toBe(1);
      await state.flush();
      expect(prune()).toBe(0);
      expect(clone.mock.calls.filter(([value]) => value === state.getState())).toHaveLength(0);
      expect(handle.deploymentRuns.bulkWrites).toHaveLength(0);
    } finally { clone.mockRestore(); }
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    const data = reopened.load()!;
    const items = kind === 'imports' ? data.pendingImports : data.accessRequests;
    expect(items?.map(item => [item.id, item.status])).toEqual([
      ['pending', 'pending'], ['recent', 'rejected'], ['undated', 'rejected'],
    ]);
    expect(data.deploymentRuns?.unrelated.events?.[0].message).toBe(persistedBefore);
    await reopened.close(); await store.close();
  });

  it('临时准入过期同时清除待领取内容、撤销签发记录并冷读核验', async () => {
    const { handle, state, store } = await hotMutatorFixture();
    const at = '2000-01-01T00:00:00.000Z';
    state.addAccessRequest({ id: 'expired', kind: 'bootstrap', agentName: 'test', purpose: 'test', projectId: 'p',
      status: 'approved', issuedKeyId: 'global-key', issuedKeyPlaintext: 'never-retain', createdAt: at, pollTokenHash: 'fixture' });
    await state.flush();
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      state.expireBootstrapAccessRequests();
      await state.flush();
      expect(clone.mock.calls.some(([value]) => value === state.getState())).toBe(false);
    } finally { clone.mockRestore(); }
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    const data = reopened.load()!;
    expect(data.accessRequests?.[0]).toMatchObject({ status: 'expired', id: 'expired' });
    expect(data.accessRequests?.[0].issuedKeyPlaintext).toBeUndefined();
    expect(data.globalAgentKeys?.[0].revokedAt).toBe(data.accessRequests?.[0].decidedAt);
    expect(data.globalAgentKeys?.[0].revokedAt).toBeTruthy();
    await reopened.close(); await store.close();
  });

  async function keyStampFixture() {
    const { handle, state, store } = await hotMutatorFixture();
    const write = vi.fn<NonNullable<ISplitMongoHandle['recordProjectKeyUse']>>(async (id, stamp, at) => {
      const row = handle.projects.docs.get(id);
      const key = row?.doc.agentKeys?.find(k => k.id === stamp.id && k.hash === stamp.hash && !k.revokedAt);
      if (!key || !row) return false;
      key.lastUsedAt = stamp.lastUsedAt;
      row.updatedAt = at;
      return true;
    });
    Object.assign(handle, { recordProjectKeyUse: write });
    handle.projects.bulkWrites = [];
    return { handle, state, store, write, project: state.getProject('p')! };
  }

  it('签发及撤销项目凭据只保存所属项目，合并使用时间也保留撤销记录', async () => {
    const { handle, state, store, write } = await keyStampFixture();
    const entry = { id: 'local', label: 'test', scope: 'rw', hash: 'fixture', createdAt: new Date().toISOString() } as const;
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      state.addAgentKey('p', { ...entry });
      await state.flush();
      const issued = await coldState(handle);
      expect(issued.projects!.find(p => p.id === 'p')!.agentKeys!.find(k => k.id === entry.id)).toEqual(entry);
      state.touchAgentKeyLastUsed('p', entry.id);
      expect(state.revokeAgentKey('p', entry.id)).toBe(true);
      await state.flush();
      const cold = await coldState(handle);
      const project = cold.projects!.find(p => p.id === 'p')!;
      const key = project.agentKeys!.find(k => k.id === entry.id)!;
      expect(key.lastUsedAt).toBeTruthy();
      expect(key.revokedAt).toBeTruthy();
      expect(project).toEqual(state.getProject('p'));
      expect(write).not.toHaveBeenCalled();
      expect(handle.deploymentRuns.bulkWrites).toHaveLength(0);
      expect(clone.mock.calls.some(([value]) => value === state.getState())).toBe(false);
    } finally { clone.mockRestore(); await store.close(); }
  });

  it('接入授权、签发留痕、续期及撤销按归属保存，重开后仍可验证', async () => {
    const { handle, state, store } = await hotMutatorFixture();
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60000).toISOString();
    const renewed = new Date(Date.now() + 180000).toISOString();
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      state.addIdentityConnection({ id: 'c', agentName: 'test', repository: 'org/test', pollTokenHash: 'fixture',
        createdAt, expiresAt, status: 'pending' });
      await state.flush();
      expect((await coldState(handle)).identityConnections?.find(c => c.id === 'c')?.status).toBe('pending');
      state.addPrincipal({ id: 'u', kind: 'human', name: 'fixture', status: 'active', createdAt });
      state.addUserCredential({ id: 'user', principalId: 'u', hash: 'fixture', createdAt, expiresAt });
      state.addProjectGrant({ id: 'grant', principalId: 'u', projectId: 'p', origin: 'approved', grantedAt: createdAt });
      state.addAgentKey('p', { id: 'local', label: 'test', scope: 'rw', hash: 'fixture', createdAt });
      state.addGlobalAgentKey({ id: 'system', label: 'test', scope: 'rw', hash: 'fixture', createdAt });
      state.updateIdentityConnection('c', { status: 'approved' });
      await state.flush();
      const approved = await coldState(handle);
      expect(approved.identityConnections?.find(c => c.id === 'c')?.status).toBe('approved');
      expect(approved.projects!.find(p => p.id === 'p')!.agentKeys?.some(k => k.id === 'local')).toBe(true);
      expect(approved.projectGrants?.find(g => g.id === 'grant')?.principalId).toBe('u');
      expect(approved.userCredentials?.find(k => k.id === 'user')?.expiresAt).toBe(expiresAt);
      expect(approved.globalAgentKeys?.some(k => k.id === 'system')).toBe(true);
      state.touchUserCredential('user', renewed);
      state.touchPrincipalSeen('u');
      state.recordUserCredentialIssue('user');
      state.updateIdentityConnection('c', { status: 'delivered' });
      await state.flush();
      const user = (await coldState(handle)).userCredentials?.find(k => k.id === 'user');
      expect(user).toMatchObject({ issuedCount: 1, expiresAt: renewed });
      expect(user?.lastIssuedAt).toBeTruthy();
      expect(user?.lastUsedAt).toBeTruthy();
      expect(state.setPrincipalStatus('u', 'disabled', 'owner')).toBe(true);
      expect(state.revokeUserCredential('user', 'owner')).toBe(true);
      expect(state.revokeProjectGrant('grant', 'owner')).toBe(true);
      expect(state.revokeAgentKey('p', 'local')).toBe(true);
      expect(state.revokeGlobalAgentKey('system')).toBe(true);
      await state.flush();
      const cold = await coldState(handle);
      expect(cold.identityConnections?.find(c => c.id === 'c')?.status).toBe('delivered');
      const principal = cold.principals?.find(p => p.id === 'u');
      expect(principal).toMatchObject({ status: 'disabled', disabledBy: 'owner' });
      expect(principal?.lastSeenAt).toBeTruthy();
      expect(cold.globalAgentKeys?.find(k => k.id === 'system')?.revokedAt).toBeTruthy();
      expect(cold.userCredentials?.find(k => k.id === 'user')?.revokedBy).toBe('owner');
      expect(cold.projectGrants?.find(g => g.id === 'grant')?.revokedBy).toBe('owner');
      expect(cold.projects!.find(p => p.id === 'p')!.agentKeys?.find(k => k.id === 'local')?.revokedAt).toBeTruthy();
      expect(handle.deploymentRuns.bulkWrites).toHaveLength(0);
      expect(clone.mock.calls.some(([value]) => value === state.getState())).toBe(false);
    } finally { clone.mockRestore(); await store.close(); }
  });

  it('keeps an acknowledged key use through full checkpoints without a second project write', async () => {
    const { handle, state, store, project, write } = await keyStampFixture();
    for (let i = 0; i < 3; i++) {
      state.touchAgentKeyLastUsed('p', 'key'); await state.flush();
      state.save(); await state.flush();
      state.save([{ kind: 'projects' }]); await state.flush();
    }
    expect(write).toHaveBeenCalledTimes(3);
    expect(handle.projects.bulkWrites).toHaveLength(0);
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(project);
    // A real project change still has to go through the ordinary write path.
    state.updateProject('p', { name: 'changed' }); await state.flush();
    expect(handle.projects.bulkWrites).toHaveLength(1);
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(state.getProject('p'));
    await store.close();
  });

  it('compares the acknowledged versions of all keys, including changes back to earlier timestamps', async () => {
    const { handle, state, store, project, write } = await keyStampFixture();
    const keys = project.agentKeys!;
    keys[0].lastUsedAt = '2020-01-01T00:00:00.000Z';
    keys.push({ ...keys[0], id: 'key-2', hash: 'another' });
    state.save([{ kind: 'projects', id: 'p' }]); await state.flush();
    handle.projects.bulkWrites = [];
    for (const id of ['key-2', 'key']) {
      state.touchAgentKeyLastUsed('p', id); await state.flush();
    }
    expect(write).toHaveBeenCalledTimes(2);
    state.save(); await state.flush();
    expect(handle.projects.bulkWrites).toHaveLength(0);
    keys[1].lastUsedAt = '2020-01-01T00:00:00.000Z';
    state.save(); await state.flush();
    expect(handle.projects.bulkWrites).toHaveLength(1);
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(project);
    await store.close();
  });

  it('a delayed stamp cannot mark a concurrent change as already saved', async () => {
    const { handle, state, store, project, write } = await keyStampFixture();
    const apply = write.getMockImplementation()!;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    write.mockImplementationOnce(async (...args) => { await gate; return apply(...args); });
    state.touchAgentKeyLastUsed('p', 'key');
    const first = state.flush(); await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    project.agentKeys![0].revokedAt = '2026-01-01T00:00:00.000Z';
    state.save(); const next = state.flush();
    resume(); await Promise.all([first, next]);
    expect(handle.projects.bulkWrites).toHaveLength(1);
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(project);
    await store.close();
  });

  it('does not trust an unacknowledged stamp in the next project comparison', async () => {
    const { handle, state, store, write } = await keyStampFixture();
    write.mockResolvedValueOnce(false);
    state.touchAgentKeyLastUsed('p', 'key'); await state.flush();
    expect(handle.projects.bulkWrites).toHaveLength(0);
    expect(handle.projects.docs.get('p')!.doc.agentKeys![0].lastUsedAt).toBeUndefined();
    // An explicit settings edit is a full project operation.
    state.updateProject('p', { name: 'new settings' }); await state.flush();
    expect(handle.projects.bulkWrites).toHaveLength(1);
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(state.getProject('p'));
    await store.close();
  });

  it('only stamps the last use of one existing project key, without copying unrelated project history', async () => {
    const { handle, state, store, project, write } = await keyStampFixture();
    const base = structuredClone(project);
    // No clone of the project at snapshot time, even if the caller flushes immediately.
    const copy = vi.spyOn(globalThis, 'structuredClone');
    try {
      state.touchAgentKeyLastUsed('p', 'key'); state.touchAgentKeyLastUsed('p', 'key');
      await state.flush();
      expect(copy.mock.calls.some(call => call[0] === project)).toBe(false);
    } finally { copy.mockRestore(); }
    expect(write).toHaveBeenCalledTimes(1);
    expect(handle.projects.bulkWrites).toHaveLength(0);
    const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
    expect(reopened.load()!.projects![0]).toEqual(project);
    expect(project.agentKeys![0].lastUsedAt).toBeTruthy();
    await reopened.close();
    // A restore to the bytes from before the stamp must not hit the stale diff cache.
    Object.assign(project, base);
    state.save([{ kind: 'projects', id: 'p' }]); await state.flush();
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(base);
    expect(handle.projects.bulkWrites).toHaveLength(1);
    await store.close();
  });

  it.each(['settings-first', 'settings-last', 'two-keys', 'renew', 'revoke', 'whole-kind', 'full'])(
    'does not narrow a mixed project save (%s)', async mode => {
      const { handle, state, store, project, write } = await keyStampFixture();
      if (mode === 'settings-first') state.updateProject('p', { name: 'new' });
      if (mode === 'renew') project.agentKeys![0].expiresAt = new Date(Date.now() + 60_000).toISOString();
      if (mode === 'two-keys') project.agentKeys!.push({ ...project.agentKeys![0], id: 'other' });
      state.touchAgentKeyLastUsed('p', 'key');
      if (mode === 'two-keys') state.touchAgentKeyLastUsed('p', 'other');
      if (mode === 'settings-last') state.updateProject('p', { name: 'new' });
      if (mode === 'whole-kind') state.save([{ kind: 'projects' }]);
      if (mode === 'full') state.save();
      if (mode === 'revoke') state.revokeAgentKey('p', 'key');
      await state.flush();
      expect(write).not.toHaveBeenCalled();
      expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(state.getProject('p'));
      if (mode === 'renew') expect(Date.parse(project.agentKeys![0].expiresAt!)).toBeGreaterThan(Date.now() + 86400000);
      if (mode === 'revoke') expect(handle.projects.docs.get('p')!.doc.agentKeys![0].revokedAt).toBeTruthy();
      await store.close();
    });

  it('merging a newer key stamp cannot erase a project update waiting behind another write', async () => {
    const { handle, state, store, write } = await keyStampFixture();
    let release!: () => void;
    handle.projects.bulkWriteGate = new Promise(resolve => { release = resolve; });
    state.updateProject('p', { name: 'first' });
    const first = state.flush(); await vi.waitFor(() => expect(handle.projects.bulkWriteGate).toBeNull());
    state.updateProject('p', { name: 'latest' }); const second = state.flush();
    state.touchAgentKeyLastUsed('p', 'key'); const third = state.flush();
    release(); await Promise.all([first, second, third]);
    expect(write).not.toHaveBeenCalled();
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(state.getProject('p'));
    expect(handle.projects.docs.get('p')!.doc.name).toBe('latest');
    await store.close();
  });

  it('does not reinsert or un-revoke a missing, rotated or revoked key on a stamp miss', async () => {
    const { handle, state, store, write } = await keyStampFixture();
    const row = handle.projects.docs.get('p')!;
    const original = row.doc.agentKeys![0];
    for (const keys of [[], [{ ...original, hash: 'changed' }], [{ ...original, revokedAt: 'revoked' }]]) {
      row.doc.agentKeys = keys;
      const before = structuredClone(row.doc);
      state.touchAgentKeyLastUsed('p', 'key'); await state.flush();
      expect(row.doc).toEqual(before);
    }
    expect(write).toHaveBeenCalledTimes(3);
    expect(handle.projects.bulkWrites).toHaveLength(0);
    await store.close();
  });

  it('reports a failed stamp to flush and reconciles the touched project after an IO error', async () => {
    const { handle, state, store, write } = await keyStampFixture();
    write.mockRejectedValueOnce(new Error('stamp IO'));
    state.touchAgentKeyLastUsed('p', 'key');
    await expect(state.flush()).rejects.toThrow('stamp IO');
    await state.flush();
    expect((await coldState(handle)).projects!.find(p => p.id === 'p')).toEqual(state.getProject('p'));
    await store.close();
  });

  it('only reports slow project copies with sanitized call sites, distinct from full snapshots', async () => {
    const { state, store } = await keyStampFixture();
    // The 200-entry ring can evict an older full snapshot. Check only newly appended events.
    const before = new Set(getExperienceSamples());
    const fake = vi.spyOn(performance, 'now');
    let t = performance.now();
    fake.mockImplementation(() => t += 60);
    try {
      state.updateProject('p', { name: 'SENSITIVE_TEST_NAME' });
      await state.flush();
    } finally { fake.mockRestore(); }
    const added = getExperienceSamples().filter(x => !before.has(x));
    const report = added.findLast(x => x.kind === 'project-snapshot');
    expect(report?.cloneMs).toBeGreaterThanOrEqual(50);
    expect(report?.caller.join(' ')).toContain('updateProject');
    expect(JSON.stringify(report)).not.toContain('SENSITIVE_TEST_NAME');
    expect(added.filter(x => x.kind === 'state-snapshot')).toHaveLength(0);
    await store.close();
  });

  it('saves paired projects, rotated connections and schedules without copying unrelated deployment history', async () => {
    const { handle, state, store } = await hotMutatorFixture();
    const at = '2026-12-01T12:00:00.000Z';
    const project = { id: 'shared-one', slug: 'shared-one', name: 'Shared', kind: 'shared-service', createdAt: at, updatedAt: at } as const;
    const pending = { status: 'pending-pairing', createdAt: at, partnerKind: 'map', name: 'Pair' } as const;
    const job = { id: 'job', name: 'schedule', projectId: project.id, enabled: true, schedule: { type: 'manual' },
      timeoutSeconds: 60, retryCount: 0, concurrencyPolicy: 'skip', createdAt: at, updatedAt: at } as const;
    const snapshot = vi.spyOn(globalThis, 'structuredClone');
    try {
      state.addCdsConnection({ ...pending, scopes: [], id: 'next' });
      state.addProject(project);
      state.activateCdsConnection('next', { projectId: project.id }, 'partner');
      state.upsertScheduledJob(job);
      await state.flush();
      state.updateProject(project.id, { name: 'Updated' });
      state.addCdsConnection({ ...pending, scopes: [], id: 'remove' });
      state.addCdsConnection({ ...pending, scopes: [], id: 'expired', pairingExpiresAt: '2000-01-01T00:00:00Z' });
      state.upsertScheduledJob({ ...job, id: 'other' });
      await state.flush();
      expect(state.gcExpiredPairingConnections()).toEqual(['expired']);
      expect(state.removeCdsConnection('remove')).toBe(true);
      expect(state.deleteScheduledJob('other')).toBe(true);
      await state.flush();
      expect(snapshot.mock.calls.some(([value]) => value === state.getState())).toBe(false);
      expect(handle.deploymentRuns.bulkWrites).toHaveLength(0);
    } finally { snapshot.mockRestore(); }
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    const cold = reopened.load()!;
    const paired = cold.projects!.find(p => p.id === project.id);
    expect(paired?.identityHistory).toHaveLength(2);
    expect(paired?.name).toBe('Updated');
    expect(cold.cdsConnections?.next).toMatchObject({ status: 'active', projectId: project.id });
    expect(cold.cdsConnections?.partner.status).toBe('revoked');
    expect(cold.cdsConnections?.remove).toBeUndefined();
    expect(cold.cdsConnections?.expired).toBeUndefined();
    expect(cold.scheduledJobs).toMatchObject([job]);
    await reopened.close(); await store.close();
  });

  it.each(['deploy-duration', 'release-duration', 'webhook', 'project-key', 'global-key', 'connection', 'monitor', 'legacy-data'])('真实%s调用只保存相关集合且冷读保留结果', async (kind) => {
    const { handle, store, state } = await hotMutatorFixture();
    const at = '2026-12-04T00:00:00.000Z';
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      if (kind === 'deploy-duration') state.recordDeployDuration('p', 'release', 1234);
      if (kind === 'release-duration') state.recordReleaseDuration('target', 2345, 9999);
      if (kind === 'webhook') state.recordGithubWebhookDelivery(makeDelivery('new-hook', '2026-10-13T00:00:00Z'));
      if (kind === 'project-key') state.touchAgentKeyLastUsed('p', 'key');
      if (kind === 'global-key') state.touchGlobalAgentKeyLastUsed('global-key');
      if (kind === 'connection') state.updateCdsConnection('partner', { lastUsedAt: at });
      if (kind === 'monitor') state.recordMonitorObservation('monitor', { at, ok: true, elapsedMs: 10, results: [] });
      if (kind === 'legacy-data') state.recordLegacyDataObservations([
        { projectId: 'p', sourceIdentity: 'source', dataIdentity: 'data', marker: 'test', device: 1, inode: 2 },
      ], Date.parse(at));
      await state.flush();
      expect(cloneSpy.mock.calls.some(call => call[0] === state.getState())).toBe(false);
      expect(handle.branches.bulkWrites).toHaveLength(0);
      expect(handle.deploymentRuns.bulkWrites).toHaveLength(0);
    } finally { cloneSpy.mockRestore(); }
    const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
    const cold = new StateService('/tmp/cds-hot-mutator-unused/cold.json', undefined, reopened); cold.load();
    if (kind === 'deploy-duration') expect(cold.getDeployEstimate('p', 'release').medianMs).toBe(1234);
    if (kind === 'release-duration') expect(cold.getReleaseEstimate('target').medianMs).toBe(2345);
    if (kind === 'webhook') expect(cold.getGithubWebhookDeliveries()[0].id).toBe('new-hook');
    if (kind === 'project-key') expect(cold.getState().projects![0].agentKeys![0].lastUsedAt).toBeTruthy();
    if (kind === 'global-key') expect(cold.getState().globalAgentKeys![0].lastUsedAt).toBeTruthy();
    if (kind === 'connection') expect(cold.getCdsConnection('partner')?.lastUsedAt).toBe(at);
    if (kind === 'monitor') expect(cold.getUptimeMonitor('monitor')?.observations?.[0].at).toBe(at);
    if (kind === 'legacy-data') expect(cold.getLegacyDataCases('p')[0].lastObservedAt).toBe(at);
    await reopened.close(); await store.close();
  });

  it.each(['narrow-save', 'critical-flush'])('发布日志尾部在%s后冷读不丢失', async (mode) => {
    const { handle, store, state } = await hotMutatorFixture();
    state.addReleaseRun({ releaseId: 'release-tail', projectId: 'p', branchId: 'unused', commitSha: 'a'.repeat(40),
      artifact: { type: 'branch-preview', commitSha: 'a'.repeat(40), branchId: 'unused', branchName: 'main' },
      targetId: 'target', planId: 'plan', status: 'running', startedAt: '2026-10-13T00:00:00Z', logs: [], seq: 0 });
    await state.flush();
    state.appendReleaseRunLog('release-tail', { level: 'info', message: 'first', at: '2026-10-13T00:00:00.000Z' });
    await state.flush();
    state.appendReleaseRunLog('release-tail', { level: 'info', message: 'pending-tail', at: '2026-10-13T00:00:00.100Z' });
    if (mode === 'narrow-save') state.touchAgentKeyLastUsed('p', 'key');
    await state.flush();
    const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
    const cold = new StateService('/tmp/cds-hot-mutator-unused/tail-cold.json', undefined, reopened); cold.load();
    expect(cold.getReleaseRun('release-tail')!.logs.map(x => x.message)).toEqual(['first', 'pending-tail']);
    await reopened.close(); await store.close();
  });

  it('关键flush提交日志失败时不确认成功，重试后冷读恢复同一尾部', async () => {
    const { handle, store, state } = await hotMutatorFixture();
    state.addReleaseRun({ releaseId: 'retry-tail', projectId: 'p', branchId: 'unused', commitSha: 'a'.repeat(40),
      artifact: { type: 'branch-preview', commitSha: 'a'.repeat(40), branchId: 'unused', branchName: 'main' },
      targetId: 'target', planId: 'plan', status: 'running', startedAt: '2026-10-13T00:00:00Z', logs: [], seq: 0 });
    state.appendReleaseRunLog('retry-tail', { level: 'info', message: 'first', at: '2026-10-13T00:00:00.000Z' });
    await state.flush();
    state.appendReleaseRunLog('retry-tail', { level: 'info', message: 'retry-me', at: '2026-10-13T00:00:00.100Z' });
    const failedSave = vi.spyOn(store, 'save').mockImplementationOnce(() => { throw new Error('fixture write admission failed'); });
    await expect(state.flush()).rejects.toThrow('fixture write admission failed');
    await state.flush(); failedSave.mockRestore();
    const reopened = new MongoSplitStateBackingStore(handle); await reopened.init();
    const cold = new StateService('/tmp/cds-hot-mutator-unused/retry-cold.json', undefined, reopened); cold.load();
    expect(cold.getReleaseRun('retry-tail')!.logs.map(x => x.message)).toEqual(['first', 'retry-me']);
    await reopened.close(); await store.close();
  });

  it('hint-scoped save clones and diffs only the hinted entity, leaving other collections untouched', async () => {
    // 回归 2026-07-21 增量快照重构：save 带 (kind, id) hint 时，takeSnapshot
    // 只克隆被点名的实体（不再 structuredClone 整个 state），persist 只对该
    // kind 做 diff/写库——其余 collection 零 stringify、零 bulkWrite。
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
      b: { id: 'b', projectId: 'prd-agent', branch: 'b', worktreePath: '/b', services: {}, status: 'idle', createdAt: 't' },
    };
    state.deploymentRuns = { 'dr-1': makeRun('dr-1', 'a') };
    store.save(state);
    await store.flush();

    handle.global.replaceWrites = [];
    handle.projects.bulkWrites = [];
    handle.branches.bulkWrites = [];
    handle.deploymentRuns.bulkWrites = [];

    const next = structuredClone(state);
    next.branches.a.status = 'building';
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    store.save(next, [{ kind: 'branches', id: 'a' }]);
    await store.flush();
    const cloneArgs = cloneSpy.mock.calls.map((call) => call[0]);
    cloneSpy.mockRestore();

    // 部分快照只克隆被点名的那一个实体，不克隆整个 state。
    expect(cloneArgs).toHaveLength(1);
    expect(cloneArgs[0]).toBe(next.branches.a);

    // 只有 branches collection 收到一次 bulkWrite，且只 upsert 分支 a；
    // 未变化的分支 b 因序列化缓存命中被跳过（准确说：根本没进候选集）。
    expect(handle.global.replaceWrites).toHaveLength(0);
    expect(handle.projects.bulkWrites).toHaveLength(0);
    expect(handle.deploymentRuns.bulkWrites).toHaveLength(0);
    expect(handle.branches.bulkWrites).toHaveLength(1);
    const ops = handle.branches.bulkWrites[0] as Array<{ replaceOne?: { filter: { _id: string } } }>;
    expect(ops).toHaveLength(1);
    expect(ops[0].replaceOne!.filter._id).toBe('a');
    expect(handle.branches.docs.get('a')?.doc.status).toBe('building');
    expect(handle.branches.docs.get('b')?.doc.status).toBe('idle');
  });

  it('id-scoped hint still deletes pruned entities of the same kind via the id set', async () => {
    // 删除检测只依赖「该 kind 当前完整 id 集 vs 序列化缓存 key 集」，
    // 所以 addDeploymentRun 的 prune（删旧 run）哪怕 hint 只点名新 run 也能落库。
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
    };
    state.deploymentRuns = {
      'dr-old': makeRun('dr-old', 'a'),
      'dr-new': makeRun('dr-new', 'a'),
    };
    store.save(state);
    await store.flush();

    handle.deploymentRuns.bulkWrites = [];

    const next = structuredClone(state);
    delete next.deploymentRuns!['dr-old'];
    next.deploymentRuns!['dr-new'].updatedAt = '2026-07-21T00:00:02.000Z';
    store.save(next, [{ kind: 'deploymentRuns', id: 'dr-new' }]);
    await store.flush();

    expect(handle.deploymentRuns.bulkWrites).toHaveLength(1);
    const ops = handle.deploymentRuns.bulkWrites[0] as Array<{
      replaceOne?: { filter: { _id: string } };
      deleteOne?: { filter: { _id: string } };
    }>;
    expect(ops.filter((op) => op.replaceOne).map((op) => op.replaceOne!.filter._id)).toEqual(['dr-new']);
    expect(ops.filter((op) => op.deleteOne).map((op) => op.deleteOne!.filter._id)).toEqual(['dr-old']);
    expect(handle.deploymentRuns.docs.has('dr-old')).toBe(false);
  });

  it('serialization cache hit: unchanged resave issues zero writes and no post-persist state clone', async () => {
    // 回归 2026-07-21：diff 只 stringify 当前侧与缓存字符串比较——不再保留
    // persistedCache 整份 state，也就没有旧 drainWrites 尾部的第二次
    // structuredClone(snapshot)。
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
      b: { id: 'b', projectId: 'prd-agent', branch: 'b', worktreePath: '/b', services: {}, status: 'idle', createdAt: 't' },
    };
    state.deploymentRuns = { 'dr-1': makeRun('dr-1', 'a') };
    state.customEnv = { sentinel: 'global-cache-hit' };
    store.save(state);
    await store.flush();

    handle.global.replaceWrites = [];
    handle.projects.bulkWrites = [];
    handle.branches.bulkWrites = [];
    handle.deploymentRuns.bulkWrites = [];

    const again = structuredClone(state);
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    store.save(again); // 无 hint → 全量快照路径
    await store.flush();
    const cloneArgs = cloneSpy.mock.calls.map((call) => call[0]);
    const encoded = stringifySpy.mock.calls.map(([value]) => value);
    cloneSpy.mockRestore();
    stringifySpy.mockRestore();

    // 全部 collection 零写入：每个实体只 stringify 当前侧即命中缓存。
    expect(handle.global.replaceWrites).toHaveLength(0);
    expect(handle.projects.bulkWrites).toHaveLength(0);
    expect(handle.branches.bulkWrites).toHaveLength(0);
    expect(handle.deploymentRuns.bulkWrites).toHaveLength(0);

    // takeSnapshot 克隆一次 live state；persist 完成后没有第二次全量克隆。
    expect(cloneArgs).toHaveLength(1);
    expect(cloneArgs[0]).toBe(again);
    // 分根字段计数，键名的转义与数 MB 业务内容不再混算。双侧编码或全局二次编码均应失败。
    expect(encoded.map(v => v?.run?.id ?? v?.id).filter(Boolean).sort()).toEqual(['a', 'b', 'dr-1', 'prd-agent']);
    expect(encoded.filter(v => v?.sentinel === 'global-cache-hit')).toHaveLength(1);
    expect(encoded.some(v => v?.customEnv)).toBe(false);
  });

  it('recovers dropped changes with a full resync after a failed partial write', async () => {
    // 失败的 pending 会被消费丢弃；needFullResync 保证下一次 save（哪怕 hint
    // 只点名别的 kind）退化为全量快照，把丢失的变更重新 diff 回库。
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.projects = [{ id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git', createdAt: 't', updatedAt: 't' }];
    state.branches = {
      a: { id: 'a', projectId: 'prd-agent', branch: 'a', worktreePath: '/a', services: {}, status: 'idle', createdAt: 't' },
    };
    store.save(state);
    await store.flush();

    const next = structuredClone(state);
    next.branches.a.status = 'building';
    handle.branches.failNextBulkWrite = new Error('partial write boom');
    store.save(next, [{ kind: 'branches', id: 'a' }]);
    await expect(store.flush()).rejects.toThrow('partial write boom');
    expect(handle.branches.docs.get('a')?.doc.status).toBe('idle');

    const after = structuredClone(next);
    after.projects[0].name = 'PRD Agent Renamed';
    store.save(after, [{ kind: 'projects', id: 'prd-agent' }]);
    await store.flush();

    expect(handle.projects.docs.get('prd-agent')?.doc.name).toBe('PRD Agent Renamed');
    // 关键断言：上一轮丢失的分支状态变更由全量重同步补写回库。
    expect(handle.branches.docs.get('a')?.doc.status).toBe('building');
  });

  it('seedIfEmpty writes the split log collections and refuses to seed when any of them has data', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();

    const state = emptyState();
    state.githubWebhookDeliveries = [makeDelivery('d1', '2026-07-09T01:00:00.000Z')];
    state.activityLogs = { 'prd-agent': [makeActivityLog('prd-agent', 1, '2026-07-09T01:00:00.000Z')] };
    await expect(store.seedIfEmpty(state)).resolves.toBe(true);
    expect(handle.webhookDeliveries.docs.size).toBe(1);
    expect(handle.activityLogs.docs.size).toBe(1);

    // 任一 split collection 非空即拒绝二次 seed（不覆盖已迁数据）。
    const handle2 = new FakeSplitHandle();
    handle2.activityLogs.docs.set('x', { _id: 'x', projectId: 'p', at: 't', doc: makeActivityLog('p', 1, 't'), updatedAt: 't' });
    const store2 = new MongoSplitStateBackingStore(handle2);
    await store2.init();
    await expect(store2.seedIfEmpty(emptyState())).resolves.toBe(false);
  });
});

describe('验收记录单独存放', () => {
  const round = (id: string, createdAt: string, extra: Partial<StoredAcceptanceTask> = {}) => ({ id, projectId: 'prd-agent', title: id, createdAt,
    updatedAt: createdAt, cases: [], results: {}, status: 'pending', leaseGeneration: 0, ...extra }) as unknown as StoredAcceptanceTask;
  const open = async (handle: FakeSplitHandle) => {
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    return { store, state: store.load()! };
  };

  it('升级后首次保存把旧记录搬出总文档，再次启动读到的内容相同', async () => {
    const handle = new FakeSplitHandle();
    const legacy = [round('run-b', '2026-12-02T00:00:00Z'), round('run-a', '2026-12-01T00:00:00Z')];
    handle.global.docs.set('global', { _id: 'global', state: { ...emptyState(), acceptanceTasks: legacy } as never, updatedAt: '' });
    const { store, state } = await open(handle);
    expect(state.acceptanceTasks!.map(task => task.id)).toEqual(['run-a', 'run-b']);
    // 哪怕先来的是和验收无关的保存，也必须先搬家再重写总文档。
    const order: string[] = [];
    const bulk = handle.acceptanceTasks.bulkWrite.bind(handle.acceptanceTasks), replace = handle.global.replaceOne.bind(handle.global);
    handle.acceptanceTasks.bulkWrite = async operations => { order.push('tasks'); await bulk(operations); };
    handle.global.replaceOne = async (filter, doc) => { order.push('global'); await replace(filter, doc); };
    store.save(state, [{ kind: 'selfUpdateHistory' }]);
    await store.flush();
    expect(order).toEqual(['tasks', 'global']);
    expect([...handle.acceptanceTasks.docs.keys()].sort()).toEqual(['run-a', 'run-b']);
    expect(handle.global.docs.get('global')!.state).not.toHaveProperty('acceptanceTasks');
    expect((await open(handle)).state.acceptanceTasks).toEqual(state.acceptanceTasks);
  });

  it('搬家写不进去时总文档里的旧记录原样保留，之后重试成功', async () => {
    const handle = new FakeSplitHandle();
    handle.global.docs.set('global', { _id: 'global', state: { ...emptyState(), acceptanceTasks: [round('run-a', '2026-12-01T00:00:00Z')] } as never, updatedAt: '' });
    const { store, state } = await open(handle);
    handle.acceptanceTasks.failNextBulkWrite = new Error('fixture outage');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store.save(state, [{ kind: 'global' }]);
    await expect(store.flush()).rejects.toThrow('fixture outage');
    expect(handle.global.docs.get('global')!.state).toHaveProperty('acceptanceTasks');
    await store.flush().catch(() => store.flush());
    expect(handle.acceptanceTasks.docs.has('run-a')).toBe(true);
    expect(handle.global.docs.get('global')!.state).not.toHaveProperty('acceptanceTasks');
  });

  it('回退到旧版本期间新建的记录，重新升级后和原有记录合在一起', async () => {
    const handle = new FakeSplitHandle();
    handle.acceptanceTasks.docs.set('run-a', { _id: 'run-a', projectId: 'prd-agent', doc: round('run-a', '2026-12-01T00:00:00Z', { status: 'completed' }), updatedAt: '' });
    handle.global.docs.set('global', { _id: 'global', state: { ...emptyState(),
      acceptanceTasks: [round('run-a', '2026-12-01T00:00:00Z'), round('run-c', '2026-12-03T00:00:00Z')] } as never, updatedAt: '' });
    const { state } = await open(handle);
    expect(state.acceptanceTasks!.map(task => [task.id, task.status])).toEqual([['run-a', 'completed'], ['run-c', 'pending']]);
  });

  it('答一题只写那一轮，不重写总文档和其他轮；总量超过原来的 4 MB 仍能建轮', async () => {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-acceptance-split-'));
    try {
      const state = new StateService(path.join(directory, 'state.json'), undefined, store);
      state.load();
      state.addProject({ id: 'p1', slug: 'p1', name: 'Fixture', kind: 'git', createdAt: '', updatedAt: '' });
      const service = new AcceptanceTaskService(state);
      const create = (index: number) => service.ensureDesignTask({ id: 'round-' + index, projectId: 'p1', designId: 'DSN-FIXTURE', version: 1, upgradeId: 'UPG-1',
        commit: 'a'.repeat(40), scope: 'all', title: 'Fixture', actorId: 'implementer', cases: [{ caseId: 'smoke/main', title: 'x'.repeat(1024 * 1024), module: 'design',
          criticality: 'standard', environments: ['cds'], breadcrumb: [], entryPath: '/', preconditions: [], inputs: [], steps: [],
          assertions: [{ id: 'observed', description: 'fixture' }], evidenceRequired: true, cleanup: 'not-required', cleanupInstructions: '', owner: 'fixture' }] } as never);
      for (let index = 0; index < 6; index++) await create(index);
      expect(handle.acceptanceTasks.docs.size).toBe(6);
      const globals = handle.global.replaceWrites.length;
      handle.acceptanceTasks.bulkWrites.length = 0;
      await service.recordDesignReplay('round-3', { id: 'replay', requested: 1, startedAt: '2026-12-01T00:00:00Z' });
      expect(handle.acceptanceTasks.bulkWrites.map(operations => operations.map(operation => (operation as { replaceOne: { filter: { _id: string } } }).replaceOne.filter._id)))
        .toEqual([['round-3']]);
      expect(handle.global.replaceWrites).toHaveLength(globals);
      handle.acceptanceTasks.bulkWrites.length = 0;
      await service.reconcileExpiredLeases();
      expect(handle.acceptanceTasks.bulkWrites).toEqual([]);
    } finally {
      await store.flush();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('Mongo 分片冷启动', () => {
  it('只有已存在的全局设置才能提前通知预读，其余集合和索引依旧必须读完', async () => {
    const handle = new FakeSplitHandle();
    const env = { _global: { CDS_REPO_ROOT: '/test/actual' } };
    handle.global.docs.set('global', { _id: 'global', state: { ...emptyState(), customEnv: env }, updatedAt: '' });
    const observer = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(handle.activityLogs, 'find').mockImplementationOnce(() => ({ toArray: async () => { await gate; return []; } }));
    let ready = false;
    const store = new MongoSplitStateBackingStore(handle);
    const pending = store.init(observer).then(() => { ready = true; });
    await new Promise(resolve => setImmediate(resolve));
    const results = [ready, observer.mock.calls.length];
    release(); await pending;
    expect(results).toEqual([false, 1]);
    expect(observer).toHaveBeenCalledWith(env);
    await store.init(observer);
    await new MongoSplitStateBackingStore(new FakeSplitHandle()).init(observer);
    expect(observer).toHaveBeenCalledOnce();
  });

  it('索引不挡集合读取，所有准备结束前不对外提供状态', async () => {
    const handle = new FakeSplitHandle();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const create = vi.fn(() => gate);
    Object.assign(handle.branches, { createIndex: create });
    const store = new MongoSplitStateBackingStore(handle);
    let ready = false;
    const task = store.init().then(() => { ready = true; });
    await new Promise(resolve => setImmediate(resolve));
    const during = { reads: handle.projects.findCalls, ready };
    release();
    await task;
    expect(during).toEqual({ reads: 1, ready: false });
    expect(create).toHaveBeenCalledOnce();
    await store.init();
    expect(handle.projects.findCalls).toBe(1);
    expect(store.startupStages.map(row => row.name)).toEqual(expect.arrayContaining([
      'mongo-connect', 'mongo-indexes', 'mongo-global', 'mongo-projects', 'mongo-branches',
      'mongo-runs', 'mongo-versions', 'mongo-updates', 'mongo-deliveries', 'mongo-activity', 'mongo-tasks',
    ]));
    expect(store.startupStages.every(item => item.endedAt >= item.startedAt)).toBe(true);
  });

  it('必需集合失败时等当前批次结束才重试，错误和内容不进入耗时记录', async () => {
    const handle = new FakeSplitHandle();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const error = new Error('test project details');
    vi.spyOn(handle.projects, 'find').mockImplementationOnce(() => ({ toArray: async () => { throw error; } }));
    vi.spyOn(handle.activityLogs, 'find').mockImplementationOnce(() => ({ toArray: async () => { await gate; return []; } }));
    const store = new MongoSplitStateBackingStore(handle);
    let failed = false;
    const task = store.init().catch(e => { failed = true; return e; });
    await new Promise(resolve => setImmediate(resolve));
    const before = failed;
    release();
    expect(await task).toBe(error);
    expect(before).toBe(false);
    expect(store.startupStages).toEqual([]);
    await store.init();
    expect(store.startupStages.filter(row => row.name === 'mongo-projects')).toHaveLength(1);
    expect(JSON.stringify(store.startupStages)).not.toContain('test project details');
  });

  it('可选索引失败不丢现有分片，所有集合只读取一次', async () => {
    const handle = new FakeSplitHandle();
    const writer = new MongoSplitStateBackingStore(handle);
    await writer.init();
    writer.save({ ...emptyState(), deploymentRuns: { r: makeRun('r', 'b') } });
    await writer.flush();
    Object.assign(handle.branches, { createIndex: async () => { throw new Error('index unavailable'); } });
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    expect(store.load()?.deploymentRuns?.r.events[0].message).toBe('building');
    expect(handle.deploymentRuns.findCalls).toBe(2);
    expect(store.startupStages.map(row => row.name)).toEqual(expect.arrayContaining([
      'mongo-rebuild', 'mongo-serialized-cache',
    ]));
    expect(store.startupStages.every(row => Object.keys(row).sort().join() === 'endedAt,name,startedAt')).toBe(true);
  });
});

describe('投递回执按 ID 持久化', () => {
  const at = (n: number) => new Date(Date.UTC(2026, 1, 1, 0, 0, n)).toISOString();
  async function start(n: number) {
    const handle = new FakeSplitHandle();
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const live = emptyState();
    live.githubWebhookDeliveries = Array.from({ length: n }, (_, i) => makeDelivery('d' + i, at(i)));
    store.save(live);
    await store.flush();
    handle.webhookDeliveries.bulkWrites.length = 0;
    return { store, live, handle };
  }

  it('真实回执追加跨过全局上限时只删被裁剪的项，不复制幸存历史正文', async () => {
    const { store, handle } = await start(1000);
    const state = new StateService('/tmp/cds-delivery-unused/state.json', undefined, store);
    state.load();
    await state.flush();
    let reads = 0;
    const prior = state.getGithubWebhookDeliveries(1)[0];
    Object.defineProperty(prior, 'payloadSnippet', { enumerable: true, get() { reads++; return undefined; } });
    state.recordGithubWebhookDelivery(makeDelivery('next', at(1001)));
    await state.flush();
    expect(reads).toBe(0);
    expect(handle.webhookDeliveries.docs.size).toBe(1000);
    expect(handle.webhookDeliveries.docs.has('d0')).toBe(false);
    expect(handle.webhookDeliveries.docs.has('d999')).toBe(true);
    const result = await coldState(handle);
    expect(result.githubWebhookDeliveries?.at(-1)?.id).toBe('next');
  });

  it('一个批次保留多个追加、未入库记录和删除，未点名的全量变更优先', async () => {
    const { store, handle, live } = await start(3);
    const list = live.githubWebhookDeliveries!;
    list.shift();
    list.push(makeDelivery('prior', at(4)));
    for (const id of ['aa', 'bb']) {
      list.push(makeDelivery(id, at(list.length + 2)));
      store.save(live, [{ kind: 'webhookDeliveries', id }]);
    }
    await store.flush();
    expect([...handle.webhookDeliveries.docs.keys()].sort()).toEqual(['aa', 'bb', 'd1', 'd2', 'prior']);
    list[0].payloadSnippet = 'revised';
    store.save(live, [{ kind: 'webhookDeliveries' }]);
    list.push(makeDelivery('cc', at(10)));
    store.save(live, [{ kind: 'webhookDeliveries', id: 'cc' }]);
    await store.flush();
    expect(handle.webhookDeliveries.docs.get('d1')?.doc.payloadSnippet).toBe('revised');
    expect(handle.webhookDeliveries.docs.has('cc')).toBe(true);
  });

  it('相同时间有多次强制刷新时，以最后一次快照为准，异步落库不读后续改动', async () => {
    const { store, handle, live } = await start(1);
    let resume!: () => void;
    handle.webhookDeliveries.bulkWriteGate = new Promise(resolve => { resume = resolve; });
    const saves = ['a', 'b', 'c'].map((id, i) => {
      live.githubWebhookDeliveries!.push(makeDelivery(id, at(i + 1)));
      store.save(live, [{ kind: 'webhookDeliveries', id }]);
      return store.flush();
    });
    live.githubWebhookDeliveries![1].error = 'later';
    live.githubWebhookDeliveries!.pop();
    resume();
    await Promise.all(saves);
    const durable = await coldState(handle);
    expect(durable.githubWebhookDeliveries?.map(row => row.id)).toEqual(['d0', 'a', 'b', 'c']);
    expect(durable.githubWebhookDeliveries?.[1].error).toBeUndefined();
  });

  it('真实写失败后，下个不同 ID 的回执会带回未确认的投递', async () => {
    const { store, handle, live } = await start(1);
    handle.webhookDeliveries.failNextBulkWrite = new Error('delivery retry');
    live.githubWebhookDeliveries!.push(makeDelivery('x', at(1)));
    store.save(live, [{ kind: 'webhookDeliveries', id: 'x' }]);
    await expect(store.flush()).rejects.toThrow('delivery retry');
    live.githubWebhookDeliveries!.push(makeDelivery('y', at(2)));
    store.save(live, [{ kind: 'webhookDeliveries', id: 'y' }]);
    await store.flush();
    expect((await coldState(handle)).githubWebhookDeliveries?.map(row => row.id)).toEqual(['d0', 'x', 'y']);
  });

  it('旧 ID 与归一化值不同时保留原始记录和写入顺序', async () => {
    const { store, handle, live } = await start(1);
    live.githubWebhookDeliveries!.push(makeDelivery('odd/id', at(1)));
    store.save(live, [{ kind: 'webhookDeliveries', id: 'odd/id' }]);
    await store.flush();
    expect(handle.webhookDeliveries.docs.get('odd-id')?.doc.id).toBe('odd/id');
  });
});

describe('启动配置迁移的保存边界', () => {
  const service = (store: MongoSplitStateBackingStore) => new StateService('/unused/state.json', undefined, store);
  const at = '2026-07-21T00:00:01.000Z';
  const base = (): CdsState => {
    const seed = emptyState();
    seed.projects = ['p', 'q'].map(id => ({
      id, name: id, slug: 'repo-' + id, kind: 'git', createdAt: at, updatedAt: at,
    }));
    seed.branches.b = {
      id: 'b', branch: 'preview', projectId: 'p', worktreePath: '', status: 'idle', createdAt: at, services: {},
    };
    seed.deploymentRuns = { retained: { ...makeRun('retained', 'b'), projectId: 'p' } };
    seed.githubWebhookDeliveries = [makeDelivery('history', at)];
    seed.activityLogs = { p: [makeActivityLog('p', 1, at)] };
    return seed;
  };

  async function persist(handle: FakeSplitHandle, seed: CdsState) {
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    store.save(seed); await store.flush(); await store.close();
  }

  // Open a real split-store startup path. Observe the caller and the physical
  // clone boundary separately, then discard all live references before reading.
  async function migrate(handle: FakeSplitHandle, changes: boolean, logs = base().activityLogs!.p) {
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    // The fake driver normally returns references. Detach its documents before
    // migration so a missing write cannot be hidden by a live object alias.
    for (const collection of Object.values(handle)) {
      if (collection instanceof FakeSplitCollection) collection.docs = structuredClone(collection.docs);
    }
    const state = service(store);
    const saves = vi.spyOn(store, 'save');
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      state.load();
      await state.flush();
      expect(saves.mock.calls.length > 0).toBe(changes);
      expect(clones.mock.calls.some(([input]) => input === state.getState()
        || input === state.getState().deploymentRuns?.retained || input === state.getState().githubWebhookDeliveries)).toBe(false);
      for (const [, hints] of saves.mock.calls) {
        expect(hints?.length).toBeGreaterThan(0);
        expect(hints?.every(hint => ['projects', 'branches', 'global'].includes(hint.kind))).toBe(true);
      }
    } finally {
      clones.mockRestore(); saves.mockRestore(); await store.close();
    }
    const reopened = new MongoSplitStateBackingStore(handle);
    await reopened.init();
    try {
      const result = reopened.load()!;
      expect(result.deploymentRuns?.retained).toEqual({ ...makeRun('retained', 'b'), projectId: 'p' });
      expect(result.githubWebhookDeliveries).toEqual([makeDelivery('history', at)]);
      expect(result.activityLogs?.p).toEqual(logs);
      return result;
    } finally { await reopened.close(); }
  }

  it('新项目缺少预览偏好，单次迁移不复制无关历史，重启不重复写', async () => {
    const handle = new FakeSplitHandle();
    await persist(handle, base());
    const store = new MongoSplitStateBackingStore(handle);
    await store.init();
    const state = service(store); state.load(); await state.flush(); await store.close();
    const ready = await coldState(handle);
    const p = ready.projects!.find(project => project.id === 'p')!;
    delete p.previewMode;
    delete p.defaultBranch;
    ready.defaultBranch = 'b';
    ready.commentTemplate = { body: 'legacy' };
    const q = ready.projects!.find(project => project.id === 'q')!;
    q.commentTemplate = { body: 'own' };
    const before = q.updatedAt;
    await persist(handle, ready);
    const after = await migrate(handle, true);
    expect(after.projects?.find(x => x.id === 'p')).toMatchObject({
      previewMode: 'multi', defaultBranch: 'b', commentTemplate: { body: 'legacy' },
    });
    const unchanged = after.projects?.find(x => x.id === 'q');
    expect(unchanged).toMatchObject({ updatedAt: before, commentTemplate: { body: 'own' } });
    expect(unchanged?.defaultBranch).toBeFalsy();
    await migrate(handle, false);
  });

  it('同时保留分支修复、项目历史和全局归档裁剪，已删除的历史不会随重启复活', async () => {
    const handle = new FakeSplitHandle(), seed = base();
    const b = seed.branches.b;
    b.lastStopSource = 'user';
    b.buildQueue = { queuedAt: at, ahead: 1, active: 1, max: 1, serviceIds: ['api'] };
    seed.activityLogs!.p[0] = { ...seed.activityLogs!.p[0], type: 'stop', actor: 'system:webhook', branchId: 'b' };
    const archived = (branchId: string) => ({
      id: branchId, branchId, profileId: 'api', source: 'manual-stop' as const, capturedAt: '2000-01-01T00:00:00Z',
      sha256: 'test', byteLength: 2, lineCount: 1, masked: true, logs: 'ok',
    });
    seed.containerLogArchives = { orphan: [archived('orphan')], b: [archived('b')] };
    await persist(handle, seed);
    const after = await migrate(handle, true, seed.activityLogs!.p);
    expect(after.branches.b.lastStopSource).toBe('webhook');
    expect(after.branches.b.buildQueue).toBeUndefined();
    expect(after.projects?.every(p => p.dockerNetwork === 'cds-proj-' + p.id && p.identityHistory?.length === 1)).toBe(true);
    expect(after.containerLogArchives).toEqual({ b: [archived('b')] });
    await migrate(handle, false, seed.activityLogs!.p);
  });
});

it('清理待办登记和结清只更新全局文档，重启保留容器、网络、工作树和派生库的准确状态', async () => {
  const handle = new FakeSplitHandle(), backing = new MongoSplitStateBackingStore(handle);
  await backing.init();
  const state = new StateService('/unused/state.json', undefined, backing);
  state.load();
  const at = '2026-07-21T00:00:00.000Z';
  state.addProject({ id: 'repo', name: 'Repo', slug: 'repo', kind: 'git', createdAt: at, updatedAt: at });
  state.save(); await state.flush();
  const owner = { projectId: 'repo', requestedAt: at };
  const snapshot = {
    id: 'replica', profileId: 'api', memberId: '1', engine: 'mongo' as const,
    sourceDb: 'base', dbName: 'copy', infraContainer: 'store', clonedAt: at,
  };
  const saves = vi.spyOn(backing, 'save');
  try {
    state.addContainerTeardownTombstones([{ ...owner, containerName: 'old', removeVolumes: true }]);
    state.addNetworkTeardowns([{ projectId: 'repo', name: 'net' }]);
    state.addDeletedProjectWorktreeBucket('repo');
    state.addPendingReplicaDbDrop({ ...owner, snapshot });
    await state.flush();
    const pending = await coldState(handle);
    expect(pending.pendingContainerTeardowns).toEqual([{ ...owner, containerName: 'old', removeVolumes: true }]);
    expect(pending.pendingNetworkTeardowns).toEqual([{ projectId: 'repo', name: 'net' }]);
    expect(pending.deletedProjectWorktreeBuckets?.[0].projectId).toBe('repo');
    expect(pending.pendingReplicaDbDrops).toEqual([{ ...owner, snapshot }]);

    state.removeContainerTeardownTombstone('old');
    state.removeNetworkTeardown('net', 'repo');
    state.removeDeletedProjectWorktreeBucket('repo');
    state.removePendingReplicaDbDrop('copy', 'store');
    await state.flush();
    const cleared = await coldState(handle);
    expect(cleared.pendingContainerTeardowns ?? []).toEqual([]);
    expect(cleared.pendingNetworkTeardowns ?? []).toEqual([]);
    expect(cleared.deletedProjectWorktreeBuckets ?? []).toEqual([]);
    expect(cleared.pendingReplicaDbDrops ?? []).toEqual([]);
    expect(cleared.projects?.map(p => p.id)).toContain('repo');
    expect(saves.mock.calls.map(([, hints]) => hints)).toEqual(Array.from({ length: 8 }, () => [{ kind: 'global' }]));
  } finally { saves.mockRestore(); await backing.close(); }
});
