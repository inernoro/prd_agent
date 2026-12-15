import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
import { StateService, selfUpdateCompletionAt } from '../../src/services/state.js';
import type { SelfUpdateRecord } from '../../src/types.js';

const base = Date.parse('2026-12-10T02:30:00.000Z');
const iso = (offset: number) => new Date(base + offset).toISOString();
const sha = 'a1b2c3d4'.repeat(5);
const restart: SelfUpdateRecord = {
  ts: iso(0), branch: 'main', fromSha: '1f2e3d4c', toSha: sha.slice(0, 8), trigger: 'manual',
  status: 'success', updateMode: 'restart', durationMs: 3750, timings: { totalMs: 3755 },
};

describe('自更新分段计时', () => {
  let root: string;
  const open = () => {
    const service = new StateService(path.join(root, 'state.json'));
    service.load();
    return service;
  };
  const listen = (service: StateService, start = 500, ready = 1250) => {
    vi.stubGlobal('__CDS_PROCESS_STARTED_AT', iso(start));
    vi.setSystemTime(base + ready);
    service.recordDaemonReady();
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-self-timing-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await flushAllJsonStateStores();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['manual', 'restart'], ['manual', 'restart-only'], ['force-sync', 'hot-reload'],
    ['auto-poll', 'prebuilt'], ['webhook', 'restart'],
  ] as const)('%s / %s 跨进程持久化，HEAD 耗时不计入，重复监听不改写', async (trigger, updateMode) => {
    const old = open();
    old.recordProvisionalSelfUpdateSuccess({ ...restart, trigger, updateMode });
    await old.flush();
    const next = open();
    listen(next);
    expect(selfUpdateCompletionAt(next.getSelfUpdateHistory(1)[0])).toBeUndefined();
    listen(next, 500, 2900);
    vi.setSystemTime(base + 9600);
    next.confirmSelfUpdateReady(sha);
    await next.flush();
    const reopened = open();
    listen(reopened, 12000, 14000);
    reopened.confirmSelfUpdateReady(sha);
    for (const includeSteps of [true, false]) {
      const row = reopened.getSelfUpdateHistory(1, { includeSteps })[0];
      expect(row).toMatchObject({ timingVersion: 2, startedAt: iso(-3750), ts: iso(0), readyAt: iso(1250),
        durationMs: 3750, timings: { totalMs: 3755 }, handoffMs: 1250, totalElapsedMs: 5000 });
      expect(row.pendingReady).toBeUndefined();
      expect(selfUpdateCompletionAt(row)).toBe(iso(1250));
    }
  });

  it.each([
    ['success', 'web-only'], ['success', 'doc-only'], ['success', 'noOp'],
    ['failed', 'restart'], ['aborted', 'prebuilt'], ['deferred', 'hot-reload'],
  ] as const)('%s / %s 终态不等待重启，真实零值也保留', (status, updateMode) => {
    const service = open();
    service.recordSelfUpdate({ ...restart, updateMode, status, durationMs: 0 });
    listen(service);
    service.confirmSelfUpdateReady(sha);
    const row = service.getSelfUpdateHistory(1)[0];
    expect(row).toMatchObject({ startedAt: iso(0), timingVersion: 2, totalElapsedMs: 0 });
    expect(row.handoffMs).toBeUndefined();
    expect(selfUpdateCompletionAt(row)).toBe(status === 'success' ? iso(0) : undefined);
  });

  it.each([undefined, -1, Infinity, NaN, 1.5])('未知或无效前段 %s 不伪造总耗时', durationMs => {
    const service = open();
    service.recordProvisionalSelfUpdateSuccess({ ...restart, durationMs });
    listen(service);
    service.confirmSelfUpdateReady(sha);
    const row = service.getSelfUpdateHistory(1)[0];
    expect(row.startedAt).toBeUndefined();
    expect(row.totalElapsedMs).toBeUndefined();
    expect(row.handoffMs).toBeUndefined();
  });

  it.each([
    ['旧进程', -1, 1000, sha], ['启动时钟回退', 1500, 1000, sha], ['超出五分钟', 100, 300001, sha],
    ['回滚', 100, 1000, 'b'.repeat(40)], ['HEAD 不完整', 100, 1000, sha.slice(0, 7)], ['HEAD 不可读', 100, 1000, ''],
  ] as const)('%s 不确认，后续同版本启动不能冒领', async (_, start, ready, actual) => {
    const service = open();
    service.recordProvisionalSelfUpdateSuccess(restart);
    listen(service, start, ready);
    service.confirmSelfUpdateReady(actual);
    service.confirmSelfUpdateReady(sha);
    await service.flush();
    const reopened = open();
    listen(reopened, 3000, 4000);
    reopened.confirmSelfUpdateReady(sha);
    const row = reopened.getSelfUpdateHistory(1)[0];
    expect(row.pendingReady).toBeUndefined();
    expect(row.totalElapsedMs).toBeUndefined();
    expect(selfUpdateCompletionAt(row)).toBeUndefined();
  });

  it('不把未交接的普通记录或对账期间的新请求计入本次', () => {
    const service = open();
    service.recordProvisionalSelfUpdateSuccess(restart);
    listen(service);
    service.recordSelfUpdate({ ...restart, ts: iso(1300) });
    service.confirmSelfUpdateReady(sha);
    expect(service.getSelfUpdateHistory(2).map(r => r.totalElapsedMs)).toEqual([undefined, undefined]);
  });

  it('当前进程起始时间不可读时不从监听时间推测进程世代', () => {
    const service = open();
    service.recordProvisionalSelfUpdateSuccess(restart);
    vi.stubGlobal('__CDS_PROCESS_STARTED_AT', undefined);
    vi.setSystemTime(base + 500);
    service.recordDaemonReady();
    service.confirmSelfUpdateReady(sha);
    expect(service.getSelfUpdateHistory(1)[0].totalElapsedMs).toBeUndefined();
  });

  it('上次启动已经盖戳时，即便待确认标记残留也不再计入', async () => {
    const service = open();
    service.recordProvisionalSelfUpdateSuccess(restart);
    await service.flush();
    const file = path.join(root, 'state.json');
    fs.writeFileSync(file, JSON.stringify({ ...service.getState(), daemonReadyAt: iso(250) }));
    const next = open();
    listen(next);
    next.confirmSelfUpdateReady(sha);
    expect(next.getSelfUpdateHistory(1)[0].totalElapsedMs).toBeUndefined();
  });

  it('主控监听是唯一对账入口，共享监听器和其他端口不盖戳', () => {
    const source = fs.readFileSync(path.resolve('src/index.ts'), 'utf8');
    const dashboard = source.indexOf("listenWithRetry(app, config.masterPort, 'Dashboard'");
    const confirmed = source.indexOf('confirmMaintenanceBoot(config.repoRoot)', dashboard);
    expect(dashboard).toBeGreaterThan(0);
    for (const call of ['stateService.recordDaemonReady()', 'void reconcileSelfUpdateAfterRestart();']) {
      expect(source.indexOf(call)).toBeGreaterThan(dashboard);
      expect(source.indexOf(call)).toBeLessThan(confirmed);
      expect(source.lastIndexOf(call)).toBe(source.indexOf(call));
    }
    expect(source).toContain('stateService.confirmSelfUpdateReady(actualSha)');
  });

  it('旧版切换不重写记录，没有历史间隔也不推算上线时间', async () => {
    const old = open();
    await old.flush();
    const file = path.join(root, 'state.json');
    const history = [{ ...restart, totalElapsedMs: 1200 }, restart];
    fs.writeFileSync(file, JSON.stringify({ ...old.getState(), selfUpdateHistory: history }));
    const service = open();
    listen(service);
    service.confirmSelfUpdateReady(sha);
    const rows = service.getSelfUpdateHistory(2, { includeSteps: true });
    expect(rows).toEqual([...history].reverse());
    expect(rows.map(selfUpdateCompletionAt)).toEqual([undefined, iso(1200)]);
    expect(selfUpdateCompletionAt({ ...restart, updateMode: 'doc-only' })).toBe(iso(0));
  });
});
