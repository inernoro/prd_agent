import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CircleAlert, ExternalLink, X } from 'lucide-react';
import type { PlanningBoard } from '../../../../src/shared/engineering-planning';
import { planProgress, stepIsLate } from './planning-progress';
import type { PlanningSelection } from './PlanningViews';
import { parseStrikethroughSegments, shortId, stripStrikethroughSyntax } from './planning-ui';
import {
  type Cause, type Lane, type Relation, type TimeItem, day, days, keyOf, monthDay, neighbours, stalledPull, timelineCauses, timelineItems, timelineRange, timelineRelations,
} from './planning-timeline-model';

const laneNames: Record<Lane, string> = { decision: '决策', debt: '债务', plan: '落地' };
const lanes: Lane[] = ['decision', 'debt', 'plan'];
const toneNames = { neutral: '进行中', warn: '待定或高息', bad: '逾期', ok: '已完成', muted: '已结束或延期' };
export const timelineRanges = [[8, '近 8 周'], [12, '近 12 周'], [26, '近半年']] as const;
const ROW = 36;

export function FormattedTitle({ title }: { title: string }) {
  const segments = parseStrikethroughSegments(title);
  if (segments.length === 1 && !segments[0].struck) return <>{segments[0].text}</>;
  return <>{segments.map((segment, index) => (
    segment.struck
      ? <del key={index} className="pt-del">{segment.text}</del>
      : <Fragment key={index}>{segment.text}</Fragment>
  ))}</>;
}

function useNarrow() {
  const query = '(max-width: 44.9375rem)';
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => { const list = window.matchMedia(query); const on = () => setNarrow(list.matches); list.addEventListener('change', on); return () => list.removeEventListener('change', on); }, []);
  return narrow;
}

export function useTimelineModel(board: PlanningBoard | undefined) {
  return useMemo(() => {
    if (!board) return { items: [] as TimeItem[], relations: [] as Relation[], causes: [] as Cause[] };
    const items = timelineItems(board);
    const relations = timelineRelations(board, items);
    return { items, relations, causes: timelineCauses(board, items, relations) };
  }, [board]);
}

type Props = {
  data: PlanningBoard; model: ReturnType<typeof useTimelineModel>; weeks: number; onWeeks: (weeks: number) => void;
  focus: string; onFocus: (key: string) => void; onSelect: (selection: PlanningSelection) => void;
  unpaidTotal?: number; onOpenUnscheduledDebts?: () => void; canOpenDetail?: (lane: Lane) => boolean;
};

const MAX_DEFAULT_UNLINKED_CLOSED_DEBTS = 5;
const PREVIEW_UNLINKED_CLOSED_DEBTS = 3;

