/**
 * Tests for the P4 Part 18 (D.3) storage-mode router. Uses the
 * FakeMongoHandle + MockShellExecutor pattern the other route tests
 * use so no real mongo connection is required.
 *
 * These tests do NOT exercise the real RealMongoHandle connect path
 * — that's covered end-to-end by the D.2 startup flow via manual QA.
 * What we DO cover here is:
 *
 *   - GET /api/storage-mode surfaces the current backing store kind
 *     + (when mongo) the health probe result
 *   - The router only gets installed when storageModeContext is
 *     passed (otherwise server.ts skips the use() call)
 *   - POST /test-mongo returns 400 on missing URI
 *   - POST /switch-to-mongo can migrate legacy mongo to mongo-split
 *   - POST /switch-to-json returns 409 when already on json
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createStorageModeRouter, type StorageModeContext } from '../../src/routes/storage-mode.js';
import { StateService } from '../../src/services/state.js';
import { MongoStateBackingStore } from '../../src/infra/state-store/mongo-backing-store.js';
import type { IMongoHandle, IMongoCollection } from '../../src/infra/state-store/mongo-backing-store.js';
import type { ISplitMongoCollection, ISplitMongoHandle } from '../../src/infra/state-store/mongo-split-store.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
// ── Mongo fake (copied from mongo-backing-store.test.ts) ────────────
class FakeCollection implements IMongoCollection {
  docs = new Map<string, any>();
  async findOne(filter: { _id: string }) {
    const d = this.docs.get(filter._id);
    return d ? { _id: d._id, state: d.state } : null;
  }
  async replaceOne(filter: { _id: string }, doc: any) {
    this.docs.set(filter._id, doc);
  }
  async countDocuments(filter?: Record<string, unknown>) {
    if (!filter || Object.keys(filter).length === 0) return this.docs.size;
    const id = (filter as any)._id;
    return id !== undefined && this.docs.has(String(id)) ? 1 : 0;
  }
}
class FakeHandle implements IMongoHandle {
  public readonly collection = new FakeCollection();
  public readonly fragments = new FakeCollection();
  public readonly logRecords = new FakeCollection();
  public pingResult = true;
  async connect() { /* */ }
  stateCollection() { return this.collection; }
  stateFragmentCollection() { return this.fragments; }
  stateLogRecordCollection() { return this.logRecords; }
  async close() { /* */ }
  async ping() { return this.pingResult; }
}

class FakeSplitCollection<TDoc extends { _id: string }> implements ISplitMongoCollection<TDoc> {
  docs = new Map<string, TDoc>();
  async findOne(filter: { _id: string }): Promise<TDoc | null> {
    return this.docs.get(filter._id) || null;
  }
  find(): { toArray(): Promise<TDoc[]> } {
    return { toArray: async () => [...this.docs.values()] };
  }
  async replaceOne(filter: { _id: string }, doc: TDoc): Promise<void> {
    this.docs.set(filter._id, doc);
  }
  async deleteOne(filter: { _id: string }): Promise<void> {
    this.docs.delete(filter._id);
  }
  async bulkWrite(operations: Array<unknown>): Promise<void> {
    for (const op of operations as Array<any>) {
      if (op.replaceOne) this.docs.set(op.replaceOne.filter._id, op.replaceOne.replacement);
      if (op.deleteOne) this.docs.delete(op.deleteOne.filter._id);
    }
  }
  async countDocuments(): Promise<number> {
    return this.docs.size;
  }
}

