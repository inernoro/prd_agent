import { describe, expect, it } from 'vitest';
import {
  assessImprovement, attempts, readImprovement, improvementScenarios,
  type ImprovementInput, type ImprovementSample,
} from '../../src/shared/improvements.js';

const sample = (after: boolean): ImprovementSample => ({
  source: 'chromium', from: after ? 20 : 10, to: after ? 30 : 20, cards: 7,
  release: (after ? 'a' : 'b').repeat(40), evidence: (after ? 'd' : 'e').repeat(64),
  script: 'c'.repeat(64), profile: '1'.repeat(64), completed: 100, failed: 0, timedOut: 0,
  abandoned: 0, hidden: 0, missingStart: 0, pending: 0, stopped: false, httpErrors: 0,
  measures: [{ metric: 'design', n: 100, p50: 900, p95: after ? 1400 : 2800, over5s: 5 }],
});
const pair = (overrides: Partial<ImprovementSample> = {}): ImprovementInput => ({
  schema: 1, scenario: 'design', change: 'opening', before: sample(false), after: { ...sample(true), ...overrides },
});

describe('持续优化的证据边界', () => {
  it('同一访问可以同时遇到遮挡和点击失败，不可按按钮或点击数计算失败率', () => {
    const after = { ...sample(true), completed: 2, failed: 2,
      measures: [{ metric: 'covered', n: 4, value: 2 }, { metric: 'cannotDefer', n: 4, value: 2 }] };
    const item = { schema: 1, scenario: 'approvalFocus', change: 'foreground', after };
    expect(assessImprovement(readImprovement(item)!)).toMatchObject({ verdict: 'failed', comparable: false });
    after.measures[0].value = 8;
    expect(readImprovement(item)).toBeNull();
    after.measures[0].value = 0;
    after.measures[1].value = 1;
    expect(readImprovement(item)).toBeNull();
  });
  it('明示选择被覆盖时不能算成功，区分日志消失和在途取消', () => {
    const after = { ...sample(true), completed: 1, failed: 2,
      measures: [{ metric: 'overridden', n: 3, value: 2 }, { metric: 'cancelledRead', n: 3, value: 1 },
        { metric: 'vanished', n: 3, value: 1 }] };
    const item = { schema: 1, scenario: 'logChoice', change: 'selection', after };
    expect(assessImprovement(readImprovement(item)!)).toMatchObject({ verdict: 'failed', comparable: false });
    after.measures[0].value = 3;
    expect(readImprovement(item)).toBeNull();
    after.measures[0].value = 1;
    expect(readImprovement(item)).toBeNull();
  });
  it('详情可用时间不能早于取数，后续日志另行验收', () => {
    const measures = improvementScenarios.branchDetail.metrics.map(metric =>
      ({ metric, n: 100, p50: 50, p95: 200, over5s: 0 }));
    const item = { schema: 1, scenario: 'branchDetail', change: 'feedback', after: { ...sample(true), measures } };
    expect(readImprovement(item)).toBeTruthy();
    measures[2].p95++;
    expect(readImprovement(item)).toBeNull();
  });
  it('切换后旧页超时不能填成 0 毫秒，新页就绪也不能覆盖这次超时', () => {
    const after = { ...sample(true), source: 'release', completed: 0, timedOut: 1, httpErrors: null, cards: null,
      measures: [{ metric: 'reload', n: 1, value: 1 }, { metric: 'unread', n: 1, value: 1 },
        { metric: 'chain', n: 0, over5s: 0 }] };
    const item = { schema: 1, scenario: 'tabContinuity', change: 'rollout', after };
    expect(assessImprovement(readImprovement(item)!)).toMatchObject({ verdict: 'failed', comparable: false });
    expect(readImprovement({ ...item, after: { ...after, timedOut: 0, completed: 1 } })).toBeNull();
    after.measures[1].value = 0;
    expect(readImprovement(item)).toBeNull();
  });
  it('代码推送至主站各段计时按单笔核对，不能当作项目预览', () => {
    const values = [110, 63, 12, 35];
    const after = { ...sample(true), source: 'release', completed: 1, httpErrors: null, cards: null,
      measures: ['codeToMain', 'toMerge', 'toRequest', 'control'].map((metric, i) =>
        ({ metric, n: 1, value: values[i], over5s: 0 })) };
    const row = { schema: 1, scenario: 'codeToMain', change: 'rollout', after };
    expect(readImprovement(row)).toBeTruthy();
    after.measures[3].value--;
    expect(readImprovement(row)).toBeNull();
  });
  it('首屏图片统计按同批访问求和，屏外请求数不得超过全部请求', () => {
    const after = { ...sample(true), completed: 3, measures: [
      { metric: 'imageWire', n: 3, value: 10223 }, { metric: 'imageRequests', n: 3, value: 42 },
      { metric: 'outside', n: 3, value: 15 },
    ] };
    const item = { schema: 1, scenario: 'designPictures', change: 'splitting', after };
    expect(readImprovement(item)).toBeTruthy();
    after.measures[2].value = 43;
    expect(readImprovement(item)).toBeNull();
  });
  it('主控单次计时能逐段对账，各批次的 P95 不相加', () => {
    const keys = ['elapsed', 'drain', 'prepare', 'handoff'];
    const one = { ...sample(true), source: 'release', completed: 1, measures: keys.map((metric, i) =>
      ({ metric, n: 1, value: [15, 9, 4, 2][i], over5s: 0 })) };
    const row = { schema: 1, scenario: 'handoff', change: 'rollout', after: one };
    expect(readImprovement(row)).toBeTruthy();
    one.measures[0].value++;
    expect(readImprovement(row)).toBeNull();
    const many = { ...one, completed: 100, measures: keys.map((metric, i) =>
      ({ metric, n: 100, p50: 1, p95: [10, 9, 6, 2][i], over5s: 0 })) };
    expect(readImprovement({ ...row, after: many })).toBeTruthy();
    many.measures[3].n = 99;
    expect(readImprovement({ ...row, after: many })).toBeNull();
  });
  it('脚本 400 可多于访问次数，重载、超时与读取终态按访问核对', () => {
    const after = { ...sample(true), completed: 1, timedOut: 2, httpErrors: 20,
      measures: ['asset400', 'retryScript', 'reload', 'unread'].map((metric, i) =>
        ({ metric, n: 3, value: [19, 4, 2, 2][i] })) };
    const row = { schema: 1, scenario: 'routeScript', change: 'asset', after };
    expect(readImprovement(row)).toBeTruthy();
    for (const [i, value] of [[0, 21], [2, 4], [3, 0]]) {
      const bad = structuredClone(row);
      bad.after.measures[i].value = value;
      expect(readImprovement(bad)).toBeNull();
    }
  });
  it('区分首卡显示与可操作，审批提示出现次数不同不做速度对比', () => {
    const access = (after: boolean, value: number) => ({
      ...sample(after), measures: [
        { ...sample(after).measures[0], metric: 'visible' },
        { metric: 'actionable', n: 100, p50: 1200, p95: after ? 1900 : 3800, over5s: 5 },
        { metric: 'deferred', n: 100, value },
      ],
    });
    const input = { ...pair(), scenario: 'designAccess', before: access(false, 100), after: access(true, 100) };
    expect(assessImprovement(readImprovement(input)!).rows[1].speed).toBe(2);
    expect(assessImprovement(readImprovement({ ...input, after: access(true, 99) })!).comparable).toBe(false);
    expect(readImprovement({ ...input, after: access(true, 101) })).toBeNull();
    const early = access(true, 100);
    Object.assign(early.measures[1], { p95: 1300 });
    expect(readImprovement({ ...input, after: early })).toBeNull();
  });
  it('只接受结构化汇总，同一口径按 P95 对比', () => {
    const valid = readImprovement(pair(), 30);
    expect(valid).toEqual(pair());
    const result = assessImprovement(valid!);
    expect(result.verdict).toBe('target');
    expect(result.rows[0]).toMatchObject({ speed: 2, delta: -1400, goal: 2000 });
    expect(attempts(valid!.after)).toBe(100);
    expect(readImprovement(pair(), 29)).toBeNull();
  });
  it('拒绝任意字符串、身份、未知字段和自行宣称的提速', () => {
    for (const extra of [{ scenario: '__proto__' }, { change: 'constructor' }, { schema: 2 }, { projectId: 'any' },
      { speed: 100 }, { before: null }, { after: { ...sample(true), logs: [] } },
      { after: { ...sample(true), measures: [{ ...sample(true).measures[0], title: 'note' }] } },
      { before: sample(true) }]) {
      expect(readImprovement({ ...pair(), ...extra })).toBeNull();
    }
  });
  it('拒绝自相矛盾的分布和篡改的样本字段', () => {
    const m = sample(true).measures[0];
    for (const fields of [{ n: 0 }, { n: 101 }, { n: 99 }, { value: 42 }, { p50: -4 }, { p50: 2000 },
      { p95: Infinity }, { p95: NaN }, { p95: 5500 }, { p95: '123' }, { over5s: 6 }, { over5s: 101 },
      { metric: 'cpu' }]) {
      expect(readImprovement(pair({ measures: [{ ...m, ...fields } as typeof m] }))).toBeNull();
    }
    for (const fields of [{ httpErrors: null }, { pending: -1 }, { cards: -1 }, { completed: 99.9 }, { from: 31 },
      { profile: 'short' }, { release: 'xyz' }, { script: 's'.repeat(64) }, { measures: [m, m] }]) {
      expect(readImprovement(pair(fields))).toBeNull();
    }
  });
  it('版本、来源、内容量、脚本、条件、窗口不一致时只并列，不算倍数', () => {
    for (const fields of [{ cards: 8 }, { cards: null }, { script: '9'.repeat(64) }, { profile: '3'.repeat(64) },
      { release: null }, { release: sample(false).release }, { from: 19 }, { stopped: true }, { missingStart: 1 },
      { failed: 1 }, { hidden: 1 }, { abandoned: 1 }, { pending: 1 }, { timedOut: 1 }, { completed: 101 }]) {
      const v = readImprovement(pair(fields))!;
      expect(v).toBeTruthy();
      const result = assessImprovement(v);
      expect(result.comparable).toBe(false);
      expect(result.rows[0].speed).toBeUndefined();
      expect(result.reason).toBeTruthy();
    }
    expect(assessImprovement(pair({ source: 'daily' })).comparable).toBe(false);
    expect(assessImprovement(pair({ httpErrors: 1 })).verdict).toBe('verify');
    expect(assessImprovement(pair({ failed: 1 })).verdict).toBe('failed');
    expect(assessImprovement(pair({ failed: 1, stopped: true })).verdict).toBe('stopped');
  });
  it('两侧任一批存在 HTTP 错误都不报速度，按钮没有点击与点击后超时互斥', () => {
    for (const batch of ['before', 'after'] as const) {
      const input = pair();
      input[batch]!.httpErrors = 2;
      const result = assessImprovement(input);
      expect(result.comparable).toBe(false);
      expect(result.rows[0].speed).toBeUndefined();
    }
    const diag = { schema: 1, scenario: 'instrument', change: 'dialog', after: {
      ...sample(true), source: 'diagnostic', completed: 0, timedOut: 2, stopped: true,
      measures: [{ metric: 'noClick', n: 2, value: 2 }, { metric: 'noMarker', n: 2, value: 0 },
        { metric: 'httpErrors', n: 2, value: 0 }],
    } };
    const report = readImprovement(diag)!;
    expect(assessImprovement(report)).toMatchObject({ comparable: false, verdict: 'stopped' });
    diag.after.measures[1].value = 1;
    expect(readImprovement(diag)).toBeNull();
  });
  it('不足一百次不报分位数，单次超时没有虚构时长', () => {
    for (const n of [1, 2, 99]) {
      const small = (a: boolean) => ({
        ...sample(a), completed: n,
        measures: [{ metric: 'design', n, over5s: 0, ...(n === 1 && { value: 101 }) }],
      });
      const v = readImprovement({ ...pair(), before: small(false), after: small(true) })!;
      expect(assessImprovement(v)).toMatchObject({ verdict: 'observed', comparable: false });
    }
    const v = readImprovement(pair({ completed: 0, timedOut: 1, measures: [{ metric: 'design', n: 0, over5s: 0 }] }))!;
    expect(assessImprovement(v)).toMatchObject({ verdict: 'failed', comparable: false });
  });
  it('按固定指标顺序配对，不让详情提速掩盖日志退化', () => {
    const branch = (after: boolean) => ({
      ...sample(after),
      measures: improvementScenarios.branch.metrics.map(metric => ({
        metric, n: 100, p50: 100, p95: !after ? 700 : metric === 'chain' ? 900 : 400, over5s: 0,
      })),
    });
    const after = branch(true);
    after.measures.reverse();
    const value = readImprovement({ ...pair(), scenario: 'branch', before: branch(false), after })!;
    const assessment = assessImprovement(value);
    expect(assessment.verdict).toBe('regressed');
    expect(assessment.rows.map(m => m.delta)).toEqual([-300, -300, -300, -300, 200]);
    after.measures[0] = after.measures[1];
    expect(readImprovement({ ...value, after })).toBeNull();
  });
  it('拒绝次数除法冒充部署速度，任何误启动都使保留旧服务的验收失败', () => {
    const conflict = (after: boolean) => ({
      ...sample(after), source: after ? 'replay' : 'release', completed: 0, failed: 1, httpErrors: null, cards: null,
      measures: [{ metric: 'rounds', n: 1, value: after ? 2 : 200 }, { metric: 'pulls', n: 1, value: after ? 5 : 300 },
        ...(after ? [{ metric: 'unsafe', n: 1, value: 0 }, { metric: 'replaced', n: 1, value: 0 }]
          : [{ metric: 'unsafe', n: 0 }, { metric: 'replaced', n: 0 }])],
    });
    const input = readImprovement({ schema: 1, scenario: 'conflict', change: 'conflict', before: conflict(false), after: conflict(true) })!;
    expect(assessImprovement(input)).toMatchObject({ verdict: 'verify', comparable: false });
    expect(assessImprovement(input).rows.every(x => x.speed === undefined)).toBe(true);
    input.after.measures[2].value = 1;
    expect(assessImprovement(input).verdict).toBe('failed');
  });
});
