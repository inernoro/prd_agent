import { useState } from 'react';
import { ChevronRight, TrendingDown, TrendingUp } from 'lucide-react';
import {
  attempts, improvementMetrics, improvementScopes,
} from '../../../../src/shared/improvements.js';
import {
  failureBreakdown, failures, impact, number, pageBuild, proportion, reportTitle, scopes, speedText, tone, versionLabel,
  type Observation, type Summary,
} from './report-model';
import { Caption, GroupStatus, LinkButton, Marker, Meter, ObservationStamp, PageBuildNote, Pill, ScopeIcon, Segments, Stamp, type Navigate } from './ReportParts';

function Priority({ summary, go }: { summary: Summary; go: Navigate }) {
  // Give a matching browser observation priority over an older failure or a replay.
  // Every verdict remains in the list and in the exported report.
  const build = pageBuild();
  const lead = summary.risks.find(({ record: { after } }) => build && after.release === build
    && (after.source === 'chromium' || after.source === 'daily'))
    ?? summary.risks.find(item => item.record.after.source !== 'replay') ?? summary.entries[0];
  if (!lead) return <section className="ir-panel ir-lead">
    <div><h2>{reportTitle(summary)}</h2><p>查看每个场景的采集办法。发布第一批汇总后，就能在这里核对样本和结果。</p></div>
    <LinkButton onClick={() => go.standards()}>查看检查标准</LinkButton>
  </section>;
  const sample = lead.record.after;
  const hasFailures = failures(sample) > 0 && lead.record.scenario !== 'conflict';
  const other = hasFailures && sample.release && summary.entries.find(({ scope, record: { scenario, after } }) =>
    after !== sample && scope === lead.scope && scenario !== 'conflict' && after.source === sample.source
    && sample.release === after.release && after.from === sample.from && after.to === sample.to);
  const rows = other ? [lead, other] : hasFailures ? [lead] : [];
  const replay = sample.source === 'replay';
  const same = !replay && !!build && build === sample.release;
  const color = same ? tone(lead.assessment.verdict) : 'neutral';
  const main = impact(lead);
  const explanation = hasFailures ? failureBreakdown(sample) : main === lead.assessment.reason ? '' : lead.assessment.reason;
  return <section className="ir-panel ir-priority" data-tone={color} aria-label="优先关注">
    <div className="ir-focus">
      <Marker color={color} />
      <div>
        <ObservationStamp sample={sample} />
        <h2>{replay ? '回放结果' : same ? '同版观测' : '历史观测'} · {lead.title} · {hasFailures
          ? `${number(attempts(sample))} 次操作中有 ${number(failures(sample))} 次失败或超时`
          : main}</h2>
        <p>{explanation && `${explanation}。`}{lead.next}</p>
      </div>
    </div>
    {!!rows.length && <div className="ir-failures">
      {rows.map(({ record: { after, revision }, title }) => {
        const count = failures(after), total = attempts(after);
        return <button type="button" key={revision} className="ir-failure" onClick={() => go.evidence(revision)}
          aria-label={`${title}，失败或超时 ${count} / ${total}，查看证据`}>
          <span>{title}</span><span className="ir-track" aria-hidden><i style={{ width: `${count / total * 100}%` }} /></span>
          <span>{number(count)} / {number(total)}</span><b className={count ? 'ir-bad' : ''}>{proportion(count, total)}</b>
        </button>;
      })}
    </div>}
    <button type="button" className="ir-button" onClick={() => go.evidence(lead.record.revision)}>
      {hasFailures ? '查看失败记录' : '查看证据'}<ChevronRight aria-hidden />
    </button>
  </section>;
}

