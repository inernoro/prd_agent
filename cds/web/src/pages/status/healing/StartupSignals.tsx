import { Boxes, ChevronRight, CircleCheck, Clock3, GitMerge, MemoryStick, Network, Radio, Server } from 'lucide-react';
import type { ReactNode } from 'react';
import { PublicChecks } from './StartupActions';
import { budget, count, earliestWindow, first, roles, span, stamp, trace, wave, type Frame, type Tone } from './startup';

export function Metric({ label, value, unit, tone, icon }: {
  label: string; value: ReactNode; unit?: ReactNode; tone: Tone; icon: ReactNode;
}) {
  return <div className="mh-panel st-metric" data-tone={tone}>
    <span>{label}{icon}</span><b>{value}<small>{unit}</small></b>
  </div>;
}

function Services({ data }: { data: Frame }) {
  const { at, samples, active, expired, done } = data;
  const hasQueue = samples.length > 0;
  const finished = Math.max(...trace.services.map(s => s.done));
  const elapsed = (t: number) => 100 * Math.max(0, t - trace.accepted) / (finished - trace.accepted);
  const checked = at >= trace.ended;
  const color = active ? checked ? 'ok' : 'signal' : expired ? 'bad' : hasQueue ? 'warn' : 'muted';
  return <section className="mh-panel st-services" data-tone={color}>
    <div className="st-label"><strong><Network />{active ? '服务启动' : '服务关联'}</strong>
      <span>{active ? '按部署事件计时' : '一列对应一次队列采样'}</span>
    </div>
    <div className="st-table">
      <div className="st-rows">
        {trace.services.map((row, i) => {
          const dependent = row.role === 'llmgw-web';
          const ready = at >= row.done;
          const starting = at >= row.started;
          const state: Tone = active ? ready ? 'ok' : starting ? 'signal' : 'muted'
            : at >= row.error ? 'bad' : hasQueue && !dependent ? 'warn' : 'muted';
          const name = roles[row.role];
          const complete = active && ready;
          return <div className="st-service" key={row.role} data-tone={state} title={row.role}>
            <span><i>{String(i + 1).padStart(2, '0')}</i>{name}</span>
            {active ? <div className="st-duration">
              {starting && <i style={{ left: elapsed(row.started) + '%',
                width: (elapsed(Math.min(at, row.done)) - elapsed(row.started)) + '%' }} />}
            </div> : <div className="st-cells" aria-label={name + ' 的内存受阻样本'}>
              {trace.samples.map(([time], column) => <i key={time} data-lit={!dependent && column < samples.length || undefined}
                data-latest={!dependent && column === samples.length - 1 && !expired || undefined} />)}
            </div>}
            <b>{active ? complete ? '已启动' : starting ? '启动中' : '等待中' :
              at >= row.error ? dependent ? '产物待核' : '已超时' : dependent ? '下一批' : hasQueue ? '等内存' : '待观测'}</b>
          </div>;
        })}
      </div>
      <div className="st-links">
        <svg viewBox="0 0 100 300" preserveAspectRatio="none" aria-hidden="true">
          {trace.services.map((row, i) => {
            const y = 25 + i * 50;
            const lit = active ? at >= row.done : hasQueue && row.role !== 'llmgw-web';
            const path = 'M0 ' + y + ' C 52 ' + y + ' 40 150 100 150';
            return <g key={i}><path d={path} className={lit ? 'lit' : ''} />
              {lit && <path key={active ? 'active' : samples.length} className="packet" d={path} pathLength={100} />}
            </g>;
          })}
        </svg>
        <div className="st-hub">
          <span>{checked ? <CircleCheck /> : active ? <Server /> : <GitMerge />}</span>
          <b>{active ? done + ' / 6' : hasQueue ? '5 个服务' : '等待信号'}</b>
          <small>{active ? checked ? '已运行' : '已启动' : hasQueue ? '同一部署' : '核对队列'}</small>
        </div>
      </div>
    </div>
    <div className="st-key">{active
      ? <><span>受理于 {stamp(trace.accepted)}</span><span>{checked ? '部署完成' : '按实际回执点亮'}</span></>
      : <><span><i />尚未采到阻塞</span><span><i className="lit" />启动内存不足</span>
        <span>{hasQueue ? samples.length + ' 次采样 · ' + samples.length * 5 + ' 条记录' : '尚无队列样本'}</span></>}
    </div>
  </section>;
}

