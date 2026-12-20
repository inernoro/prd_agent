import {
  assessImprovement, attempts, improvementChanges, improvementMetrics, improvementScenarios, improvementScopes,
  improvementSources, improvementVerdicts, type ImprovementAssessment, type ImprovementComparison, type ImprovementMeasure,
  type ImprovementMetric, type ImprovementRecord, type ImprovementSample, type ImprovementScenario,
  type ImprovementScope, type ImprovementVerdict,
} from '../../../../src/shared/improvements.js';

export type Tone = 'bad' | 'warn' | 'ok' | 'neutral';
export type TimeUnit = 'ms' | 's';

/** Identifies the loaded document, including an old tab after a rollout. */
export function pageBuild(): string | null {
  if (typeof window === 'undefined') return null;
  const build = (window as { __CDS_EVIDENCE_BUILD__?: unknown }).__CDS_EVIDENCE_BUILD__;
  return typeof build === 'string' && /^[a-f0-9]{40}$/.test(build) ? build : null;
}

/** Compare full identifiers, never their display prefixes. A replay is always a separate experiment. */
export function versionLabel(sample: ImprovementSample, build = pageBuild()) {
  if (sample.source === 'replay') return '隔离回放';
  if (!sample.release) return '证据版本未确认';
  if (!build) return '本页版本未确认';
  return sample.release === build ? '与本页同版' : '与本页版本不同';
}

const rank: Record<ImprovementVerdict, number> = {
  stopped: 0, failed: 1, regressed: 2, verify: 3, missing: 4, observed: 5,
  unchanged: 6, improved: 7, target: 8,
};

export function tone(verdict: ImprovementVerdict): Tone {
  if (verdict === 'target') return 'ok';
  if (verdict === 'stopped' || verdict === 'failed' || verdict === 'regressed') return 'bad';
  return verdict === 'improved' || verdict === 'unchanged' ? 'neutral' : 'warn';
}

export interface Observation {
  record: ImprovementRecord;
  assessment: ImprovementAssessment;
  title: string;
  scope: ImprovementScope;
  next: string;
}

export function observation(record: ImprovementRecord): Observation {
  const { title, scope, next } = improvementScenarios[record.scenario];
  return { record, title, scope, next, assessment: assessImprovement(record) };
}

export const scopes = Object.keys(improvementScopes) as ImprovementScope[];
export const scenarios = Object.keys(improvementScenarios) as ImprovementScenario[];

export function failures(sample: ImprovementSample) {
  return sample.failed + sample.timedOut;
}

export function interrupted({ record, assessment }: Observation) {
  return assessment.verdict === 'failed' || [record.before, record.after].some(sample =>
    sample && (sample.stopped || failures(sample) || sample.httpErrors || attempts(sample) !== sample.completed));
}

/** Failures outrank faster timings. Never use the publication order as the observation order. */
export function summarize(latest: ImprovementRecord[]) {
  const entries = latest.map(observation).sort((a, b) =>
    rank[a.assessment.verdict] - rank[b.assessment.verdict]
    || Number(b.scope === 'reliability') - Number(a.scope === 'reliability')
    || failures(b.record.after) / attempts(b.record.after) - failures(a.record.after) / attempts(a.record.after)
    || b.record.after.to - a.record.after.to || b.record.revision - a.record.revision);
  const groups = scopes.map(scope => {
    const rows = entries.filter(item => item.scope === scope);
    const items = scenarios.filter(key => improvementScenarios[key].scope === scope);
    const missing = items.filter(key => !rows.some(item => item.record.scenario === key));
    return { scope, rows, items, missing };
  });
  const missing = groups.flatMap(group => group.missing);
  const empty = groups.filter(group => !group.rows.length);
  const risks = entries.filter(item => tone(item.assessment.verdict) === 'bad');
  const targets = entries.filter(item => item.assessment.verdict === 'target');
  return { entries, groups, missing, empty, risks, targets };
}

export type Summary = ReturnType<typeof summarize>;
export type Group = Summary['groups'][number];

/** Repeated baselines are common. Do not plot them multiple times or pool
 * unrelated groups. Only eligible, completed percentiles share a scale. */
