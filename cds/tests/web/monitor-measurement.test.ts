import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildMeasurementChart, incidentNotificationSnapshot, measurementView } from '../../web/src/lib/monitorMeasurement';
import { buildWorkspaceModel } from '../../web/src/lib/monitorWorkspace';
import { ServiceDetail } from '../../web/src/pages/status/MonitorServiceDetail';
import type { UptimeIncidentView, UptimeMeasurement, UptimeSample, UptimeSummary, UptimeTargetSummary } from '../../web/src/lib/monitorCenter';

const measurement: UptimeMeasurement = { name: '解析耗时', field: 'observedValue', actual: 1240, expected: '300', op: 'lte', unit: 'ms' };
const sample = (t: number, actual: UptimeMeasurement['actual'], extra: Partial<UptimeSample> = {}): UptimeSample => ({ t, up: true, ms: 12, measurement: { ...measurement, actual }, ...extra });
const incident: UptimeIncidentView = {
  id: 'incident-real', targetId: 'monitor@real', targetName: '真实检查', source: 'custom', branchId: '', projectId: 'p',
  startedAt: 1000, endedAt: 5000, durationMs: 4000, cause: '检查未通过', ongoing: false,
  startedSample: sample(1000, 1000, { up: false }), notificationSamples: [sample(2000, 1240, { up: false })], endedSample: sample(5000, 80),
};