export function PlanningTimelineLanes({ data, model, weeks, onWeeks, focus, onFocus, onSelect, unpaidTotal, onOpenUnscheduledDebts, canOpenDetail }: Props) {
  const narrow = useNarrow();
  const [showAllClosedDebts, setShowAllClosedDebts] = useState(false);
  const { items, relations, causes } = model;
  const range = timelineRange(data.today, weeks);
  const total = days(range.start, range.end);
  const selected = items.find(item => item.key === focus);
  const near = selected ? neighbours(selected.key, relations) : [];
  const lit = useMemo(
    () => new Set([selected?.key, ...near.map(row => row.key)].filter(Boolean) as string[]),
    [selected?.key, near],
  );
  const inRange = (date: string) => date >= range.start && date < range.end;
  const inWindow = (item: TimeItem) => inRange(item.start) || item.marks.some(mark => inRange(mark.at))
    || (item.lane === 'debt' && item.open ? false : item.start < range.end && item.end >= range.start);
  const visible = items.filter(item => lit.has(item.key) || inWindow(item));
  const earlier = items.length - visible.length;
  const linkedDebtKeys = useMemo(
    () => new Set(relations.flatMap(rel => [rel.from, rel.to]).filter(key => key.startsWith('debt:'))),
    [relations],
  );
  const visibleClosedDebtAllowance = useMemo(() => {
    const unlinkedClosedInWindow = items
      .filter(item => inWindow(item) && item.lane === 'debt' && !item.open && !item.due && !linkedDebtKeys.has(item.key))
      .sort((a, b) => b.end.localeCompare(a.end) || b.start.localeCompare(a.start) || a.id.localeCompare(b.id));
    if (showAllClosedDebts || unlinkedClosedInWindow.length <= MAX_DEFAULT_UNLINKED_CLOSED_DEBTS) {
      return {
        keys: new Set(unlinkedClosedInWindow.map(item => item.key)),
        hiddenCount: 0,
        totalUnlinkedClosed: unlinkedClosedInWindow.length,
      };
    }
    const baseKeys = new Set(unlinkedClosedInWindow.slice(0, PREVIEW_UNLINKED_CLOSED_DEBTS).map(item => item.key));
    const hiddenCount = unlinkedClosedInWindow.filter(item => !baseKeys.has(item.key) && !lit.has(item.key)).length;
    return {
      keys: baseKeys,
      hiddenCount,
      totalUnlinkedClosed: unlinkedClosedInWindow.length,
    };
  }, [items, range.start, range.end, linkedDebtKeys, lit, showAllClosedDebts]);
  const allDebts = useMemo(() => items.filter(item => item.lane === 'debt'), [items]);
  const debtSummary = useMemo(() => {
    const open = unpaidTotal ?? allDebts.filter(item => item.open).length;
    const closed = allDebts.filter(item => !item.open).length;
    return { open, closed };
  }, [allDebts, unpaidTotal]);

  return <section className="pt" aria-label="工程规划时间线" data-focus={selected ? selected.key : undefined}>
    <div className="pt-toolbar">
      <div className="pt-segment" role="group" aria-label="时间范围">{timelineRanges.map(([value, label]) =>
        <button key={value} type="button" aria-pressed={weeks === value} onClick={() => onWeeks(value)}>{label}</button>)}</div>
      <ul className="pt-legend" aria-label="图例">
        {(['neutral', 'warn', 'bad', 'ok', 'muted'] as const).map(tone => <li key={tone} data-tone={tone}><i aria-hidden />{toneNames[tone]}</li>)}
        <li data-mark="due"><i aria-hidden />到期</li><li data-mark="step"><i aria-hidden />步骤</li>
      </ul>
      {earlier > 0 && <span className="pt-earlier">另有 {earlier} 项在时间范围之外</span>}
    </div>
    <div className="pt-body">
      {narrow ? <WeekList items={visible} range={range} today={data.today} lit={lit} focus={focus}
          linkedDebtKeys={linkedDebtKeys} allowedClosedKeys={visibleClosedDebtAllowance.keys}
          hiddenClosedCount={visibleClosedDebtAllowance.hiddenCount} showAllClosedDebts={showAllClosedDebts}
          canCollapseClosed={visibleClosedDebtAllowance.totalUnlinkedClosed > MAX_DEFAULT_UNLINKED_CLOSED_DEBTS}
          onToggleClosedDebts={() => setShowAllClosedDebts(v => !v)}
          onOpenUnscheduledDebts={onOpenUnscheduledDebts} onFocus={onFocus} />
        : <Chart items={visible} range={range} total={total} today={data.today} lit={lit} focus={focus} near={near}
            linkedDebtKeys={linkedDebtKeys} allowedClosedKeys={visibleClosedDebtAllowance.keys}
            hiddenClosedCount={visibleClosedDebtAllowance.hiddenCount} showAllClosedDebts={showAllClosedDebts}
            canCollapseClosed={visibleClosedDebtAllowance.totalUnlinkedClosed > MAX_DEFAULT_UNLINKED_CLOSED_DEBTS}
            onToggleClosedDebts={() => setShowAllClosedDebts(v => !v)}
            debtSummary={debtSummary}
            onOpenUnscheduledDebts={onOpenUnscheduledDebts} onFocus={onFocus} />}
      <aside className="pt-side" aria-label={selected ? `${selected.id} 的因果和关联` : '待你处理'}>
        {selected ? <Detail item={selected} near={near} items={items} data={data} canOpenDetail={canOpenDetail} onFocus={onFocus} onSelect={onSelect} />
          : <Attention causes={causes} onFocus={onFocus} />}
      </aside>
    </div>
  </section>;
}

