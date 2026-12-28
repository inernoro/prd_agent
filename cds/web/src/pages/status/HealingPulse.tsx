import { memo, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Activity, Search, X } from 'lucide-react';
import type { HealingCoverage, HealingLiveIssue } from '../../../../src/shared/healing';
import { spacerHeight, usePulseWindow } from './usePulseWindow';
import { number, sourcesByKey, stageLabel, stageNames } from './HealingFlow';
import { displayStage, type DisplayStage, duration, GRID_CAPACITY, issueScope, issueTitle, sameIssueDisplay, type LiveWindow } from './healing-live';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
export const hhmmss = (at: number) => clock.format(at);
const taskStates = { waiting: '等待首轮', running: '执行中', attention: '需关注', failed: '运行失败', success: '已通过' };
const checkTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export function PlatformChecks({ tasks }: { tasks: HealingCoverage['tasks'] }) {
  return <>{[...tasks].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)).map(task =>
    <div className="pulse-check" key={task.name} data-status={task.status}>
      <span>{task.name}</span><small>{task.finishedAt && checkTime.format(task.finishedAt)}</small><b>{taskStates[task.status]}</b>
    </div>)}</>;
}

function MiniChart({ values, bars }: { values: number[]; bars?: boolean }) {
  const id = useId().replaceAll(':', '');
  const max = Math.max(1, ...values);
  const path = values.map((value, i) => `${i ? 'L' : 'M'}${i * 2} ${36 - value / max * 32}`).join(' ');
  return <svg className="pulse-mini" aria-hidden="true" viewBox="0 0 120 40" preserveAspectRatio="none">
    {bars ? values.map((value, i) => i % 2 ? null :
      <rect key={i} x={i * 2} y={36 - Math.max(value, values[i + 1]) / max * 32} width="2.7"
        height={Math.max(1, Math.max(value, values[i + 1]) / max * 32)} rx=".9" fill="currentColor" />)
      : <>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".26" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
        <path d={path + ' L118 40 H0 Z'} fill={`url(#${id})`} />
        <path d={path} stroke="currentColor" strokeWidth="1.6" fill="none" vectorEffect="non-scaling-stroke" />
        <circle cx="118" cy={36 - values[values.length - 1] / max * 32} r="2.6" fill="currentColor" />
      </>}
  </svg>;
}

export const PulseMetrics = memo(function PulseMetrics({ data }: { data: LiveWindow }) {
  const { total, grouped, counts, unique, repeats } = data;
  const n = total - grouped.size;
  return <div className="pulse-metrics">
    <div className="cds-bl-card">
      <span>异常次数</span><strong>{number(total)}</strong><small>峰值 {number(Math.max(...data.events))} 次 / {duration(data.step)}</small>
      <MiniChart values={counts} />
    </div>
    <div className="cds-bl-card">
      <span>归集问题</span><strong>{number(grouped.size)}</strong><small>按问题指纹去重</small>
      <MiniChart values={unique} />
    </div>
    <div className="cds-bl-card">
      <span>合并重复</span><strong>{number(n)}</strong>
      <small>{total ? `重复占比 ${(100 * n / total).toFixed(1)}%` : '暂无异常'}</small>
      <MiniChart values={repeats} bars />
    </div>
  </div>;
});

const states: DisplayStage[] = ['queued', 'diagnosing', 'diagnosed', 'watching', 'needs-human', 'past', 'followed', 'verified'];
interface PickProps {
  highlight?: string;
  onHighlight: (id?: string) => void;
  onPick: (id: string) => void;
}

// Same 13.7 × 13.7, radius 2.5 geometry as the keyboard focus outline.
const square = 'h8.7a2.5 2.5 0 0 1 2.5 2.5v8.7a2.5 2.5 0 0 1-2.5 2.5h-8.7a2.5 2.5 0 0 1-2.5-2.5v-8.7a2.5 2.5 0 0 1 2.5-2.5z';

