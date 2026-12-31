import { GitMerge, MemoryStick, Network } from 'lucide-react';
import type { ReactNode } from 'react';
import { roles, stamp } from './startup';

type Point = { at: number; roles: string[]; need: number | null; free?: number | null };
type MatrixProps = { samples: Point[]; picker?: ReactNode };
const columns = 16;

export function QueueMatrix({ samples, picker }: MatrixProps) {
  const recent = samples.slice(-columns);
  const last = recent.at(-1)!;
  const waiting = last.roles;
  const tone = waiting.length ? 'warn' : 'signal';
  const names = Object.keys(roles).filter(key => key !== 'other' || recent.some(r => r.roles.includes(key)));
  const linkActive = (name: string) => waiting.includes(name);
  return <section className="mh-panel st-services" data-tone={tone}>
    <div className="st-label"><strong><Network />同一部署 · 启动队列</strong>{picker ?? <span>每列一次采样</span>}</div>
    <div className="st-table">
      <div className="st-rows" style={{ gridTemplateRows: 'repeat(' + names.length + ',1fr)' }}>
        {names.map((key, i) => {
          const blocked = waiting.includes(key);
          return <div className="st-service" key={key} data-tone={blocked ? 'warn' : 'muted'}>
            <span><i>{String(i + 1).padStart(2, '0')}</i>{roles[key]}</span>
            <div className="st-cells st-queue-cells" style={{ gridTemplateColumns: 'repeat(' + columns + ',1fr)' }}>
              {recent.map(p => <i key={p.at} data-tone="warn" data-lit={p.roles.includes(key) || undefined}
                data-missing={p.free === null || undefined} data-latest={p === last && blocked || undefined}
                title={stamp(p.at) + ' · ' + (p.free === null ? '缺少读数' : p.roles.includes(key) ? '等待内存' : '未见排队')}/>)}
            </div>
            <b>{blocked ? '等内存' : '未排队'}</b>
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
          <span><GitMerge/></span>
          <b>{waiting.length} 项</b>
          <small>等内存</small>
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
