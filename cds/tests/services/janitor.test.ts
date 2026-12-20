import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { StateService } from '../../src/services/state.js';
import { createJanitorDockerAdapters, JanitorService, type JanitorConfig, type JanitorClock, type DiskUsageFn } from '../../src/services/janitor.js';
import { isBranchProtected } from '../../src/services/branch-protection.js';
import type { BranchEntry, Project } from '../../src/types.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
/**
 * Tests for JanitorService — Phase 2 worktree TTL + disk watermark.
 */

class FakeClock implements JanitorClock {
  constructor(private t: number = 0) {}
  now(): number { return this.t; }
  set(ms: number): void { this.t = ms; }
}

function makeBranch(id: string, lastAccessedDaysAgo?: number, extras: Partial<BranchEntry> = {}): BranchEntry {
  const now = new Date('2026-04-10T12:00:00Z').getTime();
  const lastAccessedAt = lastAccessedDaysAgo !== undefined
    ? new Date(now - lastAccessedDaysAgo * 24 * 60 * 60 * 1000).toISOString()
    : undefined;
  return {
    id,
    projectId: 'default',
    branch: id,
    worktreePath: `/tmp/wt/${id}`,
    services: {},
    status: 'idle',
    createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    lastAccessedAt,
    ...extras,
  };
}

