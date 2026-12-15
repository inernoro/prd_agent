import { useMemo, useRef, useState } from 'react';
import { Activity, ArrowUpRight, CircleAlert, Cpu, Download, Gauge, Layers, MemoryStick, Timer, TriangleAlert } from 'lucide-react';
import { clock, duration } from './time';
import { download, eventTime, kindNames, metricNames, metricUnits, opsPeriods, periods, statusNames, titleOf,
  type Metric, type OpsEvent, type OpsEvents, type OpsKind, type OpsPeriod, type OpsTrend } from './ops';
import { historyBase, useOpsRead, type PerfHealth, type ReadResult } from './useMonitoringData';
import OpsPlot from './OpsPlot';
import SignalBoard from './SignalBoard';

type Props = {
  live?:ReadResult<PerfHealth>; refresh:number; period:OpsPeriod; owner:boolean; projectId?:string;
  setPeriod:(p:OpsPeriod)=>void; show:(tab:string)=>void; verify:(id?:string)=>void;
};
const helper = {
  load:'1 分钟负载 ÷ 可用核数 · 虚线为 100% · 红点为超线峰值',
  memory:'主机已用内存占总内存的比例，含系统缓存',
  cpu:'各核非空闲时间占比，取采样区间均值',
  lag:'每个区间取主控事件循环 P99 的最高值',
  queued:'每个区间内观测到的最大排队数，短任务可能未被采到',
};
const labels:Record<string,string> = {
  'load-critical':'主机负载超过可用核数','load-high':'主机负载偏高','slow-build':'构建耗时偏长',
  'build-throttled-by-load':'构建并发已收紧','too-many-containers':'运行容器较多',
  'event-loop-stalled':'主线程卡顿','event-loop-lagging':'主线程延迟偏高',
};
const asPercent = (n:number)=>Number(n.toFixed(1))+'%';
const metricIcons = {load:Gauge, cpu:Cpu, memory:MemoryStick, lag:Activity, queued:Layers};
const empty:OpsEvent[] = [];

