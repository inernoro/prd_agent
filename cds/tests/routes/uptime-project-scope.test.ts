/**
 * 存活监控的项目作用域守卫（Codex PR #1273 P1）。
 *
 * 存活监控是跨项目运维面板，人类/全局 Key 看全量；但项目级 cdsp_/cdsg_ Key
 * 只能看自己项目——否则一把项目 Key 就能枚举全实例每个项目的分支名、服务名、
 * 故障原因与时间线。
 */
import { describe, it, expect } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUptimeRouter } from '../../src/routes/uptime.js';

type Json = Record<string, unknown>;

function fakeMonitor() {
  const targets = [
    { id: 'a::api', projectId: 'proj-a', name: 'main / api', status: 'up', excluded: false, measured: true },
    { id: 'b::api', projectId: 'proj-b', name: 'main / api', status: 'down', excluded: false, measured: true },
  ];
  return {
    getSummary: () => ({ overall: { total: 2, up: 1, down: 1, paused: 0, unknown: 0, excluded: 0, unmeasured: 0, ok: false }, targets }),
    getCoverage: (projectId?: string) => ({ total: projectId ? 1 : 2, covered: projectId ? 1 : 2, uncovered: [], byReason: [], scope: 'all' }),
    getTargetProjectId: (id: string) => targets.find((t) => t.id === id)?.projectId,
    getIncidents: (_limit?: number, projectId?: string | null) => [
      { projectId: 'proj-a', targetName: 'main / api', cause: 'a-cause' },
      { projectId: 'proj-b', targetName: 'main / api', cause: 'b-cause' },
    ].filter((i) => !projectId || i.projectId === projectId),
    getRecord: (id: string) => targets.find((t) => t.id === id),
    getHistory: () => ({ points: [] }),
  } as unknown as Parameters<typeof createUptimeRouter>[0]['monitor'];
}

function appWith(projectId?: string, extra: Partial<Parameters<typeof createUptimeRouter>[0]> = {}) {
  const app = express();
  app.use((req, _res, next) => {
    if (projectId) (req as unknown as { cdsProjectKey?: unknown }).cdsProjectKey = { projectId, keyId: 'k' };
    next();
  });
  app.use('/api', createUptimeRouter({ monitor: fakeMonitor(), ...extra }));
  return app;
}

/** 系统级通知通道：带别的项目的通道名、项目清单、投递计数与最近失败原因。 */
const alarmDeps: Partial<Parameters<typeof createUptimeRouter>[0]> = {
  alarmChannel: () => ({ status: 'healthy', channel: 'MAP 站内通知', delivered: 3, failed: 0 }) as never,
  alarmChannels: () => [
    { id: 'c1', name: '运维群', kind: 'webhook', status: 'failing', delivered: 1, failed: 2, events: ['business-down'], projects: ['proj-b'], enabled: true,
      last: { at: 1, ok: false, kind: 'alert', reason: 'HTTP 500' } },
  ] as never,
};

async function get(app: express.Express, url: string) {
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${url}`);
    return { status: res.status, body: (await res.json()) as Json };
  } finally {
    server.close();
  }
}

describe('存活监控项目作用域', () => {
  it('独立结果按授权项目隔离，公开页面不带私有读数，停止更新会明确标注', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cds-view-'));
    const previous = process.env.CDS_MONITOR_VIEW_DIR;
    try {
      process.env.CDS_MONITOR_VIEW_DIR = dir;
      const data = ['proj-a', 'proj-b'].map(projectId => ({ id: projectId, projectId, name: projectId, checkedAt: 1, nextAt: 2 }));
      writeFileSync(join(dir, 'results.json'), JSON.stringify(data));
      const url = '/api/uptime/summary';
      expect((await get(appWith(), url)).body.results).toBeUndefined();
      const scoped = await get(appWith('proj-a'), url);
      expect(scoped.body.results).toEqual([{ ...data[0], gap: expect.stringContaining('没有按时更新') }]);
      expect((await get(appWith('proj-a'), url + '?subscribed=true')).body.results).toBeUndefined();
      const admin = express().use((req, _res, next) => { Object.assign(req, { cdsUser: { isSystemOwner: true } }); next(); }).use(appWith());
      expect((await get(admin, url)).body.results).toHaveLength(2);
      const id = 'b'.repeat(32);
      const event = { taskId: 'proj-b', projectId: 'proj-b', environment: 'staging', failure: { id }, name: '仅项目乙可读' };
      writeFileSync(join(dir, 'results.json'), JSON.stringify(data.map(row => ({
        ...row, environment: 'staging', incidents: [event],
      }))));
      const linked = url + '?resultEvent=' + id;
      expect((await get(appWith(), linked)).body.resultIncident).toBeUndefined();
      expect(JSON.stringify((await get(appWith('proj-a'), linked)).body)).not.toContain('仅项目乙可读');
      expect(JSON.stringify((await get(admin, url)).body)).not.toContain('仅项目乙可读');
      expect((await get(appWith('proj-b'), linked)).body.resultIncident).toEqual(event);
      expect((await get(admin, linked)).body.resultIncident).toEqual(event);
      writeFileSync(join(dir, 'results.json'), '{');
      const broken = await get(admin, url);
      expect(broken.body.resultsIssue).toContain('暂时读不到');
      expect(broken.body.targets).toHaveLength(2);
    } finally {
      if (previous === undefined) delete process.env.CDS_MONITOR_VIEW_DIR;
      else process.env.CDS_MONITOR_VIEW_DIR = previous;
      rmSync(dir, { recursive: true });
    }
  });

  it('无 cdsProjectKey（人类/全局 Key）看全量', async () => {
    const res = await get(appWith(), '/api/uptime/summary');
    expect((res.body.targets as unknown[]).length).toBe(2);
  });

  it('通知通道是系统级配置：管理员会话的摘要带、项目级 Key 的摘要不带（Codex #1543 P1）', async () => {
    const admin = await get(appWith(undefined, alarmDeps), '/api/uptime/summary');
    expect(admin.body.alarm).toBeDefined();
    expect(admin.body.alarmChannels).toHaveLength(1);
    const scoped = await get(appWith('proj-a', alarmDeps), '/api/uptime/summary');
    expect(scoped.body.projectScope).toBe('proj-a');
    expect(scoped.body.alarm).toBeUndefined();
    expect(scoped.body.alarmChannels).toBeUndefined();
    expect(JSON.stringify(scoped.body)).not.toContain('运维群');
  });

  it('项目级 Key 只看得到本项目目标，且总览计数按收窄后重算', async () => {
    const res = await get(appWith('proj-a'), '/api/uptime/summary');
    const targets = res.body.targets as Array<{ projectId: string }>;
    expect(targets).toHaveLength(1);
    expect(targets[0]!.projectId).toBe('proj-a');
    expect(res.body.overall).toMatchObject({ total: 1, up: 1, down: 0, ok: true });
  });

  it('项目级 Key 的故障时间线不含别的项目', async () => {
    const res = await get(appWith('proj-a'), '/api/uptime/incidents');
    const list = res.body.incidents as Array<{ projectId: string }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.projectId).toBe('proj-a');
  });

  it('项目级 Key 读别的项目的 target 详情必须 403', async () => {
    const res = await get(appWith('proj-a'), '/api/uptime/targets/b%3A%3Aapi/history');
    expect(res.status).toBe(403);
  });
});
