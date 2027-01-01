import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { needsMapMainCheck, pendingMapRelease, type MapMainEvidence } from './map-main-release.js';
import type { StateService } from './state.js';
import type {
  BranchEntry,
  CdsConfig,
  IShellExecutor,
  ReleaseRun,
  ReleaseRunStatus,
  ScheduledJob,
  ScheduledJobAction,
  ScheduledJobRunStep,
  ScheduledJobRun,
  ScheduledJobSchedule,
  ScheduledJobTarget,
} from '../types.js';
import type { CdsEventType } from './cds-events-bus.js';
import { buildPreviewUrlForProject } from './comment-template.js';
import { isReleaseRunTerminal, isSuccessfulReleaseRun } from './release-retention.js';
import { isTimerDrivenSchedule, selectPushRuleJobs, type PushRuleContext } from './release-push-rules.js';
import type { ReleasePreflightResult, ReleaseStartInput, ReleaseTargetBusyState } from './release-service.js';
import { observeScheduledJobs, scheduleGraceMs, scheduledJobHealth, validateJobReports } from './scheduled-job-health.js';
import { workloadCgroupArgv } from './workload-cgroup.js';

/**
 * 定时发布需要的**最小** ReleaseService 面。ReleaseService 结构上天然满足它。
 *
 * 刻意只留这几个方法：调度器不许自己判「目标忙不忙」（那是 isTargetBusy 的独占职责），
 * 也不许自己 new 一个 ReleaseService —— 每多一个实例就多一张互不可见的 inFlight 表，
 * settling 判定会当场失明。debt #6 记录的「路由侧自建了第二个」已于 2026-07-29 收敛，
 * 全进程只剩 server.ts 那一个实例，守卫见 release-service-single-instance.test.ts。
 */
export interface ScheduledJobReleasePort {
  isTargetBusy(targetId: string): ReleaseTargetBusyState;
  preflight(input: ReleaseStartInput): Promise<ReleasePreflightResult>;
  startRelease(input: ReleaseStartInput): Promise<ReleaseRun>;
  startRollback(releaseId: string, operator?: string, targetReleaseId?: string): Promise<ReleaseRun>;
  getRun(releaseId: string): ReleaseRun | undefined;
}

export interface ScheduledJobServiceDeps {
  onFailure?: (run: ScheduledJobRun) => void;
  stateService: StateService;
  shell: IShellExecutor;
  config: Pick<CdsConfig, 'masterPort' | 'repoRoot'>
    & Partial<Pick<CdsConfig, 'dockerNetwork' | 'previewDomain' | 'rootDomains'>>;
  /**
   * **必填**，不许写成可选。写成可选的话「忘记接线」照样编译通过，release 动作
   * 静默退化成一种永远失败的动作类型 —— 这正是本仓库反复栽的「链路只建到一半」。
   */
  release: ScheduledJobReleasePort;
  mapMain?: MapMainEvidence;
  /** 事件出口（晚绑定）。server.ts 传 cdsEventsBus.publish；不传则治理事件无人接收。 */
  publishEvent?: (type: CdsEventType, data: unknown) => void;
  /** 轮询发布终态的间隔，测试注入小值。 */
  releasePollIntervalMs?: number;
  /** 自动回滚撞上 settling 时的退避间隔，测试注入小值。 */
  rollbackRetryIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ScheduledJobTargetCheckResult {
  /** 逐个动作的结果。只有整单执行（executeActions）会填，单点检测不填。 */
  steps?: ScheduledJobRunStep[];
  ok: boolean;
  exitCode?: number;
  httpStatus?: number;
  log: string;
  error?: string;
  /**
   * 「本次不执行」而不是「执行失败」。任一动作 skip 即整单 skip，后续动作不再跑 ——
   * 发布被跳过时，后面那些「通知 / 清理」动作的前提已经不成立了。
   */
  skipped?: boolean;
  releaseId?: string;
  releaseStatus?: ReleaseRunStatus;
}

/** 一次动作执行的语境。check = 试运行（安全红线：release 只跑预检，绝不真发）。 */
interface ScheduledJobExecutionContext {
  trigger?: ScheduledJobRun['trigger'];
  interval?: boolean;
  mode: 'run' | 'check';
  jobId?: string;
  runId?: string;
  /**
   * 事件驱动规则（schedule.type = 'push'）本次真正被推的那个分支。
   *
   * push 规则存的是分支 **glob**（`release/*`），不是某一个固定分支——真正要发
   * 哪个分支只有事件发生时才知道。所以这里由 runPushRules 现场带下来，覆盖
   * action.source 里那个占位值。不覆盖的话，`release/*` 这条规则不管哪个
   * release 分支被推，发的永远是建规则时选中的那一个——**发错分支**，
   * 而且日志里看着一切正常。
   */
  overrideBranchId?: string;
  /**
   * 事件驱动规则本次要发的那个 commit（push payload 的 `after`）。
   *
   * 规则的路径过滤是按这个 commit 的改动清单判的，所以它必须一路传到
   * `expectedCommitSha` 去做 fail-closed 钳制。不钉住的话，发布会去读分支的
   * **当前** commit：两次 push 挨得近时，第一个事件把第二个 commit 发出去，
   * 而后者的路径过滤从没被评估过——日志里一切正常，发的却是没被授权的版本。
   */
  overrideCommitSha?: string;
}

export interface NormalizeScheduledJobOptions {
  preserveNextRunAt?: boolean;
}

const DEFAULT_TICK_MS = 30_000;
const MAX_LOG_CHARS = 24_000;
const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_COMMAND_SANDBOX_IMAGE = 'alpine:3';
const DEFAULT_RELEASE_POLL_INTERVAL_MS = 3_000;
const DEFAULT_ROLLBACK_RETRY_INTERVAL_MS = 1_000;
const ROLLBACK_RETRY_ATTEMPTS = 10;

/**
 * 含 release 动作的任务连续失败几次就自动停用。
 *
 * 为什么只对 release：一条会往生产打的规则反复失败还继续按点重放，是在拿生产做重试；
 * 而 http/command 任务加自动停用会改变存量行为（今天的失败只是记一条红），本轮不动。
 */
export const RELEASE_JOB_FAILURE_DISABLE_THRESHOLD = 2;

/** 定时发布的操作人命名，遵循 actor-resolver 的 `system:` 前缀约定，可与手动发布区分。 */
export function scheduledReleaseOperator(jobId: string): string {
  return `system:scheduled-job:${jobId}`;
}

const DAILY_STATS_DAYS = 30;

/** 把一次有结论的运行计入当天，只留最近 30 天。同一次运行重复落库不重复计数由调用点保证。 */
export function countRunByDay(
  stats: ScheduledJob['dailyStats'],
  run: Pick<ScheduledJobRun, 'status' | 'queuedAt'>,
  timezone = 'Asia/Shanghai',
): ScheduledJob['dailyStats'] {
  if (run.status !== 'success' && run.status !== 'failed' && run.status !== 'skipped') return stats;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(run.queuedAt));
  const current = stats?.[day] || { success: 0, failed: 0, skipped: 0 };
  const next = { ...stats, [day]: { ...current, [run.status]: current[run.status] + 1 } };
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)).slice(-DAILY_STATS_DAYS));
}

