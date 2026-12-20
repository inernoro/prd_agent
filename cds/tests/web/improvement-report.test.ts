import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assessImprovement, improvementMetrics, improvementScenarios, improvementScopes, isTotalMetric, readImprovement,
  type ImprovementRecord, type ImprovementSample, type ImprovementScenario,
} from '../../src/shared/improvements.js';
import { ImprovementReport, type ImprovementReportProps } from '../../web/src/components/improvements/ImprovementReport';
import { ReportAcceptance, ReportChecks } from '../../web/src/components/improvements/ReportChecks';
import { ReportHistory } from '../../web/src/components/improvements/ReportHistory';
import {
  exportEvidence, exportReport, impact, observation, proportion, scenarios, speedText, summarize, trends,
} from '../../web/src/components/improvements/report-model';

const go = { acceptance: vi.fn(), standards: vi.fn(), history: vi.fn(), evidence: vi.fn() };
const time = Date.UTC(2025, 10, 1);

function record(scenario: ImprovementScenario, revision = 2): ImprovementRecord {
  const config = improvementScenarios[scenario];
  function sample(offset: number, key: string): ImprovementSample {
    return {
      source: config.sources[0], from: time + offset, to: time + offset + 1000, release: key.repeat(40),
      evidence: key.repeat(64), script: 'f'.repeat(64), profile: 'e'.repeat(64), cards: 35,
      completed: 110, failed: 0, timedOut: 0, abandoned: 0, hidden: 0, missingStart: 0, pending: 0,
      stopped: false, httpErrors: 0, measures: config.metrics.map(metric => {
        const unit = improvementMetrics[metric][1];
        if (isTotalMetric(metric)) return { metric, n: 110, value: 0 };
        if (unit === '%' || unit === 'KiB') return { metric, n: 110, p50: 20, p95: 34 };
        return { metric, n: 110, p50: 20, p95: offset ? 150 : 340, over5s: 0 };
      }),
    };
  }
  return {
    schema: 1, revision, scenario, publishedAt: time + 6000, digest: 'b'.repeat(64), change: 'check',
    before: sample(0, 'a'), after: sample(2000, 'c'),
  };
}

function props(latest: ImprovementRecord[], records = latest): ImprovementReportProps {
  return {
    latest, records, revision: 8, more: false, loadingMore: false, loadMore: vi.fn(), refreshedAt: time + 8000,
    refreshing: false, refresh: vi.fn(),
  };
}

function report(overrides: Partial<ImprovementReportProps>) {
  return renderToStaticMarkup(createElement(ImprovementReport, { ...props([]), ...overrides }));
}

function detail(row: ImprovementRecord) {
  const { revision, publishedAt, digest, ...input } = row;
  expect(readImprovement(input)).toEqual(input);
  const html = report({ ...props([row]), initialRevision: revision });
  expect(html).toContain(digest);
  expect(html).toContain(new Date(publishedAt).toISOString());
  return html;
}

