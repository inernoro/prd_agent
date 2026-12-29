import { useEffect, useState } from 'react';
import { apiUrl } from '@/lib/api';
import { ChevronDown, MemoryStick } from 'lucide-react';
import { otherCoolingCauses, type OtherCoolingCause, type MemoryBucket, validSleepEstimate, hasMemoryHistory, hasMemorySnapshot, type MemoryReport, type MemoryPeriod } from '../../../../src/shared/memory-progress';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import './memory-progress.css';

const ranges = { '1h':'1 小时', '24h':'24 小时', '7d':'7 天' };
const ram = (n: number) => Math.abs(n) < 1024 ? Math.round(n)+' MiB' : (n / 1024).toFixed(1)+' GiB';
const time = (at:number) => new Date(at).toLocaleString('zh-CN',{ month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false });

export function MemoryProgress({project,reload,range,select}:{
  project:string;reload:number;range:string|null;select:(period:string)=>void;
}) {
  const period = range === '1h' || range === '24h' || range === '7d' ? range : null;
  const query = new URLSearchParams({period:period ?? 'now'});
  if (project) query.set('project',project);
  const {data:raw, error, loading} = usePlanningRead<MemoryReport>('/api/speed/memory?' + query,reload);
  const data = hasMemorySnapshot(raw) ? raw : null;
  const malformedHistory = !!data && !!period && data.timeline !== null && !hasMemoryHistory(data.timeline);
  const badSleep = data?.current.sleep !== undefined && !validSleepEstimate(data.current.sleep);
  const broken = loading || error ? null : !data ? 'invalid-snapshot' : malformedHistory ? 'invalid-history' : badSleep ? 'invalid-sleep' : null;
  useEffect(() => {
    if (!broken) return;
    // A proxy can return HTTP 200 with a different shape. No browser URL, project, or payload.
    void fetch(apiUrl('/api/client-events'), {method:'POST', headers:{'Content-Type':'application/json'},
      credentials:'same-origin', referrerPolicy:'no-referrer', keepalive:true,
      body:JSON.stringify({type:'memory-report-invalid', message:broken})}).catch(() => undefined);
  }, [broken]);
  return <section className="sp-memory" data-memory-progress="" aria-label="内存与启动" aria-busy={loading}>
    <button type="button" className="sp-memory-toggle" aria-expanded={!!period}
      onClick={() => select(period ? '' : '1h')}>
      <span><MemoryStick size={17} />内存与启动</span>
      {data ? <>
        <strong data-wait={data.current.waiting > 0}>
          {data.current.waiting ? data.current.waiting+' 个服务等内存' : '当前无内存排队'}
        </strong>
        <small>目标 0 个等待{data.current.serviceMiB != null && ' · 分支容器已测 '+ram(data.current.serviceMiB)}</small>
      </> : <small>{loading ? '正在读取内存' : '内存数据暂时不可用'}</small>}
      <span>{period ? '收起' : '看趋势'}<ChevronDown size={16} /></span>
    </button>
    {period && <>
      <div className="sp-memory-toolbar">
        <div role="group" aria-label="内存观察时段">{(Object.keys(ranges) as MemoryPeriod[]).map(id=>
          <button key={id} type="button" aria-pressed={period===id} onClick={()=>select(id)}>{ranges[id]}</button>)}</div>
        {data && <small>{project ? '当前项目' : '可见项目'} · {time(data.now)} 更新</small>}
      </div>
      {error && <p role="alert">{error}</p>}
      {data && <MemoryDetails key={period} report={malformedHistory ? {...data, timeline:null} : data} />}
    </>}
  </section>;
}

function span(seconds:number) {
  if (seconds % 3600 === 0) return (seconds / 3600) + ' 小时';
  if (seconds % 60 === 0) return (seconds / 60) + ' 分钟';
  return seconds + ' 秒';
}

