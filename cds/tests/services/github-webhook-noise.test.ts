import { describe, expect, it } from 'vitest';
import {
  WEBHOOK_SUPPORTED_EVENTS,
  WebhookNoiseCounter,
  classifyWebhookNoise,
} from '../../src/services/github-webhook-noise.js';

/**
 * webhook 噪声分流（2026-09-08 宿主过载复盘）。
 * 判据必须与 dispatcher 的真实动作一致：会触发动作的 action 绝不能被判成噪声，
 * 否则 push / rerequested / workflow 完成就静默丢了。
 */
describe('classifyWebhookNoise', () => {
  it('不在支持清单里的事件是噪声', () => {
    for (const ev of ['workflow_job', 'check_suite', 'status', 'pull_request_review', 'star']) {
      expect(WEBHOOK_SUPPORTED_EVENTS.has(ev)).toBe(false);
      expect(classifyWebhookNoise(ev, {}).noise).toBe(true);
    }
  });

  it('check_run 只有 rerequested 不是噪声', () => {
    expect(classifyWebhookNoise('check_run', { action: 'created' }).noise).toBe(true);
    expect(classifyWebhookNoise('check_run', { action: 'completed' }).noise).toBe(true);
    expect(classifyWebhookNoise('check_run', {}).noise).toBe(true);
    expect(classifyWebhookNoise('check_run', { action: 'rerequested' })).toEqual({ noise: false, reason: null });
  });

  it('workflow_run 允许预构建进度回执，其它无关进度仍廉价确认', () => {
    expect(classifyWebhookNoise('workflow_run', { action: 'requested' }).noise).toBe(true);
    expect(classifyWebhookNoise('workflow_run', { action: 'in_progress' }).noise).toBe(true);
    expect(classifyWebhookNoise('workflow_run', { action: 'completed' }).noise).toBe(false);
    const run = { status: 'in_progress', head_branch: 'feature', head_sha: 'a'.repeat(40) };
    expect(classifyWebhookNoise('workflow_run', { action: 'in_progress', workflow_run: { ...run, path: '.github/workflows/branch-image.yml' } }).noise).toBe(false);
    expect(classifyWebhookNoise('workflow_run', { action: 'in_progress', workflow_run: { ...run, path: '.github/workflows/ci.yml' } }).noise).toBe(true);
  });

  it('会触发动作的事件永远不是噪声', () => {
    for (const ev of ['push', 'pull_request', 'issue_comment', 'delete', 'release', 'ping', 'installation', 'repository']) {
      expect(classifyWebhookNoise(ev, { action: 'anything' }).noise, ev).toBe(false);
    }
  });
});

describe('WebhookNoiseCounter 聚合上报', () => {
  it('首条只起表；到达间隔后一次性上报这段时间的分布，之后归零', () => {
    let now = 1_000_000;
    const reports: Array<{ suppressed: number; durationMs: number; byEvent: Record<string, number> }> = [];
    const counter = new WebhookNoiseCounter({
      now: () => now,
      flushIntervalMs: 60_000,
      report: (r) => reports.push(r),
    });
    counter.note('workflow_job', undefined, 5);
    counter.note('check_run', 'created', 3);
    counter.note('check_run', 'created', 4);
    expect(reports).toHaveLength(0);
    expect(counter.stats()).toMatchObject({ suppressedTotal: 3, suppressedSinceFlush: 3 });

    now += 61_000;
    counter.note('check_suite', undefined, 2);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual({
      suppressed: 4,
      durationMs: 14,
      byEvent: { workflow_job: 1, 'check_run.created': 2, check_suite: 1 },
    });
    expect(counter.stats()).toMatchObject({ suppressedTotal: 4, suppressedSinceFlush: 0 });
  });

  /**
   * Codex 四轮 P2：廉价 ack 不写 HTTP 日志，于是这些请求从「按日志统计 webhook 耗时」
   * 的口径里整个消失。若不另记一笔，改前改后对比会把「不再观测」读成「不再耗时」。
   * 这些请求仍然做了签名校验、读 body、路由，时间是真花掉的。
   */
  /**
   * Codex 十轮 P2：这些累计值覆盖的是进程生命周期，不是某个时间窗。度量尺要拿它和
   * 按小时查的日志行比，就必须知道它覆盖多久，否则「相加」本身就是串口径。
   */
  it('stats 带出累计值覆盖的时长（进程启动到现在）', () => {
    let now = 5_000_000;
    const counter = new WebhookNoiseCounter({ now: () => now });
    expect(counter.stats().coveredMs).toBe(0);
    now += 3_600_000;
    counter.note('status', undefined, 4);
    expect(counter.stats().coveredMs).toBe(3_600_000);
    expect(counter.stats().suppressedDurationMs).toBe(4);
  });

  it('如实累计被压掉那些请求仍然花掉的 master 时间', () => {
    const counter = new WebhookNoiseCounter();
    counter.note('workflow_job', undefined, 7);
    counter.note('check_run', 'created', 11);
    counter.note('status', undefined, 0);
    // 负数 / NaN（时钟回拨之类）按 0 记，不污染账本
    counter.note('status', undefined, -5);
    counter.note('status', undefined, Number.NaN);
    expect(counter.stats().suppressedDurationMs).toBe(18);
    expect(counter.stats().suppressedTotal).toBe(5);
  });

  it('flush 没有积累时不上报', () => {
    const reports: unknown[] = [];
    const counter = new WebhookNoiseCounter({ report: (r) => reports.push(r) });
    counter.flush();
    expect(reports).toHaveLength(0);
  });
});
