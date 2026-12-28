import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  AlarmClock, ArrowLeft, BookOpen, Check, ChevronDown, Circle, CircleCheck, CircleDashed,
  CircleDot, ClipboardCheck, Clock3, Crosshair, Database, GitBranch, History, ListFilter,
  Radio, RefreshCcw, ShieldCheck, Signal, UserRound, Waves, X,
} from 'lucide-react';
import { type Cell, checks, eventsFor, type Phase, phases, sec, stageOf, stamp, stepName, taskCode, type Ticket, type Track } from './model';
import type { Inspect } from './Signals';
import { useCardMotion } from './useCardMotion';

const stateText = { waiting: '待处理', working: '自愈中', restored: '已恢复' };
const glyphs = { waiting: Circle, working: CircleDashed, restored: CircleCheck };
const areas: Record<string, [string, typeof Radio]> = {
  '模型路由': ['group-orange', GitBranch], '首段输出': ['group-green', Radio], '流式生成': ['badge-gw', Waves],
  '保存作品': ['badge-r', Database], '写后核验': ['group-purple', ClipboardCheck], '刷新回读': ['role-api', BookOpen],
  '日志采集': ['group-blue', Signal],
};
const label = (t: Ticket) => t.task ? taskCode(t.task) : t.key.startsWith('LOG-') ? 'LOG-' + t.key.slice(-6) : '#' + t.key;
const summary = (t: Ticket, now: number) => {
  if (stageOf(t, now) === 'restored') return sec(t.closed! - t.opened);
  if (checks(t, now)) return '复测 1/2';
  if (t.method === 'manual') return '需人工';
  if (t.method === 'observe') return t.staticCheck ? '静态盘查' : t.current?.taken ? '已接手' : '待接手';
  return t.started && now >= t.started ? t.action : t.staticCheck ? '静态盘查' : '实时发现';
};

function Checkpoints({ cells, at, uncertain, incident }: { cells: Cell[]; at: number; uncertain?: boolean; incident?: Ticket }) {
  const confirmed = (stage: string) => cells.filter(c => c.track.marks.some(m => m.step === stage && m.tone === 'normal' && m.at <= at));
  const saves = confirmed(stepName.save);
  const verified = confirmed(stepName.verify);
  const read = confirmed(stepName.readback);
  const pending = cells.some(c => c.tone !== 'normal');
  const checkpoints = [[stepName.save, saves], [stepName.verify, verified], [stepName.readback, read]] as const;
  if (incident) {
    const phase = stageOf(incident, at);
    const result = checks(incident, at);
    const reader = incident.area === '日志采集';
    const state = phase === 'restored' ? (reader ? '日志采集已恢复' : '创作链路已恢复')
      : result === 1 ? '首次复测通过，等待第二次确认' : incident.title;
    const readerStatus = {
      restored: '连续两次独立读取成功。未改写作品，原有任务的核验结果保持不变。',
      working: '感知进程正在重新读取日志。两次读取都成功，才会确认采集恢复。',
      waiting: '感知进程将自动重查只读数据源。重复失败仍归入同一事件。',
    };
    const reason = reader && incident.method === 'auto' ? readerStatus[phase] : incident.reason;
    return <section className="mh-guard" data-phase={phase}>
      <header><ShieldCheck size={20} /><div><h3>{state}</h3><p>{reason}</p></div></header>
      <div>
        <div><span>发现时间</span><strong>{stamp(incident.opened)}</strong></div>
        <div><span>{reader ? '重新采集' : '处置进度'}</span><strong>{reader ? incident.attempts : summary(incident, at)}{reader && <small> 次</small>}</strong></div>
        <div><span>连续复测</span><strong>{result}<small> / 2 次通过</small></strong></div>
      </div>
    </section>;
  }
  return <section className="mh-guard">
    <header><ShieldCheck size={20} />
      <div><h3>{uncertain ? '信号不完整，暂不判断恢复' : !cells.length ? '等待创作信号' : pending ? '仍在观察，暂未触发处置' : '本批任务均已通过'}</h3>
        <p>只在有异常证据时处置。创作链路需连续两笔独立任务通过才能确认恢复。</p>
      </div>
    </header>
    <div>{checkpoints.map(([step, rows]) =>
      <div key={step}><span>{step}</span><strong>{rows.length}<small> 笔通过</small></strong></div>)}</div>
  </section>;
}