function SleepPanel({estimate}:{estimate:NonNullable<MemoryReport['current']['sleep']>}) {
  const [normal] = estimate.tiers;
  const note = estimate.status === 'enabled'
    ? '内存紧张时每 ' + span(estimate.tickSeconds) + ' 评估一次，每次最多休眠一条未保护的预览。'
    : estimate.status === 'disabled' ? '调度器已停用。' : '访问或运行记录待确认，暂时无法估算。';
  return <section className="sp-memory-sleep" aria-label="预览休眠">
    <div className="sp-memory-key">
      <b>预览休眠</b>
      <span>常规空闲门槛 {span(normal.idleSeconds)}</span>
      <small>预算充足时可继续运行</small>
    </div>
    <small>{note}</small>
    {estimate.status === 'enabled' && <>
      <table aria-label="当前休眠候选占用">
        <thead><tr><th>触发条件</th><th>至少空闲</th><th>候选分支</th><th>当前占用</th></tr></thead>
        <tbody>{estimate.tiers.map(t => <tr key={t.waitSeconds}>
          <td>{t.waitSeconds === 0 ? '内存紧张' : '连续等 ' + span(t.waitSeconds)}</td>
          <td>{span(t.idleSeconds)}</td>
          <td>{t.candidates} 条</td>
          <td>{t.observedMiB !== null ? ram(t.observedMiB) : t.candidates ? '已测 ' + t.measured + '/' + t.candidates : '—'}</td>
        </tr>)}</tbody>
      </table>
      <small>{estimate.tiers.length > 1 && '同一启动请求持续等内存时才放宽门槛。'}只估算运行正常、近期无操作的预览。各行可能重复，实际释放量以休眠后读数为准。</small>
    </>}
  </section>;
}

const causeLabel: Record<OtherCoolingCause, string> = {
  manual: '手动', api: '接口', idle: '空闲', capacity: '分支上限', disk: '磁盘保护',
};
function extraCounts(points: MemoryBucket[]) {
  return otherCoolingCauses.flatMap(cause => {
    const count = points.reduce((n, p) => n + (p.otherCooling?.[cause] ?? 0), 0);
    return count ? [causeLabel[cause] + ' ' + count + ' 次'] : [];
  });
}
function hasOther(p: MemoryBucket) {
  return !!p.otherCooling && otherCoolingCauses.some(cause => (p.otherCooling?.[cause] ?? 0) > 0);
}

