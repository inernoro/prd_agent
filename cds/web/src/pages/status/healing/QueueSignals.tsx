import { Boxes, ChevronRight, CircleCheck, GitMerge, MemoryStick, Network, Radio, Server } from 'lucide-react';
import type { ReactNode } from 'react';
import { job, type Snapshot } from './followup';
import { count, roles, stamp } from './startup';
import { Metric } from './StartupSignals';

type Point = { at: number; roles: string[]; need: number | null; free?: number | null };
type MatrixProps = { samples: Point[]; done?: string[]; finished?: boolean; at?: number; picker?: ReactNode };
const columns = 16;

export function QueueMatrix({ samples, done = [], finished, at, picker }: MatrixProps) {
  const recent = samples.slice(-columns);
  const last = recent.at(-1)!;
  const waiting = last.roles;
  const tone = finished ? 'ok' : waiting.length ? 'warn' : 'signal';
  const names = Object.keys(roles).filter(key => key !== 'other' || recent.some(r => r.roles.includes(key)));
  const linkActive = (name: string) => finished || waiting.includes(name);
  return <section className="mh-panel st-services" data-tone={tone}>
    <div className="st-label"><strong><Network />同一部署 · 启动队列</strong>{picker ?? <span>每列一次采样</span>}</div>
    <div className="st-table">
      <div className="st-rows" style={{ gridTemplateRows: 'repeat(' + names.length + ',1fr)' }}>
        {names.map((key, i) => {
          const completed = done.includes(key);
          const blocked = waiting.includes(key);
          const next = at && job.services.some(s => s.role === key && s.start > at);
          return <div className="st-service" key={key} data-tone={completed ? 'ok' : blocked ? 'warn' : 'muted'}>
            <span><i>{String(i + 1).padStart(2, '0')}</i>{roles[key]}</span>
            <div className="st-cells st-queue-cells" style={{ gridTemplateColumns: 'repeat(' + columns + ',1fr)' }}>
              {recent.map(p => <i key={p.at} data-tone="warn" data-lit={p.roles.includes(key) || undefined}
                data-missing={p.free === null || undefined} data-latest={p === last && blocked || undefined}
                title={stamp(p.at) + ' · ' + (p.free === null ? '缺少读数' : p.roles.includes(key) ? '等待内存' : '未见排队')}/>)}
            </div>
            <b>{completed ? '已完成' : blocked ? '等内存' : next ? '下一批' : '未排队'}</b>
          </div>;
        })}
      </div>
      <div className="st-links">
        <svg viewBox="0 0 100 300" preserveAspectRatio="none" aria-hidden="true">
          {names.map((key, i) => {
            const y = (i + .5) * 300 / names.length;
            const d = 'M0 ' + y + ' C 52 ' + y + ' 40 150 100 150';
            return <g key={key}><path d={d} className={linkActive(key) ? 'lit' : ''}/>
              {linkActive(key) && <path key={last.at} className="packet" d={d} pathLength={100}/>}</g>;
          })}
        </svg>
        <div className="st-hub">
          <span>{finished ? <CircleCheck/> : <GitMerge/>}</span>
          <b>{finished ? '原单' : waiting.length + ' 项'}</b>
          <small>{finished ? '已完成' : '等内存'}</small>
        </div>
      </div>
    </div>
    <div className="st-key">
      <span><i/>未排队</span><span><i className="lit" data-tone="warn"/>等待内存</span>
      <span>{recent.length > 1 ? '最近 ' + recent.length + ' 次采样' : '首次采样'}</span>
    </div>
  </section>;
}

/** Draw the admission threshold as recorded per sample. A later reservation cannot change the past. */
export function BudgetSeries({ samples }: { samples: Point[] }) {
  const max = 1.12 * Math.max(...samples.flatMap(p => [p.need ?? 0, p.free ?? 0]), 1536);
  const height = (n: number) => (100 * n / max) + '%';
  return <section className="mh-panel st-chart" data-tone="signal">
    <div className="st-label"><strong><MemoryStick />启动预算内可用内存</strong><span>横线为当时的门槛</span></div>
    <div className="st-hist st-queue-hist">
      {samples.map(({ at, free, need }) =>
        <span key={at} title={stamp(at) + (free == null ? ' · 缺少读数' : ' · ' + free + ' MB 可用' + (need ? ' / 需要 ' + need + ' MB' : ''))}>
          {free == null ? <i data-missing/> : <i data-tone={need && free < need ? 'warn' : 'signal'} style={{ height: height(free) }}/>}
          {need != null && <b style={{ bottom: height(need) }}/>}
        </span>)}
    </div>
    <div className="st-scale"><span>{stamp(samples[0].at)}</span>
      <span>按采样顺序 · {samples.length} 次</span><span>{stamp(samples.at(-1)!.at)}</span></div>
  </section>;
}

export function QueueSignals({ data, inspect }: { data: Snapshot; inspect(): void }) {
  const { current: p, points, at, done, events } = data;
  const finished = at >= job.ended;
  return <>
    <div className="st-metrics">
      <Metric label="预算内可用" icon={<MemoryStick />} tone={p.free == null ? 'muted' : p.need ? 'warn' : 'signal'}
        value={p.free == null ? '缺测' : count(p.free)} unit={p.free != null ? 'MB' : ''}/>
      <Metric label={p.need ? '单项启动门槛' : '服务步骤完成'} icon={<Boxes />} tone={finished ? 'ok' : 'normal'}
        value={p.need ? count(p.need) : done.length} unit={p.need ? 'MB' : '/ 6'}/>
      <Metric label="本单等待内存" icon={<Server />} tone={p.roles.length ? 'warn' : 'normal'} value={p.roles.length} unit="项"/>
    </div>
    <QueueMatrix samples={points} done={done} finished={finished} at={at} />
    <BudgetSeries samples={points} />
    <section className="st-events mh-panel">
      <div className="st-label"><strong><Radio />实时采集记录</strong><button onClick={inspect}>核对原始时间<ChevronRight /></button></div>
      <div className="st-log">{events.slice(0, 5).map(e => <div key={e.at + e.source} data-tone={e.tone}>
        <time>{stamp(e.at)}</time><span>{e.source}</span><span>{e.text}</span><em>{e.value}</em>
      </div>)}</div>
    </section>
  </>;
}