type Filter = 'all' | 'auto' | 'manual';
export function Queue({ tickets, at, inspect, highlight, link, motion, noSource = false, controls, tracked, cells, uncertain }: {
  tickets: Ticket[]; at: number; inspect(data: Inspect): void; highlight?: number; link(id?: number): void;
  motion: boolean; noSource?: boolean; controls?: ReactNode; tracked?: Ticket; cells: Cell[]; uncertain?: boolean;
}) {
  const [filter, choose] = useState<Filter>('all');
  const [area, narrow] = useState('');
  const [menu, open] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const [rank, sort] = useState<'progress' | 'new' | 'old'>('progress');
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => { if (!popup.current?.contains(e.target as Node)) open(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { open(false); e.preventDefault(); e.stopPropagation(); } };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape, true); };
  }, [menu]);
  const active = tickets.filter(t => t.opened <= at);
  const groups = Array.from(new Set(active.map(t => t.area))).sort();
  const manual = (t: Ticket) => t.method !== 'auto' && stageOf(t, at) !== 'restored';
  const columns: Record<Phase, Ticket[]> = { waiting: [], working: [], restored: [] };
  const phaseTime = (t: Ticket, phase: Phase) => (phase === 'restored' ? t.closed : phase === 'working' ? t.started : t.opened) ?? 0;
  for (const t of active) {
    if (t !== tracked && (filter === 'manual' && !manual(t) || filter === 'auto' && t.method !== 'auto' || area && t.area !== area)) continue;
    columns[stageOf(t, at)].push(t);
  }
  for (const phase of phases) {
    columns[phase].sort((a, b) => {
      if (a === tracked || b === tracked) return a === tracked ? -1 : 1;
      if (rank === 'progress' && phase === 'working') {
        // First-pass successes are closest to a decision. Keep them in view until the next check.
        const one = checks(a, at), two = checks(b, at);
        if (one !== two) return two - one;
        if (one) return a.first! - b.first!;
      }
      const ascending = rank === 'old' || rank === 'progress' && phase === 'waiting';
      return (phaseTime(a, phase) - phaseTime(b, phase)) * (ascending ? 1 : -1);
    });
  }
  if (rank === 'progress' && filter === 'all' && !area) {
    // Put one example of each blocked action first. Keep every duplicate accessible in this lane.
    const represented = new Set<string>();
    const deferred: Ticket[] = [];
    const leading = columns.waiting.filter(t => {
      if (t === tracked || t.method !== 'manual') return true;
      if (represented.has(t.title)) { deferred.push(t); return false; }
      represented.add(t.title);
      return true;
    });
    columns.waiting = leading.concat(deferred);
  }
  const signature = phases.map(p => columns[p].map(t => t.key).join(',')).join('/');
  const board = useCardMotion(signature, motion, tracked?.key);
  useEffect(() => {
    if (!tracked) return;
    const card = board.current?.querySelector<HTMLButtonElement>('button[data-follow][data-case]');
    if (card?.parentElement) card.parentElement.scrollTop = 0;
  }, [tracked?.key, tracked && stageOf(tracked, at), board]);
  const blank = !active.length ? ['等待异常信号', '暂无处置任务', '暂无复测结果'] : ['当前没有待处理项', '没有任务正在处置', '尚无恢复记录'];
  return <div className="mh-heal">
    <div className="mh-top">
      <div className="mh-title"><span>MAP <i>/</i> 文学创作</span><h2>自愈系统</h2></div>
      <div className="mh-tabs">{([['all', '全部'], ['auto', '自动处置'], ['manual', '需人工']] as const).map(([value, text]) =>
        <button key={value} onClick={() => choose(value)} aria-pressed={filter === value}>{text}
          {value === 'manual' && <b>{active.filter(manual).length}</b>}
        </button>)}</div>
      <div className="mh-tools">
        <div className="mh-flyout" ref={popup}>
          <button className="mh-btn" onClick={() => open(!menu)} aria-expanded={menu} data-filtered={!!area || undefined}>
            <ListFilter size={16} />{area || '筛选'}<ChevronDown size={13} />
          </button>
          {menu && <div className="mh-pop">
            <small>按触手筛选</small>
            {['', ...groups].map(name => <button key={name} aria-pressed={area === name}
              onClick={() => { narrow(name); open(false); }}>{name || '全部触手'}{name === area && <Check size={14} />}</button>)}
            <small>每列排序</small>
            {(['progress', 'new', 'old'] as const).map(k => <button key={k} onClick={() => { sort(k); open(false); }}
              aria-pressed={rank === k}>{k === 'progress' ? '按处置进度' : k === 'new' ? '最新在前' : '最早在前'}{rank === k && <Check size={14} />}</button>)}
          </div>}
        </div>
        {controls}
      </div>
    </div>
    {active.length <= 3 && !noSource && <Checkpoints cells={cells} at={at} uncertain={uncertain}
      incident={tracked ?? active.find(t => stageOf(t, at) !== 'restored') ?? active[0]} />}
    <div className="mh-board" ref={board} data-following={tracked ? true : undefined} onPointerLeave={() => link()}>
      {phases.map((phase, i) => {
        const Icon = glyphs[phase];
        const items = columns[phase];
        return <section key={phase} className="mh-lane" data-phase={phase}>
          <header><Icon size={16} /><h3>{phase === 'working' && items.some(t => t.method !== 'auto') ? '处置中' : stateText[phase]}</h3>
            <b>{noSource ? '—' : items.length}</b>
            <span>{phase === 'waiting' ? <Radio /> : phase === 'working' ? <RefreshCcw /> : <ShieldCheck />}</span>
          </header>
          <div className="mh-queue">
            {items.map(t => {
              const [color, Group] = areas[t.area] ?? ['group-blue', Radio];
              return <button key={t.key} className="mh-ticket" data-case={t.key} data-phase={phase}
                data-lit={highlight && highlight === t.task ? true : undefined} data-follow={t === tracked || undefined}
                onClick={() => inspect({ ticket: t })} onPointerEnter={() => link(t.task)} onPointerLeave={() => link()}
                style={{ '--chip': 'hsl(var(--' + color + '))' } as CSSProperties}>
                <span className="mh-ticket-id">{t === tracked && <Crosshair size={14} />}<code>{label(t)}</code>
                  {t.method === 'manual' && phase === 'waiting' && <UserRound size={13} />}<span className="mh-orb"><Group /></span></span>
                <strong><Icon /> <span>{t.title}</span></strong>
                <span className="mh-ticket-bottom"><Signal className="mh-level" /><em><i />{t.area}</em>
                  <small data-manual={t.method !== 'auto' || undefined}>{summary(t, at)}</small></span>
              </button>;
            })}
            {!items.length && <p className="mh-empty">{noSource ? '等待接入' : filter !== 'all' || area ? '没有匹配的任务' : blank[i]}</p>}
          </div>
        </section>;
      })}
    </div>
  </div>;
}