export function trends(rows: Observation[]) {
  type Point = { record: ImprovementRecord; sample: ImprovementSample; baseline: boolean };
  const groups = new Map<string, Map<string, Point>>();
  for (const { record, assessment } of rows) {
    if (!assessment.comparable || !record.before) continue;
    const current = record.after;
    const group = JSON.stringify([record.scenario, current.source, current.script, current.profile, current.cards, current.completed]);
    let points = groups.get(group);
    if (!points) groups.set(group, points = new Map());
    for (const baseline of [false, true]) {
      const sample = baseline ? record.before : current;
      const existing = points.get(sample.evidence);
      if (!existing || (existing.baseline && !baseline)) points.set(sample.evidence, { record, sample, baseline });
    }
  }
  return [...groups.values()].map(items => [...items.values()].sort((a, b) => a.sample.to - b.sample.to))
    .sort((a, b) => b[b.length - 1].sample.to - a[a.length - 1].sample.to);
}

const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const seconds = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 });
export function number(value: number, unit: TimeUnit = 'ms'): string {
  if (value > 0 && value < .001) return unit === 's' ? '<0.000001' : '<0.001';
  return unit === 's' ? seconds.format(value / 1000) : numbers.format(value);
}

export function formatMeasure(metric: ImprovementMetric, value?: number, time: TimeUnit = 'ms') {
  if (value === undefined) return '未采集';
  const unit = improvementMetrics[metric][1];
  if (unit === 'ms') return `${number(value, time)} ${time === 's' ? '秒' : '毫秒'}`;
  if (unit === 'KiB') return `${number(value)} KiB`;
  return unit === '%' ? `${number(value)}%` : `${number(value)} ${unit}`;
}

export function proportion(n: number, total: number) {
  if (!total) return '无样本';
  const percent = n / total * 100;
  if (n && percent < .1) return '<0.1%';
  if (n < total && percent > 99.9) return '>99.9%';
  return `${percent.toFixed(1)}%`;
}

/** Only the shared assessment can supply a speed factor. */
export function speedText({ speed }: ImprovementComparison): string | undefined {
  if (speed === undefined || !Number.isFinite(speed) || speed <= 0) return;
  if (speed === 1) return 'P95 持平';
  if (speed > 1) return speed < 1.005 ? '耗时略有缩短' : `优化前耗时为优化后的 ${speed.toFixed(2)} 倍`;
  const extra = (1 / speed - 1) * 100;
  if (!Number.isFinite(extra)) return;
  return extra < .1 ? '耗时增加不足 0.1%' : `耗时增加 ${extra.toFixed(1)}%`;
}

export function changeText(row: ImprovementComparison, time: TimeUnit = 'ms') {
  if (row.delta === undefined) return '仅观察';
  if (!row.delta) return '持平';
  if (improvementMetrics[row.metric][1] === '%') {
    return `${row.delta > 0 ? '上升' : '下降'} ${number(Math.abs(row.delta))} 个百分点`;
  }
  if (improvementMetrics[row.metric][1] === 'KiB') {
    return `${row.delta > 0 ? '增加' : '减少'} ${formatMeasure(row.metric, Math.abs(row.delta))}`;
  }
  return `${row.delta > 0 ? '慢' : '快'}了 ${formatMeasure(row.metric, Math.abs(row.delta), time)}`;
}

export function reading(m: ImprovementMeasure, time: TimeUnit = 'ms') {
  if (!m.n) return '未采集';
  if (m.p95 === undefined && m.value === undefined) return '样本不足';
  return formatMeasure(m.metric, m.p95 ?? m.value, time);
}

export function sampleLabel(sample: ImprovementSample) {
  return `${improvementSources[sample.source]} · ${number(attempts(sample))} 次`;
}

export function failureText(sample: ImprovementSample) {
  const count = failures(sample);
  return `${number(attempts(sample))} 次操作中 ${number(count)} 次失败或超时（${proportion(count, attempts(sample))}）`;
}

/** Navigation failures are a subset of operation failures. HTTP failures count requests. */
export function failureBreakdown(sample: ImprovementSample) {
  const navigation = sample.measures.find(m => m.metric === 'navigationErrors')?.value;
  return [
    sample.failed ? `失败 ${number(sample.failed)} 次` : '',
    sample.timedOut ? `超时 ${number(sample.timedOut)} 次` : '',
    navigation ? `其中导航失败 ${number(navigation)} 次` : '',
    sample.stopped ? '本批提前停止' : '',
    sample.httpErrors ? `另计 ${number(sample.httpErrors)} 个 HTTP 错误响应` : '',
  ].filter(Boolean).join('，');
}

export function sourceLabels({ before, after }: ImprovementRecord) {
  const same = before?.source === after.source;
  return {
    first: same || !before ? '优化前' : improvementSources[before.source],
    second: !before ? '本批' : same ? '优化后' : improvementSources[after.source],
  };
}

// Display the most consequential change first, including when a different step met its target.
export function byImpact(rows: ImprovementComparison[]) {
  return [...rows].sort((a, b) => (b.delta ?? 0) - (a.delta ?? 0));
}