/* 每条泳道里按开始时间排，条和标签不重叠就放在同一行 */
function pack(items: TimeItem[], x: (date: string) => number, width: number) {
  const ends: number[] = [];
  return items.sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id)).map(item => {
    const left = Math.max(0, x(item.start));
    const displayTitle = stripStrikethroughSyntax(item.title);
    const label = Math.min(280, 24 + shortId(item.id).length * 7.2 + displayTitle.length * 13 + item.state.length * 12);
    const right = Math.min(width, Math.max(x(item.end), left + label));
    let row = ends.findIndex(end => end + 10 < left);
    if (row < 0) { row = ends.length; ends.push(right); } else ends[row] = right;
    return { item, row };
  });
}

function isScheduledTimelineDebt(
  item: TimeItem,
  lit: Set<string>,
  linkedDebtKeys: Set<string>,
  allowedClosedKeys: Set<string>,
) {
  if (item.lane !== 'debt') return true;
  if (!item.open) {
    return Boolean(item.due || lit.has(item.key) || linkedDebtKeys.has(item.key) || allowedClosedKeys.has(item.key));
  }
  const deferredWithReview = item.state === '已延期' && item.marks.some(mark => mark.kind === 'review');
  return Boolean(item.due || item.late > 0 || deferredWithReview || lit.has(item.key) || linkedDebtKeys.has(item.key));
}

