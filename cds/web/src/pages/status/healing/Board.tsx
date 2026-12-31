import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ChevronDown, Pause, Play, Radio, RotateCcw, TriangleAlert } from 'lucide-react';
import type { PerceptionView, PerceptionCase } from '../../../../../src/shared/perception-duty';
import { beginning, exercise, finish } from './exercise';
import { currentCell, fromView, type Cell, type Source, stamp } from './model';
import { Signals, type Inspect } from './Signals';
import { Inspector, Queue } from './Queue';
import './board.css';

const feedIssues = {
  off: '尚未接入文学创作', missing: '找不到日志，正在重新采集', partial: '部分信号缺失',
  timeout: '采集超时，等待重新读取', invalid: '采集失败，请核对只读接口', stale: '信号已过期，等待重新采集', ok: '',
};
export type Replay = { label: string; source: Source; begin: number; end: number; speed: number };
export type BoardProps = {
  view?: PerceptionView; issue?: string; onMode?(exercise: boolean, probe: boolean): void; retry?(): void; initialProbe?: boolean;
  onStartup?(mode: string): void;
  demo: boolean; history?: Replay; reduced?: boolean; tools?: ReactNode;
  duty?(item: PerceptionCase): ReactNode;
};

export function Board({ view, issue, onMode, onStartup, retry, demo, history, reduced, tools, duty, initialProbe }: BoardProps) {
  const [following, follow] = useState<string>();
  const [paused, pause] = useState(false);
  const [selection, inspect] = useState<Inspect>();
  const [highlight, link] = useState<number>();
  const [speed, setSpeed] = useState(demo ? 1 : history?.speed ?? 1);
  const [probe, chooseProbe] = useState(initialProbe ?? false);
  const [reading, hold] = useState<PerceptionView>();
  const replay = demo || !!history;
  const begin = demo ? beginning : history?.begin ?? 0;
  const end = demo ? finish : history?.end ?? 0;
  const [at, seek] = useState(() => replay ? begin : Date.now());
  const finished = replay && at >= end;
  const stopped = paused || !!selection || finished;
  const snapshot = !replay && stopped && view ? reading : view;
  const live = snapshot?.literary;
  const expired = !replay && (!snapshot || Date.now() >= snapshot.expiresAt);
  const unavailable = !replay && (expired || !live || live.feed === 'off');
  const message = replay ? '' : issue || (expired && snapshot ? '感知结果已过期，等待重新采集' : !live
    ? '未读取到感知进程的信号，请检查只读挂载。' : live.issue === 'access' ? '信号读取未获授权，请检查只读身份' :
      live.feed === 'ok' && at - live.at > 45000 ? feedIssues.stale : feedIssues[live.feed]);
  const source = useMemo<Source>(() => {
    if (demo) return exercise();
    if (history) return history.source;
    if (!snapshot || unavailable) return { tracks: [], tickets: [] };
    const real = fromView(snapshot);
    const tracks = real.tracks.filter(t => t.probe === probe);
    const total = snapshot.literary!.lanes.filter(l => (l.origin === 'probe') === probe).reduce((n, l) => n + l.tasks, 0);
    return { tracks, incomplete: total > tracks.length,
      tickets: real.tickets.filter(t => t.area === '日志采集' || t.area.startsWith('探针') === probe) };
  }, [demo, history, snapshot, unavailable, probe]);
  const done = useMemo(() => source.tickets.filter(t => t.method === 'auto' && t.closed).map(t => t.closed!).sort((a, b) => a - b), [source]);
  const cells = useMemo(() => source.tracks.map(t => currentCell(t, at)).filter((c): c is Cell => !!c).slice(-1000), [source, at]);
  const tracked = following ? source.tickets.find(t => t.key === following && t.opened <= at) : undefined;
  const restart = () => { follow(undefined); seek(begin); pause(false); link(undefined); };
  useEffect(() => {
    if (unavailable) { inspect(undefined); link(undefined); follow(undefined); hold(undefined); pause(false); }
  }, [unavailable]);
  const action = useRef<() => void>(() => {});
  action.current = () => {
    if (selection) return;
    if (finished) { restart(); return; }
    if (!paused) hold(view);
    else if (!replay) seek(Date.now());
    pause(!paused);
  };
  useEffect(() => {
    if (stopped) return;
    let last = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now(), delta = now - last;
      last = now;
      if (document.hidden && replay) return;
      seek(t => replay ? Math.min(end, t + Math.round(delta * speed)) : Date.now());
    }, replay ? 100 : 500);
    return () => clearInterval(timer);
  }, [replay, end, speed, stopped]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selection) { e.preventDefault(); e.stopPropagation(); inspect(undefined); link(undefined); }
      if (e.code === 'Space' && !e.repeat && !(e.target as HTMLElement)?.closest('input,select,button,textarea')) {
        e.preventDefault(); action.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selection]);
  const open = (item: Inspect) => {
    if (!paused) hold(view);
    inspect(item);
    link(undefined);
  };
  const track = selection && ('track' in selection ? selection.track : source.tracks.find(t => t.id === selection.ticket.task));
  const candidate = selection && 'ticket' in selection ? selection.ticket : track?.ticket;
  const ticket = candidate && candidate.opened <= at ? candidate : undefined;
  const fresh = ticket?.current && !issue && !expired && view?.cases.find(c => c.id === ticket.current?.id && c.observedAt === ticket.current?.observedAt);
  const mode = demo ? '隔离演练' : history?.label ?? (view?.isolated ? '隔离演练' : probe ? '独立探针' : '实际业务');
  const changeMode = (next: string) => {
    if (next === 'deployment' || next === 'memory' || next === 'queue') { onStartup?.(next); return; }
    chooseProbe(next === 'probe'); follow(undefined); pause(false); hold(undefined); link(undefined);
    if ((next === 'exercise') !== demo) onMode?.(next === 'exercise', next === 'probe');
  };
  const close = () => { inspect(undefined); link(undefined); };
  return <div className="mh" data-reduced={reduced || undefined} data-stopped={stopped || undefined}>
    <div className="mh-sense">
      <div className="mh-top">
        <div className="mh-title"><span>MAP <i>/</i> 文学创作{history && !demo && <> <i>/</i> {new Date(begin).toLocaleDateString('zh-CN')}</>}</span>
          <div><h1>感知系统</h1>
            <label className="mh-source" data-off={!!message || undefined} title="切换信号来源">
              <i />{mode}<ChevronDown size={13} />
              <select aria-label="信号来源" value={demo ? 'exercise' : probe ? 'probe' : 'business'} onChange={e => changeMode(e.target.value)}>
                <option value="business">{history?.label ?? '实际业务'}</option>
                {!history && <option value="probe">独立探针</option>}
                <option value="exercise">隔离演练</option>
                {onStartup && <><option value="deployment">部署 · 实时队列</option><option value="memory">部署 · 内存不足实录</option><option value="queue">部署 · 预警实测</option></>}
              </select>
            </label>
          </div>
        </div>
        <button className="mh-jump" onClick={e => e.currentTarget.closest('.mh')?.querySelector('.mh-heal')?.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth' })}>
          自愈<ArrowDown size={13} /></button>
        <div className="mh-tools">
          <div className="mh-group">
            {replay && <button title="重新播放" aria-label="重新播放" onClick={restart}><RotateCcw size={16} /></button>}
            <button title={stopped ? '继续' : '暂停画面'} aria-label={stopped ? '继续' : '暂停画面'} onClick={() => action.current()}>
              {stopped ? <Play size={16} /> : <Pause size={16} />}
            </button>
            {replay && <button className="mh-speed" aria-label="切换播放速度" onClick={() => setSpeed(v => v === 1 ? 2 : v === 2 && !demo ? history?.speed ?? 1 : v === 2 ? .5 : 1)}>{speed}×</button>}
          </div>
          <div className="mh-clock"><span>{finished ? '已结束' : stopped ? '已暂停' : replay ? '回放' : '近 15 分钟'}</span>
            <time>{stamp(at)}</time>{!replay && <Radio size={14} />}</div>
        </div>
      </div>
      {message && <div className="mh-alert"><TriangleAlert size={16} />{message}
        {retry && <button onClick={() => { pause(false); retry(); }}>重新读取</button>}
        <button onClick={() => changeMode('exercise')}>查看隔离演练</button></div>}
      {unavailable ? <div className="mh-no-data"><Radio size={34} /><h2>等待文学创作信号</h2>
        <p>感知进程恢复采集后，这里会显示每笔任务的实际状态。</p></div>
        : <Signals key={mode} source={source} cells={cells} at={at} inspect={open} highlight={highlight} link={link}
          tracked={tracked} unfollow={() => follow(undefined)} done={done} initialSpan={history && !demo ? 300 : 100} />}
      {replay && <input className="mh-scrub" aria-label="回放进度" type="range" min={begin} max={end} value={at}
        style={{ backgroundSize: (at - begin) / (end - begin) * 100 + '% 100%' }}
        onChange={e => { follow(undefined); seek(Number(e.currentTarget.value)); pause(true); }} />}
    </div>
    <Queue key={mode} tickets={source.tickets} at={at} inspect={open} highlight={highlight} link={link}
      motion={!stopped && !reduced} tracked={tracked} cells={cells} noSource={unavailable} uncertain={!!message} controls={tools} />
    {selection && (replay || !unavailable) && <Inspector track={track} ticket={ticket} at={at} close={close}
      follow={ticket?.task && tracked?.key !== ticket.key ? () => {
        follow(ticket.key); close(); pause(false); if (!replay) seek(Date.now());
      } : undefined}
      exercise={demo} duty={!replay && fresh && duty?.(fresh)} />}
  </div>;
}
