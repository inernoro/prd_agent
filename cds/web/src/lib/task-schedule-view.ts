/**
 * 任务调度页的派生视图逻辑。
 *
 * 抽出来不是为了复用（只有一个调用方），是为了**可测**：结论句的归因判断、
 * 时间轴的百分比换算、健康度的成功率与 P50，全是算术，写错了页面照样渲染、
 * 类型照样过——只有断言能抓住。见 tests/web/task-schedule-view.test.ts。
 */
import type { RunStatus, ScheduledJob, ScheduledJobRun } from '@/types/task-schedule';


export interface JobHealth {
  total: number;
  successRate: number | null;
  p50Ms: number | null;
  streak: number;
  bars: RunStatus[];
}

/**
 * 单个任务的健康度：只统计已判定（成功/失败）的样本，跳过不计入成功率**也不计入耗时**。
 * 跳过的运行被写成 `durationMs = 0`（任务停用 / 上一轮未结束），混进中位数会把
 * 一个真跑二十分钟的任务显示成 P50 接近 0ms —— 分母必须和成功率同一批样本。
 */
export function computeHealth(list: ScheduledJobRun[]): JobHealth {
  const recent = list.slice(0, 20);
  const decided = recent.filter((run) => run.status === 'success' || run.status === 'failed');
  const ok = decided.filter((run) => run.status === 'success').length;
  const durations = decided
    .map((run) => run.durationMs)
    .filter((value): value is number => typeof value === 'number')
    .sort((a, b) => a - b);
  let streak = 0;
  for (const run of recent) {
    if (run.status === 'success') streak += 1;
    else if (run.status === 'failed') break;
  }
  return {
    total: recent.length,
    successRate: decided.length ? Math.round((ok / decided.length) * 100) : null,
    p50Ms: durations.length ? durations[Math.floor((durations.length - 1) / 2)] : null,
    streak,
    // 越靠右越新，所以倒过来铺。
    bars: recent.slice(0, 10).map((run) => run.status).reverse(),
  };
}

export function statusTone(status: RunStatus | 'not-run'): string {
  if (status === 'success') return 'bg-ok';
  if (status === 'failed') return 'bg-bad';
  if (status === 'skipped') return 'bg-warn';
  return 'bg-[hsl(var(--hairline-strong))]';
}

export function runStatusLabel(status: RunStatus): string {
  if (status === 'success') return '成功';
  if (status === 'failed') return '失败';
  if (status === 'running') return '运行中';
  if (status === 'skipped') return '已跳过';
  return '排队中';
}

export function scheduleLabel(job: ScheduledJob): string {
  if (job.schedule.type === 'manual') return '仅手动';
  if (job.schedule.type === 'interval') return `每 ${job.schedule.intervalMinutes || 60} 分钟`;
  if (job.schedule.type === 'push') {
    const branch = job.schedule.branchPattern || '任意分支';
    return job.schedule.event === 'pr-open' ? `${branch} 开 PR 时` : `推送 ${branch} 时`;
  }
  // 时区和看的人一致时不必每行都写一遍。
  const timezone = job.schedule.timezone || 'Asia/Shanghai';
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `每天 ${job.schedule.timeOfDay || '02:00'}${timezone === local ? '' : ` ${timezone}`}`;
}

