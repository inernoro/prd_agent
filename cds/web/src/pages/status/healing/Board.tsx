import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowDown, Pause, Play, Radio, TriangleAlert } from 'lucide-react';
import type { PerceptionView, PerceptionCase } from '../../../../../src/shared/perception-duty';
import { currentCell, fromView, type Cell, type Source, stamp } from './model';
import { SourcePicker, type SignalMode } from './SourcePicker';
import { Signals, type Inspect } from './Signals';
import { Inspector, Queue } from './Queue';
import './board.css';

const feedIssues = {
  off: '尚未接入文学创作', missing: '找不到日志，正在重新采集', partial: '部分信号缺失',
  timeout: '采集超时，等待重新读取', invalid: '采集失败，请核对只读接口', stale: '信号已过期，等待重新采集', ok: '',
};

type BoardProps = {
  view?: PerceptionView; issue?: string; retry?(): void; reduced?: boolean;
  mode: Exclude<SignalMode, 'deployment'>; onMode(value: SignalMode): void;
  duty?(item: PerceptionCase): ReactNode;
};

export function Board({ view, issue, onMode, retry, mode, reduced, duty }: BoardProps) {
  const [following, follow] = useState<string>();
  const [selection, inspect] = useState<Inspect>();
  const [highlight, link] = useState<number>();
  const [reading, hold] = useState<{ view: PerceptionView; at: number }>();
  const [now, setNow] = useState(Date.now);
  const probe = mode === 'probe';
  const stopped = !!reading;
  const snapshot = reading?.view ?? view;
  const at = reading?.at ?? now;
  const live = snapshot?.literary;
  // Pausing the visual clock must not extend the lifetime of a reading or a duty action.
  const expired = !snapshot || now >= snapshot.expiresAt;
  const unavailable = expired || !view || !live || live.feed === 'off';
  const message = issue || (expired && snapshot ? '感知结果已过期，等待重新采集' : !live
    ? '未读取到感知进程的信号，请检查只读挂载。' : live.issue === 'access' ? '信号读取未获授权，请检查只读身份' :
      live.feed === 'ok' && now - live.at > 45000 ? feedIssues.stale : feedIssues[live.feed]);
  const source = useMemo<Source>(() => {
    if (!snapshot?.literary || unavailable) return { tracks: [], tickets: [] };
    const real = fromView(snapshot);
    const tracks = real.tracks.filter(t => t.probe === probe);
    const total = snapshot.literary.lanes.filter(l => (l.origin === 'probe') === probe).reduce((n, l) => n + l.tasks, 0);
    return { tracks, incomplete: total > tracks.length,
      tickets: real.tickets.filter(t => t.area === '日志采集' || t.area.startsWith('探针') === probe) };
  }, [snapshot, unavailable, probe]);
  const done = useMemo(() => source.tickets.filter(t => t.method === 'auto' && t.closed).map(t => t.closed!).sort((a, b) => a - b), [source]);
  const cells = useMemo(() => source.tracks.map(t => currentCell(t, at)).filter((c): c is Cell => !!c).slice(-1000), [source, at]);
  const tracked = following ? source.tickets.find(t => t.key === following && t.opened <= at) : undefined;
  const close = useCallback(() => { inspect(undefined); link(undefined); }, []);
  const resume = useCallback(() => { setNow(Date.now()); hold(undefined); }, []);
  const toggle = useCallback(() => {
    if (selection || unavailable || !view) return;
    if (stopped) resume();
    else hold({ view, at: Date.now() });
  }, [selection, stopped, unavailable, view, resume]);
  useEffect(() => {
    if (unavailable) { close(); follow(undefined); hold(undefined); }
  }, [unavailable, close]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selection) { e.preventDefault(); e.stopPropagation(); close(); }
      if (e.code === 'Space' && !e.repeat && !(e.target as HTMLElement)?.closest('input,select,button,textarea')) {
        e.preventDefault(); toggle();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selection, close, toggle]);
  const open = (item: Inspect) => {
    if (unavailable || !view) return;
    if (!reading) hold({ view, at: Date.now() });
    inspect(item);
    link(undefined);
  };
  const track = selection && ('track' in selection ? selection.track : source.tracks.find(t => t.id === selection.ticket.task));
  const candidate = selection && 'ticket' in selection ? selection.ticket : track?.ticket;
  const ticket = candidate && candidate.opened <= at ? candidate : undefined;
  const fresh = ticket?.current && !issue && !expired && view && view.expiresAt > now &&
    view.cases.find(c => c.id === ticket.current?.id && c.observedAt === ticket.current?.observedAt);
  return <div className="mh" data-reduced={reduced || undefined} data-stopped={stopped || undefined}>
    <div className="mh-sense">
      <div className="mh-top">
        <div className="mh-title"><span>MAP <i>/</i> 文学创作</span>
          <div><h1>感知系统</h1>
            <SourcePicker mode={mode} onMode={onMode} unavailable={!!message} isolated={snapshot?.isolated} />
          </div>
        </div>
        <button className="mh-jump" onClick={e => e.currentTarget.closest('.mh')?.querySelector('.mh-heal')?.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth' })}>
          自愈<ArrowDown size={13} /></button>
        <div className="mh-tools">
          <div className="mh-group">
            <button title={stopped ? '继续' : '暂停画面'} aria-label={stopped ? '继续' : '暂停画面'}
              disabled={unavailable} onClick={toggle}>
              {stopped ? <Play size={16} /> : <Pause size={16} />}
            </button>
          </div>
          <div className="mh-clock"><span>{stopped ? '已暂停' : '近 15 分钟'}</span>
            <time>{stamp(at)}</time><Radio size={14} /></div>
        </div>
      </div>
      {message && <div className="mh-alert"><TriangleAlert size={16} />{message}
        {retry && <button onClick={() => { resume(); retry(); }}>重新读取</button>}</div>}
      {unavailable ? <div className="mh-no-data"><Radio size={34} /><h2>等待文学创作信号</h2>
        <p>感知进程恢复采集后，这里会显示每笔任务的实际状态。</p></div>
        : <Signals source={source} cells={cells} at={at} inspect={open} highlight={highlight} link={link}
          tracked={tracked} unfollow={() => follow(undefined)} done={done} />}
    </div>
    <Queue tickets={source.tickets} at={at} inspect={open} highlight={highlight} link={link}
      motion={!stopped && !reduced} tracked={tracked} cells={cells} noSource={unavailable} uncertain={!!message} />
    {selection && !unavailable && <Inspector track={track} ticket={ticket} at={at} close={close}
      follow={ticket?.task && tracked?.key !== ticket.key ? () => {
        follow(ticket.key); close(); resume();
      } : undefined}
      isolated={snapshot?.isolated} duty={fresh && duty?.(fresh)} />}
  </div>;
}
