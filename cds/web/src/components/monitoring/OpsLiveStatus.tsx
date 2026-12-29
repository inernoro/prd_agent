import { ArrowUpRight, CircleAlert, TriangleAlert } from 'lucide-react';
import type { PerfHealth } from './useMonitoringData';

const labels:Record<string,string> = {
  'load-critical':'主机负载超过可用核数','load-high':'主机负载偏高','slow-build':'构建耗时偏长',
  'build-throttled-by-load':'构建并发已收紧','too-many-containers':'运行容器较多',
  'event-loop-stalled':'主线程卡顿','event-loop-lagging':'主线程延迟偏高',
};

/** A single live snapshot supplies the cards, even while the history module is unavailable. */
export function OpsLiveStatus({data, show}: {data?: PerfHealth; show: (tab: string) => void}) {
  const scheduler = data?.scheduler;
  const capacity = scheduler?.memoryCapacity;
  const haveBudget = capacity && Number.isFinite(capacity.usedMB) && capacity.usedMB >= 0
    && Number.isFinite(capacity.limitMB) && capacity.limitMB > 0;
  const warnings = Array.isArray(data?.warnings) ? data.warnings
    .filter(w => w && typeof w.message === 'string' && typeof w.code === 'string')
    .sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical')) : [];
  const complete = Array.isArray(data?.warnings) && data.warnings.length === warnings.length;
  const openIssue = (code: string) => {
    const builds = code === 'slow-build' && document.getElementById('ops-builds');
    if (builds) builds.scrollIntoView({block:'start'});
    else show(code === 'too-many-containers' ? 'executors' : 'hotspots');
  };
  return <div className="ops-side">
    <section className="ops-card">
      <div className="ops-row"><h3><CircleAlert size={17}/>需要关注{complete?' · '+warnings.length:''}</h3>
        <button type="button" className="ops-link" onClick={()=>show('hotspots')}>资源热点 <ArrowUpRight size={14}/></button>
      </div>
      {complete && !warnings.length && <p>当前没有健康告警</p>}
      {data && !complete && <p role="alert">部分告警数据暂时不可用</p>}
      {!data && <p>等待健康数据</p>}
      <div className="ops-issues">{warnings.map((w,i)=>
        <button key={i} type="button" data-severity={w.level} onClick={()=>openIssue(w.code)}>
          <TriangleAlert size={15}/><div><strong>{w.level==='critical'?'严重':'警告'} · {labels[w.code] || '调度器'}</strong>
            <p>{w.message}</p></div><ArrowUpRight size={14}/>
        </button>
      )}</div>
    </section>
    {scheduler && data && <section className="ops-card">
      <div className="ops-row"><h3>预览调度</h3><span>{scheduler.enabled?'已启用':scheduler.wired?'已停用':'未接入'}</span></div>
      <div className="ops-stat"><span>热池记录 <b>{Number.isInteger(scheduler.hotCount) && scheduler.hotCount >= 0 ? scheduler.hotCount : '暂无读数'}</b></span><span>运行容器 <b>{data.containers?.running ?? '暂无读数'}</b></span>
        <span>空闲回收门槛 <b>{Number.isInteger(scheduler.idleTTLSeconds) && scheduler.idleTTLSeconds > 0
          ? scheduler.idleTTLSeconds % 60 === 0 ? scheduler.idleTTLSeconds / 60 + ' 分' : scheduler.idleTTLSeconds + ' 秒'
          : '暂无读数'}</b></span></div>
      <p>{haveBudget ? `按内存准入 · 已用 ${(capacity.usedMB/1024).toFixed(1)} / ${(capacity.limitMB/1024).toFixed(1)} GiB`
        : capacity !== undefined ? '正在等待内存容量读数' : '热分支上限 ' + (scheduler.maxHotBranches || '不限')}</p>
      {scheduler.enabled && capacity !== undefined && <p>达到空闲门槛后，内存紧张才休眠。启动持续等内存时可能提前。</p>}
    </section>}
  </div>;
}