class FakeSplitHandle implements ISplitMongoHandle {
  global = new FakeSplitCollection<{ _id: string; state: Omit<any, 'projects' | 'branches'>; updatedAt: string }>();
  projects = new FakeSplitCollection<{ _id: string; doc: any; updatedAt: string }>();
  branches = new FakeSplitCollection<{ _id: string; projectId: string; doc: any; updatedAt: string }>();
  deploymentRuns = new FakeSplitCollection<{ _id: string; projectId: string; branchId: string; doc: any; updatedAt: string }>();
  deploymentVersions = new FakeSplitCollection<{ _id: string; projectId: string; doc: any; updatedAt: string }>();
  selfUpdateHistory = new FakeSplitCollection<{ _id: string; ts: string; doc: any; updatedAt: string }>();
  webhookDeliveries = new FakeSplitCollection<{ _id: string; receivedAt: string; doc: any; updatedAt: string }>();
  activityLogs = new FakeSplitCollection<{ _id: string; projectId: string; at: string; doc: any; updatedAt: string }>();
  acceptanceTasks = new FakeSplitCollection<{ _id: string; projectId: string; doc: any; updatedAt: string }>();
  closed = false;
  async connect(): Promise<void> {}
  globalCollection() { return this.global; }
  projectsCollection() { return this.projects; }
  branchesCollection() { return this.branches; }
  deploymentRunsCollection() { return this.deploymentRuns; }
  deploymentVersionsCollection() { return this.deploymentVersions; }
  selfUpdateHistoryCollection() { return this.selfUpdateHistory; }
  webhookDeliveriesCollection() { return this.webhookDeliveries; }
  activityLogsCollection() { return this.activityLogs; }
  acceptanceTasksCollection() { return this.acceptanceTasks; }
  async close(): Promise<void> { this.closed = true; }
  async ping(): Promise<boolean> { return true; }
}

