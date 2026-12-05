import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildAgenda, daysSummary, runNeedsConfirm, runResultLabel, sortTasks, taskDays, taskHasStatus, taskSection, upcomingRuns,
} from '../../web/src/lib/task-center-view.js';
import { startOfToday } from '../../web/src/lib/task-schedule-view.js';
import { PlatformTasks } from '../../web/src/pages/task-center/PlatformTasks.js';
import { RunDetails } from '../../web/src/pages/task-center/RunTable.js';
import type { PlatformTask, ScheduledJob, ScheduledJobAction, ScheduledJobRun } from '../../web/src/types/task-schedule.js';

const DAY = startOfToday(Date.parse('2026-12-05T06:00:00Z'));
const HOUR = 3_600_000;
const NOW = DAY + 10 * HOUR;
const at = (hours: number) => new Date(DAY + hours * HOUR).toISOString();
const localDay = (offset: number) => {
  const d = new Date(DAY + offset * 24 * HOUR);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const job = (id: string, over: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id, projectId: 'p', name: id, enabled: true, schedule: { type: 'daily', timeOfDay: '03:00' }, timeoutSeconds: 60, retryCount: 0, ...over,
});
const run = (id: string, jobId: string, over: Partial<ScheduledJobRun> = {}): ScheduledJobRun => ({
  id, jobId, projectId: 'p', trigger: 'schedule', status: 'success', queuedAt: at(3), ...over,
});

describe('近 30 天', () => {
  it('按天排满 30 格，服务端统计和留存的记录取多的那份，不相加', () => {
    const days = taskDays({ dailyStats: { [localDay(0)]: { success: 5, failed: 1, skipped: 0 }, [localDay(-1)]: { success: 0, failed: 1, skipped: 0 } } }, [
      run('a', 'j', { queuedAt: at(1) }),
      run('b', 'j', { queuedAt: at(-20) }), run('c', 'j', { queuedAt: at(-21), status: 'skipped' }),
      run('d', 'j', { queuedAt: at(2), status: 'running' }),
    ], NOW);
    expect(days).toHaveLength(30);
    expect(days[29]).toEqual({ day: localDay(0), success: 5, failed: 1, skipped: 0 });
    expect(days[28]).toEqual({ day: localDay(-1), success: 1, failed: 0, skipped: 1 });
    expect(days[0]).toMatchObject({ success: 0, failed: 0, skipped: 0 });
  });

  it('成功率不含跳过，没有样本时不写 0%，有失败时不四舍五入成 100%', () => {
    const day = (success: number, failed: number, skipped = 0) => ({ day: 'x', success, failed, skipped });
    expect(daysSummary([day(3, 1, 6)])).toEqual({ runs: 10, failed: 1, rate: 75 });
    expect(daysSummary([day(0, 0, 2)]).rate).toBeNull();
    expect(daysSummary([day(9999, 1)]).rate).toBe(99.9);
  });
});

describe('状态与排序', () => {
  const jobs = [
    job('late', { nextRunAt: at(20) }), job('soon', { nextRunAt: at(11) }), job('off', { enabled: false }),
    job('bad', { nextRunAt: at(22), health: { state: 'execution', message: '执行失败', recoveryRequired: false } }),
    job('auto', { enabled: false, autoDisabledReason: '连续失败' }), job('manual', { schedule: { type: 'manual' }, nextRunAt: null }),
  ];
  const having = (key: Parameters<typeof taskHasStatus>[1]) => jobs.filter((item) => taskHasStatus(item, key, NOW)).map((item) => item.id);

  it('自动停用的既算停用也要处理；人停用的只算停用', () => {
    expect(having('attention')).toEqual(['bad', 'auto']);
    expect(having('paused')).toEqual(['off', 'auto']);
    expect(having('enabled')).toEqual(['late', 'soon', 'bad', 'manual']);
  });

  it('要处理的排前面，其余按下次执行；没有下次的排后面', () => {
    expect(sortTasks(jobs, 'attention', NOW).map((item) => item.id)).toEqual(['bad', 'auto', 'soon', 'late', 'manual', 'off']);
    expect(sortTasks(jobs, 'next', NOW).map((item) => item.id).slice(0, 3)).toEqual(['soon', 'late', 'bad']);
  });
});

