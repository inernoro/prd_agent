import { memo, useId, useMemo, useState, type ReactElement } from 'react';
import { Activity, Search, X } from 'lucide-react';
import type { HealingLiveIssue, HealingState } from '../../../../src/shared/healing';
import { number, sourcesByKey, statesByKey } from './HealingFlow';
import { GRID_CAPACITY, issueTitle, type LiveWindow } from './healing-live';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
export const hhmmss = (at: number) => clock.format(at);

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
      <span>异常次数</span><strong>{number(total)}</strong><small>峰值 {number(Math.max(...data.events))} 次 / {data.step / 1000} 秒</small>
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

const states: HealingState[] = ['queued', 'diagnosing', 'diagnosed', 'watching', 'needs-human'];
interface PickProps {
  highlight?: string;
  onHighlight: (id?: string) => void;
  onPick: (issue: HealingLiveIssue) => void;
}

/** One keyboard stop for the whole matrix. Arrow keys inspect individual events. */
export function PulseMatrix({ data, onPick, highlight, onHighlight }: PickProps & { data: LiveWindow }) {
  const { cells, total } = data;
  const [index, setIndex] = useState<number>();
  const cols = cells.length > 360 ? 50 : cells.length > 128 ? 30 : 20;
  const rows = cols * .4;
  // Hover moves a single outline and dims the other groups. Keep the thousand
  // individual SVG cells stable until an actual snapshot or filter changes.
  const groups = useMemo(() => {
    const byIssue = new Map<string, ReactElement[]>();
    for (let i = 0; i < cols * rows; i++) {
      const issue = cells[i]?.issue;
      const key = issue?.id ?? '';
      const group = byIssue.get(key) ?? [];
      group.push(<rect key={i} x={(i % cols) * 16 + 1} y={Math.floor(i / cols) * 16 + 1}
        width="13.7" height="13.7" rx="2.5" data-cell={issue ? i : undefined} data-stage={issue?.state}
        opacity={issue ? .8 + Number.parseInt(key.slice(0, 2), 16) / 1275 : 1} />);
      byIssue.set(key, group);
    }
    return [...byIssue];
  }, [cells, cols, rows]);
  const shown = useMemo(() => {
    const tally = new Map<HealingState, number>();
    for (const { issue } of cells) tally.set(issue.state, (tally.get(issue.state) ?? 0) + 1);
    return states.filter(s => tally.has(s)).map(s => [s, tally.get(s)!] as const);
  }, [cells]);
  const selected = index !== undefined ? cells[index] : undefined;
  const active = selected?.issue.id ?? highlight;
  const focus = (i?: number) => {
    setIndex(i);
    onHighlight(i === undefined ? undefined : cells[i]?.issue.id);
  };
  const readIndex = (target: EventTarget) => {
    const attr = target instanceof Element && target.getAttribute('data-cell');
    return attr ? Number(attr) : undefined;
  };
  const description = selected && `${hhmmss(selected.at)} 起 5 秒 · ${issueTitle(selected.issue)} · ${statesByKey[selected.issue.state]}`;
  return <section className="cds-bl-card pulse-matrix" aria-label="异常分布">
    <div className="pulse-section-head">
      <h2>异常分布</h2>
      <span className="pulse-meta">{total > GRID_CAPACITY ? '最近 1,000 次' : '每格 1 次'}</span>
      <div className="pulse-legend">
        {shown.map(([state, n]) => <span key={state} data-stage={state}><i />{statesByKey[state]} <b>{number(n)}</b></span>)}
      </div>
    </div>
    <button type="button" className="pulse-grid" disabled={!cells.length}
      aria-label={description ? description + '，回车查看问题' : '异常方格，方向键选择，回车查看详情'}
      onFocus={event => { if (event.target.matches(':focus-visible')) focus(cells.length - 1); }}
      onBlur={() => focus()} onPointerLeave={() => focus()}
      onPointerMove={event => focus(readIndex(event.target))}
      onKeyDown={event => {
        const delta: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols };
        if (!(event.key in delta)) return;
        event.preventDefault();
        focus(Math.min(cells.length - 1, Math.max(0, (index ?? cells.length - 1) + delta[event.key])));
      }}
      onClick={event => {
        const i = event.detail ? readIndex(event.target) : index ?? cells.length - 1;
        if (i !== undefined && cells[i]) onPick(cells[i].issue);
      }}>
      <svg viewBox={`0 0 ${cols * 16} ${rows * 16}`} preserveAspectRatio="none" aria-hidden="true">
        {groups.map(([id, rects]) => <g key={id} data-muted={!!id && !!active && id !== active}>{rects}</g>)}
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
      <span className="pulse-meta">{bar === undefined ? `每 ${step / 1000} 秒` :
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
  stage?: HealingState;
  setStage: (stage?: HealingState) => void;
  query: string;
  setQuery: (q: string) => void;
}

const IssueRow = memo(function IssueRow({ row, active, onHighlight, onPick }: Omit<PickProps, 'highlight'> & {
  row: HealingLiveIssue; active: boolean;
}) {
  const name = issueTitle(row);
  return <button className="pulse-record" onClick={() => onPick(row)}
    onPointerEnter={() => onHighlight(row.id)} onPointerLeave={() => onHighlight()}
    onFocus={() => onHighlight(row.id)} onBlur={() => onHighlight()} data-active={active}>
    <time>{hhmmss(row.lastSeenAt)}</time><span title={name}>{name}
      <small>{row.branchId || row.projectId || 'CDS 全局'}</small></span>
    <span>{sourcesByKey[row.source]}</span><b>{number(row.count)}</b>
    <span className="pulse-badge" data-stage={row.state}>{statesByKey[row.state]}</span>
  </button>;
});

export function PulseList({ rows, stage, setStage, query, setQuery, onPick, onHighlight, highlight }: ListProps) {
  const shown = rows.filter(row => !stage || row.state === stage);
  return <section className="pulse-bottom" aria-label="问题明细">
    <div className="pulse-list-tools">
      <label className="cds-bl-fill"><Search size={15} />
        <input aria-label="搜索问题" placeholder="搜索问题、分支、ID" value={query} onChange={e => setQuery(e.target.value)} />
        {query && <button aria-label="清空搜索" onClick={() => setQuery('')}><X size={16} /></button>}
      </label>
      <div className="pulse-chips" aria-label="按状态查看明细">
        {[undefined, ...states.filter(s => rows.some(r => r.state === s) || stage === s)].map(s =>
          <button key={s ?? 'all'} aria-pressed={stage === s} onClick={() => setStage(s)}>
            {s ? statesByKey[s] : '全部'} <b>{s ? rows.filter(r => r.state === s).length : rows.length}</b>
          </button>)}
      </div>
    </div>
    <div className="pulse-table cds-bl-card">
      <div className="pulse-record pulse-labels"><span>最近发生</span><span>问题 / 分支</span><span>来源</span><span>累计</span><span>当前状态</span></div>
      {shown.length ? shown.map(row => <IssueRow key={row.id} row={row} active={highlight === row.id}
        onPick={onPick} onHighlight={onHighlight} />)
        : <p className="pulse-empty">{stage || query ? '没有匹配的问题' : '新问题会按最近发生时间出现在这里'}</p>}
    </div>
  </section>;
}
