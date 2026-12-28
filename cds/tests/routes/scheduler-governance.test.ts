import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HttpSnapshotFetcher } from '../../src/scheduler/dispatcher.js';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { ContainerService } from '../../src/services/container.js';
import { deploymentPhaseBudget, setDeploymentPhaseMemoryProvider } from '../../src/services/deployment-phase-budget.js';
import { SchedulerService } from '../../src/services/scheduler.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { createBranchRouter } from '../../src/routes/branches.js';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import type { CdsConfig } from '../../src/types.js';

describe('真实HTTP固定授权与期限', () => {
  let root: string, base: string, state: StateService, scheduler: SchedulerService, server: http.Server;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-pin-http-'));
    const config = { repoRoot: root, worktreeBase: root, masterPort: 9900, workerPort: 5500, dockerNetwork: 'fixture',
      portStart: 10001, rootDomains: ['example.test'], previewDomain: 'example.test', sharedEnv: {}, jwt: { secret: 'test', issuer: 'test' } } as CdsConfig;
    state = new StateService(path.join(root, 'state.json')); state.load();
    state.addBranch({ id: 'branch', projectId: 'default', branch: 'feature', services: {}, status: 'idle', worktreePath: root, createdAt: new Date().toISOString() });
    const shell = new MockShellExecutor();
    scheduler = new SchedulerService(state, { enabled: true, maxHotBranches: 25, idleTTLSeconds: 900, tickIntervalSeconds: 60, pinnedBranches: ['branch'] });
    const app = express(); app.use(express.json());
    // Trusted authentication middleware stamps, never request body attributes.
    app.use((req, _res, next) => {
      if (req.headers['x-fixture-role'] === 'owner') Object.assign(req, { _cdsBasicHumanAuth: true, cdsUser: { username: 'owner', isSystemOwner: true } });
      if (req.headers['x-fixture-role'] === 'other-project') Object.assign(req, { cdsProjectKey: { projectId: 'other' } });
      const role = req.headers['x-fixture-role'];
      if (role === 'project-first' || role === 'project-second') {
        Object.assign(req, { cdsProjectKey: { projectId: 'default', keyId: role } });
      }
      if (role === 'global-first' || role === 'global-second') {
        Object.assign(req, { cdsAccess: { keyId: role, access: { projects: 'all' } } });
      }
      if (role === 'session-first' || role === 'session-second') Object.assign(req, { _aiSession: { id: role } });
      next();
    });
    app.use('/api', createBranchRouter({ stateService: state, worktreeService: new WorktreeService(shell, root),
      containerService: new ContainerService(shell, config), shell, config, schedulerService: scheduler }));
    server = await new Promise<http.Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  });
  afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await flushAllJsonStateStores(); fs.rmSync(root, { recursive: true, force: true }); });
  const permanent = { permanent: true, reason: '用户要求长期预览', authorizationRef: '工单 fixture-1' };
  function request(route: string, body: unknown = {}, role = 'agent', method = 'POST', headers = {}) {
    return fetch(base + route, { method, headers: { 'Content-Type': 'application/json', 'x-fixture-role': role, ...headers }, body: JSON.stringify(body) });
  }

  it('按认证来源记录休眠，并且拒绝跨项目、受保护或未确认的休眠', async () => {
    const calls: string[] = [];
    scheduler.setCoolFn(async (_slug, cause) => { calls.push(cause); });
    const endpoint = '/scheduler/cool/branch';
    expect((await request(endpoint, {}, 'other-project')).status).toBe(403);
    expect((await request(endpoint, {}, 'owner')).status).toBe(409);
    expect(calls).toEqual([]);
    for (const [role, cause] of [['owner', 'manual'], ['project-first', 'api']]) {
      const id = 'unprotected-' + role;
      state.addBranch({ id, branch: id, projectId: 'default', status: 'running', heatState: 'hot',
        services: {}, worktreePath: root, createdAt: new Date().toISOString() });
      const response = await request('/scheduler/cool/' + id, { cause: 'memory' }, role, 'POST',
        { 'x-cds-trigger': 'scheduler', 'x-ai-impersonate': 'misleading' });
      expect(response.status).toBe(200);
      expect(calls.at(-1)).toBe(cause);
    }
    scheduler.setEnabled(false);
    state.addBranch({ id: 'disabled', branch: 'disabled', projectId: 'default', status: 'running',
      services: {}, worktreePath: root, createdAt: new Date().toISOString() });
    expect((await request('/scheduler/cool/disabled', {}, 'owner')).status).toBe(409);
    expect(calls).toEqual(['manual', 'api']);
  });

  it('轻量健康查询和活动回执无需构造所有分支的保护明细',async()=>{
    const full=scheduler.getSnapshot();
    scheduler.getSnapshot=()=>{ throw new Error('full snapshot should not be called'); };
    const health=await fetch(base+'/cds-system/perf-health').then(r=>r.json());
    expect(health.scheduler).toMatchObject({wired:true,hotCount:full.hot.length,
      enabled:full.enabled,maxHotBranches:full.config.maxHotBranches,idleTTLSeconds:full.config.idleTTLSeconds});
    expect(await scheduler.readPreviewActivityStatus()).toEqual(full.previewActivity);
  });

  it('低于 85% 也可能等启动内存，健康告警与排队、降温观测一致，恢复后不再误报', async () => {
    const memory = { scope: 'host' as const, totalMB: 96_556, limitMB: 82_072, usedMB: 80_983 };
    scheduler.setMemoryCapacityProvider(async () => memory, limit => deploymentPhaseBudget.hasStartupMemoryPressure(limit));
    const samples: unknown[] = [];
    scheduler.setCoolingReporter(row => samples.push(row));
    const now = Date.now();
    const resident = (id: string, lastAccessedAt?: string) => state.addBranch({
      id, branch: id, projectId: 'default', status: 'running', createdAt: new Date(now).toISOString(),
      worktreePath: root, services: {}, lastAccessedAt,
    });
    resident('recent', new Date(now - 5_000).toISOString());
    resident('unobserved');
    resident('main', new Date(now - 3_000_000).toISOString());
    setDeploymentPhaseMemoryProvider(() => memory.limitMB - memory.usedMB);
    const abort = new AbortController();
    const pending = deploymentPhaseBudget.acquire('start', { branchId: 'waiting' }, { memoryMB: 512, signal: abort.signal });
    const read = () => fetch(base + '/cds-system/perf-health').then(r => r.json());
    try {
      await scheduler.tick();
      await scheduler.tick();
      const health = await read();
      expect(health.deploymentPhases.start.queued[0].memory).toMatchObject({ availableMB: 1089, requiredMB: 1536, deficitMB: 447 });
      const warning = health.warnings.find((w: { code:string }) => w.code === 'startup-memory');
      expect(warning.message).toContain('还差 447 MB');
      expect(warning.message).toContain('没有符合条件');
      expect(warning.message).not.toContain('unobserved');
      expect(health.scheduler.lastCooling).toMatchObject({ outcome: 'no-candidate', trigger: 'startup',
        candidates: { eligible: 0, recent: 1, unobserved: 1, protected: 1 } });
      expect(samples).toHaveLength(1);
      memory.usedMB = 70_000;
      deploymentPhaseBudget.pump();
      (await pending)();
      await scheduler.tick();
      expect(samples).toHaveLength(2);
      const current = await read();
      expect(current.warnings.some((w: { code:string }) => w.code === 'startup-memory')).toBe(false);
      expect(current.scheduler.lastCooling.outcome).toBe('clear');
      memory.usedMB = 80_983;
      scheduler.setPreviewActivitySource(async () => { throw new Error('offline'); }, () => false);
      const blocked = deploymentPhaseBudget.acquire('start', { branchId: 'other' }, { memoryMB: 512, signal: abort.signal });
      try {
        await scheduler.tick();
        const unknown = await read();
        expect(unknown.warnings.some((w: { code:string }) => w.code === 'scheduler-activity-unavailable')).toBe(true);
        expect(unknown.scheduler.previewActivity.status).toBe('unknown');
        expect(samples).toHaveLength(2);
      } finally {
        abort.abort();
        (await blocked.catch(() => undefined))?.();
      }
    } finally {
      abort.abort();
      (await pending.catch(() => undefined))?.();
      setDeploymentPhaseMemoryProvider(null);
    }
  });

  it('容量读取阻塞时，两种面板及时返回未知，晚到的旧读数不能盖掉新结果', async () => {
    let reads = 0;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const healthy = { scope: 'host' as const, usedMB: 50, totalMB: 100, limitMB: 85 };
    const over = { ...healthy, usedMB: 90 };
    scheduler.setMemoryCapacityProvider(async () => {
      const index = ++reads;
      if (index === 1) return healthy;
      if (index === 2) { await blocked; return healthy; }
      return over;
    });
    // 先留下一个有效值，后续显示不能把这次旧值当成实时容量。
    expect(await scheduler.refreshMemoryCapacity()).toEqual(healthy);
    const read = (path: string) => fetch(base + path).then(async r => {
      expect(r.status).toBe(200);
      return r.json();
    });
    const fallback = setTimeout(release, 1600);
    try {
      const started = performance.now();
      const [health, detail] = await Promise.all([read('/cds-system/perf-health'), read('/scheduler/state?view=display')]);
      expect(performance.now() - started).toBeLessThan(1200);
      expect(health.scheduler).toMatchObject({ enabled: true, memoryCapacity: null });
      expect(health.warnings).toContainEqual(expect.objectContaining({ code: 'scheduler-memory-unavailable' }));
      expect(detail).toMatchObject({ memoryCapacity: null, capacityUsage: { max: null } });
      expect((await read('/scheduler/state?view=display')).memoryCapacity).toBeNull();
      expect(reads).toBe(2);
      // 在途面板读取不能占用调度读数，也不能把显示用超时传入准入逻辑。
      expect(await scheduler.refreshMemoryCapacity()).toEqual(over);
      release();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(scheduler.getSnapshot().memoryCapacity).toEqual(over);
      const next = await read('/cds-system/perf-health');
      expect(next.scheduler.memoryCapacity).toEqual(over);
      expect(next.warnings).toContainEqual(expect.objectContaining({ code: 'scheduler-memory-limit' }));
      expect(reads).toBe(4);
    } finally { clearTimeout(fallback); release(); }
  });

  it('执行器派发默认路径等待真实容量，显示的短超时不能排除候选执行器', async () => {
    const capacity = { scope: 'host' as const, usedMB: 25, totalMB: 100, limitMB: 85 };
    scheduler.setMemoryCapacityProvider(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
      return capacity;
    });
    const client = new HttpSnapshotFetcher();
    const [candidate, display] = await Promise.all([
      client.fetch({ host: '127.0.0.1', port: Number(new URL(base).port) } as Parameters<typeof client.fetch>[0]),
      fetch(base + '/scheduler/state?view=display').then(r => r.json()),
    ]);
    expect(candidate?.memoryCapacity).toEqual(capacity);
    expect(display.memoryCapacity).toBeNull();
    expect(scheduler.getSnapshot().memoryCapacity).toEqual(capacity);
  });

  it('面板实时采样失败后下一次可以恢复', async () => {
    let count = 0;
    scheduler.setMemoryCapacityProvider(async () => {
      count++;
      if (count === 1) throw new Error('unavailable');
      return { scope: 'docker', usedMB: 25, totalMB: 100, limitMB: 85 };
    });
    const load = () => fetch(base + '/cds-system/perf-health').then(r => r.json());
    const first = await load();
    expect(first.scheduler.memoryCapacity).toBeNull();
    expect(first.warnings).toContainEqual(expect.objectContaining({ code: 'scheduler-memory-unavailable' }));
    expect((await load()).scheduler.memoryCapacity).toMatchObject({ scope: 'docker', usedMB: 25 });
    expect(count).toBe(2);
  });

  it('读取实时内存额度，旧数量配置和保存空闲时长不影响动态容量', async () => {
    let usedMB = 24 * 1024;
    scheduler.setMemoryCapacityProvider(async () => ({ scope: 'host', totalMB: 100 * 1024, limitMB: 85 * 1024, usedMB }));
    const read = () => fetch(base + '/scheduler/state').then(r => r.json());
    const health = () => fetch(base + '/cds-system/perf-health').then(r => r.json());
    const initialHealth = await health();
    expect(initialHealth.scheduler.memoryCapacity).toMatchObject({ usedMB });
    expect(initialHealth.warnings).not.toContainEqual(expect.objectContaining({ code: 'scheduler-memory-unavailable' }));
    expect(await read()).toMatchObject({ memoryCapacity: { usedMB }, capacityUsage: { max: null } });
    const saved = await request('/scheduler/config', { idleTTLSeconds: 3600, maxHotBranches: 10 }, 'owner', 'PUT');
    expect(saved.status).toBe(200);
    usedMB = 85 * 1024;
    expect((await health()).warnings).toContainEqual(expect.objectContaining({ code: 'scheduler-memory-limit' }));
    expect(await read()).toMatchObject({ config: { idleTTLSeconds: 3600 }, memoryCapacity: { usedMB }, capacityUsage: { max: null } });
  });

  it('AI空body默认24小时；AI伪造永久授权被拒绝；旧保护不能被AI覆盖/解除', async () => {
    const created = await request('/scheduler/pin/branch', {}, 'project-first'); expect(created.status).toBe(200);
    const payload = await created.json(); expect(payload.pin.kind).toBe('temporary');
    expect(Date.parse(payload.pin.expiresAt) - Date.parse(payload.pin.createdAt)).toBe(86400000);
    expect((await request('/scheduler/pin/branch', { ...permanent, cdsUser: { isSystemOwner: true } }, 'project-first')).status).toBe(400);
    state.getBranch('branch')!.userPin = undefined;
    expect((await request('/scheduler/unpin/branch', {}, 'project-first')).status).toBe(403);
    expect((await request('/scheduler/pin/branch', {}, 'project-first')).status).toBe(403);
    expect(state.getBranch('branch')!.pinnedByUser).toBe(true);
  });

  it('真实所有者明确永久请求留据，可查看授权与撤销；跨项目和非法期限被拒绝', async () => {
    expect((await request('/scheduler/pin/branch', { ttlSeconds: 604801 })).status).toBe(400);
    expect((await request('/scheduler/pin/branch', {}, 'other-project')).status).toBe(403);
    expect((await request('/scheduler/pin/branch', { permanent: true }, 'owner')).status).toBe(400);
    const authorized = await request('/scheduler/pin/branch', permanent, 'owner', 'POST', { 'x-cds-trigger': 'forged-system', 'x-ai-impersonate': 'forged-person' });
    expect(authorized.status).toBe(200); expect((await authorized.json()).pin.actor).toBe('human:owner');
    const snapshot = await (await fetch(base + '/scheduler/state')).json();
    expect(snapshot.protections).toContainEqual(expect.objectContaining({ source: 'user', active: true,
      pin: expect.objectContaining({ kind: 'permanent', authorizationRef: permanent.authorizationRef }) }));
    expect(state.getActivityLogs('default').some(log => log.type === 'scheduler-pin' && log.pin?.authorizationRef === permanent.authorizationRef)).toBe(true);
    expect((await request('/scheduler/unpin/branch')).status).toBe(403);
    expect((await request('/scheduler/unpin/branch', {}, 'owner')).status).toBe(200);
  });

  it.each([
    ['project-first', 'project-second', 'project-automation:default:project-first'],
    ['global-first', 'global-second', 'global-automation:global-first'],
    ['session-first', 'session-second', 'automation-session:session-first'],
  ])('按认证层的凭据身份维护临时固定（%s）', async (first, second, actor) => {
    const created = await request('/scheduler/pin/branch', { ttlSeconds: 60 }, first);
    expect(created.status).toBe(200);
    expect((await created.json()).pin.actor).toBe(actor);
    expect((await request('/scheduler/pin/branch', { ttlSeconds: 120 }, second)).status).toBe(403);
    expect((await request('/scheduler/unpin/branch', {}, second)).status).toBe(403);
    expect((await request('/scheduler/pin/branch', { ttlSeconds: 120 }, first)).status).toBe(200);
    expect((await request('/scheduler/unpin/branch', {}, first)).status).toBe(200);
  });

  it('未确认身份的临时固定仍有期限，通用身份无权接管已有固定', async () => {
    const created = await request('/scheduler/pin/branch', { ttlSeconds: 60 });
    expect(created.status).toBe(200);
    const { pin } = await created.json();
    expect(Date.parse(pin.expiresAt) - Date.parse(pin.createdAt)).toBe(60000);
    expect((await request('/scheduler/unpin/branch')).status).toBe(403);
    expect((await request('/scheduler/unpin/branch', {}, 'owner')).status).toBe(200);
  });

  it('调试标记也只有临时租约，AI不能借灯泡制造永久固定，不能改旧保护', async () => {
    expect((await request('/branches/branch', { isColorMarked: true, permanent: true }, 'agent', 'PATCH')).status).toBe(200);
    expect(state.getBranch('branch')!.colorMarkPin?.kind).toBe('temporary');
    state.getBranch('branch')!.colorMarkPin = undefined;
    expect((await request('/branches/branch', { isColorMarked: false }, 'agent', 'PATCH')).status).toBe(403);
    expect(state.getBranch('branch')!.isColorMarked).toBe(true);
    expect((await request('/scheduler/config', { maxHotBranches: 26 }, 'owner', 'PUT')).status).toBe(400);
    expect((await request('/scheduler/config', { maxHotBranches: 0 }, 'owner', 'PUT')).status).toBe(400);
    expect((await request('/scheduler/config', { maxHotBranches: 25 }, 'owner', 'PUT')).status).toBe(200);
  });

  it('AI不能复核配置保护；所有者提供明确期限和授权依据后可退役临时固定', async () => {
    const review = { source: 'config', ttlSeconds: 60, reason: '验收结束退役', authorizationRef: 'fixture-owner-approval' };
    expect((await request('/scheduler/pin/branch', review)).status).toBe(403);
    expect((await request('/scheduler/pin/branch', { source: 'config', ttlSeconds: 60 }, 'owner')).status).toBe(400);
    expect((await request('/scheduler/pin/branch', review, 'owner')).status).toBe(200);
    expect(state.getBranch('branch')!.configPinReview).toMatchObject({ kind: 'temporary', configuredBranches: ['branch'], authorizationRef: review.authorizationRef });
    expect(state.getActivityLogs('default').some(log => log.pinSource === 'config' && log.pin?.authorizationRef === review.authorizationRef)).toBe(true);
  });
});