export class ScheduledJobService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = new Set<string>();
  private pending = new Map<string, Promise<ScheduledJobRun>>();

  constructor(private readonly deps: ScheduledJobServiceDeps) {}

  start(): void {
    if (this.timer) return;
    this.reconcileNextRunAt();
    // createServer 此时尚未监听；启动只核实中断记录，执行仍走原调度轮次。
    void this.reconcileInterruptedRuns().catch(err => console.error('[scheduled-jobs] startup:', err));
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        console.error('[scheduled-jobs] tick failed:', (err as Error).message);
      });
    }, DEFAULT_TICK_MS);
    this.timer.unref?.();
    console.log(`[scheduled-jobs] started (tick=${Math.round(DEFAULT_TICK_MS / 1000)}s)`);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 事件驱动的「自动发布规则」入口：GitHub webhook 命中分支后调这里。
   *
   * 与定时任务共用 runJob，所以并发（isTargetBusy）、审批、失败回滚、运行记录
   * 全部复用同一套，不另起执行器。
   *
   * **绝不向上抛**：这条链路挂在 webhook 处理里，一条规则配错不该把整个
   * push 的建分支/部署一起打掉。失败只记日志，返回真正跑起来的规则数。
   */
  async runPushRules(ctx: PushRuleContext): Promise<number> {
    const matched = selectPushRuleJobs(this.deps.stateService.listScheduledJobs(), ctx);
    if (matched.length === 0) return 0;
    // 本次被推的那个分支在 CDS 里对应哪条记录。规则存的是 glob，发的必须是这一个。
    const branch = this.deps.stateService.findBranchByProjectAndName(ctx.projectId, ctx.branch);
    if (!branch) {
      console.warn(
        `[scheduled-jobs] ${matched.length} 条规则命中 ${ctx.branch}，但该分支在 CDS 里还没有记录，本次不发`,
      );
      return 0;
    }
    // 事件已经过期：分支在 webhook 处理期间又被推了一次。
    //
    // 这时候本次事件不该再发——它的路径过滤评估的是 `ctx.commitSha` 那份改动清单，
    // 而分支上现在是另一个 commit。后来那次 push 会带着自己的事件进来，按自己的
    // 改动清单重新判一遍，该发它会发。
    //
    // 这里提前退出只是为了不制造噪声失败（下面还会把 commit 钉进 expectedCommitSha
    // 做 fail-closed 钳制，真正的兜底在那）：钳制失败会记一次 failed，而连续两次
    // failed 会自动停用这条规则——用一次正常的连推把好规则关掉，不划算。
    const branchCommit = (branch.pinnedCommit || branch.githubCommitSha || '').trim();
    const eventCommit = (ctx.commitSha || '').trim();
    if (eventCommit && branchCommit && eventCommit !== branchCommit) {
      console.warn(
        `[scheduled-jobs] ${matched.length} 条规则命中 ${ctx.branch}，但分支已前进到 ${branchCommit}`
        + `（本次事件是 ${eventCommit}），本次不发，交给新 commit 的事件处理`,
      );
      return 0;
    }
    let started = 0;
    for (const job of matched) {
      try {
        await this.runJob(job.id, 'push', {
          overrideBranchId: branch.id,
          ...(eventCommit ? { overrideCommitSha: eventCommit, requestKey: `push:${branch.id}:${eventCommit}` } : {}),
        });
        started += 1;
      } catch (err) {
        console.error('[scheduled-jobs] push 规则执行失败:', job.id, (err as Error).message);
      }
    }
    return started;
  }

  health(job: ScheduledJob, now = new Date()) {
    return scheduledJobHealth(job, this.deps.stateService.listScheduledJobRuns({ jobId: job.id, limit: 500 }), now);
  }

  async tick(now?: Date): Promise<void> {
    const observedAt = now || new Date();
    await this.reconcileInterruptedRuns();
    const due = this.deps.stateService.listScheduledJobs()
      .filter(job => job.enabled && isTimerDrivenSchedule(job.schedule) && !job.recoveryRequiredRunId && isJobDue(job, observedAt));
    // 不同任务先各自认领，再等待完成；不能把其他长任务的排队时间算成漏跑。
    await Promise.all(due.map(async job => {
      try {
        const latest = this.deps.stateService.getScheduledJob(job.id);
        const attemptAt = now || new Date();
        if (!latest?.enabled || latest.recoveryRequiredRunId || latest.nextRunAt !== job.nextRunAt || !isJobDue(latest, attemptAt)) return;
        await this.runJob(job.id, 'schedule', { scheduledFor: job.nextRunAt!, now: attemptAt });
      } catch (err) { console.error('[scheduled-jobs] job tick failed:', job.id, (err as Error).message); }
    }));
  }

  /** 重启后只标记未知结果，绝不重放可能已发生的外部副作用。 */
  private async reconcileInterruptedRuns(): Promise<void> {
    let changed = false;
    for (const job of this.deps.stateService.listScheduledJobs()) {
      if (this.running.has(job.id)) continue;
      const rows = this.deps.stateService.listScheduledJobRuns({ jobId: job.id, limit: 500 });
      const runs = [...new Map([job.lastScheduledRun, job.lastManualRequest, job.lastPushRun, ...rows].filter((r): r is ScheduledJobRun => Boolean(r)).map(r => [r.id, r])).values()];
      for (const run of runs.filter(r => r.status === 'running' || r.status === 'queued')) {
        run.status = 'failed'; run.failureKind = 'interrupted';
        run.error = '进程重启，外部执行结果未知；仅允许核实已有产物，禁止自动重放。';
        run.finishedAt = new Date().toISOString();
        this.deps.stateService.upsertScheduledJobRun(run);
        this.patchJobAfterRun(job, run);
        this.deps.stateService.upsertScheduledJob({ ...this.deps.stateService.getScheduledJob(job.id)!, recoveryRequiredRunId: run.id });
        changed = true;
      }
    }
    // 所有门先同步建立，再等待存储；首个慢写不能暴露后续任务的人工/事件执行窗口。
    if (changed) {
      // 重启标记只更新共享的 scheduledJobs 和 scheduledJobRuns。
      await this.deps.stateService.flush(null);
      this.publishHealthEvent();
    }
  }

  /** 安全恢复只验证已归档报告或已关联发布，不再次执行动作。 */
  async recoverRun(jobId: string, runId: string): Promise<ScheduledJobRun> {
    const job = this.deps.stateService.getScheduledJob(jobId);
    const run = this.deps.stateService.listScheduledJobRuns({ jobId, limit: 500 }).find(r => r.id === runId)
      || [job?.lastScheduledRun, job?.lastManualRequest, job?.lastPushRun].find(r => r?.id === runId);
    if (!job || !run || this.running.has(jobId) || run.status !== 'failed') throw new Error('运行不存在、未失败或仍在执行');
    if (run.failureKind === 'missed') throw new Error('漏跑批次没有执行，不能通过补报告标记为定时成功');
    this.running.add(jobId);
    try {
      if (run.phase !== 'validating' && (run.actionCount || 1) > 1) throw new Error('多动作任务尚未确认全部执行完成，不能只凭部分产物宣告恢复成功');
      if (run.completion) run.artifacts = await withTaskDeadline(validateJobReports(this.deps.stateService, run), Math.max(1, job.timeoutSeconds) * 1000);
      else if (!run.releaseId || !this.deps.release.getRun(run.releaseId) || !isSuccessfulReleaseRun(this.deps.release.getRun(run.releaseId)!)) throw new Error('没有可验证的产物或成功发布；不会自动重放');
      const verifiedAt = new Date().toISOString();
      run.recovery = { failureKind: run.failureKind, error: run.error, failedAt: run.finishedAt, verifiedAt };
      run.status = 'success'; run.failureKind = undefined; run.error = undefined;
      run.finishedAt = verifiedAt;
      run.durationMs = Math.max(0, Date.parse(verifiedAt) - Date.parse(run.startedAt || run.queuedAt));
      this.deps.stateService.upsertScheduledJobRun(run);
      this.patchJobAfterRun(job, run);
      const latest = this.deps.stateService.getScheduledJob(jobId);
      if (latest?.recoveryRequiredRunId === runId) this.deps.stateService.upsertScheduledJob({ ...latest, recoveryRequiredRunId: undefined });
      await this.deps.stateService.flush(job.projectId);
      return run;
    } finally { this.running.delete(jobId); }
  }

  runJob(jobId: string, trigger: ScheduledJobRun['trigger'], options: {
    overrideBranchId?: string; overrideCommitSha?: string; scheduledFor?: string; now?: Date; requestKey?: string;
  } = {}): Promise<ScheduledJobRun> {
    const key = options.requestKey || (trigger === 'schedule' ? `schedule:${options.scheduledFor || this.deps.stateService.getScheduledJob(jobId)?.nextRunAt}` : undefined);
    const pendingKey = `${jobId}:${key}`;
    if (key && this.pending.has(pendingKey)) return this.pending.get(pendingKey)!;
    const pending = this.executeJob(jobId, trigger, { ...options, requestKey: key });
    if (key) {
      this.pending.set(pendingKey, pending);
      void pending.finally(() => this.pending.delete(pendingKey)).catch(() => {});
    }
    return pending;
  }

  private async executeJob(
    jobId: string,
    trigger: ScheduledJobRun['trigger'],
    options: { overrideBranchId?: string; overrideCommitSha?: string; scheduledFor?: string; now?: Date; requestKey?: string } = {},
  ): Promise<ScheduledJobRun> {
    const job = this.deps.stateService.getScheduledJob(jobId);
    if (!job) throw new Error('任务不存在');
    if (trigger === 'manual' && options.requestKey) {
      const stamp = Number(options.requestKey.split(':')[0]);
      if (!/^\d{13}:[a-zA-Z0-9_.-]{8,100}$/.test(options.requestKey) || stamp > Date.now() + 60_000) throw new Error('手动幂等键必须为毫秒时间戳:随机标识');
      const last = job.lastManualRequest;
      if (last?.requestKey === options.requestKey) return last;
      if (last?.requestKey && stamp <= Number(last.requestKey.split(':')[0])) throw new Error('过期的幂等请求，禁止重放');
    }
    if (trigger === 'schedule' && options.requestKey && job.lastScheduledRun?.requestKey === options.requestKey) return job.lastScheduledRun;
    const previous = options.requestKey && this.deps.stateService.listScheduledJobRuns({ jobId, limit: 500 }).find(r => r.requestKey === options.requestKey);
    if (previous) return previous;
    if (trigger === 'push' && options.overrideBranchId && options.overrideCommitSha
      && job.lastPushCommits?.[options.overrideBranchId] === options.overrideCommitSha) {
      const duplicate = this.createRun(job, trigger, 'skipped');
      duplicate.log = '该分支版本已认领，重复事件不重放。'; duplicate.finishedAt = duplicate.queuedAt;
      this.deps.stateService.upsertScheduledJobRun(duplicate); return duplicate;
    }
    if (job.recoveryRequiredRunId) throw new Error('存在结果未知的运行，请先核实已有产物；禁止自动重放');

    if (trigger === 'schedule' && !job.enabled) {
      const skipped = this.createRun(job, trigger, 'skipped');
      skipped.finishedAt = skipped.queuedAt;
      skipped.durationMs = 0;
      skipped.log = '任务已禁用，本次调度跳过。';
      this.deps.stateService.upsertScheduledJobRun(skipped);
      return skipped;
    }

    if (this.running.has(job.id)) {
      const skipped = this.createRun(job, trigger, 'skipped');
      skipped.finishedAt = skipped.queuedAt;
      skipped.durationMs = 0;
      skipped.log = '上一次执行仍在运行，本次按并发策略跳过。';
      skipped.requestKey = options.requestKey;
      if (trigger === 'schedule') {
        this.claimScheduledOccurrence(job, skipped, options.scheduledFor, options.now || new Date());
        await this.deps.stateService.flush(job.projectId);
      } else {
        this.deps.stateService.upsertScheduledJobRun(skipped);
        if (trigger === 'manual' && options.requestKey) {
          this.deps.stateService.upsertScheduledJob({ ...job, lastManualRequest: { ...skipped } });
          await this.deps.stateService.flush(job.projectId);
        }
      }
      return skipped;
    }

    if (trigger === 'push' && options.overrideBranchId && !job.lastPushCommits?.[options.overrideBranchId] && Object.keys(job.lastPushCommits || {}).length >= 256) throw new Error('push 批次凭据已达上限，请人工归档来源分支后处理');
    const run = this.createRun(job, trigger, 'running');
    run.requestKey = options.requestKey;
    run.completion = job.completion ? structuredClone(job.completion) : undefined;
    run.phase = 'executing';
    run.actionCount = normalizeActions(job.actions, job.target).length;
    run.deadlineAt = new Date(Date.now() + Math.max(1, job.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS) * 1000).toISOString();
    if (trigger === 'schedule') {
      const now = options.now || new Date();
      const scheduledFor = this.claimScheduledOccurrence(job, run, options.scheduledFor, now);
      if (now.getTime() > Date.parse(scheduledFor) + scheduleGraceMs(job)) {
        run.status = 'failed'; run.failureKind = 'missed';
        run.error = '超过调度宽限时间，已记录漏跑；为避免重复副作用，不自动补跑。';
        run.finishedAt = now.toISOString();
        this.deps.stateService.upsertScheduledJobRun(run); this.patchJobAfterRun(job, run);
        await this.deps.stateService.flush(job.projectId); this.publishHealthEvent();
        return run;
      }
    }
    run.startedAt = new Date().toISOString();
    this.deps.stateService.upsertScheduledJobRun(run);
    this.running.add(job.id);
    if (trigger === 'manual' && options.requestKey) this.deps.stateService.upsertScheduledJob({ ...job, lastManualRequest: { ...run } });
    if (trigger === 'push') {
      const receipts = { ...job.lastPushCommits };
      if (options.overrideBranchId && options.overrideCommitSha) receipts[options.overrideBranchId] = options.overrideCommitSha;
      this.deps.stateService.upsertScheduledJob({ ...job, lastPushRun: { ...run }, lastPushCommits: receipts });
    }

    try {
      // 外部动作之前的持久化屏障；失败时绝不调用上游。
      await this.deps.stateService.flush(job.projectId);
      const current = this.deps.stateService.getScheduledJob(job.id);
      if (!current) throw new Error('任务已删除，停止执行');
      if (trigger !== 'manual' && !current.enabled) { run.status = 'skipped'; run.log = '持久化期间任务已暂停，停止执行。'; return run; }
      const result = await this.executeActions(
        job,
        Date.parse(run.deadlineAt!),
        Math.max(0, Math.floor(job.retryCount || 0)),
        options.overrideBranchId,
        options.overrideCommitSha,
        run.id,
        trigger,
      );
      run.exitCode = result.exitCode;
      run.httpStatus = result.httpStatus;
      if (result.steps) run.steps = result.steps;
      run.log = truncateLog(result.log);
      if (result.releaseId) run.releaseId = result.releaseId;
      if (result.releaseStatus) run.releaseStatus = result.releaseStatus;
      // skipped 不是 failed：目标忙 / 版本没变 / 等人确认，都是「本次不该跑」，
      // 记成失败会把连续失败计数推向自动停用，等于用噪声关掉一条好规则。
      run.status = result.skipped ? 'skipped' : result.ok ? 'success' : 'failed';
      if (run.status === 'failed') {
        run.error = result.error || `执行失败，退出码 ${result.exitCode ?? 'unknown'}`;
        run.failureKind = Date.now() >= Date.parse(run.deadlineAt!) ? 'timeout' : 'execution';
      }
      if (run.status === 'success' && run.completion) {
        run.phase = 'validating';
        // 验证完成前不允许把执行成功持久化为任务成功。
        run.status = 'running'; this.deps.stateService.upsertScheduledJobRun(run);
        await this.deps.stateService.flush(job.projectId);
        let error: unknown;
        do {
          try {
            const remaining = Date.parse(run.deadlineAt!) - Date.now();
            if (remaining <= 0) throw new Error('产物验证超过任务期限');
            run.artifacts = await withTaskDeadline(validateJobReports(this.deps.stateService, run), remaining); error = undefined; break;
          }
          catch (err) { error = err; }
          const remaining = Date.parse(run.deadlineAt!) - Date.now();
          if (remaining <= 0) break;
          await (this.deps.sleep || ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))))(Math.min(1000, remaining));
        } while (Date.now() < Date.parse(run.deadlineAt!));
        run.status = error ? 'failed' : 'success';
        if (error) { run.failureKind = 'artifact-invalid'; run.error = (error as Error).message; }
      }
    } catch (err) {
      run.status = 'failed';
      run.failureKind = Date.now() >= Date.parse(run.deadlineAt!) ? 'timeout' : 'execution';
      run.error = (err as Error).message;
      run.log = truncateLog((err as Error).stack || (err as Error).message);
    } finally {
      this.running.delete(job.id);
      run.finishedAt = new Date().toISOString();
      run.durationMs = run.startedAt ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : 0;
      this.deps.stateService.upsertScheduledJobRun(run);
      this.patchJobAfterRun(job, run);
      const uncertainWriteFailure = run.failureKind === 'execution' && normalizeActions(job.actions, job.target)
        .some(action => action.type === 'command' || (action.type === 'http' && action.method !== 'GET'));
      if (run.failureKind === 'timeout' || run.failureKind === 'artifact-invalid' || uncertainWriteFailure) {
        const latest = this.deps.stateService.getScheduledJob(job.id);
        if (latest) this.deps.stateService.upsertScheduledJob({ ...latest, recoveryRequiredRunId: run.id });
      }
      await this.deps.stateService.flush(job.projectId);
      if (run.status === 'failed') this.publishHealthEvent();
    }

    return run;
  }

  /**
   * 试运行。**安全红线**：http / command 是真执行（历史语义不变），但 release
   * 只跑发布前检查，绝不 startRelease —— 否则用户点一下「测试」就等于往生产发一次版。
   */
  async checkTarget(target: ScheduledJobTarget, timeoutSeconds: number): Promise<ScheduledJobTargetCheckResult> {
    return this.executeTarget(
      target,
      Math.max(1, timeoutSeconds || DEFAULT_TIMEOUT_SECONDS) * 1000,
      `check-${crypto.randomBytes(8).toString('hex')}`,
      { mode: 'check' },
    );
  }

  /**
   * 往后推算若干次触发时刻。
   *
   * 前端要在时间轴右半边画「待触发」的点，只有一个 nextRunAt 是不够的；
   * 让前端自己按 schedule 投影则等于把 isJobDue 的到期判定复制一份到浏览器，
   * 两边早晚漂移。所以序列由这里出，仍然只走 computeNextRunAt 一个判定源。
   */
  computeNextRuns(schedule: ScheduledJobSchedule, count: number, from = new Date()): string[] {
    const out: string[] = [];
    let cursor = from;
    for (let i = 0; i < Math.max(0, count); i += 1) {
      const next = this.computeNextRunAt(schedule, cursor);
      if (!next) break;
      const parsed = Date.parse(next);
      if (!Number.isFinite(parsed)) break;
      // 单调性由这里保证，而不是靠给游标加 1ms —— 那个偏移每步累加，
      // 第 N 个点会带 (N-1)ms 的漂移（实测第 3 个点是 ...:00.001Z）。
      // interval 本来就是 cursor + 间隔、daily 的 candidate <= from 会顺延到第二天，
      // 两者拿上一个时刻当游标都不会原地打转；真原地打转就在这里断开。
      if (parsed <= cursor.getTime() && out.length > 0) break;
      out.push(next);
      cursor = new Date(parsed);
    }
    return out;
  }

  /**
   * 时间轴右半边那串待触发点：必须锚在任务**已存的** nextRunAt 上，不能拿 now 起算。
   * interval 的 computeNextRunAt 是「from + 间隔」——一个每小时的任务若还有 10 分钟到期，
   * 从 now 起算会把第一个点画在 60 分钟后，真正的下一次直接消失，后面每个点整体后移 50 分钟。
   */
  projectUpcomingRuns(job: ScheduledJob, count: number, now = new Date()): string[] {
    if (!job.enabled || count <= 0) return [];
    const stored = Date.parse(job.nextRunAt || '');
    if (!Number.isFinite(stored) || stored <= now.getTime()) {
      return this.computeNextRuns(job.schedule, count, now);
    }
    const anchor = new Date(stored);
    return [anchor.toISOString(), ...this.computeNextRuns(job.schedule, count - 1, anchor)];
  }

  computeNextRunAt(schedule: ScheduledJobSchedule, from = new Date()): string | null {
    // manual 与 push 都没有「下一次运行时刻」：前者等人点，后者等事件。
    if (!isTimerDrivenSchedule(schedule)) return null;
    if (schedule.type === 'interval') {
      const minutes = Math.max(1, Math.floor(schedule.intervalMinutes || 1));
      return new Date(from.getTime() + minutes * 60_000).toISOString();
    }
    const tz = schedule.timezone || 'Asia/Shanghai';
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(schedule.timeOfDay || '');
    if (!match) return null;
    if (!isValidTimeZone(tz)) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    try {
      const parts = getZonedParts(from, tz);
      let candidate = zonedLocalToUtc(parts.year, parts.month, parts.day, hour, minute, tz);
      if (candidate <= from.getTime()) {
        const next = addDays(parts.year, parts.month, parts.day, 1);
        candidate = zonedLocalToUtc(next.year, next.month, next.day, hour, minute, tz);
      }
      return new Date(candidate).toISOString();
    } catch {
      return null;
    }
  }

  normalizeJob(job: ScheduledJob, options: NormalizeScheduledJobOptions = {}): ScheduledJob {
    const now = new Date().toISOString();
    const shouldPreserveNext = options.preserveNextRunAt;
    const next = !job.enabled
      ? null
      : shouldPreserveNext
        ? job.nextRunAt || null
        : this.computeNextRunAt(job.schedule, new Date());
    const actions = normalizeActions(job.actions, job.target);
    return {
      ...job,
      actions,
      target: actions[0],
      timeoutSeconds: Math.max(1, Math.floor(job.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS)),
      retryCount: Math.max(0, Math.floor(job.retryCount || 0)),
      concurrencyPolicy: 'skip',
      updatedAt: now,
      nextRunAt: next,
    };
  }

  private reconcileNextRunAt(): void {
    for (const job of this.deps.stateService.listScheduledJobs()) {
      if (!job.enabled || !isTimerDrivenSchedule(job.schedule)) continue;
      if (parseTimestamp(job.nextRunAt) !== null) continue;
      try {
        const createdAt = parseTimestamp(job.createdAt);
        const nextRunAt = this.computeNextRunAt(job.schedule, createdAt === null ? new Date() : new Date(createdAt));
        if (!nextRunAt) continue;
        this.deps.stateService.upsertScheduledJob({ ...job, nextRunAt });
      } catch (err) {
        console.error('[scheduled-jobs] reconcile failed:', job.id, (err as Error).message);
      }
    }
  }

  private createRun(job: ScheduledJob, trigger: ScheduledJobRun['trigger'], status: ScheduledJobRun['status']): ScheduledJobRun {
    return {
      id: `sjr_${crypto.randomBytes(8).toString('hex')}`,
      jobId: job.id,
      projectId: job.projectId,
      trigger,
      status,
      queuedAt: new Date().toISOString(),
    };
  }

  private patchJobAfterRun(job: ScheduledJob, run: ScheduledJobRun): void {
    if (run.status === 'failed') {
      try { this.deps.onFailure?.(run); } catch { /* keep the original job outcome */ }
    }
    const latest = this.deps.stateService.getScheduledJob(job.id);
    if (!latest) return;
    const latestPush = latest.lastPushRun || (run.trigger === 'push'
      ? this.deps.stateService.listScheduledJobRuns({ jobId: job.id, limit: 500 }).find(row => row.trigger === 'push') : undefined);
    // 连续失败棘轮：只对含 release 动作的任务生效，成功或跳过即清零。
    const guardsRelease = normalizeActions(latest.actions, latest.target).some((action) => action.type === 'release');
    const failures = run.status === 'failed'
      ? Math.max(0, Math.floor(latest.consecutiveFailureCount || 0)) + 1
      : 0;
    const shouldAutoDisable = guardsRelease && latest.enabled && failures >= RELEASE_JOB_FAILURE_DISABLE_THRESHOLD;
    const reason = `连续 ${failures} 次发布失败，已自动停用，请人工排查后重新启用`;
    const patched: ScheduledJob = {
      ...latest,
      ...(latest.lastManualRequest?.id === run.id ? { lastManualRequest: { ...run, log: undefined, steps: undefined } } : {}),
      ...(run.trigger === 'schedule' && (!latest.lastScheduledRun?.scheduledFor || !run.scheduledFor || run.scheduledFor >= latest.lastScheduledRun.scheduledFor)
        ? { lastScheduledRun: { ...run, log: undefined, steps: undefined } } : {}),
      ...(run.trigger === 'push' && (!latestPush || latestPush.id === run.id)
        ? { lastPushRun: { ...run, log: undefined, steps: undefined } } : {}),
      lastRunAt: run.finishedAt || run.startedAt || run.queuedAt,
      lastRunStatus: run.status,
      lastRunId: run.id,
      consecutiveFailureCount: failures,
      dailyStats: countRunByDay(latest.dailyStats, run, latest.schedule.timezone),
      ...(shouldAutoDisable
        ? { enabled: false, autoDisabledAt: new Date().toISOString(), autoDisabledReason: reason }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    // nextRunAt 必须在 enabled 落定之后算：先算再停用会留下一个「已停用却还排着队」的
    // 时间点，下一轮 tick 的 isJobDue 照样命中，自动停用等于没停。
    patched.nextRunAt = run.trigger === 'manual' && patched.enabled && isTimerDrivenSchedule(patched.schedule)
      ? latest.nextRunAt
      : this.resolveNextRunAtAfterRun(patched);
    this.deps.stateService.upsertScheduledJob(patched);
    if (!shouldAutoDisable) return;
    this.publishReleaseGovernanceEvent('release.schedule.disabled', latest, reason);
  }

  /**
   * 治理事件出口。文案与「要不要叫醒人」的判定全在 cds-events-bus 的两张穷尽表里，
   * 这里只负责把结构化字段填进去（projectId / targetId / targetName / message），
   * 由 notice-ledger 按结构渲染成站内信 —— 本文件不认识任何文案。
   */
  private publishReleaseGovernanceEvent(
    type: 'release.schedule.approval-required' | 'release.schedule.disabled',
    job: ScheduledJob,
    message: string,
    /**
     * 待确认的那一版。必须随事件一起带出去：审批通知是异步的，人可能几小时后才点，
     * 那时分支早已前进。不钉死版本的话，人在发布中心批准的是「当时最新」，
     * 而不是刚才通过预检的那一版——预检结论与实际发布的内容对不上
     * （Codex review P1，2026-07-29）。
     */
    candidate?: { branchId?: string; commitSha?: string },
  ): void {
    const publish = this.deps.publishEvent;
    if (!publish) return;
    const releaseAction = normalizeActions(job.actions, job.target).find((action) => action.type === 'release');
    const targetId = releaseAction?.type === 'release' ? releaseAction.targetId : undefined;
    const releaseTarget = targetId ? this.deps.stateService.getReleaseTarget(targetId) : undefined;
    const project = this.deps.stateService.getProject(job.projectId);
    try {
      publish(type, {
        jobId: job.id,
        jobName: job.name,
        projectId: job.projectId,
        projectName: project?.name,
        projectSlug: project?.slug,
        ...(targetId ? { targetId } : {}),
        ...(releaseTarget?.name ? { targetName: releaseTarget.name } : {}),
        ...(candidate?.branchId ? { branchId: candidate.branchId } : {}),
        ...(candidate?.commitSha ? { commitSha: candidate.commitSha } : {}),
        message: `${job.name}：${message}`,
      });
    } catch (err) {
      console.warn('[scheduled-jobs] 治理事件发布失败:', job.id, (err as Error).message);
    }
  }

  private publishHealthEvent(): void {
    try {
      if (this.deps.publishEvent) observeScheduledJobs(this.deps.stateService, this.deps.publishEvent);
    } catch (err) { console.warn('[scheduled-jobs] health event failed:', (err as Error).message); }
  }

  private claimScheduledOccurrence(job: ScheduledJob, run: ScheduledJobRun, scheduledFor: string | undefined, now: Date): string {
    run.scheduledFor = scheduledFor || job.nextRunAt || undefined;
    if (!run.scheduledFor || run.scheduledFor !== job.nextRunAt || !isJobDue(job, now)) throw new Error('调度批次已认领或尚未到期');
    // 跳过也终结本批次，但不能用它覆盖仍在执行的结果及其后续失败。
    this.deps.stateService.upsertScheduledJobRun(run);
    this.deps.stateService.upsertScheduledJob({ ...job, nextRunAt: this.computeNextRunAt(job.schedule, now),
      ...(run.status !== 'skipped' ? { lastScheduledRun: { ...run } } : {}) });
    return run.scheduledFor;
  }

  private resolveNextRunAtAfterRun(job: ScheduledJob): string | null {
    if (!job.enabled || !isTimerDrivenSchedule(job.schedule)) return null;
    if (parseTimestamp(job.nextRunAt) !== null) return job.nextRunAt || null;
    return this.computeNextRunAt(job.schedule, new Date());
  }

  private async executeActions(
    job: ScheduledJob,
    deadlineMs: number,
    retryCount: number,
    overrideBranchId?: string,
    overrideCommitSha?: string,
    runId?: string,
    trigger?: ScheduledJobRun['trigger'],
  ): Promise<ScheduledJobTargetCheckResult> {
    const actions = normalizeActions(job.actions, job.target);
    if (actions.length === 0) {
      return { ok: false, exitCode: 1, log: '', error: '任务至少需要一个动作' };
    }

    const logs: string[] = [];
    // 逐步结果：先按「未执行」铺满，跑到哪一步就把哪一步覆盖掉。
    // 这样失败/跳过后面的动作天然记成 not-run，不用在每个 return 分支里补。
    const steps: ScheduledJobRunStep[] = actions.map((action, index) => ({
      index: index + 1,
      name: action.name || defaultActionName(action),
      type: action.type,
      status: 'not-run',
    }));
    let lastExitCode: number | undefined;
    let lastHttpStatus: number | undefined;
    let releaseId: string | undefined;
    let releaseStatus: ReleaseRunStatus | undefined;
    for (let index = 0; index < actions.length; index += 1) {
      const action = actions[index];
      const title = action.name || defaultActionName(action);
      logs.push(`[${index + 1}/${actions.length}] ${title}`);
      const sandboxKey = actions.length === 1 ? job.id : `${job.id}-${index + 1}-${action.id}`;
      const startedAt = Date.now();
      // 动作级兜底：http 分支只有 try/finally，DNS 解析失败或 AbortController 超时
      // 会让 fetch **reject**，异常一路穿出 executeActions，steps 根本没机会挂到 run 上
      // ——「断在哪一步」这个功能恰好在最常见的故障（网络）下失效。
      // 把抛出转成一个失败结果，下面的记账与「后续动作记 not-run」原样走。
      let result: ScheduledJobTargetCheckResult;
      try {
        result = await this.executeTargetWithRetry(
          action, deadlineMs, sandboxKey, retryCount,
          {
            mode: 'run',
            trigger,
            interval: job.schedule.type === 'interval',
            jobId: job.id,
            runId,
            ...(overrideBranchId ? { overrideBranchId } : {}),
            ...(overrideCommitSha ? { overrideCommitSha } : {}),
          },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result = { ok: false, exitCode: 1, log: '', error: `动作执行抛出异常：${message}` };
      }
      lastExitCode = result.exitCode;
      lastHttpStatus = result.httpStatus;
      steps[index] = {
        ...steps[index],
        status: result.skipped ? 'skipped' : result.ok ? 'success' : 'failed',
        durationMs: Date.now() - startedAt,
        ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
        ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
        ...(result.ok || result.skipped ? {} : { error: result.error }),
      };
      if (result.log) logs.push(result.log);
      // 任一动作被跳过 → 整单跳过，后续动作一律不跑（前提已不成立）。
      if (result.skipped) {
        return {
          ok: true,
          skipped: true,
          steps,
          exitCode: result.exitCode,
          httpStatus: result.httpStatus,
          log: logs.join('\n'),
          releaseId: result.releaseId,
          releaseStatus: result.releaseStatus,
        };
      }
      if (!result.ok) {
        if (result.error) logs.push(result.error);
        return {
          ok: false,
          steps,
          exitCode: result.exitCode,
          httpStatus: result.httpStatus,
          log: logs.join('\n'),
          error: `${title} 执行失败：${result.error || `退出码 ${result.exitCode ?? 'unknown'}`}`,
          releaseId: result.releaseId,
          releaseStatus: result.releaseStatus,
        };
      }
      if (result.releaseId) releaseId = result.releaseId;
      if (result.releaseStatus) releaseStatus = result.releaseStatus;
    }
    return {
      ok: true,
      steps,
      exitCode: lastExitCode,
      httpStatus: lastHttpStatus,
      log: logs.join('\n'),
      releaseId,
      releaseStatus,
    };
  }

  private async executeTargetWithRetry(
    target: ScheduledJobTarget,
    deadlineMs: number,
    sandboxKey: string,
    requestedRetryCount: number,
    context: ScheduledJobExecutionContext,
  ): Promise<ScheduledJobTargetCheckResult> {
    // 只自动重试只读 GET；命令、写请求与发布可能已经产生副作用，不能盲目重放。
    const retryCount = target.type === 'http' && target.method === 'GET' ? requestedRetryCount : 0;
    const logs: string[] = [];
    let last: ScheduledJobTargetCheckResult | null = null;
    for (let attempt = 0; attempt <= retryCount; attempt += 1) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        logs.push('任务已达到总超时时间。');
        break;
      }
      const attemptSandboxKey = retryCount === 0 ? sandboxKey : `${sandboxKey}-try-${attempt + 1}`;
      const result = await withTaskDeadline(this.executeTarget(target, remainingMs, attemptSandboxKey, context), remainingMs);
      last = result;
      if (retryCount > 0) logs.push(`尝试 ${attempt + 1}/${retryCount + 1}`);
      if (result.log) logs.push(result.log);
      if (result.ok) return { ...result, log: logs.join('\n') };
      if (result.error) logs.push(result.error);
    }
    return {
      ok: false,
      exitCode: last?.exitCode,
      httpStatus: last?.httpStatus,
      log: logs.join('\n'),
      error: last?.error || `重试 ${retryCount} 次后仍失败`,
      releaseId: last?.releaseId,
      releaseStatus: last?.releaseStatus,
    };
  }

  private async executeTarget(
    target: ScheduledJobTarget,
    timeoutMs: number,
    sandboxKey?: string,
    context: ScheduledJobExecutionContext = { mode: 'run' },
  ): Promise<ScheduledJobTargetCheckResult> {
    if (target.type === 'release') {
      return this.executeReleaseTarget(target, timeoutMs, context);
    }
    if (target.type === 'command') {
      const sandbox = resolveCommandSandbox(this.deps.config.repoRoot, sandboxKey || 'manual', target.cwd);
      const result = await this.deps.shell.exec(buildDockerSandboxCommand({
        command: target.command,
        runId: context.runId,
        containerCwd: sandbox.containerCwd,
        dockerNetwork: this.deps.config.dockerNetwork,
        hostSandboxRoot: sandbox.hostSandboxRoot,
      }), {
        timeout: Math.max(1, Math.ceil(timeoutMs)),
      });
      const log = [result.stdout, result.stderr].filter(Boolean).join('\n');
      return {
        ok: result.exitCode === 0,
        exitCode: result.exitCode,
        log,
        error: result.exitCode === 0 ? undefined : `执行失败，退出码 ${result.exitCode}`,
      };
    }

    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), Math.max(1, Math.ceil(timeoutMs)));
    try {
      const url = normalizeTargetUrl(target.url, this.deps.config.masterPort);
      const headers = { ...(target.headers || {}) };
      if (context.runId) {
        for (const key of Object.keys(headers)) if (['x-cds-job-run-id', 'idempotency-key'].includes(key.toLowerCase())) delete headers[key];
        headers['X-CDS-Job-Run-Id'] = context.runId;
        headers['Idempotency-Key'] = `${context.runId}:${sandboxKey}`;
      }
      const init: RequestInit = { method: target.method || 'POST', headers, signal: ctrl.signal };
      if (target.body && target.method !== 'GET') {
        init.body = target.body;
        if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = 'application/json';
        }
      }
      const res = await fetch(url, init);
      const text = await res.text();
      return {
        ok: res.ok,
        httpStatus: res.status,
        log: `HTTP ${res.status} ${res.statusText}\n${text}`.trim(),
        error: res.ok ? undefined : `HTTP ${res.status}`,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * 定时发布的执行序列（顺序是安全语义的一部分，不要重排）：
   *   a) 解析来源     → branchId + previewUrl + expectedCommitSha
   *   b) 试运行短路   → 只跑 preflight，绝不发布（安全红线）
   *   c) 版本未变短路 → skipped
   *   d) 目标忙短路   → skipped（判据只读 release.isTargetBusy，不许自己重写）
   *   e) 人工确认短路 → 只跑 preflight + 发一条待确认通知，永不自动发布
   *   f) dryRun 短路  → 只跑 preflight
   *   g) startRelease → 轮询到终态（超时只记账，绝不取消别人的发布）
   *   h) 失败自动回滚 → 仅当未发生过自动恢复
   */
  private async executeReleaseTarget(
    target: Extract<ScheduledJobTarget, { type: 'release' }>,
    timeoutMs: number,
    context: ScheduledJobExecutionContext,
  ): Promise<ScheduledJobTargetCheckResult> {
    const deadlineMs = Date.now() + Math.max(1, Math.ceil(timeoutMs));
    const logs: string[] = [];
    const fail = (error: string): ScheduledJobTargetCheckResult => ({ ok: false, exitCode: 1, log: logs.join('\n'), error });
    const skip = (message: string, releaseId?: string): ScheduledJobTargetCheckResult => {
      logs.push(message);
      return { ok: true, skipped: true, log: logs.join('\n'), releaseId };
    };

    // 试运行的横幅必须是**第一行**：用户扫一眼日志头就要确信「这次没往生产打东西」。
    if (context.mode === 'check') logs.push('仅执行发布前检查，未发布。');

    const releaseTarget = this.deps.stateService.getReleaseTarget(target.targetId);
    if (!releaseTarget) return fail(`发布目标不存在：${target.targetId}`);

    // 复用已绑定的间隔任务，不增加可扩展的全局存储项。普通推送、环境提升和其他项目不受影响。
    const isMain = (context.interval || context.mode === 'check') && target.source.kind === 'branch'
      && needsMapMainCheck(releaseTarget, this.deps.stateService.getProject(releaseTarget.projectId)?.githubRepoFullName);
    if (isMain && !this.deps.mapMain) return fail('主线核对服务未接入，禁止发布。');
    const checked = isMain && this.deps.mapMain
      ? await pendingMapRelease(this.deps.stateService, this.deps.mapMain, releaseTarget, target,
        context.jobId, context.trigger === 'schedule', () => Date.now() >= deadlineMs || this.deps.release.isTargetBusy(target.targetId).busy)
      : undefined;
    if (checked && 'skip' in checked) return skip(checked.skip);
    const source = checked ? {
      branchId: checked.branch.id, previewUrl: this.derivePreviewUrl(checked.branch),
      expectedCommitSha: checked.sha, candidateCommitSha: checked.sha, summary: checked.summary,
    } : this.resolveReleaseSource(target, context.overrideBranchId, context.overrideCommitSha);
    if ('error' in source) return fail(source.error);
    logs.push(source.summary);

    const operator = scheduledReleaseOperator(context.jobId || 'manual');
    const startInput: ReleaseStartInput = {
      branchId: source.branchId,
      targetId: target.targetId,
      previewUrl: source.previewUrl,
      operator,
      ...(source.expectedCommitSha ? { expectedCommitSha: source.expectedCommitSha } : {}),
      ...(checked?.recoveryDiskMb ? { recoveryDiskMb: checked.recoveryDiskMb } : {}),
      ...(checked ? { assertDispatchAllowed: () => {
        if (Date.now() >= deadlineMs) throw new Error('本轮核对超时，未发布');
        checked.assertDispatchAllowed();
      } } : {}),
    };

    // b) 试运行：这是「点一下测试」的路径，绝不允许它变成一次真发布。
    if (context.mode === 'check' || (checked && context.trigger !== 'schedule')) return this.runReleasePreflight(startInput, logs);

    // c) 版本没变：目标已经跑着这个 commit，再发一次纯属拿生产做无用功。
    if (target.skipWhenUnchanged && source.candidateCommitSha) {
      const current = this.deps.stateService.getLatestSuccessfulReleaseRun(target.targetId);
      if (current && isSuccessfulReleaseRun(current) && current.commitSha === source.candidateCommitSha) {
        return skip(`目标已在版本 ${current.commitSha}，无需发布。`);
      }
    }

    // d) 目标忙：判据只有 ReleaseService.isTargetBusy 一处，本文件不许重写谓词。
    const busy = this.deps.release.isTargetBusy(target.targetId);
    if (busy.busy) return skip(`${busy.reason || '发布目标正忙'}，本次按并发策略跳过。`, busy.releaseId);

    // e) 需要人工确认：永不自动发布，只把结论摆出来 + 叫醒人。
    // 目标级审批只会加强本轮要求，沿用规则的预检、通知和失败处理，不改存储配置。
    if (checked && releaseTarget.governance?.required) target = { ...target, requireApproval: true };
    if (target.requireApproval) {
      logs.push('该规则要求人工确认，已跑完发布前检查但不会自动发布。');
      const preflight = await this.runReleasePreflight(startInput, logs);
      const job = context.jobId ? this.deps.stateService.getScheduledJob(context.jobId) : undefined;
      if (job) {
        this.publishReleaseGovernanceEvent(
          'release.schedule.approval-required',
          job,
          preflight.ok
            ? `发布前检查已通过，等待人工确认后发布 ${source.candidateCommitSha || source.branchId}`
            : `发布前检查未通过，请人工核对：${preflight.error || '存在阻塞项'}`,
          // 把刚才过检的那一版钉进通知：它是持久化的，人几小时后点进来，
          // 发布中心据此预置同一个 commit，而不是重新解析「当前最新」。
          { branchId: source.branchId, ...(source.candidateCommitSha ? { commitSha: source.candidateCommitSha } : {}) },
        );
      }
      // 预检没过 = 这条规则当前是坏的，必须记成失败。
      // 记成 skip 会顺带把 consecutiveFailureCount 清零，于是一条每次都过不了预检的
      // 规则永远够不到自动停用阈值，坏着坏着就没人管了（Codex review P2，2026-07-29）。
      // skip 只留给「候选确实已就绪、只差人点头」这一种情况。
      if (!preflight.ok) return preflight;
      return skip('已生成待人工确认通知，未自动发布。');
    }

    // f) 试跑模式：只验证配置是否成立。
    if (target.dryRun) {
      logs.push('试运行模式：只执行发布前检查，不发布。');
      return this.runReleasePreflight(startInput, logs);
    }

    // g) 真发布。
    let run: ReleaseRun;
    try {
      run = await this.deps.release.startRelease(startInput);
    } catch (err) {
      return fail(`发起发布失败：${(err as Error).message}`);
    }
    if (context.runId) {
      const jobRun = this.deps.stateService.listScheduledJobRuns({ jobId: context.jobId, limit: 500 }).find(r => r.id === context.runId);
      if (jobRun) { jobRun.releaseId = run.releaseId; this.deps.stateService.upsertScheduledJobRun(jobRun); await this.deps.stateService.flush(releaseTarget.projectId); }
    }
    logs.push(`已发起发布 ${run.releaseId}（commit ${run.commitSha}）。`);

    const settled = await this.waitForReleaseTerminal(run.releaseId, deadlineMs);
    if (!settled) {
      // 超时**不取消**发布：调度器不是这次发布的主人（server-authority）。
      return {
        ok: false,
        exitCode: 1,
        log: logs.join('\n'),
        error: `等待发布终态超时，发布仍在进行，releaseId=${run.releaseId}，请到发布中心查看`,
        releaseId: run.releaseId,
        releaseStatus: this.deps.release.getRun(run.releaseId)?.status,
      };
    }

    logs.push(`发布终态：${settled.status}。`);
    if (isSuccessfulReleaseRun(settled)) {
      return { ok: true, exitCode: 0, log: logs.join('\n'), releaseId: settled.releaseId, releaseStatus: settled.status };
    }

    // h) 失败自动回滚。autoRestoredAt 有值 = 健康检查失败时发布侧已经把上一版恢复过了，
    //    再回滚一次等于在生产上多打一次 SSH 部署。
    if (target.rollbackOnFailure && !settled.autoRestoredAt && Date.now() < deadlineMs) {
      logs.push(await this.autoRollback(settled.releaseId, operator, deadlineMs));
    } else if (target.rollbackOnFailure && settled.autoRestoredAt) {
      logs.push(`发布失败时已自动恢复上一版本（${settled.autoRestoredAt}），跳过重复回滚。`);
    }

    return {
      ok: false,
      exitCode: 1,
      log: logs.join('\n'),
      error: settled.errorMessage || settled.failure?.summary || `发布失败，终态 ${settled.status}`,
      releaseId: settled.releaseId,
      releaseStatus: settled.status,
    };
  }

  /** 跑一次发布前检查并把结论摘要写进日志。ok 直接反映预检结论。 */
  private async runReleasePreflight(input: ReleaseStartInput, logs: string[]): Promise<ScheduledJobTargetCheckResult> {
    let preflight: ReleasePreflightResult;
    try {
      preflight = await this.deps.release.preflight(input);
    } catch (err) {
      return { ok: false, exitCode: 1, log: logs.join('\n'), error: `发布前检查执行失败：${(err as Error).message}` };
    }
    const blocking = preflight.checks.filter((check) => check.blocking && check.status === 'fail');
    for (const check of preflight.checks) {
      logs.push(`  [${check.status}] ${check.label}${check.message ? `：${check.message}` : ''}`);
    }
    return {
      ok: preflight.ok,
      exitCode: preflight.ok ? 0 : 1,
      log: logs.join('\n'),
      error: preflight.ok ? undefined : `发布前检查未通过：${blocking.map((check) => check.label).join('、') || '存在阻塞项'}`,
    };
  }

  /**
   * 解析「这次要发哪个版本」。
   *
   * promote 找不到成功 run 时**直接失败**，绝不退化成「发分支最新版」——
   * 那是静默换语义：UI 上写着「原样提升」，实际发的是从未在源环境验证过的东西。
   */
  private resolveReleaseSource(
    target: Extract<ScheduledJobTarget, { type: 'release' }>,
    overrideBranchId?: string,
    overrideCommitSha?: string,
  ): { branchId: string; previewUrl: string; expectedCommitSha?: string; candidateCommitSha: string; summary: string } | { error: string } {
    // 事件驱动规则：发的是本次被推的那个分支，不是建规则时存下来的占位值。
    // promote 来源不受影响——它的语义是「把某环境正在跑的那一版原样搬过来」，
    // 与哪个分支被推无关。
    const source = overrideBranchId && target.source.kind === 'branch'
      ? { ...target, source: { kind: 'branch' as const, branchId: overrideBranchId } }
      : target;
    target = source;
    if (target.source.kind === 'promote') {
      const fromTarget = this.deps.stateService.getReleaseTarget(target.source.fromTargetId);
      if (!fromTarget) return { error: `来源环境不存在：${target.source.fromTargetId}` };
      const latest = this.deps.stateService
        .getReleaseRuns({ targetId: target.source.fromTargetId })
        .find(isSuccessfulReleaseRun);
      if (!latest) return { error: `来源环境 ${fromTarget.name} 尚无成功版本，无法提升` };
      return {
        branchId: latest.branchId,
        previewUrl: latest.artifact?.previewUrl || '',
        // 提升必须钳制版本，理由见 ReleaseStartInput.expectedCommitSha。
        expectedCommitSha: latest.commitSha,
        candidateCommitSha: latest.commitSha,
        summary: `提升来源：${fromTarget.name} 正在运行的版本 ${latest.commitSha}（${latest.releaseId}）。`,
      };
    }

    const branch = this.deps.stateService.getBranch(target.source.branchId);
    if (!branch) return { error: `来源分支不存在：${target.source.branchId}` };
    // 定时驱动的分支来源刻意**不**传 expectedCommitSha：它的语义就是「发这个分支的最新版」。
    //
    // 事件驱动是另一回事：这条规则之所以被叫醒，是因为**某一个 commit** 的改动
    // 命中了路径过滤。发布必须钉在那个 commit 上——不钉的话，紧挨着的第二次 push
    // 会被第一个事件发出去，而它的改动清单从没被这条规则评估过。钳制是 fail-closed 的：
    // 分支在这中间前进了就拒发，交给新 commit 自己的事件（runPushRules 里已先做过
    // 一次过期检查，这里是竞态兜底）。
    const candidateCommitSha = branch.pinnedCommit || branch.githubCommitSha || '';
    const pinnedByEvent = (overrideCommitSha || '').trim();
    const historyPreviewUrl = this.deps.stateService
      .getReleaseRuns({ branchId: branch.id })
      .map((run) => run.artifact?.previewUrl || '')
      .find((url) => url.trim().length > 0) || '';
    // 历史记录不能是唯一来源：分支**第一次**被定时发布时必然没有历史，
    // 而空预览地址会被预检判成阻塞项 —— 于是这条规则的试跑和首次真跑都必然失败，
    // 非得有人先手动发一次不可（Codex review P2，2026-07-29）。现推一次兜底。
    const previewUrl = historyPreviewUrl || this.derivePreviewUrl(branch);
    // 仍然推不出来时**不在这里报错**：往下交给发布前检查，让用户看到的是
    // 「可发布产物：缺少预览地址」这条标准结论，而不是调度器自己发明的一句错误。
    const previewHint = previewUrl ? '' : ' 该分支尚无历史发布记录且预览地址推导不出，待发布前检查确认。';
    return {
      branchId: branch.id,
      previewUrl,
      ...(pinnedByEvent ? { expectedCommitSha: pinnedByEvent } : {}),
      candidateCommitSha: pinnedByEvent || candidateCommitSha,
      summary: `发布来源：分支 ${branch.branch}${candidateCommitSha ? `（commit ${candidateCommitSha}）` : ''}。`
        + `${pinnedByEvent ? ` 本次由 push 事件触发，已钉在 ${pinnedByEvent}。` : ''}${previewHint}`,
    };
  }

  /**
   * 分支预览地址的现推兜底（仅 multi 模式）。
   *
   * 只覆盖 multi：`simple` 走的是主域名 + cookie 切换、`port` 是运行期分配的端口，
   * 两者都不是「按分支算得出来」的（port 尤其：套 multi 公式会得到一个语法合法、
   * 却没有任何东西监听的子域，还能骗过预检的非空判定）。推不出来就如实返回空串，
   * 由预检给出标准结论——与前端 resolvePreviewUrl 同一条纪律。
   */
  private derivePreviewUrl(branch: BranchEntry): string {
    const mode = this.deps.stateService.getPreviewModeFor(branch.projectId);
    if (mode !== 'multi') return '';
    const host = this.deps.config.previewDomain || this.deps.config.rootDomains?.[0];
    if (!host) return '';
    const project = branch.projectId ? this.deps.stateService.getProject(branch.projectId) : undefined;
    return buildPreviewUrlForProject(host, branch.branch, project, branch.projectId).url || '';
  }

  /** 轮询到终态；到 deadline 仍未终态返回 undefined（超时，不取消）。 */
  private async waitForReleaseTerminal(releaseId: string, deadlineMs: number): Promise<ReleaseRun | undefined> {
    const interval = Math.max(1, this.deps.releasePollIntervalMs ?? DEFAULT_RELEASE_POLL_INTERVAL_MS);
    for (;;) {
      const run = this.deps.release.getRun(releaseId);
      if (run && isReleaseRunTerminal(run.status)) return run;
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) return undefined;
      await this.pause(Math.min(interval, remaining));
    }
  }

  /**
   * 失败后自动回滚。带退避重试的理由：我们是从 state 台账观察到终态的，而执行发布那个
   * 实例的 finally 可能还没跑完 —— 此刻 startRollback 的并发闸会以 settling 拒绝。
   * 重试仍失败就如实写进日志，绝不吞成「已回滚」。
   */
  private async autoRollback(releaseId: string, operator: string, deadlineMs: number): Promise<string> {
    const interval = Math.max(1, this.deps.rollbackRetryIntervalMs ?? DEFAULT_ROLLBACK_RETRY_INTERVAL_MS);
    let lastError = '';
    for (let attempt = 1; attempt <= ROLLBACK_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const rollback = await this.deps.release.startRollback(releaseId, operator);
        return `发布失败，已发起自动回滚 ${rollback.releaseId}。`;
      } catch (err) {
        lastError = (err as Error).message;
      }
      const remaining = deadlineMs - Date.now();
      if (attempt >= ROLLBACK_RETRY_ATTEMPTS || remaining <= 0) break;
      await this.pause(Math.min(interval, remaining));
    }
    return `发布失败，自动回滚未能发起：${lastError || '未知原因'}`;
  }

  private pause(ms: number): Promise<void> {
    const sleep = this.deps.sleep;
    if (sleep) return sleep(ms);
    return new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)).unref?.(); });
  }
}

