import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealingService } from '../../src/services/healing.js';
import { HealingInvestigations } from '../../src/services/healing-investigations.js';
import { healingDayReader, projectDay, relatedDeployments } from '../../src/services/healing-day.js';
import { deploymentSignal, jobSignal } from '../../src/services/healing-sources.js';
import { LocalHealingStore, countActivity, type HealingRow } from '../../src/services/healing-store.js';
import { fingerprint } from '../../src/services/healing-queue.js';
import { dayCutoff, type HealingTask } from '../../src/shared/healing.js';
import type { CdsState, DeploymentRun, ScheduledJobRun } from '../../src/types.js';
import type { ServerEventRecord } from '../../src/services/server-event-log-store.js';
import type { PlatformTaskView } from '../../src/services/platform-tasks.js';
import { liveWindow, dayReport, orderLane, issueTitle } from '../../web/src/pages/status/healing-live.js';

const hour = 3600_000;
const now = Date.now();
const time = (at: number) => new Date(at).toISOString();
const memory = 'cds.start.memory_timeout';
const conflict = 'deployment.artifact_conflict';
const deployment = (n: number, branchId = 'a', code = memory, at = now - n * hour, projectId = 'one') => ({
  id: 'dr_' + String(n).padStart(24, '0'), status: code ? 'failed' : 'running', projectId, branchId,
  startedAt: time(at - 100), finishedAt: time(at), commitSha: '1234567890abcdef',
  failure: code ? { code, serviceId: 'private-target', summary: 'private-summary' } : undefined,
} as DeploymentRun);
function job(n: number, at: number, verifiedAt?: number) {
  return { id: 'sjr_' + String(n).padStart(16, '0'), projectId: 'one', jobId: 'private-job',
    status: verifiedAt ? 'success' : 'failed', finishedAt: time(verifiedAt ?? at),
    failureKind: verifiedAt ? undefined : 'interrupted',
    recovery: verifiedAt ? { failureKind: 'interrupted', failedAt: time(at), verifiedAt: time(verifiedAt), error: 'private' } : undefined,
  } as ScheduledJobRun;
}
function state(runs: DeploymentRun[], jobs: ScheduledJobRun[] = []) {
  return { getState: () => ({
    projects: [{ id: 'one' }], branches: { a: {}, b: {} }, scheduledJobs: [{ enabled: true }, { enabled: false }],
    deploymentRuns: Object.fromEntries(runs.map(run => [run.id, run])), scheduledJobRuns: jobs,
  } as CdsState) };
}
const tasks = { list: () => [{ name: '基础设施健康', status: 'attention', lastFinishedAt: time(now - 5_000),
  message: 'private-result' } as PlatformTaskView] };
const incident = (id: string, action: string, at: number, route = '/branches/:id/resources/:resourceId/backups') => ({
  _id: id, source: 'api-incidents', ts: new Date(at), operationId: 'private-chain', requestId: id, message: 'private-message',
  action: 'api.request.' + action, details: {
    method: 'GET', route, status: action === 'recovered' ? 200 : 500, occurrences: action === 'repeated' ? 7 : 1,
    code: 'backup_storage_unwritable', lastFailureAt: time(at),
  },
} as ServerEventRecord);
const instances: HealingService[] = [];
function open(clock = () => now) {
  const service = new HealingService(new LocalHealingStore(null), { now: clock, paused: true });
  instances.push(service);
  return service;
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(instances.splice(0).map(s => s.close()));
});

