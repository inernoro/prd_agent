import LoadEvidence from './LoadEvidence';
import { memo, useMemo, useState } from 'react';
import { ArrowUpRight, ChartNoAxesCombined, ChevronDown, ChevronUp, Crosshair } from 'lucide-react';
import { minSignals, type SignalKey } from '../../../../src/shared/ops-history';
import { eventTime, kindNames, type OpsEvent, type OpsTrend } from './ops';
import { clock } from './time';

type Unit = '%'|'memory'|'bytes'|'次/s'|'次/min'|'条'|'个';
type Entry = [key:SignalKey,label:string,unit:Unit,detail:string];
type Group = { name:string; action:string; tab:string; rows:Entry[] };
const groups: Group[] = [
  {name:'系统压力',action:'查执行器',tab:'executors',rows:[
    ['cpuPressure','等待 CPU','%','Linux PSI · 最近 10 秒有可运行任务在等 CPU 的时间占比'],
    ['ioPressure','等待 I/O','%','Linux PSI · 最近 10 秒有任务阻塞在 I/O 的时间占比'],
    ['memoryPressure','等待内存','%','Linux PSI · 最近 10 秒有任务因内存回收停顿的时间占比'],
    ['freeRam','可用内存','memory','系统估计无需交换即可使用的内存，含可回收缓存'],
    ['swapUsed','交换区占用','%','未配置交换区时无读数'],
  ]},
  {name:'磁盘与网络',action:'查资源热点',tab:'hotspots',rows:[
    ['diskFree','工作卷可用','memory','CDS 仓库所在文件系统的可用空间，Docker 可能使用另一个卷'],
    ['rxRate','网络接收','bytes','主控网络空间的默认 IPv4 接口，按相邻采样差值计算'],
    ['txRate','网络发送','bytes','主控网络空间的默认 IPv4 接口，按相邻采样差值计算'],
    ['diskUsed','工作卷占用','%','工作卷对当前进程不可用的空间比例，含文件系统预留'],
    ['readRate','主控读盘','bytes','CDS 进程的实际存储读取，不含缓存命中'],
    ['writeRate','主控写盘','bytes','CDS 进程写入存储层的速率，非整机写入量'],
  ]},
  {name:'主控进程',action:'查资源热点',tab:'hotspots',rows:[
    ['processCpu','进程 CPU','%','CDS 主控每占用一个逻辑核为 100%，多核可超过 100%'],
    ['rss','常驻内存','memory','CDS 主控的 RSS，包含程序代码、原生分配和堆'],
    ['heap','已用堆内存','memory','主控 JavaScript 堆实际使用量'],
    ['buffers','缓冲区内存','memory','主控全部 ArrayBuffer 和 Buffer 占用。对照常驻内存、网络发送和周期备份，不能单凭此值判断来源'],
    ['backupTransfers','周期备份外发','个','采样时正在计算摘要、写入 R2 或回读核验的周期备份数。短任务可能落在两次采样之间，完成状态请查平台任务'],
  ]},
  {name:'请求与连接',action:'查日志',tab:'logs',rows:[
    ['requestRate','请求完成','次/s','主控 HTTP 完成速率，含错误响应，不含事件流和趋势查询'],
    ['serverErrors','服务端 5xx','次/min','采样区间内的主控 5xx 响应折算为每分钟，查日志核对实际请求'],
    ['streams','在途事件流','条','全站主控识别为 SSE 的在途请求，单个浏览器的排队时间请查资源热点'],
    ['requests','普通在途请求','个','采样瞬间仍未结束的主控 HTTP 请求，不含事件流'],
    ['aborts','提前断开','次/min','未正常结束的普通请求折算为每分钟，含用户主动取消'],
  ]},
];