function Timeline({ data }: { data: Frame }) {
  const { samples, expired, signal } = data;
  const wait = samples.at(-1)?.[1] ?? 0;
  const marker = trace.samples[0][1] / trace.seconds * 100;
  const amount = expired ? 100 : (wait / trace.seconds) * 100;
  return <section className="mh-panel st-chart" data-tone={expired ? 'bad' : signal ? 'warn' : 'signal'}>
    <div className="st-label"><strong><Clock3 />{!signal ? '启动等待窗口' : expired ? '原单等待时间' : '等待启动内存'}</strong>
      <span>{expired ? '超时终止' : signal ? '最近采样已等 ' + span(wait * 1000) : '等待首次采样'}</span></div>
    <div className="st-track">
      <div className="st-track-numbers"><span>入队</span>
        {signal && <b style={{ left: marker + '%' }}>{stamp(first)} 首次发现</b>}
        <span>20 分钟超时</span></div>
      <div className="st-track-line">
        <i style={{ width: amount + '%' }} />
        {samples.map(([time, sec]) => <em key={time} style={{ left: (sec / trace.seconds * 100) + '%' }} />)}
      </div>
      <div className="st-track-notes">{expired ? <><b>原单失败于 {stamp(trace.timeout)}</b>
        <span>7 次采样均为 0 MB</span></> : signal ? <><b>可用 0 MB</b>
          <span>单项申请 {trace.requested} MB ＋ 安全余量 {count(trace.headroom)} MB</span></>
          : <><b>容器数量超过参考值</b><span>需要检查具体排队原因</span></>}</div>
    </div>
  </section>;
}

export function CapacityChart({ samples, threshold, queued }: { samples: (number | null)[][]; threshold?: number; queued?: boolean }) {
  const highest = Math.max(threshold ?? 0, 512, ...samples.map(p => p[1] || 0)) * 1.17;
  return <section className="mh-panel st-chart" data-tone="signal">
    <div className="st-label"><strong><MemoryStick />启动预算内可用内存</strong>
      <span>{threshold ? (queued ? '单项启动门槛 ' : '重试门槛 ') + count(threshold) + ' MB' : '按采样顺序 · MB'}</span></div>
    <div className="st-hist">
      {samples.map(([time, free]) => <i key={time} title={stamp(time!) + '  ' + (free == null ? '无读数' : free + ' MB')}
        style={{ height: Math.max(1, 100 * (free ?? 0) / highest) + '%' }}
        data-tone={free == null ? 'muted' : threshold && free < threshold ? 'warn' : 'signal'} />)}
      {threshold && <b style={{ bottom: 100 * threshold / highest + '%' }} />}
    </div>
    <div className="st-scale"><span>{samples.length ? stamp(samples[0][0]!) : '暂无采样'}</span>
      <span>{samples.length > 1 && '按实际采样顺序'}</span><span>{samples.length > 1 && stamp(samples.at(-1)![0]!)}</span></div>
  </section>;
}

export function StartupSignals({ data, inspect }: { data: Frame; inspect(): void }) {
  const { signal, expired, at, events, active, liveBudget, external, done } = data;
  const recovering = at >= earliestWindow;
  const checked = at >= trace.ended;
  const waiting = at >= trace.serviceAt;
  return <>
    {!signal ? <div className="st-metrics">
      <Metric label="核验镜像" icon={<Boxes />} tone="ok" value="6" unit="/ 6" />
      <Metric label="运行容器" icon={<Server />} tone="warn" value={trace.containers[0]} unit={'/ ' + trace.containers[1]} />
      <Metric label="排队上限" icon={<Clock3 />} tone="normal" value="20" unit="分钟" />
    </div> : <div className="st-metrics">
      <Metric label={recovering ? active ? '重试前可用' : '复查时可用' : '预算内可用'} icon={<MemoryStick />} tone={recovering ? 'signal' : signal ? 'warn' : 'muted'}
        value={liveBudget == null ? '—' : count(liveBudget)} unit="MB" />
      <Metric label={recovering ? '并发启动门槛' : '单项启动门槛'} icon={<Boxes />} tone="normal"
        value={signal ? count(recovering ? wave : budget) : '—'} unit="MB" />
      <Metric label={active ? checked ? '运行服务' : '已启动' : expired ? '内存超时' : '内存受阻'} icon={<Server />}
        tone={active ? checked ? 'ok' : 'signal' : expired ? 'bad' : signal ? 'warn' : 'muted'}
        value={active ? done : signal ? 5 : '—'} unit={waiting ? '/ 6' : ''} />
    </div>}
    <Services data={data} />
    {at >= trace.denied ? <PublicChecks data={data} /> : recovering ? <CapacityChart samples={data.capacity} threshold={wave} /> : <Timeline data={data} />}
    <section className="st-events mh-panel">
      <div className="st-label"><strong><Radio />关联日志</strong><button onClick={inspect}>
        {external.length ? '核对公网结果' : '查看时间线'}<ChevronRight /></button></div>
      <div className="st-log">{events.slice(0, 5).map(e =>
        <div key={e.at + e.source + e.text} data-tone={e.tone}>
          <time>{stamp(e.at)}</time><span>{e.source}</span><span>{e.text}</span><em>{e.value}</em>
        </div>)}</div>
    </section>
  </>;
}
