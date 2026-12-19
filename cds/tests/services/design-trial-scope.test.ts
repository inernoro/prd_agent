import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { designDigest } from '../../src/services/design-package.js';
import type { DesignScreen } from '../../src/shared/design-workspace.js';
import { trialComparison, trialHtml, trialSummary } from '../../scripts/design-trial-report.js';
import { retryTrialJobs, selectTrialJobs, trialJobs, type TrialReport, type TrialRow } from '../../scripts/design-trial-scope.js';

const page: DesignScreen = { id: 'detail', themes: ['light', 'dark'], name: '详情', viewport: 'desktop', impl: null, route: '#/design' };
const scenario = { id: 'open', title: '展开', screenId: page.id, theme: 'dark' as const, steps: [], ruleIds: [] };
const jobs = trialJobs([page], [scenario]);
const inputs = { project: 'demo', manifest: 'manifest', prototype: 'prototype', build: 'bundle', revision: 'git' };
const now = '2026-12-01T00:00:00.000Z';
const rows: TrialRow[] = jobs.map(({ id, name, kind, theme, screen }) => ({
  id, name, kind, theme, screenId: screen.id, note: '检查', seconds: 1, ok: theme === 'light', fixtureDigest: 'data',
  issues: theme === 'light' ? [] : kind === '画面' ? ['V-01'] : ['flow:1:control'],
  imageDigests: kind === '画面' ? [designDigest('prototype'), designDigest('page')] : undefined,
}));
const report: TrialReport = { scope: 'all', title: '稿件', seconds: 3, pending: 0, total: 3, available: 3, failed: 2, rows, inputs, startedAt: now, demoAt: now };

describe('试查范围', () => {
  it('指定画面包括该画面的场景，也能精确到单个主题或操作', () => {
    expect(selectTrialJobs(jobs, 'detail')).toEqual(jobs);
    expect(selectTrialJobs(jobs, 'detail.light, open')).toEqual([jobs[0], jobs[2]]);
    expect(selectTrialJobs(jobs, 'detail.dark')).toEqual([jobs[1]]);
  });

  it('拒绝混入无效编号、丢失的引用和重复任务，避免静默缩小范围', () => {
    expect(() => selectTrialJobs(jobs, 'open,missing')).toThrow('missing');
    expect(() => selectTrialJobs(jobs, '')).toThrow('空编号');
    expect(() => trialJobs([page], [{ ...scenario, screenId: 'removed' }])).toThrow('removed');
    expect(() => trialJobs([page], [scenario, scenario])).toThrow('重复');
    expect(() => trialJobs([{ ...page, id: '../other' }])).toThrow();
    expect(() => trialJobs([{ ...page, themes: ['light'] }], [scenario])).toThrow('主题');
  });

  it('同屏两个主题不夸大成多屏故障，只有跨画面的同一规则才提醒查共用组件', () => {
    const other = { ...rows[1], theme: 'light' as const };
    expect(trialSummary({ ...report, rows: [rows[1], other] })).not.toContain('跨屏');
    expect(trialSummary({ ...report, rows: [rows[1], { ...other, screenId: 'next' }] })).toContain('V-01 位置涉及 2 个画面');
    expect(trialSummary({ ...report, rows: [rows[1], { ...other, screenId: 'next', issues: ['V-04'] }] })).not.toContain('跨屏');
  });

  it('报告写明未查数量，保留单屏波动并区分换步和演示数据变化', () => {
    const ok = { ...rows[2], issues: [], ok: true };
    const html = trialHtml({ ...report, scope: 'retry', title: '标题<script>', rows: [{ ...ok, comparison: trialComparison(ok, rows[2]) }], total: 1, failed: 0 }, path.join('..', 'run #1', 'result.json'), path.join('..', 'run #1', 'index.html'));
    expect(html).toContain('href="./../run%20%231/index.html">查看上轮图文报告');
    expect(html).toContain('href="./../run%20%231/result.json"');
    expect(html).toContain('复查上轮未通过项 1/3 项，本轮未查 2 项');
    expect(html).toContain('本次未复现');
    expect(html).not.toContain('<script>');
    expect(trialComparison(rows[2], rows[2])).toContain('两轮均出现');
    expect(trialComparison({ ...rows[2], issues: ['flow:2:control'] }, rows[2])).toContain('不同');
    expect(trialComparison({ ...ok, fixtureDigest: 'other' }, rows[2])).toContain('无法比较');
    expect(trialComparison({ ...ok, fixtureDigest: undefined }, rows[2])).toContain('未完成取证');
  });
});

describe('同一批输入精确复查', () => {
  let root: string, file: string;
  const save = (change: Partial<TrialReport>) => writeFile(file, JSON.stringify({ ...report, ...change }));
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'trial-retry-'));
    file = path.join(root, 'result.json');
    await save({});
    await writeFile(path.join(root, 'detail.dark.design.png'), 'prototype');
    await writeFile(path.join(root, 'detail.dark.page.png'), 'page');
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('重跑精确主题和失败场景，沿用演示时间和上一份报告摘要，原记录不动', async () => {
    const digest = designDigest(await readFile(file));
    const result = await retryTrialJobs(jobs, inputs, file);
    expect(result).toMatchObject({ digest, jobs: jobs.slice(1), demoAt: now });
    expect(designDigest(await readFile(file))).toEqual(digest);
  });

  it('上轮报告写进仓库后工作区可变为非干净，提交和网页摘要相同时仍能复查', async () => {
    await save({ dirty: false });
    const next = { ...report, dirty: true };
    expect(trialHtml(next)).toContain('工作区提交 git（含本地修改）');
    expect((await retryTrialJobs(jobs, next.inputs, file)).jobs).toEqual(jobs.slice(1));
    await save({ dirty: true });
    expect((await retryTrialJobs(jobs, inputs, file)).jobs).toEqual(jobs.slice(1));
  });

  it.each(Object.keys(inputs))('拒绝串用其他输入 %s', async key => {
    await expect(retryTrialJobs(jobs, { ...inputs, [key]: 'other' }, file)).rejects.toThrow('--only');
  });

  it('拒绝引用修改过的旧截图', async () => {
    await writeFile(path.join(root, 'detail.dark.page.png'), 'modified');
    await expect(retryTrialJobs(jobs, inputs, file)).rejects.toThrow('对照图已变化');
  });

  it('拒绝截断、伪造合计和重复项，不以空跑报告成功', async () => {
    await save({ rows: rows.slice(1) });
    await expect(retryTrialJobs(jobs, inputs, file)).rejects.toThrow('缺少');
    await save({ rows: [rows[0], rows[1], rows[1]] });
    await expect(retryTrialJobs(jobs, inputs, file)).rejects.toThrow('重复');
    await save({ failed: 0 });
    await expect(retryTrialJobs(jobs, inputs, file)).rejects.toThrow('不一致');
    await save({ scope: 'only', rows: [rows[0]], failed: 0, total: 1 });
    await expect(retryTrialJobs(jobs, inputs, file)).rejects.toThrow('没有程序未通过项');
  });
});