describe('监控真实指标与事件快照', () => {
  it('没有结构化读数或本次无观测时不把传输耗时当业务指标', () => {
    expect(measurementView({ t: 1, up: false, ms: 800 })).toBeNull();
    expect(measurementView(sample(1, 100, { noData: true }))).toBeNull();
    expect(measurementView(sample(1, null))?.numeric).toBeUndefined();
    expect(measurementView(sample(1, null))?.actual).toBe('—');
  });

  it('展示同一单位的实际、预期和差距，百分比只用百分点不伪造倍数', () => {
    const view = measurementView(sample(1, 1240));
    expect(view).toMatchObject({ actual: '1,240 ms', expected: '≤ 300 ms', shortGap: '4.1×' });
    expect(view?.gap).toContain('940 ms');
    const percentage = measurementView({ t: 1, up: false, ms: 12, measurement: { ...measurement, actual: 96.8, expected: '99.9', op: 'gte', unit: '%' } });
    expect(percentage).toMatchObject({ expected: '≥ 99.90%', shortGap: '−3.1 点' });
    expect(percentage?.gap).toContain('3.1 个百分点');
  });

  it('百分比下限按原稿放大接近100%的差距，边界及其他单位不改变判定语义', () => {
    const percentage = (actual: number, expected: string, op: UptimeMeasurement['op'] = 'gte', unit = '%') => measurementView({ t: 1, up: false, ms: 1, measurement: { ...measurement, actual, expected, op, unit } })!;
    const lower = percentage(96.8, '99.9');
    expect(lower.numeric?.actualPercent).toBeCloseTo(54.54545, 4);
    expect(lower.numeric?.expectedPercent).toBeCloseTo(98.57955, 4);
    expect(percentage(100, '100', 'gt').gap).toContain('未满足当前条件');
    for (const view of [percentage(100, '100', 'gt'), percentage(0, '100'), percentage(-5, '-2'), percentage(101, '100')]) {
      expect(Object.values(view.numeric!).every(Number.isFinite)).toBe(true);
      expect(view.numeric!.actualPercent).toBeGreaterThanOrEqual(0);
      expect(view.numeric!.actualPercent).toBeLessThanOrEqual(100);
    }
    expect(percentage(1240, '300', 'lte', 'ms').numeric).toMatchObject({ actualPercent: 80, expectedPercent: 300 / 1550 * 100 });
    expect(percentage(-5, '-2').numeric?.actualPercent).toBe(0);
  });

  it('百分比显示沿用原稿精度，但不截断大于100的真实值或改写词法相等条件', () => {
    const view = (actual: UptimeMeasurement['actual'], expected = '99.9', op: UptimeMeasurement['op'] = 'gte') => measurementView({ t: 1, up: false, ms: 1, measurement: { ...measurement, actual, expected, op, unit: '%' } })!;
    expect(view('99.2')).toMatchObject({ actual: '99.20%', expected: '≥ 99.90%' });
    expect(view(96.8).actual).toBe('96.8%');
    expect(view(100).actual).toBe('100%');
    expect(view(101.2).actual).toBe('101.2%');
    expect(view('001', '1', 'eq')).toMatchObject({ actual: '001%', expected: '= 1%' });
    expect(view('001', '1', 'eq').numeric).toBeUndefined();
  });

  it('零边界和严格不等号不产生 Infinity，也不把等于边界解释成通过', () => {
    const view = measurementView({ t: 1, up: false, ms: 12, measurement: { ...measurement, actual: 0, expected: '0', op: 'lt' } });
    expect(view?.gap).toContain('未满足当前条件');
    expect(Object.values(view?.numeric ?? {}).every(Number.isFinite)).toBe(true);
    expect(view?.shortGap).not.toContain('Infinity');
    const chart = buildMeasurementChart([sample(1, 0, { measurement: { ...measurement, actual: 0, expected: '0', op: 'lt' } })], { ...measurement, actual: 0, expected: '0', op: 'lt' });
    expect(chart?.points).toHaveLength(1);
    expect(chart?.points[0].failed).toBe(true);
  });

  it('词法相等条件保留配置原文，不把001与1转换为相同的数值量表', () => {
    const m: UptimeMeasurement = { name: '标记', field: 'observedValue', actual: '001', expected: '1', op: 'eq' };
    expect(measurementView({ t: 1, up: false, ms: 1, measurement: m })).toMatchObject({ actual: '001', expected: '= 1' });
    expect(measurementView({ t: 1, up: false, ms: 1, measurement: m })?.numeric).toBeUndefined();
    expect(buildMeasurementChart([{ t: 1, measurement: m }], m)).toBeNull();
  });

  it('目标为零的派发计数可画时段均值，字符串、负值和缺测均不能画成恢复', () => {
    const m: UptimeMeasurement = { name: 'webhook.dispatch-unresolved', field: 'observedValue',
      actual: 4, unit: 'count', op: 'eq', expected: '0' };
    const rows = [0, 1, 3.66, '00', -1, null, 0, 2].map((actual, t) => ({ t, measurement: { ...m, actual } }));
    const chart = buildMeasurementChart(rows, m)!;
    expect(chart.paths).toHaveLength(2);
    expect(chart.points.map(p => p.failed)).toEqual([false, true, true, false, true]);
    expect(chart.failingPaths.join(' ')).not.toMatch(/Infinity|NaN/);
    expect(measurementView({ t: 1, up: false, ms: 1, measurement: m })?.gap).toContain('4 项派发未闭环');
    for (const variant of [{ actual: '0' }, { expected: '00' }, { expected: '1' },
      { unit: 'flag' }, { op: 'ne' as const }]) {
      const other = { ...m, ...variant };
      expect(buildMeasurementChart([{ t: 1, measurement: other }], other)).toBeNull();
    }
  });

  it('无读数和更换指标合同的位置断开，曲线失败标记只按指标本身判定', () => {
    const rows = [sample(1, 100), sample(2, 150, { up: false }), sample(3, 999, { noData: true }), sample(4, 500), sample(5, 200, { measurement: { ...measurement, actual: 200, expected: '100' } })];
    const chart = buildMeasurementChart(rows, measurement)!;
    expect(chart.samples).toBe(3);
    expect(chart.paths).toHaveLength(2);
    expect(chart.points.map((point) => point.failed)).toEqual([false, false, true]);
    // The failed singleton after a gap stays a red point; no red line bridges
    // the unobserved interval.
    expect(chart.failingPaths).toHaveLength(0);
    expect(buildMeasurementChart([sample(1, 0, { noData: true })], measurement)).toBeNull();
  });

  it('折线只在真实采样跨过预期边界的部分标红', () => {
    const chart = buildMeasurementChart([sample(1, 100), sample(2, 500), sample(3, 700)], measurement)!;
    expect(chart.failingPaths).toHaveLength(2);
    const crossing = `M120.00 ${chart.thresholdY.toFixed(2)}`;
    expect(chart.failingPaths[0].startsWith(crossing)).toBe(true);
    expect(chart.points.map((point) => point.failed)).toEqual([false, true, true]);
  });

  it('30天窗口中的少量最近采样仅占右侧真实时间，不铺满未知历史', () => {
    const to = Date.UTC(2026, 10, 10, 15);
    const from = to - 30 * 24 * 60 * 60_000;
    const chart = buildMeasurementChart([
      sample(to - 5 * 60_000, 100), sample(to - 4 * 60_000, 150),
      sample(to - 3 * 60_000, 999, { noData: true }), sample(to - 60_000, 500),
    ], measurement, { from, to })!;
    expect(chart).toMatchObject({ from, to, samples: 3 });
    expect(chart.points.every((point) => point.x > 479 && point.x < 480)).toBe(true);
    expect(chart.points[0].x).toBeCloseTo(480 * (1 - 5 / (30 * 24 * 60)), 8);
    expect(chart.paths).toHaveLength(2);
    expect(chart.failingPaths).toHaveLength(0);
    expect(chart.paths.every((path) => path.startsWith('M479.'))).toBe(true);
  });

  it('显式窗口保留单个采样的实际位置，剔除窗口外读数而不补出边界值', () => {
    const chart = buildMeasurementChart([sample(1, 999), sample(90, 100), sample(101, 999)], measurement, { from: 10, to: 100 })!;
    expect(chart.samples).toBe(1);
    expect(chart.points[0].x).toBeCloseTo(480 * 80 / 90);
    expect(chart.paths).toHaveLength(1);
    expect(chart.paths[0]).not.toContain(' L');
    expect(buildMeasurementChart([sample(1, 100)], measurement, { from: 10, to: 100 })).toBeNull();
    expect(buildMeasurementChart([sample(90, 100)], measurement, { from: 100, to: 10 })).toBeNull();
  });

  it('通知只读取目标与时间均匹配的真实快照，URL无法替换读数', () => {
    const at = new Date(2000).toISOString();
    expect(incidentNotificationSnapshot(incident, incident.targetId, at)).toMatchObject({ kind: 'alert', at: 2000, sample: { measurement: { actual: 1240 } } });
    expect(incidentNotificationSnapshot(incident, 'monitor@other', at)).toEqual({ kind: 'unavailable' });
    expect(incidentNotificationSnapshot(incident, incident.targetId, new Date(3000).toISOString())).toEqual({ kind: 'unavailable' });
    expect(incidentNotificationSnapshot(incident, incident.targetId, 'not-a-date')).toEqual({ kind: 'unavailable' });
    expect(incidentNotificationSnapshot(incident, incident.targetId, new Date(5000).toISOString())).toMatchObject({ kind: 'recovery', sample: { up: true, measurement: { actual: 80 } } });
  });

  it('没有持久化快照的旧事件不由开始结束时间补造历史值', () => {
    const old = { ...incident, startedSample: undefined, endedSample: undefined, notificationSamples: undefined };
    expect(incidentNotificationSnapshot(old, old.targetId)).toEqual({ kind: 'unavailable' });
    expect(incidentNotificationSnapshot(old, old.targetId, new Date(5000).toISOString())).toEqual({ kind: 'unavailable' });
  });

  it('持续健康后触发的恢复通知使用当次真实采样，不误认成告警或首次转好读数', () => {
    const recoveryAt = 605000;
    const recovered = { ...incident, notificationSamples: [...incident.notificationSamples!, sample(recoveryAt, 90)] };
    expect(recoveryAt).not.toBe(recovered.endedSample!.t);
    expect(incidentNotificationSnapshot(recovered, recovered.targetId, new Date(recoveryAt).toISOString()))
      .toMatchObject({ kind: 'recovery', at: recoveryAt, sample: { up: true, t: recoveryAt, measurement: { actual: 90 } } });
    const noData = { ...recovered, notificationSamples: [sample(recoveryAt, 90, { noData: true })] };
    expect(incidentNotificationSnapshot(noData, noData.targetId, new Date(recoveryAt).toISOString()).kind).not.toBe('recovery');
  });

  it('通知详情渲染优先说明无观测，不把遗留up标记显示为当时检查通过', () => {
    const noDataSample = sample(605000, 90, { noData: true });
    const target: UptimeTargetSummary = {
      id: incident.targetId, name: '真实检查', source: 'custom', projectId: 'p', branchId: '', profileId: '', probeKind: 'http',
      status: 'up', measured: true, lastSample: noDataSample, availability24h: null, availability7d: null,
      avgLatencyMs24h: null, sampleCount24h: 0, buckets: [], openIncidentSince: null, statusSince: 5000,
      incidentCount: 1, probeDescription: '有效观测检查', intervalSeconds: 30, timeoutMs: 5000,
      environment: 'production', environmentLabel: '生产', observeMode: 'active',
    };
    const model = buildWorkspaceModel([target], 605000);
    const html = renderToStaticMarkup(createElement(ServiceDetail, {
      service: model.services[0], category: model.categories[0], summary: { generatedAt: 605000 } as UptimeSummary,
      incidents: [{ ...incident, notificationSamples: [noDataSample] }], now: 605000,
      entry: { incidentId: incident.id, detectedAt: new Date(605000).toISOString() },
      notifications: { settings: {}, definitions: [], error: '', updateSettings: () => {} },
      onNotify: () => {}, onProbe: async () => {}, onManage: () => {},
    }));
    expect(html).toContain('当时未取得有效观测，不能据此判断服务正常');
    expect(html).not.toContain('当时检查通过');
  });
});