function normalizeTargetUrl(url: string, masterPort: number): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/')) return `http://127.0.0.1:${masterPort}${url}`;
  return url;
}

function normalizeActions(actions?: ScheduledJobAction[], legacyTarget?: ScheduledJobTarget): ScheduledJobAction[] {
  const source = Array.isArray(actions) && actions.length > 0
    ? actions
    : legacyTarget
      ? [{ ...legacyTarget, id: 'action_1', name: defaultActionName(legacyTarget) }]
      : [];
  return source
    // 这是本模块最容易漏且**不会报错**的一处：漏掉某个 type，动作照样能通过 API 校验、
    // 照样能落库，但每次读取/执行都被静默过滤掉，任务变成「零动作」。
    // 新增动作类型必须同时改这里、routes 的 parseTarget 白名单、defaultActionName。
    .filter((action) => action && (action.type === 'http' || action.type === 'command' || action.type === 'release'))
    .map((action, index) => ({
      ...action,
      id: action.id || `action_${index + 1}`,
      name: action.name?.trim() || defaultActionName(action),
    }));
}

function defaultActionName(action: ScheduledJobTarget): string {
  if (action.type === 'release') return '发布到环境';
  return action.type === 'http' ? '调用 HTTP 接口' : '执行命令脚本';
}

