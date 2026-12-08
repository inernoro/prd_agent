import { describe, expect, it } from 'vitest';
import { PlatformTaskRegistry } from '../../src/services/platform-tasks.js';

const MIN = 60_000;

function setup() {
  let now = 1_000_000;
  const registry = new PlatformTaskRegistry(() => now);
  return { registry, at: () => now, advance: (ms: number) => { now += ms; }, task: (id: string) => registry.list().find((item) => item.id === id)! };
}

describe('平台任务登记', () => {
  it('没跑过就是没跑过；首跑用启动延迟，之后按周期', () => {
    const { registry, advance, task, at } = setup();
    const start = at();
    registry.track({ id: 't', name: '备份', group: '备份', intervalMs: 60 * MIN, firstDelayMs: 10 * MIN }, () => {});
    expect(task('t')).toMatchObject({ status: 'waiting', runs: 0, nextRunAt: new Date(start + 10 * MIN).toISOString() });
    advance(11 * MIN);
    expect(task('t').nextRunAt).toBe(new Date(start + 60 * MIN).toISOString());
    advance(60 * MIN);
    expect(task('t').nextRunAt).toBe(new Date(start + 120 * MIN).toISOString());
  });

  it('记下结论和用时；任务自己报告的结论优先；抛错算没跑成且不向外抛', async () => {
    const { registry, advance, task } = setup();
    const run = registry.track({ id: 't', name: '检查', group: '安全', intervalMs: MIN }, async () => { advance(1500); registry.report('t', 'attention', '2 项要处理'); });
    await run();
    expect(task('t')).toMatchObject({ status: 'attention', message: '2 项要处理', durationMs: 1500, runs: 1, failures: 0 });
    const broken = registry.track({ id: 'b', name: '坏的', group: '巡检', intervalMs: MIN }, () => { throw new Error('读不到容器列表'); });
    await expect(broken()).resolves.toBeUndefined();
    expect(task('b')).toMatchObject({ status: 'failed', message: '读不到容器列表', failures: 1 });
  });

  it('上一轮还没完时再次触发，不改正在跑的那一轮', async () => {
    const { registry, advance, task } = setup();
    let finish = () => {};
    let calls = 0;
    const run = registry.track({ id: 't', name: '慢', group: '备份', intervalMs: MIN }, () => { calls += 1; return calls === 1 ? new Promise<void>((resolve) => { finish = resolve; }) : undefined; });
    const first = run();
    advance(2 * MIN);
    await run();
    expect(task('t')).toMatchObject({ status: 'running', runs: 0 });
    finish();
    await first;
    expect(task('t')).toMatchObject({ status: 'success', durationMs: 2 * MIN, runs: 1 });
  });

  it('自己有账本的任务读它的账本', () => {
    const { registry, task } = setup();
    let last: { at: string; status: 'attention'; message: string } | null = null;
    registry.observe({ id: 'j', name: '清理', group: '清理', intervalMs: MIN }, () => last);
    expect(task('j').status).toBe('waiting');
    last = { at: '2026-12-05T01:00:00.000Z', status: 'attention', message: '失败 2 个' };
    expect(task('j')).toMatchObject({ status: 'attention', lastFinishedAt: last.at, message: '失败 2 个' });
  });
});
