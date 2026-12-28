import { describe, expect, it } from 'vitest';
import { buildWorkspaceModel, workspaceMinimapRows } from '../../web/src/lib/monitorWorkspace.js';
import type { UptimeSummary, UptimeTargetSummary } from '../../web/src/lib/monitorCenter.js';

const now = Date.parse('2026-11-08T12:00:00Z');
function target(id: string, over: Partial<UptimeTargetSummary> = {}): UptimeTargetSummary {
  return {
    id, name: id, source: 'custom', projectId: 'cds', projectName: 'CDS', branchId: '', profileId: '', probeKind: 'http',
    status: 'up', measured: true, lastSample: { t: now, up: true, ms: 12 }, availability24h: 1, availability7d: 1,
    avgLatencyMs24h: 12, sampleCount24h: 1, buckets: [], openIncidentSince: null, statusSince: now,
    incidentCount: 0, probeDescription: '', intervalSeconds: 60, timeoutMs: 5000, environment: 'production',
    environmentLabel: '生产', observeMode: 'active', ...over,
  };
}

describe('真实监控工作区', () => {
  it('小地图按画布行高的比例填充自身，不把冻结的像素高度带进小地图', () => {
    expect(workspaceMinimapRows('400px 200px')).toBe('400fr 200fr');
    expect(workspaceMinimapRows('400px 200px auto')).toBe('400fr 200fr 300fr');
    expect(workspaceMinimapRows('2fr 1fr')).toBe('2fr 1fr');
  });
  it('当前正常和历史低通过率分别展示，不把历史失败判为当前故障', () => {
    const model = buildWorkspaceModel([target('index', { availability24h: 0.0769 })], now);
    expect(model.services[0].state).toBe('ok');
    expect(model.services[0].rate).toBe('7.69%');
  });
  it('最近检查失败但尚未满足连续失败阈值时待确认，不篡改后端故障状态', () => {
    const sample = { t: now, up: false, ms: 714, err: 'observedValue=46，期望 lte 0' };
    const rows = [target('pending', { lastSample: sample }), target('first-failure', { status: 'unknown', lastSample: sample })];
    const original = structuredClone(rows);
    const model = buildWorkspaceModel(rows, now);
    expect(model.services.map(s => s.state)).toEqual(['warn', 'warn']);
    expect(model.services.every(s => s.reason === '最近一次检查未通过，等待连续失败确认')).toBe(true);
    expect(model.counts).toEqual({ ok: 0, bad: 0, warn: 2, none: 0 });
    expect(rows).toEqual(original);
  });
  it('缺测、暂停和过期检查不冒充新失败，已确认故障仍等待后端恢复确认', () => {
    const failed = { t: now, up: false, ms: 1 };
    const rows = [
      target('no-data', { lastSample: { ...failed, noData: true } }),
      target('paused', { status: 'paused', lastSample: failed }),
      target('disabled', { enabled: false, lastSample: failed }),
      target('excluded', { excluded: true, lastSample: failed }),
      target('expired', { lastSample: { ...failed, t: now - 240_000 } }),
      target('recovering', { status: 'down' }),
      target('healthy'),
    ];
    const model = buildWorkspaceModel(rows, now);
    expect(model.services.map(s => s.state)).toEqual(['none', 'none', 'none', 'none', 'warn', 'bad', 'ok']);
    expect(model.services[4].reason).toBe('检查未持续更新，当前状态待确认');
  });
  it('失败采样从新鲜进入稍迟再到逾期时不短暂变绿', () => {
    const failed = target('pending', { lastSample: { t: now, up: false, ms: 1 } });
    for (const age of [0, 90_000, 90_001, 120_000, 180_000]) {
      const service = buildWorkspaceModel([failed], now + age).services[0];
      expect(service.state, `采样年龄${age}`).toBe('warn');
      expect(service.reason).toBe('最近一次检查未通过，等待连续失败确认');
    }
    const overdue = buildWorkspaceModel([failed], now + 180_001).services[0];
    expect(overdue.state).toBe('warn');
    expect(overdue.reason).toBe('检查未持续更新，当前状态待确认');
    const recovered = { ...failed, lastSample: { t: now + 120_000, up: true, ms: 1 } };
    expect(buildWorkspaceModel([recovered], now + 120_000).services[0].state).toBe('ok');
  });
  it('无样本、暂停、已故障和停止采集互不冒充正常', () => {
    const rows = [target('empty', { lastSample: null, availability24h: null }), target('paused', { status: 'paused' }), target('failed', { status: 'down', lastSample: { t: now, up: false, ms: 1, err: '服务不可达' } }), target('ok')];
    const model = buildWorkspaceModel(rows, now, { enabled: false } as UptimeSummary);
    expect(model.services.map(s => s.state)).toEqual(['none', 'none', 'bad', 'warn']);
    expect(model.services[0].rate).toBe('—');
    expect(model.services[0].fresh).toBe(true);
    expect(model.services[1].fresh).toBe(false);
    expect(model.counts).toEqual({ ok: 0, bad: 1, warn: 1, none: 2 });
  });
  it('项目名称不会被基础设施空名称覆盖，轮询状态改变保留位置和ID', () => {
    const rows = [target('a'), target('b', { projectName: undefined }), target('c', { projectId: 'other', projectName: '其他' })];
    const before = buildWorkspaceModel(rows, now);
    const after = buildWorkspaceModel(rows.map(t => ({ ...t, status: 'down' })), now);
    expect(before.categories.map(c => c.name)).toEqual(['CDS', '其他']);
    expect(after.categories.map(c => c.id)).toEqual(before.categories.map(c => c.id));
    expect(after.services.map(s => s.id)).toEqual(before.services.map(s => s.id));
  });
  it('同项目追加个人服务后仍能按服务来源筛选，不继承公共分类标签', () => {
    const model = buildWorkspaceModel([target('monitor@self-health'), target('mine', { addedBy: { by: 'operator', kind: 'human', origin: 'manual' } })], now);
    expect(model.categories[0].custom).toBe(false);
    expect(model.services.map(s => s.custom)).toEqual([false, true]);
  });

  it('同分组重名探针自动补真实来源后缀以区分，唯一名称保持原样', () => {
    const sameNameProbes = [
      target('monitor@health-collection-111111', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', probeUrl: 'https://map.miduo.org/api/v1/health/api' }),
      target('monitor@health-collection-222222', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', probeUrl: 'https://map.miduo.org/api/v1/health/mongo' }),
      target('monitor@health-collection-333333', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', probeUrl: 'https://map.miduo.org/api/v1/health/redis' }),
      target('monitor@health-collection-444444', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', probeUrl: 'https://map.miduo.org/api/v1/health/web' }),
      target('monitor@unique-service', { projectId: 'map', projectName: 'MAP', name: '知识库向量检索服务' }),
    ];
    const model = buildWorkspaceModel(sameNameProbes, now);
    expect(model.services.map(s => s.name)).toEqual([
      'MAP · 自检数据获取 · api',
      'MAP · 自检数据获取 · mongo',
      'MAP · 自检数据获取 · redis',
      'MAP · 自检数据获取 · web',
      '知识库向量检索服务',
    ]);

    const byEnvAndUrl = buildWorkspaceModel([
      target('m-a', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', environmentLabel: '生产', probeUrl: 'https://api.miduo.org/health' }),
      target('m-b', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', environmentLabel: '生产', probeUrl: 'https://web.miduo.org/health' }),
      target('m-c', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', environmentLabel: '测试', probeUrl: 'https://api.miduo.org/health' }),
      target('m-d', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', environmentLabel: '测试', probeUrl: 'https://web.miduo.org/health' }),
    ], now);
    expect(new Set(byEnvAndUrl.services.map(s => s.name)).size).toBe(4);
    expect(byEnvAndUrl.services[0].name).toContain('api');
    expect(byEnvAndUrl.services[0].name).toContain('生产');

    const fallbackById = buildWorkspaceModel([
      target('monitor@health-collection-aaaa11', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取' }),
      target('monitor@health-collection-bbbb22', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取' }),
    ], now);
    expect(fallbackById.services.map(s => s.name)).toEqual([
      'MAP · 自检数据获取 · aaaa11',
      'MAP · 自检数据获取 · bbbb22',
    ]);

    // Distinct IDs sharing the exact same last 6 characters must still produce strictly pairwise-unique labels.
    const collidingTailIds = buildWorkspaceModel([
      target('monitor@health-alpha-123456', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取' }),
      target('monitor@health-beta-123456', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取' }),
      target('monitor@health-gamma-123456', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取' }),
    ], now);
    expect(collidingTailIds.services.map(s => s.name)).toEqual([
      'MAP · 自检数据获取 · alpha',
      'MAP · 自检数据获取 · beta',
      'MAP · 自检数据获取 · gamma',
    ]);
    expect(new Set(collidingTailIds.services.map(s => s.name)).size).toBe(3);

    // Partial metadata + colliding trailing IDs must remain strictly pairwise unique.
    const partialEnvCollidingIds = buildWorkspaceModel([
      target('monitor@node-east-shared999999', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', environmentLabel: '生产' }),
      target('monitor@node-west-shared999999', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', environmentLabel: '生产' }),
      target('monitor@node-test-shared999999', { projectId: 'map', projectName: 'MAP', name: 'MAP · 自检数据获取', environmentLabel: '测试' }),
    ], now);
    expect(new Set(partialEnvCollidingIds.services.map(s => s.name)).size).toBe(3);
  });
});