function format(v:number|undefined|null,unit:Unit) {
  if (v==null) return '—';
  const n=(x:number)=>Number(x.toFixed(x<10?2:1));
  if (unit==='memory') return v>=1024 ? n(v/1024)+' GiB' : n(v)+' MiB';
  if (unit==='bytes') return v>=1048576 ? n(v/1048576)+' MiB/s' : v>=1024 ? n(v/1024)+' KiB/s' : n(v)+' B/s';
  return n(v)+(unit==='%'?'':' ')+unit;
}

const atX=(trend:OpsTrend,at:number)=>100*(at-trend.from)/(trend.to-trend.from);

// One path per signal. A missing bucket terminates the line, even for sparse 30-day histories.
const Trace=memo(function Trace({trend,signal,changes}:{trend:OpsTrend;signal:SignalKey;changes:number[]}) {
  const high=Math.max(1,...trend.points.map(p=>p[signal]??0));
  let previous:number|undefined;
  const d=trend.points.map(p=>{
    const value=p[signal];
    if (value==null) return '';
    const x=atX(trend,(Math.max(p.at,trend.from)+Math.min(p.at+trend.bucketMs,trend.to))/2);
    const y=(31-28*value/high).toFixed(1);
    const start=previous==null || p.at-previous>trend.bucketMs;
    previous=p.at;
    return (start?'M':'L')+(x*3).toFixed(1)+' '+y+(start?'h.15':'');
  }).join('');
  return <svg aria-hidden="true" viewBox="0 0 300 34" preserveAspectRatio="none">
    <path d="M0 31H300 M0 17H300 M0 3H300" className="ops-gridline" strokeDasharray="3 3"/>
    {changes.map(x=><path key={x} className="ops-version" d={'M'+x+' 0v34'} strokeDasharray="3 2"/>)}
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke"/>
  </svg>;
});