function Chart({
  items, range, total, today, lit, focus, near, linkedDebtKeys, allowedClosedKeys,
  hiddenClosedCount, showAllClosedDebts, canCollapseClosed, onToggleClosedDebts,
  debtSummary, onOpenUnscheduledDebts, onFocus,
}: {
  items: TimeItem[]; range: ReturnType<typeof timelineRange>; total: number; today: string; lit: Set<string>; focus: string;
  near: ReturnType<typeof neighbours>; linkedDebtKeys: Set<string>; allowedClosedKeys: Set<string>;
  hiddenClosedCount: number; showAllClosedDebts: boolean; canCollapseClosed: boolean; onToggleClosedDebts: () => void;
  debtSummary: { open: number; closed: number };
  onOpenUnscheduledDebts?: () => void; onFocus: (key: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(900);
  const [links, setLinks] = useState<string[]>([]);
  useLayoutEffect(() => {
    const el = box.current; if (!el) return;
    const track = (el.querySelector('.pt-track') ?? el.querySelector('.pt-lane-main')) as HTMLElement | null;
    const measure = () => setWidth(Math.max(6, Math.floor(track?.getBoundingClientRect().width ?? el.getBoundingClientRect().width - 96)));
    measure(); const observer = new ResizeObserver(measure); observer.observe(el); return () => observer.disconnect();
  }, []);
  const x = (date: string) => Math.round(days(range.start, date) / total * width);
  const chartX = (date: string) => Math.min(width - 6, Math.max(0, x(date)));
  const unscheduledDebts = useMemo(
    () => items
      .filter(item => item.lane === 'debt' && item.open && !isScheduledTimelineDebt(item, lit, linkedDebtKeys, allowedClosedKeys))
      .sort((a, b) => b.start.localeCompare(a.start) || a.id.localeCompare(b.id)),
    [items, lit, linkedDebtKeys, allowedClosedKeys],
  );
  const placed = lanes.map(lane => ({
    lane,
    rows: pack(items.filter(item => item.lane === lane && isScheduledTimelineDebt(item, lit, linkedDebtKeys, allowedClosedKeys)), chartX, width),
  }));
  /* 连线：从选中项的条起点到每个关联项的条起点，位置从排好版的 DOM 读 */
  useLayoutEffect(() => {
    const el = box.current; if (!el || !focus) { setLinks([]); return; }
    const origin = el.getBoundingClientRect();
    const anchor = (key: string) => { const bar = el.querySelector(`[data-key="${CSS.escape(key)}"] .pt-bar`); if (!bar) return null; const r = bar.getBoundingClientRect(); return [r.left - origin.left + 3, r.top - origin.top + r.height / 2]; };
    const from = anchor(focus);
    setLinks(from ? near.map(row => anchor(row.key)).filter(Boolean).map(to => {
      const [x1, y1] = from, [x2, y2] = to!; const mid = (y1 + y2) / 2;
      return `M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}`;
    }) : []);
  }, [focus, near, width, items]);
  const todayX = x(today);
  return <div className="pt-chart" ref={box} style={{ ['--pt-week' as string]: `${width / range.weekStarts.length}px`, ['--pt-today' as string]: `${todayX}px` }}>
    <div className="pt-axis" aria-hidden>
      <span className="pt-gutter" />
      <div className="pt-weeks">{range.weekStarts.map(week => <span key={week} data-now={week === range.thisWeek || undefined}>{monthDay(week)}</span>)}
        <b className="pt-today-label">今天 {monthDay(today)}</b></div>
    </div>
    {placed.map(({ lane, rows }) => {
      const height = rows.length ? Math.max(1, ...rows.map(row => row.row + 1)) * ROW + 10 : (lane === 'debt' && unscheduledDebts.length ? 8 : ROW + 10);
      return <div className="pt-lane" key={lane} data-lane={lane}>
        <h3 className="pt-gutter">
          <span>{laneNames[lane]}</span>
          {lane === 'debt'
            ? <small>{debtSummary.closed > 0 ? `已结 ${debtSummary.closed.toLocaleString()}` : rows.length}</small>
            : <small>{rows.length}</small>}
        </h3>
        <div className="pt-lane-main">
          {rows.length > 0 || lane !== 'debt' || !unscheduledDebts.length ? <ol className="pt-track" style={{ height }}>
            {rows.map(({ item, row }) => {
              const left = chartX(item.start), right = Math.min(width, x(item.end));
              const bar = Math.max(6, right - left);
              const dueAt = item.due ? Math.min(Math.max(x(item.due) - left, 0), bar) : undefined;
              const settledDebt = lane === 'debt' && !item.open;
              return <li key={item.key} data-key={item.key} data-tone={item.tone} data-open={item.open || undefined} data-late={item.late > 0 || undefined}
                data-dim={lit.size > 0 && !lit.has(item.key) || undefined} data-focus={item.key === focus || undefined} data-clipped={x(item.start) < 0 || undefined}
                style={{ top: row * ROW + 6, left, maxWidth: width - left }}>
                <button type="button" className="pt-item" aria-pressed={item.key === focus} onClick={() => onFocus(item.key === focus ? '' : item.key)}
                  title={`${item.id} ${stripStrikethroughSyntax(item.title)} · ${item.state}`}>
                  <span className="pt-label"><b>{shortId(item.id)}</b><FormattedTitle title={item.title} />{settledDebt ? <span className="pt-settled-badge">{item.state || '已结'}</span> : <em>{item.state}</em>}</span>
                  <span className="pt-bar" style={{ width: bar, ...(item.late && dueAt !== undefined ? { ['--pt-due' as string]: `${dueAt}px` } : {}) }} />
                </button>
                {item.marks.filter(mark => mark.at >= range.start && mark.at <= range.end).map((mark, index) =>
                  <i key={index} className="pt-mark" data-kind={mark.kind} data-tone={mark.tone} style={{ left: chartX(mark.at) - left }} title={mark.label} aria-label={mark.label} />)}
              </li>;
            })}
          </ol> : null}
          {lane === 'debt' && (hiddenClosedCount > 0 || (canCollapseClosed && showAllClosedDebts)) && <div className="pt-backlog-head pt-closed-toggle-bar">
            <button type="button" className="pt-backlog-more" onClick={onToggleClosedDebts}>
              {showAllClosedDebts ? '收起批量已结历史债务' : `展开其余 ${hiddenClosedCount.toLocaleString()} 笔已结记录`}
            </button>
          </div>}
          {lane === 'debt' && unscheduledDebts.length > 0 && <div className="pt-backlog" aria-label="未排期积压债务">
            <div className="pt-backlog-head">
              <span>未排期积压债务（已折叠，不铺满时间轴）</span>
              {onOpenUnscheduledDebts && <button type="button" className="pt-backlog-more" onClick={onOpenUnscheduledDebts}>
                前往债务分支查看全部<ArrowRight aria-hidden />
              </button>}
            </div>
            <ul className="pt-backlog-list">{unscheduledDebts.slice(0, 4).map(debt => <li key={debt.key} data-tone={debt.tone}>
              <button type="button" aria-pressed={debt.key === focus} onClick={() => onFocus(debt.key === focus ? '' : debt.key)}>
                <code className="pt-backlog-id">{shortId(debt.id)}</code>
                <span className="pt-backlog-title"><FormattedTitle title={debt.title} /></span>
                <span className="pt-backlog-meta">{monthDay(debt.start)} 记下 · 待排期</span>
              </button>
            </li>)}</ul>
          </div>}
        </div>
      </div>;
    })}
    <svg className="pt-links" aria-hidden>{links.map((d, i) => <path key={i} d={d} />)}</svg>
  </div>;
}

/* 手机：按周倒序列出发生的事，同一份数据换一种排法；未排期积压债聚合收口，避免刷屏与横向撑破 */
function WeekList({
  items, range, today, lit, focus, linkedDebtKeys, allowedClosedKeys,
  hiddenClosedCount, showAllClosedDebts, canCollapseClosed, onToggleClosedDebts,
  onOpenUnscheduledDebts, onFocus,
}: {
  items: TimeItem[]; range: ReturnType<typeof timelineRange>; today: string; lit: Set<string>; focus: string;
  linkedDebtKeys: Set<string>; allowedClosedKeys: Set<string>;
  hiddenClosedCount: number; showAllClosedDebts: boolean; canCollapseClosed: boolean; onToggleClosedDebts: () => void;
  onOpenUnscheduledDebts?: () => void; onFocus: (key: string) => void;
}) {
  const scheduledItems = items.filter(item => isScheduledTimelineDebt(item, lit, linkedDebtKeys, allowedClosedKeys));
  const unscheduledCount = items.filter(item => item.lane === 'debt' && item.open && !isScheduledTimelineDebt(item, lit, linkedDebtKeys, allowedClosedKeys)).length;
  const happenings = scheduledItems.flatMap(item => [
    { at: item.start, item, text: item.lane === 'decision' ? '提出' : item.lane === 'debt' ? '记下' : '开始' },
    ...item.marks.filter(mark => mark.kind !== 'step' || mark.tone === 'bad').map(mark => ({ at: mark.at, item, text: mark.label.replace(/^\d+月\d+日 /, '') })),
  ]).filter(row => row.at >= range.start && row.at <= range.end);
  const weeks = [...range.weekStarts].reverse().map(week => ({ week, rows: happenings.filter(row => row.at >= week && row.at < addDays(week, 7)).sort((a, b) => b.at.localeCompare(a.at)) }))
    .filter(group => group.rows.length);
  const hasCurrentWeek = weeks.some(({ week }) => week <= today && today < addDays(week, 7));
  return <div className="pt-weeklist-wrap">
    {!hasCurrentWeek && <p className="pt-weeklist-today">今天 {monthDay(today)}</p>}
    {weeks.length ? <ol className="pt-weeklist">{weeks.map(({ week, rows }) => <li key={week}>
      <h3>{week > today ? '之后' : week <= today && today < addDays(week, 7) ? `本周 · 今天 ${monthDay(today)}` : `${monthDay(week)} 那周`}</h3>
      <ul>{rows.map((row, index) => <li key={index} data-tone={row.item.tone} data-dim={lit.size > 0 && !lit.has(row.item.key) || undefined}>
        <button type="button" aria-pressed={row.item.key === focus} onClick={() => onFocus(row.item.key === focus ? '' : row.item.key)}>
          <time dateTime={row.at}>{monthDay(row.at)}</time><span className="pt-lane-tag" data-lane={row.item.lane}>{laneNames[row.item.lane]}</span>
          <span className="pt-weeklist-text"><b>{shortId(row.item.id)}</b> <FormattedTitle title={row.item.title} /><small>{row.text}</small></span>
        </button></li>)}</ul>
    </li>)}</ol> : <p className="pt-hint">所选时间范围内暂无排期事件。</p>}
    {(hiddenClosedCount > 0 || (canCollapseClosed && showAllClosedDebts)) && <button type="button" className="pt-mobile-backlog" onClick={onToggleClosedDebts}>
      <span>{showAllClosedDebts ? '收起批量已结历史债务' : `展开其余 ${hiddenClosedCount.toLocaleString()} 笔已结记录`}</span>
    </button>}
    {unscheduledCount > 0 && onOpenUnscheduledDebts && <button type="button" className="pt-mobile-backlog" onClick={onOpenUnscheduledDebts}>
      <span>未排期积压债务（已折叠）· 前往债务分支查看全部</span>
      <ArrowRight aria-hidden />
    </button>}
  </div>;
}
const addDays = (date: string, n: number) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);

function Attention({ causes, onFocus }: { causes: Cause[]; onFocus: (key: string) => void }) {
  return <div className="pt-attention">
    <h2>待你处理 <small>{causes.length}</small></h2>
    <p className="pt-hint">{causes.length ? '根因排在前面。点一项即可定位时间线因果或直达对应处理视图。' : '当前没有逾期、卡住或待确认的事项。'}</p>
    {causes.length > 0 && <ol>{causes.map(cause => <li key={cause.key + cause.text} data-tone={cause.tone}>
      {cause.key ? <button type="button" onClick={() => onFocus(cause.key)}><CircleAlert aria-hidden /><span>{cause.text}</span><ArrowRight aria-hidden /></button>
        : <span><CircleAlert aria-hidden /><span>{cause.text}</span></span>}
    </li>)}</ol>}
  </div>;
}

function Detail({ item, near, items, data, canOpenDetail, onFocus, onSelect }: {
  item: TimeItem; near: ReturnType<typeof neighbours>; items: TimeItem[]; data: PlanningBoard;
  canOpenDetail?: (lane: Lane) => boolean; onFocus: (key: string) => void; onSelect: (selection: PlanningSelection) => void;
}) {
  const byKey = new Map(items.map(row => [row.key, row]));
  const effect = whatItAffects(item, near, byKey, data);
  const pulls = (data.pullRequests ?? []).filter(pr => (item.lane === 'decision' ? pr.decisionIds : item.lane === 'debt' ? pr.debtIds : []).includes(item.id));
  const designs = item.lane === 'decision' ? (data.designs ?? []).filter(design => design.decisionIds.includes(item.id)) : [];
  return <div className="pt-detail">
    <header>
      <span className="pt-lane-tag" data-lane={item.lane}>{laneNames[item.lane]}</span><b>{shortId(item.id)}</b>
      <em data-tone={item.tone}>{item.state}</em>
      <button type="button" className="pt-close" aria-label="取消选择" onClick={() => onFocus('')}><X aria-hidden /></button>
    </header>
    <h2><FormattedTitle title={item.title} /></h2>
    {effect && <p className="pt-effect" data-tone={item.late ? 'bad' : item.tone}>{effect}</p>}
    <dl className="pt-facts">
      <dt>时间</dt><dd>{monthDay(item.start)} → {item.open ? (item.due ? `${monthDay(item.due)} 到期` : '进行中') : monthDay(item.end)}</dd>
      {item.owner && <><dt>负责人</dt><dd>{item.owner}</dd></>}
      {pulls.length > 0 && <><dt>PR</dt><dd>{pulls.map(pr => `#${pr.number} ${pr.state === 'merged' ? '已合并' : stalledPull(pr, data.today) ?? '进行中'}`).join('、')}</dd></>}
      {designs.length > 0 && <><dt>设计</dt><dd>{designs.map(design => `${design.id} ${design.title} V${design.version}`).join('、')}</dd></>}
    </dl>
    <h3>关联 <small>{near.length}</small></h3>
    {near.length ? <ul className="pt-near">{near.map(row => { const other = byKey.get(row.key)!; return <li key={row.key + row.field} data-tone={other.tone}>
      <button type="button" onClick={() => onFocus(row.key)}><span className="pt-lane-tag" data-lane={other.lane}>{laneNames[other.lane]}</span>
        <span><b>{shortId(other.id)}</b> <FormattedTitle title={other.title} /><small>{row.outgoing ? row.label : reverse(row.label, item.lane)} · {other.state}</small></span></button>
    </li>; })}</ul> : <p className="pt-hint">没有编号关联。要挂到决策上，在详情里改「所属决策」。</p>}
    {item.marks.length > 0 && <><h3>时间点</h3><ol className="pt-marks">{[...item.marks].sort((a, b) => a.at.localeCompare(b.at)).map((mark, index) =>
      <li key={index} data-tone={mark.tone}>{mark.label}</li>)}</ol></>}
    {(!canOpenDetail || canOpenDetail(item.lane)) && <footer><button type="button" className="ep-button" onClick={() => onSelect({ kind: item.lane, id: item.id })}><ExternalLink aria-hidden />打开详情</button></footer>}
  </div>;
}

/* 关系写在「从」那一侧；从另一侧看时换成反方向的说法 */
function reverse(label: string, lane: Lane) {
  if (label === '来自这个决策') return '由它产生的债';
  if (label === '执行这个决策') return '执行它的落地计划';
  if (label === '被它取代') return '取代了它';
  if (label === '最初来自') return '最初由它产生';
  if (label.startsWith('第 ')) return lane === 'plan' ? label : `排在计划${label.replace(/：.*$/, '')}`;
  return label;
}

/* 因果一句话：这一项挡住了什么、被什么挡住。只用编号关联推出来的事实 */
function whatItAffects(item: TimeItem, near: ReturnType<typeof neighbours>, byKey: Map<string, TimeItem>, { plans, today }: PlanningBoard) {
  const open = near.map(row => ({ ...row, other: byKey.get(row.key)! })).filter(row => row.other.open);
  if (item.lane === 'decision' && item.tone === 'warn') {
    const debts = open.filter(row => row.field === 'debt.decisionId');
    return debts.length ? `还没定，挡住 ${debts.length} 笔债：${debts.map(row => shortId(row.other.id)).join('、')}` : '还没定，暂时没有挂在它上面的债';
  }
  if (item.lane === 'debt' && item.open) {
    const steps = plans.flatMap(plan => plan.steps.flatMap((step, index) =>
      step.kind === 'debt' && step.relatedId === item.id && (step.status === 'todo' || step.status === 'doing')
        ? [`${shortId(plan.id)} 第 ${index + 1} 步`] : []));
    const waiting = open.find(row => row.field === 'debt.decisionId' && row.other.tone === 'warn');
    const parts = [item.late ? `逾期 ${item.late} 天` : '', steps.length ? `挡住 ${steps.join('、')}` : '',
      waiting ? `在等 ${shortId(waiting.other.id)} 定下来` : ''].filter(Boolean);
    return parts.join('，') || null;
  }
  if (item.lane === 'plan') {
    const plan = plans.find(row => row.id === item.id);
    const late = plan ? planProgress(plan, today).late : 0;
    if (!plan || (!item.late && !late)) return null;
    const index = plan.steps.findIndex(row => item.late ? row.status === 'todo' || row.status === 'doing' : stepIsLate(row, today));
    const first = plan.steps[index];
    const related = first?.relatedId && (first.kind === 'decision' || first.kind === 'debt') ? byKey.get(keyOf(first.kind, first.relatedId)) : undefined;
    const reason = item.late ? `逾期 ${item.late} 天` : `${late} 个落地步骤逾期`;
    return `${reason}${first ? `，卡在第 ${index + 1} 步 ${related ? `${shortId(related.id)}（${related.title}）` : first.title}` : ''}`;
  }
  if (item.lane === 'decision' && item.open) {
    const debts = open.filter(row => row.other.lane === 'debt').length, plans = open.filter(row => row.other.lane === 'plan').length;
    return debts || plans ? `正在执行：${plans} 个落地计划，${debts} 笔未还的债` : null;
  }
  return null;
}

export { day, keyOf };