function Coverage({ summary, go }: { summary: Summary; go: Navigate }) {
  const { groups, empty, missing } = summary;
  return <section className="ir-panel ir-coverage">
    <div className="ir-head"><h2>检查范围</h2><LinkButton onClick={() => go.standards()}>全部标准</LinkButton></div>
    <div className="ir-coverage-info">
      <div className="ir-between">
        <span><b>{scopes.length - empty.length} / {scopes.length}</b> 类有记录</span>
        <span>{missing.length ? `${missing.length} 个场景待采集` : '各场景都有记录'}</span>
      </div>
      <Meter summary={summary} />
    </div>
    {groups.map(group => {
      const [name, help] = improvementScopes[group.scope];
      return <button key={group.scope} type="button" className="ir-row ir-scope" onClick={() => go.standards(group.scope)}>
        <b>{name}</b><small>{help}</small><GroupStatus group={group} /><ChevronRight aria-hidden />
      </button>;
    })}
    <div className="ir-between ir-foot">
      <small>有记录不代表已达标</small>
      {!!missing.length && <LinkButton onClick={() => go.standards(undefined, true)}>查看 {missing.length} 项缺口</LinkButton>}
    </div>
  </section>;
}

function Operations({ summary, go }: { summary: Summary; go: Navigate }) {
  const [filter, setFilter] = useState<'all' | 'bad' | 'pending' | 'target'>('all');
  const [all, setAll] = useState(false);
  const visible = summary.entries.filter(({ assessment: { verdict } }) =>
    filter === 'all' || (filter === 'pending' ? verdict !== 'target' : filter === 'bad' ? tone(verdict) === 'bad' : verdict === 'target'));
  return <section className="ir-panel ir-operations">
    <div className="ir-head">
      <h2>优化项目 <small>{summary.entries.length}</small></h2>
      <Segments label="按项目结果筛选" value={filter} select={value => { setFilter(value); setAll(false); }}
        options={[[ 'all', '全部' ], ['bad', '失败或退化'], ['pending', '待处理'], ['target', '阶段达标']]} />
    </div>
    <div className="ir-row ir-operation ir-column-head" aria-hidden>
      <span>场景、版本与观测时间</span><span>关键变化与下一步</span><span>批次结论</span>
    </div>
    {(all ? visible : visible.slice(0, 4)).map(item => {
      const { record, assessment, scope, title } = item;
      return <button key={record.revision} type="button" className="ir-row ir-operation" onClick={() => go.evidence(record.revision)}>
        <span className="ir-cell"><ScopeIcon scope={scope} /><span>
          <b>{title}</b><ObservationStamp sample={record.after} />
        </span></span>
        <span className="ir-copy">
          <b className={`ir-${tone(assessment.verdict)}`}>{impact(item)}</b>
          <small>{assessment.comparable || assessment.reason === impact(item) || record.change === 'incident' ? item.next : assessment.reason}</small>
        </span>
        <Pill verdict={assessment.verdict} /><ChevronRight aria-hidden />
      </button>;
    })}
    {!visible.length && <div className="ir-empty">没有符合条件的项目。<LinkButton onClick={() => setFilter('all')}>显示全部</LinkButton></div>}
    {visible.length > 4 && <button type="button" className="ir-expand" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? '收起' : `展开其余 ${visible.length - 4} 个项目`}
    </button>}
  </section>;
}

