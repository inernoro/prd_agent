/** Run with pnpm exec tsx scripts/storage-boundaries-drill.ts.
 * A fresh local container only. No CDS credentials, addresses or live state. */
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { MongoClient } from 'mongodb';
import { RealMongoSplitHandle } from '../src/infra/state-store/mongo-split-handle.js';
import { MongoSplitStateBackingStore } from '../src/infra/state-store/mongo-split-store.js';
import { StateService } from '../src/services/state.js';
import { DeploymentRunService } from '../src/services/deployment-run.js';
import type { CdsState, Project } from '../src/types.js';

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const container = docker('run', '--detach', '--rm', '--pull', 'never', '--publish', '127.0.0.1::27017',
  '--tmpfs', '/data/db:rw,size=768m', '--tmpfs', '/data/configdb:rw,size=32m',
  'mongo:8.0', '--bind_ip_all', '--wiredTigerCacheSizeGB', '0.25', '--quiet');
try {
  const address = docker('port', container, '27017/tcp');
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  const uri = 'mongodb://' + address + '/?directConnection=true';
  const databaseName = 'storage_drill';
  const client = new MongoClient(uri);
  const handle = new RealMongoSplitHandle({ uri, databaseName, connectTimeoutMs: 20_000 });
  const store = new MongoSplitStateBackingStore(handle);
  const reopened = new MongoSplitStateBackingStore(handle);
  const last = new MongoSplitStateBackingStore(handle);
  try {
    await store.init();
    const at = new Date().toISOString();
    const projects = ['a', 'b', 'c'].map(id => ({ id, slug: id, name: id, kind: 'git', createdAt: at, updatedAt: at } as Project));
    const initial: CdsState = { projects, branches: {}, customEnv: { _global: {} }, buildProfiles: [],
      nextPortIndex: 0, defaultBranch: null, logs: {}, routingRules: [], infraServices: [], previewMode: 'multi' };
    for (const p of projects) initial.branches[p.id] = { id: p.id, branch: 'main', worktreePath: '/unused',
      createdAt: at, projectId: p.id, services: {}, status: 'idle' };
    store.save(initial);
    await store.flush();
    const addresses = (n: number) => Array.from({ length: n }, (_, i) => ({
      id: String(i), at, action: 'save', before: { addresses: Array.from({ length: 100 }, (_, j) => ({
        branchId: 'branch-' + j, url: 'https://fixture.invalid/' + i + '/' + 'a'.repeat(180),
      })) },
    }));
    const sizes: number[] = [];
    for (const count of [8, 80, 800]) {
      Object.assign(projects[0], { previewAddressAudit: addresses(count), name: 'change-' + count });
      store.save(initial, [{ kind: 'projects', id: 'a' }]);
      await store.flush('a');
      sizes.push((await handle.capacityPage('projects', undefined, 1))[0].bytes);
    }
    assert.ok(Math.max(...sizes) < 4096);
    const db = client.db(databaseName);
    const state = new StateService('/tmp/unused-cds-storage-drill.json', undefined, store);
    state.load();
    state.setCustomEnv({ ORIGINAL: 'yes' });
    const snapshot = state.createConfigSnapshot({ trigger: 'manual', label: 'rollback' });
    state.setCustomEnv({ UPDATED: 'yes' });
    state.save([{ kind: 'global' }]);
    await state.flush();
    const project = state.getProject('a')!;
    const original = project.name;
    project.name = 'x'.repeat(17 * 1024 ** 2);
    state.save([{ kind: 'projects', id: 'a' }]);
    await assert.rejects(state.flush(), /larger than|too large|exceeds|size/i);
    const runs = new DeploymentRunService(state);
    const ids: string[] = [];
    for (const id of ['b', 'c']) {
      const run = await runs.begin({ projectId: id, branchId: id, trigger: 'manual' });
      ids.push(run.id);
      await state.flush(id);
    }
    await assert.rejects(state.flush());
    await reopened.init();
    for (const id of ids) assert.ok(reopened.load()!.deploymentRuns![id]);
    assert.equal(reopened.load()!.projects!.find(p => p.id === 'a')?.previewAddressAudit?.length, 800);
    project.name = original;
    state.save([{ kind: 'projects', id: 'a' }]);
    await state.flush();
    await last.init();
    const restored = new StateService('/tmp/unused-cds-storage-drill.json', undefined, last);
    restored.load();
    restored.rollbackToConfigSnapshot(snapshot.id);
    await restored.flush();
    assert.equal(restored.getCustomEnv().ORIGINAL, 'yes');
    const parts = await db.collection('cds_state_history').aggregate([
      { $group: { _id: null, max: { $max: { $bsonSize: '$$ROOT' } } } },
    ]).next();
    assert.ok(parts && parts.max < 1024 ** 2);
    console.log(JSON.stringify({ projectBytes: sizes, maxPartBytes: parts.max, independentReceipts: ids.length,
      addresses: 800, rollback: 'passed' }));
  } finally {
    await client.close();
    await handle.close();
  }
} finally { docker('stop', '--time', '5', container); }