export function formatTime(iso?: string | null): string {
  if (!iso) return '无';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

/**
 * 运行流那一列时钟只有 5 个字符宽，要的是 `HH:MM`。
 * 曾经写成 `formatTime(iso).slice(-5)` —— `toLocaleString()` 末尾是秒和 AM/PM，
 * 截出来是 `05 AM`：读到的不是想要的那个值，页面照常渲染、类型照常过。
 * 时钟另立一个函数，别再从长日期上截。
 */
export function formatClock(iso?: string | null): string {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}


export function msUntil(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  return at - now;
}


/** 倒计时：一小时内到秒，一天内到分钟，更久只给天数。远的时间跳秒只是噪音。 */
export function countdownTo(iso: string | null | undefined, now: number): string {
  const delta = msUntil(iso, now);
  if (delta === null) return '—';
  if (delta <= 0) return '00:00:00';
  const total = Math.floor(delta / 1000);
  if (total >= 86400) return `${Math.floor(total / 86400)} 天后`;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (total >= 3600) return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`;
  return `00:${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}


export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}


/**
 * 任务分组。抽出来是为了可断言——判据全是「负数算不算」这类算术，
 * 埋在组件的 useMemo 里写错了页面照样渲染。
 *
 * 已过点还没跑的任务（delta 为负）必须落「需要注意」：它同样满足「<= 2 小时」，
 * 不显式挑出来就会安静地待在「即将触发」里，倒计时停在 00:00:00。
 * 调度器 tick 是逐个 await 的，前一个跑很久就会把后面的顶过点，这不是罕见路径。
 */
export type JobGroupKey = 'attention' | 'soon' | 'normal' | 'paused';

export function hasTaskHealthFailure(job: ScheduledJob): boolean {
  return Boolean(job.health && ['missed', 'execution', 'timeout', 'artifact-invalid', 'interrupted'].includes(job.health.state));
}

export function taskHealthTone(job: ScheduledJob): string {
  if (!job.enabled) return 'bg-muted-foreground';
  if (job.health) return hasTaskHealthFailure(job) ? 'bg-bad' : job.health.state === 'due' ? 'bg-warn' : 'bg-ok';
  return statusTone(job.lastRunStatus || 'queued');
}

export function groupKeyOf(job: ScheduledJob, now: number): JobGroupKey {
  if (hasTaskHealthFailure(job)) return 'attention';
  if (job.autoDisabledReason || (job.consecutiveFailureCount || 0) > 0) return 'attention';
  // 人主动停的不是问题，单独一组；被系统自动停的才要处理。
  if (!job.enabled) return 'paused';
  const delta = msUntil(job.nextRunAt, now);
  if (delta === null) return 'normal';
  if (delta < 0) return 'attention';
  return delta <= 2 * 60 * 60 * 1000 ? 'soon' : 'normal';
}

export function groupJobs(jobs: ScheduledJob[], now: number): Record<JobGroupKey, ScheduledJob[]> {
  const out: Record<JobGroupKey, ScheduledJob[]> = { attention: [], soon: [], normal: [], paused: [] };
  for (const job of jobs) out[groupKeyOf(job, now)].push(job);
  const byNext = (a: ScheduledJob, b: ScheduledJob) =>
    (msUntil(a.nextRunAt, now) ?? Infinity) - (msUntil(b.nextRunAt, now) ?? Infinity);
  out.soon.sort(byNext);
  out.normal.sort(byNext);
  return out;
}


export function startOfToday(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}


/**
 * 下一个本地零点。**不是** `startOfToday + 24h`：夏令时切换那两天，一个本地日是
 * 23 或 25 小时（Codex #1471 P2）。写死 24 小时会让当天所有点位相对 00-24 刻度整体
 * 偏移，春季那天还会把次日凌晨的事件放进来，秋季那天会把当天最后一小时的事件丢掉。
 * 用「日期 +1 再归零」让运行时按真实本地日历算。
 */
export function startOfNextDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  d.setHours(0, 0, 0, 0);  // 跨过 DST 之后再归零一次，防止 setDate 把时间带偏
  return d.getTime();
}


/** 面板顶上的状态数。只给事实，不写判断句；值为 0 时不上色，颜色只留给真的要看的数。 */
export interface TaskStat {
  key: 'enabled' | 'attention' | 'paused' | 'today' | 'success' | 'failed' | 'skipped' | 'upcoming';
  label: string;
  value: number;
  tone: string;
}

