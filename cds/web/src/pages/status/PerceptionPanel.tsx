import { useEffect, useState, type CSSProperties } from 'react';
import { ArrowUpRight, Check, ChevronRight, ClipboardList, Radio, UserRoundCheck } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { PerceptionCase, PerceptionState, PerceptionView } from '../../../../src/shared/perception-duty';
import type { UptimeSummary, UptimeTargetSummary } from '@/lib/monitorCenter';
import { PerceptionDuty, usePerception } from './PerceptionDuty';
import { BuildFollowup } from './BuildFollowup';
import './perception-panel.css';

const levels: Record<PerceptionState, string> = {
  warn: '预告', failed: '异常', check: '待核查', verifying: '恢复待确认', gap: '采集缺口',
};
const reviews = { tested: '本地验证通过，待线上复核', investigated: '已核查，持续观察', incomplete: '已核查，待补证据' };
const work = { business: '排查业务', monitor: '排查监控', verify: '复核现场' };
const clock = (t: number) => new Date(t).toLocaleString('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const time = (t: number) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false });
const project = (c: PerceptionCase) => c.projectId === 'prd-agent' ? 'MAP' : c.projectId === 'cds-self-monitor' ? 'CDS' : c.projectId;

const planLabels = { missing: '未见计划', disabled: '已停用', unsubscribed: '未订阅', overdue: '回填逾期', current: '按时回填' };

export function InspectionCoverageButton({ source }: { source: PerceptionView }) {
  const plans = source.inspectionCoverage;
  if (!plans?.length) return null;
  const current = plans.filter(p => p.state === 'current').length;
  const disabled = plans.filter(p => p.state === 'disabled').length;
  return <Dialog>
    <DialogTrigger asChild>
      <button type="button" className="pc-inspect" aria-label="查看巡检覆盖">
        <ClipboardList size={16} />{disabled ? <>巡检覆盖 <b>{disabled} 项停用</b></> :
          <>巡检按时回填 <b>{current} / {plans.length}</b></>}<ChevronRight size={14} />
      </button>
    </DialogTrigger>
    <DialogContent className="pc-plans">
      <DialogTitle>MAP 巡检覆盖</DialogTitle>
      <DialogDescription>每 48 小时核对一次。这里显示最近一次回填，停用计划的历史失败不会触发新告警。</DialogDescription>
      {plans.map(p => <section key={p.kind}>
        <header><h3>{p.kind === 'core' ? '核心业务' : '在用模型'}</h3><span>{planLabels[p.state]}</span></header>
        {p.state === 'missing' ? <p>本次台账未返回对应计划，请核对巡检来源。</p> : <>
          <p>上次完成于 {p.completedAt ? clock(p.completedAt) : '未知时间'}</p>
          <dl>{[['通过', p.checked - p.failed - p.unknown], ['失败', p.failed], ['未知', p.unknown], ['跳过', p.skipped]]
            .map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>
          {p.readbackSkipped && <p>上次跳过文学创作、保存与回读，缺少整条链路的验证。</p>}
          {p.kind === 'models' && <p>路由探针只核对模型是否可选，实际生成结果需按任务核验。</p>}
          {p.noticeFailed && <p className="pc-notice">上次通知失败，未确认送达。</p>}
        </>}
      </section>)}
    </DialogContent>
  </Dialog>;
}

interface Props {
  summary: UptimeSummary;
  targets: UptimeTargetSummary[];
  now: number;
  onOpen(id: string): void;
}

export function visiblePerceptionCases({ summary, targets, now }: Omit<Props, 'onOpen'>): PerceptionCase[] {
  const view = summary.perception;
  if (!view || view.isolated || now >= view.expiresAt) return [];
  const production = targets.filter(t => t.environment === 'production' && t.overviewIncluded);
  return view.cases.filter(c => c.environment === 'production' && production.some(t => t.projectId === c.projectId)
    && c.targetIds.every(id => production.some(t => t.projectId === c.projectId && t.id === id)));
}

/** One branch per recorded fact. Motion runs once when the evidence changes, never on a timer. */
function Evidence({ item }: { item: PerceptionCase }) {
  if (item.state === 'check' && item.bursts?.length && item.unmatched !== undefined) {
    const prior = item.bursts.length > 7 ? item.bursts.slice(0, -6) : [];
    const bars = item.bursts.slice(prior.length).map(b => ({
      name: new Date(b.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }),
      hint: clock(b.at), count: b.count,
    }));
    if (prior.length) bars.unshift({
      name: '前' + prior.length + '次', hint: '较早的交接合计', count: prior.reduce((total, b) => total + b.count, 0),
    });
    bars.push({ name: '未匹配', hint: '未匹配到已确认的交接', count: item.unmatched });
    const max = Math.max(...bars.map(b => b.count));
    return <figure className="pc-bursts">
      <figcaption>每次交接期间的失败数<span>按交接开始时间分组</span></figcaption>
      <ol>{bars.map(({ name, hint, count }, i) => <li key={hint + i} title={hint + ' · ' + count + ' 次'}
        style={{ '--pc-share': count / max * 100 + '%', '--pc-delay': i * 75 + 'ms' } as CSSProperties}>
        <span>{name}</span><div><i /></div><b>{count}</b>
      </li>)}</ol>
    </figure>;
  }
  if (!item.facts.length) return null;
  return <div className="pc-relation" key={item.observedAt}>
    <dl>{item.facts.map(f => <div key={f.label}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>
    <svg aria-hidden="true" viewBox="0 0 240 150" preserveAspectRatio="none">
      {item.facts.map((f, i) => {
        const y = (i + .5) * 150 / item.facts.length;
        const d = 'M 4 ' + y + ' C 105 ' + y + ' 115 75 236 75';
        return <g key={f.label}>
          <path d={d} /><path d={d} className="pc-path" pathLength="1" style={{ animationDelay: i * 130 + 'ms' }} />
          <circle cx="4" cy={y} r="3.2" />
        </g>;
      })}
    </svg>
    <div className="pc-result"><span><Radio size={24} strokeWidth={1.6} /></span>{levels[item.state]}</div>
  </div>;
}

function DecisionTrail({ item }: { item: PerceptionCase }) {
  const trail = item.trail;
  if (!trail) return null;
  const steps = [
    { name: trail.firstState === 'warn' ? '首次预告' : '首次研判', at: item.openedAt },
    { name: '接手', at: trail.takenAt },
    { name: trail.reviewedAt && !item.review ? '上次核查' : '登记核查', at: trail.reviewedAt },
  ];
  return <ol className="pc-trail" aria-label="处理经过">
    {steps.map(({ name, at }, index) => <li key={name} data-done={!!at}
      title={at ? clock(at) + (index === 0 ? ' · ' + trail.firstEvidence : '') : '等待' + name}>
      <i aria-hidden="true" />{name}<b>{at ? time(at) : '等待中'}</b>
    </li>)}
  </ol>;
}

function DetectionLead({ item, verification = false, deployment = false }: { item: PerceptionCase; verification?: boolean; deployment?: boolean }) {
  const crossed = item.trail?.firstFailureAt;
  const blocked = item.trail?.firstBlockedAt;
  const milestone = blocked ?? crossed;
  if (!milestone) return null;
  const seconds = Math.round((milestone - item.openedAt) / 1000);
  const lead = seconds < 1 ? '不足 1 秒' : [
    seconds >= 3600 && Math.floor(seconds / 3600) + ' 小时',
    seconds >= 60 && Math.floor(seconds / 60) % 60 + ' 分',
    seconds % 60 + ' 秒',
  ].filter(Boolean).join(' ');
  return <div className="pc-lead">
    <span>比{blocked ? '首条部署拦截' : verification ? '核验监控首次报红' : deployment ? '部署监控首次报红' : '首次触线采样'}早 <b>{lead}</b></span>
    <span>
      {crossed && <time dateTime={new Date(crossed).toISOString()} title={clock(crossed)}>{verification || deployment ? '报红' : '触线'} {time(crossed)}</time>}
      {crossed && blocked && '　·　'}
      {blocked && <time dateTime={new Date(blocked).toISOString()} title={clock(blocked)}>拦截 {time(blocked)}</time>}
    </span>
  </div>;
}

/** Show the monitor's actual time buckets. Missing readings break the line. */
function DiskHistory({ target, item }: { target: UptimeTargetSummary; item: PerceptionCase }) {
  const fallback = <><Evidence item={item} /><DetectionLead item={item} /></>;
  const buckets = target.buckets;
  const limit = Number(target.healthCheck?.value);
  const start = buckets[0]?.from, end = buckets.at(-1)?.to;
  if (!item.facts.length || !start || !end || start >= end || !Number.isFinite(limit) || limit <= 0 || limit > 100) return fallback;
  const samples = buckets.map(b => {
    const m = b.measurement;
    return m?.name === 'host.disk-used-percent' && m.unit === 'percent' && m.op === 'lt'
      && Number(m.expected) === limit && typeof m.actual === 'number' && m.actual >= 0 && m.actual <= 100
      ? { at: (b.from + b.to) / 2, value: m.actual } : null;
  });
  const points = samples.filter((v): v is NonNullable<typeof v> => !!v);
  if (points.length < 2) return fallback;
  const first = points[0], last = points[points.length - 1];
  const low = Math.min(limit - 3, ...points.map(p => p.value)) - 2;
  const high = Math.max(limit, ...points.map(p => p.value)) + 2;
  const x = (t: number) => 12 + (t - start) / (end - start) * 441;
  const y = (v: number) => 123 - (v - low) / (high - low) * 110;
  const format = (ms: number) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const reading = (v: number) => Number(v.toFixed(1)) + '%';
  const crossed = item.trail?.firstFailureAt;
  const warning = item.trail?.firstState === 'warn' && item.openedAt >= start && item.openedAt <= end
    ? x(item.openedAt) : null;
  const line = samples.map((p, i) => p ? (samples[i - 1] ? 'L' : 'M') + x(p.at) + ' ' + y(p.value) : '').join(' ');
  return <figure className="pc-pressure" aria-label={'磁盘时段均值从 ' + reading(first.value) + ' 到 ' + reading(last.value)}>
    <figcaption><span>磁盘占用 · 近 {Math.round((end - start) / 3600000)} 小时均值走势</span>
      <strong>单次采样冻结线 {limit}%</strong></figcaption>
    <svg viewBox="0 0 516 146" aria-hidden="true">
      <path className="pc-limit" d={'M 12 ' + y(limit) + ' H 476'} />
      {warning !== null && <g className="pc-warning">
        <title>{clock(item.openedAt)} · {item.trail?.firstEvidence}</title>
        <path d={'M ' + warning + ' 17 V 126'} />
        <text x={warning} y="12" textAnchor={warning < 60 ? 'start' : 'end'}>首次预告</text>
      </g>}
      <path className="pc-trend" d={line} pathLength="1" />
      {points.map(p => <circle key={p.at} className="pc-sample" cx={x(p.at)} cy={y(p.value)} r={1.4}>
        <title>{format(p.at)} · {reading(p.value)}</title>
      </circle>)}
      <circle className="pc-point" cx={x(last.at)} cy={y(last.value)} r={4.5} />
      {crossed && crossed >= start && crossed <= end && <g className="pc-crossing">
        <path d={'M ' + x(crossed) + ' ' + y(limit) + ' V 128'} />
        <circle cx={x(crossed)} cy={y(limit)} r={4} />
      </g>}
      <text x={x(first.at)} y={y(first.value) < 45 ? y(first.value) + 21 : y(first.value) - 10}>{reading(first.value)}</text>
      <text x={x(last.at) + 6} y={y(last.value) + (y(last.value) < 68 ? 21 : -10)}>{reading(last.value)}</text>
      <text className="pc-axis" x="12" y="143">{format(start)}</text>
      <text className="pc-axis" x="238" y="143" textAnchor="middle">{format((start + end) / 2)}</text>
      <text className="pc-axis" x="465" y="143" textAnchor="end">{format(end)}</text>
    </svg>
    <DetectionLead item={item} />
  </figure>;
}

export function PerceptionPanel({ summary, targets, now, onOpen }: Props) {
  const [id, select] = useState<string | undefined>(() => {
    const linked = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('perception');
    if (!linked || summary.perception?.literary?.lanes.some(x => x.last?.id === linked)) return;
    return summary.perception?.cases.find(c => c.id === linked)?.id;
  });
  // A read-only operator also needs to see a handoff without waiting for the 30 s overview refresh.
  const { view, reload, issue: connection } = usePerception(Boolean(id && summary.perception), summary.perception);
  const issue = connection ?? summary.perceptionIssue ?? (view && now >= view.expiresAt ? '感知结果已过期，请检查感知进程。' : '');
  const cases = visiblePerceptionCases({ summary: { ...summary, perception: view }, targets, now });
  const selected = cases.find(c => c.id === id);
  // 值班人正在核查的事件消失或过期时结束本次查看，不能自动切换到另一项或恢复后自行弹出。
  useEffect(() => { if (id && !selected) select(undefined); }, [id, selected]);
  if (!targets.some(t => t.environment === 'production')) return null;
  if (issue && !cases.length) return <div className="pc-strip pc-issue" role="status"><Radio size={16} />{issue}</div>;
  const lead = cases[0];
  if (!lead || !view) return null;
  const target = selected && targets.find(t => selected.targetIds.includes(t.id));
  return <Dialog open={!!selected} onOpenChange={value => select(value ? lead.id : undefined)}>
    <DialogTrigger asChild>
      <button className="pc-strip" data-level={lead.state} aria-label="查看感知系统研判">
        <span className="pc-label"><Radio size={17} />感知{levels[lead.state]}</span>
        <strong>{lead.title}</strong><span className="pc-abstract">{lead.evidence}</span>
        <span className="pc-more">查看 {cases.length} 项研判<ChevronRight size={15} /></span>
      </button>
    </DialogTrigger>
    {selected && <DialogContent frame className="pc-modal" style={{ width: '71rem', maxWidth: 'calc(100vw - 1rem)' }}>
      <header className="pc-header">
        <DialogTitle className="pc-name"><Radio size={20} />感知系统</DialogTitle>
        <DialogDescription>正式环境<span> · </span>更新于 {clock(view.generatedAt)}</DialogDescription>
      </header>
      <div className="pc-body">
        <nav aria-label="未结事项" className="pc-list">
          {cases.map(c => <button key={c.id} data-level={c.state} onClick={() => select(c.id)} aria-pressed={selected.id === c.id}>
            <span><i />{levels[c.state]}<small>{project(c)}</small></span>
            <strong>{c.title}</strong>
          </button>)}
        </nav>
        <select className="pc-choices" aria-label="选择研判" value={selected.id} onChange={event => select(event.target.value)}>
          {cases.map(c => <option key={c.id} value={c.id}>{project(c)} · {levels[c.state]} · {c.title}</option>)}
        </select>
        <article className="pc-detail" key={selected.id} data-level={selected.state}>
          <div className="pc-meta">{project(selected)}<span>·</span>
            {selected.state === 'gap' ? '暂无有效观测' : selected.sampledAt && selected.recheckedAt
              ? <>原采样 {clock(selected.sampledAt)}<span>·</span>复核 {clock(selected.recheckedAt)}</>
              : selected.observedAt ? '观测于 ' + clock(selected.observedAt) : '暂无新观测'}</div>
          <h2>{selected.title}</h2>
          <p className="pc-proof">{selected.evidence}</p>
          {target?.healthCheck?.componentId === 'host.disk-used-percent'
            ? <DiskHistory target={target} item={selected} /> : <Evidence item={selected} />}
          {target?.healthCheck?.componentId === 'deploy.artifact-verification-stalled'
            && <DetectionLead item={selected} verification />}
          {target?.healthCheck?.componentId === 'deploy.stuck' && <DetectionLead item={selected} deployment />}
          {target && <BuildFollowup target={target} view={view} now={now} />}
          <DecisionTrail item={selected} />
          <div className="pc-next">
            <h3>{selected.taken ? <UserRoundCheck size={17} /> : <Radio size={16} />}
              {selected.review ? reviews[selected.review] : selected.trail?.reviewedAt ? '风险有变化，需重新核查' : selected.taken ? '已接手' : '待接手'}{!selected.review && selected.work ? ' · ' + work[selected.work] : ''}</h3>
            <p>{selected.action}</p>
            <PerceptionDuty item={selected} enabled={summary.perception?.canRespond && view.canRespond} reload={reload} />
          </div>
          <footer>
            <span className="pc-id" title={'首次发现于 ' + clock(selected.openedAt)}>
              {selected.taken ? <Check size={14} /> : null}事件 {selected.id}
            </span>
            {target && <button onClick={() => { select(undefined); onOpen(target.id); }}>查看原监控项<ArrowUpRight size={15} /></button>}
          </footer>
        </article>
      </div>
    </DialogContent>}
  </Dialog>;
}
