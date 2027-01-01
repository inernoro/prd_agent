import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUptimeRouter } from '../../src/routes/uptime.js';
import { perceptionProjection } from '../../src/services/perception-projection.js';

const now = Date.now();
const targets = [
  { id: 't1', projectId: 'p1', environment: 'production' },
  { id: 't2', projectId: 'p2', environment: 'production' },
  { id: 'dev', projectId: 'p1', environment: 'staging' },
  { id: 'off', projectId: 'p1', environment: 'production' },
].map(t => ({ ...t, status: 'up', measured: true, overviewIncluded: t.id !== 'off' }));
const sample = (projectId: string, target: string, id: string) => ({
  projectId, targetIds: [target], id: id.repeat(12), environment: 'production',
  state: 'warn', taken: true, work: 'verify', review: 'tested', owner: 'private-owner', digest: 'private-proof', key: 'private-key',
  openedAt: now, observedAt: now, title: '磁盘接近冻结线', evidence: '磁盘已用 88%', action: '检查回收记录',
  trail: { firstState: 'warn', firstEvidence: '磁盘已用 87%', takenAt: now, reviewedAt: now, extra: 'private-trail' },
  bursts: [{ at: now - 8000, count: 3, actor: 'private-actor' }], unmatched: 2,
  facts: [{ label: '磁盘已用', value: '88%', extra: 'private-demo' }],
});
const view = {
  version: 1, generatedAt: now, expiresAt: now + 180_000, access: 'private-access',
  cases: [sample('p1', 't1', 'a'), sample('p2', 't2', 'b'), sample('p1', 'dev', 'c'),
    sample('p1', 'off', 'd'), sample('p1', 't2', 'e')],
};
let dir: string;
const save = (value: unknown) => writeFileSync(join(dir, 'perception.json'), JSON.stringify(value));

async function get(viewer?: object, query = '') {
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, viewer); next(); });
  app.use('/api', createUptimeRouter({
    monitor: { getSummary: () => ({ targets }), getCoverage: () => ({}) } as never,
    store: { getMonitorSubscriptions: () => Object.fromEntries(targets.map(t => [t.id, { subscribed: t.overviewIncluded }])) } as never,
  }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const port = (server.address() as { port: number }).port;
    const res = await fetch('http://127.0.0.1:' + port + '/api/uptime/summary' + query);
    expect(res.status).toBe(200);
    return await res.json() as Record<string, any>;
  } finally {
    server.close();
  }
}

