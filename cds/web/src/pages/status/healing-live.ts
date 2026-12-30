import { DAY_MINUTES, DAY_SLOT_MS, DAY_TREND_MS, HEALING_SLOT_MS, HEALING_SLOTS, TREND_BINS, deploymentReason, healingRank, pastOnly,
  investigations, type HealingLiveIssue, type HealingIssueSummary, type HealingState } from '../../../../src/shared/healing';

export const windows = [5, 15, 60, DAY_MINUTES] as const;
export type Minutes = typeof windows[number];
export const period = (minutes: Minutes) => minutes >= 60 ? minutes / 60 + ' 小时' : minutes + ' 分钟';
export const duration = (ms: number) => ms >= 60_000 ? ms / 60_000 + ' 分钟' : ms / 1000 + ' 秒';
export type Lane = 'waiting' | 'running' | 'done';
export const lanes = ['waiting', 'running', 'done'] as const;
export const laneByState: Record<HealingState, Lane> = {
  watching: 'waiting', 'needs-human': 'waiting', queued: 'waiting', diagnosing: 'running', diagnosed: 'done',
};

const browserFailures: Record<string, string> = {
  network: '网络请求失败', gateway: '网关响应异常', render: '页面渲染中断',
  script: '未处理的脚本错误', promise: '异步操作异常',
};
const deployments: Record<string, string> = {
  'deploy.unknown': '分支部署失败，原因待查', 'runtime.process.crashed': '服务进程退出',
  'cds.run.interrupted': '部署中断', 'cds.run.interrupted-by-restart': '重启导致部署中断',
  'cds.intent.unrecoverable': '无法恢复部署请求', 'cds.state.persist': '部署状态保存失败',
  'build.compile.csharp': 'C# 编译失败', 'registry.authentication_required': '镜像仓库需要认证',
  'config.environment.missing': '缺少环境配置', 'config.managed.plan-invalid': '托管配置无效',
  'config.git.branch-invalid': '分支配置无效', 'cds.git.ref-validation-unavailable': '无法验证 Git 引用',
  'cds.executor.unavailable': '执行器不可用',
  'build.compile.typescript': 'TypeScript 编译失败', 'build.dependencies.missing': '构建依赖缺失',
  'runtime.readiness.timeout': '启动探测超时', 'runtime.port.conflict': '运行端口冲突',
  'artifact.image.pull': '拉取镜像失败', 'runtime.memory.oom': '运行内存不足',
};
const jobs: Record<string, string> = {
  execution: '计划任务执行失败', timeout: '计划任务超时', missed: '计划任务未按时启动',
  interrupted: '计划任务中断', 'artifact-invalid': '计划任务产物异常',
};

export function issueTitle(issue: HealingIssueSummary) {
  if (issue.source === 'browser') return browserFailures[issue.code] ?? '页面异常';
  if (issue.source === 'job') return jobs[issue.code] ?? '计划任务未完成';
  if (issue.source === 'platform') return issue.operation === 'infra-backup' ? '基础设施备份任务失败' : '平台任务失败 · ' + issue.operation;
  if (issue.source === 'deployment') return deploymentReason(issue.code)?.title ?? deployments[issue.code] ?? '分支部署失败 · ' + issue.code;
  if (issue.code === 'branch_stop_partial' || issue.code === 'cds.operation.busy') return investigations[issue.code].title;
  if (issue.code === 'branch_stop_unconfirmed') return '服务停止未确认';
  if (issue.operation.endsWith('/backups')) {
    if (issue.code === 'backup_name_conflict') return '备份名称冲突';
    return issue.operation.startsWith('GET ') ? '备份列表查询失败' : '备份操作失败';
  }
  const routes: Record<string, string> = {
    'POST /branches/:id/stop': '停止分支失败', 'POST /branches/:id/container-env': '读取容器环境变量失败',
    'POST /branches/:id/resources/:resourceId/data/mongo/command': 'MongoDB 命令执行失败',
    'GET /branches/:id/logs': '分支日志读取失败', 'GET /projects/:id/branches': '项目分支列表加载失败',
    'GET /branches/:id/health': '分支健康检查失败',
  };
  return routes[issue.operation] || issue.operation;
}

// Poll responses contain fresh objects and time series even for unchanged issues.
// Rows and tickets only display these fields. Opening details always reads by ID.
export function sameIssueDisplay(a: HealingLiveIssue, b: HealingLiveIssue) {
  return a === b || (a.id === b.id && a.source === b.source && a.code === b.code && a.operation === b.operation
    && a.projectId === b.projectId && a.branchId === b.branchId && a.priority === b.priority
    && a.state === b.state && a.count === b.count && a.attempts === b.attempts
    && a.pastCount === b.pastCount && a.verifiedAt === b.verifiedAt
    && a.lastSeenAt === b.lastSeenAt && a.lastSuccessAt === b.lastSuccessAt);
}

export function matchesText(issue: HealingIssueSummary, text: string) {
  const query = text.trim().toLowerCase();
  return !query || [issueTitle(issue), issue.code, issue.operation, issue.projectId, issue.branchId,
    issue.lastRequestId, issue.id].some(value => value?.toLowerCase().includes(query));
}

export function hasFollowUp(row: HealingIssueSummary) {
  return (row.lastSuccessAt ?? 0) > row.lastSeenAt;
}

export function issueScope(row: HealingIssueSummary) {
  return row.branchId || row.projectId || (pastOnly(row) ? '范围未记录' : 'CDS 全局');
}

export type DisplayStage = HealingState | 'past' | 'followed' | 'verified';
export function displayStage(row: HealingIssueSummary): DisplayStage {
  if (row.verifiedAt && row.verifiedAt > row.lastSeenAt) return 'verified';
  if ((pastOnly(row) || row.state === 'diagnosed') && hasFollowUp(row)) return 'followed';
  if (pastOnly(row)) return 'past';
  return row.state;
}