describe('24 小时只读归集', () => {
  it('繁忙的两次查询和一次部署只在同项目归为一单，排除停服、伪造路由和其他项目', async () => {
    const run = deployment(1, 'deployment', 'deploy.unknown');
    run.phase = 'deploy';
    run.failure!.summary = '任务执行繁忙，请稍后重试。';
    const rows = ['query-a', 'query-b', 'down', 'other-project', 'other-route'].map((branchId, i) => {
      const row = incident('7111baf' + i, 'failed', now - hour - i * 50_000, i === 4 ? '/other' :
        '/branches/:id/resources/:resourceId/data/mongo/command');
      row.projectId = i === 3 ? 'other' : 'one';
      row.branchId = branchId;
      row.operationId = 'chain-' + i;
      Object.assign(row.details!, { status: i === 2 ? 500 : 503, method: 'POST', code: 'cds.operation.busy' });
      return row;
    });
    const service = open();
    service.start(healingDayReader(state([run]), tasks, { findRecent: async () => rows }, now));
    const { issues } = await service.live();
    const busy = issues.filter(r => r.projectId === 'one' && r.code === 'cds.operation.busy');
    expect(busy).toHaveLength(3);
    expect(busy.map(issueTitle)).toEqual(Array(3).fill('任务执行繁忙'));
    const desk = new HealingInvestigations(new LocalHealingStore(null), () => now, 'one');
    await desk.observe(issues, now);
    expect((await desk.claim('one'))?.work).toMatchObject({ branches: 3, occurrences: 3, deployments: 1 });
    expect(await desk.claim('one')).toBeUndefined();
    expect(await desk.claim('other')).toBeUndefined();
    await desk.close();
  });

  it('旧网络失败在近一天、实时回调和跨分支统计中按同一原因读取，旧账本不变', async () => {
    const runs = [deployment(1, 'a', 'deploy.unknown'), deployment(2, 'b', 'deploy.unknown'),
      deployment(3, 'c', 'deploy.unknown', now - hour, 'other')];
    for (const run of runs) {
      run.phase = 'deploy';
      run.failure!.summary = '旧服务网络关系无法确认，保持旧入口';
    }
    const item = deploymentSignal(runs[0], now - hour);
    expect(item.code).toBe('runtime.network.unconfirmed');
    const source = state(runs);
    const service = open();
    service.start(healingDayReader(source, tasks, null, now));
    const data = await service.live();
    expect(data.issues.map(i => issueTitle(i))).toEqual(Array(3).fill('旧服务主网络未确认'));
    expect(relatedDeployments(source, item as unknown as HealingTask, now)).toEqual({ branches: 2, occurrences: 2 });
    expect(runs.every(run => run.failure?.code === 'deploy.unknown')).toBe(true);
  });

  it('历史停止失败只信本次操作的结构化计数，缺失、相互矛盾和其他 503 均不推测为部分完成', async () => {
    const rows = [5, 0, -1, undefined, 3].map((confirmed, i) => {
      const row = incident('7111baf' + i, 'failed', now - hour - i, i === 4 ? '/other' : '/branches/:id/stop');
      row.projectId = 'one';
      row.branchId = 'a';
      row.operationId = 'chain-' + i;
      Object.assign(row.details!, { status: 503, method: 'POST', code: 'branch_stop_partial',
        stop: confirmed === undefined ? undefined : { confirmed, unconfirmed: 1, raw: 'private' } });
      return row;
    });
    const service = open();
    service.start(healingDayReader(state([]), tasks, { findRecent: async () => rows }, now));
    const { issues } = await service.live();
    const partial = issues.filter(item => item.code === 'branch_stop_partial');
    expect(partial).toHaveLength(1);
    expect(issueTitle(partial[0])).toBe('部分服务停止未确认');
    const detail = await service.detail(partial[0].id, true);
    expect(detail?.evidence[0].stop).toEqual({ confirmed: 5, unconfirmed: 1 });
    expect(issues.filter(item => item.code === 'http_503')).toHaveLength(4);
  });

  it('从运行账本还原部署，区分分支、原因、后续成功和核验，不写入、不领取、不泄露原文', async () => {
    const before = [deployment(4), deployment(3), deployment(2, 'b'), deployment(5, 'b', conflict),
      deployment(1, 'a', ''), deployment(25), deployment(0), deployment(6, 'a', 'private-code'),
      deployment(7, 'b', 'private-code'), deployment(8, 'c', '', now - hour)];
    const reader = healingDayReader(state(before), tasks, { findRecent: async () => [] }, now);
    const service = open();
    service.start(reader);
    const data = await service.live();
    expect(data.coverage).toMatchObject({ branches: 2, jobs: 1, projects: 1,
      tasks: [{ status: 'attention', name: '基础设施健康' }], incidents: 'available' });
    expect(data.issues).toHaveLength(5);
    const day = liveWindow(data.issues, now, 1440, 0);
    expect(day.total).toBe(6);
    expect(liveWindow(data.issues, now, 60, 0).total).toBe(0);
    const report = dayReport(data.issues, day);
    expect(report.common).toHaveLength(1);
    expect(report.common[0].count).toBe(3);
    expect(report.common[0].branches.size).toBe(2);
    expect(report.diagnosed).toHaveLength(0);
    expect(report.verified).toHaveLength(0);
    expect(report.followed).toHaveLength(2);
    expect(orderLane('done', data.issues)).toHaveLength(2);
    const card = data.issues.find(i => i.branchId === 'a' && i.code === memory)!;
    expect(card).toMatchObject({ count: 2, pastCount: 2, lastSuccessAt: now - hour });
    const detail = await service.detail(card.id, true);
    expect(detail?.evidence.map(e => e.at)).toEqual([now - 4 * hour, now - 3 * hour]);
    expect(detail?.history).toEqual([]);
    expect(JSON.stringify([data, detail])).not.toMatch(/private|references|recentBatches|leaseHash/);
    expect(await service.detail(card.id)).toBeUndefined();
    expect((await service.list({})).matching).toBe(0);
    expect(await service.runAvailable()).toBe(0);
  });

  it('部署和计划任务源记录轮换后保留本次启动看到的失败，继续追踪后续结果，到期即退出', async () => {
    const runs = [deployment(2), deployment(1, 'b')];
    const jobs = [job(3, now - 3 * hour)];
    const source = state(runs, jobs);
    const read = healingDayReader(source, tasks, null, now, 2);
    const boot = await read(now);
    expect(boot.coverage.deploymentLimit).toBe(2);
    expect(boot.observations).toHaveLength(3);
    runs.splice(0, 2, deployment(4, 'a', '', now + 5000), deployment(5, 'b', memory, now + 10000));
    jobs[0] = job(3, now - 3 * hour, now + 5000);
    const next = await read(now + 30_000);
    expect(next.observations).toHaveLength(3);
    const task = deploymentSignal(runs[1], now + 10000) as unknown as HealingTask;
    expect(relatedDeployments(source, task, now + 30_000, next)).toEqual({ branches: 2, occurrences: 3 });
    jobs.length = runs.length = 0;
    const later = await read(now + 60_000);
    const { issues } = projectDay([], later, now + 60_000);
    expect(issues).toHaveLength(3);
    expect(issues.find(r => r.branchId === 'a')?.lastSuccessAt).toBe(now + 5000);
    expect(issues.find(r => r.source === 'job')?.verifiedAt).toBe(now + 5000);
    const expired = await read(now + 24 * hour + 10_000);
    expect(expired.coverage.deploymentLimit).toBeUndefined();
    expect(expired.observations).toHaveLength(0);
    expect(expired.outcomes.size).toBe(0);
  });

  it('重启时按运行 ID 与请求 ID 加时间去重，实时状态优先，历史不改变诊断计数', async () => {
    let clock = now;
    const service = open(() => clock);
    const previous = deployment(2);
    const id = service.capture(deploymentSignal(previous, now - 2 * hour + 1))!;
    const route = '/branches/:id/resources/:resourceId/backups';
    service.capture({ source: 'http', projectId: 'one', operation: 'GET ' + route, code: 'backup_storage_unwritable',
      target: 'private', evidence: { requestId: '1234abcd', status: 500, at: now - hour }, priority: 1 });
    await service.flush();
    const findRecent = vi.fn(async () => [incident('1234abcd', 'failed', now - hour)]);
    const read = healingDayReader(state([deployment(4), previous]), tasks, { findRecent }, now);
    service.start(read);
    const first = await service.live();
    expect(first.issues).toHaveLength(2);
    expect(first.issues.find(i => i.id === id)).toMatchObject({ state: 'queued', pastCount: 1, count: 2 });
    expect((await service.detail(id, true))?.evidence).toHaveLength(2);
    expect((await service.detail(id))?.count).toBe(1);
    clock += 3_000;
    service.capture(deploymentSignal(deployment(0), clock));
    await service.flush();
    expect((await service.live()).issues.find(i => i.id === id)).toMatchObject({ count: 3, pastCount: 1 });
    expect((await service.list({})).totals.events).toBe(3);
    await read(clock);
    expect(findRecent).toHaveBeenCalledTimes(1);
    clock += 25 * hour;
    expect((await service.live()).issues.find(i => i.id === id)).toMatchObject({ count: 2, dayActivity: [] });
  });

  it('补齐采集暂时停用时的新失败，保留原队列和尝试，只以实际最后一次运行判定核验', async () => {
    const service = open();
    const older = job(4, now - 4 * hour);
    const gap = job(3, now - 3 * hour, now - hour);
    const latest = deployment(1);
    const id = service.capture(jobSignal(older, now - 4 * hour))!;
    const branch = service.capture(deploymentSignal(deployment(5), now - 5 * hour))!;
    service.capture(deploymentSignal(latest, now - hour));
    await service.flush();
    service.start(healingDayReader(state([deployment(5), deployment(3), latest], [older, gap]), tasks, null, now));
    const data = await service.live();
    expect(liveWindow(data.issues, now, 1440, 0).total).toBe(5);
    expect(data.issues.find(r => r.id === branch)).toMatchObject({ pastCount: 1, count: 3 });
    expect(await service.detail(id, true)).toMatchObject({ lastSeenAt: now - 3 * hour, verifiedAt: now - hour,
      pastCount: 1, count: 2, state: 'queued', attempts: 0 });
    expect(await service.detail(id)).toMatchObject({ lastSeenAt: now - 4 * hour, count: 1 });
    expect((await service.list({})).totals.events).toBe(3);
  });

  it('旧版未知分类须有完整且一致的运行证据才能纠正，不改任务或重复计数', async () => {
    const service = open();
    const runs = [deployment(1), deployment(2, 'b'), deployment(3, 'b', conflict), deployment(4, 'c', conflict)];
    const ids = runs.map(run => service.capture({ ...deploymentSignal(run, Date.parse(run.finishedAt!)), code: 'deploy.unknown' })!);
    await service.flush();
    service.start(healingDayReader(state(runs), tasks, null, now));
    const data = await service.live();
    expect(liveWindow(data.issues, now, 1440, 0).total).toBe(4);
    expect(data.issues.find(row => row.id === ids[0])).toMatchObject({ code: memory, state: 'queued', count: 1 });
    expect(data.issues.find(row => row.id === ids[1])).toMatchObject({ code: 'deploy.unknown', count: 2 });
    expect((await service.detail(ids[3], true))?.code).toBe(conflict);
    expect((await service.detail(ids[3]))?.code).toBe('deploy.unknown');
    expect((await service.list({})).matching).toBe(3);
  });

  it('历史超出 256 张时保留较早的实时队列，截断有明确标记', async () => {
    const service = open();
    const id = service.capture({ source: 'browser', projectId: 'demo', code: 'render', operation: 'status',
      priority: 2, evidence: { at: now - 2 * hour } });
    await service.flush();
    const runs = Array.from({ length: 360 }, (_, n) => deployment(n + 1, 'branch-' + n, memory, now - n - 1));
    service.start(healingDayReader(state(runs), tasks, null, now));
    const page = await service.live();
    expect(page.issues).toHaveLength(256);
    expect(page.truncated).toBe(true);
    expect(page.issues[0].branchId).toBe('branch-0');
    expect(page.issues.at(-1)).toMatchObject({ id, state: 'queued' });
    expect((await service.list({})).matching).toBe(1);
  });

  it('接口按留存失败记录计数，排除自身、敏感路径、节流和成功，不展开累计次数', async () => {
    const bad = incident('bad', 'failed', now - 500, '/x?private=secret');
    const rows = [incident('88888888', 'failed', now - hour), incident('99999999', 'repeated', now - 5000),
      incident('77777777', 'recovered', now - 100), bad, incident('bad2', 'failed', now - 1, '/healing/live'),
      incident('bad3', 'failed', now - 1, '/api/client-events'), incident('bad4', 'throttled', now - 1),
      incident('bad5', 'failed', now - 25 * hour), incident('aaaabbbb', 'failed', now + 1)];
    const findRecent = vi.fn(async () => rows);
    const service = open();
    service.start(healingDayReader(state([]), tasks, { findRecent }, now));
    const data = await service.live();
    expect(findRecent).toHaveBeenCalledWith({ since: new Date(dayCutoff(now)), before: new Date(now), source: 'api-incidents', limit: 1000 });
    expect(data.coverage?.incidents).toEqual('limited');
    expect(data.issues).toHaveLength(1);
    expect(data.issues[0]).toMatchObject({ count: 2, lastSuccessAt: now - 100, priority: 1, lastRequestId: '99999999' });
    expect(JSON.stringify(data)).not.toMatch(/private|secret|verifiedAt/);
  });

  it.each([0, 1])('按请求编号与时间接回日志中的后续成功，补齐同一链漏采的 %i 次失败，不改实时问题', async missing => {
    const service = open();
    const first = incident('abbacafe', 'failed', now - hour);
    const capture = (target: string, at: number) => service.capture({ source: 'http', projectId: 'one', branchId: 'a',
      operation: 'GET ' + first.details!.route, code: 'backup_storage_unwritable', target, priority: 1,
      evidence: { at, requestId: 'abbacafe', status: 500 } })!;
    const id = capture('mysql', now - hour);
    const other = capture('redis', now - hour + 1);
    await service.flush();
    const stored = await service.detail(id);
    const records = [incident('aaaaaaaa', 'recovered', now - 500), first];
    if (missing) records.splice(1, 0, incident('bbbbbbbb', 'repeated', now - 10_000));
    service.start(healingDayReader(state([]), tasks, { findRecent: async () => records }, now));
    const { issues } = await service.live();
    expect(issues).toHaveLength(2);
    expect(issues.find(r => r.id === id)).toMatchObject({ count: 1 + missing, lastSuccessAt: now - 500 });
    expect(issues.find(r => r.id === id)?.pastCount ?? 0).toBe(missing);
    expect(issues.find(r => r.id === other)?.lastSuccessAt).toBeUndefined();
    const day = liveWindow(issues, now, 1440, 0);
    expect(day.total).toBe(2 + missing);
    expect(dayReport(issues, day).followed.map(row => row.id)).toEqual([id]);
    expect(dayReport(issues, day).verified).toHaveLength(0);
    expect(await service.detail(id, true)).toMatchObject({ count: 1 + missing, lastSuccessAt: now - 500 });
    expect(await service.detail(id)).toEqual(stored);
    expect((await service.list({})).totals.events).toBe(2);
  });

  it('已关联的接口成功按成功时间过期，原失败离开窗口后不再贡献次数', async () => {
    const store = new LocalHealingStore(null);
    const service = new HealingService(store, { now: () => now, paused: true });
    instances.push(service);
    const at = now - 23 * hour, successAt = now - hour;
    const failure = incident('1234abcd', 'failed', at);
    const id = service.capture({ source: 'http', projectId: 'one', operation: 'GET ' + failure.details!.route,
      code: 'backup_storage_unwritable', target: 'private', priority: 1,
      evidence: { at, status: 500, requestId: '1234abcd' } })!;
    await service.flush();
    const findRecent = vi.fn(async () => [incident('abcd1234', 'recovered', successAt), failure]);
    const read = healingDayReader(state([]), tasks, { findRecent }, now);
    const rows = await store.recent();
    expect(projectDay(rows, await read(now), now).issues[0].lastSuccessAt).toBe(successAt);
    const later = now + 2 * hour;
    const snapshot = await read(later);
    const { issues } = projectDay(rows, snapshot, later);
    const day = liveWindow(issues, later, 1440, 0);
    expect(day.total).toBe(0);
    expect(dayReport(issues, day).followed.map(row => row.id)).toEqual([id]);
    expect(dayReport(issues, day).verified).toHaveLength(0);
    expect(projectDay([], snapshot, later).issues).toHaveLength(0);
    expect(projectDay([{ ...rows[0], lastSeenAt: now }], snapshot, later).issues[0].lastSuccessAt).toBeUndefined();
    const expired = successAt + 24 * hour;
    expect(projectDay(rows, await read(expired), expired).issues[0].lastSuccessAt).toBeUndefined();
    expect(findRecent).toHaveBeenCalledTimes(1);
    expect((await service.detail(id))?.lastSuccessAt).toBeUndefined();
  });

  it('请求证据有冲突时不把后续成功交给任意一个资源', async () => {
    const service = open();
    const first = incident('abcdef01', 'failed', now - hour);
    for (const target of ['mysql', 'redis']) {
      service.capture({ source: 'http', projectId: 'one', operation: 'GET ' + first.details!.route,
        code: 'backup_storage_unwritable', target, priority: 1,
        evidence: { at: now - hour, status: 500, requestId: 'abcdef01' } });
    }
    await service.flush();
    service.start(healingDayReader(state([]), tasks, {
      findRecent: async () => [first, incident('cccccccc', 'recovered', now - 500)],
    }, now));
    const { issues } = await service.live();
    expect(issues).toHaveLength(2);
    expect(issues.every(row => row.count === 1 && !row.lastSuccessAt)).toBe(true);
  });

  it('实时证据滚动淘汰后，范围未记录的旧接口日志不能把同一分钟重复计入', async () => {
    const service = open();
    const at = now - hour;
    const first = incident('1234abcd', 'failed', at);
    for (let i = 0; i < 101; i++) {
      service.capture({ source: 'http', projectId: 'one', operation: 'GET ' + first.details!.route,
        code: 'backup_storage_unwritable', target: 'private', priority: 1,
        evidence: { at: at + i, status: 500, requestId: i ? i.toString(16).padStart(8, '0') : '1234abcd' } });
    }
    await service.flush();
    const earlier = incident('0000ffff', 'failed', at - hour);
    service.start(healingDayReader(state([]), tasks, { findRecent: async () => [first, earlier] }, now));
    const data = await service.live();
    const day = liveWindow(data.issues, now, 1440, 0);
    expect(day.total).toBe(102);
    expect(day.partial).toBe(true);
    expect((await service.list({})).totals.events).toBe(101);
  });

  it('原运行核验才能算恢复，晚到的旧回执不能抹去新的失败', async () => {
    const recovered = job(2, now - 4 * hour, now - hour);
    const snapshot = await healingDayReader(state([], [recovered]), tasks, null, now)(now);
    const { issues } = projectDay([], snapshot, now);
    expect(issues[0]).toMatchObject({ code: 'interrupted', verifiedAt: now - hour, lastSeenAt: now - 4 * hour });
    expect(dayReport(issues, liveWindow(issues, now, 1440, 0)).verified).toHaveLength(1);
    const newer = job(3, now - 2 * hour);
    const fresh = await healingDayReader(state([], [recovered, newer]), tasks, null, now)(now);
    expect(projectDay([], fresh, now).issues[0].verifiedAt).toBeUndefined();
    const service = open();
    service.capture(jobSignal(newer, now - 2 * hour));
    await service.flush();
    service.start(async () => snapshot);
    expect((await service.live()).issues[0].verifiedAt).toBeUndefined();
  });

  it('启动后核验的任务退出源账本仍能回看，复发按运行编号判定，核验到期退出', async () => {
    const clock = Math.floor(now / hour) * hour;
    const runs: ScheduledJobRun[] = [];
    const read = healingDayReader(state([], runs), tasks, null, clock - 12 * hour);
    await read(clock - 12 * hour);
    const store = new LocalHealingStore(null);
    const service = new HealingService(store, { now: () => clock, paused: true });
    instances.push(service);
    const failed = clock - 11 * hour, verified = failed + 60_000;
    service.capture(jobSignal(job(1, failed), failed));
    await service.flush();
    runs.push(job(1, failed, verified));
    const rows = await store.recent();
    expect(projectDay(rows, await read(verified), verified).issues[0].verifiedAt).toBe(verified);
    runs.length = 0;
    const afterRotation = await read(clock);
    const { issues } = projectDay(rows, afterRotation, clock);
    expect(issues[0]).toMatchObject({ verifiedAt: verified, count: 1 });
    expect(issues[0].pastCount).toBeUndefined();
    expect(dayReport(issues, liveWindow(issues, clock, 1440, 0)).verified).toHaveLength(1);
    service.capture(jobSignal(job(2, failed + 10_000), failed + 10_000));
    await service.flush();
    const next = await store.recent();
    expect(projectDay(next, afterRotation, clock).issues[0].verifiedAt).toBeUndefined();
    runs.push(job(2, failed + 10_000, clock - hour), job(1, failed, clock - 5_000));
    expect(projectDay(next, await read(clock), clock).issues[0].verifiedAt).toBe(clock - hour);
    runs.length = 0;
    const expired = clock + 23 * hour;
    const lastMinute = await read(expired - 60_000);
    expect(projectDay(next, lastMinute, expired - 60_000).issues[0].verifiedAt).toBe(clock - hour);
    expect(projectDay(next, lastMinute, expired).issues[0].verifiedAt).toBeUndefined();
    expect((await read(expired)).outcomes.size).toBe(0);
  });

  it('启动后部署的后续成功不因部署轮换消失，也不计入核验恢复', async () => {
    const runs: DeploymentRun[] = [];
    const read = healingDayReader(state(runs), tasks, null, now - 4 * hour);
    await read(now - 4 * hour);
    const store = new LocalHealingStore(null);
    const service = new HealingService(store, { now: () => now, paused: true });
    instances.push(service);
    const failure = deployment(3);
    const success = deployment(1, 'a', '');
    runs.push(failure, success);
    service.capture(deploymentSignal(failure, now - 3 * hour));
    await service.flush();
    await read(now - hour);
    runs.length = 0;
    const { issues } = projectDay(await store.recent(), await read(now), now);
    const report = dayReport(issues, liveWindow(issues, now, 1440, 0));
    expect(report.followed).toHaveLength(1);
    expect(report.verified).toHaveLength(0);
    expect(report.past).toHaveLength(0);
    expect((await read(now + 23 * hour)).outcomes.size).toBe(0);
  });

  it('重启后只按核验时间统计当天恢复，窗口外的原故障不新增观察或诊断', async () => {
    const at = now - 24.5 * hour;
    const verified = now - hour;
    const recovered = job(7, at, verified);
    const read = healingDayReader(state([], [recovered]), tasks, null, now);
    const snapshot = await read(now);
    expect(snapshot.observations).toHaveLength(0);
    expect(projectDay([], snapshot, now).issues).toHaveLength(0);
    const service = open();
    const id = service.capture(jobSignal(job(7, at), at))!;
    await service.flush();
    const original = await service.detail(id);
    service.start(read);
    const { issues } = await service.live();
    const day = liveWindow(issues, now, 1440, 0);
    expect(day.total).toBe(0);
    expect(dayReport(issues, day).verified).toHaveLength(1);
    expect(await service.detail(id, true)).toMatchObject({ count: 1, verifiedAt: verified });
    expect(await service.detail(id)).toEqual(original);
    expect((await read(now + 23 * hour)).outcomes.size).toBe(0);
  });

  it('原部署已离开当天账本时仍按项目和分支匹配后续成功，不生成过去的异常', async () => {
    const service = open();
    const old = deployment(25);
    service.capture(deploymentSignal(old, now - 25 * hour));
    service.capture(deploymentSignal(deployment(26, 'a', memory, now - 26 * hour, 'other'), now - 26 * hour));
    await service.flush();
    service.start(healingDayReader(state([deployment(1, 'a', '')]), tasks, null, now));
    const { issues } = await service.live();
    const day = liveWindow(issues, now, 1440, 0);
    expect(day.total).toBe(0);
    expect(dayReport(issues, day).followed.map(row => row.projectId)).toEqual(['one']);
    expect(dayReport(issues, day).verified).toHaveLength(0);
  });

  it('启动未就绪时不缓存空查询，恢复后再读取，真实空库只查一次', async () => {
    vi.useFakeTimers();
    let clock = now;
    let ready = false;
    const service = open(() => clock);
    const findRecent = vi.fn(async () => []);
    service.start(healingDayReader(state([deployment(1)]), tasks, { findRecent }, now, 50,
      () => ready ? 'available' : 'failed'));
    await vi.advanceTimersByTimeAsync(1);
    expect(service.health()).toMatchObject({ degraded: true, lastDegradedAt: now });
    expect((await service.live()).coverage?.incidents).toBe('failed');
    expect((await service.live()).issues).toHaveLength(1);
    expect(findRecent).not.toHaveBeenCalled();

    ready = true;
    clock += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(service.health()).toMatchObject({ degraded: false, lastDegradedAt: now });
    expect((await service.live()).coverage?.incidents).toBe('available');
    clock += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(findRecent).toHaveBeenCalledTimes(1);
  });

  it('日志库启用状态取自主库，即使审计代理能返回空列表或启动已满一天', async () => {
    const findRecent = vi.fn(async () => []);
    for (const status of ['disabled', 'failed'] as const) {
      const read = healingDayReader(state([deployment(1)]), tasks, { findRecent }, now, 50, () => status);
      expect((await read(now)).coverage.incidents).toBe(status);
      expect((await read(now + 25 * hour)).coverage.incidents).toBe(status);
    }
    expect(findRecent).not.toHaveBeenCalled();
  });

  it('无需打开页面，历史读取失败会进入常设探针，恢复后保留故障时间', async () => {
    vi.useFakeTimers();
    let clock = now;
    const service = open(() => clock);
    const findRecent = vi.fn().mockRejectedValueOnce(new Error('private')).mockResolvedValue([]);
    service.start(healingDayReader(state([deployment(1)]), tasks, { findRecent }, now));
    await vi.advanceTimersByTimeAsync(1);
    expect(service.health()).toMatchObject({ degraded: true, lastDegradedAt: now });
    expect((await service.live()).issues).toHaveLength(1);
    expect((await service.live()).coverage?.incidents).toBe('failed');
    clock += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(service.health()).toMatchObject({ degraded: false, lastDegradedAt: now });
    expect((await service.live()).coverage?.incidents).toBe('available');
  });

  it('旧日志查询超时不阻挡运行账本和巡检，未完成时不会反复提交查询', async () => {
    vi.useFakeTimers();
    let clock = now;
    const service = open(() => clock);
    let resolve!: (rows: ServerEventRecord[]) => void;
    const findRecent = vi.fn(() => new Promise<ServerEventRecord[]>(done => { resolve = done; }));
    service.start(healingDayReader(state([deployment(1)]), tasks, { findRecent }, now));
    await vi.advanceTimersByTimeAsync(2_000);
    const failed = await service.live();
    expect(failed.coverage).toMatchObject({ incidents: 'failed', branches: 2 });
    expect(failed.issues).toHaveLength(1);
    clock += 32_000;
    await vi.advanceTimersByTimeAsync(32_000);
    expect(findRecent).toHaveBeenCalledTimes(1);
    resolve([incident('aaaa1111', 'failed', now - hour)]);
    clock += 32_000;
    await vi.advanceTimersByTimeAsync(32_000);
    expect((await service.live()).coverage?.incidents).toBe('available');
    expect((await service.live()).issues).toHaveLength(2);
    expect(service.health().degraded).toBe(false);
  });

  it('同项目同类型才进入 Agent 证据，只传计数，不传其他分支标识', async () => {
    const source = state([deployment(1), deployment(2, 'private-peer'), deployment(3, 'a', conflict),
      deployment(4, 'c', memory, now - hour, 'other'), deployment(26, 'old')]);
    const service = new HealingService(new LocalHealingStore(null), {
      now: () => now, related: (task, at) => relatedDeployments(source, task, at),
    });
    instances.push(service);
    const item = deploymentSignal(deployment(1), now - hour);
    const id = service.capture(item)!;
    await service.flush();
    expect(await service.runAvailable()).toBe(1);
    const detail = await service.detail(id);
    expect(detail?.history[0].diagnosis?.evidence).toContain('2 个分支发生同类异常，共 2 次');
    expect(JSON.stringify(detail)).not.toContain('private-peer');
    expect(relatedDeployments(source, { ...item, code: 'deploy.unknown' } as unknown as HealingTask, now)).toBeUndefined();
    expect(id).toBe(fingerprint(item));
  });

  it('旧版精细计数与保留证据重叠只算一次，不能推断的时间明确标为不完整', () => {
    const at = Math.floor(now / 5_000) * 5_000;
    const old = { count: 105, firstSeenAt: at - 4 * hour, lastSeenAt: at, activity: [[at, 102]],
      evidence: [{ at: at - 2 * hour }, { at }] } as HealingRow;
    const next = countActivity(old, [{ at }]);
    expect(next.dayActivity.reduce((n, [, count]) => n + count, 0)).toBe(104);
    expect(next.dayIncompleteBefore).toBeDefined();
    expect(next.activity).toEqual([[at, 103]]);
  });
});