describe('监控中心只读挂载独立感知进程', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'perception-'));
    vi.stubEnv('CDS_PERCEPTION_VIEW_DIR', dir);
    save(view);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const owner = { cdsUser: { isSystemOwner: true } };

  it('演练摘要与事件均须标明隔离，禁止把隔离事件挂到正式目标', async () => {
    const map = [{ ...targets[0], projectId: 'prd-agent' }];
    const drill = { ...sample('prd-agent', 't1', 'e'), environment: 'isolated', targetIds: [] as string[] };
    const read = () => perceptionProjection('prd-agent', map, dir, now);
    save({ ...view, isolated: true, cases: [drill] });
    expect((await read()).perception).toMatchObject({ isolated: true, cases: [{ environment: 'isolated' }] });
    save({ ...view, cases: [drill] });
    expect((await read()).perception).toBeUndefined();
    save({ ...view, isolated: true, cases: [{ ...drill, targetIds: ['t1'] }] });
    expect((await read()).perception).toBeUndefined();
  });

  it('按 MAP 可见范围交付巡检覆盖，历史失败不暴露接收人，非法计数不影响正式事件', async () => {
    const selected = [...targets, { ...targets[0], id: 'map', projectId: 'prd-agent' }];
    const core = { kind: 'core', state: 'disabled', checked: 7, skipped: 35, failed: 4, unknown: 1,
      readbackSkipped: true, noticeFailed: true, completedAt: now - 60_000 };
    const models = { ...core, kind: 'models', checked: 27, skipped: 0, failed: 0, unknown: 27, readbackSkipped: false };
    save({ ...view, inspectionCoverage: [{ ...core, recipient: 'private' }, models] });
    const read = (scope: string | null) => perceptionProjection(scope, selected, dir, now);
    expect((await read(null)).perception?.inspectionCoverage).toEqual([core, models]);
    expect((await read('prd-agent')).perception?.inspectionCoverage).toEqual([core, models]);
    expect((await read('p1')).perception?.inspectionCoverage).toBeUndefined();
    save({ ...view, inspectionCoverage: [core, { ...models, failed: 1 }] });
    const damaged = await read(null);
    expect(damaged.perceptionIssue).toContain('巡检覆盖');
    expect(damaged.perception?.inspectionCoverage).toBeUndefined();
    expect(damaged.perception?.cases).toHaveLength(2);
  });

  it('构建终态只向同时可见两个项目的人提供核对过的计数', async () => {
    const selected = ['prd-agent','cds-self-monitor'].map((projectId,i) => ({ ...targets[i], projectId }));
    const counts = { observed: 6, running: 0, pending: 1, cancelled: 0, failed: 5, wait: 4, artifact: 1 };
    save({ ...view, buildFollowup: { ...counts, privateKeys: ['never-forward'] } });
    const read = (scope: string | null) => perceptionProjection(scope, selected, dir, now);
    expect((await read(null)).perception?.buildFollowup).toEqual(counts);
    expect((await read('cds-self-monitor')).perception?.buildFollowup).toBeUndefined();
    expect((await read('prd-agent')).perception?.buildFollowup).toBeUndefined();
    save({ ...view, buildFollowup: { ...counts, artifact: 2 } });
    expect((await read(null)).perception?.buildFollowup).toBeUndefined();
    save({ ...view, buildFollowup: { ...counts, observed: 5 } });
    expect((await read(null)).perception?.buildFollowup).toBeUndefined();
  });
  it('只向已授权阅读者提供已订阅、项目和环境匹配的结果', async () => {
    expect((await get()).perception).toBeUndefined();
    expect((await get({ cdsAccess: { access: { projects: ['p1'] } } })).perception).toBeUndefined();
    const admin = await get(owner);
    expect(admin.perception.cases.map((c: {projectId: string}) => c.projectId)).toEqual(['p1', 'p2']);
    expect(admin.perception.cases[0].bursts).toEqual([{ at: now - 8000, count: 3 }]);
    expect(JSON.stringify(admin.perception)).not.toContain('private');
    const scoped = await get({ cdsProjectKey: { projectId: 'p1', keyId: 'k' } });
    expect(scoped.perception.cases).toHaveLength(1);
    expect(scoped.perception.cases[0]).toMatchObject({ projectId: 'p1', targetIds: ['t1'], taken: true, review: 'tested' });
    expect(scoped.overall.down).toBe(0);
  });

  it('采集接口不回流推断结果，缺少挂载时不修改原摘要', async () => {
    expect((await get(owner, '?subscribed=true')).perception).toBeUndefined();
    vi.stubEnv('CDS_PERCEPTION_VIEW_DIR', '');
    const raw = await get(owner);
    expect(raw.perception).toBeUndefined();
    expect(raw.perceptionIssue).toBeUndefined();
    expect(raw.targets).toHaveLength(4);
  });

  it('挂载损坏、未来时间或页面读到过期快照时不透传旧预告', async () => {
    expect((await perceptionProjection(null, targets, dir, now + 180_000)).perceptionIssue).toContain('过期');
    for (const bad of [{ ...view, generatedAt: now + 6000 }, { ...view, expiresAt: now + 600_000 },
      { ...view, cases: [{ ...view.cases[0], review: 'pretend-recovery' }] },
      { ...view, cases: [{ ...view.cases[0], trail: { ...view.cases[0].trail, takenAt: now - 1 } }] },
      { ...view, cases: [{ ...view.cases[0], sampledAt: now + 6000 }] },
      { ...view, cases: [{ ...view.cases[0], trail: { ...view.cases[0].trail, firstFailureAt: now - 1000 } }] },
      { ...view, cases: [{ ...view.cases[0], trail: { ...view.cases[0].trail, firstBlockedAt: now + 6000 } }] },
      { ...view, cases: [{ ...view.cases[0], bursts: [{ at: now, count: -1 }] }] },
      { ...view, cases: [{ ...view.cases[0], unmatched: 5001 }] },
      { ...view, version: 2 }, { ...view, cases: [{ ...view.cases[0], title: ['private'] }] }]) {
      save(bad);
      const result = await perceptionProjection(null, targets, dir, now);
      expect(result.perception).toBeUndefined();
      expect(result.perceptionIssue).toBeTruthy();
    }
    writeFileSync(join(dir, 'perception.json'), 'private-corrupt');
    const raw = await get(owner);
    expect(raw.perceptionIssue).toBeTruthy();
    expect(JSON.stringify(raw)).not.toContain('private');
    expect(raw.targets).toHaveLength(4);
  });

  it('独立进程在原始读数仍绿时预告，接手和复测记录立刻回到原摘要', async () => {
    const state = join(dir, 'independent');
    vi.stubEnv('CDS_PERCEPTION_VIEW_DIR', join(state, 'view'));
    const target = {
      id: 'monitor@disk', projectId: 'cds-self-monitor', environment: 'production', intervalSeconds: 300,
      measured: true, status: 'up', healthCheck: { componentId: 'host.disk-used-percent' },
      lastSample: { t: Date.now(), up: true, measurement: { actual: 88, op: 'lt', expected: '90' } },
    };
    const app = express();
    app.use((req, _res, next) => { Object.assign(req, { cdsUser: { isSystemOwner: true } }); next(); });
    let blockedAt = 0;
    app.get('/api/http-logs', (req, res) => {
      res.json({ logs: req.query.layer === 'master' && blockedAt ? [
        { ts: blockedAt, layer: 'master', method: 'POST', path: '/api/branches/private-route/deploy',
          status: 507, response: { bodyPreview: JSON.stringify({ error: 'disk_low', private: 'private-operator' }) } },
      ] : [] });
    });
    app.use('/api', createUptimeRouter({
      monitor: { getSummary: () => ({ generatedAt: Date.now(), enabled: true, targets: [target] }) } as never,
      store: { getMonitorSubscriptions: () => ({ [target.id]: { subscribed: true } }) } as never,
    }));
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise(resolve => server.once('listening', resolve));
      const host = 'http://127.0.0.1:' + (server.address() as {port: number}).port;
      const cli = (...args: string[]) => promisify(execFile)('python3', ['-m', 'perception',
        '--state-dir', state, '--project', 'cds-self-monitor', '--json', ...args], {
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        env: { PATH: process.env.PATH, CDS_HOST: host, PERCEPTION_CDS_KEY: 'local-test-only' },
      });
      const read = async () => (await fetch(host + '/api/uptime/summary')).json();
      await cli('check');
      const first = await read();
      expect(first.overall.down).toBe(0);
      expect(first.perception.cases).toHaveLength(1);
      const [incident] = first.perception.cases;
      expect(incident).toMatchObject({ state: 'warn', taken: false, targetIds: [target.id] });
      await cli('take', incident.id, '--owner', 'private-duty', '--work', 'verify');
      await cli('review', incident.id, '--owner', 'private-duty', '--result', 'investigated', '--sha256', 'd'.repeat(64));
      const next = await read();
      expect(next.perception.cases[0]).toMatchObject({ id: incident.id, taken: true, review: 'investigated', state: 'warn' });
      const { trail } = next.perception.cases[0];
      expect(trail.firstState).toBe('warn');
      expect(trail.firstEvidence).toContain('88%');
      expect(trail.takenAt).toBeGreaterThanOrEqual(incident.openedAt);
      expect(trail.reviewedAt).toBeGreaterThanOrEqual(trail.takenAt);
      expect(next.perception.expiresAt).toBe(first.perception.expiresAt);
      expect(JSON.stringify(next)).not.toContain('private-duty');
      const input = await (await fetch(host + '/api/uptime/summary?subscribed=true')).json();
      expect(input.perception).toBeUndefined();
      target.lastSample.t = Date.now();
      target.lastSample.measurement.actual = 91;
      target.lastSample.up = false;
      target.status = 'down';
      await cli('check');
      const escalated = await read();
      expect(escalated.perception.cases[0]).toMatchObject({
        id: incident.id, state: 'failed', taken: true, review: null,
        trail: { reviewedAt: trail.reviewedAt, firstFailureAt: target.lastSample.t },
      });
      blockedAt = Date.now();
      await cli('check', '--diagnose');
      const confirmed = await read();
      expect(confirmed.perception.cases).toHaveLength(1);
      expect(confirmed.perception.cases[0]).toMatchObject({
        id: incident.id, title: '磁盘保护已拦截部署', taken: true,
        trail: { firstBlockedAt: blockedAt, firstFailureAt: target.lastSample.t, takenAt: trail.takenAt },
      });
      expect(JSON.stringify(confirmed)).not.toContain('private');
    } finally { server.close(); }
  }, 15000);
});
