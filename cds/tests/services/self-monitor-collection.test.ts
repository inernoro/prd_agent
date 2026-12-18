import { afterEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { UptimeCustomMonitor } from '../../src/types.js';
import { UptimeMonitorService, uptimeConfigFromEnv } from '../../src/services/uptime-monitor.js';
import { probeHealthJsonBatch } from '../../src/services/uptime-custom-monitor.js';
import { independentIncidentUrl } from '../../src/services/alarm-dispatch.js';
import type { AlarmChannelConfig, AlarmEvent } from '../../src/services/alarm-route.js';

const monitors = Array.from({ length: 13 }, (_, i) => ({ id: `m${i}`, name: `检查 ${i}`, projectId: 'cds-self-monitor',
  kind: 'health-json', url: 'http://127.0.0.1:9900/api/self-check', enabled: true, intervalSeconds: 60, timeoutMs: 1000,
  healthComponentId: `metric-${i}`, healthField: 'observedValue', healthOp: 'eq', healthValue: '0',
  createdAt: '', updatedAt: '', environment: 'production' } as UptimeCustomMonitor));
const document = (bad = -1) => ({ checks: Object.fromEntries(monitors.map((m, i) => [m.healthComponentId!, [{ componentId: m.healthComponentId, observedValue: bad === i ? 1 : 0 }]])) });
afterEach(() => vi.unstubAllGlobals());

describe('自检采集故障合并', () => {
  it('隔离预览的自检和采集状态使用分支预览环境，其他项目保持原环境', async () => {
    vi.stubEnv('CDS_PREVIEW_INSTANCE', '1');
    try {
      vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(document())))));
      const other = { ...monitors[0], id: 'unrelated', projectId: 'other', url: 'https://example.invalid/health' };
      const service = new UptimeMonitorService({
        state: { getAllBranches: () => [], getUptimeMonitors: () => [...monitors, other] },
        config: { ...uptimeConfigFromEnv('/tmp'), storePath: '' },
      });
      await service.runCycle();
      const rows = service.getSummary().targets;
      expect(rows.filter(t => t.projectId === 'cds-self-monitor').map(t => t.environment)).toEqual(Array(14).fill('preview'));
      expect(rows.find(t => t.projectId === 'other')?.environment).toBe('production');
    } finally { vi.unstubAllEnvs(); }
  });

  it('13 项指标共享一个真实 HTTP 请求，指标越界保留', async () => {
    let calls = 0;
    const server = http.createServer((_req, res) => { calls++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(document(2))); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const address = server.address() as { port: number };
      const result = await probeHealthJsonBatch(monitors.map(m => ({ ...m, url: `http://127.0.0.1:${address.port}/api/self-check` })), 1000);
      expect(calls).toBe(1); expect(result.collection.up).toBe(true);
      expect(result.members[2]).toMatchObject({ up: false });
      expect(result.members.filter(m => m.up)).toHaveLength(12);
    } finally { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
  });
  it('连续采集失败只建立一个采集事件，不伪造 13 个指标故障；恢复不刷 13 条', async () => {
    let now = 1_000_000;
    const fetch = vi.fn().mockRejectedValue(new Error('connection reset'));
    vi.stubGlobal('fetch', fetch);
    const alerts = vi.fn();
    const service = new UptimeMonitorService({
      state: { getAllBranches: () => [], getUptimeMonitors: () => monitors },
      config: { ...uptimeConfigFromEnv('/tmp'), storePath: '', failureThreshold: 3 }, now: () => now, onAlert: alerts,
    });
    for (let i = 0; i < 4; i++) { await service.runCycle(); now += 60_000; }
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts.mock.calls[0][1].targetId).toMatch(/^monitor@self-collection-/);
    expect(service.getSummary().targets.filter(t => t.status === 'unknown')).toHaveLength(13);
    expect(service.getIncidents()).toHaveLength(1);
    fetch.mockImplementation(async () => new Response(JSON.stringify(document())));
    for (let i = 0; i < 12; i++) { await service.runCycle(); now += 60_000; }
    expect(alerts).toHaveBeenCalledTimes(1); // 未确认送达的故障不发送恢复通知
    expect(service.getSummary().targets.every(t => t.status === 'up')).toBe(true);
  });
  it('已有真实指标故障在采集中断后仍保留，读取成功不会伪造整体恢复', async () => {
    let now = 1_000_000;
    const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(document(2))));
    vi.stubGlobal('fetch', fetch);
    const service = new UptimeMonitorService({ state: { getAllBranches: () => [], getUptimeMonitors: () => monitors },
      config: { ...uptimeConfigFromEnv('/tmp'), storePath: '', failureThreshold: 1 }, now: () => now });
    await service.runCycle(); now += 60_000;
    fetch.mockRejectedValue(new Error('timeout'));
    await service.runCycle();
    expect(service.getRecord('monitor@m2')?.status).toBe('down');
    expect(service.getRecord('monitor@m2')?.incidents[0].endedAt).toBeNull();
    expect(service.getRecord('monitor@m0')?.lastSample?.noData).toBe(true);
  });
  it('正式自检采到部署冻结线立即变红，同一轮风险不重复唤醒，缺少实收不推恢复', async () => {
    const id = 'host.disk-used-percent';
    const disk = { ...monitors[0], origin: 'discovered' as const, healthComponentId: id, publicName: '部署平台磁盘空间',
      healthOp: 'lt' as const, healthValue: '90', intervalSeconds: 300 };
    let now = 1_000_000;
    let used: number | null = 88;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      checks: { [id]: [{ componentId: id, observedValue: used, observedUnit: 'percent' }] },
    }))));
    const alerts = vi.fn();
    const service = new UptimeMonitorService({
      state: { getAllBranches: () => [], getUptimeMonitors: () => [disk] },
      config: { ...uptimeConfigFromEnv('/tmp'), storePath: '', failureThreshold: 3 }, now: () => now, onAlert: alerts,
    });
    async function cycle(value: number | null) {
      used = value; now += 300_000;
      await service.runCycle();
      return service.getSummary().targets.find(t => t.healthCheck?.componentId === id)?.status;
    }
    await cycle(88);
    expect(await cycle(null)).not.toBe('down');
    await cycle(89);
    expect(alerts).not.toHaveBeenCalled();
    expect(await cycle(90)).toBe('down');
    expect(alerts).toHaveBeenCalledWith('uptime.target.down', expect.objectContaining({ consecutiveFailures: 1, urgency: 'urgent' }));
    for (const usage of [91, 89, 90, 82, 82, 81]) await cycle(usage);
    expect(alerts).toHaveBeenCalledTimes(1);
  });

  it.each(['preview', 'other-project', 'different-limit', 'invalid-percent'])('普通失败维持原三次判定规则 %s', async scenario => {
    if (scenario === 'preview') vi.stubEnv('CDS_PREVIEW_INSTANCE', '1');
    try {
      const id = 'host.disk-used-percent';
      const disk = { ...monitors[0], origin: 'discovered' as const, healthComponentId: id,
        projectId: scenario === 'other-project' ? 'other' : monitors[0].projectId,
        healthOp: 'lt' as const, healthValue: scenario === 'different-limit' ? '88' : '90' };
      let now = 1_000_000;
      let used = 76;
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        checks: { [id]: [{ componentId: id, observedValue: used, observedUnit: 'percent' }] },
      }))));
      const service = new UptimeMonitorService({
        state: { getAllBranches: () => [], getUptimeMonitors: () => [disk] },
        config: { ...uptimeConfigFromEnv('/tmp'), storePath: '', failureThreshold: 3 }, now: () => now,
      });
      await service.runCycle();
      used = scenario === 'invalid-percent' ? 101 : 91;
      for (const expected of ['up', 'up', 'down']) {
        now += 60_000;
        await service.runCycle();
        expect(service.getSummary().targets.find(t => t.healthCheck?.componentId === id)?.status).toBe(expected);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('持续五分钟没有部署进展的内置监控在首次判定失败时立即告警', async () => {
    const id = 'deploy.artifact-verification-stalled';
    const stall = { ...monitors[0], origin: 'discovered' as const, healthComponentId: id, publicName: '镜像核验进度' };
    let now = 1_000_000;
    let stalled = 0;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      checks: { [id]: [{ componentId: id, observedValue: stalled }] },
    }))));
    const alerts = vi.fn();
    const service = new UptimeMonitorService({
      state: { getAllBranches: () => [], getUptimeMonitors: () => [stall] },
      config: { ...uptimeConfigFromEnv('/tmp'), storePath: '', failureThreshold: 3 }, now: () => now, onAlert: alerts,
    });
    await service.runCycle();
    expect(alerts).not.toHaveBeenCalled();
    stalled = 1; now += 60_000;
    await service.runCycle();
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts).toHaveBeenCalledWith('uptime.target.down', expect.objectContaining({
      targetName: '镜像核验进度', urgency: 'urgent', consecutiveFailures: 1,
    }));
  });
  it('各项目通知均保留独立入口、具体目标与发现时间', () => {
    const c = { incidentPageUrl: 'https://status.example/index.html' } as AlarmChannelConfig;
    const event = { projectId: 'cds-self-monitor', targetId: 'monitor@test', targetName: '示例检查', kind: 'business-down', detectedAt: '2026-09-30T10:00:00Z' } as AlarmEvent;
    expect(new URL(independentIncidentUrl(c, event)!).searchParams.get('target')).toBe('monitor@test');
    expect(new URL(independentIncidentUrl(c, { ...event, projectId: 'other' })!).searchParams.get('target')).toBe('monitor@test');
  });
});