export function buildOverview(jobs: ScheduledJob[], runs: ScheduledJobRun[], now: number): {
  stats: TaskStat[];
  next: ScheduledJob | null;
} {
  const dayStart = startOfToday(now);
  const today = runs.filter((run) => Date.parse(run.queuedAt) >= dayStart);
  const count = (status: RunStatus): number => today.filter((run) => run.status === status).length;

  let next: ScheduledJob | null = null;
  let nextDelta = Infinity;
  for (const job of jobs) {
    if (!job.enabled) continue;
    const delta = msUntil(job.nextRunAt, now);
    if (delta === null || delta < 0 || delta >= nextDelta) continue;
    nextDelta = delta;
    next = job;
  }
  const upcoming = jobs.reduce((sum, job) => sum + (job.nextRuns || []).filter((iso) => {
    const at = Date.parse(iso);
    return Number.isFinite(at) && at > now && at - now <= 6 * 60 * 60 * 1000;
  }).length, 0);

  /*
   * 「今天挂过、之后还没成功跑过」也要处理。只看 consecutiveFailureCount 不够：
   * patchJobAfterRun 对**跳过**也清零，一次失败后面跟一次跳过，计数归零而任务并没跑成功。
   * 判据只认还存在的任务：删掉任务会留下运行史，它永远不可能再成功一次。
   */
  const unrecovered = (job: ScheduledJob): boolean => {
    const own = today.filter((run) => run.jobId === job.id);
    const failures = own.filter((run) => run.status === 'failed');
    if (failures.length === 0) return false;
    const lastFailure = Math.max(...failures.map((run) => Date.parse(run.queuedAt)));
    const scheduled = failures.some((run) => run.trigger === 'schedule');
    return !own.some((run) => run.status === 'success' && (!scheduled || run.trigger === 'schedule') && Date.parse(run.queuedAt) > lastFailure);
  };
  const attention = jobs.filter((job) => job.autoDisabledReason || (job.consecutiveFailureCount || 0) > 0
    || (job.enabled && (hasTaskHealthFailure(job) || unrecovered(job)))).length;
  const enabled = jobs.filter((job) => job.enabled && !job.autoDisabledReason).length;
  const failed = count('failed');
  const skipped = count('skipped');
  const stat = (key: TaskStat['key'], label: string, value: number, tone = 'text-foreground'): TaskStat =>
    ({ key, label, value, tone: value === 0 ? 'text-muted-foreground' : tone });
  return {
    next,
    stats: [
      stat('enabled', '启用', enabled),
      stat('attention', '需处理', attention, 'text-bad'),
      stat('paused', '停用', jobs.length - enabled),
      stat('today', '今日执行', today.length),
      stat('success', '成功', count('success'), 'text-ok'),
      stat('failed', '失败', failed, 'text-bad'),
      stat('skipped', '跳过', skipped, 'text-warn'),
      stat('upcoming', '6 小时内', upcoming),
    ],
  };
}


/**
 * 今日调度轴。左边是已发生（来自运行记录），右边是待触发（来自服务端投影的 nextRuns）。
 * 密到看不清就不画点：间隔 ≤15 分钟的任务画成一条连续运行带，只把失败标出来。
 */
