import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StateService } from '../../src/services/state.js';
import { SchedulerService, type Clock } from '../../src/services/scheduler.js';
import type { BranchEntry, SchedulerConfig } from '../../src/types.js';
import { DeploymentPhaseBudget, type PreviewMemoryCapacity } from '../../src/services/deployment-phase-budget.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
/**
 * Tests for the warm-pool scheduler.
 *
 * Strategy:
 * - Use a real StateService (with a tmp file) — cheap and exercises the
 *   persistence path we care about.
 * - Inject a fake Clock so LRU and idle TTL are deterministic.
 * - Record wake/cool calls via arrays rather than mocking containers.
 *
 * See doc/design.cds.resilience.md for the behaviors under test.
 */

class FakeClock implements Clock {
  constructor(private t: number = 0) {}
  now(): number { return this.t; }
  monotonicNow(): number { return this.t; }
  advance(ms: number): void { this.t += ms; }
  set(ms: number): void { this.t = ms; }
}

function makeBranch(id: string, status: BranchEntry['status'] = 'running', extras: Partial<BranchEntry> = {}): BranchEntry {
  return {
    id,
    branch: id,
    worktreePath: `/tmp/wt/${id}`,
    services: {},
    status,
    createdAt: new Date(0).toISOString(),
    ...extras,
  };
}