export function impact({ assessment, record }: Observation, time: TimeUnit = 'ms') {
  const { before, after, scenario } = record;
  if (scenario === 'conflict') {
    if (assessment.verdict === 'failed') return assessment.reason;
    const rounds = assessment.rows.find(m => m.metric === 'rounds');
    const labels = sourceLabels(record);
    if (rounds?.after.n) return [
      rounds.before?.n && `${labels.first} ${reading(rounds.before)}`,
      `${labels.second} ${reading(rounds.after)}`,
    ].filter(Boolean).join('，');
  }
  if (failures(after)) return failureText(after);
  if (after.stopped) return `采集 ${number(attempts(after))} 次后提前停止`;
  if (before && (before.stopped || failures(before))) {
    const issue = failures(before) ? failureText(before) : '提前停止';
    return `前一批${issue}，本批完成 ${number(after.completed)} / ${number(attempts(after))} 次`;
  }
  if (after.httpErrors && assessment.verdict !== 'regressed') return `${number(after.httpErrors)} 个 HTTP 错误响应`;
  const changed = byImpact(assessment.rows).filter(m => m.delta);
  const lead = changed[0];
  if (lead) return `${improvementMetrics[lead.metric][0]} P95 ${changeText(lead, time)}`;
  const first = assessment.rows.find(m => m.after.n && (m.after.p95 !== undefined || m.after.value !== undefined));
  if (first) {
    const stat = first.after.p95 !== undefined ? 'P95' : improvementMetrics[first.metric][1] === 'ms' ? '单次' : '';
    return `${improvementMetrics[first.metric][0]} ${stat} ${reading(first.after, time)}`;
  }
  return assessment.reason;
}

export function reportTitle({ entries, risks, missing, targets }: Summary) {
  if (!entries.length) return '尚无已发布证据，暂不能判断优化效果';
  if (risks.length) return `${risks.length} 个场景的观测出现失败、中断或退化`;
  if (missing.length) return `还有 ${missing.length} 个场景待采集`;
  if (targets.length !== entries.length) return `还有 ${entries.length - targets.length} 个场景待处理`;
  return '已有记录均达到阶段目标';
}

export function exportReport(summary: Summary, revision: number, refreshedAt: number, pendingOnly: boolean) {
  const rows = summary.entries.filter(item => !pendingOnly || item.assessment.verdict !== 'target');
  return {
    schema: 1, revision, refreshedAt, pendingOnly, timeUnit: 'ms', title: reportTitle(summary),
    counts: { measured: summary.entries.length, adverse: summary.risks.length, target: summary.targets.length, missing: summary.missing.length },
    scopes: summary.groups.map(({ scope, items, missing }) => ({ scope, label: improvementScopes[scope][0], items, missing })),
    entries: rows.map(exportEvidence),
  };
}

/** Describe the mechanism separately from the observations. Explanations contain no project data. */
export function changeNotes({ scenario, change }: ImprovementRecord): string | undefined {
  if (change === 'conflict' && (scenario === 'conflict' || scenario === 'verdict')) {
    return '原先版本和平台冲突会跟随通用计时器反复核验。现在记录冲突服务、候选镜像和构建回执，优先复查该服务。相同回执仍指向相同冲突时结束等待。新回执可提前唤醒。不能据此判断最初是哪一方给出了错误镜像。';
  }
  if (change === 'feedback' && (scenario === 'branch' || scenario === 'constrained')) {
    return '点击后先显示操作反馈，同时开始读取分支和加载抽屉。详情可用取数据返回与界面就绪中较晚的时间。还需查看日志出现时间。';
  }
  if (change === 'batching' && (scenario === 'designCold' || scenario === 'library')) {
    return '主控重启后首次读取设计库摘要时，按批读取并复用索引。复测需同时核对文档数量和读取批次。';
  }
  if (change === 'opening' && scenario === 'design') {
    return '列表先读首屏所需摘要，打开单个稿件时再读详情。首卡出现后仍可能有图片和后台请求在加载。';
  }
  if (change === 'logs' && scenario === 'branch') {
    return '首个系统日志请求迟迟没有响应头时，前台最多自动重读一次。比较时同时查看超时次数和日志行是否真正出现。';
  }
}

export function exportEvidence({ record, assessment, title, next }: Observation) {
  const units = Object.fromEntries(assessment.rows.map(row => [row.metric, improvementMetrics[row.metric][1]]));
  return { record, assessment, title, change: improvementChanges[record.change], notes: changeNotes(record),
    verdict: improvementVerdicts[assessment.verdict], next, units, timestampUnit: 'ms' };
}