export function laneFor(row: HealingIssueSummary) {
  if (pastOnly(row) && (row.verifiedAt || hasFollowUp(row))) return 'done';
  return laneByState[row.state];
}

export function orderLane(lane: Lane, rows: HealingLiveIssue[]) {
  // Keep the queue's priority/aging order. Manual follow-up and observation aren't claimable.
  const rank = (row: HealingLiveIssue) => row.state === 'needs-human' ? -1
    : row.state === 'watching' ? Infinity : healingRank(row.queuedAt ?? row.firstSeenAt, row.priority);
  const time = (row: HealingLiveIssue) => (lane === 'running' ? row.startedAt : row.endedAt) ?? row.lastSeenAt;
  return rows.filter(row => laneFor(row) === lane).sort((a, b) =>
    (lane === 'waiting' ? rank(a) - rank(b) : time(b) - time(a) || b.lastSeenAt - a.lastSeenAt) || a.id.localeCompare(b.id));
}

export const maxOffset = (minutes: Minutes) => Math.max(0, Math.floor(HEALING_SLOTS * HEALING_SLOT_MS / (minutes * 60_000)) - 1);
export const GRID_CAPACITY = 1000;
export type SignalCell = { issue: HealingLiveIssue; at: number };
const bins = TREND_BINS;
const empty = () => Array<number>(bins).fill(0);
const cumulative = (points: number[]) => {
  let total = 0;
  return points.map(n => total += n);
};

/** Left telemetry describes a time window. Right lanes show current state, even if an
 * older task didn't see another failure during the window. No state is inferred from counts. */
export function liveWindow(rows: HealingLiveIssue[], asOf: number, minutes: Minutes, offset: number) {
  const step = minutes * 60_000 / bins;
  const day = minutes === DAY_MINUTES;
  const slot = day ? DAY_SLOT_MS : HEALING_SLOT_MS;
  const end = (Math.floor(asOf / slot) + 1) * slot - offset * step * bins;
  const start = end - step * bins;
  const events = empty();
  const firsts = empty();
  const grouped = new Map<string, number>();
  // Every row contributes at most one counter to a five-second bucket. Sort the
  // rows once so simultaneous failures keep the same order across refreshes.
  const samples = new Map<number, Array<{ issue: HealingLiveIssue; count: number }>>();
  let partial = false;
  for (const issue of [...rows].sort((a, b) => b.id.localeCompare(a.id))) {
    const missing = day ? issue.dayIncompleteBefore : issue.incompleteBefore;
    if ((missing !== undefined && missing >= start && issue.firstSeenAt < end) || (day && !issue.dayActivity)) partial = true;
    for (const [at, count] of day ? issue.dayActivity ?? issue.activity : issue.activity) {
      const index = Math.floor((at - start) / step);
      if (index < 0 || index >= bins) continue;
      events[index] += count;
      if (!grouped.has(issue.id)) firsts[index]++;
      grouped.set(issue.id, (grouped.get(issue.id) ?? 0) + count);
      const bucket = samples.get(at) ?? [];
      bucket.push({ issue, count });
      samples.set(at, bucket);
    }
  }
  // Bound the number of DOM cells even during an incident storm. A cell is a real occurrence.
  const cells: SignalCell[] = [];
  latest: for (const at of [...samples.keys()].sort((a, b) => b - a)) {
    for (const { issue, count } of samples.get(at)!) {
      const n = Math.min(count, GRID_CAPACITY - cells.length);
      for (let i = 0; i < n; i++) cells.push({ issue, at });
      if (cells.length >= GRID_CAPACITY) break latest;
    }
  }
  cells.reverse();
  const counts = cumulative(events);
  const unique = cumulative(firsts);
  const total = counts[bins - 1];
  return {
    start, end, step, slot: day ? DAY_TREND_MS : slot, total, grouped, partial, cells, events, counts, unique,
    repeats: events.map((value, i) => value - firsts[i]),
  };
}
export type LiveWindow = ReturnType<typeof liveWindow>;

/** Cross-branch similarity is a view, not a new queue key. Unknown failures
 * aren't an actionable shared cause and must not be ranked together. */
export function dayReport(rows: HealingLiveIssue[], day: LiveWindow) {
  const groups = new Map<string, { title: string; advice: string; branches: Set<string>; issues: HealingLiveIssue[]; count: number }>();
  const during = (at?: number) => at !== undefined && at >= day.start && at < day.end;
  const diagnosed = rows.filter(r => during(r.diagnosedAt));
  const verified = rows.filter(r => during(r.verifiedAt) && r.verifiedAt! > r.lastSeenAt);
  const followed = rows.filter(r => during(r.lastSuccessAt) && hasFollowUp(r) && !r.verifiedAt);
  const past = rows.filter(row => row.pastCount);
  for (const row of rows) {
    const count = day.grouped.get(row.id);
    if (!count || row.source !== 'deployment' || !row.branchId || row.code === 'deploy.unknown') continue;
    const group = groups.get(row.code) ?? { title: issueTitle(row), branches: new Set<string>(), count: 0,
      advice: deploymentReason(row.code)?.nextStep ?? '对照各分支失败阶段和首条错误，核对是否共用执行器、依赖或部署配置。',
      issues: [] as HealingLiveIssue[] };
    group.count += count;
    group.branches.add(JSON.stringify([row.projectId, row.branchId]));
    group.issues.push(row);
    groups.set(row.code, group);
  }
  const common = [...groups.values()].filter(g => g.branches.size > 1)
    .sort((a, b) => b.branches.size - a.branches.size || b.count - a.count);
  return { common, diagnosed, verified, followed, past };
}
