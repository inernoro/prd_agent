import { useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { improvementChanges, improvementMetrics, improvementScenarios } from '../../../../src/shared/improvements.js';
import { formatMeasure, impact, interrupted, sampleLabel, scenarios, trends, type Observation } from './report-model';
import { Caption, Pill, Segments, Stamp, type Navigate } from './ReportParts';
import type { ImprovementReportProps } from './ImprovementReport';

export function MoreRecords({ more, loadingMore, loadMore }: Pick<ImprovementReportProps, 'more' | 'loadingMore' | 'loadMore'>) {
  return more ? <button type="button" className="ir-button" disabled={loadingMore} aria-busy={loadingMore} onClick={loadMore}>
    {loadingMore ? '正在读取更早记录…' : '加载更早记录'}
  </button> : null;
}

function HistoryTrend({ entries, go }: { entries: Observation[]; go: Navigate }) {
  const [metric, setMetric] = useState('');
  const groups = trends(entries);
  if (!groups.length) return <Caption>当前筛选范围内没有同条件的完整 P95 对照。下方保留已有观测。</Caption>;
  const options = groups[0][0].sample.measures.filter(row => row.p95 !== undefined);
  const key = options.find(row => row.metric === metric)?.metric ?? options[0].metric;
  return <section className="ir-history-trend" aria-label="同条件趋势">
    <div className="ir-between">
      <h3>同条件趋势 · P95</h3>
      <select aria-label="趋势指标" value={key} onChange={e => setMetric(e.target.value)}>
        {options.map(({ metric: id }) => <option key={id} value={id}>{improvementMetrics[id][0]}</option>)}
      </select>
    </div>
    <small>按观测结束时间排列。仅显示已加载的可比记录，重复引用的基线只计一次。各组独立刻度。</small>
    {groups.map(points => {
      const first = points[0].sample;
      const bars = points.flatMap(point => {
        const value = point.sample.measures.find(m => m.metric === key)?.p95;
        return value === undefined ? [] : [{ ...point, value }];
      });
      const max = bars.reduce((peak, row) => Math.max(peak, row.value), 1);
      return <div key={first.script + first.profile + first.evidence + first.cards}>
        <h3>{sampleLabel(first)} {first.cards !== null && ' · ' + first.cards + ' 张卡片'} · 条件 {first.profile.slice(0, 8)}</h3>
        {bars.slice(-12).map(({ record, sample, baseline, value }) =>
          <button type="button" key={sample.evidence} className="ir-row ir-trend-row" onClick={() => go.evidence(record.revision)}>
            <span><Stamp value={sample.to} /><small> · {sample.release?.slice(0, 10)}</small></span>
            <span>{baseline ? '基线' : improvementChanges[record.change]} · #{record.revision}</span>
            <span className="ir-bar" aria-hidden><i style={{ width: value / max * 100 + '%' }} /></span>
            <b>{formatMeasure(key, value)}</b>
          </button>)}
        {bars.length > 12 && <small>显示最近 12 个观测点，共 {bars.length} 个。</small>}
      </div>;
    })}
  </section>;
}

export function ReportHistory({ props, go, entries, selected, incidents, scope, onFilter }: {
  props: ImprovementReportProps; go: Navigate; entries: Observation[]; selected?: number; incidents?: boolean;
  scope?: string; onFilter?: (scope: string, incidents: boolean) => void;
}) {
  const selectedEntry = entries.find(item => item.record.revision === selected);
  const [scenario, setScenario] = useState<string>(scope ?? selectedEntry?.record.scenario ?? '');
  const [filter, setFilter] = useState<'all' | 'incidents'>(incidents ? 'incidents' : 'all');
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!active.current) return;
    active.current.focus({ preventScroll: true });
    active.current.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  const rows = entries.filter(item => (!scenario || item.record.scenario === scenario) && (filter === 'all' || interrupted(item)));
  return <section className="ir-panel">
    <div className="ir-head">
      <h2>观测记录 <small>已加载 {entries.length} / {props.revision}</small></h2>
      <div className="ir-actions">
        <select aria-label="按场景筛选历史" value={scenario} onChange={event => {
          setScenario(event.target.value);
          onFilter?.(event.target.value, filter === 'incidents');
        }}>
          <option value="">全部场景</option>
          {scenarios.map(key => <option key={key} value={key}>{improvementScenarios[key].title}</option>)}
        </select>
        <Segments value={filter} label="按异常筛选历史" select={value => {
          setFilter(value);
          onFilter?.(scenario, value === 'incidents');
        }} options={[[ 'all', '全部' ], ['incidents', '失败与中断']]} />
      </div>
    </div>
    {scenario && filter === 'all' && <HistoryTrend key={scenario} entries={rows} go={go} />}
    <Caption>按汇总发布时间排列。前后任一批有失败、未完成操作、HTTP 错误或提前停止时，均可在“失败与中断”中查看。</Caption>
    {rows.map(item => {
      const { record } = item;
      const current = selected === record.revision;
      return <button key={record.revision} type="button" className="ir-row ir-history-row" aria-current={current || undefined}
        ref={current ? active : undefined} onClick={() => go.evidence(record.revision)}>
        <span><b>#{record.revision} · {item.title}</b><small>{improvementChanges[record.change]} · {sampleLabel(record.after)}</small></span>
        <span><span>观测至 <Stamp value={record.after.to} /></span><small>发布于 <Stamp value={record.publishedAt} /></small></span>
        <span>{impact(item)}<small>{record.before?.release?.slice(0, 10)}{record.before?.release && ' → '}{record.after.release?.slice(0, 10) ?? '版本未确认'}</small></span>
        <Pill verdict={item.assessment.verdict} /><ChevronRight aria-hidden />
      </button>;
    })}
    {!rows.length && <div className="ir-empty">
      {props.more ? '已加载的记录中没有匹配项，可继续查看更早批次。' : '没有符合条件的已发布记录。'}
    </div>}
    <div className="ir-between ir-foot"><small role="status">当前显示 {rows.length} 条{props.more ? '，还有更早批次' : ''}</small>
      <MoreRecords {...props} />
    </div>
  </section>;
}