function resolveCommandSandbox(repoRoot: string, sandboxKey: string, requestedCwd?: string): {
  containerCwd: string;
  hostCwd: string;
  hostSandboxRoot: string;
} {
  const sandboxRoot = path.resolve(repoRoot, '.cds', 'task-sandboxes', safePathSegment(sandboxKey), 'work');
  const relativeCwd = (requestedCwd || '').trim();
  if (relativeCwd && (path.isAbsolute(relativeCwd) || /^[a-zA-Z]:[\\/]/.test(relativeCwd))) {
    throw new Error('命令工作目录必须是 sandbox 内的相对路径');
  }
  if (relativeCwd.replace(/\\/g, '/').split('/').some((part) => part === '..')) {
    throw new Error('命令工作目录不能跳出 sandbox');
  }
  const cwd = path.resolve(sandboxRoot, relativeCwd || '.');
  if (!isPathInside(sandboxRoot, cwd)) {
    throw new Error('命令工作目录不能跳出 sandbox');
  }
  fs.mkdirSync(cwd, { recursive: true });

  const realRoot = fs.realpathSync.native(sandboxRoot);
  const realCwd = fs.realpathSync.native(cwd);
  if (!isPathInside(realRoot, realCwd)) {
    throw new Error('命令工作目录不能通过符号链接跳出 sandbox');
  }
  return {
    containerCwd: toContainerCwd(relativeCwd),
    hostCwd: realCwd,
    hostSandboxRoot: realRoot,
  };
}

