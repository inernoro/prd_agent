import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { clock } from './time';
import { eventTime, kindNames, metricNames, metricUnits, titleOf, type Metric, type OpsEvent, type OpsTrend } from './ops';

type Group = { x:number; items:OpsEvent[] };
export function markers(events:OpsEvent[], from:number, to:number, width:number):Group[] {
  const groups: Group[] = [];
  const sorted = [...events].sort((a,b)=>eventTime(a)-eventTime(b));
  for (const item of sorted) {
    const time = eventTime(item);
    if (time<from || time>to) continue;
    const x = Math.max(14,Math.min(width-14,width*(time-from)/(to-from)));
    const prev = groups.at(-1);
    if (prev && x-prev.x<34) prev.items.push(item);
    else groups.push({x,items:[item]});
  }
  return groups;
}

const lanes = ['build','deploy','release','update'] as const;
export default function OpsPlot({trend,metric,events,pick,chosen}:{
  trend:OpsTrend; metric:Metric; events:OpsEvent[]; pick:(rows:OpsEvent[])=>void; chosen?:string;
}) {
  const plot = useRef<HTMLDivElement>(null);
  const [width,setWidth] = useState(640);
  const gradient = useId().replace(/:/g,'');
  const [focus,setFocus] = useState<number>();
  const [hover,setHover] = useState<Group>();
  const {from,to,bucketMs,points} = trend;
  const groups = useMemo(()=>lanes.map(kind=>markers(events.filter(e=>e.kind===kind),from,to,width)),[events,from,to,width]);
  useEffect(()=>{
    const node = plot.current!;
    const observer = new ResizeObserver(([entry])=>setWidth(Math.max(1,Math.round(entry.contentRect.width))));
    observer.observe(node);
    return ()=>observer.disconnect();
  },[]);
  const height=158;
  const series = points.filter(p=>p[metric]!=null);
  const max = Math.max(metric==='queued'?2:metric==='lag'?50:100,...series.map(p=>metric==='load'?p.peak:p[metric]!));
  const step = metric==='queued'?1:metric==='lag'?25:20;
  const top = Math.ceil(max/step)*step;
  const x = (t:number)=>Math.max(0,Math.min(1,(t-from)/(to-from)))*width;
  const y = (v:number)=>height*(1-v/top);
  const paths:typeof series[]=[];
  series.forEach(p=>{
    const last=paths.at(-1);
    if (!last || p.at-last[last.length-1].at>bucketMs) paths.push([p]);
    else last.push(p);
  });
  const pos = (p:typeof series[number])=>x(Math.max(from,p.at)+(Math.min(to,p.at+bucketMs)-Math.max(from,p.at))/2);
  const ticks = width<380?3:width<620?4:6;
  const unit=metricUnits[metric];
  const selected = focus!=null?points.find(p=>p.at<=focus && p.at+bucketMs>focus):undefined;
  const fmt=(at:number)=>to-from>86400000?clock(at).slice(0,5):clock(at,false);
  const active = (hover || (focus!=null && selected)) && <div className="ops-tooltip" role="status">
    {hover ? <><b>{kindNames[hover.items[0].kind]} · {hover.items.length} 次</b>
      {hover.items.slice(0,3).map(e=><div key={e.id}>{clock(eventTime(e))} · {e.sha?.slice(0,8) || titleOf(e)}</div>)}</> :
      selected && <><b>{clock(Math.max(from,selected.at))} · {selected.count} 次采样</b>
        <div>{metricNames[metric]} {selected[metric] == null?'—':Number(selected[metric].toFixed(1))+unit}</div>
        <div>负载峰值 {selected.peak}% · 构建 {selected.running} · 排队 {selected.queued}</div></>}
  </div>;
  return <div className="ops-chart">
    <div className="ops-plot" ref={plot}>
      {active}
      <div className="ops-graph" tabIndex={0} role="group" aria-label={metricNames[metric]+'时间图，使用左右键查看采样'}
        onPointerMove={e=>{const r=e.currentTarget.getBoundingClientRect();setFocus(from+(to-from)*(e.clientX-r.left)/r.width);}}
        onPointerLeave={()=>setFocus(undefined)} onBlur={()=>setFocus(undefined)}
        onKeyDown={e=>{
          if (!['ArrowLeft','ArrowRight'].includes(e.key) || !series.length) return;
          e.preventDefault();
          const at=series.findIndex(p=>p.at===selected?.at);
          const i=at<0?series.length-1:Math.min(series.length-1,Math.max(0,at+(e.key==='ArrowRight'?1:-1)));
          setFocus(Math.max(from,series[i].at));
        }}>
        {[0,.5,1].map(r=><span key={r} className="ops-axis" style={{top:y(r*top)}}>{r*top}{metric==='lag'?'ms':metric==='queued'?'':'%'}</span>)}
        <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id={gradient} x2="0" y2="1"><stop stopColor="currentColor" stopOpacity=".19"/><stop offset="1" stopColor="currentColor" stopOpacity=".015"/></linearGradient></defs>
          {[0,.25,.5,.75,1].map(r=><line key={r} x1="0" x2={width} y1={y(top*r)} y2={y(top*r)} className="ops-gridline"/>)}
          {metric==='load' && <line x1="0" x2={width} y1={y(100)} y2={y(100)} className="ops-limit" strokeDasharray="5 4"/>}
          {groups[3].map(g=><line key={g.x} x1={g.x} x2={g.x} y1="0" y2={height} className="ops-version" strokeDasharray="3 4"/>)}
          {paths.map(path=>{
            const d=path.map(p=>pos(p)+','+y(p[metric]!)).join(' ');
            return <g key={path[0].at}>
              <polygon points={pos(path[0])+','+height+' '+d+' '+pos(path[path.length-1])+','+height} fill={'url(#'+gradient+')'}/>
              <polyline points={d} fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinejoin="round"/>
              {path.length<12 && path.map(p=><circle key={p.at} r="3" cx={pos(p)} cy={y(p[metric]!)} fill="currentColor"/>)}
            </g>;
          })}
          {metric==='load' && series.map(p=>p.peak>100 && <circle key={p.at} r="2.6" cx={pos(p)} cy={y(p.peak)} className="ops-peak"/>)}
          {selected && <line x1={pos(selected)} x2={pos(selected)} y1="0" y2={height} stroke="currentColor"/>}
        </svg>
        {series.length<2 && <span className="ops-blank">{series.length?'已采到第一个点，等待后续采样':'此时段没有采样'}</span>}
      </div>
      <div className="ops-axis-time">{Array.from({length:ticks},(_,i)=><span key={i}>{fmt(from+(to-from)*i/(ticks-1))}</span>)}</div>
      {lanes.map((lane,i)=><div className="ops-lane" key={lane} data-kind={lane}>
        <span>{kindNames[lane]}</span>
        {groups[i].map(g=>{
          const e=g.items[0];
          return <button type="button" key={e.id} style={{left:g.x}}
            onPointerEnter={()=>setHover(g)} onPointerLeave={()=>setHover(undefined)}
            onFocus={()=>setHover(g)} onBlur={()=>setHover(undefined)}
            aria-label={clock(eventTime(e))+' '+kindNames[lane]+' '+g.items.length+' 次'}
            aria-pressed={g.items.some(row=>row.id===chosen)}
            onClick={()=>{setHover(undefined);pick(g.items);}}>
            <span>{g.items.length>1?g.items.length:''}</span></button>;
        })}
      </div>)}
    </div>
  </div>;
}
