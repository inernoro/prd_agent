import { ArrowUpRight, Check, CircleAlert, Crosshair, LoaderCircle, Search, X } from 'lucide-react';
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { type Cell, type Mark, type Source, type Ticket, type Tone, type Track, sec, stamp, stepName, taskCode, tones } from './model';

export type Inspect = { track: Track } | { ticket: Source['tickets'][number] };
type Log = Mark & { track: Track };
const format = new Intl.NumberFormat('en-US').format;

function Mini({ series, bars = false }: { series: number[]; bars?: boolean }) {
  const id = useId();
  const floor = bars ? 0 : Math.min(...series);
  const range = Math.max(1, Math.max(...series) - floor);
  const height = (v: number) => (v - floor) * 30 / range;
  const line = series.map((v, i) => (i === 0 ? 'M' : 'L') + (i * 97 / (series.length - 1)) + ',' + (34 - height(v))).join(' ');
  return <svg className="mh-mini" aria-hidden="true" viewBox="0 0 100 39">
    {bars ? series.map((v, i) => <rect key={i} fill="currentColor" x={i * 100 / series.length} y={35 - height(v)} width={60 / series.length} height={height(v)} rx=".7" opacity={.64 + i * .35 / series.length} />)
      : <>
        <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity=".32" /><stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient></defs>
        <path d={line + ' L97,39 L0,39 Z'} fill={'url(#' + id + ')'} />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
        <circle cx={97} cy={34 - height(series[series.length - 1])} r="2.5" fill="var(--mh-hot)" />
      </>}
  </svg>;
}

const countBetween = (times: number[], at: number) => {
  let low = 0, high = times.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (times[mid] > at) high = mid;
    else low = mid + 1;
  }
  return low;
};
function series(times: number[], at: number, n: number, ms: number, cumulative = false) {
  return Array.from({ length: n }, (_, i) => {
    const end = at - (n - 1 - i) * ms;
    return countBetween(times, end) - (cumulative ? 0 : countBetween(times, end - ms));
  });
}

function Volume({ times, at, span, setSpan, onRange, range }: {
  times: number[]; at: number; span: number; setSpan(n: number): void;
  onRange(range?: number): void; range?: number;
}) {
  const [over, hover] = useState<number>();
  const ms = span * 1000 / 100;
  // Include the open bucket up to the visible cursor, never the future portion of a replay.
  const end = Math.ceil(at / ms) * ms;
  const buckets = useMemo(() => series(times, end, 100, ms), [times, end, ms]);
  const bins = buckets.slice();
  bins[99] = countBetween(times, at) - countBetween(times, end - ms);
  const peak = Math.max(...bins);
  const step = peak > 50 ? 30 : peak > 10 ? 15 : 3;
  const top = Math.max(3, Math.ceil(peak / step) * step);
  const index = over ?? (range === undefined ? -1 : 99 - Math.floor((end - range) / ms));
  return <section className="mh-panel mh-volume">
    <header><h3>触手信号量</h3><span className="mh-muted">每 {ms / 1000} 秒</span>
      {index >= 0 && index < bins.length && <span className="mh-hover-bin">{stamp(end - (99 - index) * ms)}　{bins[index]} 条</span>}
      <div className="mh-seg">{[100, 300, 900].map(value => <button key={value} aria-pressed={span === value}
        onClick={() => { onRange(); setSpan(value); }}>{value === 100 ? '100 秒' : value / 60 + ' 分钟'}</button>)}</div>
    </header>
    <div className="mh-plot">
      {[3, 2, 1, 0].map(n => <div className="mh-axis" key={n} style={{ bottom: n / 3 * 100 + '%' }}><span>{n * top / 3}</span></div>)}
      <div className="mh-bars" onPointerLeave={() => hover(undefined)} onKeyDown={e => keyNav(e, 10)} onBlur={() => hover(undefined)}>
        {bins.map((value, i) => {
          const t = end - (99 - i) * ms;
          return <button key={i} aria-label={stamp(t) + ' 前 ' + ms / 1000 + ' 秒收到 ' + value + ' 条信号'} tabIndex={i === 99 ? 0 : -1}
            aria-pressed={range === t} onFocus={() => hover(i)} onPointerEnter={() => hover(i)} onClick={() => onRange(range === t ? undefined : t)}>
            <span style={{ height: (100 * value / top) + '%' }} />
          </button>;
        })}
      </div>
      <div className="mh-ticks">{[0, 1, 2, 3, 4].map(n => <span key={n}>{stamp(end - (4 - n) * 25 * ms)}</span>)}</div>
    </div>
  </section>;
}

