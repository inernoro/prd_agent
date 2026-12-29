import { describe, expect, it } from 'vitest';
import {
  describe as label,
  guardState,
  intervalLabel,
  latest,
  seconds,
  titleFor,
  type Feed,
  type Live,
} from '../../web/src/pages/perception/liveData';
import { describeNodes, lanes, liveScene, newEvents, routeFor } from '../../web/src/pages/perception/signalField';

const at = Date.now();
const sample = { total: 6, available: 5, unavailable: 1, defaultAvailable: true, probeEligible: 1, failures: 1 };
function feed(): Feed {
  return {
    status: 'live',
    ageMs: 0,
    data: {
      schema: 1,
      revision: 'f'.repeat(40),
      branch: 'prd-agent-feat-reading',
      startedAt: at - 60_000,
      asOf: at,
      versionAt: at - 40_000,
      logs: {
        at,
        minutes: 360,
        polls: 8,
        lastAt: at - 4_000,
        status: 404,
        ms: 3,
        requests: 0,
        exceptions: 0,
        literary: 0,
        errors: 0,
      },
      incident: {
        firstAt: at - 40_500,
        detectedAt: at - 40_000,
        lastBadAt: at - 40_500,
        alertedAt: null,
        strikes: 1,
        firstGoodAt: null,
        closedAt: null,
      },
      ready: { at, ok: true },
      sweep: { at: at - 40_500, ...sample, declared: 21600, selectors: 5, entries: 16 },
      focus: null,
      ticket: null,
      fault: null,
      serial: 0,
      events: [],
    },
  };
}
function warning(s: Live) {
  s.incident = { ...s.incident!, alertedAt: at - 20_000, strikes: 2, lastBadAt: at - 20_500 };
  s.ticket = {
    id: 'a'.repeat(64),
    state: 'diagnosed',
    attempts: 1,
    readings: 2,
    queuedAt: at - 20_000,
    startedAt: at - 16_500,
    appliedAt: at - 16_000,
    firstProbeAt: at - 16_100,
    verifiedAt: at - 600,
  };
  s.focus = { ...sample, at: at - 600 };
}
describe('实时感知的判据', () => {
  it('进程可达、应用就绪和业务可用分开显示，缺失的触手保持灰色', () => {
    const f = feed();
    const s = f.data;
    expect(titleFor(f)).toMatchObject({ tag: '初次发现', tone: 'warm' });
    expect(titleFor(f).sub).toContain('默认项可用');
    expect(guardState(s)).toBe('等待可处置的预警');
    const net = describeNodes(s, false);
    expect(net.poll.label).toContain('404');
    expect(net.poll.tone).toBe('blue');
    expect(net.ready.tone).toBe('teal');
    for (const k of ['customer', 'traffic', 'queue', 'focus'] as const) expect(net[k].tone).toBe('dim');
    s.logs!.literary = 1;
    expect(describeNodes(s, false).traffic.tone).toBe('blue');
    s.logs!.errors = 1;
    expect(describeNodes(s, false).traffic.tone).toBe('ember');
    expect(label({ id: 1, at, kind: 'expedite', value: 1, extra: null })).toContain('5xx');
    expect(label({ id: 2, at, kind: 'expedite', value: 0, extra: 503 })).toContain('503');
  });
  it('自愈核验只证明专项监测生效，单次健康读数也不消除预警', () => {
    const f = feed();
    const s = f.data;
    warning(s);
    expect(guardState(s)).toBe('监测缺口已修复');
    expect(titleFor(f)).toMatchObject({ tag: '风险预警', tone: 'risk' });
    expect(titleFor(f).title).toContain('1 个模型不可用');
    expect(latest(s)).toBe(s.focus);
    s.focus = { ...s.focus!, available: 6, unavailable: 0, failures: 0, probeEligible: 0 };
    expect(titleFor(f).tag).toBe('待复核');
    s.sweep!.at = at;
    expect(latest(s)).toBe(s.sweep);
    expect(titleFor(f).tag).toBe('风险预警');
    s.focus.at = at + 16_000;
    s.incident!.closedAt = s.focus.at;
    expect(titleFor(f).tag).toBe('已恢复');
    expect(guardState(s)).toBe('已恢复常规巡检');
    expect(describeNodes(s, false).queue.label).toBe('已结束专项监测');
  });
  it('断流、缺失和版本变化都不能显示为实时健康', () => {
    const f = feed();
    const s = f.data;
    s.incident = null;
    s.sweep = null;
    expect(titleFor(f).tag).toBe('采集中');
    s.fault = { code: 'revision', at };
    expect(titleFor(f).title).toContain('版本已变化');
    f.status = 'stale';
    expect(titleFor(f).tag).toBe('已断流');
    expect(Object.values(describeNodes(s, true)).every((v) => v.tone === 'dim')).toBe(true);
  });
  it('只显示同一轮已知时间之间的差，不把预警耗时当成客户提前量', () => {
    expect(seconds(at, at - 19422)).toBe('19.4 秒');
    expect(intervalLabel(21600)).toBe('6 小时');
    expect(intervalLabel(90)).toBe('90 秒');
    expect(intervalLabel(120)).toBe('2 分钟');
    expect(describeNodes(feed().data, false).customer.hint).toContain('无法计算');
  });
});

