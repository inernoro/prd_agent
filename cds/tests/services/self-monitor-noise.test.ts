import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UptimeMonitorService } from '../../src/services/uptime-monitor.js';
import { probeCustomMonitor } from '../../src/services/uptime-custom-monitor.js';
import { decideSelfMonitorAlarm, type SelfMonitorAlarmState } from '../../src/services/self-monitor-alarm-policy.js';
import type { UptimeCustomMonitor } from '../../src/types.js';
import { renderAlarmMessage } from '../../src/services/alarm-route.js';

const MIN = 60_000;
afterEach(() => vi.unstubAllGlobals());

describe('零采样与真实故障的边界', () => {
  it('分支列表无样本不报故障；遥测丢失、组件缺失和有样本的超标仍是失败', async () => {
    let doc: any = { checks: { latency: { componentId: 'latency', observedValue: null }, samples: { componentId: 'samples', observedValue: 0 } } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(doc), { status: 200 })));
    const probe = () => probeCustomMonitor({ kind: 'health-json', url: 'http://localhost/self-check',
      healthComponentId: 'latency', healthField: 'observedValue', healthOp: 'lte', healthValue: '1500', observeMode: 'passive', sampleCountPath: 'samples' }, 500);
    expect(await probe()).toMatchObject({ noData: true, up: false });
    for (const invalid of [null, false, '', ' ', -1]) {
      doc.checks.samples.observedValue = invalid;
      expect(await probe()).not.toHaveProperty('noData');
    }
    doc.checks.samples.observedValue = 0; delete doc.checks.latency;
    expect(await probe()).toMatchObject({ up: false });
    expect(await probe()).not.toHaveProperty('noData');
    doc.checks.samples.observedValue = 12; doc.checks.latency = { componentId: 'latency', observedValue: 2000 };
    expect(await probe()).toMatchObject({ up: false });
    expect(await probe()).not.toHaveProperty('noData');
  });

  it.each(['cds-self-monitor', 'prd-agent'])('%s 真实探测台账跨重启保留通知状态：无样本不计可用率、不恢复，连续健康 10 分钟仅向收到故障的通道恢复', async (projectId) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alarm-noise-'));
    const monitor: UptimeCustomMonitor = { id: 'm', name: '首屏', kind: 'http', url: 'https://example.test',
      enabled: true, projectId, environment: 'production', createdAt: '', updatedAt: '', intervalSeconds: 300 };
    let at = 100 * MIN;
    let outcome = { up: true, ms: 1, noData: false };
    const alerts: Array<{ type: string; data: any }> = [];
    const create = () => new UptimeMonitorService({
      state: { getAllBranches: () => [], getProject: () => undefined, getUptimeMonitors: () => [monitor] },
      config: { enabled: true, intervalMs: MIN, timeoutMs: 1000, failureThreshold: 1, recoveryThreshold: 1,
        maxSamples: 100, excludePatterns: [], scope: 'all', storePath: path.join(dir, 'uptime.json'), userViewEnabled: false },
      now: () => at, probe: async () => outcome,
      onAlert: (type, data) => alerts.push({ type, data }),
    });
    try {
      let svc = create();
      await svc.probeNow('monitor@m');
      expect(alerts).toHaveLength(0); // 新增 MAP 监控首次健康不能伪造恢复。
      outcome.up = false;
      await svc.probeNow('monitor@m');
      expect(alerts).toHaveLength(1);
      await svc.markAlarmDelivered('monitor@m', 'phone', new Date(at).toISOString());
      svc = create();
      at += 5 * MIN; outcome = { up: false, noData: true, ms: 1 };
      expect(await svc.probeNow('monitor@m')).toMatchObject({ status: 'down', sample: { noData: true } });
      const disk = JSON.parse(fs.readFileSync(path.join(dir, 'uptime.json'), 'utf8'));
      expect(disk.targets[0].samples).toHaveLength(3);
      expect(disk.targets[0].samples[2].noData).toBe(true);
      expect(svc.getSummary().targets[0].sampleCount24h).toBe(2);
      expect(alerts).toHaveLength(1);
      outcome = { up: true, noData: false, ms: 1 };
      for (let i = 0; i < 3; i++) { at += 5 * MIN; await svc.probeNow('monitor@m'); }
      expect(alerts).toHaveLength(2);
      expect(alerts[1]).toMatchObject({ type: 'uptime.target.recovered', data: { recoveryChannelIds: ['phone'] } });
      at += MIN; outcome = { up: false, noData: false, ms: 1 }; await svc.probeNow('monitor@m');
      expect(alerts).toHaveLength(3); // 已稳定恢复后的正式严重复发立即告警，不被冷却吞掉。
      expect(alerts[2]).toMatchObject({ type: 'uptime.target.down', data: { urgency: 'urgent' } });
      at = 131 * MIN; await svc.probeNow('monitor@m');
      expect(alerts).toHaveLength(3); // 复发后的持续故障仍是同一事件，不再重复通知。
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('通知恢复策略', () => {
  const sample = (state: SelfMonitorAlarmState, at: number, up: boolean, noData = false) =>
    decideSelfMonitorAlarm(state, { at: at * MIN, up, noData, down: !up, intervalMs: 5 * MIN });
  it('冷却故障的归档恢复不继承旧通道，持续故障仍在冷却到期后通知', () => {
    const s: SelfMonitorAlarmState = { lastDownAttemptAt: 0, acceptedChannels: ['old'], open: false };
    expect(sample(s, 12, false)).toEqual({ reason: 'cooldown-30m' });
    sample(s, 13, true); sample(s, 18, true);
    expect(sample(s, 23, true)).toEqual({ reason: 'no-delivered-down' });
    expect(s.reportOpen).toBe(false);
    expect(sample(s, 24, false)).toEqual({ reason: 'cooldown-30m' });
    expect(sample(s, 30, false)).toEqual({ emit: 'down' });
    expect(s.acceptedChannels).toEqual([]);
    s.acceptedChannels = ['new'];
    sample(s, 31, true); sample(s, 36, true);
    expect(sample(s, 41, true)).toEqual({ emit: 'recovered' });
  });
  it('短暂恢复后再次失败仍为同一事件；断档与零样本不能凑够 10 分钟', () => {
    const s: SelfMonitorAlarmState = {};
    expect(sample(s, 0, false).emit).toBe('down'); s.acceptedChannels = ['p'];
    sample(s, 5, true); sample(s, 10, false);
    expect(sample(s, 15, false).emit).toBeUndefined();
    sample(s, 20, true); sample(s, 25, false, true); sample(s, 30, true);
    expect(sample(s, 45, true).emit).toBeUndefined();
    sample(s, 50, true); expect(sample(s, 55, true).emit).toBe('recovered');
  });
  it('首次健康和未实际发出的故障不产生恢复；不同指标互不限流', () => {
    const a: SelfMonitorAlarmState = {}, b: SelfMonitorAlarmState = {};
    expect(sample(a, 0, true).emit).toBeUndefined();
    expect(sample(a, 1, false).emit).toBe('down'); expect(sample(b, 1, false).emit).toBe('down');
    sample(a, 5, true); sample(a, 10, true);
    expect(sample(a, 15, true)).toEqual({ reason: 'no-delivered-down' });
  });
  it('内部指标异常不再声称业务挂掉', () => {
    const result = renderAlarmMessage({ projectId: 'cds-self-monitor', targetName: 'P95', kind: 'business-down', message: '观测超标', detectedAt: '', consecutiveFailures: 3 });
    expect(result.title).toBe('环境待确认 系统待确认'); expect(result.body).toBe('P95检查未通过，请核对记录'); expect(result.level).toBe('active');
    expect(result.body).not.toContain('用户现在用不了');
  });
});