const labels = (track: Track) => (track.draft ? '草稿' : '创作') + ' · ' + taskCode(track.id);
const gridSize = 1000;
const legends: Tone[] = ['normal', 'pending', 'risk', 'unknown'];
function keyNav(e: KeyboardEvent<HTMLDivElement>, columns: number) {
  const grid = e.currentTarget;
  const buttons = Array.from(grid.querySelectorAll('button'));
  const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns };
  const delta = offsets[e.key];
  if (delta !== undefined) {
    e.preventDefault();
    buttons[buttons.indexOf(e.target as HTMLButtonElement) + delta]?.focus();
  }
}

const Tile = memo(function Tile({ id, tone, label, active, heat, first }: {
  id: number; tone: Tone; label: string; active: boolean; heat: number; first: boolean;
}) {
  const tile = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const el = tile.current;
    if (!el?.animate || el.closest('.mh[data-stopped], .mh[data-reduced]') || !el.parentElement?.hasAttribute('data-ready')
        || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const effect = el.animate(tone === 'normal'
      ? [{ scale: .75, background: 'var(--mh-ink)' }, { scale: 1.04, background: 'var(--mh-hot)', offset: .38 }, {}]
      : [{ scale: .3, opacity: .4 }, { scale: 1.08, opacity: 1, offset: .6 }, {}],
    { duration: tone === 'normal' ? 660 : 440, easing: 'ease-out' });
    return () => effect.cancel();
  }, [tone]);
  return <button ref={tile} type="button" tabIndex={first ? 0 : -1} data-task={id} data-tone={tone} data-lit={active || undefined}
    aria-label={label} style={{ '--heat': heat } as CSSProperties} />;
});
function TaskRows({ cells, at, highlight, inspect, link }: {
  cells: Cell[]; at: number; highlight?: number; inspect(data: Inspect): void; link(id?: number): void;
}) {
  const steps = Object.values(stepName);
  return <div className="mh-rows" onPointerLeave={() => link()}>
    <div><span>任务编号</span>{steps.map(step => <span key={step}>{step}</span>)}</div>
    {[...cells].reverse().map(({ track }) => <button key={track.id} onClick={() => inspect({ track })} data-task={track.id}
      data-lit={highlight === track.id || undefined} onPointerEnter={() => link(track.id)} onFocus={() => link(track.id)} onBlur={() => link()}>
      <code>{taskCode(track.id)} <small>{track.draft ? '草稿' : '创作'}</small></code>
      {steps.map((step, i) => {
        const mark = track.marks.find(m => m.at <= at && m.step === step);
        const skip = track.draft && i >= 1 && i <= 3;
        return <span key={step} title={step + ' · ' + (skip ? '无需此步' : mark?.result ?? '未收到信号')}>
          {skip ? '–' : <i data-tone={mark?.tone ?? 'unknown'} data-quiet={!mark || undefined}>
            {mark?.tone === 'normal' ? <Check /> : mark ? <CircleAlert /> : null}</i>}
        </span>;
      })}
    </button>)}
    {!cells.length && <p className="mh-empty">等待第一笔任务上报</p>}
  </div>;
}

function Matrix({ cells, counts, inspect, highlight, link, tracked, at }: {
  cells: Cell[]; counts: Record<Tone, number>; inspect(data: Inspect): void; highlight?: number; link(id?: number): void;
  at: number; tracked?: number;
}) {
  const [over, hover] = useState<number>();
  const sparse = cells.length <= 20;
  const matrix = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Changes animate only after the first populated frame. Existing measurements stay legible.
    if (matrix.current) matrix.current.dataset.ready = '';
  }, [sparse]);
  const selected = cells.find(c => c.track.id === over);
  const current = (el: EventTarget) => Number((el as HTMLElement).closest<HTMLButtonElement>('[data-task]')?.dataset.task);
  const focus = (el?: EventTarget) => { const id = el && current(el); hover(id); link(id); };
  return <section className="mh-panel mh-matrix">
    <header><h3>任务感知</h3>
      {selected ? <span className="mh-over">{labels(selected.track)}　{selected.last.step} · {selected.last.result}</span>
        : <span className="mh-muted">{sparse ? '空格待信号　– 无需此步' : '一格一任务'}</span>}
      <div className="mh-keys">{legends.map(k => <span key={k}><i data-tone={k} />{tones[k]} <b>{counts[k]}</b></span>)}</div>
    </header>
    {sparse ? <TaskRows cells={cells} at={at} highlight={highlight ?? tracked} link={link} inspect={inspect} />
      : <div ref={matrix} className="mh-grid" aria-label="任务感知矩阵，使用方向键移动，按回车查看任务"
      onKeyDown={e => keyNav(e, getComputedStyle(e.currentTarget).gridTemplateColumns.split(' ').length)}
      onPointerOver={e => focus(e.target)} onPointerLeave={() => focus()} onFocus={e => focus(e.target)} onBlur={() => focus()}
      onClick={e => { const cell = cells.find(c => c.track.id === current(e.target)); if (cell) inspect({ track: cell.track }); }}>
      {cells.map(({ track, tone, last }, index) => <Tile key={track.id} id={track.id} first={!index} tone={tone}
        label={labels(track) + '，' + tones[tone] + '，' + last.step + ' ' + last.result}
        heat={Math.min(1, (last.at - track.marks[0].at) / 4600)} active={tracked === track.id || highlight === track.id} />)}
      {Array.from({ length: gridSize - cells.length }, (_, i) => <i key={'empty-' + i} aria-hidden="true" />)}
    </div>}
  </section>;
}