/** One keyboard stop for the whole matrix. Arrow keys inspect individual events. */
export function PulseMatrix({ data, onPick, highlight, onHighlight }: PickProps & { data: LiveWindow }) {
  const { cells, total } = data;
  const [index, setIndex] = useState<number>();
  const cols = cells.length > 360 ? 50 : cells.length > 128 ? 30 : 20;
  const rows = cols * .4;
  // One path per issue, with one rounded square per occurrence. Rolling the
  // window changes path geometry, never hundreds of DOM nodes or transitions.
  const shapes = useMemo(() => Array.from({ length: cols * rows }, (_, i) =>
    `M${(i % cols) * 16 + 3.5} ${Math.floor(i / cols) * 16 + 1}` + square), [cols, rows]);
  const { groups, shown } = useMemo(() => {
    const byIssue = new Map<string, { state?: DisplayStage; path: string; count: number }>();
    const tally = new Map<DisplayStage, number>();
    for (let i = 0; i < shapes.length; i++) {
      const issue = cells[i]?.issue;
      const id = issue?.id ?? '';
      let group = byIssue.get(id);
      if (!group) {
        group = { state: issue && displayStage(issue), path: '', count: 0 };
        byIssue.set(id, group);
      }
      group.path += shapes[i];
      group.count++;
      if (group.state) tally.set(group.state, (tally.get(group.state) ?? 0) + 1);
    }
    const shown = states.filter(s => tally.has(s)).map(s => [s, tally.get(s)!] as const);
    return { groups: [...byIssue], shown };
  }, [cells, shapes]);
  const selected = index !== undefined ? cells[index] : undefined;
  const active = selected?.issue.id ?? highlight;
  // The same pointer position can describe a new issue after the window rolls.
  useEffect(() => {
    if (index !== undefined) onHighlight(selected?.issue.id);
  }, [index, selected?.issue.id, onHighlight]);
  const focus = (i?: number) => {
    if (i === index) return;
    setIndex(i);
    onHighlight(i === undefined ? undefined : cells[i]?.issue.id);
  };
  const readIndex = (event: MouseEvent<HTMLButtonElement>) => {
    // Let the SVG do the hit test, including rounded corners and the gaps.
    if (!(event.target instanceof SVGPathElement) || !event.target.hasAttribute('data-stage')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    return Math.floor((event.clientY - rect.top) * rows / rect.height) * cols
      + Math.floor((event.clientX - rect.left) * cols / rect.width);
  };
  const description = selected && `${hhmmss(selected.at)} 起 ${duration(data.slot)} · ${issueTitle(selected.issue)} · ${stageLabel(selected.issue)}`;
  return <section className="cds-bl-card pulse-matrix" aria-label="异常分布">
    <div className="pulse-section-head">
      <h2>异常分布</h2>
      <span className="pulse-meta">{total > GRID_CAPACITY ? '最近 1,000 次' : '每格 1 次'}</span>
      <div className="pulse-legend">
        {shown.map(([state, n]) => <span key={state} data-stage={state}><i />{stageNames[state]} <b>{number(n)} 次</b></span>)}
      </div>
    </div>
    <button type="button" className="pulse-grid" disabled={!cells.length}
      aria-label={description ? description + '，回车查看问题' : '异常方格，方向键选择，回车查看详情'}
      onFocus={event => { if (event.target.matches(':focus-visible')) focus(cells.length - 1); }}
      onBlur={() => focus()} onPointerLeave={() => focus()}
      onPointerMove={event => focus(readIndex(event))}
      onKeyDown={event => {
        const delta: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols };
        if (!(event.key in delta)) return;
        event.preventDefault();
        focus(Math.min(cells.length - 1, Math.max(0, (index ?? cells.length - 1) + delta[event.key])));
      }}
      onClick={event => {
        const i = event.detail ? readIndex(event) : index ?? cells.length - 1;
        if (i !== undefined && cells[i]) onPick(cells[i].issue.id);
      }}>
      <svg viewBox={`0 0 ${cols * 16} ${rows * 16}`} preserveAspectRatio="none" aria-hidden="true">
        {groups.map(([id, group]) => <path key={id} d={group.path} data-stage={group.state}
          data-cells={id ? group.count : undefined} data-muted={!!id && !!active && id !== active}
          opacity={id ? .8 + Number.parseInt(id.slice(0, 2), 16) / 1275 : 1} />)}
        {index !== undefined && selected && <rect data-focus="true" pointerEvents="none" rx="2.5"
          x={(index % cols) * 16 + 1} y={Math.floor(index / cols) * 16 + 1} width="13.7" height="13.7" />}
      </svg>
      {description && <span className="pulse-tip" data-upper={index! >= cells.length / 2}>{description}</span>}
      {!cells.length && <span className="pulse-quiet"><Activity size={20} />这段时间未记录到异常</span>}
    </button>
  </section>;
}

