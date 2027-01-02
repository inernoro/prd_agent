import { createHash } from 'node:crypto';
import { BSON } from 'mongodb';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { MongoSplitStateBackingStore } from '../../../src/infra/state-store/mongo-split-store.js';
import { emptyState, FakeSplitHandle } from '../../helpers/split-mongo.js';
import { inspect, evaluate } from './schema.mjs';
import policy from './policy.json';
import legacy from './legacy.json';
import driverLegacy from './driver-legacy.json';

it('主干新增的缓冲区和备份指标满足每份采样记录的增量预算', () => {
  const contract = policy['Mongo.src/services/ops-history.ts#flush.1'];
  const extra = { buffers: Number.MAX_VALUE, backupTransfers: Number.MAX_VALUE };
  expect(Object.keys(extra)).toEqual(contract.budgetScope);
  expect(BSON.calculateObjectSize(extra) - BSON.calculateObjectSize({})).toBeLessThanOrEqual(contract.maxBytes);
});

// The legacy inventory is frozen at 6191c81f0. Add explicit reviewed policy
// entries, never regenerate this file from the PR head to make a check pass.
it('每项持久化模型变动都经过容量、保留周期和超限处置评审', async () => {
  const raw = readFileSync(new URL('./legacy.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  expect(createHash('sha256').update(raw).digest('hex')).toBe('4bf892708fd0e2eb6631d84f620855204bbf75e25a0229ab270a28bda0d92d8d');
  const access = readFileSync(new URL('./driver-legacy.json', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  expect(createHash('sha256').update(access).digest('hex')).toBe('56681c34a3dfb90a13f9eed1acd5a7dc77e32d5468e3bb5a9a579ea034319b60');
  const before = Object.fromEntries(Object.entries({ ...JSON.parse(raw), ...driverLegacy }).map(([key, shape]) => [key, { shape }]));
  const current = inspect(process.cwd());
  const verified = await verifyPagedHistory();
  const { issues, list } = evaluate(before, current, policy, verified);
  expect(issues, JSON.stringify(list)).toEqual([]);
  // 单凭声明不能把内联数组当作分片，也不能自行扩大页预算。
  const path = 'CdsState.acceptanceReports';
  expect(evaluate(before, current, policy).issues).toContainEqual(expect.objectContaining({ path }));
  const larger = { ...policy, [path]: { ...policy[path], maxBytes: policy[path].maxBytes + 1 } };
  expect(evaluate(before, current, larger, verified).issues).toContainEqual(expect.objectContaining({ path }));
}, 90_000);

async function verifyPagedHistory() {
  const handle = new FakeSplitHandle();
  const store = new MongoSplitStateBackingStore(handle);
  const cold = new MongoSplitStateBackingStore(handle);
  const reports = Array.from({ length: 600 }, (_, i) => ({
    id: String(i), title: '测试'.repeat(256), createdAt: 't', updatedAt: 't', sizeBytes: 1,
    format: 'html' as const, storage: 'object' as const, objectKey: i + '.html', hasVideo: i % 2 === 0,
  }));
  const tasks = Array.from({ length: 600 }, (_, i) => ({
    id: String(i), kind: 'project' as const, projectId: 'p', status: 'expired' as const, agentName: '设计助手',
    pollTokenHash: '0'.repeat(64), purpose: '验证'.repeat(120), createdAt: 't', decidedAt: 't', expiresAt: 't',
    ...(i % 2 ? { draftTask: { title: '草稿'.repeat(90), topicKey: 'task-' + i, boardId: 'BRD-' + i } }
      : { task: { label: '预览分支'.repeat(40), binding: '0'.repeat(64), validUntil: 12345678, target: {
        kind: 'table-read' as const, minutes: 15 as const, branchId: 'b'.repeat(160), resourceId: 'infra:' + 'r'.repeat(154),
        database: 'd'.repeat(160), table: 'dbo.' + 'a'.repeat(128),
      } } }),
  }));
  // Only device metadata can leave the legacy rows. Exercise a multi-page
  // projection with all three sources and an unconfirmed, one-time delivery.
  const accessRequests = Array.from({ length: 1800 }, (_, i) => ({
    id: 'access-' + i, projectId: 'p', status: 'approved' as const, purpose: '测试', agentName: 'agent',
    createdAt: 't', issuedKeyPlaintext: 'private-canary', pollTokenHash: 'private-canary',
    deviceLabel: '设备'.repeat(24), sourceCredentialId: 'user-' + i,
  }));
  const userCredentials = [{ id: 'user-0', principalId: 'human:first', projectIds: ['p'], hash: 'private-canary',
    createdAt: 't', expiresAt: 't', memberScoped: true as const, projectCollaboration: true as const }];
  const identityConnections = [{ id: 'connection', agentName: 'agent', deviceLabel: '设备', repository: 'repo',
    status: 'approved' as const, pollTokenHash: 'private-canary', createdAt: 't', expiresAt: 't',
    envelope: { ciphertext: 'private-canary', iv: 'x', tag: 'x' }, projectCollaboration: true as const,
    extendDevice: { credentialId: 'user-0', keyId: 'k' } }, {
      id: 'pinned', agentName: 'agent', repository: 'repo', projectHint: 'project-id', requireProjectId: true as const,
      status: 'pending' as const, pollTokenHash: 'private-canary', createdAt: 't', expiresAt: 't',
    }];
  try {
    await store.init();
    store.save({ ...emptyState(), acceptanceReports: reports, taskAccessRequests: tasks,
      accessRequests, userCredentials, identityConnections });
    await store.flush();
    const raw = handle.global.docs.get('global')!.state;
    const refs = (raw as { historyV1: Record<string, string> }).historyV1;
    expect(raw.accessRequests![0]).not.toHaveProperty('deviceLabel');
    expect(raw.accessRequests![0]).not.toHaveProperty('sourceCredentialId');
    expect(raw.accessRequests![0]).toHaveProperty('issuedKeyPlaintext', 'private-canary');
    expect(raw.identityConnections![0]).not.toHaveProperty('extendDevice');
    expect(raw.identityConnections![1]).not.toHaveProperty('requireProjectId');
    expect(raw.userCredentials![0]).not.toHaveProperty('projectCollaboration');
    for (const page of handle.history.docs.values()) expect(page.body).not.toContain('private-canary');
    for (const key of ['acceptanceReports', 'taskAccessRequests', 'deviceBindings'] as const) {
      expect(raw).not.toHaveProperty(key);
      const root = handle.history.docs.get(refs[key])!;
      expect(root.kind).toBe('index');
      expect(JSON.parse(root.body).length).toBeGreaterThan(1);
      for (const page of handle.history.docs.values())
        expect(BSON.calculateObjectSize(page)).toBeLessThanOrEqual(policy[`CdsState.${key}`].maxBytes);
    }
    await cold.init();
    expect(cold.load()!.acceptanceReports).toStrictEqual(reports);
    expect(cold.load()!.taskAccessRequests).toStrictEqual(tasks);
    expect(cold.load()!.accessRequests).toStrictEqual(accessRequests);
    expect(cold.load()!.userCredentials).toStrictEqual(userCredentials);
    expect(cold.load()!.identityConnections).toStrictEqual(identityConnections);
    expect(cold.load()).not.toHaveProperty('deviceBindings');
    return new Set(['CdsState.acceptanceReports', 'CdsState.taskAccessRequests', 'CdsState.deviceBindings']);
  } finally {
    await cold.close();
    await store.close();
  }
}

it('检查穿透别名和已有嵌套对象，缺任何声明或将历史装进配置都不能通过', () => {
  const types = resolve('src/types.ts');
  const mongo = resolve('src/infra/state-store/mongo-split-store.ts');
  const driver = resolve('src/infra/state-store/mongo-split-handle.ts');
  const speed = resolve('src/services/speed-store.ts');
  const fields = inspect(process.cwd(), {
    [speed]: readFileSync(speed, 'utf8').replace('interface SpeedDoc extends SpeedStat {', 'interface SpeedDoc extends SpeedStat { extraHistory?: string[];'),
    [driver]: readFileSync(driver, 'utf8').replace('interface ProjectDoc {', 'interface ProjectDoc { recent?: string[];'),
    [resolve('src/new-store.ts')]: "db.collection<{ _id:string, trail: string[] }>('new_history')",
    [mongo]: readFileSync(mongo, 'utf8')
      .replace('interface ISplitMongoHandle {', 'interface ISplitMongoHandle { audits?(): ISplitMongoCollection<{_id:string, trail:string[]}>;')
      .replace('releaseRunOverflow?: ReleaseRunOverflow;', 'releaseRunOverflow?: ReleaseRunOverflow; addedHistory?: string[];'),
    [types]: readFileSync(types, 'utf8') + `
      type Trail = ReadonlyArray<{ when: number }>;
      export interface ServiceState { addedHistory?: Trail }
      export interface Project { exampleLink?: string; unbounded?: Record<string, number> }
    `,
  });
  const check = (path: string, overrides = {}) => {
    const field = fields[path];
    expect(field).toBeDefined();
    const entry = { shape: field.shape, owner: 'test', growth: 'current', location: 'document',
      maxBytes: 128, retentionDays: 'while-current', overflow: 'external-reference', evidence: 'fixed id', ...overrides };
    return evaluate({}, { [path]: field }, { [path]: entry }).issues;
  };
  expect(check('Project.exampleLink')).toEqual([]);
  expect(fields['ISplitMongoHandle.audits'].flags).toContain('list');
  expect(fields['Mongo.src/new-store.ts#module.1']).toBeDefined();
  const actualProject = 'Mongo.src/infra/state-store/mongo-split-handle.ts#connect.2';
  expect(fields[actualProject].shape).not.toBe(driverLegacy[actualProject]);
  const speedModel = 'Mongo.src/services/speed-store.ts#col.1';
  expect(fields[speedModel].shape).not.toBe(driverLegacy[speedModel]);
  const unchanged = 'Mongo.src/services/http-log-store.ts#init.1';
  expect(fields[unchanged].shape).toBe(driverLegacy[unchanged]);
  for (const key of ['maxBytes', 'retentionDays', 'overflow', 'owner', 'evidence', 'shape']) {
    expect(check('Project.exampleLink', { [key]: undefined })).not.toEqual([]);
  }
  expect(check('Project.unbounded')).not.toEqual([]);
  expect(check('BranchEntry.services')).not.toEqual([]);
  expect(fields['BranchEntry.services'].shape).not.toBe(legacy['BranchEntry.services']);
  expect(fields['GlobalRest.addedHistory'].flags).toContain('list');
  expect(check('GlobalRest.addedHistory')).not.toEqual([]);
}, 90_000);