function Follow({ ticket, at, unfollow, inspect }: {
  ticket: Ticket; at: number; unfollow(): void; inspect(data: Inspect): void;
}) {
  const steps = [
    [ticket.staticCheck ? '静态盘查' : '发现异常', ticket.opened],
    [ticket.method === 'auto' ? ticket.action : '值班接手', ticket.method === 'auto' ? ticket.started : ticket.takenAt],
    ['首次复测', ticket.first],
    ['再次复测', ticket.confirmedAt ?? ticket.closed],
  ] as const;
  const index = steps.reduce((last, [, time], i) => time && time <= at ? i : last, 0);
  const phase = index === 3 ? 'restored' : index ? 'working' : 'waiting';
  const progress = index === 3 ? '连续两次通过 · 已恢复' : index === 2 ? '复测已通过 1/2'
    : index === 1 ? '正在处置' : ticket.method === 'auto' ? '等待自动处置' : '等待值班核查';
  return <section className="mh-panel mh-follow" data-phase={phase}>
    <header><Crosshair size={16} /><h3>跟随 {taskCode(ticket.task!)}</h3>
      <button onClick={() => inspect({ ticket })}>{ticket.title}<ArrowUpRight size={15} /></button>
      <button onClick={unfollow}>取消跟随<X size={15} /></button></header>
    <ol>{steps.map(([text, time], i) => {
      // A new, healthy task is evidence for the lane. Only a duty receipt proves that someone took it.
      const passed = !!time && time <= at;
      const receipt = i === 1 && ticket.method !== 'auto';
      const missing = receipt && ticket.taken ? '时间未记录' : receipt && index >= 2 ? '无接手记录' : '等待证据';
      return <li key={text} data-passed={passed || undefined}>
        <i>{passed && <Check />}</i><strong>{text}</strong>
        <time>{passed ? stamp(time) + '.' + String(time % 1000).padStart(3, '0') : missing}</time>
      </li>;
    })}</ol>
    <footer aria-live="polite">{progress}<span>{sec(Math.max(0, (index === 3 ? ticket.closed! : at) - ticket.opened))}</span></footer>
  </section>;
}

