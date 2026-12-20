import { useState } from 'react';
import { ArrowRight, ChevronDown, ExternalLink } from 'lucide-react';
import {
  attempts, improvementChanges, improvementMetrics, improvementSources, improvementVerdicts, isTotalMetric,
  type ImprovementComparison, type ImprovementMeasure, type ImprovementRecord, type ImprovementSample,
} from '../../../../src/shared/improvements.js';
import {
  changeNotes, changeText, exportEvidence, failureBreakdown, failures, formatMeasure, impact, number,
  proportion, reading, sampleLabel, sourceLabels, speedText, tone, versionLabel, type Observation, type Summary, type TimeUnit,
} from './report-model';
import { Caption, ExportButton, LinkButton, Marker, ObservationStamp, PageBuildNote, Pill, Stamp, type Navigate } from './ReportParts';

function Measurement({ data, time }: { data?: ImprovementMeasure; time: TimeUnit }) {
  if (!data) return <small>缺少对照</small>;
  return <small>
    n = {number(data.n)}{data.p50 !== undefined && <> · P50 {formatMeasure(data.metric, data.p50, time)}</>}
    {data.over5s !== undefined && data.n > 0 && <> · 超 5 秒 {number(data.over5s)} / {number(data.n)}</>}
  </small>;
}

function Comparison({ row, record, time }: { row: ImprovementComparison; record: ImprovementRecord; time: TimeUnit }) {
  const [name] = improvementMetrics[row.metric];
  const { before, after, delta, goal } = row;
  const hasP95 = before?.p95 !== undefined || after.p95 !== undefined;
  const count = isTotalMetric(row.metric);
  const labels = sourceLabels(record);
  const max = Math.max(1, goal ?? 0, before?.p95 ?? before?.value ?? 0, after.p95 ?? after.value ?? 0);
  const comparableCount = count && before?.n === 1 && after.n === 1 && before.value !== undefined
    && after.value !== undefined && record.before?.source === record.after.source
    && record.before.profile === record.after.profile && record.before.script === record.after.script
    && record.before.cards === record.after.cards && !record.before.stopped && !record.after.stopped
    && record.before.to <= record.after.from;
  const difference = comparableCount ? after.value! - before!.value! : undefined;
  const ratio = speedText(row);
  return <section className="ir-chart">
    <div className="ir-between">
      <h3>{name}{hasP95 ? ' · P95' : count ? '' : after.n === 1 ? ' · 单次' : ''}</h3>
      {delta !== undefined && <b className={delta > 0 ? 'ir-bad' : delta < 0 ? 'ir-ok' : ''}>{changeText(row, time)}</b>}
      {difference !== undefined && <b>{difference ? `${difference > 0 ? '多' : '少'} ${formatMeasure(row.metric, Math.abs(difference))}` : '次数相同'}</b>}
    </div>
    {[before, after].map((data, i) => {
      const value = data?.p95 ?? data?.value;
      return <div key={i} className="ir-chart-row">
        <span>{i === 0 ? labels.first : labels.second}</span>
        <span aria-hidden className="ir-bar">
          {value !== undefined && <i style={{ width: `${value / max * 100}%` }} />}
          {goal !== undefined && goal > 0 && <em style={{ left: `${goal / max * 100}%` }} />}
        </span>
        <strong>{!data ? '无对照' : <>{hasP95 && data.value !== undefined && '单次 '}{reading(data, time)}</>}</strong>
        <Measurement data={data} time={time} />
      </div>;
    })}
    <div className="ir-between ir-chart-footer">
      {goal !== undefined && <span>{count ? '目标' : 'P95 目标'} ≤ {formatMeasure(row.metric, goal, time)}</span>}
      {ratio && <span>{ratio}</span>}
    </div>
  </section>;
}