describe('本页版本与发布观测的边界', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function screens(row: ImprovementRecord) {
    const acceptance = renderToStaticMarkup(createElement(ReportAcceptance, {
      summary: summarize([row]), go, revision: row.revision, refreshedAt: time + 8000,
    }));
    return [report(props([row])), detail(row), acceptance];
  }

  it('同版也只代表本次观测，明确显示观测截止时间而非汇总发布或刷新时间', () => {
    vi.stubGlobal('window', { __CDS_EVIDENCE_BUILD__: 'c'.repeat(40) });
    const row = record('design');
    for (const html of screens(row)) {
      expect(html).toContain('与本页同版');
      expect(html).toContain('观测至');
      expect(html).toContain('2025-11-01 00:00:03 UTC');
      expect(html).toContain('不能判断主站当前状态');
    }
    expect(detail(row)).toContain('优化前耗时为优化后的');
  });

  it('比对完整版本号，显示前缀相同的异版失败也不丢弃记录', () => {
    vi.stubGlobal('window', { __CDS_EVIDENCE_BUILD__: 'c'.repeat(39) + 'd' });
    const row = record('design');
    row.after.failed = 1;
    for (const html of screens(row)) {
      expect(html).toContain('与本页版本不同');
      expect(html).not.toContain('与本页同版');
      expect(html).toContain(`>${row.after.release}</code>`);
      expect(html).toContain('失败或超时');
    }
    expect(report(props([row]))).toContain('历史观测 · 设计直达');
  });

  it('缺失或无效页面标识不猜版本，证据未确认单一版本时单独说明', () => {
    const row = record('design');
    for (const build of [undefined, 'c'.repeat(10), 'invalid-build-value']) {
      vi.stubGlobal('window', { __CDS_EVIDENCE_BUILD__: build });
      const html = report(props([row]));
      expect(html).toContain('本页版本未确认');
      expect(html).not.toContain('invalid-build-value');
      expect(html).not.toContain('与本页版本不同');
    }
    vi.stubGlobal('window', { __CDS_EVIDENCE_BUILD__: row.before!.release });
    row.after.release = null;
    for (const html of screens(row)) expect(html).toContain('证据版本未确认');
    expect(report(props([row]))).not.toContain('同版观测');
  });

  it('同一构建的隔离回放始终单列，主站与回放不共用结论', () => {
    const row = record('verdict');
    vi.stubGlobal('window', { __CDS_EVIDENCE_BUILD__: row.after.release });
    for (const html of screens(row)) {
      expect(html).toContain('隔离回放');
      expect(html).not.toContain('与本页同版');
    }
    expect(report(props([row]))).toContain('回放结果 · 冲突提示等待');
  });

  it('同版浏览器退化优先，异版早停和已复测的退化仍可追溯', () => {
    const stopped = record('design', 1);
    stopped.after.stopped = true;
    stopped.after.release = 'f'.repeat(40);
    const slower = record('branch', 2);
    slower.after.measures.find(row => row.metric === 'chain')!.p95 = 480;
    vi.stubGlobal('window', { __CDS_EVIDENCE_BUILD__: slower.after.release });
    const overview = report(props([stopped, slower]));
    expect(overview).toContain('同版观测 · 分支点击');
    expect(overview).toContain('提前停止');
    expect(overview).toContain('与本页版本不同');
    const repeated = record('branch', 3);
    expect(report(props([repeated], [repeated, slower]))).toContain('回看退化记录 #2');
    expect(report({ ...props([repeated], [repeated, slower]), initialRevision: 2 })).toContain('历史观测');
  });
});