const logTypes = { all: '全部', normal: '通过', pending: '处理中', risk: '异常', unknown: '缺测' };
type LogType = keyof typeof logTypes;
function LogList({ entries, size, inspect, link, highlight, range, span, clear }: {
  entries: Log[]; size: number; inspect(data: Inspect): void; link(id?: number): void; highlight?: number;
  range?: number; span: number; clear(): void;
}) {
  const [query, search] = useState('');
  const [type, choose] = useState<LogType>('all');
  const [limit, setLimit] = useState(70);
  const filtered = entries.slice(0, size).filter(e => (range === undefined || e.at <= range && e.at > range - span * 10)
    && (!query || (labels(e.track) + e.step + e.result).toLowerCase().includes(query.toLowerCase().trim())));
  const counts = { all: filtered.length, normal: 0, pending: 0, risk: 0, unknown: 0 };
  for (const e of filtered) counts[e.tone]++;
  const rows = type === 'all' ? filtered : filtered.filter(e => e.tone === type);
  return <section className="mh-log">
    <div className="mh-filters">
      <label><Search size={15} /><input aria-label="搜索任务或触手" type="search" placeholder="搜索任务或触手" value={query}
        onChange={e => { search(e.target.value); setLimit(70); }} /></label>
      {range !== undefined && <button className="mh-chip" onClick={clear}>{stamp(range)} ×</button>}
      {(Object.keys(logTypes) as LogType[]).map(k => <button className="mh-chip" key={k} aria-pressed={type === k}
        onClick={() => { choose(k); setLimit(70); }}>{logTypes[k]} <b>{format(counts[k])}</b></button>)}
    </div>
    <div className="mh-panel mh-table" onPointerLeave={() => link()}>
      <div className="mh-line mh-head"><span>采集时间</span><span>任务编号</span><span>触手</span><span>业务链路</span><span>结果</span><span /></div>
      <div className="mh-tbody">
        {rows.slice(-limit).reverse().map(e => <button key={e.track.id + '/' + e.step + '/' + e.at} data-log={e.track.id} data-lit={highlight === e.track.id || undefined}
          className="mh-line" onPointerEnter={() => link(e.track.id)} onClick={() => inspect({ track: e.track })}>
          <time>{stamp(e.at)}<small>.{String(e.at % 1000).padStart(3, '0')}</small></time>
          <span className="mh-mono"><i className="mh-pin" />{taskCode(e.track.id)}</span>
          <span>{e.step}</span><span>{e.track.draft ? '草稿保存' : '文学创作'}</span>
          <span><em data-tone={e.tone}>{e.tone === 'normal' ? <Check /> : e.tone === 'pending' ? <LoaderCircle /> : <CircleAlert />}{e.result}</em></span>
          <ArrowUpRight size={15} />
        </button>)}
        {!rows.length && <p className="mh-empty">{!size ? '等待触手上报信号' : '没有符合条件的信号'}</p>}
        {rows.length > limit && <button className="mh-more" onClick={() => setLimit(n => n + 100)}>更早的信号</button>}
      </div>
    </div>
  </section>;
}

export function Signals({ source, cells, at, inspect, highlight, link, done, tracked, unfollow, initialSpan }: {
  source: Source; cells: Cell[]; at: number; highlight?: number; done: number[]; inspect(data: Inspect): void; link(id?: number): void;
  tracked?: Ticket; unfollow(): void; initialSpan?: number;
}) {
  const [range, onRange] = useState<number>();
  const [span, setSpan] = useState(initialSpan ?? 100);
  const { entries, times, starts } = useMemo(() => {
    const entries = source.tracks.flatMap(track => track.marks.map(m => ({ ...m, track }))).sort((a, b) => a.at - b.at);
    return { entries, times: entries.map(e => e.at), starts: source.tracks.map(t => t.marks[0].at).sort((a, b) => a - b) };
  }, [source]);
  const size = countBetween(times, at);
  const counts = { normal: 0, pending: 0, risk: 0, unknown: 0 };
  for (const c of cells) counts[c.tone]++;
  const activeCount = countBetween(starts, at);
  const closed = countBetween(done, at);
  const shown = Math.floor(at / 250) * 250;
  const logs = useMemo(() => tracked ? entries.filter(e => e.track.id === tracked.task) : entries, [entries, tracked]);
  return <>
    <section className="mh-stats">
      <div className="mh-panel"><h3>感知任务</h3><strong>{format(activeCount)}</strong>
        <Mini series={series(starts, shown, 24, 400, true)} />
        <small>{activeCount > gridSize || source.incomplete ? '矩阵显示最近 ' + cells.length + ' 笔' : counts.normal + ' 正常 · ' + counts.pending + ' 观测中'}</small></div>
      <div className="mh-panel"><h3>触手信号</h3><strong>{format(size)}</strong>
        <Mini series={series(times, shown, 24, 500, true)} />
        <small>近 10 秒新增 {format(size - countBetween(times, at - 10000))} 条</small></div>
      <div className="mh-panel"><h3>自愈通过</h3><strong>{format(closed)}</strong>
        <Mini series={series(done, shown, 21, 1350)} bars />
        <small>连续两次复测通过</small></div>
    </section>
    <Matrix cells={cells} counts={counts} inspect={inspect} highlight={highlight} link={link} tracked={tracked?.task} at={at} />
    {tracked ? <Follow ticket={tracked} at={at} inspect={inspect} unfollow={unfollow} />
      : <Volume times={times} at={at} span={span} setSpan={setSpan} onRange={onRange} range={range} />}
    <LogList key={tracked?.key ?? 'all'} entries={logs} size={tracked ? logs.filter(e => e.at <= at).length : size}
      inspect={inspect} highlight={highlight} link={link} range={tracked ? undefined : range} span={span} clear={() => onRange(undefined)} />
  </>;
}