function buildDockerSandboxCommand(input: {
  command: string;
  runId?: string;
  containerCwd: string;
  dockerNetwork?: string;
  hostSandboxRoot: string;
}): string {
  const args = [
    'docker',
    'run',
    '--rm',
    // 定时命令作业无人值守地跑，同样是托管负载，挂低权重 slice
    // （Codex PR #1516 十四轮 P2）。
    ...workloadCgroupArgv(),
    ...(input.dockerNetwork ? ['--network', input.dockerNetwork] : []),
    '-v',
    `${input.hostSandboxRoot}:/workspace:rw`,
    '-w',
    input.containerCwd,
    ...(input.runId ? ['-e', `CDS_JOB_RUN_ID=${input.runId}`] : []),
    resolveCommandSandboxImage(),
    'sh',
    '-lc',
    input.command,
  ];
  return args.map(shellQuote).join(' ');
}

function resolveCommandSandboxImage(): string {
  const configured = process.env.CDS_TASK_SANDBOX_IMAGE?.trim();
  return configured || DEFAULT_COMMAND_SANDBOX_IMAGE;
}

function toContainerCwd(relativeCwd: string): string {
  const parts = relativeCwd.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length ? path.posix.join('/workspace', ...parts) : '/workspace';
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 80) || 'sandbox';
}

function isPathInside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isJobDue(job: ScheduledJob, now: Date): boolean {
  const next = parseTimestamp(job.nextRunAt);
  return next !== null && next <= now.getTime();
}

function parseTimestamp(value?: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function truncateLog(log: string): string {
  if (log.length <= MAX_LOG_CHARS) return log;
  return `${log.slice(0, MAX_LOG_CHARS)}\n...[日志已截断]`;
}

function getZonedParts(date: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value || '0');
  return { year: pick('year'), month: pick('month'), day: pick('day'), hour: pick('hour'), minute: pick('minute') };
}

function zonedLocalToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 3; i += 1) {
    const parts = getZonedParts(new Date(guess), timeZone);
    const actual = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    guess -= actual - wanted;
  }
  return guess;
}

function addDays(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + days, 12, 0, 0));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 外层硬期限覆盖不遵守超时选项的执行器；未知副作用由恢复闸门隔离。 */
async function withTaskDeadline<T>(pending: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('任务执行超时，外部结果待核实')), Math.max(1, Math.ceil(timeoutMs)));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