describe('SchedulerService', () => {
  let stateFile: string;
  let stateService: StateService;
  let scheduler: SchedulerService;
  let clock: FakeClock;
  let cooled: string[];
  let woken: string[];

  const defaultConfig: SchedulerConfig = {
    enabled: true,
    maxHotBranches: 3,
    idleTTLSeconds: 900,
    tickIntervalSeconds: 60,
    pinnedBranches: [],
  };

  function setup(cfgOverride: Partial<SchedulerConfig> = {}): void {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-sched-test-'));
    stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile);
    stateService.load();
    clock = new FakeClock(1_700_000_000_000); // fixed epoch ms
    scheduler = new SchedulerService(stateService, { ...defaultConfig, ...cfgOverride }, clock);
    cooled = [];
    woken = [];
    scheduler.setCoolFn(async (slug) => { cooled.push(slug); });
    scheduler.setWakeFn(async (slug) => { woken.push(slug); });
  }

  beforeEach(() => setup());

  afterEach(async () => {
    await flushAllJsonStateStores();
    scheduler.stop();
    const dir = path.dirname(stateFile);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe('持续排队时的分级休眠', () => {
    const projectId = 'memory-test';
    const cap: PreviewMemoryCapacity = { scope:'host',totalMB:96550,limitMB:82067.5,usedMB:80950 };
    const live = new Set<string>();
    let demand: string | undefined;
    let read: () => Promise<PreviewMemoryCapacity | null>;
    const earlier = (hours: number) => new Date(clock.now() - hours * 3600_000).toISOString();
    function preview(id: string, hours: number, overrides: Partial<BranchEntry> = {}) {
      const b = makeBranch(id,'running',{projectId,createdAt:earlier(48),lastAccessedAt:earlier(hours),
        services:{api:{profileId:'api',status:'running',containerName:id,hostPort:24000,containerId:id}},
        ...overrides});
      stateService.addBranch(b);
      live.add(id);
      return b;
    }
    async function minutes(n: number) {
      for (let i=0;i<n;i++) { clock.advance(60_000); await scheduler.tick(); }
    }
    beforeEach(() => {
      scheduler.setIdleTTLSeconds(86400);
      live.clear();
      demand='wait-1';
      read=async () => cap;
      stateService.addProject({id:projectId,slug:projectId,name:'Test',kind:'git',createdAt:earlier(120),updatedAt:earlier(1)});
      scheduler.setRuntimePresenceProvider(()=>live);
      scheduler.setMemoryCapacityProvider(()=>read(),()=>true,()=>demand);
      scheduler.setCoolFn(async id=>{
        cooled.push(id);
        live.delete(id);
        const b = stateService.getBranch(id)!;
        b.status='idle';
        b.services.api.status='stopped';
      });
    });

    it('休眠估算使用同一套压力门槛，排除保护、近期操作及其他项目，不推动调度', async () => {
      const a = preview('a', 25);
      const b = preview('b', 15);
      preview('c', 4.5);
      preview('d', 2.5);
      preview('active', 30, { lastReadyAt:earlier(1) });
      preview('pin', 26, { pinnedByUser:true });
      preview('hidden', 48, { projectId:'other' });
      preview('recent', 1);
      let reads = 0;
      scheduler.setPreviewActivitySource(async () => {
        reads++;
        return {version:1, startedAt:clock.now()-30_000, generatedAt:clock.now(), branches:[]};
      }, () => false, clock.now()-15_000);
      const measure = vi.fn((value: BranchEntry) => value.id === 'c' ? null : 20);
      const estimate = () => scheduler.sleepEstimate(new Set([projectId]),measure)!;
      expect(estimate().status).toBe('unknown');
      expect(measure).not.toHaveBeenCalled();
      await scheduler.readPreviewActivityStatus();
      const report = estimate();
      expect(report.status).toBe('enabled');
      expect(report.tiers.map(t=>[t.waitSeconds,t.idleSeconds,t.candidates,t.measured,t.observedMiB])).toEqual([
        [0,86400,1,1,20],[120,43200,2,2,40],[300,14400,3,2,null],[600,7200,4,3,null],
      ]);
      expect(measure.mock.calls.map(([item])=>item.id).sort()).toEqual(['a','b','c','d']);
      expect(JSON.stringify(report)).not.toMatch(/memory-test|hidden|projectId|branchId/);
      expect(scheduler.getSnapshot().lastCooling).toBeUndefined();
      scheduler.touch(a.id);
      scheduler.pin(b.id);
      scheduler.setIdleTTLSeconds(3 * 3600);
      expect(estimate().tiers.map(t=>[t.waitSeconds,t.candidates])).toEqual([[0,1],[600,2]]);
      clock.advance(121_000);
      expect(estimate().tiers.every(t=>t.candidates === null && t.observedMiB === null)).toBe(true);
      scheduler.setEnabled(false);
      expect(estimate().status).toBe('disabled');
      expect(reads).toBe(1);
      expect(cooled).toEqual([]);
    });

    it('只按持续内存阻塞逐级降温，常规 24 小时优先、每次一个、恢复即停', async () => {
      preview('normal',26);
      preview('twelve',12.9);
      preview('four',4.1);
      preview('two',2.08);
      preview('recent',1);
      await scheduler.tick();
      expect(cooled).toEqual(['normal']);
      await minutes(1);
      expect(cooled).toEqual(['normal']);
      await minutes(1);
      expect(cooled).toEqual(['normal','twelve']);
      expect(scheduler.getSnapshot().lastCooling).toMatchObject({trigger:'startup',idleSeconds:43200,
        configuredIdleSeconds:86400,blockedSeconds:120,outcome:'cooled'});
      await minutes(3);
      expect(cooled).toEqual(['normal','twelve','four']);
      await minutes(5);
      expect(cooled).toEqual(['normal','twelve','four','two']);
      expect(scheduler.getSnapshot().config.idleTTLSeconds).toBe(86400);
      demand=undefined;
      preview('not-needed',16);
      await minutes(3);
      expect(cooled).toHaveLength(4);
      expect(stateService.getBranch('two')?.services.api.containerId).toBe('two');
    });

    it.each(['master-local', 'embedded'])('持续阻塞时只允许有本机运行证据的 %s 分支', async executorId => {
      preview('remote', 18, { executorId: 'worker-other' });
      preview('mirror', 17, { mirror: {} as NonNullable<BranchEntry['mirror']> });
      preview('redirect', 16, { remoteDeployment: {} as NonNullable<BranchEntry['remoteDeployment']> });
      preview('local', 15, { executorId });
      await scheduler.tick();
      await minutes(2);
      expect(cooled).toEqual(['local']);
    });

    it('不沿用前一笔任务的等待时间，读数缺失和时间断档后重新计算', async () => {
      preview('eligible',14);
      await scheduler.tick();
      await minutes(1);
      demand='wait-2';
      await minutes(2);
      read=async()=>null;
      await minutes(1);
      read=async()=>cap;
      await minutes(2);
      clock.advance(10*60_000);
      await scheduler.tick();
      expect(cooled).toEqual([]);
      await minutes(2);
      expect(cooled).toEqual(['eligible']);
    });

    it('登记保护、最近推送、运行不确定、归档、远端和在途操作均不可提前休眠', async () => {
      preview('main',20);
      preview('pinned',19,{pinnedByUser:true});
      preview('deploy',18,{lastDeployAt:earlier(0.5)});
      preview('push',18,{lastPushAt:earlier(0.5)});
      preview('busy',18);
      preview('unseen',17,{lastAccessedAt:undefined});
      preview('remote',17,{executorId:'remote'});
      preview('recent',1);
      preview('partial',17).services.api.status='starting';
      preview('stale',17);
      live.delete('stale');
      preview('archived',17,{archive:{archivedAt:earlier(16),retireAt:earlier(-96),reason:'old',actor:'test'}});
      scheduler.setOperationProtection(id=>id==='busy');
      await scheduler.tick();
      await minutes(11);
      expect(cooled).toEqual([]);
      stateService.updateProject(projectId,{paused:true});
      preview('paused',16);
      await minutes(1);
      expect(cooled).toEqual([]);
    });

    it.each(['visited','recovered','lease','disabled','unseen'])('最后一次读数期间发生 %s 时不下发停机', async change=>{
      const b=preview('candidate',18);
      await scheduler.tick();
      await minutes(1);
      let calls=0;
      read=async()=>{
        if (++calls===2) {
          if(change==='visited') scheduler.touch(b.id);
          if(change==='recovered') demand=undefined;
          if(change==='lease') scheduler.setOperationProtection(()=>true);
          if(change==='disabled') scheduler.setEnabled(false);
          if(change==='unseen') delete b.lastAccessedAt;
        }
        return cap;
      };
      await minutes(1);
      expect(calls).toBe(2);
      expect(cooled).toEqual([]);
      expect(b.status).toBe('running');
    });

    it('缺少实际请求、不可满足的请求和未知内存均不视为可提前休眠的需求', async () => {
      let available=Number.NaN;
      const budget=new DeploymentPhaseBudget(()=>available);
      const req=new AbortController();
      const pending=budget.acquire('start',{branchId:'queued'},{memoryMB:512,signal:req.signal});
      try {
        expect(budget.blockedStartupWait(8192)).toBeUndefined();
        available=1117;
        expect(budget.blockedStartupWait(1000)).toBeUndefined();
        expect(budget.blockedStartupWait(8192)).toBeTruthy();
        available=1536;
        expect(budget.blockedStartupWait(8192)).toBeUndefined();
      } finally { req.abort();await pending.catch(()=>undefined); }
      expect(budget.blockedStartupWait(8192)).toBeUndefined();
    });
  });

  // ── touch ──

  describe('touch', () => {
    it('updates lastAccessedAt on the branch', () => {
      stateService.addBranch(makeBranch('feature-a'));
      scheduler.touch('feature-a');
      const branch = stateService.getBranch('feature-a')!;
      expect(branch.lastAccessedAt).toBe(new Date(clock.now()).toISOString());
    });

    it('is a no-op when scheduler is disabled', () => {
      setup({ enabled: false });
      stateService.addBranch(makeBranch('feature-a'));
      scheduler.touch('feature-a');
      expect(stateService.getBranch('feature-a')!.lastAccessedAt).toBeUndefined();
    });

    it('is a no-op for unknown branch', () => {
      expect(() => scheduler.touch('nonexistent')).not.toThrow();
    });
  });

  // ── capacity and LRU eviction ──

  describe('capacity', () => {
    it('wakes the 26th branch with memory available and never evicts an existing preview on admission', async () => {
      for (let index = 0; index < 25; index++) stateService.addBranch(makeBranch(`online-${index}`));
      let memory: PreviewMemoryCapacity | null = { scope: 'host', totalMB: 100, limitMB: 85, usedMB: 40 };
      scheduler.setMemoryCapacityProvider(async () => memory);
      await scheduler.wake('eligible');
      expect(woken).toEqual(['eligible']);
      expect(cooled).toEqual([]);
      expect(scheduler.getSnapshot().memoryCapacity).toMatchObject({ usedMB: 40, limitMB: 85 });
      expect(scheduler.getSnapshot().capacityUsage.max).toBeNull();
      memory = { ...memory, usedMB: 85 };
      await expect(scheduler.wake('wait-at-limit')).rejects.toThrow('已达容量上限');
      memory = null;
      await expect(scheduler.wake('wait-unknown')).rejects.toThrow('无法确认');
      expect(cooled).toEqual([]);
      expect(woken).toEqual(['eligible']);
    });

    it('cools only one confirmed idle and unprotected preview at a time when physical memory is tight', async () => {
      const before = (offset: number) => new Date(clock.now() - offset).toISOString();
      stateService.addBranch(makeBranch('never-observed'));
      stateService.addBranch(makeBranch('fixed', 'running', { pinnedByUser: true, lastAccessedAt: before(3_000_000) }));
      stateService.addBranch(makeBranch('idle-old', 'running', { lastAccessedAt: before(2_000_000) }));
      stateService.addBranch(makeBranch('idle-next', 'running', { lastAccessedAt: before(1_000_000) }));
      stateService.addBranch(makeBranch('recent', 'running', { lastAccessedAt: before(10_000) }));
      let memory: PreviewMemoryCapacity | null = null;
      scheduler.setMemoryCapacityProvider(async () => memory);
      await scheduler.tick();
      memory = { scope: 'host', totalMB: 100, limitMB: 85, usedMB: 84 };
      await scheduler.tick();
      expect(cooled).toEqual([]);
      memory = { ...memory, usedMB: 86 };
      await scheduler.tick();
      expect(cooled).toEqual(['idle-old']);
      memory = { ...memory, usedMB: 84 };
      await scheduler.tick();
      expect(cooled).toEqual(['idle-old']);
    });

    it('rotates failed idle previews under memory pressure without stopping two per tick', async () => {
      const idle = (id: string, age: number) => stateService.addBranch(makeBranch(id, 'running', {
        lastAccessedAt: new Date(clock.now() - age).toISOString(),
      }));
      idle('oldest', 4_000_000);
      idle('second', 3_000_000);
      idle('third', 2_000_000);
      idle('just-active', 100);
      idle('became-active', 2_500_000);
      const memory: PreviewMemoryCapacity = { scope: 'host', totalMB: 100, limitMB: 85, usedMB: 92 };
      scheduler.setMemoryCapacityProvider(async () => memory);
      scheduler.setCoolFn(async id => {
        cooled.push(id);
        if (id !== 'third') throw new Error('cooling failed');
      });
      await expect(scheduler.tick()).rejects.toThrow('cooling failed');
      expect(cooled).toEqual(['oldest']);
      scheduler.touch('became-active');
      await expect(scheduler.tick()).rejects.toThrow('cooling failed');
      expect(cooled).toEqual(['oldest', 'second']);
      await scheduler.tick();
      expect(cooled).toEqual(['oldest', 'second', 'third']);
      expect(stateService.getBranch('oldest')?.heatState).toBe('hot');
      expect(stateService.getBranch('third')?.heatState).toBe('cold');
      await expect(scheduler.tick()).rejects.toThrow('cooling failed');
      expect(cooled.at(-1)).toBe('oldest');
      memory.usedMB = 75;
      await scheduler.tick();
      expect(cooled).toHaveLength(4);
      memory.usedMB = 92;
      await expect(scheduler.tick()).rejects.toThrow('cooling failed');
      expect(cooled.at(-1)).toBe('oldest');
    });

    it('releases confirmed idle memory for a queued deployment before physical usage reaches the ceiling', async () => {
      stateService.addBranch(makeBranch('idle', 'running', { lastAccessedAt: new Date(clock.now() - 2_000_000).toISOString() }));
      stateService.addBranch(makeBranch('recent', 'running', { lastAccessedAt: new Date(clock.now()).toISOString() }));
      const capacity: PreviewMemoryCapacity = { scope: 'host', totalMB: 8192, limitMB: 6963.2, usedMB: 6000 };
      const budget = new DeploymentPhaseBudget(() => capacity.limitMB - capacity.usedMB);
      scheduler.setMemoryCapacityProvider(async () => capacity, (limitMB, wakeMB) => budget.hasStartupMemoryPressure(limitMB, wakeMB));
      const request = new AbortController();
      const pending = budget.acquire('start', { branchId: 'queued' }, { memoryMB: 512, signal: request.signal });
      try {
        expect(budget.snapshot().start.queued[0]?.reason).toBe('memory-headroom');
        await scheduler.tick();
        expect(cooled).toEqual(['idle']);
        expect(scheduler.getSnapshot().resourcePressure).toBe('pressure');
        capacity.usedMB = 4000;
        budget.pump();
        (await pending)();
        await scheduler.tick();
        expect(cooled).toEqual(['idle']);
      } finally { request.abort(); await pending.catch(() => undefined); }
    });

    it('lets a recent deferred wake request trigger idle cooling without starting a branch in the background', async () => {
      const idleAt = new Date(clock.now() - 2_000_000).toISOString();
      stateService.addBranch(makeBranch('idle-a', 'running', { lastAccessedAt: idleAt }));
      stateService.addBranch(makeBranch('idle-b', 'running', { lastAccessedAt: idleAt }));
      stateService.addBranch(makeBranch('requested', 'idle', { heatState: 'cold', lastStopSource: 'scheduler',
        services: { api: { profileId: 'api', containerName: 'preserved', hostPort: 1024, status: 'stopped' } } }));
      const capacity: PreviewMemoryCapacity = { scope: 'host', totalMB: 8192, limitMB: 6963.2, usedMB: 6000 };
      const budget = new DeploymentPhaseBudget(() => capacity.limitMB - capacity.usedMB);
      scheduler.setMemoryCapacityProvider(async () => capacity, (limitMB, wakeMB) => budget.hasStartupMemoryPressure(limitMB, wakeMB));
      await scheduler.tick();
      expect(cooled).toEqual([]);
      scheduler.noteDeferredWakeMemory('requested', 512);
      await scheduler.tick();
      expect(cooled).toHaveLength(1);
      expect(woken).toEqual([]);
      clock.advance(120_001);
      await scheduler.tick();
      expect(cooled).toHaveLength(1);
    });

    it('writes only the target branch during heat and pin transitions, including failures', async () => {
      stateService.addBranch(makeBranch('a'));
      const save = vi.spyOn(stateService, 'save');
      try {
        scheduler.markHot('a');
        scheduler.pin('a'); scheduler.unpin('a');
        scheduler.setCoolFn(async () => { throw new Error('cool failure'); });
        await expect(scheduler.markCold('a')).rejects.toThrow('cool failure');
        scheduler.setCoolFn(async () => {});
        await scheduler.markCold('a');
        scheduler.setWakeFn(async () => { throw new Error('wake failure'); });
        await expect(scheduler.wake('a')).rejects.toThrow('wake failure');
        scheduler.setWakeFn(async () => {});
        await scheduler.wake('a');
        expect(save.mock.calls.length).toBeGreaterThanOrEqual(11);
        for (const [hints] of save.mock.calls) expect(hints).toEqual([{ kind: 'branches', id: 'a' }]);
      } finally { save.mockRestore(); }
    });

    it('markHot succeeds when under capacity', () => {
      stateService.addBranch(makeBranch('a'));
      scheduler.markHot('a');
      expect(stateService.getBranch('a')!.heatState).toBe('hot');
    });

    it('evictLruIfOverCapacity cools LRU branch when capacity exceeded', async () => {
      // Fill pool to capacity (max=3)
      for (const [slug, t] of [['a', 1000], ['b', 2000], ['c', 3000]] as const) {
        stateService.addBranch(makeBranch(slug, 'running', {
          heatState: 'hot',
          lastAccessedAt: new Date(t).toISOString(),
        }));
      }
      // Now try to wake a 4th branch — 'a' (oldest) should be evicted
      stateService.addBranch(makeBranch('d'));
      await scheduler.evictLruIfOverCapacity('d');
      expect(cooled).toEqual(['a']);
      expect(stateService.getBranch('a')!.heatState).toBe('cold');
    });

    it('does not evict if capacity is not exceeded', async () => {
      stateService.addBranch(makeBranch('a', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(1000).toISOString(),
      }));
      stateService.addBranch(makeBranch('b'));
      await scheduler.evictLruIfOverCapacity('b');
      expect(cooled).toEqual([]);
    });

    it('legacy maxHotBranches=0 still admits fewer than the hard ceiling', async () => {
      setup({ maxHotBranches: 0 });
      for (let i = 0; i < 10; i++) {
        stateService.addBranch(makeBranch(`b${i}`, 'running', {
          heatState: 'hot',
          lastAccessedAt: new Date(i).toISOString(),
        }));
      }
      await scheduler.evictLruIfOverCapacity();
      expect(cooled).toEqual([]);
      expect(scheduler.getSnapshot().config.maxHotBranches).toBe(25);
    });
  });

  // ── pinning ──

  describe('pinning', () => {
    it('refuses to evict pinnedByUser branches', async () => {
      stateService.addBranch(makeBranch('a', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(1000).toISOString(),
        pinnedByUser: true,
      }));
      stateService.addBranch(makeBranch('b', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(2000).toISOString(),
      }));
      stateService.addBranch(makeBranch('c', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(3000).toISOString(),
      }));
      stateService.addBranch(makeBranch('d'));
      await scheduler.evictLruIfOverCapacity('d');
      // 'a' is the LRU but pinned → 'b' (next oldest) must be cooled instead
      expect(cooled).toEqual(['b']);
    });

    it('treats defaultBranch as pinned', async () => {
      stateService.addBranch(makeBranch('main', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(100).toISOString(),
      }));
      stateService.setDefaultBranch('main');
      stateService.addBranch(makeBranch('b', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(2000).toISOString(),
      }));
      stateService.addBranch(makeBranch('c', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(3000).toISOString(),
      }));
      stateService.addBranch(makeBranch('d'));
      await scheduler.evictLruIfOverCapacity('d');
      // 'main' is oldest but defaultBranch → 'b' evicted instead
      expect(cooled).toEqual(['b']);
    });

    it('treats isColorMarked as pinned', async () => {
      stateService.addBranch(makeBranch('debug', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(100).toISOString(),
        isColorMarked: true,
      }));
      stateService.addBranch(makeBranch('b', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(2000).toISOString(),
      }));
      stateService.addBranch(makeBranch('c', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(3000).toISOString(),
      }));
      stateService.addBranch(makeBranch('d'));
      await scheduler.evictLruIfOverCapacity('d');
      expect(cooled).toEqual(['b']);
    });

    it('treats config.pinnedBranches entries as pinned', async () => {
      setup({ pinnedBranches: ['keep-me'] });
      stateService.addBranch(makeBranch('keep-me', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(100).toISOString(),
      }));
      stateService.addBranch(makeBranch('b', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(2000).toISOString(),
      }));
      stateService.addBranch(makeBranch('c', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(3000).toISOString(),
      }));
      stateService.addBranch(makeBranch('d'));
      await scheduler.evictLruIfOverCapacity('d');
      expect(cooled).toEqual(['b']);
    });

    it('refuses to evict if ALL hot branches are pinned', async () => {
      for (const slug of ['a', 'b', 'c']) {
        stateService.addBranch(makeBranch(slug, 'running', {
          heatState: 'hot',
          lastAccessedAt: new Date(1000).toISOString(),
          pinnedByUser: true,
        }));
      }
      stateService.addBranch(makeBranch('d'));
      await expect(scheduler.evictLruIfOverCapacity('d')).rejects.toThrow('热池已满');
      expect(cooled).toEqual([]);
    });

    it('pin() sets pinnedByUser', () => {
      stateService.addBranch(makeBranch('a'));
      scheduler.pin('a');
      expect(stateService.getBranch('a')!.pinnedByUser).toBe(true);
    });

    it('unpin() clears pinnedByUser', () => {
      stateService.addBranch(makeBranch('a', 'running', { pinnedByUser: true }));
      scheduler.unpin('a');
      expect(stateService.getBranch('a')!.pinnedByUser).toBe(false);
    });

    it('markCold is a silent no-op for pinned branches', async () => {
      stateService.addBranch(makeBranch('a', 'running', {
        heatState: 'hot',
        pinnedByUser: true,
      }));
      await scheduler.markCold('a');
      expect(cooled).toEqual([]);
      expect(stateService.getBranch('a')!.heatState).toBe('hot');
    });
  });

  // ── idle TTL ──

  describe('idle TTL', () => {
    it('tick() cools branches that have been idle longer than idleTTLSeconds', async () => {
      // idleTTL = 900s = 900_000 ms
      const longAgo = clock.now() - 1_000_000; // > 900s ago
      stateService.addBranch(makeBranch('stale', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(longAgo).toISOString(),
      }));
      stateService.addBranch(makeBranch('fresh', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(clock.now() - 10_000).toISOString(), // 10s ago
      }));
      await scheduler.tick();
      expect(cooled).toEqual(['stale']);
      expect(stateService.getBranch('fresh')!.heatState).toBe('hot');
    });

    it('tick() skips pinned branches even if idle', async () => {
      const longAgo = clock.now() - 1_000_000;
      stateService.addBranch(makeBranch('a', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(longAgo).toISOString(),
        pinnedByUser: true,
      }));
      await scheduler.tick();
      expect(cooled).toEqual([]);
    });

    it('tick() is a no-op when scheduler disabled', async () => {
      setup({ enabled: false });
      stateService.addBranch(makeBranch('a', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(0).toISOString(),
      }));
      await scheduler.tick();
      expect(cooled).toEqual([]);
    });
  });

  // ── snapshot ──

  describe('getSnapshot', () => {
    it('reports hot and cold branches separately', () => {
      stateService.addBranch(makeBranch('hot1', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(1000).toISOString(),
      }));
      stateService.addBranch(makeBranch('hot2', 'running', {
        heatState: 'hot',
        lastAccessedAt: new Date(2000).toISOString(),
        pinnedByUser: true,
      }));
      stateService.addBranch(makeBranch('cold1', 'idle', {
        heatState: 'cold',
        lastAccessedAt: new Date(500).toISOString(),
      }));

      const snapshot = scheduler.getSnapshot();
      expect(snapshot.enabled).toBe(true);
      expect(snapshot.hot.map(h => h.slug).sort()).toEqual(['hot1', 'hot2']);
      expect(snapshot.cold.map(c => c.slug)).toEqual(['cold1']);
      expect(snapshot.capacityUsage).toEqual({ current: 2, max: 3 });
      // Pinned flag propagates
      const hot2 = snapshot.hot.find(h => h.slug === 'hot2')!;
      expect(hot2.pinned).toBe(true);
    });

    it('treats legacy running branches (no heatState) as hot', () => {
      stateService.addBranch(makeBranch('legacy', 'running'));
      const snapshot = scheduler.getSnapshot();
      expect(snapshot.hot.map(h => h.slug)).toEqual(['legacy']);
    });
  });

  // ── disabled mode ──

  describe('disabled mode', () => {
    beforeEach(() => setup({ enabled: false }));

    it('isEnabled returns false', () => {
      expect(scheduler.isEnabled()).toBe(false);
    });

    it('start() does not install a tick', () => {
      scheduler.start();
      // No assertion possible without timers; just verify it doesn't throw
      // and stop() doesn't error either.
      scheduler.stop();
    });

    it('markHot/markCold are no-ops', async () => {
      stateService.addBranch(makeBranch('a'));
      scheduler.markHot('a');
      await scheduler.markCold('a');
      expect(stateService.getBranch('a')!.heatState).toBeUndefined();
      expect(cooled).toEqual([]);
    });

    it('getSnapshot reports enabled=false', () => {
      const snap = scheduler.getSnapshot();
      expect(snap.enabled).toBe(false);
    });
  });

  // ── runtime config setters (UI override of idleTTL / maxHot) ──

  describe('runtime config setters', () => {
    it('setIdleTTLSeconds mutates config so the next tick uses the new threshold', async () => {
      // idle TTL starts at 900s (15min). A branch idle for 600s should NOT
      // cool yet, but after lowering the threshold to 300s it should.
      stateService.addBranch(makeBranch('feature-a', 'running', { heatState: 'hot' }));
      scheduler.touch('feature-a');
      clock.advance(600_000); // 10 min idle

      await scheduler.tick();
      expect(cooled).toEqual([]); // still under the 15min default

      scheduler.setIdleTTLSeconds(300); // lower to 5 min at runtime
      await scheduler.tick();
      expect(cooled).toEqual(['feature-a']); // now over the 5min threshold
    });

    it('setMaxHotBranches mutates the capacity cap reflected in getSnapshot', () => {
      scheduler.setMaxHotBranches(7);
      expect(scheduler.getSnapshot().capacityUsage.max).toBe(7);
    });

    it('setIdleTTLSeconds / setMaxHotBranches are idempotent no-ops on same value', () => {
      scheduler.setIdleTTLSeconds(900); // same as default
      scheduler.setMaxHotBranches(3); // same as default
      const snap = scheduler.getSnapshot();
      expect(snap.config.idleTTLSeconds).toBe(900);
      expect(snap.config.maxHotBranches).toBe(3);
    });
  });

  // ── state persistence of the UI overrides ──

  describe('scheduler override persistence (StateService)', () => {
    it('idleTTL override round-trips and clears with undefined', () => {
      expect(stateService.getSchedulerIdleTTLOverride()).toBeUndefined();
      stateService.setSchedulerIdleTTLOverride(1800);
      expect(stateService.getSchedulerIdleTTLOverride()).toBe(1800);
      stateService.setSchedulerIdleTTLOverride(undefined);
      expect(stateService.getSchedulerIdleTTLOverride()).toBeUndefined();
    });

    it('maxHot override round-trips and clears with undefined', () => {
      expect(stateService.getSchedulerMaxHotOverride()).toBeUndefined();
      stateService.setSchedulerMaxHotOverride(0);
      expect(stateService.getSchedulerMaxHotOverride()).toBe(0);
      stateService.setSchedulerMaxHotOverride(undefined);
      expect(stateService.getSchedulerMaxHotOverride()).toBeUndefined();
    });

    it('overrides survive a save + reload cycle', async () => {
      stateService.setSchedulerIdleTTLOverride(120);
      stateService.setSchedulerMaxHotOverride(5);
      stateService.save();
      // json store 的 save 是去抖异步落盘（2026-07-09），跨实例 reload 前先 flush
      await (stateService.getBackingStore() as unknown as { flush(): Promise<void> }).flush();
      const reloaded = new StateService(stateFile);
      reloaded.load();
      expect(reloaded.getSchedulerIdleTTLOverride()).toBe(120);
      expect(reloaded.getSchedulerMaxHotOverride()).toBe(5);
    });
  });

  // ── /restart re-warm: Bugbot #640 (heatState) + Codex P1 @f80d33a (lastAccessedAt) ──
  //
  // 这组用例锁死 stop/remove 重构后 /restart 成功路径的两个修复:
  //  - a893003: 复位 heatState=hot，否则 getHotBranches 不计入它，maxHot 容量被绕过
  //  - 88fd870: 显式刷新 lastAccessedAt，否则被空闲 TTL 降温过的分支(lastAccessedAt
  //    很旧) markHot 后下一个 tick 立刻又按"空闲超时"重降温，手动重启等于无效
  // 复刻 branches.ts:/restart 全成功分支的状态变更，不依赖 Express harness。
  describe('restart re-warm (Bugbot #640 / Codex P1 @ f80d33a)', () => {
    it('markHot alone keeps stale lastAccessedAt → re-cooled next tick (documents why the refresh is required)', async () => {
      const stale = new Date(clock.now() - 3_600_000).toISOString(); // 1h ago >> 900s TTL
      stateService.addBranch(makeBranch('a', 'running', { heatState: 'cold', lastAccessedAt: stale }));
      // 旧 /restart 行为：只 markHot（markHot 不更新已存在的 lastAccessedAt）
      scheduler.markHot('a');
      expect(stateService.getBranch('a')!.heatState).toBe('hot');
      expect(stateService.getBranch('a')!.lastAccessedAt).toBe(stale); // 未刷新
      clock.advance(60_000); // 一个 tick 间隔
      await scheduler.tick();
      expect(cooled).toContain('a'); // bug：刚"重启成功"就被立刻重降温
    });

    it('restart success (refresh lastAccessedAt + markHot) survives the next tick but still cools when truly idle', async () => {
      const stale = new Date(clock.now() - 3_600_000).toISOString();
      stateService.addBranch(makeBranch('a', 'running', { heatState: 'cold', lastAccessedAt: stale }));

      // 复刻 branches.ts /restart 全成功分支的状态变更
      const entry = stateService.getBranch('a')!;
      entry.status = 'running';
      entry.lastAccessedAt = new Date(clock.now()).toISOString(); // 88fd870 修复
      scheduler.markHot('a');                                     // a893003 修复

      // heatState 复位：重新计入 hot pool（容量上限不再被绕过）
      expect(scheduler.getSnapshot().hot.map((h) => h.slug)).toContain('a');
      expect(scheduler.getSnapshot().cold.map((c) => c.slug)).not.toContain('a');
      // lastAccessedAt 已刷新到 now
      expect(stateService.getBranch('a')!.lastAccessedAt).toBe(new Date(clock.now()).toISOString());

      // 一个 tick 间隔后(< idle TTL)：不得被重降温
      clock.advance(60_000);
      await scheduler.tick();
      expect(cooled).not.toContain('a');

      // 但真正空闲超过 TTL 且无再访问 → 仍正常降温(不回退降温能力)
      clock.advance(900_000 + 1_000);
      await scheduler.tick();
      expect(cooled).toContain('a');
    });
  });
  describe('物理驻留与操作保护承接', () => {
    it('错误状态冷分支仍占容量，停止失败保留，确认后才释放', async () => {
      const names = new Set(['resident']);
      stateService.addBranch(makeBranch('failed', 'error', { heatState: 'cold', services: { api: { profileId: 'api', containerName: 'resident', status: 'error' } } }));
      scheduler.setRuntimePresenceProvider(() => names);
      expect(scheduler.getSnapshot().capacityUsage.current).toBe(1);
      scheduler.setCoolFn(async () => { throw new Error('unconfirmed stop'); });
      await expect(scheduler.markCold('failed')).rejects.toThrow('unconfirmed stop');
      expect(scheduler.getSnapshot().capacityUsage.current).toBe(1);
      scheduler.setCoolFn(async () => { names.delete('resident'); const b = stateService.getBranch('failed')!; b.status = 'idle'; b.services.api.status = 'stopped'; });
      await scheduler.markCold('failed');
      expect(scheduler.getSnapshot().capacityUsage.current).toBe(0);
    });

    it('在途部署不能被降温，操作解除后仍按原空闲期限收敛', async () => {
      stateService.addBranch(makeBranch('busy', 'running', { heatState: 'hot', lastAccessedAt: new Date(clock.now() - 1800000).toISOString() }));
      let active = true; scheduler.setOperationProtection(() => active);
      await scheduler.tick(); expect(cooled).toEqual([]);
      active = false; await scheduler.tick(); expect(cooled).toEqual(['busy']);
    });

    it('touch仅持久化目标分支，不恢复全量状态保存热点', () => {
      stateService.addBranch(makeBranch('touched'));
      const save = vi.spyOn(stateService, 'save'); scheduler.touch('touched');
      expect(save).toHaveBeenCalledWith([{ kind: 'branches', id: 'touched' }]);
    });
  });

  it('cold标记但实际驻留的失败分支仍占热池，停止失败后重试', async () => {
    const b = makeBranch('resident', 'error', { heatState: 'cold', lastAccessedAt: new Date(clock.now() - 1_000_000).toISOString(),
      services: { api: { profileId: 'api', containerName: 'candidate', hostPort: 10001, status: 'error',
        servingRuntime: { containerName: 'old-live', hostPort: 10002 } } } });
    stateService.addBranch(b); const live = new Set(['old-live']); scheduler.setRuntimePresenceProvider(() => live);
    let attempts = 0;
    scheduler.setCoolFn(async () => { if (++attempts === 1) throw new Error('executor unavailable'); live.clear(); const current = stateService.getBranch(b.id)!; current.status = 'idle'; current.services.api.status = 'stopped'; });
    expect(scheduler.getSnapshot().capacityUsage.current).toBe(1);
    expect(scheduler.getSnapshot().cold.some(row => row.slug === b.id)).toBe(false);
    await scheduler.tick(); expect(stateService.getBranch('resident')!.heatState).toBe('hot');
    expect(scheduler.getSnapshot().capacityUsage.current).toBe(1);
    await scheduler.tick(); expect(attempts).toBe(2); expect(stateService.getBranch('resident')!.heatState).toBe('cold');
    expect(scheduler.getSnapshot().capacityUsage.current).toBe(0);
  });

  it('实际驻留和固定分支仍被保护，在途任务结束后才可降温', async () => {
    const b = makeBranch('busy', 'error', { heatState: 'cold', lastAccessedAt: new Date(clock.now() - 1_000_000).toISOString(),
      services: { api: { profileId: 'api', containerName: 'live', hostPort: 10001, status: 'error' } } });
    stateService.addBranch(b); scheduler.setRuntimePresenceProvider(() => new Set(['live']));
    let busy = true; scheduler.setOperationProtection(id => id === 'busy' && busy);
    await scheduler.tick(); expect(cooled).toEqual([]);
    busy = false; await scheduler.tick(); expect(cooled).toEqual(['busy']);
  });

  it('仅复制集成员仍驻留时不能把cold当作已释放容量', async () => {
    const b = makeBranch('replica-resident', 'error', { heatState: 'cold',
      replicaSets: { api: { profileId: 'api', members: [{ id: 'r1', containerName: 'live-replica', status: 'error' }] } } as BranchEntry['replicaSets'] });
    stateService.addBranch(b); scheduler.setRuntimePresenceProvider(() => new Set(['live-replica']));
    expect(scheduler.getSnapshot().capacityUsage.current).toBe(1);
    expect(scheduler.getSnapshot().cold).toEqual([]);
    await scheduler.markCold(b.id); expect(cooled).toEqual([b.id]);
  });

  it('重启遗留cooling可重试，同进程正在降温不会重复发停止', async () => {
    const b = makeBranch('stale-cooling', 'stopping', { heatState: 'cooling' });
    stateService.addBranch(b); scheduler.setRuntimePresenceProvider(() => new Set(['live']));
    let complete!: () => void; let attempts = 0;
    scheduler.setCoolFn(async () => { attempts++; await new Promise<void>(resolve => { complete = resolve; }); });
    const first = scheduler.markCold(b.id); await scheduler.markCold(b.id);
    expect(attempts).toBe(1); complete(); await first;
    expect(stateService.getBranch(b.id)!.heatState).toBe('cold');
  });


});