describe('持续优化报表', () => {
  it('历史趋势按观测时间排列，同一基线只出现一次，分离不同条件且不混入失败观测', () => {
    const first = record('design', 1);
    const next = record('design', 2);
    next.after = { ...next.after, evidence: '1'.repeat(64), release: '1'.repeat(40),
      from: next.after.to, to: next.after.to + 1000 };
    const separate = record('design', 3);
    separate.after.cards = separate.before!.cards = 37;
    const bad = record('design', 4);
    bad.after.failed = 1;
    const points = trends([next, bad, separate, first].map(observation));
    expect(points.map(group => group.map(x => x.sample.cards))).toEqual([[35, 35, 35], [37, 37]]);
    expect(points[0].map(x => x.sample.evidence)).toEqual([first.before!.evidence, first.after.evidence, next.after.evidence]);
    expect(points.flat().every(x => x.record !== bad)).toBe(true);
    const entries = [first, next].map(observation);
    const html = renderToStaticMarkup(createElement(ReportHistory, { entries, go, props: props([next]), selected: 2 }));
    expect(html).toContain('同条件趋势');
    expect(html.match(/class="ir-row ir-trend-row"/g)).toHaveLength(3);
  });
  it('无记录时展示完整检查范围，不填充成功样本或管理入口', () => {
    const page = report({});
    expect(page).toContain('尚无已发布证据');
    for (const [name] of Object.values(improvementScopes)) expect(page).toContain(name);
    expect(page).not.toContain('阶段达标');
    expect(page).not.toContain('导入');
    expect(page).toContain('验收报告');
  });

  it('每一种共享场景都能追溯单项证据和计量单位', () => {
    scenarios.forEach(key => {
      const row = record(key);
      const html = detail(row);
      expect(html).toContain(improvementScenarios[key].title);
      expect(html).toContain('导出证据 JSON');
      expect(html).toContain('?revision=2');
      for (const metric of improvementScenarios[key].metrics) expect(html).toContain(improvementMetrics[metric][0]);
    });
  });

  it('同一操作中一项达标不能遮盖另一项变慢，退化用耗时增加比例', () => {
    const row = record('branch');
    row.after.measures.find(m => m.metric === 'chain')!.p95 = 425;
    const html = detail(row);
    expect(html).toContain('有退化');
    expect(html).toContain('耗时增加 25.0%');
    expect(impact(observation(row))).toContain('点击至日志出现 P95 慢了 85 毫秒');
    expect(html).toContain('P50 20 毫秒');
    expect(html).toContain('超 5 秒 0 / 110');
    expect(speedText({ metric: 'build', after: row.after.measures[0] })).toBeUndefined();
    expect(proportion(1, 100000)).toBe('<0.1%');
  });

  it('核验冲突的处理机制与责任边界会跟随证据导出', () => {
    const row = record('conflict');
    row.change = 'conflict';
    const snapshot = exportEvidence(observation(row));
    expect(snapshot.notes).toContain('不能据此判断');
    expect(detail(row)).toContain(snapshot.notes);
    expect(exportEvidence(observation(record('conflict'))).notes).toBeUndefined();
  });

  it('失败来自操作，错误响应按请求数分列，提前停止的批次优先提示', () => {
    const row = record('branchEntry', 4);
    delete row.before;
    Object.assign(row.after, { stopped: true, failed: 3, timedOut: 2, completed: 15, httpErrors: 21,
      measures: [{ metric: 'navigationErrors', n: 20, value: 3 }, { metric: 'httpErrors', n: 20, value: 21 }] });
    const html = detail(row);
    expect(html).toContain('提前停止');
    expect(html).toContain('5 / 20（25.0%）');
    expect(html).toContain('21 个 HTTP 错误响应');
    expect(report(props([record('design'), row]))).toContain('20 次操作中有 5 次失败或超时');
  });

  it('总览分别计数耗时的升降和持平，显示可核对的倍数，失败批次不入对照', () => {
    const fast = record('design', 1);
    const slow = record('release', 2);
    const stable = record('recovery', 3);
    slow.after.measures[0].p95 = 425;
    stable.after.measures[0].p95 = 340;
    const view = report(props([fast, slow, stable]));
    expect(view).toContain('按 P95 耗时变化筛选');
    expect(view).toContain('缩短 1');
    expect(view).toContain('增加 1');
    expect(view).toContain('持平 1');
    expect(view).toContain('优化前耗时为优化后的 2.27 倍');
    expect(view).toContain('耗时增加 25.0%');
    fast.after.failed++;
    const excluded = report(props([fast, slow, stable]));
    expect(excluded).toContain('缩短 0');
    expect(excluded).not.toContain('2.27 倍');
  });

  it('单次冷开与上批超时分别显示，未采集的请求数和计时不会显示为零', () => {
    const row = record('designCold');
    Object.assign(row.before!, { timedOut: 1, completed: 0, measures: [{ metric: 'design', n: 0, over5s: 0 }] });
    Object.assign(row.after, { completed: 1, measures: [{ metric: 'design', n: 1, value: 7500, over5s: 1 }] });
    const html = detail(row);
    expect(html).toContain('前一批 · 超时 1 次');
    expect(html).toContain('单次');
    expect(html).toContain('超 5 秒 1 / 1');
    expect(html).not.toContain('阶段达标');
    const control = record('control');
    delete control.before;
    control.after.httpErrors = null;
    expect(detail(control)).toContain('HTTP 错误响应　未采集');
  });

  it('跨来源的次数仅并列，回放不认定为主站通过', () => {
    const row = record('conflict');
    row.before!.measures[0].value = 120;
    row.after.measures[0].value = 4;
    row.after.source = 'replay';
    const html = detail(row);
    expect(html).toContain('部署记录 120 轮，隔离回放 4 轮');
    expect(html).not.toContain('少 116 轮');
    expect(html).not.toContain('倍');
    expect(html).toContain('需主站复核');
  });

  it('测试条件改变或缺少基线时不给出提速结论', () => {
    const row = record('design');
    row.after.profile = '9'.repeat(64);
    const html = detail(row);
    expect(html).toContain('采集脚本或测试条件不同');
    expect(html).not.toContain('优化前耗时为优化后的');
    delete row.before;
    expect(detail(row)).toContain('缺少对照');
  });


  it('有 HTTP 请求错误时不伪造操作失败，超小比例不抹成零', () => {
    const row = record('design');
    row.after.httpErrors = 5;
    const html = detail(row);
    expect(html).toContain('操作已完成，仍有 HTTP 请求错误');
    expect(html).toContain('5 个 HTTP 错误响应');
    expect(html).not.toContain('优化前耗时为优化后的');
    expect(html).toContain('失败或超时　0 / 110');
    expect(html).not.toContain('阶段达标');
    expect(proportion(99999, 100000)).toBe('>99.9%');
  });

  it('未记录时点、有效样本不足和不同页面负载均不显示通过或倍数', () => {
    const row = record('branch');
    row.after.measures[1].n = 101;
    expect(detail(row)).toContain('有操作缺少部分时点');
    row.after.measures[1].n = 110;
    row.after.cards = 38;
    expect(detail(row)).toContain('页面内容量不同或未确认');
    row.after.cards = 35;
    row.after.measures[1] = { metric: 'openPaint', n: 10, over5s: 0 };
    const html = detail(row);
    expect(html).toContain('小样本观察');
    expect(html).toContain('样本不足');
    expect(html).not.toContain('阶段达标');
    expect(html).not.toContain('优化前耗时为优化后的');
  });

  it('验收汇总独立于管理操作和日常观测，不把未发布面板放进导出', () => {
    const sample = record('design');
    const owner = { ...props([sample]), publish: createElement('button', {}, '发布汇总'), live: createElement('aside', {}, '私有观测面板') };
    expect(report(owner)).toContain('私有观测面板');
    expect(report({ ...owner, initialRevision: sample.revision })).not.toContain('私有观测面板');
    const raw = JSON.stringify(exportReport(summarize(owner.latest), owner.revision, owner.refreshedAt, false));
    expect(raw).not.toContain('私有观测面板');
    expect(raw).not.toContain('发布汇总');
  });

  it('刷新后仍可定位历史失败，未加载的旧记录可继续翻页', () => {
    const older = record('design', 1);
    older.after.stopped = true;
    const latest = record('design', 2);
    const data = props([latest], [latest, older]);
    expect(report({ ...data, initialRevision: 1, issue: '刷新失败' })).toContain('历史观测');
    expect(report({ ...data, initialRevision: 1, issue: '刷新失败' })).toContain('刷新失败');
    expect(report({ ...props([latest]), more: true, initialRevision: 1 })).toContain('加载更早记录');
    const html = renderToStaticMarkup(createElement(ReportHistory, { entries: data.records.map(observation), props: data, go, incidents: true }));
    expect(html).toContain('提前停止');
    expect(html).not.toContain('阶段达标');
  });

  it('缺口包括已覆盖类别内尚未采到的场景，导出保留对应版本和可复算的原始样本', () => {
    const a = record('design', 3);
    const b = record('control', 4);
    delete b.before;
    const summary = summarize([a, b]);
    const checks = renderToStaticMarkup(createElement(ReportChecks, { summary, go, gaps: true }));
    expect(checks).toContain('主控重启后首次打开设计');
    expect(checks).toContain('正式发布');
    const acceptance = renderToStaticMarkup(createElement(ReportAcceptance, { summary, go, revision: 4, refreshedAt: time }));
    expect(acceptance).toContain('只看待处理');
    expect(acceptance).toContain('核对证据 #4');
    const snapshot = JSON.parse(JSON.stringify(exportReport(summary, 4, time, true)));
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0].record).toEqual(b);
    expect(snapshot.entries[0].assessment).toEqual(assessImprovement(b));
    expect(exportEvidence(observation(a)).units).toEqual({ design: 'ms' });
  });
});