export function Inspector({ track, ticket, at, close, exercise, duty, follow }: {
  track?: Track; ticket?: Ticket; at: number; close(): void; exercise: boolean; duty?: ReactNode; follow?(): void;
}) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const prior = document.activeElement;
    const siblings = [...(back.current?.closest('.mh')?.children ?? [])].filter((el): el is HTMLElement =>
      el instanceof HTMLElement && !el.classList.contains('mh-overlay'));
    for (const el of siblings) el.inert = true;
    back.current?.focus({ preventScroll: true });
    return () => {
      for (const el of siblings) el.inert = false;
      if (prior instanceof HTMLElement && prior.isConnected) prior.focus({ preventScroll: true });
    };
  }, []);
  const rows = useMemo(() => {
    const timeline = [...(track?.marks ?? [])];
    if (ticket && !exercise) timeline.push(...eventsFor(ticket));
    return timeline.filter(e => e.at <= at).sort((a, b) => a.at - b.at);
  }, [ticket, track, at, exercise]);
  const phase = ticket && stageOf(ticket, at);
  const since = rows[0]?.at ?? at;
  const current = rows.at(-1);
  return <div className="mh-overlay" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <aside className="mh-detail" role="region" aria-label="任务详情">
      <header><button ref={back} onClick={close}><ArrowLeft size={17} />返回看板</button>
        <span>{exercise ? '隔离演练' : track?.probe ? '独立探针' : '只读采集'}</span>
        <button className="mh-btn" aria-label="关闭任务详情" onClick={close}><X size={17} /></button>
      </header>
      <div className="mh-d-body">
        <code>{ticket ? label(ticket) : track && taskCode(track.id)}</code>
        <h2>{ticket?.title ?? (track?.draft ? '草稿保存' : '文学创作')}</h2>
        <p>{ticket?.reason ?? (current?.step + ' · ' + current?.result)}</p>
        {ticket && <div className="mh-result" data-phase={phase}>
          <ShieldCheck size={20} />
          <div><strong>{ticket.method === 'auto' ? ticket.action : ticket.method === 'manual' ? '转人工核查' : '值班核查'}</strong>
          <p>{phase === 'restored' ? '两次复测通过，' + sec(ticket.closed! - ticket.opened) + ' 后恢复'
            : ticket.method === 'manual' && !ticket.started ? '停止自动操作，等待人工确认' : ticket.detail || summary(ticket, at)}</p></div>
          {ticket.method !== 'manual' && <b>{checks(ticket, at)}/2</b>}
        </div>}
        {follow && phase !== 'restored' && <button className="mh-follow-btn" onClick={follow}><Crosshair size={16} />跟随这次处置</button>}
        <h3><History size={16} />信号与处置记录</h3>
        <ol>{rows.map((row, i) => <li key={i} data-tone={row.tone}>
          <time>{stamp(row.at)}.{String(row.at % 1000).padStart(3, '0')}</time><i />
          <div><strong>{row.step}</strong>　{row.result}</div>
          <small>{i ? '+' + sec(row.at - since) : <Clock3 size={14} />}</small>
        </li>)}</ol>
        {ticket?.attempts !== undefined && <p>已完成 {ticket.attempts} 次重新采集，包含复测。</p>}
        {exercise && <p className="mh-note"><AlarmClock size={15} />隔离探针使用模拟时钟，无线上写入或通知。</p>}
        {duty}
        {phase === 'restored' && <div className="mh-done"><CircleDot size={15} />已复测恢复</div>}
      </div>
    </aside>
  </div>;
}
