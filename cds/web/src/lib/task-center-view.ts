/** 任务中心各分区的派生数据。纯函数，写错了页面照样渲染，所以放在这里测。 */
import { hasTaskHealthFailure, groupKeyOf, msUntil, startOfToday } from '@/lib/task-schedule-view';
import type { ScheduledJob, ScheduledJobAction, ScheduledJobRun, TargetType } from '@/types/task-schedule';

export const TASK_SECTIONS = ['tasks', 'runs', 'calendar', 'platform'] as const;
export type TaskSection = typeof TASK_SECTIONS[number];

export function taskSection(params: URLSearchParams): TaskSection {
  const value = params.get('section');
  return TASK_SECTIONS.find((item) => item === value) || 'tasks';
}

export type TaskStatusKey = 'attention' | 'running' | 'enabled' | 'paused';
export const TASK_STATUSES: Array<{ key: TaskStatusKey; label: string }> = [
  { key: 'attention', label: '需处理' },
  { key: 'running', label: '执行中' },
  { key: 'enabled', label: '已启用' },
  { key: 'paused', label: '已停用' },
];

export function isTaskRunning(job: ScheduledJob): boolean {
  return job.health?.state === 'running' || job.lastRunStatus === 'running';
}

/** 一个任务可以同时占几项：已启用的任务也可能正在执行或需要处理。 */
export function taskHasStatus(job: ScheduledJob, key: TaskStatusKey, now: number): boolean {
  if (key === 'running') return isTaskRunning(job);
  if (key === 'enabled') return job.enabled && !job.autoDisabledReason;
  if (key === 'paused') return !job.enabled;
  return groupKeyOf(job, now) === 'attention';
}

export function taskActions(job: ScheduledJob): ScheduledJobAction[] {
  return job.actions?.length ? job.actions : job.target ? [{ ...job.target, id: 'legacy' }] : [];
}

export const ACTION_LABEL: Record<TargetType, string> = { http: 'HTTP', command: '命令', release: '发布' };

/** 会改动线上环境或外部数据的任务，手动执行前要确认。 */
export function runNeedsConfirm(job: ScheduledJob): boolean {
  return taskActions(job).some((action) => action.type === 'release' ? !action.dryRun : action.type === 'command' || action.method !== 'GET');
}

export type TaskSortKey = 'next' | 'attention' | 'recent' | 'name';
export const TASK_SORTS: Array<{ key: TaskSortKey; label: string }> = [
  { key: 'attention', label: '需处理在前' },
  { key: 'next', label: '下次执行' },
  { key: 'recent', label: '最近执行' },
  { key: 'name', label: '名称' },
];

export function sortTasks(jobs: ScheduledJob[], key: TaskSortKey, now: number): ScheduledJob[] {
  const next = (job: ScheduledJob) => (job.enabled ? msUntil(job.nextRunAt, now) : null) ?? Infinity;
  const byNext = (a: ScheduledJob, b: ScheduledJob) => {
    const left = next(a), right = next(b);
    return left === right ? a.name.localeCompare(b.name) : left - right;
  };
  const rank = { attention: 0, soon: 1, normal: 1, paused: 2 };
  return [...jobs].sort((a, b) => {
    if (key === 'name') return a.name.localeCompare(b.name);
    if (key === 'recent') return (b.lastRunAt || '').localeCompare(a.lastRunAt || '');
    if (key === 'next') return byNext(a, b);
    return rank[groupKeyOf(a, now)] - rank[groupKeyOf(b, now)] || byNext(a, b);
  });
}

/* ── 近 30 天 ── */

export interface TaskDay { day: string; success: number; failed: number; skipped: number }

function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 最近 N 天每天的结果数。优先用服务端的按日统计；没有的那几天（统计上线之前）
 * 用还留着的运行记录补，两份都有时取大的那份，不相加。
 */
export function taskDays(job: Pick<ScheduledJob, 'dailyStats'>, runs: ScheduledJobRun[], now: number, count = 30): TaskDay[] {
  const fromRuns = new Map<string, TaskDay>();
  for (const run of runs) {
    if (run.status !== 'success' && run.status !== 'failed' && run.status !== 'skipped') continue;
    const day = dayKey(Date.parse(run.queuedAt));
    const row = fromRuns.get(day) || { day, success: 0, failed: 0, skipped: 0 };
    row[run.status] += 1;
    fromRuns.set(day, row);
  }
  const total = (row?: { success: number; failed: number; skipped: number }) => row ? row.success + row.failed + row.skipped : 0;
  const cursor = new Date(startOfToday(now));
  cursor.setDate(cursor.getDate() - count + 1);
  return Array.from({ length: count }, () => {
    const day = dayKey(cursor.getTime());
    cursor.setDate(cursor.getDate() + 1);
    const stored = job.dailyStats?.[day];
    const live = fromRuns.get(day);
    const row = total(stored) >= total(live) ? stored : live;
    return { day, success: row?.success || 0, failed: row?.failed || 0, skipped: row?.skipped || 0 };
  });
}