function Assessment({ item, go }: { item: Observation; go: Navigate }) {
  const { assessment, title, record: { before, after, scenario } } = item;
  const { verdict, reason } = assessment;
  const missing = assessment.rows.filter(row => !row.after.n).map(row => improvementMetrics[row.metric][0]);
  const issues = failureBreakdown(after);
  const risk = failures(after) || after.stopped || after.httpErrors;
  return <section className="ir-panel ir-judgment">
    <div className="ir-head"><h2>本批验收判断</h2><LinkButton onClick={go.acceptance}>验收报告</LinkButton></div>
    <div className="ir-judge-list">
      <div className="ir-judge"><Marker color={tone(verdict)} />
        <div><h3>{improvementVerdicts[verdict]}</h3><p>{reason}。</p></div>
      </div>
      <div className="ir-judge"><Marker color={risk ? 'warn' : 'neutral'} />
        <div><h3>本批完成 {number(after.completed)} / {number(attempts(after))} 次</h3>
          {issues && <p>{issues}。</p>}
          {!!missing.length && <p>{missing.join('、')}未采到有效样本。</p>}
          {scenario === 'conflict' && <p>核验冲突时可能按预期拒绝部署。需分别核对误启动和旧服务是否被替换。</p>}
          {scenario === 'verdict' && <p>这里只计时到浏览器收到失败结果。请在镜像版本冲突的证据中另行核对旧服务是否保留。</p>}
          {before && (before.stopped || failures(before) > 0 || !!before.httpErrors) && <p>前一批 · {failureBreakdown(before)}。</p>}
        </div>
      </div>
      <div className="ir-judge"><Marker color={assessment.comparable ? 'neutral' : 'warn'} />
        <div><h3>{assessment.comparable ? '同条件 P95 对照' : '仅展示已有观察'}</h3>
          <p>{before && <>优化前 · {sampleLabel(before)}<br /></>}{before ? '优化后' : '本批'} · {sampleLabel(after)}</p>
          {after.source === 'replay' && <p>隔离回放单列，仍需主站复核。</p>}
          {scenario === 'control' && <p>本批测量主控更新。正式发布另行验收。</p>}
          <LinkButton onClick={() => go.standards(item.scope)}>查看{title}标准</LinkButton>
        </div>
      </div>
    </div>
    <div className="ir-next"><h3><ArrowRight aria-hidden />下一步</h3><p>{item.next}</p></div>
  </section>;
}

function Sample({ sample, label }: { sample: ImprovementSample; label: string }) {
  const counts = [
    ['操作数', attempts(sample)], ['完成', sample.completed], ['失败', sample.failed], ['超时', sample.timedOut],
    ['放弃', sample.abandoned], ['隐藏', sample.hidden], ['缺少开始', sample.missingStart], ['未结', sample.pending],
  ] as const;
  return <div className="ir-sample">
    <h3>{label} · {improvementSources[sample.source]} {sample.stopped && <span className="ir-bad">提前停止</span>}</h3>
    <p><Stamp value={sample.from} /> 至 <Stamp value={sample.to} /></p>
    <p>版本　<code>{sample.release ?? '未确认单一版本'}</code>
      {sample.release && sample.source !== 'replay' && <> · {versionLabel(sample)}</>}</p>
    <p>卡片数　{sample.cards === null ? '未记录或不适用' : `${number(sample.cards)} 张`}</p>
    <dl className="ir-counts">
      {counts.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{number(value)}</dd></div>)}
    </dl>
    <p>失败或超时　{number(failures(sample))} / {number(attempts(sample))}（{proportion(failures(sample), attempts(sample))}）</p>
    <p>HTTP 错误响应　{sample.httpErrors === null ? '未采集' : `${number(sample.httpErrors)} 个`}</p>
    {sample.source === 'daily' && <p>日常访问按操作和访问编号配对。未单列的超时可能计入失败或未结。只统计就绪样本的耗时，不与受控浏览器换算倍数。</p>}
  </div>;
}

function Hashes({ sample, label }: { sample: ImprovementSample; label: string }) {
  return <div className="ir-hashes"><h3>{label}</h3>
    <p>原始记录 <code>{sample.evidence}</code></p><p>采集脚本 <code>{sample.script}</code></p>
    <p>测试条件 <code>{sample.profile}</code></p>
  </div>;
}