async function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c: Buffer) => (raw += c.toString()));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode!, body: raw });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Storage-mode router (P4 Part 18 D.3)', () => {
  let tmpDir: string;
  let stateFile: string;
  let stateService: StateService;
  let context: StorageModeContext;
  let server: http.Server;
  let splitHandle: FakeSplitHandle;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-storage-mode-test-'));
    stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile, tmpDir);
    stateService.load();

    context = {
      resolvedMode: 'json',
      mongoHandle: null,
      mongoUri: null,
      mongoDb: null,
    };
    splitHandle = new FakeSplitHandle();

    const app = express();
    app.use(express.json());
    app.use('/api', createStorageModeRouter({
      stateService,
      stateFile,
      repoRoot: tmpDir,
      context,
      createMongoSplitHandle: () => splitHandle,
    }));
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe('GET /api/storage-mode', () => {
    it('returns the json backing store kind by default', async () => {
      const res = await request(server, 'GET', '/api/storage-mode');
      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('json');
      expect(res.body.kind).toBe('json');
      expect(res.body.mongoUri).toBeNull();
    });

    it('surfaces the mongo backing store kind + health when in mongo mode', async () => {
      // Swap in a mongo store backed by the fake handle
      const handle = new FakeHandle();
      const store = new MongoStateBackingStore(handle);
      await store.init();
      stateService.setBackingStore(store);
      context.resolvedMode = 'mongo';
      context.mongoHandle = handle;
      context.mongoUri = 'mongodb://admin:secret@localhost:27017';
      context.mongoDb = 'cds_state_db';

      const res = await request(server, 'GET', '/api/storage-mode');
      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('mongo');
      expect(res.body.kind).toBe('mongo');
      expect(res.body.mongoHealthy).toBe(true);
      // URI is masked so secrets don't leak
      expect(res.body.mongoUri).toBe('mongodb://***:***@localhost:27017');
      expect(res.body.mongoDb).toBe('cds_state_db');
    });

    it('reports mongoHealthy=false when the handle pings false', async () => {
      const handle = new FakeHandle();
      handle.pingResult = false;
      const store = new MongoStateBackingStore(handle);
      await store.init();
      stateService.setBackingStore(store);
      context.resolvedMode = 'mongo';
      context.mongoHandle = handle;

      const res = await request(server, 'GET', '/api/storage-mode');
      expect(res.body.mongoHealthy).toBe(false);
    });
  });

  describe('POST /api/storage-mode/test-mongo', () => {
    it('returns 400 when URI is missing', async () => {
      const res = await request(server, 'POST', '/api/storage-mode/test-mongo', {});
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
    });

    // The happy-path test-mongo call would hit a real mongo — we
    // don't cover it here. It's exercised by the D.2 startup flow
    // via manual QA against a real mongo container.
  });

  describe('POST /api/storage-mode/switch-to-mongo', () => {
    it('returns 409 when already on mongo-split', async () => {
      context.resolvedMode = 'mongo-split';
      const res = await request(server, 'POST', '/api/storage-mode/switch-to-mongo', {
        uri: 'mongodb://x:27017',
      });
      expect(res.status).toBe(409);
      expect(res.body.ok).toBe(false);
    });

    it('returns 400 when URI is missing', async () => {
      const res = await request(server, 'POST', '/api/storage-mode/switch-to-mongo', {});
      expect(res.status).toBe(400);
    });

    it('串行切换存储，仅在成功切换时重绑或停止容量监测', async () => {
      const changed = context.onStorageChanged = vi.fn();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const connect = vi.spyOn(splitHandle, 'connect').mockImplementationOnce(() => gate);
      const switchToMongo = () => request(server, 'POST', '/api/storage-mode/switch-to-mongo', { uri: 'mongodb://x:27017' });
      const first = switchToMongo();
      try {
        await vi.waitFor(() => expect(connect).toHaveBeenCalled());
        expect((await switchToMongo()).status).toBe(409);
        expect(changed).not.toHaveBeenCalled();
      } finally { release(); }
      expect((await first).status).toBe(200);
      expect(changed).toHaveBeenCalledWith(stateService.getBackingStore());
      expect((await request(server, 'POST', '/api/storage-mode/switch-to-json')).status).toBe(200);
      expect(changed).toHaveBeenLastCalledWith();
    });

    it('migrates legacy mongo mode to mongo-split using the current in-memory state', async () => {
      const oldHandle = new FakeHandle();
      const oldStore = new MongoStateBackingStore(oldHandle);
      await oldStore.init();
      stateService.setBackingStore(oldStore);
      stateService.setCustomEnv({ KEY: 'from-legacy-mongo' });
      context.resolvedMode = 'mongo';
      context.mongoHandle = oldHandle;
      context.mongoUri = 'mongodb://x:27017';
      context.mongoDb = 'cds_state_db';

      const res = await request(server, 'POST', '/api/storage-mode/switch-to-mongo', {
        uri: 'mongodb://x:27017',
        databaseName: 'cds_state_db',
      });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.kind).toBe('mongo-split');
      expect(context.resolvedMode).toBe('mongo-split');
      expect(stateService.getBackingStore().kind).toBe('mongo-split');
      expect(splitHandle.global.docs.get('global')?.state.customEnv._global.KEY).toBe('from-legacy-mongo');
    });
  });

  describe('POST /api/storage-mode/switch-to-json', () => {
    it('returns 409 when already on json', async () => {
      const res = await request(server, 'POST', '/api/storage-mode/switch-to-json');
      expect(res.status).toBe(409);
      expect(res.body.ok).toBe(false);
    });

    it('succeeds from mongo mode, writes state.json, and updates context', async () => {
      // Set up mongo mode using the fake handle
      const handle = new FakeHandle();
      const store = new MongoStateBackingStore(handle);
      await store.init();
      // Mutate state so we have something to write back to json
      stateService.setCustomEnv({ KEY: 'from-mongo' });
      store.save(stateService.getState());
      await store.flush();
      stateService.setBackingStore(store);
      context.resolvedMode = 'mongo';
      context.mongoHandle = handle;
      context.mongoUri = 'mongodb://x:27017';
      context.mongoDb = 'cds_state_db';

      // state.json will be created/updated by the switch-to-json path
      // regardless of whether it already existed. We only care that
      // the post-switch contents match the in-memory state.
      const res = await request(server, 'POST', '/api/storage-mode/switch-to-json');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.kind).toBe('json');

      // state.json now exists with the in-memory state
      expect(fs.existsSync(stateFile)).toBe(true);
      const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
      // 2026-04-18: customEnv is a scoped store now — { _global, <projectId> }.
      // setCustomEnv with no scope defaults to _global.
      expect(persisted.customEnv._global.KEY).toBe('from-mongo');

      // Context flipped
      expect(context.resolvedMode).toBe('json');
      expect(context.mongoHandle).toBeNull();
      expect(context.mongoUri).toBeNull();

      // StateService now uses a JsonStateBackingStore
      expect(stateService.getBackingStore().kind).toBe('json');
    });
  });
});