describe('日程', () => {
  const daily = job('daily', { nextRuns: [at(15), at(39), at(24 * 8)] });
  const loop = job('loop', { schedule: { type: 'interval', intervalMinutes: 30 }, nextRunAt: at(10.5), nextRuns: [at(10.5), at(11)] });
  const paused = job('paused', { enabled: false, nextRuns: [at(12)] });

  it('今天带上已执行的结果，循环任务不逐次铺开，停用的和 7 天以外的不排', () => {
    const days = buildAgenda([daily, loop, paused], [run('r', 'daily'), run('l', 'loop')], NOW);
    expect(days).toHaveLength(7);
    expect(days[0].events.map((event) => [event.job.id, Boolean(event.run)])).toEqual([['daily', true], ['daily', false]]);
    expect(days[1].events.map((event) => event.job.id)).toEqual(['daily']);
    expect(days.slice(2).flatMap((day) => day.events)).toEqual([]);
  });

  it('接下来：循环任务只列最近一次', () => {
    expect(upcomingRuns([daily, loop, paused], NOW).map((event) => event.job.id)).toEqual(['loop', 'daily', 'daily', 'daily']);
  });
});

describe('手动执行前的确认', () => {
  const withAction = (action: Partial<ScheduledJobAction>) => job('x', { actions: [{ id: 'a', type: 'http', method: 'GET', ...action } as ScheduledJobAction] });
  it('只读请求和只检查不发布的任务直接跑，其余先问', () => {
    expect(runNeedsConfirm(withAction({}))).toBe(false);
    expect(runNeedsConfirm(withAction({ method: 'POST' }))).toBe(true);
    expect(runNeedsConfirm(withAction({ type: 'command', command: 'ls' }))).toBe(true);
    expect(runNeedsConfirm(withAction({ type: 'release', targetId: 't' }))).toBe(true);
    expect(runNeedsConfirm(withAction({ type: 'release', targetId: 't', dryRun: true }))).toBe(false);
  });
});

it('分区来自地址栏，写错退回全部任务', () => {
  expect(['runs', 'calendar', 'platform', 'nope', ''].map((value) => taskSection(new URLSearchParams(value ? { section: value } : {})))).toEqual(['runs', 'calendar', 'platform', 'tasks', 'tasks']);
});

it('失败写明哪一种', () => {
  expect(runResultLabel({ status: 'failed', failureKind: 'missed' })).toBe('漏跑');
  expect(runResultLabel({ status: 'failed' })).toBe('失败');
});

it('运行详情：步骤、原因、日志都在，没有日志就直说', () => {
  const html = renderToStaticMarkup(createElement(RunDetails, {
    run: run('r', 'j', { status: 'failed', error: '报表库返回 502', steps: [{ index: 1, name: '拉取', type: 'http', status: 'success', httpStatus: 200, durationMs: 900 }, { index: 2, name: '写入', type: 'http', status: 'not-run' }] }),
    job: job('j', { recoveryRequiredRunId: 'r' }), onRecover: () => {},
  }));
  for (const text of ['1. 拉取', '900ms · 200', '未执行', '报表库返回 502', '没有日志', '核实已有产物']) expect(html).toContain(text);
});

describe('平台任务', () => {
  const task = (id: string, over: Partial<PlatformTask> = {}): PlatformTask => ({ id, name: id, group: '备份', intervalMs: 6 * HOUR, status: 'success', nextRunAt: at(12), ...over });
  const render = (props: Partial<Parameters<typeof PlatformTasks>[0]>) => renderToStaticMarkup(createElement(PlatformTasks, { tasks: null, loading: false, error: '', now: NOW, onRetry: () => {}, ...props }));

  it('没跑成的排最前，结果和周期都写出来', () => {
    const html = render({ tasks: [task('ok'), task('备份', { status: 'failed', message: '没有可写的备份目录' })] });
    expect(html.indexOf('没有可写的备份目录')).toBeLessThan(html.indexOf('>ok<'));
    for (const text of ['没跑成', '每 6 小时', '正常']) expect(html).toContain(text);
  });

  it('读取失败说明原因，不显示成没有平台任务', () => {
    const html = render({ error: '没有权限' });
    expect(html).toContain('没有权限');
    expect(html).not.toContain('没有平台任务');
  });
});
