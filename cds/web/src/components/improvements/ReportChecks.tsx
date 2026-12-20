import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import {
  improvementMetrics, improvementScenarios, improvementScopes, improvementSources, type ImprovementScope,
} from '../../../../src/shared/improvements.js';
import {
  exportReport, formatMeasure, impact, reportTitle, scenarios, scopes, type Group, type Summary,
} from './report-model';
import { Caption, ExportButton, GroupStatus, LinkButton, Meter, Pill, Segments, Stamp, type Navigate } from './ReportParts';

function goalText(key: keyof typeof improvementMetrics) {
  const [name, unit, value] = improvementMetrics[key];
  return value === undefined ? name : `${name}${unit === 'ms' ? ' P95' : ''} ≤ ${formatMeasure(key, value)}`;
}

function Checklist({ group, open, focus, go }: { group: Group; open: boolean; focus: boolean; go: Navigate }) {
  const summary = useRef<HTMLElement>(null);
  const [name, description, how] = improvementScopes[group.scope];
  useEffect(() => {
    if (focus && summary.current) {
      summary.current.focus({ preventScroll: true });
      summary.current.scrollIntoView({ block: 'start' });
    }
  }, [focus]);
  return <details className="ir-details" open={open}>
    <summary className="ir-check" ref={summary}>
      <b>{name}</b><span>{description}</span>
      <span>{group.rows.length} / {group.items.length} 个场景有记录</span>
      <GroupStatus group={group} /><ChevronDown aria-hidden />
    </summary>
    <div className="ir-method">
      <h3>怎样采集</h3><p>{how}</p><h3>指标、目标与下一步</h3>
      {group.items.map(key => {
        const spec = improvementScenarios[key];
        const item = group.rows.find(row => row.record.scenario === key);
        return <div key={key} className="ir-method-row">
          <div><b>{spec.title}</b><small>{spec.sources.map(source => improvementSources[source]).join('、')}</small></div>
          <div><p>{spec.metrics.map(goalText).join('、')}</p><p>{spec.next}</p></div>
          {item ? <LinkButton onClick={() => go.evidence(item.record.revision)}>查看证据 #{item.record.revision}</LinkButton> : <b>待采集</b>}
        </div>;
      })}
    </div>
  </details>;
}

export function ReportChecks({ summary, go, initial, gaps }: {
  summary: Summary; go: Navigate; initial?: ImprovementScope; gaps?: boolean;
}) {
  const [kind, setKind] = useState<'all' | 'gap' | 'record'>(gaps ? 'gap' : 'all');
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const pending = summary.groups.filter(group => group.missing.length);
  const filtered = summary.groups.filter(group => {
    if (kind === 'gap' && !group.missing.length || kind === 'record' && !group.rows.length) return false;
    const terms = group.items.flatMap(key => {
      const spec = improvementScenarios[key];
      return [spec.title, spec.next, ...spec.sources.map(source => improvementSources[source]), ...spec.metrics.map(goalText)];
    });
    return [...improvementScopes[group.scope], ...terms].join(' ').toLowerCase().includes(query.trim().toLowerCase());
  });
  return <>
    <section className="ir-panel ir-lead">
      <div><h2>{scopes.length} 类检查中，{summary.empty.length} 类尚无记录</h2>
        <p>共 {scenarios.length} 个场景，{summary.missing.length ? `${summary.missing.length} 个待采集，包括${summary.missing.slice(0, 3).map(key => improvementScenarios[key].title).join('、')}` : '均有记录'}。</p>
      </div>
      <Meter summary={summary} />
    </section>
    <section className="ir-panel ir-standards">
      <div className="ir-head">
        <Segments label="按采集情况筛选" value={kind} select={setKind}
          options={[[ 'all', `全部 ${scopes.length}` ], ['gap', `待采集 ${pending.length}`], ['record', `有记录 ${scopes.length - summary.empty.length}`]]} />
        <label className="cds-project-inventory-search">
          <Search aria-hidden /><input type="search" aria-label="搜索检查项" placeholder="搜索检查项或指标" ref={input}
            value={query} onChange={event => setQuery(event.target.value)} />
        </label>
      </div>
      <div className="ir-check ir-column-head" aria-hidden>
        <span>检查范围</span><span>观察内容</span><span>现有证据</span><span>当前情况</span>
      </div>
      {filtered.map(group => <Checklist key={group.scope} group={group} go={go} focus={group.scope === initial}
        open={group.scope === initial || kind === 'gap' || query.trim().length > 0} />)}
      {!filtered.length && <div className="ir-empty">没有符合条件的检查项。
        <LinkButton onClick={() => { setQuery(''); setKind('all'); input.current?.focus(); }}>清空筛选</LinkButton>
      </div>}
      <Caption>
        <b>怎样判断</b>　同场景、同来源、同脚本与条件，核对不同版本、窗口顺序和操作数。各项前后有效样本均至少 100 次、全部完成时才比较 P95。未标目标的指标只跟踪变化。
        部分场景缺失的类别会同时出现在“有记录”和“待采集”中。
      </Caption>
    </section>
  </>;
}

export function ReportAcceptance({ summary, go, revision, refreshedAt }: {
  summary: Summary; go: Navigate; revision: number; refreshedAt: number;
}) {
  const [filter, setFilter] = useState<'all' | 'pending'>('all');
  const entries = summary.entries.filter(item => filter === 'all' || item.assessment.verdict !== 'target');
  return <>
    <section className="ir-panel ir-lead">
      <div>
        <h3>阶段验收报告</h3>
        <h2>{reportTitle(summary)}</h2>
        <p>已采集 {summary.entries.length} 个场景，其中 {summary.risks.length} 个有失败、中断或退化，{summary.targets.length} 个阶段达标。
          另有 {summary.missing.length} 个场景待采集。</p>
        {!!summary.missing.length && <LinkButton onClick={() => go.standards(undefined, true)}>查看 {summary.missing.length} 项采集缺口</LinkButton>}
      </div>
      <ExportButton file={`acceptance-${revision}${filter === 'pending' ? '-pending' : ''}`}
        getData={() => exportReport(summary, revision, refreshedAt, filter === 'pending')}>导出验收报告 JSON</ExportButton>
    </section>
    <section className="ir-panel">
      <div className="ir-head"><h2>分项结论 <small>{entries.length}</small></h2>
        <Segments label="筛选验收结论" value={filter} select={setFilter} options={[[ 'all', '全部' ], ['pending', '只看待处理']]} />
      </div>
      {entries.map(item => <article className="ir-row ir-conclusion" key={item.record.revision}>
        <div><h3>{item.title}</h3><Pill verdict={item.assessment.verdict} /></div>
        <div><small>判断依据 · <Stamp value={item.record.after.to} short /></small>
          <p>{impact(item)}。{item.assessment.reason !== impact(item) && `${item.assessment.reason}。`}</p></div>
        <div><small>下一步</small><p>{item.next}</p></div>
        <LinkButton onClick={() => go.evidence(item.record.revision)}>核对证据 #{item.record.revision}</LinkButton>
      </article>)}
      {!entries.length && <div className="ir-empty">{summary.entries.length ? '有记录的场景中没有待处理项。' : '尚无已发布的观测记录。'}</div>}
      <Caption>按各场景最新观测判断，待处理包括尚未达到阶段目标的全部记录。导出保留当前筛选结果、检查缺口和原始单位。
        <LinkButton onClick={() => go.history()}>查看历史观测</LinkButton>
      </Caption>
    </section>
  </>;
}