function Snapshot({live,trend,metric,select}:{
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

function BuildTable({ data }: {data:PerfHealth['build']}) {
  const [all,setAll]=useState(false);
  const [mode,setMode]=useState<'release'|'source'>('release');
  const field = mode === 'release' ? 'releaseMedianMs' : 'sourceMedianMs';
  const rows=data.filter(b=>b.sourceSamples || b.releaseSamples).sort((a,b)=>(b[field] || 0)-(a[field] || 0));
  const high=Math.max(1,...rows.flatMap(r=>[r.releaseMedianMs || 0,r.sourceMedianMs || 0]));
  return <section className="ops-card" id="ops-builds">
    <div className="ops-row"><h3><Timer size={16}/>项目构建耗时</h3>
      <div className="ops-toggle">{(['release','source'] as const).map(m=><button type="button" key={m}
        aria-pressed={mode===m} onClick={()=>setMode(m)}>{m==='release'?'发布版':'热加载'}排序</button>)}</div>
    </div>
    <p>各项目最近成功样本的中位数 · 不含失败，缺样本显示横线</p>
    <div className="ops-build ops-mute"><span>项目</span><span>热加载</span><span>发布版</span></div>
    {(all?rows:rows.slice(0,5)).map(r=><div key={r.projectId} className="ops-build">
      <strong>{r.name}</strong>
      {(['source','release'] as const).map(m=>{
        const value=m==='release'?r.releaseMedianMs:r.sourceMedianMs;
        const n=m==='release'?r.releaseSamples:r.sourceSamples;
        return <div key={m}>{n>0 && value!=null?<>{duration(value)} <small>· {n} 次</small>
          <i><em style={{width:Math.max(1,100*value/high)+'%'}}/></i></>:'—'}</div>;
      })}
    </div>)}
    {!rows.length && <p>暂无成功样本</p>}
    {rows.length>5 && <button type="button" className="ops-link" onClick={()=>setAll(!all)}>{all?'收起':'查看全部 '+rows.length+' 个项目'}</button>}
  </section>;
}

export default function OpsOverview({live,refresh,period,setPeriod,owner,projectId,show,verify}:Props) {
  const trend=useOpsRead<OpsTrend>(owner?historyBase+'trend?period='+period:undefined,refresh,30000);
  const list=useOpsRead<OpsEvents>(owner?historyBase+'events?period='+period:undefined,refresh,30000);
  const [metric,select]=useState<Metric>('load');
  const [scope,setScope]=useState(false);
  const [filter,setFilter]=useState<OpsKind|'all'>('all');
  const [limit,more]=useState(6);
  const [ids,choose]=useState<string[]>([]);
  const feed=useRef<HTMLElement>(null);
  const events = useMemo(()=>(list?.value?.events || empty).filter(e=>!scope || e.kind==='update' || e.project===projectId),
    [scope,list?.value,projectId]);
  const selectedIds=useMemo(()=>new Set(ids),[ids]);
  const match=events.filter(e=>ids.length?selectedIds.has(e.id):filter==='all'||e.kind===filter);
  const data=live?.value, scheduler=data?.scheduler;
  const warnings=[...(data?.warnings || [])].sort((a,b)=>Number(b.level==='critical')-Number(a.level==='critical'));
  const info=trend?.value;
  const points=info?.points || [];
  const peak=points.length ? Math.max(...points.map(p=>p.peak)) : null;
  const projects=useMemo(()=>new Map(data?.build.map(b=>[b.projectId,b.name])),[data]);
  const latest=events.find(e=>e.effective);
  // A build marker is a phase within a deployment. Never double-count it as another failed task.
  const tasks=events.filter(e=>e.kind!=='build');
  const failures=tasks.filter(e=>e.status==='failed' || e.status==='rollback');
  const active=tasks.filter(e=>e.status==='active');
  const done=tasks.filter(e=>e.status==='ok');
  const recent=!trend?.issue && info?.latest && info.to-info.latest.at<=60000 ? info.latest : undefined;
  const reset=()=>{choose([]);more(6);};
  const pick=(rows:OpsEvent[])=>{
    choose(rows.map(r=>r.id)); more(6);
    feed.current?.scrollIntoView({block:'nearest'}); feed.current?.focus({preventScroll:true});
  };
  return <div className="ops-overview">
    <div className="ops-row">
      <div className="ops-heading"><h2>运行概览</h2><span className="ops-mute">全站主机
        {data && ' · '+new Date(data.generatedAt).toLocaleTimeString('zh-CN',{hour12:false})+' 更新'}</span>
      </div>
      <div className="ops-heading">
        {owner && <div className="ops-toggle" aria-label="历史范围" role="group">
          {periods.map(p=><button type="button" key={p} aria-pressed={period===p} onClick={()=>{setPeriod(p);reset();}}>{opsPeriods[p].label}</button>)}
        </div>}
        {owner && <button type="button" className="ops-link" disabled={!info && !list?.value} aria-label="导出趋势和操作" title="导出趋势和操作 JSON"
          onClick={()=>download({period,trend:info,operations:list?.value},'cds-ops')}><Download size={16}/></button>}
      </div>
    </div>
    {live?.issue && <p role="alert">{live.issue}{data?'，以下为上次采样':''}</p>}
    {data?<Snapshot live={data} trend={info} metric={metric} select={select}/>:
      !live?.issue && <div className="ops-pending" role="status">正在读取实时负载…</div>}
    {owner && <div className="ops-row ops-pulse">
      <div className="ops-heading">
        {info && <button className="ops-link" type="button" onClick={()=>document.getElementById('ops-signals')?.scrollIntoView({block:'start'})}>
          <Activity size={15}/>系统监控</button>}
        {recent && <span className="ops-mute">主控 {recent.requestRate==null?'—':recent.requestRate+' 次/s'} · 事件流 {recent.streams??'—'} 条</span>}
        {recent?.serverErrors!=null && recent.serverErrors>0 && <button className="ops-link" data-attention type="button" onClick={()=>show('logs')}>
          5xx {recent.serverErrors} 次/min · 查日志 <ArrowUpRight size={14}/></button>}
      </div>
      {list?.value && <div className="ops-heading">
        <span className="ops-mute">{scope?'本项目及主控':'全站'} · {opsPeriods[period].label}{list.value.truncated?' · 记录截断':''}{list.issue?' · 上次记录':''}</span>
        {([['进行中',active],['成功',done],['失败或回滚',failures]] as const).map(([label,items])=>
          <button type="button" key={label} disabled={!items.length} data-attention={items===failures && items.length>0 || undefined}
            onClick={()=>pick(items)}>{label} <b>{items.length}</b></button>)}
      </div>}
    </div>}
    <div className={'ops-split'+(owner?'':' ops-single')}>
      {owner && <section className="ops-card ops-plot-card">
        <div className="ops-row"><h3><Activity size={17}/>{metricNames[metric]}趋势</h3>
          {metric==='load' && peak!=null && <span className="ops-mute">区间峰值 <strong>{asPercent(peak)}</strong></span>}
        </div>
        <p>{helper[metric]} · 每 {opsPeriods[period].bucket} 分钟一格</p>
        {trend?.issue && <p role="alert">{trend.issue}</p>}
        {info?<OpsPlot trend={info} {...{metric,events,pick}} chosen={ids[0]}/>:!trend?.issue && <div className="ops-pending">正在加载历史曲线…</div>}
        <p>{info && (info.persistence==='stored'?'已归档':info.persistence==='local'?'仅本进程采样':'归档暂不可用，仅展示本进程')}
          {info && ' · '+points.reduce((n,p)=>n+p.count,0)+' 次采样 · 空白为缺测'} · 点击标记查看操作</p>
      </section>}
      <div className="ops-side">
        <section className="ops-card">
          <div className="ops-row"><h3><CircleAlert size={17}/>需要关注{data?' · '+warnings.length:''}</h3>
            <button type="button" className="ops-link" onClick={()=>show('hotspots')}>资源热点 <ArrowUpRight size={14}/></button>
          </div>
          {data && !warnings.length && <p>当前没有健康告警</p>}
          {!data && <p>等待健康数据</p>}
          <div className="ops-issues">{warnings.map((w,i)=>{
            const dest = w.code==='slow-build'?'builds':w.code==='too-many-containers'?'executors':'hotspots';
            return <button key={i} type="button" data-severity={w.level} onClick={()=>dest==='builds'?
              document.getElementById('ops-builds')?.scrollIntoView({block:'start'}):show(dest)}>
              <TriangleAlert size={15}/><div><strong>{w.level==='critical'?'严重':'警告'} · {labels[w.code] || '调度器'}</strong>
                <p>{w.message}</p></div><ArrowUpRight size={14}/>
            </button>;
          })}</div>
        </section>
        {scheduler && data && <section className="ops-card">
          <div className="ops-row"><h3>预览调度</h3><span>{scheduler.enabled?'已启用':scheduler.wired?'已停用':'未接入'}</span></div>
          <div className="ops-stat"><span>热分支 <b>{scheduler.hotCount}</b></span><span>运行容器 <b>{data.containers.running}</b></span>
            <span>空闲回收 <b>{Math.round(scheduler.idleTTLSeconds/60)} 分</b></span></div>
          <p>{scheduler.memoryCapacity?`按内存准入 · 已用 ${(scheduler.memoryCapacity.usedMB/1024).toFixed(1)} / ${(scheduler.memoryCapacity.limitMB/1024).toFixed(1)} GB`
            :scheduler.memoryCapacity===null?'正在等待内存容量读数':'热分支上限 '+(scheduler.maxHotBranches || '不限')}</p>
        </section>}
      </div>
    </div>
    {owner && info && <SignalBoard key={period} projects={projects} trend={info} events={events} pick={pick} show={show} stale={!!trend?.issue}/>}
    {owner && <section tabIndex={-1} ref={feed} className="ops-card">
      <div className="ops-row"><h3>操作记录 · {match.length}</h3>
        <div className="ops-heading">
          {projectId && <button type="button" className="ops-link" onClick={()=>{setScope(!scope);reset();}}>
            {scope?'本项目及主控 · 查看全部':'全站操作 · 只看本项目'}</button>}
          {latest && <button type="button" className="ops-link" onClick={()=>verify(latest.id)}>对比最近更新 <ArrowUpRight size={14}/></button>}
        </div>
      </div>
      <div className="ops-row">
        <p>按开始时间排列，已确认的主控更新标在生效时刻。构建阶段可能复用镜像。</p>
        {ids.length>0?<button type="button" className="ops-link" onClick={()=>{reset();setFilter('all');}}>清除事件选择</button>:
          <select aria-label="筛选操作类型" value={filter} onChange={e=>{reset();setFilter(e.target.value as typeof filter);}}>
            <option value="all">全部操作</option>{Object.entries(kindNames).map(([k,v])=><option key={k} value={k}>{v}</option>)}
          </select>}
      </div>
      {list?.issue && <p role="alert">{list.issue}</p>}
      {list?.value?.truncated && <p>只显示最近 {list.value.events.length} 条操作。</p>}
      {list?.value?.persisted===false && <p>历史正在同步或不可用，当前记录可能不完整。</p>}
      {match.slice(0,limit).map(e=><div className="ops-event" key={e.id} data-kind={e.kind}>
        <time>{clock(eventTime(e))}</time><strong>{titleOf(e)}</strong>
        <span>{e.project ? projects.get(e.project) || '已归档项目' : 'CDS 主控'}</span>
        <code>{e.sha?.slice(0,8) || '—'}</code><span data-status={e.status}>{statusNames[e.status]}</span>
        <span>{e.end?duration(e.end-e.at):'—'}</span>
        {e.effective && <button type="button" className="ops-link" onClick={()=>verify(e.id)}>查看对比 <ArrowUpRight size={13}/></button>}
      </div>)}
      {!match.length && !list?.issue && <p>{list?.value?'当前选择内未找到操作':'正在读取操作…'}</p>}
      {match.length>limit && <button type="button" className="ops-link" onClick={()=>more(limit+12)}>再显示 12 条</button>}
    </section>}
    {data && <BuildTable data={data.build}/>}
    {data && <footer>主机运行 {data.host.uptimeSeconds?Math.floor(data.host.uptimeSeconds/86400)+' 天 '+Math.floor(data.host.uptimeSeconds/3600)%24+' 小时':'—'}
      {' · '}1 / 5 / 15 分钟平均负载 {data.host.loadAvg1} / {data.host.loadAvg5} / {data.host.loadAvg15}
      {' · '}实时指标每 15 秒刷新，历史每 30 秒采样，时间按浏览器时区显示。</footer>}
  </div>;
}
