/**
 * 发布总览回答的是：谁、什么时候、把哪一版、用什么方式、发到了哪个环境，以及接下来会自动发什么。
 * 数据取自真实形状：缺提交说明、环境已归档、任务停用、同一任务发往多个客户环境。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  cleanReleaseLog, releaseMoment, releaseScheduleText, releaseTrigger, scheduledReleases,
} from '../../web/src/lib/releaseActivity.js';
import { releaseActorLabel } from '../../web/src/lib/releaseProvenance.js';
import { RecentReleases, UpcomingReleases } from '../../web/src/pages/release-center/ReleaseActivity.js';
import type { CenterRow, ReleaseRun, ScheduledJobSummary } from '../../web/src/pages/release-center/types.js';

const NOW = new Date(2026, 11, 5, 9, 30).getTime();
const at = (day: number, hour: number, minute = 0): string => new Date(2026, 11, day, hour, minute).toISOString();
const row = (id: string, name: string): CenterRow => ({
  target: { id, projectId: 'op', name, type: 'ssh', isEnabled: true, environment: 'production' },
  currentVersion: '', currentCommit: '', healthStatus: 'healthy', canRollback: false,
});
const run = (over: Partial<ReleaseRun>): ReleaseRun => ({
  releaseId: 'rel', projectId: 'op', branchId: 'op-main', commitSha: 'a'.repeat(40), artifact: { type: 'image', commitSha: 'a'.repeat(40) },
  targetId: 'east', status: 'success', startedAt: at(5, 4, 5), finishedAt: at(5, 4, 8), logs: [], ...over,
});
const job = (id: string, over: Partial<ScheduledJobSummary>): ScheduledJobSummary => ({
  id, projectId: 'op', name: id, enabled: true, schedule: { type: 'daily', timeOfDay: '22:00' }, timeoutSeconds: 60, retryCount: 0, ...over,
});
const ROWS = [row('east', '华东客户'), row('south', '华南客户')];
const noop = (): void => undefined;

describe('发布人和触发方式', () => {
  it('认得出手动、定时、Agent 和回滚；没记录就说没记录', () => {
    expect(releaseTrigger(run({ operator: 'user:1:%E5%BC%A0%E4%B8%89' }))).toBe('manual');
    expect(releaseTrigger(run({ operator: 'system:scheduled-job:sjob_1' }))).toBe('scheduled');
    expect(releaseTrigger(run({ operator: 'ai:key:abc' }))).toBe('agent');
    expect(releaseTrigger(run({ operator: 'user:1:a', rollbackOf: 'rel-0' }))).toBe('rollback');
    expect(releaseTrigger(run({ operator: undefined }))).toBe('unknown');
    expect(releaseActorLabel('system:scheduled-job:sjob_1')).toBe('定时任务');
  });
});

describe('发布时间', () => {
  it('今天、昨天、明天用口语，更早的带日期，跨年才带年份', () => {
    expect(releaseMoment(at(5, 4, 5), NOW)).toBe('今天 04:05');
    expect(releaseMoment(at(4, 23, 59), NOW)).toBe('昨天 23:59');
    expect(releaseMoment(at(6, 0, 0), NOW)).toBe('明天 00:00');
    expect(releaseMoment(at(2, 20, 41), NOW)).toBe('12 月 2 日 20:41');
    expect(releaseMoment(new Date(2025, 10, 3, 8, 0).toISOString(), NOW)).toBe('2025 年 11 月 3 日 08:00');
    expect(releaseMoment('', NOW)).toBe('');
    expect(releaseMoment('不是时间', NOW)).toBe('');
  });
});

describe('定时与自动发布', () => {
  const release = (targetId: string) => ({ type: 'release' as const, targetId, requireApproval: true });
  const jobs = [
    job('stopped', { enabled: false, actions: [release('east')] }),
    job('late', { nextRunAt: at(5, 22), actions: [release('east'), { type: 'http' }, release('south')] }),
    job('soon', { nextRunAt: at(5, 12), actions: [release('gone')] }),
    job('push', { schedule: { type: 'push', branchPattern: 'main' }, target: release('south') }),
    job('not-a-release', { actions: [{ type: 'command' }] }),
  ];

  it('一个任务发多个环境就列多行，按下次时间排，停用的在最后，其它任务不混进来', () => {
    expect(scheduledReleases(jobs, ROWS).map((item) => [item.job.id, item.targetName])).toEqual([
      ['soon', ''], ['late', '华东客户'], ['late', '华南客户'], ['push', '华南客户'], ['stopped', '华东客户'],
    ]);
  });

  it('触发条件说人话', () => {
    expect(releaseScheduleText(jobs[1])).toBe('每天 22:00');
    expect(releaseScheduleText(jobs[3])).toBe('推送 main 时');
    expect(releaseScheduleText(job('x', { schedule: { type: 'interval', intervalMinutes: 120 } }))).toBe('每 2 小时');
    expect(releaseScheduleText(job('x', { schedule: { type: 'interval', intervalMinutes: 45 } }))).toBe('每 45 分钟');
    expect(releaseScheduleText(job('x', { schedule: { type: 'manual' } }))).toBe('手动触发');
  });

  it('读取失败时不说「没有自动发布」', () => {
    const html = renderToStaticMarkup(createElement(UpcomingReleases, { entries: [], loading: false, error: '连接超时', nowMs: NOW, onOpen: noop, onCreate: noop }));
    expect(html).toContain('连接超时');
    expect(html).not.toContain('没有自动发布');
  });
});

describe('最近发布', () => {
  const render = (runs: ReleaseRun[]): string => renderToStaticMarkup(createElement(RecentReleases, {
    runs, rows: ROWS, commitMeta: { ['a'.repeat(40)]: { sha: 'a'.repeat(40), subject: '订单导出支持按门店' } }, nowMs: NOW,
    onOpenLogs: noop, onSelect: noop, onSeeAll: noop,
  }));

  it('每行都有内容、环境、发布人、时间、用时和日志', () => {
    const html = render([run({ operator: `user:1:${encodeURIComponent('张三')}` })]);
    for (const text of ['发布成功', '订单导出支持按门店', 'aaaaaaa', '华东客户', '张三', '今天 04:05', '3 分钟', '日志']) expect(html).toContain(text);
  });

  it('没有提交说明、环境已归档、还在发的都如实写', () => {
    const html = render([run({ commitSha: 'b'.repeat(40), targetId: 'removed', status: 'running', finishedAt: undefined })]);
    expect(html).toContain('没有提交说明');
    expect(html).toContain('已归档的环境');
    expect(html).toContain('进行中');
    expect(html).not.toContain('发布成功');
  });
});

describe('最近发布的近 30 天数字', () => {
  const dora = (over: object) => ({
    windowDays: 30, fromAt: '', toAt: '', frequency: { successCount: 39, perDay: 1.3, medianIntervalMs: 1 },
    changeFailure: { total: 42, failed: 3, ratio: 3 / 42 },
    recovery: { sampleCount: 3, p50Ms: 41 * 60_000, p90Ms: null, ongoingCount: 0, recoveredUnknownDurationCount: 0 },
    leadTime: { sampleCount: 0, eligibleCount: 0, p50Ms: null, p90Ms: null }, ...over,
  });
  const render = (value: ReturnType<typeof dora>): string => renderToStaticMarkup(createElement(RecentReleases, {
    runs: [run({})], rows: ROWS, commitMeta: {}, dora: value, nowMs: NOW, onOpenLogs: noop, onSelect: noop, onSeeAll: noop,
  }));

  it('次数、失败率和恢复用时', () => {
    const html = render(dora({}));
    for (const text of ['42 次', '7.1%', '41 分钟']) expect(html).toContain(text);
  });

  it('样本不足的那一项不出现，不写成 0', () => {
    const html = render(dora({ changeFailure: { total: 1, failed: 0, ratio: null }, recovery: { sampleCount: 0, p50Ms: null, p90Ms: null, ongoingCount: 0, recoveredUnknownDurationCount: 0 } }));
    expect(html).toContain('1 次');
    expect(html).not.toContain('失败率');
    expect(html).not.toContain('恢复用时');
  });
});

describe('发布日志', () => {
  it('去掉终端颜色和光标控制，正文和换行不变', () => {
    const esc = String.fromCharCode(27);
    expect(cleanReleaseLog(`${esc}[32m${esc}[0m Container api ${esc}[34m0.8s ${esc}[0m\r\n${esc}[1A第二行\t完`)).toBe(' Container api 0.8s \n第二行\t完');
  });

  it('每个显示发布日志的地方都先清理', () => {
    const read = (file: string): string => fs.readFileSync(path.resolve(process.cwd(), 'web/src/pages', file), 'utf8');
    for (const file of ['release-center/shared.tsx', 'release-center/EvidenceSection.tsx', 'release-center/FailureDiagnosis.tsx', 'ReleaseConsolePage.tsx']) {
      expect(read(file), file).toContain('cleanReleaseLog(');
    }
  });
});

describe('总览的接线', () => {
  const page = fs.readFileSync(path.resolve(process.cwd(), 'web/src/pages/ReleaseCenterPage.tsx'), 'utf8');
  const fleet = page.slice(page.indexOf("section === 'fleet' ? (\n"), page.indexOf('══ 其余分区'));

  it('第一屏依次是环境、最近发布、自动发布', () => {
    const order = ['<FleetMatrix', '<RecentReleases', '<UpcomingReleases'].map((name) => fleet.indexOf(name));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('审批和主干追溯完整保留在自己的分区，不再压住环境', () => {
    expect(page).toContain("section === 'trace' ? <ReleaseGovernancePanel");
    expect(page).toContain("section === 'trace' ? <ReleaseTraceOverview");
    expect(fleet).not.toContain('ReleaseGovernancePanel');
  });
});