describe('实时感知网络按证据更新', () => {
  it('六个触手共享布线和端口，未接入、未预警和没有文学请求的触手不点亮', () => {
    const f = feed();
    const v = liveScene(f);
    expect(v.graph.tips.map((group) => group.length)).toEqual(v.ports.map((group) => group.length));
    expect(v.channels).toEqual(lanes.map((key) => v.layout[key].text));
    expect(v.traced).toEqual([true, true, false, false, true, false]);
    expect(v.graph.atoms).toHaveLength(v.facts.length);
    expect(v.ports.flat().find((port) => port.node === 'customer')?.on).toBe(false);
    expect(v.facts.every((p) => p.reading.on && p.reading.node !== 'customer')).toBe(true);
    f.data.incident = null;
    f.data.sweep = null;
    expect(liveScene(f).traced[4]).toBe(false);
    f.status = 'stale';
    expect(liveScene(f).traced.some(Boolean)).toBe(false);
  });

  it('观察窗口增加不会打散其他分支，汇总点只能查看窗口证据', () => {
    const f = feed();
    const a = liveScene(f);
    f.data.logs!.polls++;
    const b = liveScene(f);
    expect(b.facts.length).toBe(a.facts.length + 1);
    expect(
      b.facts.filter((p) => p.key === 'probe.count').every((p) => p.row === -1 && p.reading === b.ports[0][2]),
    ).toBe(true);
    expect(b.samples).toHaveLength(0);
    const positions = (scene: ReturnType<typeof liveScene>) =>
      scene.graph.atoms.filter((p) => p.ch === 1).map((p) => p.loc);
    expect(positions(a)).toEqual(positions(b));
    f.data.logs!.polls = 1_000_000;
    const capped = liveScene(f);
    expect(capped.graph.atoms.length).toBeLessThan(500);
    expect(capped.ports[0][2].value).toBe('1000000 次');
  });

  it('首次打开、重复轮询、断流和跨进程不重放旧脉冲，只处理同轮新增的真实事件', () => {
    const prev = feed(),
      next = feed();
    prev.data.serial = 4;
    next.data.serial = 6;
    next.data.events = [
      { id: 6, at, kind: 'queue', value: null, extra: null },
      { id: 5, at, kind: 'warning', value: 1, extra: 6 },
      { id: 4, at: at - 400, kind: 'sweep', value: 1, extra: 6 },
    ];
    expect(newEvents(undefined, next)).toEqual([]);
    expect(newEvents(prev, next).map(routeFor)).toEqual([
      [1, 4],
      [4, 5],
    ]);
    expect(newEvents(next, { ...next, ageMs: 20_000 })).toEqual([]);
    expect(newEvents({ ...prev, status: 'stale' }, next)).toEqual([]);
    expect(newEvents(prev, { ...next, status: 'stale' })).toEqual([]);
    for (const patch of [
      { startedAt: at },
      { branch: 'prd-agent-feat-different' },
      { revision: 'd'.repeat(40) },
      { fault: { at, code: 'timeout' as const } },
    ]) {
      expect(newEvents(prev, { ...next, data: { ...next.data, ...patch } })).toEqual([]);
    }
  });

  it('探活异常与文学请求异常的路径不同，核验没有改写目录结论', () => {
    const f = feed();
    warning(f.data);
    const e = { id: 1, at, kind: 'expedite' as const, value: 0, extra: 503 };
    expect(routeFor(e).map((i) => lanes[i])).toEqual(['poll', 'catalog']);
    expect(routeFor({ ...e, value: 1 }).map((i) => lanes[i])).toEqual(['traffic', 'catalog']);
    f.data.events = [
      { id: 3, at, kind: 'verified', value: null, extra: null },
      { id: 2, at: at - 1000, kind: 'focus', value: 1, extra: 6 },
      e,
    ];
    const graph = liveScene(f);
    expect(graph.counts).toEqual([1, 1, 0, 2, 0, 1]);
    expect(graph.facts.filter((p) => p.row === 1).every((p) => p.reading.at === at - 1000)).toBe(true);
    expect(graph.ports[3].find((p) => p.key === 'chat.unavailable')?.value).toBe('不可用 1 项');
    expect(graph.ports[5].find((p) => p.key === 'job.verified')?.on).toBe(true);
    expect(graph.layout.risk.label).toContain('1 条预警');
  });
});
