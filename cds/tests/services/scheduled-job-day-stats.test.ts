import { describe, expect, it } from 'vitest';
import { countRunByDay } from '../../src/services/scheduled-job-service.js';

describe('每天的结果数', () => {
  it('按任务时区归到当天，只数有结论的', () => {
    const run = (status: 'success' | 'failed' | 'skipped' | 'running', queuedAt: string) => ({ status, queuedAt });
    let stats = countRunByDay(undefined, run('success', '2026-12-04T17:30:00Z'), 'Asia/Shanghai');
    stats = countRunByDay(stats, run('failed', '2026-12-05T02:00:00Z'), 'Asia/Shanghai');
    stats = countRunByDay(stats, run('running', '2026-12-05T02:10:00Z'), 'Asia/Shanghai');
    expect(stats).toEqual({ '2026-12-05': { success: 1, failed: 1, skipped: 0 } });
    expect(countRunByDay(undefined, run('skipped', '2026-12-04T17:30:00Z'), 'UTC')).toEqual({ '2026-12-04': { success: 0, failed: 0, skipped: 1 } });
  });

  it('只留最近 30 天', () => {
    let stats: ReturnType<typeof countRunByDay>;
    for (let i = 0; i < 40; i += 1) stats = countRunByDay(stats, { status: 'success', queuedAt: new Date(Date.UTC(2026, 0, 1 + i, 4)).toISOString() }, 'UTC');
    expect(Object.keys(stats!)).toHaveLength(30);
    expect(Object.keys(stats!)[0]).toBe('2026-01-11');
  });
});
