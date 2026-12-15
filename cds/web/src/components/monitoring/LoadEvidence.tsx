import { ArrowUpRight, Cpu, MemoryStick } from 'lucide-react';
import type { LoadContext, ServiceLoad } from '../../../../src/shared/ops-history';
import { clock, duration } from './time';

interface Props {
  frame?: LoadContext;
  projects: Map<string,string>;
  pinned: boolean;
  load?: number;
  show: (tab:string)=>void;
}
function time(at:number) {
  return clock(at)+':'+String(new Date(at).getSeconds()).padStart(2,'0');
}

export default function LoadEvidence({frame,projects,pinned,load,show}:Props) {
  const measured=frame?.containers;
  const actions=frame?.actions ?? [];
  const longest=Math.max(1,actions[0]?.busyMs ?? 0);
  function service(row:ServiceLoad | undefined, cpu:boolean) {
    const Icon=cpu ? Cpu : MemoryStick;
    return <div className="ops-consumer">
      <span><Icon size={15}/>{cpu?'容器 CPU 最高':'容器内存最高'}</span>
      {row ? <>
        <strong>{cpu ? row.cpuPercent+'%' : row.memUsedMB.toLocaleString('zh-CN')+' MB'}</strong>
        <a href={'/branch-panel/'+encodeURIComponent(row.branchId)} target="_blank" rel="noopener noreferrer"
          title={'打开分支详情 · '+row.branchId}>
          <span>{projects.get(row.project) || row.project} / {row.service}</span><ArrowUpRight size={15}/>
        </a>
      </> : <span>缺少有效容器样本</span>}
    </div>;
  }
  return <div className="ops-attribution" data-ops-attribution>
    <div className="ops-row">
      <div className="ops-heading"><strong>{pinned?'负载峰值现场':'最近资源占用'}</strong>
        {frame && <span>{time(frame.at)} · 全站负载比 {load}%</span>}
      </div>
      <button type="button" className="ops-link" onClick={()=>show('hotspots')}>查看实时热点<ArrowUpRight size={14}/></button>
    </div>
    {frame ? <>
      <div className="ops-cost-grid">
        <div className="ops-costs">
          <div className="ops-row"><span>主控请求占用 · 近 {duration(frame.spanMs)}</span><span>结束 / 在途</span></div>
          {!actions.length && <span>采样期内没有追踪到操作</span>}
          {actions.map(row=><div key={row.name} className="ops-cost-row">
            <span>{row.name}</span>
            <div className="ops-cost-bar" aria-hidden><i style={{width:100*row.busyMs/longest+'%'}}/></div>
            <b>{duration(row.busyMs)}</b>
            <span>{row.completed+row.aborted} / {row.active}</span>
            {(row.failed>0 || row.aborted>0) && <small>5xx {row.failed} · 中断 {row.aborted}</small>}
          </div>)}
        </div>
        {service(measured?.cpu,true)}{service(measured?.memory,false)}
      </div>
      <p>按请求时长累计，包含等待和并发重叠。{measured && '容器采样 '+time(measured.at)+'，单核 100%。'}同时出现的操作仅供排查。</p>
    </> : <p>{pinned?'这段时间没有峰值归因记录，可选择其他时间。':'等待新的主控采样。'}</p>}
  </div>;
}