export function buildTimeline(
  jobs: ScheduledJob[],
  runsByJob: Map<string, ScheduledJobRun[]>,
  now: number,
  selectedId: string,
  options: { onlyJobId?: string } = {},
) {
  const dayStart = startOfToday(now);
  // 本地日长度按真实日历算，不是写死 24 小时——DST 那两天是 23 / 25 小时。
  const dayEnd = startOfNextDay(now);
  const dayMs = dayEnd - dayStart;
  const ratio = (at: number) => Math.max(0, Math.min(100, ((at - dayStart) / dayMs) * 100));

  // onlyJobId：选中态的 44px 细带只画这一条。走「先筛后取前 N」而不是「取前 N 再筛」，
  // 因为排名只留 6 条，选中的任务排在第 7 位时后者会得到空数组——细带静默消失，
  // 页面照常渲染、测试照常绿。
  const pool = options.onlyJobId ? jobs.filter((job) => job.id === options.onlyJobId) : jobs;
  // 「今天这条轴上有东西可画」= 今天跑过，或今天还有待触发。手动 / 外部触发的任务
  // 通常两样都没有，可它们在列表接口里排在最前（按 `nextRunAt || ''` 升序，空串排头），
  // 稳定排序会把这个顺序原样带进来——于是 6 条泳道可能全被「今天什么都不会发生」的
  // 任务占满，而马上要跑的日常任务被算进「另有 N 条未显示」。这条轴就是来看调度的，
  // 不能把调度挤出去（Codex #1471 P2）。
  const hasTodayActivity = (job: ScheduledJob) => {
    if ((runsByJob.get(job.id) || []).some((run) => Date.parse(run.queuedAt) >= dayStart)) return true;
    return (job.nextRuns || []).some((iso) => {
      const at = Date.parse(iso);
      return Number.isFinite(at) && at > now && at < dayEnd;
    });
  };
  const ranked = [...pool].sort((a, b) => {
    const weight = (job: ScheduledJob) =>
      job.autoDisabledReason
        ? 0
        : (job.consecutiveFailureCount || 0) > 0
          ? 1
          : job.id === selectedId
            ? 2
            : hasTodayActivity(job)
              ? 3
              : 4;
    return weight(a) - weight(b);
  });

  const lanes: TimelineLane[] = ranked.slice(0, TIMELINE_LANE_LIMIT).map((job) => {
    const todays = (runsByJob.get(job.id) || []).filter((run) => Date.parse(run.queuedAt) >= dayStart);
    const dense = job.schedule.type === 'interval' && (job.schedule.intervalMinutes || 0) > 0 && (job.schedule.intervalMinutes || 0) <= 15;
    const events: TimelineEvent[] = [];
    for (const run of todays) {
      // 连续带模式下只标失败，成功由带本身表达，否则 288 个点糊成一片。
      if (dense && run.status !== 'failed') continue;
      events.push({
        leftPct: ratio(Date.parse(run.queuedAt)),
        status: run.status,
        title: `${formatTime(run.queuedAt)} · ${runStatusLabel(run.status)}`,
      });
    }
    for (const iso of job.nextRuns || []) {
      const at = Date.parse(iso);
      if (!Number.isFinite(at) || at <= now || at >= dayEnd) continue;
      events.push({ leftPct: ratio(at), status: 'pending', title: `${formatTime(iso)} · 待触发` });
    }
    return {
      id: job.id,
      name: job.name,
      disabled: Boolean(job.autoDisabledReason) || !job.enabled,
      selected: job.id === selectedId,
      tag: job.autoDisabledReason ? '已停用' : scheduleLabel(job),
      dense,
      events,
    };
  });

  // 刻度也要走同一套时间基准。此前刻度写死 hour/24，而事件与「现在」游标已经改成
  // 按真实本地日长度换算——DST 那两天两者就对不上了：点位挪了，03 的刻度还钉在 12.5%
  // （Codex #1471 P2）。这是上一轮那个修复只做了一半。
  // 取当天该整点的**本地时刻**再用同一个 ratio 换算；春季不存在的那一小时由
  // setHours 自然落到跳变之后，刻度正好落在时钟跳过去的位置。
  const hourTicks = [0, 3, 6, 9, 12, 15, 18, 21, 24].map((hour) => {
    if (hour === 24) return { hour, leftPct: 100 };
    const at = new Date(dayStart);
    at.setHours(hour, 0, 0, 0);
    return { hour, leftPct: ratio(at.getTime()) };
  });

  return {
    lanes,
    hourTicks,
    nowRatio: ratio(now),
    nowLabel: new Date(now).toTimeString().slice(0, 5),
    hiddenCount: Math.max(0, pool.length - lanes.length),
  };
}


export interface TimelineHourTick { hour: number; leftPct: number; }


export interface TimelineEvent { leftPct: number; status: RunStatus | 'pending'; title: string; }


export interface TimelineLane { id: string; name: string; disabled: boolean; selected: boolean; tag: string; dense: boolean; events: TimelineEvent[]; }


export const TIMELINE_LANE_LIMIT = 6;
