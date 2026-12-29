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
import { makeLayout } from '../../web/src/pages/perception/signalField';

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
    const net = makeLayout(s, false, false);
    expect(net.poll.label).toContain('404');
    expect(net.poll.tone).toBe('blue');
    expect(net.ready.tone).toBe('teal');
    for (const k of ['customer', 'traffic', 'queue', 'focus'] as const) expect(net[k].tone).toBe('dim');
    s.logs!.literary = 1;
    expect(makeLayout(s, true, false).traffic.tone).toBe('blue');
    s.logs!.errors = 1;
    expect(makeLayout(s, true, false).traffic.tone).toBe('ember');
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
    expect(makeLayout(s, false, false).queue.label).toBe('已结束专项监测');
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
    expect(Object.values(makeLayout(s, true, true)).every((v) => v.tone === 'dim')).toBe(true);
  });
  it('只显示同一轮已知时间之间的差，不把预警耗时当成客户提前量', () => {
    expect(seconds(at, at - 19422)).toBe('19.4 秒');
    expect(intervalLabel(21600)).toBe('6 小时');
    expect(intervalLabel(90)).toBe('90 秒');
    expect(intervalLabel(120)).toBe('2 分钟');
    expect(makeLayout(feed().data, false, false).customer.hint).toContain('无法计算');
  });
});
