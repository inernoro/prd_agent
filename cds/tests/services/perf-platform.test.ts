import { describe, expect, it } from 'vitest';
import { buildPerfOverview, buildPerfTimeline, type PerfEvent, type PerfSnapshot } from '../../src/shared/perf.js';
import { axisOf, buildBoard, lpos, type PerfProjectView } from '../../web/src/pages/perf/board-model';

const DAY = 86_400_000;
/** 2026-12-24 00:00 北京时间 */
const D0 = Date.UTC(2026, 11, 23, 16);
const cds = { kind: 'cds' as const, id: 'cds', label: 'CDS 复测' };
/** n=0 表示这次一个请求都没成功（如登录被拒），与线上全空复测一致 */
const row = (path: string, p75: number, n = 12) => ({ key: `GET ${path}`, method: 'GET' as const, path, traits: ['collection' as const], p50: p75, p75, p95: p75, n, ...(n === 0 ? { failed: 12 } : {}) });
const snap = (at: number, level: PerfSnapshot['level'], rows: ReturnType<typeof row>[], source: PerfSnapshot['source'] = level === 1 ? 'agent' : 'cds'): PerfEvent =>
  ({ type: 'snapshot', snapshot: { id: `s${at}`, at, label: 'x', level, source, actor: cds, measurements: rows } });

describe('平台走势', () => {
  it('没有计入的测量就不给走势，只有自报或全空的复测都不算', () => {
    const selfOnly = buildPerfOverview('a', [snap(D0, 1, [row('/a', 100)])]);
    const emptyRun = buildPerfOverview('b', [snap(D0, 2, [row('/a', 0, 0)])]);
    expect(buildPerfTimeline([{ name: 'A', overview: selfOnly }, { name: 'B', overview: emptyRun }], D0 + DAY)).toBeUndefined();
  });

  it('按北京时间分天，每格取各接口最近一次计入值，并记下跨标准线的变化', () => {
    const a = buildPerfOverview('a', [
      snap(D0 + 2 * 3_600_000, 2, [row('/a', 100), row('/b', 900)]),
      snap(D0 + DAY + 3_600_000, 4, [row('/a', 700), row('/b', 300)]),
    ]);
    const b = buildPerfOverview('b', [snap(D0 + DAY + 7_200_000, 2, [row('/c', 50)])]);
    const t = buildPerfTimeline([{ name: 'A', overview: a }, { name: 'B', overview: b }], D0 + DAY + 9 * 3_600_000)!;
    expect(t.unit).toBe('day');
    expect(t.weeks.map(w => [w.label, w.endpoints, w.rate, w.up, w.down])).toEqual([['12-24', 2, 0.5, 0, 0], ['12-25', 3, 2 / 3, 1, 1]]);
    expect(t.weeks[1].ratios.map(r => +r.toFixed(2)).sort()).toEqual([0.1, 0.6, 1.4]);
    expect(t.milestones).toEqual([{ week: 0, text: 'A 接入', kind: 'join' }, { week: 1, text: 'B 接入', kind: 'join' }]);
    expect(t.events.map(e => [e.project, e.kind])).toEqual([['B', 'join'], ['A', 'down'], ['A', 'join']]);
    expect(t.events[1].text).toBe('定时监控 2 个接口：新达标 1，回退 1');
  });

  it('跨度超过三周按周分格，中间没测的周沿用最近一次计入值', () => {
    const a = buildPerfOverview('a', [snap(D0, 2, [row('/a', 100)]), snap(D0 + 30 * DAY, 2, [row('/a', 100)])]);
    const t = buildPerfTimeline([{ name: 'A', overview: a }], D0 + 31 * DAY)!;
    expect(t.unit).toBe('week');
    expect(t.weeks.length).toBe(5);
    expect(t.weeks.every(w => w.endpoints === 1 && w.rate === 1)).toBe(true);
  });
});

describe('持续监控默认开启', () => {
  it('CDS 复测成功过一次就按每天一次默认开启，成员的开关优先，全空的复测不算', () => {
    expect(buildPerfOverview('p', [snap(D0, 1, [row('/a', 100)])]).monitor).toBeUndefined();
    expect(buildPerfOverview('p', [snap(D0, 2, [row('/a', 0, 0)])]).monitor).toBeUndefined();
    expect(buildPerfOverview('p', [snap(D0, 1, [row('/a', 100)]), snap(D0 + 5, 2, [row('/a', 90)])]).monitor)
      .toMatchObject({ enabled: true, intervalHours: 24, at: D0 + 5, default: true });
    const off: PerfEvent = { type: 'monitor', monitor: { at: D0 + 9, enabled: false, intervalHours: 24, actor: { kind: 'human', id: 'u', label: '张三' } } };
    expect(buildPerfOverview('p', [snap(D0, 2, [row('/a', 90)]), off]).monitor).toMatchObject({ enabled: false });
    expect(buildPerfOverview('p', [snap(D0, 2, [row('/a', 90)]), off]).monitor).not.toHaveProperty('default');
  });
});

describe('项目页的快照轴与倍数轴', () => {
  it('一个值都没测到的复测不占快照轴，否则「上次」永远是空的', () => {
    const view = buildPerfOverview('p', [snap(D0, 2, [row('/a', 0, 0)]), snap(D0 + 5, 2, [row('/a', 90)])]) as PerfProjectView;
    const b = buildBoard(view);
    expect(b.cols.map(c => c.at)).toEqual([D0 + 5]);
    expect(b.apis[0].h).toEqual([90]);
  });

  it('全部远快于标准时轴向左扩，标准线跟着右移；有超标时保持默认右界', () => {
    expect(axisOf([])).toEqual({ lo: -2, hi: 3 });
    expect(axisOf([0.5, 1.5])).toEqual({ lo: -2, hi: 1 });
    expect(axisOf([0.08, 0.2, 0.9])).toEqual({ lo: -4, hi: 1 });
    expect(axisOf([0.001, 40])).toEqual({ lo: -5, hi: 3 });
    expect(lpos(1)).toBe(40);
    expect(lpos(1, { lo: -4, hi: 1 })).toBe(80);
    expect(lpos(0.0001, { lo: -4, hi: 1 })).toBe(0);
  });
});