export function MemoryDetails({report}:{report:MemoryReport}) {
  const {current:c,timeline:t} = report;
  const [at,setAt] = useState<number>();
  const points = t?.points ?? [];
  const samples = points.reduce((n,p)=>n+p.samples,0);
  const blocked = points.reduce((n,p)=>n+p.waitingSamples,0);
  const cooled = points.reduce((n,p)=>n+p.cooled,0);
  const maximum = Math.max(1,...points.map(p=>p.peak ?? 0));
  const extra = extraCounts(points);
  const recent = t?.lastOtherCooling;
  const other = recent && (!t?.lastCooling || recent.at > t.lastCooling.at) ? recent : null;
  const pair = other ?? t?.lastCooling;
  const active = points.find(p=>p.at===at) ?? points.at(-1);
  const last = points.filter(p=>p.cooled || hasOther(p)).at(-1);
  const host = points.filter(p=>p.freeMin!=null);
  const low = host.reduce((a,b)=>a.freeMin! < b.freeMin! ? a : b,host[0]);
  return <div className="sp-memory-detail">
    <div className="sp-memory-values">
      <span>最长等待 <b>{c.waiting ? Math.ceil(c.longestMs/1000)+' 秒' : '无'}</b></span>
      {c.budget && <span>{c.budget.scope==='host'?'主机':'Docker'}启动预算余量 <b>{ram(c.budget.headroomMiB)}</b></span>}
      {c.minDeficitMiB!=null && <span>最小缺口 <b>{ram(c.minDeficitMiB)}</b></span>}
      {low && <span>主机最低可用 <b>{ram(low.freeMin!)}</b></span>}
      {t && <span>内存保护 <b>{cooled} 次</b></span>}
      {extra.map(line => <span key={line}>{line}</span>)}
    </div>
    <small>{c.sampledAt != null
      ? time(c.sampledAt)+' 采到 '+c.measured+' / '+c.running+' 个分支容器的内存。'
      : '暂无近期运行容器读数。'}分支合计不含共享数据库和主控。</small>
    {c.sleep !== undefined && (validSleepEstimate(c.sleep)
      ? <SleepPanel estimate={c.sleep} />
      : <small role="status">休眠估算暂时不可用。</small>)}
    {pair && <div className="sp-memory-pair">
      <b>{time(pair.at)} {other ? '最近一次休眠 · ' + causeLabel[other.cause] : '最近一次内存休眠'}</b>
      <small>两分钟内相邻采样，其他任务也会影响结果。</small>
      {(['before','after'] as const).map(key=>{
        const r = pair[key];
        return <p key={key}><b>{key==='before'?'休眠前':'休眠后'}</b>{r
          ? ' · '+time(r.at)+' · '+(r.waiting==null?'无排队读数':r.waiting+' 个等待')+(r.freeMiB==null?'':' · 主机可用 '+ram(r.freeMiB))
          : ' · 缺少相邻采样'}</p>;
      })}
    </div>}
    {c.unknown>0 && <p>其中 {c.unknown} 个服务缺少内存读数，等待原因还需核实。</p>}
    {t && points.length>0 ? <>
      <div className="sp-memory-key">
        <b>等待服务峰值</b>
        <small>{samples ? '出现排队 '+blocked+' / '+samples+' 次采样'+(samples<100?' · 小样本':'') : '这一时段还没有排队采样'}</small>
        <small>圆点为内存保护{extra.length > 0 && '，菱形为其他休眠'}，留白表示缺测</small>
      </div>
      <svg className="sp-memory-chart" viewBox="0 0 840 80" preserveAspectRatio="none" role="img" aria-label="等待内存的服务数和已确认休眠">
        {points.map(p=>{
          const x=Math.max(0,(p.at-t.from)/(t.to-t.from)*840);
          const w=(Math.min(t.to,p.at+t.bucketMs)-Math.max(t.from,p.at))/(t.to-t.from)*840;
          const height=p.peak ? p.peak/maximum*56 : 3;
          return <g key={p.at} onPointerEnter={()=>setAt(p.at)} data-wait={!!p.peak}>
            <rect x={x} y="0" width={w} height="80" fill="transparent"/>
            {p.peak!=null && <rect className="sp-memory-bar" x={x} y={77-height} width={Math.max(1,w-1)} height={height} rx="1" />}
            {p.cooled>0 && <circle cx={x+w/2} cy="6" r="4" fill="currentColor"/>}
            {hasOther(p) && <path transform={`translate(${x+w/2} 16)`} d="M0 -4 L4 0 L0 4 L-4 0 Z" fill="none" stroke="currentColor" />}
          </g>;
        })}
      </svg>
      <div className="sp-memory-axis"><small>{time(t.from)}</small><small>{time(t.to)}</small></div>
      {active && <>
        <input type="range" min={0} max={points.length-1} value={points.indexOf(active)}
          aria-label="查看内存时间点" aria-valuetext={time(active.at)} onChange={e=>setAt(points[Number(e.currentTarget.value)]?.at)}/>
        <p>{time(active.at)} 起 · {active.peak==null?'缺少排队读数':'最多 '+active.peak+' 个等待'} · 内存保护 {active.cooled} 次
          {hasOther(active) && ' · ' + extraCounts([active]).join(' · ')}
          {active.freeMin!=null && ' · 主机最低可用 '+ram(active.freeMin)}
          {active.rssPeak!=null && ' · 主控 RSS 峰值 '+ram(active.rssPeak)}</p>
      </>}
      {last && <button className="sp-memory-last" type="button" onClick={()=>setAt(last.at)}>定位最近一次休眠</button>}
      <small>每 30 秒采样，短暂等待可能未被记录。休眠按分支保留的回执去重，删除分支后对应记录可能不全。</small>
    </> : <small>{t ? '当前时段还没有内存历史采样。' : '内存历史暂时不可用。'}</small>}
    {t && (t.truncated || t.limited || t.persistence!=='stored') && <small role="status">
      {t.persistence==='unavailable'?'历史存储暂不可用，部分数据来自当前进程。':t.persistence==='local'?'仅当前进程采样。':t.persistence==='buffering'?'最新采样正在写入。':''}
      {t.truncated && '时段可能未覆盖完整。'}{t.limited && '部分分支只保留最近 20 条回执。'}</small>}
  </div>;
}
