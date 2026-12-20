import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateService } from '../../src/services/state.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { ScheduledJobService } from '../../src/services/scheduled-job-service.js';
import type { ExecOptions, ExecResult, IShellExecutor, Project, ScheduledJob } from '../../src/types.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
describe('ScheduledJobService', () => {
  let tmpDir: string;
  let stateService: StateService;
  let shell: MockShellExecutor;
  let service: ScheduledJobService;
  const onFailure = vi.fn();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-scheduled-job-'));
    stateService = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
    stateService.load();
    const project: Project = {
      id: 'demo',
      slug: 'demo',
      name: 'Demo',
      kind: 'git',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    stateService.addProject(project);
    shell = new MockShellExecutor();
    onFailure.mockReset();
    service = new ScheduledJobService({
      onFailure,
      stateService,
      shell,
      config: { masterPort: 9900, repoRoot: tmpDir },
      // release 端口是必填依赖（刻意的：可选会让「忘记接线」静默通过）。
      // 本套件不测发布动作，给一个「一被调用就说明测错了」的哑实现。
      release: {
        isTargetBusy: () => ({ busy: false }),
        preflight: async () => { throw new Error('本套件不应触发发布前检查'); },
        startRelease: async () => { throw new Error('本套件不应触发发布'); },
        startRollback: async () => { throw new Error('本套件不应触发回滚'); },
        getRun: () => undefined,
      },
    });
  });

  describe('projectUpcomingRuns：待触发序列锚在已存的 nextRunAt 上', () => {
    /*
     * Codex #1471 P2。interval 的 computeNextRunAt 是「from + 间隔」，
     * 拿 now 当起点会把真正的下一次算成一个整间隔之后：一个每小时的任务
     * 若还有 10 分钟到期，第一个待触发点被画到 60 分钟后，真正那次直接消失，
     * 时间轴右半边所有点整体后移 50 分钟。
     * 红绿闭环：把路由改回 computeNextRuns(job.schedule, horizon, now)，
     * 或把本方法里的锚点分支删掉，第一条断言立刻红。
     */
    const now = new Date('2026-08-31T10:00:00.000Z');

    const mk = (over: Partial<ScheduledJob>): ScheduledJob => ({
      id: 'sjob_x',
      projectId: 'demo',
      name: 'x',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 60 },
      timeoutSeconds: 300,
      retryCount: 0,
      ...over,
    } as ScheduledJob);

    it('间隔任务：第一个点就是已存的 nextRunAt，不是 now + 一个间隔', () => {
      // 还有 10 分钟到期
      const job = mk({ nextRunAt: '2026-08-31T10:10:00.000Z' });
      const out = service.projectUpcomingRuns(job, 3, now);
      expect(out[0]).toBe('2026-08-31T10:10:00.000Z');
      expect(out[1]).toBe('2026-08-31T11:10:00.000Z');
      expect(out[2]).toBe('2026-08-31T12:10:00.000Z');
    });

    it('已存的 nextRunAt 已过期（调度器还没追上）时，退回从 now 起算', () => {
      const job = mk({ nextRunAt: '2026-08-31T09:00:00.000Z' });
      const out = service.projectUpcomingRuns(job, 2, now);
      expect(out[0]).toBe('2026-08-31T11:00:00.000Z');
    });

    it('每日任务：锚在当次之后顺延到第二天，不会把同一时刻算两遍', () => {
      const job = mk({
        schedule: { type: 'daily', timeOfDay: '18:00', timezone: 'UTC' },
        nextRunAt: '2026-08-31T18:00:00.000Z',
      });
      const out = service.projectUpcomingRuns(job, 3, now);
      expect(out).toEqual([
        '2026-08-31T18:00:00.000Z',
        '2026-09-01T18:00:00.000Z',
        '2026-09-02T18:00:00.000Z',
      ]);
    });

    it('停用的任务不给待触发序列', () => {
      expect(service.projectUpcomingRuns(mk({ enabled: false, nextRunAt: '2026-08-31T10:10:00.000Z' }), 3, now)).toEqual([]);
    });
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    vi.restoreAllMocks();
    delete process.env.CDS_TASK_SANDBOX_IMAGE;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('runs a command job and persists run history', async () => {
    shell.addResponsePattern(/docker run[\s\S]*echo sync-ok/, () => ({ stdout: 'sync-ok\n', stderr: '', exitCode: 0 }));
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_1',
      projectId: 'demo',
      name: '同步统计',
      enabled: true,
      schedule: { type: 'daily', timeOfDay: '02:00', timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'echo sync-ok' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('success');
    expect(run.log).toContain('sync-ok');
    expect(shell.commands).toHaveLength(1);
    expect(shell.commands[0]).toContain('docker run --rm');
    expect(shell.commands[0]).toContain('alpine:3');
    expect(shell.commands[0]).toContain(path.join('.cds', 'task-sandboxes', 'job_1', 'work'));
    expect(shell.commands[0]).toContain(':/workspace:rw');
    expect(shell.commands[0]).toContain('-w /workspace');
    expect(shell.cwds[0]).toBeUndefined();
    const runs = stateService.listScheduledJobRuns({ jobId: job.id });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
    const updated = stateService.getScheduledJob(job.id);
    expect(updated?.lastRunStatus).toBe('success');
    expect(updated?.nextRunAt).toMatch(/T/);
  });

  it('runs multiple actions in order and stores one combined run log', async () => {
    shell.addResponsePattern(/docker run[\s\S]*echo clean-ok/, () => ({ stdout: 'clean-ok\n', stderr: '', exitCode: 0 }));
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_multi',
      projectId: 'demo',
      name: '多动作任务',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      actions: [
        { id: 'pull', name: '拉取旧后台数据', type: 'command', command: 'echo pull-ok' },
        { id: 'clean', name: '清洗入库', type: 'command', command: 'echo clean-ok' },
      ],
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    shell.addResponsePattern(/docker run[\s\S]*echo pull-ok/, () => ({ stdout: 'pull-ok\n', stderr: '', exitCode: 0 }));
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('success');
    expect(shell.commands).toHaveLength(2);
    expect(run.log).toContain('[1/2] 拉取旧后台数据');
    expect(run.log).toContain('[2/2] 清洗入库');
    expect(run.log).toContain('pull-ok');
    expect(run.log).toContain('clean-ok');
  });

  it('stops later actions when an earlier action fails', async () => {
    onFailure.mockImplementationOnce(() => { throw new Error('collector unavailable'); });
    shell.addResponsePattern(/docker run[\s\S]*exit 7/, () => ({ stdout: '', stderr: 'pull failed\n', exitCode: 7 }));
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_multi_fail',
      projectId: 'demo',
      name: '失败停止',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      actions: [
        { id: 'pull', name: '拉取旧后台数据', type: 'command', command: 'exit 7' },
        { id: 'clean', name: '清洗入库', type: 'command', command: 'echo should-not-run' },
      ],
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('failed');
    expect(run.error).toContain('拉取旧后台数据');
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(run);
    expect(shell.commands).toHaveLength(1);
    expect(run.log).not.toContain('清洗入库');
  });

  it('does not retry commands or execute later actions after an ambiguous failure', async () => {
    let attempts = 0;
    shell.addResponsePattern(/docker run[\s\S]*flaky/, () => {
      attempts += 1;
      return attempts === 1
        ? { stdout: '', stderr: 'temporary failure\n', exitCode: 1 }
        : { stdout: 'recovered\n', stderr: '', exitCode: 0 };
    });
    shell.addResponsePattern(/docker run[\s\S]*after-retry/, () => ({ stdout: 'after-ok\n', stderr: '', exitCode: 0 }));
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_retry',
      projectId: 'demo',
      name: '重试任务',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      actions: [
        { id: 'flaky', name: '临时失败动作', type: 'command', command: 'flaky' },
        { id: 'next', name: '后续动作', type: 'command', command: 'after-retry' },
      ],
      timeoutSeconds: 30,
      retryCount: 1,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('failed');
    expect(attempts).toBe(1);
    expect(shell.commands).toHaveLength(1);
    expect(run.steps?.[1].status).toBe('not-run');
  });

  it('uses one timeout budget across all actions in a run', async () => {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    shell.addResponsePattern(/docker run[\s\S]*budget-one/, (_match, options) => {
      expect(options?.timeout).toBe(1000);
      nowMs += 750;
      return { stdout: 'one\n', stderr: '', exitCode: 0 };
    });
    shell.addResponsePattern(/docker run[\s\S]*budget-two/, (_match, options) => {
      expect(options?.timeout).toBe(250);
      return { stdout: 'two\n', stderr: '', exitCode: 0 };
    });
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_timeout_budget',
      projectId: 'demo',
      name: '总超时预算',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      actions: [
        { id: 'one', name: '第一步', type: 'command', command: 'budget-one' },
        { id: 'two', name: '第二步', type: 'command', command: 'budget-two' },
      ],
      timeoutSeconds: 1,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('success');
    expect(shell.commands).toHaveLength(2);
  });

  it('skips a due scheduled job when it is already running', async () => {
    shell.addResponsePattern(/docker run[\s\S]*slow/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_2',
      projectId: 'demo',
      name: '慢任务',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'slow' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({ ...job, nextRunAt: '2026-01-01T00:00:00.000Z' });

    const first = service.runJob(job.id, 'manual');
    const skipped = await service.runJob(job.id, 'schedule');
    await first;

    expect(skipped.status).toBe('skipped');
    expect(skipped.log).toContain('并发策略跳过');
  });

  it('does not overwrite job status when a manual run is skipped by concurrency policy', async () => {
    let releaseExec: ((result: ExecResult) => void) | null = null;
    const blockingShell: IShellExecutor = {
      exec(): Promise<ExecResult> {
        return new Promise((resolve) => {
          releaseExec = resolve;
        });
      },
    };
    service = new ScheduledJobService({
      stateService,
      shell: blockingShell,
      config: { masterPort: 9900, repoRoot: tmpDir },
    });
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_skip_status',
      projectId: 'demo',
      name: '跳过不覆盖状态',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'slow' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({ ...job, lastRunStatus: 'success', lastRunId: 'previous-run' });

    const first = service.runJob(job.id, 'manual');
    await vi.waitFor(() => expect(releaseExec).not.toBeNull());
    const skipped = await service.runJob(job.id, 'manual');
    expect(stateService.getScheduledJob(job.id)?.lastRunId).toBe('previous-run');
    releaseExec?.({ stdout: 'ok\n', stderr: '', exitCode: 0 });
    await first;

    expect(skipped.status).toBe('skipped');
    expect(stateService.getScheduledJob(job.id)?.lastRunStatus).toBe('success');
  });

  it('claims a due scheduled occurrence before awaiting a long-running job', async () => {
    let releaseExec: ((result: ExecResult) => void) | null = null;
    const blockingShell: IShellExecutor & { commands: string[] } = {
      commands: [],
      exec(command: string, _options?: ExecOptions): Promise<ExecResult> {
        this.commands.push(command);
        return new Promise((resolve) => {
          releaseExec = resolve;
        });
      },
    };
    service = new ScheduledJobService({
      stateService,
      shell: blockingShell,
      config: { masterPort: 9900, repoRoot: tmpDir },
    });
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_claim_due',
      projectId: 'demo',
      name: '提前声明调度',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'slow' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({ ...job, nextRunAt: '2026-01-01T00:00:00.000Z' });

    const firstTick = service.tick(new Date('2026-01-01T00:00:00.000Z'));
    await vi.waitFor(() => expect(blockingShell.commands.length).toBeGreaterThan(0));
    await service.tick(new Date('2026-01-01T00:00:30.000Z'));
    releaseExec?.({ stdout: 'done\n', stderr: '', exitCode: 0 });
    await firstTick;

    const runs = stateService.listScheduledJobRuns({ jobId: job.id });
    expect(blockingShell.commands).toHaveLength(1);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('success');
  });

  it('does not execute a due job paused at its durability barrier while another job runs', async () => {
    let releaseExec: ((result: ExecResult) => void) | null = null;
    const blockingShell: IShellExecutor & { commands: string[] } = {
      commands: [],
      exec(command: string, _options?: ExecOptions): Promise<ExecResult> {
        this.commands.push(command);
        if (!command.includes('first-slow')) return Promise.resolve({ stdout: 'unexpected\n', stderr: '', exitCode: 0 });
        return new Promise((resolve) => {
          releaseExec = resolve;
        });
      },
    };
    service = new ScheduledJobService({
      stateService,
      shell: blockingShell,
      config: { masterPort: 9900, repoRoot: tmpDir },
    });
    const firstJob: ScheduledJob = service.normalizeJob({
      id: 'job_first_due',
      projectId: 'demo',
      name: '先执行任务',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'first-slow' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const disabledDuringTick: ScheduledJob = service.normalizeJob({
      id: 'job_disabled_during_tick',
      projectId: 'demo',
      name: '执行前被禁用',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'should-not-run' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({ ...firstJob, nextRunAt: '2026-01-01T00:00:00.000Z' });
    stateService.upsertScheduledJob({ ...disabledDuringTick, nextRunAt: '2026-01-01T00:00:00.000Z' });

    // 不同任务不再串行等待；把存储回执延迟在第二个任务自身的外部动作之前。
    let resumeClaim!: () => void;
    const claimReceipt = new Promise<void>(resolve => { resumeClaim = resolve; });
    let claimHeld = false;
    const originalFlush = stateService.flush.bind(stateService);
    vi.spyOn(stateService, 'flush').mockImplementation(async () => {
      if (!claimHeld && stateService.listScheduledJobRuns({ jobId: disabledDuringTick.id }).some(run => run.status === 'running')) {
        claimHeld = true; await claimReceipt;
      }
      await originalFlush();
    });
    const tick = service.tick(new Date('2026-01-01T00:00:00.000Z'));
    try {
      await vi.waitFor(() => { expect(blockingShell.commands).toHaveLength(1); expect(claimHeld).toBe(true); });
      stateService.upsertScheduledJob({ ...stateService.getScheduledJob(disabledDuringTick.id)!, enabled: false, nextRunAt: null });
      resumeClaim(); releaseExec?.({ stdout: 'done\n', stderr: '', exitCode: 0 }); await tick;
      expect(blockingShell.commands).toHaveLength(1);
      expect(blockingShell.commands[0]).toContain('first-slow');
      expect(stateService.listScheduledJobRuns({ jobId: disabledDuringTick.id })).toMatchObject([{ status: 'skipped' }]);
      expect(stateService.getScheduledJob(disabledDuringTick.id)).toMatchObject({ enabled: false, nextRunAt: null });
    } finally {
      resumeClaim(); releaseExec?.({ stdout: 'done\n', stderr: '', exitCode: 0 }); await tick;
    }
  });

  it('does not run a stale due snapshot that another tick already claimed', async () => {
    let releaseFirst: ((result: ExecResult) => void) | null = null;
    const blockingShell: IShellExecutor & { commands: string[] } = {
      commands: [],
      exec(command: string, _options?: ExecOptions): Promise<ExecResult> {
        this.commands.push(command);
        if (command.includes('first-slow')) {
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({ stdout: 'second\n', stderr: '', exitCode: 0 });
      },
    };
    service = new ScheduledJobService({
      stateService,
      shell: blockingShell,
      config: { masterPort: 9900, repoRoot: tmpDir },
    });
    const firstJob: ScheduledJob = service.normalizeJob({
      id: 'job_stale_first',
      projectId: 'demo',
      name: '阻塞任务',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'first-slow' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const secondJob: ScheduledJob = service.normalizeJob({
      id: 'job_stale_second',
      projectId: 'demo',
      name: '只应执行一次',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'second-once' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({ ...firstJob, nextRunAt: '2026-01-01T00:00:00.000Z' });
    stateService.upsertScheduledJob({ ...secondJob, nextRunAt: '2026-01-01T00:00:00.000Z' });

    const firstTick = service.tick(new Date('2026-01-01T00:00:00.000Z'));
    await vi.waitFor(() => expect(blockingShell.commands.length).toBeGreaterThan(0));
    await service.tick(new Date('2026-01-01T00:00:30.000Z'));
    releaseFirst?.({ stdout: 'first\n', stderr: '', exitCode: 0 });
    await firstTick;

    expect(blockingShell.commands.filter((command) => command.includes('second-once'))).toHaveLength(1);
    expect(stateService.listScheduledJobRuns({ jobId: secondJob.id })).toHaveLength(1);
  });

  it('preserves pending automatic schedule when an interval job is run manually', async () => {
    shell.addResponsePattern(/docker run[\s\S]*manual-test/, () => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }));
    const nextRunAt = '2026-01-01T00:05:00.000Z';
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_manual_preserve',
      projectId: 'demo',
      name: '手动测试不挪计划',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 10, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'manual-test' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({ ...job, nextRunAt });

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('success');
    expect(stateService.getScheduledJob(job.id)?.nextRunAt).toBe(nextRunAt);
  });

  it('does not start or repeatedly run jobs with invalid persisted daily schedules', async () => {
    const badJob: ScheduledJob = {
      id: 'job_bad_daily',
      projectId: 'demo',
      name: '坏调度',
      enabled: true,
      schedule: { type: 'daily', timeOfDay: 'bad', timezone: 'Invalid/Zone' },
      target: { type: 'command', command: 'should-not-run' },
      actions: [{ id: 'bad', name: '坏动作', type: 'command', command: 'should-not-run' }],
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      nextRunAt: null,
    };
    stateService.upsertScheduledJob(badJob);

    expect(() => service.start()).not.toThrow();
    service.stop();
    await service.tick(new Date('2026-01-01T00:00:00.000Z'));

    expect(shell.commands).toHaveLength(0);
    expect(stateService.listScheduledJobRuns({ jobId: badJob.id })).toHaveLength(0);
  });

  it('keeps later due jobs running when one due job fails during claim', async () => {
    const originalComputeNextRunAt = service.computeNextRunAt.bind(service);
    vi.spyOn(service, 'computeNextRunAt').mockImplementation((schedule, from) => {
      if (schedule.type === 'interval' && schedule.intervalMinutes === 13) {
        throw new Error('bad schedule');
      }
      return originalComputeNextRunAt(schedule, from);
    });
    shell.addResponsePattern(/docker run[\s\S]*healthy/, () => ({ stdout: 'healthy\n', stderr: '', exitCode: 0 }));
    const badJob: ScheduledJob = service.normalizeJob({
      id: 'job_bad_claim',
      projectId: 'demo',
      name: '认领失败',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'bad' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const healthyJob: ScheduledJob = service.normalizeJob({
      id: 'job_after_bad_claim',
      projectId: 'demo',
      name: '后续正常',
      enabled: true,
      schedule: { type: 'interval', intervalMinutes: 1, timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'healthy' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({
      ...badJob,
      schedule: { type: 'interval', intervalMinutes: 13, timezone: 'Asia/Shanghai' },
      nextRunAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob({ ...healthyJob, nextRunAt: '2026-01-01T00:00:00.000Z' });

    await service.tick(new Date('2026-01-01T00:00:00.000Z'));

    expect(shell.commands).toHaveLength(1);
    expect(shell.commands[0]).toContain('healthy');
  });

  it('checks a command target without creating run history', async () => {
    shell.addResponsePattern(/docker run[\s\S]*echo check-ok/, () => ({ stdout: 'check-ok\n', stderr: '', exitCode: 0 }));

    const result = await service.checkTarget({ type: 'command', command: 'echo check-ok' }, 30);

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.log).toContain('check-ok');
    expect(shell.commands[0]).toContain(path.join('.cds', 'task-sandboxes', 'check-'));
    expect(shell.commands[0]).toContain(':/workspace:rw');
    expect(stateService.listScheduledJobRuns()).toHaveLength(0);
  });

  it('reports failed command target checks', async () => {
    shell.addResponsePattern(/docker run[\s\S]*exit 2/, () => ({ stdout: '', stderr: 'failed\n', exitCode: 2 }));

    const result = await service.checkTarget({ type: 'command', command: 'exit 2' }, 30);

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(result.error).toContain('退出码 2');
    expect(result.log).toContain('failed');
  });

  it('runs command targets from a relative directory inside the sandbox', async () => {
    shell.addResponsePattern(/docker run[\s\S]*pwd/, () => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }));
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_relative_cwd',
      projectId: 'demo',
      name: '相对目录',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'pwd', cwd: 'nested/work' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    await service.runJob(job.id, 'manual');

    const expectedCwd = fs.realpathSync.native(path.join(tmpDir, '.cds', 'task-sandboxes', 'job_relative_cwd', 'work', 'nested', 'work'));
    expect(fs.existsSync(expectedCwd)).toBe(true);
    expect(shell.commands[0]).toContain(`${fs.realpathSync.native(path.join(tmpDir, '.cds', 'task-sandboxes', 'job_relative_cwd', 'work'))}:/workspace:rw`);
    expect(shell.commands[0]).toContain("-w /workspace/nested/work");
  });

  it('fails command targets that request an absolute cwd', async () => {
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_abs_cwd',
      projectId: 'demo',
      name: '绝对目录',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'pwd', cwd: '/tmp' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('failed');
    expect(run.error).toContain('相对路径');
    expect(shell.commands).toHaveLength(0);
  });

  it('fails command targets that try to traverse outside the sandbox', async () => {
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_traverse_cwd',
      projectId: 'demo',
      name: '跳出目录',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'pwd', cwd: '../outside' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('failed');
    expect(run.error).toContain('不能跳出 sandbox');
    expect(shell.commands).toHaveLength(0);
  });

  it('fails command targets when cwd is a symlink escaping the sandbox', async () => {
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside);
    const sandboxWork = path.join(tmpDir, '.cds', 'task-sandboxes', 'job_symlink_cwd', 'work');
    fs.mkdirSync(sandboxWork, { recursive: true });
    fs.symlinkSync(outside, path.join(sandboxWork, 'escape'), 'dir');
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_symlink_cwd',
      projectId: 'demo',
      name: '符号链接',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'pwd', cwd: 'escape' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('failed');
    expect(run.error).toContain('符号链接跳出 sandbox');
    expect(shell.commands).toHaveLength(0);
  });

  it('wraps destructive absolute-path commands inside the docker sandbox', async () => {
    shell.addResponsePattern(/docker run[\s\S]*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const job: ScheduledJob = service.normalizeJob({
      id: 'job_destructive',
      projectId: 'demo',
      name: '危险命令',
      enabled: true,
      schedule: { type: 'manual', timezone: 'Asia/Shanghai' },
      target: { type: 'command', command: 'rm -rf /tmp/outside-file' },
      timeoutSeconds: 30,
      retryCount: 0,
      concurrencyPolicy: 'skip',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    stateService.upsertScheduledJob(job);

    const run = await service.runJob(job.id, 'manual');

    expect(run.status).toBe('success');
    expect(shell.commands[0]).toContain('docker run --rm');
    expect(shell.commands[0]).toContain("sh -lc 'rm -rf /tmp/outside-file'");
    expect(shell.cwds[0]).toBeUndefined();
  });

  it('allows overriding the sandbox image by environment variable', async () => {
    process.env.CDS_TASK_SANDBOX_IMAGE = 'node:20-alpine';
    shell.addResponsePattern(/docker run[\s\S]*/, () => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }));
    const result = await service.checkTarget({ type: 'command', command: 'node -v' }, 30);

    expect(result.ok).toBe(true);
    expect(shell.commands[0]).toContain('node:20-alpine');
  });
});
