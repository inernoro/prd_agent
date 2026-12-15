import { expect, it, vi } from 'vitest';
import { logStartupStage, startupTimingSnapshot } from '../../src/services/startup-timing.js';

it('保留本进程第一次监听的计时，采样只读且不向诊断写入命令和上下文', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    logStartupStage('dashboard-listening', performance.now() - 23);
    const original = startupTimingSnapshot()['dashboard-listening'];
    expect(Object.keys(original).sort()).toEqual(['durationMs', 'sinceProcessStartMs']);
    expect(original.durationMs).toBeGreaterThanOrEqual(23);
    const sampled = startupTimingSnapshot();
    sampled['dashboard-listening'].durationMs = -1;
    logStartupStage('dashboard-listening', performance.now() - 120);
    expect(startupTimingSnapshot()['dashboard-listening']).toEqual(original);
  } finally { log.mockRestore(); }
});