function EvidenceSource({ item, go }: { item: Observation; go: Navigate }) {
  const { record: { before, after, digest, revision, publishedAt } } = item;
  const current = before ? '优化后' : '本批';
  return <section className="ir-panel ir-source">
    <div className="ir-head"><h2>证据来源 <small>#{revision}</small></h2>
      <div className="ir-actions">
        <LinkButton onClick={() => go.history(revision)}>查看对应历史</LinkButton>
        <a className="ir-link" href={`?revision=${revision}`} target="_blank" rel="noopener noreferrer">证据直达链接<ExternalLink aria-hidden /></a>
        <ExportButton file={`evidence-${revision}`} getData={() => exportEvidence(item)}>导出证据 JSON</ExportButton>
      </div>
    </div>
    <div className="ir-samples">
      {before && <Sample sample={before} label="优化前" />}
      <Sample sample={after} label={current} />
    </div>
    <Caption>
      <p>汇总发布于 <Stamp value={publishedAt} />。观测窗口包含起点，不包含终点。HTTP 错误按请求统计，单次操作可能收到多个错误响应。</p>
      {before && <p>采集脚本{before.script === after.script ? '相同' : '不同'}，测试条件摘要{before.profile === after.profile ? '相同' : '不同'}。</p>}
    </Caption>
    <details className="ir-details">
      <summary>原始记录、脚本、条件与回执摘要 · SHA-256<ChevronDown aria-hidden /></summary>
      <div className="ir-samples">
        {before && <Hashes sample={before} label="优化前" />}
        <Hashes sample={after} label={current} />
      </div>
      <Caption><p>回执 <code>{digest}</code></p>摘要仅供追溯，不能证明原始文件已经核验。</Caption>
    </details>
  </section>;
}

export function ReportEvidence({ item, summary, go }: { item: Observation; summary: Summary; go: Navigate }) {
  const [time, setTime] = useState<TimeUnit>('ms');
  const { record, assessment } = item;
  const isLatest = summary.entries.some(e => e.record.revision === record.revision);
  const timed = assessment.rows.some(row => improvementMetrics[row.metric][1] === 'ms');
  const notes = changeNotes(record);
  return <>
    <PageBuildNote />
    <div className="ir-between ir-selector">
      <label>对照项目
        <select value={record.revision} onChange={event => go.evidence(Number(event.target.value))}>
          {!isLatest && <option value={record.revision}>历史 · {item.title} #{record.revision}</option>}
          {summary.entries.map(entry => <option key={entry.record.revision} value={entry.record.revision}>
            {entry.title} · {versionLabel(entry.record.after)} · {improvementVerdicts[entry.assessment.verdict]}
          </option>)}
        </select>
      </label>
      <small>{isLatest ? '本场景最近一次已发布观测' : '历史观测'} · #{record.revision}</small>
    </div>
    <div className="ir-layout">
      <section className="ir-panel ir-evidence">
        <div className="ir-between">
          <div className="ir-actions"><b>{item.title}</b><Pill verdict={assessment.verdict} /></div>
          {timed && <div role="group" className="ir-segments" aria-label="切换计时单位">
            {(['ms', 's'] as const).map(value => <button key={value} type="button" aria-pressed={value === time}
              onClick={() => setTime(value)}>{value === 'ms' ? '毫秒' : '秒'}</button>)}
          </div>}
        </div>
        <ObservationStamp sample={record.after} />
        <h2>{impact(item, time)}</h2>
        <p>{improvementChanges[record.change]} · {assessment.reason}。</p>
        {notes && <Caption>{notes}</Caption>}
        {assessment.rows.map(row => <Comparison key={row.metric} row={row} record={record} time={time} />)}
        <small>n 为对应指标的样本数。{timed && 'P50 是中位数，P95 是约 95% 样本所需时间的上限。'}导出保留原始单位。</small>
      </section>
      <Assessment item={item} go={go} />
    </div>
    <EvidenceSource item={item} go={go} />
  </>;
}