/** 成功率只看有结论的次数；没有样本返回 null，不当成 0%。 */
export function daysSummary(days: TaskDay[]): { runs: number; failed: number; rate: number | null } {
  const success = days.reduce((sum, day) => sum + day.success, 0);
  const failed = days.reduce((sum, day) => sum + day.failed, 0);
  const runs = success + failed + days.reduce((sum, day) => sum + day.skipped, 0);
  return { runs, failed, rate: success + failed > 0 ? Math.floor(success / (success + failed) * 1000) / 10 : null };
}

/* ── 日程 ── */

export interface AgendaEvent { at: number; job: ScheduledJob; run?: ScheduledJobRun }
export interface AgendaDay { start: number; events: AgendaEvent[] }

/** 一小时之内就循环的任务不逐次排进日历，会把其它任务淹没。 */
export function isFrequent(job: ScheduledJob): boolean {
  return job.schedule.type === 'interval' && (job.schedule.intervalMinutes || 60) <= 60;
}

/** 从今天起 N 天：今天已执行的来自运行记录，之后的来自服务端给出的触发时刻。 */
export function buildAgenda(jobs: ScheduledJob[], runs: ScheduledJobRun[], now: number, count = 7): AgendaDay[] {
  const starts = Array.from({ length: count + 1 }, (_, index) => {
    const date = new Date(startOfToday(now));
    date.setDate(date.getDate() + index);
    return date.getTime();
  });
  const listed = new Map(jobs.filter((job) => !isFrequent(job)).map((job) => [job.id, job]));
  const events: AgendaEvent[] = [];
  for (const run of runs) {
    const job = listed.get(run.jobId);
    const at = Date.parse(run.scheduledFor || run.startedAt || run.queuedAt);
    if (job && at >= starts[0] && at <= now) events.push({ at, job, run });
  }
  for (const job of listed.values()) {
    if (!job.enabled) continue;
    for (const iso of job.nextRuns?.length ? job.nextRuns : job.nextRunAt ? [job.nextRunAt] : []) {
      const at = Date.parse(iso);
      if (at > now && at < starts[count]) events.push({ at, job });
    }
  }
  events.sort((a, b) => a.at - b.at);
  return starts.slice(0, count).map((start, index) => ({ start, events: events.filter((event) => event.at >= start && event.at < starts[index + 1]) }));
}

/** 接下来最早的几次触发；循环任务只算最近一次。 */
export function upcomingRuns(jobs: ScheduledJob[], now: number, limit = 8): AgendaEvent[] {
  return jobs.filter((job) => job.enabled)
    .flatMap((job) => (isFrequent(job) ? [job.nextRunAt] : job.nextRuns?.length ? job.nextRuns : [job.nextRunAt])
      .flatMap((iso) => iso && Date.parse(iso) > now ? [{ at: Date.parse(iso), job }] : []))
    .sort((a, b) => a.at - b.at)
    .slice(0, limit);
}

/* ── 运行记录 ── */

export type RunStatusFilter = 'all' | 'failed' | 'skipped' | 'running';

export function runMatches(run: ScheduledJobRun, filter: RunStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'running') return run.status === 'running' || run.status === 'queued';
  return run.status === filter;
}

export const TRIGGER_LABEL: Record<ScheduledJobRun['trigger'], string> = { schedule: '定时', manual: '手动', push: '推送' };

const FAILURE_LABEL: Record<string, string> = {
  missed: '漏跑', execution: '执行失败', timeout: '执行超时', 'artifact-invalid': '产物未通过', interrupted: '进程中断',
};

export function runResultLabel(run: Pick<ScheduledJobRun, 'status' | 'failureKind'>): string {
  if (run.status === 'failed') return FAILURE_LABEL[run.failureKind || ''] || '失败';
  return { success: '成功', skipped: '已跳过', running: '执行中', queued: '排队中' }[run.status];
}

/** 这一行要不要标红：有健康问题的，或最近一次失败的。 */
export function taskIsBad(job: ScheduledJob): boolean {
  return Boolean(job.autoDisabledReason) || hasTaskHealthFailure(job);
}

export function intervalText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes % 1440 === 0) return minutes === 1440 ? '每天' : `每 ${minutes / 1440} 天`;
  return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
}
