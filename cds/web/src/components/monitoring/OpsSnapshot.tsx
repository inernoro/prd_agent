import { Activity, Cpu, Gauge, Layers, MemoryStick } from 'lucide-react';
import type { OpsTrend } from '../../../../src/shared/ops-history';
import type { PerfHealth } from './useMonitoringData';
import { metricNames, metricUnits, type Metric } from './metrics';

const metricIcons = {load:Gauge, cpu:Cpu, memory:MemoryStick, lag:Activity, queued:Layers};

export function Snapshot({live,trend,metric,select}:{
  live:PerfHealth; trend?:OpsTrend; metric:Metric; select:(v:Metric)=>void;
}) {
  const {host,buildGate:gate,eventLoop} = live;
  const latest=trend?.latest;
  const fresh = latest && trend && trend.to-latest.at<=60_000 ? latest : null;
  const metrics = {
    load:[host.loadPercent, host.loadAvg1+' / '+host.cores+' 核'],
    cpu:[fresh?.cpu, fresh?.cpu!=null ? '最近 30 秒均值' : '等待系统计数'],
    memory:[host.memPercent, host.totalMB ? ((host.totalMB-(host.freeMB ?? 0))/1024).toFixed(1)+' / '+(host.totalMB/1024).toFixed(1)+' GB':'主机内存'],
    lag:[eventLoop?.current.samples ? eventLoop.current.p99Ms:null,'事件循环 P99'],
    queued:[gate?.queued, gate ? '构建中 '+gate.active+' · 并发上限 '+(gate.load.saturated?1:gate.max) : '暂无构建状态'],
  } as const;
  return <div className="ops-metrics" data-ops-current>
    {(Object.keys(metrics) as Metric[]).map(key=>{
      const [value,detail]=metrics[key], Icon=metricIcons[key];
      return <button type="button" className="ops-tile" key={key} aria-pressed={metric===key}
        data-alert={key==='load' && host.loadPercent>=100} onClick={()=>select(key)}>
        <span><Icon size={15}/>{metricNames[key]}</span>
        <b>{value==null?'—':Number(value.toFixed(1))}<small>{value!=null && metricUnits[key]}</small></b>
        <span>{detail}</span>
        <i><em style={{width:(value==null?0:Math.min(100,value/(key==='queued'?(gate?.max || 1):key==='lag'?500:100)*100))+'%'}}/></i>
      </button>;
    })}
  </div>;
}