describe('JanitorService', () => {
  let stateFile: string;
  let stateService: StateService;
  let janitor: JanitorService;
  let clock: FakeClock;
  let removed: string[];
  let mockDiskUsage: DiskUsageFn;
  let mockDiskState: { totalBytes: number; freeBytes: number } | null;

  const defaultConfig: JanitorConfig = {
    enabled: true,
    worktreeTTLDays: 7,
    diskWarnPercent: 80,
    sweepIntervalSeconds: 3600,
    // 基础用例只验证 TTL、磁盘水位与容器清理；新增回收器在各自用例中显式开启并注入桩。
    // 否则这里会调用宿主真实 Docker/文件系统，超时后还会占住进程级回收锁，连锁污染后续断言。
    imageRetention: false,
    orphanWorktrees: false,
  };

  function setup(cfgOverride: Partial<JanitorConfig> = {}): void {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-janitor-test-'));
    stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile);
    stateService.load();
    clock = new FakeClock(new Date('2026-04-10T12:00:00Z').getTime());
    mockDiskState = { totalBytes: 10_000_000_000, freeBytes: 5_000_000_000 }; // 50%
    mockDiskUsage = () => mockDiskState;
    janitor = new JanitorService(
      stateService,
      { ...defaultConfig, ...cfgOverride },
      '/tmp/wt',
      clock,
      mockDiskUsage,
      // 注入无副作用的 docker 清理桩：测试环境无 docker，用真实实现会污染 errors 断言。
      async () => ({ ran: true, reclaimed: [], errors: [] }),
    );
    removed = [];
    janitor.setRemoveFn(async (slug) => { removed.push(slug); });
  }

  beforeEach(() => setup());

  afterEach(async () => {
    await flushAllJsonStateStores();
    janitor.stop();
    const dir = path.dirname(stateFile);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // ── isBranchProtected（判定 SSOT 在 branch-protection.ts，这里只验 janitor 消费的是同一份）──

  describe('isBranchProtected', () => {
    it('returns true for pinnedByUser', () => {
      expect(isBranchProtected(makeBranch('a', 100, { pinnedByUser: true }), stateService)).toBe(true);
    });
    it('returns true for isColorMarked', () => {
      expect(isBranchProtected(makeBranch('a', 100, { isColorMarked: true }), stateService)).toBe(true);
    });
    it('returns true when branch is defaultBranch', () => {
      stateService.setDefaultBranch('some-release');
      expect(isBranchProtected(makeBranch('some-release', 100), stateService)).toBe(true);
    });
    it('returns true when branch is in configPinned list', () => {
      expect(isBranchProtected(makeBranch('keep', 100), stateService, ['keep'])).toBe(true);
    });
    it('returns false for unrelated branch', () => {
      stateService.setDefaultBranch('main');
      expect(isBranchProtected(makeBranch('a', 100), stateService)).toBe(false);
    });
  });

  // ── TTL-based removal ──

  describe('sweep — TTL removal', () => {
    it('removes branches idle longer than worktreeTTLDays', async () => {
      stateService.addBranch(makeBranch('stale', 8)); // 8 days > 7
      stateService.addBranch(makeBranch('fresh', 5));  // 5 days < 7

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual(['stale']);
      expect(removed).toEqual(['stale']);
    });

    it('removes never-accessed branches by createdAt when they exceed TTL', async () => {
      stateService.addBranch(makeBranch('old-never-accessed'));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual(['old-never-accessed']);
      expect(removed).toEqual(['old-never-accessed']);
    });

    it('keeps never-accessed branches created within TTL', async () => {
      stateService.addBranch(makeBranch('new-never-accessed', undefined, {
        createdAt: new Date('2026-04-09T12:00:00Z').toISOString(),
      }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(removed).toEqual([]);
    });

    it('uses the newest lifecycle timestamp instead of an older access timestamp', async () => {
      stateService.addBranch(makeBranch('recently-stopped', 30, {
        lastStoppedAt: new Date('2026-04-09T12:00:00Z').toISOString(),
      }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(removed).toEqual([]);
    });

    it('skips pinnedByUser branches even if stale', async () => {
      stateService.addBranch(makeBranch('pinned', 100, { pinnedByUser: true }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(report.skippedPinned).toEqual(['pinned']);
    });

    it('skips stale branches owned by remote executors', async () => {
      stateService.addBranch(makeBranch('remote-owned', 30, { executorId: 'exec-1' }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(report.skippedRemote).toEqual(['remote-owned']);
      expect(removed).toEqual([]);
    });

    it('skips defaultBranch even if stale', async () => {
      stateService.addBranch(makeBranch('main', 100));
      stateService.setDefaultBranch('main');

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(report.skippedPinned).toEqual(['main']);
    });

    it('skips isColorMarked branches even if stale', async () => {
      stateService.addBranch(makeBranch('debug', 100, { isColorMarked: true }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(report.skippedPinned).toEqual(['debug']);
    });

    it('continues sweeping after one remove fails', async () => {
      stateService.addBranch(makeBranch('a', 40));
      stateService.addBranch(makeBranch('b', 40));

      janitor.setRemoveFn(async (slug) => {
        if (slug === 'a') throw new Error('boom');
        removed.push(slug);
      });

      const report = await janitor.sweep();

      expect(report.errors).toHaveLength(1);
      expect(report.errors[0]).toContain('remove a');
      expect(report.removedBranches).toEqual(['b']);
    });

    it('sweep is a no-op for TTL when disabled but still checks disk', async () => {
      setup({ enabled: false });
      stateService.addBranch(makeBranch('stale', 100));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(removed).toEqual([]);
      // But disk info still returned
      expect(report.disk).not.toBeNull();
    });
  });

  // ── 主干分支永不删除（2026-07-27 P0：CDS 把 main 回收删掉了）──

  function addProject(id: string, over: Partial<Project> = {}): void {
    stateService.addProject({
      id,
      slug: id,
      name: id,
      kind: 'git',
      createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      updatedAt: new Date('2026-01-01T00:00:00Z').toISOString(),
      ...over,
    } as Project);
  }

  describe('sweep — 主干分支保护（事故回归）', () => {
    it('事故值：gitDefaultBranch=main 且项目 defaultBranch(id) 未配置时，main 不进删除集合', async () => {
      // 事故根因：janitor 只比对 defaultBranch(CDS 分支 id)，项目没配它 → main 被当过期分支
      // 连 state 条目带 worktree 一起删。修复后必须靠「git 分支名」判主干保住它。
      addProject('acme', { gitDefaultBranch: 'main' });
      stateService.addBranch(makeBranch('acme-main', 400, { projectId: 'acme', branch: 'main' }));
      expect(stateService.getDefaultBranchFor('acme')).toBeNull();

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(removed).toEqual([]);
      expect(report.skippedProtected).toEqual([
        expect.objectContaining({ branchId: 'acme-main', branchName: 'main', reason: 'trunk-branch' }),
      ]);
      // dryRun 与真实 sweep 口径一致，不许预告一次它其实不会做的删除
      expect(janitor.dryRun().wouldRemove).toEqual([]);
      expect(janitor.dryRun().wouldSkip).toEqual(['acme-main']);
    });

    it('分支名 master 同样受保护（项目连 gitDefaultBranch 都没有时的兜底）', async () => {
      addProject('legacy');
      stateService.addBranch(makeBranch('legacy-master', 400, { projectId: 'legacy', branch: 'master' }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(report.skippedProtected.map((s) => s.branchId)).toEqual(['legacy-master']);
    });

    it('多项目：A 项目的 main 不因 B 项目配了 defaultBranch 而失去保护', async () => {
      addProject('proj-a', { gitDefaultBranch: 'main' });
      addProject('proj-b', { gitDefaultBranch: 'main', defaultBranch: 'proj-b-main' });
      stateService.addBranch(makeBranch('proj-a-main', 400, { projectId: 'proj-a', branch: 'main' }));
      stateService.addBranch(makeBranch('proj-b-main', 400, { projectId: 'proj-b', branch: 'main' }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual([]);
      expect(removed).toEqual([]);
      expect(report.skippedProtected.map((s) => s.branchId).sort()).toEqual(['proj-a-main', 'proj-b-main']);
      // A 项目走主干名判定，B 项目走它自己配置的 defaultBranch id
      const reasons = Object.fromEntries(report.skippedProtected.map((s) => [s.branchId, s.reason]));
      expect(reasons['proj-a-main']).toBe('trunk-branch');
      expect(reasons['proj-b-main']).toBe('default-branch');
    });

    it('普通分支仍被正常清理——保护不能宽到让 janitor 失效', async () => {
      addProject('acme2', { gitDefaultBranch: 'main' });
      stateService.addBranch(makeBranch('acme2-main', 400, { projectId: 'acme2', branch: 'main' }));
      stateService.addBranch(makeBranch('acme2-feat', 400, { projectId: 'acme2', branch: 'feat/login' }));
      // 名字像主干但不是主干（mainline）也必须照常回收
      stateService.addBranch(makeBranch('acme2-mainline', 400, { projectId: 'acme2', branch: 'mainline' }));

      const report = await janitor.sweep();

      expect(report.removedBranches.sort()).toEqual(['acme2-feat', 'acme2-mainline']);
      expect(removed.sort()).toEqual(['acme2-feat', 'acme2-mainline']);
      expect(report.skippedProtected.map((s) => s.branchId)).toEqual(['acme2-main']);
    });

    it('保护结果进 lastSweep 摘要——保住了什么、凭什么保住必须可见', async () => {
      setup({ dockerPrune: false, imageRetention: false });
      addProject('acme3', { gitDefaultBranch: 'main' });
      stateService.addBranch(makeBranch('acme3-main', 400, { projectId: 'acme3', branch: 'main' }));

      await janitor.sweep();

      const last = janitor.getSnapshot().lastSweep;
      expect(last!.skippedProtected).toBe(1);
      expect(last!.protectedTrunkBranches).toEqual(['acme3-main']);
      expect(last!.removedBranches).toBe(0);
    });

    it('config.pinnedBranches 名单同样拦住删除（此前 janitor 不认这份名单）', async () => {
      setup({ pinnedBranches: ['acme5-keep'] });
      addProject('acme5');
      stateService.addBranch(makeBranch('acme5-keep', 400, { projectId: 'acme5', branch: 'keep' }));
      stateService.addBranch(makeBranch('acme5-drop', 400, { projectId: 'acme5', branch: 'drop' }));

      const report = await janitor.sweep();

      expect(report.removedBranches).toEqual(['acme5-drop']);
      expect(report.skippedProtected).toEqual([
        expect.objectContaining({ branchId: 'acme5-keep', reason: 'config-pinned' }),
      ]);
    });

    it('未过期的主干分支不会被记进 skippedProtected（不制造噪音）', async () => {
      addProject('acme4', { gitDefaultBranch: 'main' });
      stateService.addBranch(makeBranch('acme4-main', 1, { projectId: 'acme4', branch: 'main' }));

      const report = await janitor.sweep();

      expect(report.skippedProtected).toEqual([]);
      expect(report.removedBranches).toEqual([]);
    });

    it('保护跳过日志只在状态变化时打一次——主干每轮复读会淹掉真正的事件', async () => {
      addProject('acme6', { gitDefaultBranch: 'main' });
      stateService.addBranch(makeBranch('acme6-main', 400, { projectId: 'acme6', branch: 'main' }));

      const lines: string[] = [];
      const original = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
      try {
        await janitor.sweep();
        await janitor.sweep();
        await janitor.sweep();
      } finally {
        console.log = original;
      }

      const protectedLines = lines.filter((l) => l.includes('保护跳过分支'));
      expect(protectedLines).toHaveLength(1);
      expect(protectedLines[0]).toContain('acme6-main');
      // 报表字段仍逐轮如实回报——「保护可见」由它承担，不靠日志复读
      expect((await janitor.sweep()).skippedProtected).toHaveLength(1);
    }, 15_000);

    it('保护原因变化时重新打日志（新增分支 / 原因翻转都要能看见）', async () => {
      addProject('acme7', { gitDefaultBranch: 'main' });
      stateService.addBranch(makeBranch('acme7-main', 400, { projectId: 'acme7', branch: 'main' }));

      const lines: string[] = [];
      const original = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
      try {
        await janitor.sweep();
        // 新增一条同样受保护的分支：这是状态变化，必须再打一条
        stateService.addBranch(makeBranch('acme7-keep', 400, {
          projectId: 'acme7', branch: 'feat/keep', pinnedByUser: true,
        }));
        await janitor.sweep();
      } finally {
        console.log = original;
      }

      const protectedLines = lines.filter((l) => l.includes('保护跳过分支'));
      expect(protectedLines).toHaveLength(2);
      expect(protectedLines[1]).toContain('acme7-keep');
    });
  });

  // ── Disk watermark ──

  describe('sweep — disk watermark', () => {
    it('reports disk usage', async () => {
      const report = await janitor.sweep();
      expect(report.disk).toEqual({
        totalBytes: 10_000_000_000,
        freeBytes: 5_000_000_000,
        usedPercent: 50,
      });
      expect(report.diskWarning).toBe(false);
    });

    it('sets diskWarning when used% >= threshold', async () => {
      mockDiskState = { totalBytes: 10_000_000_000, freeBytes: 1_000_000_000 }; // 90%
      const report = await janitor.sweep();
      expect(report.disk?.usedPercent).toBe(90);
      expect(report.diskWarning).toBe(true);
    });

    it('leaves disk field null when stat fails', async () => {
      mockDiskState = null;
      const report = await janitor.sweep();
      expect(report.disk).toBeNull();
      expect(report.diskWarning).toBe(false);
    });
  });

  // ── 孤儿 infra 对账（2026-07-09，只报不删）──

  describe('sweep — orphan infra scan', () => {
    it('未注入扫描函数时字段为 null（旧行为不变）', async () => {
      const report = await janitor.sweep();
      expect(report.orphanInfraContainers).toBeNull();
    });

    it('注入后每次 sweep 上报孤儿容器名', async () => {
      janitor.setOrphanInfraScan(async () => ['cds-infra-ghost-mongo', 'cds-infra-ghost-redis']);
      const report = await janitor.sweep();
      expect(report.orphanInfraContainers).toEqual(['cds-infra-ghost-mongo', 'cds-infra-ghost-redis']);
      expect(report.errors).toEqual([]);
    });

    it('扫描失败进 errors，不阻断 sweep 其余步骤', async () => {
      janitor.setOrphanInfraScan(async () => { throw new Error('docker down'); });
      stateService.addBranch(makeBranch('stale-x', 8));
      const report = await janitor.sweep();
      expect(report.errors.some((e) => e.includes('orphan infra scan'))).toBe(true);
      // TTL 删除照常执行
      expect(report.removedBranches).toContain('stale-x');
    });
  });

  // ── dryRun ──

  describe('dryRun', () => {
    it.each(['restoredFromArchiveAt', 'lastPushAt'] as const)('最近的%s会重新开启闲置窗口，旧TTL不能立即再次归档', async key => {
      stateService.addBranch(makeBranch('fresh-again', 100, { [key]: '2026-04-10T11:00:00Z' }));
      expect(janitor.dryRun().wouldRemove).toEqual([]); await janitor.sweep(); expect(removed).toEqual([]);
    });

    it('已归档分支由30天保留策略负责，旧TTL预览及扫描都不会提前回收', async () => {
      stateService.addBranch(makeBranch('archived', 100, { archive: {
        archivedAt: '2026-04-10T11:00:00Z', retireAt: '2026-05-10T11:00:00Z', reason: 'manual', actor: 'user',
      } }));
      expect(janitor.dryRun().wouldRemove).toEqual([]);
      await janitor.sweep(); expect(removed).toEqual([]);
      expect(stateService.getBranch('archived')?.archive).toBeTruthy();
    });

    it('returns would-remove / would-skip without mutating', async () => {
      stateService.addBranch(makeBranch('stale-a', 8));
      stateService.addBranch(makeBranch('stale-pinned', 8, { pinnedByUser: true }));
      stateService.addBranch(makeBranch('fresh', 5));

      const result = janitor.dryRun();

      expect(result.wouldRemove).toEqual(['stale-a']);
      expect(result.wouldSkip).toEqual(['stale-pinned']);
      // No actual removal
      expect(removed).toEqual([]);
    });

    it('skips remote-owned branches instead of reporting them as removable', () => {
      stateService.addBranch(makeBranch('stale-remote', 30, { executorId: 'exec-1' }));

      const result = janitor.dryRun();

      expect(result.wouldRemove).toEqual([]);
      expect(result.wouldSkip).toEqual(['stale-remote']);
    });
  });

  // ── start/stop idempotency ──

  describe('lifecycle', () => {
    it('start is a no-op when disabled', () => {
      setup({ enabled: false });
      janitor.start();
      janitor.stop();
      // No throw, no timer leak
    });

    it('double-start is safe', () => {
      janitor.start();
      janitor.start();
      janitor.stop();
    });
  });

  describe('janitor override persistence (StateService)', () => {
    it('enabled override round-trips and clears with undefined', () => {
      expect(stateService.getJanitorEnabledOverride()).toBeUndefined();
      stateService.setJanitorEnabledOverride(false);
      expect(stateService.getJanitorEnabledOverride()).toBe(false);
      stateService.setJanitorEnabledOverride(undefined);
      expect(stateService.getJanitorEnabledOverride()).toBeUndefined();
    });

    it('worktree TTL override survives a save + reload cycle', async () => {
      stateService.setJanitorWorktreeTTLOverride(7);
      stateService.save();
      // json store 的 save 是去抖异步落盘（2026-07-09），跨实例 reload 前先 flush
      await (stateService.getBackingStore() as unknown as { flush(): Promise<void> }).flush();
      const reloaded = new StateService(stateFile);
      reloaded.load();
      expect(reloaded.getJanitorWorktreeTTLOverride()).toBe(7);
    });
  });

  describe('回收调度与 enabled 解耦（2026-07-27 宕机复盘）', () => {
    it('janitor 被关掉时仍调度 sweep——破坏性分支清理关掉，回收类动作不该跟着停', () => {
      // 此前 start() 在 !enabled 时直接 return，把磁盘检查/悬空镜像清理/per-SHA
      // 镜像回收/孤儿对账一并停掉，dockerPrune 注释里「与 enabled 解耦，默认就清」
      // 从未兑现。破坏性分支删除仍由 sweep() 内部单独 gate。
      setup({ enabled: false });
      janitor.start();
      expect(janitor.isEnabled()).toBe(false);
      expect(() => janitor.stop()).not.toThrow();
    });

    it('禁用状态下的 sweep 仍做磁盘检查与档位判定，但一个分支都不删', async () => {
      setup({ enabled: false, dockerPrune: false, imageRetention: false });
      stateService.addBranch(makeBranch('stale-branch', 90));
      mockDiskState = { totalBytes: 100, freeBytes: 4 }; // 96% used
      const report = await janitor.sweep();
      expect(report.removedBranches).toEqual([]);
      expect(removed).toEqual([]);
      expect(report.disk?.usedPercent).toBe(96);
      expect(report.diskTier).toBe('freeze');
    });
  });

  describe('sweep 去重与摘要可达（Codex 第三十轮）', () => {
    it('并发调用合并成同一次 sweep，不叠加', async () => {
      setup({ dockerPrune: false, imageRetention: false });
      const [a, b, c] = await Promise.all([janitor.sweep(), janitor.sweep(), janitor.sweep()]);
      // 合并 = 三个调用拿到同一个 report 对象（而不是各跑一轮各出一份）
      expect(a).toBe(b);
      expect(b).toBe(c);
    });

    it('合并窗口结束后仍能再跑新的一轮', async () => {
      setup({ dockerPrune: false, imageRetention: false });
      const first = await janitor.sweep();
      const second = await janitor.sweep();
      expect(second).not.toBe(first);
    });

    it('TTL 清理被关掉时也记得下摘要——回收跑了就必须留证', async () => {
      // 此前摘要写在提前 return 之后，janitor 一关，/api/janitor/state 永远
      // lastSweep:null，正好废掉「回收是否在工作」的证据。
      setup({ enabled: false, dockerPrune: false, imageRetention: false });
      mockDiskState = { totalBytes: 100, freeBytes: 30 }; // 70% -> ok
      await janitor.sweep();
      const last = janitor.getSnapshot().lastSweep;
      expect(last).not.toBeNull();
      expect(last!.diskTier).toBe('ok');
      expect(last!.removedBranches).toBe(0);
    });
  });

  describe('回收失败必须带原因（2026-07-27 实测：只报 failed:1 等于没说）', () => {
    it('镜像删除失败时摘要带上原因样本，成功时不带这个字段', async () => {
      setup({ dockerPrune: false });
      // 注入一个「列得出、删不掉」的镜像：台账里有它确立仓库归属，rmi 必失败
      const img = 'ghcr.io/acme/api:sha-' + '0'.repeat(40);
      const failing = new JanitorService(
        stateService,
        { enabled: false, worktreeTTLDays: 7, diskWarnPercent: 80, sweepIntervalSeconds: 3600, dockerPrune: false },
        '/tmp/wt',
        clock,
        mockDiskUsage,
        async () => ({ ran: true, reclaimed: [], errors: [] }),
        {
          listImages: async () => [img],
          listInUseImages: async () => [],
          removeImage: async () => 'Error response from daemon: conflict: unable to delete',
        },
      );
      // 台账为空 = 无归属仓库，按安全边界一个都不删，也就没有失败可报
      const noCandidate = await failing.sweep();
      expect(noCandidate.imageRetention?.failed).toHaveLength(0);
      expect(failing.getSnapshot().lastSweep!.imageRetention!.failureSamples).toBeUndefined();

      // 台账里放一代同仓库镜像：确立归属，宿主上那个台账外的镜像成为候选
      stateService.addBranch(makeBranch('b1', 1));
      stateService.addDeploymentVersion({
        id: 'dv_1', projectId: 'default', branchId: 'b1', commitSha: 'c1', configHash: 'h1',
        profiles: [{
          profileId: 'api', name: 'api', artifactImage: 'ghcr.io/acme/api:sha-' + '1'.repeat(40),
          artifactKind: 'prebuilt-image', reusable: true, containerPort: 3000,
        }],
        migrations: [], capabilities: [], createdByRunId: 'run1',
        createdAt: new Date('2026-07-27T00:00:00Z').toISOString(),
      });
      const withCandidate = await failing.sweep();
      expect(withCandidate.imageRetention!.failed).toHaveLength(1);
      const samples = failing.getSnapshot().lastSweep!.imageRetention!.failureSamples;
      expect(samples).toHaveLength(1);
      // 原因必须能定位到具体镜像与 docker 的原话，而不是一个孤零零的数字
      expect(samples![0]).toContain(img);
      expect(samples![0]).toContain('unable to delete');
    });
  });

  describe('回收结果可观测（2026-07-27 复盘）', () => {
    it.each([
      ['ID  RECLAIMABLE  SIZE\nTotal:\t0B', 0, 'completed', 0],
      ['Total reclaimed space: 3.2GB', 0, 'completed', 3_200_000_000],
      ['Total: 1.5MiB\n', 0, 'completed', 1_572_864],
      ['partial-output', 0, 'unconfirmed', null],
      ['Total: 9GB', 1, 'failed', null],
    ] as const)('reports builder cache separately and bounds the command for %s / %i', async (stdout, exitCode, status, bytes) => {
      const calls: string[] = [];
      const { dockerPrune } = createJanitorDockerAdapters({ exec: async (command, options) => {
        const words = command.replace(/'/g, '');
        calls.push(words);
        expect(options?.executionLane).toBe('operation');
        return words.includes('builder')
          ? { stdout, exitCode, stderr: 'private-docker-context' }
          : { stdout: 'Total reclaimed space: 7GB', exitCode: 0, stderr: '' };
      } });
      const service = new JanitorService(stateService, { ...defaultConfig, enabled: false },
        '/tmp/wt', clock, mockDiskUsage, dockerPrune);
      await service.sweep();
      expect(calls.filter(s => s.includes('builder'))).toEqual(['docker builder prune -f --keep-storage 10GB']);
      expect(calls.join(' ')).not.toMatch(/--all| -a |volume|container prune/);
      const full = service.getSnapshot().lastFullSweep!;
      expect(full.builderCache).toEqual({ status, reportedBytes: bytes, keepStorage: '10GB' });
      expect(JSON.stringify(full)).not.toContain('private-docker-context');
      expect(full.errors > 0).toBe(status !== 'completed');
    });

    it('sweep 后快照带上本轮摘要——外部据此确认回收是否真的在跑', async () => {
      setup({ dockerPrune: false, imageRetention: false });
      expect(janitor.getSnapshot().lastSweep).toBeNull();
      mockDiskState = { totalBytes: 100, freeBytes: 12 }; // 88% -> reclaim
      await janitor.sweep();
      const last = janitor.getSnapshot().lastSweep;
      expect(last).not.toBeNull();
      expect(last!.diskTier).toBe('reclaim');
      expect(last!.removedBranches).toBe(0);
      // 两项回收都关掉时如实报 null，而不是假装跑过
      expect(last!.imageRetention).toBeNull();
      expect(last!.dockerPrune).toBeNull();
      expect(last!.builderCache).toBeNull();
    });
  });
});

describe('装配接线：scheduler 的固定名单必须传进 janitor（Codex PR #1273 P1）', () => {
  it('index.ts 构造 JanitorService 时把 scheduler.pinnedBranches 透进 janitor config', () => {
    const src = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/index.ts'),
      'utf-8',
    );
    const ctor = src.slice(src.indexOf('new JanitorService('), src.indexOf('new JanitorService(') + 500);
    // 只配在 scheduler 那侧的 pin，必须同时挡住降温与 janitor 删除；
    // 少了这行接线，按文档 pin 住的分支 TTL 到期照样被删。
    expect(ctor).toContain('config.scheduler?.pinnedBranches');
  });
});
