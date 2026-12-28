import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StateService } from '../../src/services/state.js';
import { ExecutorRegistry } from '../../src/scheduler/executor-registry.js';
import type { ExecutorNode } from '../../src/types.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
/**
 * Tests for ExecutorRegistry — cluster bootstrap additions focus on:
 *   - role defaulting ('remote' vs 'embedded')
 *   - registerEmbeddedMaster() used by standalone → scheduler upgrade
 *   - getTotalCapacity() feeding GET /api/executors/capacity
 *
 * Strategy: use the real StateService backed by a tmpfile, same pattern
 * as dispatcher.test.ts — it's cheap and exercises the persistence path.
 */

describe('ExecutorRegistry', () => {
  let tmpDir: string;
  let stateFile: string;
  let stateService: StateService;
  let registry: ExecutorRegistry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-registry-test-'));
    stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile);
    stateService.load();
    registry = new ExecutorRegistry(stateService);
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    registry.stopHealthChecks();
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // ── register() ──

  it('旧远端心跳不能覆盖已撤销或更新代次，但宿主真实容量仍计入', () => {
    registry.register({ id: 'exec-a', host: '127.0.0.1', port: 9901, capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 2 } });
    const owner = { projectId: 'default', branchId: 'owned', executorId: 'exec-a', deploymentRunId: 'run-new',
      operationId: 'op-new', operationGeneration: 2, revoked: false };
    const entry = { id: 'owned', projectId: 'default', branch: 'feature/owned', worktreePath: '', createdAt: new Date().toISOString(),
      status: 'building' as const, services: {}, executorId: 'exec-a', remoteDeployment: owner };
    stateService.addBranch(entry);
    const before = JSON.stringify(entry);
    registry.heartbeat('exec-a', { load: { memoryUsedMB: 512, cpuPercent: 10 }, branches: {
      owned: { status: 'running', services: { old: { status: 'running' } },
        remoteDeployment: { ...owner, operationId: 'op-old', operationGeneration: 1, deploymentRunId: 'run-old' } } as any,
    } });
    expect(JSON.stringify(entry)).toBe(before);
    expect(stateService.getExecutor('exec-a')?.runningContainers).toBe(1);
  });

  describe('register()', () => {
    it('creates a new executor with role="remote" by default', () => {
      const node = registry.register({
        id: 'exec-a',
        host: 'exec-a.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 2 },
      });

      expect(node.id).toBe('exec-a');
      expect(node.role).toBe('remote');
      expect(node.status).toBe('online');
      expect(node.labels).toEqual([]);
      expect(node.branches).toEqual([]);
      // Persisted to state
      expect(stateService.getExecutor('exec-a')?.role).toBe('remote');
    });

    it('honors an explicit role="embedded"', () => {
      const node = registry.register({
        id: 'embedded-self',
        host: '127.0.0.1',
        port: 9000,
        capacity: { maxBranches: 8, memoryMB: 16384, cpuCores: 8 },
        role: 'embedded',
      });

      expect(node.role).toBe('embedded');
    });

    it('preserves existing load, branches, registeredAt, and role on re-register', () => {
      // Seed an existing executor via StateService so we simulate a "restart"
      const original: ExecutorNode = {
        id: 'exec-a',
        host: 'old.local',
        port: 9900,
        status: 'online',
        capacity: { maxBranches: 2, memoryMB: 2048, cpuCores: 2 },
        load: { memoryUsedMB: 512, cpuPercent: 42 },
        labels: ['prev'],
        branches: ['branch-1', 'branch-2'],
        lastHeartbeat: '2026-01-01T00:00:00Z',
        registeredAt: '2025-12-01T00:00:00Z',
        role: 'embedded',
      };
      stateService.setExecutor(original);

      const updated = registry.register({
        id: 'exec-a',
        host: 'new.local',
        port: 9901,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });

      expect(updated.load).toEqual({ memoryUsedMB: 512, cpuPercent: 42 });
      expect(updated.branches).toEqual(['branch-1', 'branch-2']);
      expect(updated.registeredAt).toBe('2025-12-01T00:00:00Z');
      // No explicit role on re-register → keep prior 'embedded'
      expect(updated.role).toBe('embedded');
      // But new host/port/capacity must have been applied
      expect(updated.host).toBe('new.local');
      expect(updated.port).toBe(9901);
      expect(updated.capacity.maxBranches).toBe(4);
    });

    it('refuses to downgrade an embedded node to remote, even with explicit role (regression: #10)', () => {
      // Master self-registered as embedded
      registry.registerEmbeddedMaster(9000, 'master-host');
      expect(stateService.getExecutor('master-master-host')?.role).toBe('embedded');

      // A subsequent register call with the SAME id but role='remote' must
      // not be able to downgrade the embedded entry. This protects the
      // embedded deploy path from being silently disabled by a buggy or
      // malicious remote that claims the master's id.
      const result = registry.register({
        id: 'master-master-host',
        host: 'attacker.local',
        port: 9999,
        capacity: { maxBranches: 0, memoryMB: 0, cpuCores: 0 },
        role: 'remote',
      });

      expect(result.role).toBe('embedded');
      expect(stateService.getExecutor('master-master-host')?.role).toBe('embedded');
    });
  });

  // ── registerEmbeddedMaster() ──

  describe('registerEmbeddedMaster()', () => {
    it('creates a node with role="embedded" and labels ["embedded", "master"]', () => {
      const node = registry.registerEmbeddedMaster(9000, 'test-host');

      expect(node.role).toBe('embedded');
      expect(node.labels).toEqual(['embedded', 'master']);
      expect(node.id).toBe('master-test-host');
      // Always loopback inside the master itself
      expect(node.host).toBe('127.0.0.1');
      expect(node.port).toBe(9000);
      // Capacity heuristic uses real os.* values → just assert sanity
      expect(node.capacity.maxBranches).toBeGreaterThanOrEqual(2);
      expect(node.capacity.memoryMB).toBeGreaterThan(0);
      expect(node.capacity.cpuCores).toBeGreaterThanOrEqual(1);
    });

    it('is idempotent — calling twice leaves a single master node', () => {
      registry.registerEmbeddedMaster(9000, 'test-host');
      registry.registerEmbeddedMaster(9000, 'test-host');

      const all = registry.getAll();
      const masters = all.filter(n => n.id === 'master-test-host');
      expect(masters).toHaveLength(1);
      expect(masters[0].role).toBe('embedded');
    });
  });

  // ── getTotalCapacity() ──

  describe('getTotalCapacity()', () => {
    it('returns zeros cleanly when no executors exist', () => {
      const cap = registry.getTotalCapacity();

      expect(cap.online).toBe(0);
      expect(cap.offline).toBe(0);
      expect(cap.total).toEqual({ maxBranches: 0, memoryMB: 0, cpuCores: 0 });
      expect(cap.used).toEqual({ branches: 0, memoryMB: 0, cpuPercent: 0 });
      expect(cap.freePercent).toBe(0);
      expect(cap.nodes).toEqual([]);
    });

    it('sums maxBranches, memoryMB, and cpuCores across online executors', () => {
      registry.register({
        id: 'a',
        host: 'a.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      registry.register({
        id: 'b',
        host: 'b.local',
        port: 9900,
        capacity: { maxBranches: 8, memoryMB: 8192, cpuCores: 8 },
      });

      const cap = registry.getTotalCapacity();

      expect(cap.online).toBe(2);
      expect(cap.offline).toBe(0);
      expect(cap.total).toEqual({ maxBranches: 12, memoryMB: 12288, cpuCores: 12 });
      expect(cap.nodes).toHaveLength(2);
    });

    it('excludes offline executors from totals (but still reports them under offline count)', () => {
      // Register two, then force one offline through the state layer.
      registry.register({
        id: 'online-1',
        host: 'a.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      registry.register({
        id: 'offline-1',
        host: 'b.local',
        port: 9900,
        capacity: { maxBranches: 8, memoryMB: 8192, cpuCores: 8 },
      });
      const offlineNode = stateService.getExecutor('offline-1')!;
      offlineNode.status = 'offline';
      stateService.setExecutor(offlineNode);

      const cap = registry.getTotalCapacity();

      expect(cap.online).toBe(1);
      expect(cap.offline).toBe(1);
      // Only the online node's capacity is summed into total
      expect(cap.total).toEqual({ maxBranches: 4, memoryMB: 4096, cpuCores: 4 });
      // Both appear in the nodes list (so dashboard can render offline state)
      expect(cap.nodes).toHaveLength(2);
    });

    it('computes freePercent from memory-free and cpu-free averaged', () => {
      // One executor at 50% mem, 50% cpu → freePercent should be ≈50
      registry.register({
        id: 'a',
        host: 'a.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 1000, cpuCores: 4 },
      });
      registry.heartbeat('a', {
        load: { memoryUsedMB: 500, cpuPercent: 50 },
        branches: {},
      });

      const cap = registry.getTotalCapacity();

      // memFree = 100 - 50 = 50 ; cpuFree = 100 - 50 = 50 ; avg = 50
      expect(cap.freePercent).toBe(50);
      expect(cap.used.memoryMB).toBe(500);
      expect(cap.used.cpuPercent).toBe(50);
    });

    it('counts running CONTAINERS (not branches) across online executors', () => {
      // Regression for user feedback "单位分支是有问题的，有些分支可能有10个容器".
      // A branch can have 1..N services (containers), so the old
      // branches.length approach understated real load. The aggregation
      // now walks each branch's services map and counts entries with
      // status=running as containers.
      registry.register({
        id: 'a',
        host: 'a.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      // Branch 1 has 3 services (2 running, 1 stopped)
      // Branch 2 has 1 service (running)
      // Total containers = 3 running
      registry.heartbeat('a', {
        load: { memoryUsedMB: 0, cpuPercent: 0 },
        branches: {
          'branch-1': {
            status: 'running',
            services: {
              api: { status: 'running' },
              admin: { status: 'running' },
              worker: { status: 'stopped' },
            },
          },
          'branch-2': {
            status: 'running',
            services: {
              api: { status: 'running' },
            },
          },
        },
      });

      const cap = registry.getTotalCapacity();
      // 2 + 1 = 3 running containers total
      expect(cap.used.branches).toBe(3);
    });
  });

  // ── heartbeat() ──

  describe('heartbeat()', () => {
    it('心跳不能变更本机或其他执行器的现有归属', () => {
      registry.register({ id:'worker',host:'worker.local',port:9900,capacity:{maxBranches:3,memoryMB:4096,cpuCores:2} });
      for (const [id, executorId] of [['local',undefined],['other','worker-two'],['old','embedded']] as const) {
        stateService.addBranch({ id,branch:id,projectId:'default',worktreePath:'',services:{},executorId,
          status:'idle',createdAt:new Date().toISOString() });
        expect(registry.heartbeat('worker',{ load:{memoryUsedMB:1,cpuPercent:1},
          branches:{ [id]:{status:'running',services:{}} } })).toBe(true);
        expect(stateService.getBranch(id)?.status).toBe('idle');
        expect(stateService.getBranch(id)?.executorId).toBe(executorId);
        expect(stateService.getExecutor('worker')?.branches).toEqual([]);
      }
    });

    it('updates load, branches, and marks executor online', () => {
      registry.register({
        id: 'a',
        host: 'a.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });

      // Force offline to prove heartbeat flips it back
      const n = stateService.getExecutor('a')!;
      n.status = 'offline';
      stateService.setExecutor(n);

      const ok = registry.heartbeat('a', {
        load: { memoryUsedMB: 1024, cpuPercent: 30 },
        branches: { 'branch-x': { status: 'running', services: {} } },
      });

      expect(ok).toBe(true);
      const after = stateService.getExecutor('a')!;
      expect(after.status).toBe('online');
      expect(after.load).toEqual({ memoryUsedMB: 1024, cpuPercent: 30 });
      expect(after.branches).toEqual(['branch-x']);
    });

    it('returns false when the executor does not exist', () => {
      const ok = registry.heartbeat('does-not-exist', {
        load: { memoryUsedMB: 0, cpuPercent: 0 },
        branches: {},
      });
      expect(ok).toBe(false);
    });

    // 2026-05-14 Codex review P2：心跳整体替换 services 不能抹掉协调端
    // proxyDeployToExecutor 写的 deployedMode 真相戳（执行器不上报该字段）。
    it('preserves deployedMode across heartbeat when executor omits it', () => {
      registry.register({
        id: 'a',
        host: 'a.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      const legacy = stateService.getLegacyProject();
      stateService.addBranch({
        id: 'branch-x',
        projectId: legacy?.id ?? 'default',
        branch: 'branch-x',
        worktreePath: '',
        status: 'running',
        executorId: 'a',
        createdAt: new Date().toISOString(),
        services: {
          web: {
            profileId: 'web',
            containerName: 'c-web',
            hostPort: 30000,
            status: 'running',
            deployedMode: 'prod', // proxy 写的真相戳
          },
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      // 执行器心跳：services 带 status 但不带 deployedMode
      registry.heartbeat('a', {
        load: { memoryUsedMB: 100, cpuPercent: 10 },
        branches: {
          'branch-x': {
            status: 'running',
            services: { web: { profileId: 'web', containerName: 'c-web', hostPort: 30000, status: 'running' } },
          },
        },
      });

      const after = stateService.getBranch('branch-x');
      expect(after?.services.web?.deployedMode).toBe('prod');
    });

    it('lets executor-reported deployedMode win when present', () => {
      registry.register({
        id: 'a', host: 'a.local', port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      const legacy = stateService.getLegacyProject();
      stateService.addBranch({
        id: 'branch-y',
        projectId: legacy?.id ?? 'default',
        branch: 'branch-y',
        worktreePath: '',
        status: 'running',
        executorId: 'a',
        createdAt: new Date().toISOString(),
        services: {
          web: { profileId: 'web', containerName: 'c-web', hostPort: 30000, status: 'running', deployedMode: 'dev' },
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      registry.heartbeat('a', {
        load: { memoryUsedMB: 100, cpuPercent: 10 },
        branches: {
          'branch-y': {
            status: 'running',
            services: { web: { profileId: 'web', containerName: 'c-web', hostPort: 30000, status: 'running', deployedMode: 'prod' } },
          },
        },
      });

      expect(stateService.getBranch('branch-y')?.services.web?.deployedMode).toBe('prod');
    });
  });

  // ── checkHealth() — offline GC (regression: #8) ──
  //
  // checkHealth is private; we invoke it via the (registry as any) cast
  // rather than starting the real interval timer (which would make tests slow
  // and flaky). This is acceptable: registry has a small surface area and
  // we own both sides of the test.

  describe('checkHealth() offline GC', () => {
    /** Helper: poke checkHealth without exposing it on the public API. */
    function runHealthCheck(): void {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (registry as any).checkHealth();
    }

    function setLastHeartbeat(id: string, msAgo: number): void {
      const node = stateService.getExecutor(id)!;
      node.lastHeartbeat = new Date(Date.now() - msAgo).toISOString();
      stateService.setExecutor(node);
    }

    it('marks online node offline after heartbeat timeout (45s)', () => {
      registry.register({
        id: 'stale',
        host: 'stale.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      // Push lastHeartbeat 60 seconds into the past (> 45s timeout)
      setLastHeartbeat('stale', 60_000);

      runHealthCheck();

      expect(stateService.getExecutor('stale')?.status).toBe('offline');
    });

    it('garbage-collects remote nodes offline > 24h', () => {
      registry.register({
        id: 'ghost',
        host: 'ghost.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      // Force offline + 25 hour-old heartbeat
      const node = stateService.getExecutor('ghost')!;
      node.status = 'offline';
      node.lastHeartbeat = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      stateService.setExecutor(node);

      runHealthCheck();

      // GC removes the entry entirely
      expect(stateService.getExecutor('ghost')).toBeUndefined();
    });

    it('does NOT GC remote nodes offline < 24h', () => {
      registry.register({
        id: 'recent',
        host: 'recent.local',
        port: 9900,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      // 23 hours ago — under the GC threshold
      const node = stateService.getExecutor('recent')!;
      node.status = 'offline';
      node.lastHeartbeat = new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString();
      stateService.setExecutor(node);

      runHealthCheck();

      // Still present, still offline
      expect(stateService.getExecutor('recent')?.status).toBe('offline');
    });

    it('NEVER GCs embedded master nodes regardless of age', () => {
      registry.registerEmbeddedMaster(9000, 'survivor');
      // Force offline + ancient heartbeat (1 year ago)
      const node = stateService.getExecutor('master-survivor')!;
      node.status = 'offline';
      node.lastHeartbeat = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
      stateService.setExecutor(node);

      runHealthCheck();

      // Embedded survives even at 1 year offline — it'll re-register on next boot
      expect(stateService.getExecutor('master-survivor')).toBeDefined();
      expect(stateService.getExecutor('master-survivor')?.role).toBe('embedded');
    });

    it('auto-syncs heartbeat-reported branches into master state (regression: P2 #8)', () => {
      // Register a remote executor, then simulate a heartbeat that reports
      // two branches the master has never heard of. Master state should
      // auto-create stub entries pointing at the executor.
      registry.register({
        id: 'exec-B',
        host: 'b.local',
        port: 9901,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });

      expect(stateService.getBranch('orphan-1')).toBeUndefined();
      expect(stateService.getBranch('orphan-2')).toBeUndefined();

      registry.heartbeat('exec-B', {
        load: { memoryUsedMB: 100, cpuPercent: 10 },
        branches: {
          'orphan-1': { status: 'running', services: {} },
          'orphan-2': { status: 'building', services: {} },
        },
      });

      const o1 = stateService.getBranch('orphan-1');
      const o2 = stateService.getBranch('orphan-2');
      expect(o1).toBeDefined();
      expect(o2).toBeDefined();
      expect(o1?.executorId).toBe('exec-B');
      expect(o2?.executorId).toBe('exec-B');
      expect(o1?.status).toBe('running');
      expect(o2?.status).toBe('building');
    });

    it('marks owned branches as errored when their executor goes offline (regression: P2 #7)', () => {
      // Pre-populate: register exec, heartbeat with one branch so the
      // executor's `branches` field contains it (that list is what
      // checkHealth iterates when marking owned branches).
      registry.register({
        id: 'exec-X',
        host: 'x.local',
        port: 9901,
        capacity: { maxBranches: 4, memoryMB: 4096, cpuCores: 4 },
      });
      registry.heartbeat('exec-X', {
        load: { memoryUsedMB: 0, cpuPercent: 0 },
        branches: {
          'pinned-branch': { status: 'running', services: {} },
        },
      });

      // Sanity: the auto-sync created the branch entry.
      expect(stateService.getBranch('pinned-branch')?.executorId).toBe('exec-X');

      // Make the executor's heartbeat look stale (but keep its branches list).
      const node = stateService.getExecutor('exec-X')!;
      node.lastHeartbeat = new Date(Date.now() - 60_000).toISOString();
      stateService.setExecutor(node);

      runHealthCheck();

      const entry = stateService.getBranch('pinned-branch');
      expect(entry?.status).toBe('error');
      expect(entry?.errorMessage).toContain('已离线');
    });

    it('NEVER flips embedded master to offline even if heartbeat is stale (regression)', () => {
      // Embedded master doesn't send heartbeats — it IS the master process.
      // Bug: the old checkHealth() blindly compared lastHeartbeat to now and
      // flipped embedded nodes to offline after 45s, cascading into a
      // "total capacity = 0" dashboard state (seen on both cds.miduo.org
      // and the B server with online:0 / memoryMB:0 in /api/cluster/status).
      registry.registerEmbeddedMaster(9000, 'alive');
      const before = stateService.getExecutor('master-alive')!;
      expect(before.status).toBe('online');

      // Force lastHeartbeat way into the past so the old bug would trigger.
      before.lastHeartbeat = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 min ago
      stateService.setExecutor(before);

      runHealthCheck();

      // Post-fix: embedded stays online no matter what the clock says.
      const after = stateService.getExecutor('master-alive')!;
      expect(after.status).toBe('online');
    });

    it('capacity totals remain non-zero after a stale health tick (regression)', () => {
      registry.registerEmbeddedMaster(9000, 'totals-check');
      // Simulate embedded master lastHeartbeat going stale (time passes,
      // no-one touches it). Before the fix this would break getTotalCapacity.
      const node = stateService.getExecutor('master-totals-check')!;
      node.lastHeartbeat = new Date(Date.now() - 120_000).toISOString(); // 2 min ago
      stateService.setExecutor(node);

      runHealthCheck();

      const cap = registry.getTotalCapacity();
      expect(cap.online).toBeGreaterThanOrEqual(1);
      expect(cap.total.memoryMB).toBeGreaterThan(0);
      expect(cap.total.cpuCores).toBeGreaterThan(0);
    });
  });
});