function Timings({ entries, go }: { entries: Observation[]; go: Navigate }) {
  const [all, setAll] = useState(false);
  const [filter, setFilter] = useState<'any' | 'faster' | 'slower' | 'same'>('any');
  const pairs = entries.flatMap(item => item.assessment.rows.flatMap(row => {
    if (improvementMetrics[row.metric][1] !== 'ms' || row.delta === undefined || row.before?.p95 === undefined || row.after.p95 === undefined) return [];
    return [{ item, row, delta: row.delta, first: row.before.p95, second: row.after.p95 }];
  })).sort((a, b) => b.delta - a.delta);
  const faster = pairs.filter(pair => pair.delta < 0).reverse();
  const slower = pairs.filter(pair => pair.delta > 0);
  const same = pairs.filter(pair => pair.delta === 0);
  const groups = { any: pairs, faster, slower, same };
  const visible = groups[filter];
  const shown = all ? visible : visible.slice(0, 4);
  const maximum = Math.max(1, ...shown.flatMap(({ first, second }) => [first, second]));
  return <section className="ir-panel">
    <div className="ir-head"><h2>耗时对照 <small>P95 · 毫秒</small></h2>
      {!!pairs.length && <div className="ir-legend"><span>优化前</span><span>优化后</span></div>}
    </div>
    {!pairs.length ? <Caption>暂无可比较的完整耗时样本。打开单项证据可查看缺失条件和已采集的数值。</Caption> : <>
      <div className="ir-timing-filter">
        <Segments label="按 P95 耗时变化筛选" value={filter} select={value => { setFilter(value); setAll(false); }}
          options={[
            ['any', `共 ${pairs.length} 项`], ['faster', `缩短 ${faster.length}`],
            ['slower', `增加 ${slower.length}`], ['same', `持平 ${same.length}`],
          ]} />
      </div>
      {!visible.length ? <div className="ir-empty" role="status">本次没有符合条件的计时项。</div> :
        <div className="ir-row ir-timing ir-column-head" aria-hidden>
          <span>操作</span><span>0 至 {number(maximum)} 毫秒</span><span>优化前</span><span>优化后</span><span>变化</span>
        </div>}
      {shown.map(({ item, row, delta, first, second }) => {
        const { record, title } = item;
        const name = improvementMetrics[row.metric][0];
        const label = title === name ? name : `${title} · ${name}`;
        const change = delta ? speedText(row) : undefined;
        return <button type="button" className="ir-row ir-timing" key={`${record.revision}-${row.metric}`}
          aria-label={`${label}，${versionLabel(record.after)}，优化前 ${number(first)} 毫秒，优化后 ${number(second)} 毫秒，${change ? change + '，' : ''}查看证据`}
          onClick={() => go.evidence(record.revision)}>
          <span>{label}<small>{versionLabel(record.after)} · <Stamp value={record.after.to} short /></small>
            {change && <small className={delta > 0 ? 'ir-bad' : 'ir-ok'}>{change}</small>}
          </span>
          <span className="ir-pair" aria-hidden>
            <i style={{ width: `${first / maximum * 100}%` }} /><i style={{ width: `${second / maximum * 100}%` }} />
          </span>
          <span>{number(first)}</span><b>{number(second)}</b>
          <span className={delta > 0 ? 'ir-bad' : delta < 0 ? 'ir-ok' : ''}>
            {delta > 0 ? <TrendingUp aria-hidden /> : delta < 0 ? <TrendingDown aria-hidden /> : null}
            {delta ? `${delta > 0 ? '慢' : '快'} ${number(Math.abs(delta))}` : '持平'}
          </span><ChevronRight aria-hidden />
        </button>;
      })}
      {visible.length > 4 && <button type="button" className="ir-expand" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? '收起' : `展开其余 ${visible.length - 4} 项耗时`}
      </button>}
      <Caption>约 95% 的有效样本在 P95 时间内完成。每项仅比较同条件的前后批次，分别至少 100 次。点击查看样本和版本。</Caption>
    </>}
  </section>;
}

export function ReportOverview({ summary, go, past }: { summary: Summary; go: Navigate; past?: Observation }) {
  return <>
    {!!summary.entries.length && <PageBuildNote />}
    <Priority summary={summary} go={go} />
    {past && <div className="ir-between ir-history-note">
      <span>早前批次另有异常 · {past.title} · {versionLabel(past.record.after)} · <Stamp value={past.record.after.to} /></span>
      {past.assessment.verdict === 'regressed'
        ? <LinkButton onClick={() => go.evidence(past.record.revision)}>回看退化记录 #{past.record.revision}</LinkButton>
        : <LinkButton onClick={() => go.history(undefined, true)}>回看失败与中断</LinkButton>}
    </div>}
    <div className="ir-layout">
      <div className="ir-stack">
        {summary.entries.length ? <><Operations summary={summary} go={go} /><Timings entries={summary.entries} go={go} /></> :
          <section className="ir-panel ir-start">
            <h2>从一次操作开始</h2>
            <p>先固定入口、数据量和缓存条件，记录基线。改动后，用相同的办法测量新版本。失败和中断也单独保留。</p>
            <p>从检查范围中选择场景，展开即可查看采集条件和阶段目标。</p>
          </section>}
      </div>
      <Coverage summary={summary} go={go} />
    </div>
  </>;
}