type Props = { projects:Map<string,string>; trend:OpsTrend; events:OpsEvent[]; pick:(rows:OpsEvent[])=>void; show:(tab:string)=>void; stale:boolean };
export default function SignalBoard({trend,events,pick,show,stale,projects}:Props) {
  const {from,to,bucketMs,points,latest}=trend;
  const [more,expand]=useState(false);
  const [pin,lock]=useState<number>();
  const [hover,inspect]=useState<number>();
  const [detail,describe]=useState<string>();
  const focus=pin??hover;
  const selected=focus!=null && focus>=from && focus<=to ? focus : undefined;
  const fresh=!stale && latest && to-latest.at<=60_000 ? latest : undefined;
  const bucket=selected==null ? undefined : points.find(p=>p.at<=selected && selected<p.at+bucketMs);
  const sample=selected==null ? fresh : bucket;
  const start=selected==null ? null : Math.floor(selected/bucketMs)*bucketMs;
  const {changes,buckets}=useMemo(()=>{
    const markers=new Set<number>();
    const buckets=new Map<number,OpsEvent[]>();
    for(const e of events) {
      const t=eventTime(e);
      if(t<from || t>to) continue;
      const key=Math.floor(t/bucketMs)*bucketMs;
      if(!buckets.has(key)) buckets.set(key,[]);
      buckets.get(key)!.push(e);
      if(e.effective) markers.add(Math.round(atX(trend,t)*3));
    }
    return {changes:[...markers],buckets};
  },[events,from,to,bucketMs,trend]);
  const rows=start==null?[]:buckets.get(start)||[];
  const extremes=useMemo(()=>Object.fromEntries(groups.flatMap(g=>g.rows.map(([k])=>{
    const values=points.flatMap(p=>p[k]??[]);
    return [k,values.length?(minSignals.has(k)?Math.min(...values):Math.max(...values)):null];
  }))),[points]);
  const time=(el:HTMLElement,x:number)=>{
    const r=el.getBoundingClientRect();
    return from+Math.min(1,Math.max(0,(x-r.left)/r.width))*(to-from);
  };
  const reset=()=>{lock(undefined);inspect(undefined);describe(undefined);};
  const hint='悬停同步查看各图，点击锁定。紫线为主控更新生效时刻，空白为缺测。';
  return <section className="ops-card ops-signals" aria-label="系统监控" id="ops-signals" data-ops-signals>
    <div className="ops-row">
      <div className="ops-heading"><h3><ChartNoAxesCombined size={17}/>系统监控</h3>
        <span className="ops-mute">{start!=null?clock(Math.max(from,start))+' – '+clock(Math.min(to,start+bucketMs))+' · 区间极值':
          fresh?'最近采样 '+clock(fresh.at,false)+' · 30 秒间隔':'暂无新鲜样本'}</span>
      </div>
      <div className="ops-heading">
        {rows.length>0 && <button className="ops-link" type="button" onClick={()=>pick(rows)}>
          {kindNames[rows[0].kind]}{rows.length>1?'等 '+rows.length+' 项操作':''}<ArrowUpRight size={14}/></button>}
        {pin!=null && <button className="ops-link" type="button" onClick={reset}>返回实时</button>}
        <button className="ops-link" type="button" aria-expanded={more} onClick={()=>expand(!more)}>
          {more?'收起指标':'展开全部指标'}{more?<ChevronUp size={15}/>:<ChevronDown size={15}/>}</button>
      </div>
    </div>
    <LoadEvidence frame={sample?.context} projects={projects} pinned={selected!=null} load={bucket?.peak??fresh?.load} show={show}/>
    <div className="ops-sync"><Crosshair size={14}/><span>{detail || hint}</span></div>
    <div className="ops-signal-grid" onPointerLeave={()=>{inspect(undefined);describe(undefined);}}>
      {groups.map((g,i)=><div key={g.name} className="ops-signal-group">
        <div className="ops-row"><strong>{g.name}</strong><button className="ops-link" type="button" onClick={()=>show(g.tab)}>{g.action}<ArrowUpRight size={13}/></button></div>
        {g.rows.slice(0,more?undefined:3).map(([key,label,unit,help])=>{
          const value=sample?.[key];
          const attention=key==='serverErrors' && value!=null && value>0;
          return <div key={key} className="ops-signal" data-signal={key} data-attention={attention}
            onPointerEnter={()=>describe(help)}>
            <div className="ops-row"><span>{label}</span><b>{format(value,unit)}</b></div>
            <button type="button" className="ops-trace" aria-label={label+'时间曲线'} title={help}
              onFocus={()=>describe(help)} onBlur={()=>{describe(undefined);inspect(undefined);}}
              onPointerMove={e=>inspect(time(e.currentTarget,e.clientX))}
              onClick={e=>lock(e.detail?time(e.currentTarget,e.clientX):selected??to)}
              onKeyDown={e=>{
                if (e.key==='Escape' && pin!=null) {e.stopPropagation();reset();}
                if (e.key==='ArrowLeft' || e.key==='ArrowRight') {
                  e.preventDefault();
                  lock(Math.max(from,Math.min(to,(selected??to)+(e.key==='ArrowLeft'?-1:1)*bucketMs)));
                }
              }}>
              <Trace trend={trend} signal={key} changes={changes}/>
              {selected!=null && <i style={{left:atX(trend,selected)+'%'}}/>}
            </button>
            <div className="ops-signal-scale"><span>{minSignals.has(key)?'最低':'最高'} {format(extremes[key],unit)}</span>
              {extremes[key]==null && <span>暂无样本</span>}</div>
          </div>;
        })}
        {more && i===2 && <p>进程 CPU 按单核 100% 计。内存包含原生分配，堆只统计 JavaScript。</p>}
        <div className="ops-signal-scale"><span>{clock(from)}</span><span>{clock(to)}</span></div>
      </div>)}
    </div>
    <p>每图独立刻度 · 各格取峰值，可用空间取最低值 · 同一时段的极值可能来自不同采样。工作卷与 Docker 存储可能分离。</p>
  </section>;
}