export const PulseTrend = memo(function PulseTrend({ data }: { data: LiveWindow }) {
  const { events, start, step } = data;
  const max = Math.max(...events, 2);
  const unit = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / unit) * unit;
  const [bar, setBar] = useState<number>();
  return <section className="cds-bl-card pulse-trend" aria-label="异常趋势">
    <div className="pulse-section-head"><h2>异常趋势</h2>
      <span className="pulse-meta">{bar === undefined ? `每 ${duration(step)}` :
        `${hhmmss(start + bar * step)} · ${number(events[bar])} 次`}</span>
    </div>
    <div className="pulse-plot">
      <div className="pulse-axis">{[top, top / 2, 0].map(value => <span key={value}>{number(value)}</span>)}</div>
      <div className="pulse-bars" onPointerLeave={() => setBar(undefined)}>
        {events.map((value, i) => <div key={i} title={`${hhmmss(start + i * step)} · ${number(value)} 次`}
          onPointerEnter={() => setBar(i)}><i style={{ height: value / top * 100 + '%' }} /></div>)}
      </div>
      <div className="pulse-ticks">{[0, 12, 24, 36, 48].map(i =>
        <span key={i}>{hhmmss(start + i * step).slice(0, 5)}</span>)}</div>
    </div>
  </section>;
});

interface ListProps extends PickProps {
  rows: HealingLiveIssue[];
  checks?: HealingCoverage['tasks'];
  stage?: DisplayStage;
  setStage: (stage?: DisplayStage) => void;
  query: string;
  setQuery: (q: string) => void;
}

const IssueRow = memo(function IssueRow({ row, active, onHighlight, onPick, spacer }: Omit<PickProps, 'highlight'> & {
  row: HealingLiveIssue; active: boolean; spacer?: number;
}) {
  const name = issueTitle(row);
  return <button className="pulse-record" style={spacer ? { height: spacer } : undefined}
    aria-label={spacer ? `${hhmmss(row.lastSeenAt)} ${name} ${issueScope(row)} ${sourcesByKey[row.source]} ${number(row.count)} ${stageLabel(row)}` : undefined}
    onClick={() => onPick(row.id)}
    onPointerEnter={() => onHighlight(row.id)} onPointerLeave={() => onHighlight()}
    onFocus={() => onHighlight(row.id)} onBlur={() => onHighlight()} data-active={active}>
    {!spacer && <>
      <time>{hhmmss(row.lastSeenAt)}</time><span title={name}>{name}
        <small>{issueScope(row)}</small></span>
      <span>{sourcesByKey[row.source]}</span><b>{number(row.count)}</b>
      <span className="pulse-badge" data-stage={displayStage(row)}>{stageLabel(row)}</span>
    </>}
  </button>;
}, (a, b) => a.onHighlight === b.onHighlight && a.onPick === b.onPick
  && a.spacer === b.spacer && a.active === b.active && sameIssueDisplay(a.row, b.row));

export function PulseList({ rows, checks, stage, setStage, query, setQuery, onPick, onHighlight, highlight }: ListProps) {
  const shown = rows.filter(row => !stage || displayStage(row) === stage);
  const ref = useRef<HTMLElement>(null);
  const [area] = usePulseWindow(ref, '.pulse-table', !!shown.length);
  return <section ref={ref} className="pulse-bottom" aria-label="问题明细">
    <div className="pulse-list-tools">
      <label className="cds-bl-fill"><Search size={15} />
        <input aria-label="搜索问题" placeholder="搜索问题、分支、ID" value={query} onChange={e => setQuery(e.target.value)} />
        {query && <button aria-label="清空搜索" onClick={() => setQuery('')}><X size={16} /></button>}
      </label>
      <div className="pulse-chips" aria-label="按状态查看明细">
        {[undefined, ...states.filter(s => rows.some(r => displayStage(r) === s) || stage === s)].map(s =>
          <button key={s ?? 'all'} aria-pressed={stage === s} onClick={() => setStage(s)}>
            {s ? stageNames[s] : '全部'} <b>{s ? rows.filter(r => displayStage(r) === s).length : rows.length}</b>
          </button>)}
      </div>
    </div>
    {checks?.length && !stage && !query && !rows.length ? <div className="pulse-table cds-bl-card pulse-task-table">
      <div className="pulse-check pulse-labels"><span>平台巡检</span><span>上次完成</span><span>当前状态</span></div>
      <PlatformChecks tasks={checks} />
    </div> : <div className="pulse-table cds-bl-card">
      <div className="pulse-record pulse-labels"><span>最近发生</span><span>问题 / 分支</span><span>来源</span><span>累计</span><span>当前状态</span></div>
      {shown.length ? shown.map((row, i) => <IssueRow key={row.id} spacer={spacerHeight(area, i)} row={row} active={highlight === row.id}
        onPick={onPick} onHighlight={onHighlight} />)
        : <p className="pulse-empty">{stage || query ? '没有匹配的问题' : '新问题会按最近发生时间出现在这里'}</p>}
    </div>}
  </section>;
}
