import { useState } from 'react';
import { ArrowRight, ChartNoAxesCombined, Download, GitCommitHorizontal, Monitor } from 'lucide-react';
import { historyBase, useOpsRead } from './useMonitoringData';
import { clock, duration } from './time';
import { comparison, download, opsPeriods, pageLabels, percentile, periods, speed, summary, titleOf, visitPair,
  type OpsEvent, type OpsEvents, type OpsTrend, type OpsPeriod, type OpsRoute, type OpsVisit, type OpsVisits } from './ops';

interface Experiment {
  browser: string; before:string; after:string; sha256:string;
  runs:Array<{side:string; at:string; protocol:string; elapsed:number[]; sha256:string}>;
}
type Source = 'browser' | 'automation';
function Pair({label,before,after,n=3}:{label:string;before:number[];after:number[];n?:number}) {
  const values=[percentile(before,.5),percentile(after,.5)];
  const enough = before.length>=n && after.length>=n;
  return <div className="ops-pair">
    <div className="ops-row"><strong>{label}</strong><b data-status={enough && values[0] && values[1] ?
      values[0]>values[1]?'ok':values[0]<values[1]?'failed':'unknown':'unknown'}>
      {enough?speed(values[0],values[1]):'样本不足'}</b></div>
    {values.map((ms,i)=><div className="ops-bars" key={i}>
      <span>{i?'更新后':'更新前'}</span>
      <i><em style={{width:100*(ms??0)/Math.max(1,values[0]??0,values[1]??0)+'%'}}/></i>
      <b>{duration(ms)}</b><small>{(i?after:before).length} 条</small>
    </div>)}
  </div>;
}

function FixedExperiment({refresh}:{refresh:number}) {
  const {value:data,issue}=useOpsRead<Experiment>(historyBase+'benchmark',refresh,0) || {};
  if (!data) return <p>{issue || '正在读取验收记录…'}</p>;
  return <section className="ops-card">
    <div className="ops-row">
      <h3><Monitor size={17}/>历史专项实测 · 三标签查看中断链路</h3>
      <button type="button" className="ops-link" onClick={()=>download(data,'cds-benchmark')}><Download size={15}/>导出原始耗时</button>
    </div>
    <p>2026-12-15 · 正式站 Chromium {data.browser} · {data.before.slice(0,8)} → {data.after.slice(0,8)} · 限制后台轮询与重复请求</p>
    <div className="ops-pairs">
      {['HTTP/1.1','HTTP/2'].map(protocol=>{
        const samples=data.runs.filter(r=>r.protocol===protocol);
        const side=(key:string)=>samples.filter(r=>r.side===key).flatMap(r=>r.elapsed);
        return <div key={protocol}>
          <Pair label={protocol+' · 中位耗时'} before={side('before')} after={side('after')}/>
          <details><summary>查看逐次耗时和超时记录</summary>
            {samples.map(r=><p key={r.at}>{r.side==='before'?'更新前':'更新后'} · {clock(Date.parse(r.at))} · {r.elapsed.length?r.elapsed.join(' / ')+' ms':'打开分支超时，未计入中位数'}</p>)}
          </details>
        </div>;
      })}
    </div>
    <p>从点击“部署”到展开同一条历史故障并看到诊断内容。每轮 3 个标签，前后台真实切换。负载会变化，单独列出未完成轮次。此记录固定，不随上方筛选变化。</p>
    <details><summary>证据归档 SHA-256</summary><code className="break-all">{data.sha256}</code></details>
  </section>;
}

function Distribution({rows}:{rows:OpsVisit[]}) {
  const counts=summary(rows);
  return <p>就绪 {counts.n} 次 · P95 {duration(counts.p95)} · 错误 {counts.errors} · 中途离开 {counts.abandoned}</p>;
}

function ServicePair({events,frame,kind,projectId}:{events:OpsEvent[];frame:ReturnType<typeof comparison>;kind:'deploy'|'release';projectId?:string}) {
  const samples=(lo:number,hi:number)=>events.filter(e=>e.kind===kind && (!projectId||e.project===projectId) &&
    e.at>=lo && e.end!=null && e.end<hi);
  const before=samples(frame.start,frame.at), after=samples(frame.at,frame.end);
  const ok=(rows:OpsEvent[])=>rows.filter(r=>r.status==='ok').map(r=>r.end!-r.at);
  const fail=(rows:OpsEvent[])=>rows.filter(r=>r.status==='failed').length;
  return <div><Pair label={(kind==='deploy'?'预览部署':'正式发布')+' · 成功耗时中位数'} before={ok(before)} after={ok(after)}/>
    <p>{projectId?'本项目':'全站'} · 失败 {fail(before)} → {fail(after)} 次 · 完结 {before.length} → {after.length} 次</p>
  </div>;
}

export default function OpsEvidence({refresh,projectId,initialPeriod,update}:{
  refresh:number;projectId?:string;initialPeriod:OpsPeriod;update?:string;
}) {
  const [period,setPeriod]=useState<OpsPeriod>(initialPeriod==='30d'?'30d':'7d');
  const [selected,select]=useState(update);
  const [source,setSource]=useState<Source>('browser');
  const [route,setRoute]=useState<OpsRoute>('branches');
  const [origin,setOrigin]=useState<OpsVisit['origin']>('navigation');
  const trend=useOpsRead<OpsTrend>(historyBase+'trend?period='+period,refresh,60000);
  const history=useOpsRead<OpsEvents>(historyBase+'events?period='+period,refresh,60000);
  const visits=useOpsRead<OpsVisits>(historyBase+'visits?period='+period+'&source='+source,refresh,60000);
  const events=history?.value?.events || [];
  const changes=events.filter(e=>e.kind==='update' && e.effective).sort((a,b)=>b.effective!-a.effective!);
  const active=selected?changes.find(e=>e.id===selected):changes[0];
  const records=visits?.value?.rows || [];
  const rows=records.filter(r=>r.route===route&&r.origin===origin);
  const frame=active && history?.value?comparison(events,active,Math.max(history.value.from,visits?.value?.from || 0),
    Math.min(history.value.to,visits?.value?.to ?? Infinity)):null;
  const [before,after]=active&&frame?visitPair(rows,active,frame):[[],[]];
  const interval=(start:number,end:number) => {
    const data=trend?.value;
    return data?.points.filter(p=>p.at>=start && p.at+data.bucketMs<=end) ?? [];
  };
  const earlier=frame?interval(frame.start,frame.at):[];
  const later=frame?interval(frame.at,frame.end):[];
  const timings=(visits:OpsVisit[])=>visits.filter(r=>r.phase==='ready').map(r=>r.ms);
  const report={trend:trend?.value,period,source,route,origin,active,frame,before,after,events:history?.value,visits:visits?.value};
  return <div className="ops-overview">
    <div className="ops-row">
      <h2>优化验证</h2>
      <div className="ops-heading">
        <div className="ops-toggle">{periods.map(p=><button type="button" key={p} aria-pressed={period===p}
          onClick={()=>{setPeriod(p);select(undefined);}}>{opsPeriods[p].label}</button>)}</div>
        <button type="button" className="ops-link" onClick={()=>download(report,'cds-comparison')} disabled={!history?.value&&!visits?.value}>
          <Download size={15}/>导出数据</button>
      </div>
    </div>
    <div className="ops-split ops-compare">
      <section className="ops-card">
        <h3><GitCommitHorizontal size={17}/>已确认的版本变更</h3>
        <p>选择一次主控更新，比较相邻版本。</p>
        {history?.issue && <p role="alert">{history.issue}</p>}
        {!history && <p>正在查找上线记录…</p>}
        {history?.value && !changes.length && <p>没有可确认生效时间的版本切换，请扩大时间范围。</p>}
        <div className="ops-versions">
          {changes.map(c=>{
            const samples=rows.filter(v=>c.sha && v.sha.startsWith(c.sha));
            const stats=summary(samples);
            return <button type="button" key={c.id} onClick={()=>select(c.id)} aria-pressed={c.id===active?.id}>
              <small>{clock(c.effective!)} · {c.sha?.slice(0,8)}</small>
              <strong>{titleOf(c)}</strong>
              <span>版本中位数 {duration(stats.p50)} · {stats.n} 次就绪</span>
            </button>;
          })}
        </div>
      </section>
      <section className="ops-card">
        <div className="ops-row"><h3><ChartNoAxesCombined size={17}/>浏览器与交付耗时</h3>
          <div className="ops-toggle">{(['browser','automation'] as const).map(s=><button key={s} type="button"
            aria-pressed={s===source} onClick={()=>setSource(s)}>{s==='browser'?'用户浏览器':'自动化测试'}</button>)}</div>
        </div>
        <div className="ops-filters">
          <select aria-label="页面" value={route} onChange={e=>setRoute(e.target.value as OpsRoute)}>
            {Object.entries(pageLabels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
          <select aria-label="进入方式" value={origin} onChange={e=>setOrigin(e.target.value as OpsVisit['origin'])}>
            <option value="navigation">直接打开</option><option value="route">站内跳转</option><option value="action">页面操作</option></select>
          <span>全站 · {rows.length} 条记录</span>
        </div>
        {visits?.issue && <p role="alert">浏览器存档未能读取。{visits.issue}</p>}
        {!visits && <p>正在读取浏览器存档…</p>}
        {(visits?.value?.truncated || history?.value?.truncated) && <p role="alert">已达到读取上限，较早的记录可能不完整。请缩短时间范围再比较。</p>}
        {active && frame ? <>
          <div className="ops-transition"><code>{active.from?.slice(0,8)}</code><ArrowRight size={16}/><code>{active.sha?.slice(0,8)}</code>
            <span>生效于 {clock(frame.at)} · 前后各 {duration(frame.span)}</span></div>
          <Pair label={pageLabels[route]+' · 就绪耗时中位数'} before={timings(before)} after={timings(after)}/>
          <div className="ops-pairs"><div><small>更新前</small><Distribution rows={before}/></div><div><small>更新后</small><Distribution rows={after}/></div></div>
          {!!(earlier.length || later.length) && <div className="ops-pairs">
            <Pair label="全站主线程 · 分段 P99 中位数" before={earlier.flatMap(p=>p.lag ?? [])} after={later.flatMap(p=>p.lag ?? [])}/>
            <div className="ops-pair"><strong>同期主机负载比中位数</strong>
              <p>更新前 {percentile(earlier.map(p=>p.load),.5)?.toFixed(1) ?? '—'}% · 更新后 {percentile(later.map(p=>p.load),.5)?.toFixed(1) ?? '—'}%</p>
              <p>每 {opsPeriods[period].bucket} 分钟一段 · {earlier.length} → {later.length} 段</p>
            </div>
          </div>}
          <div className="ops-pairs">
            <ServicePair {...{events,frame,projectId}} kind="deploy"/>
            <ServicePair {...{events,frame,projectId}} kind="release"/>
          </div>
        </>:<p>{selected?'本次更新不在当前记录内，可扩大范围或选择其他版本。':'尚无可用的版本对照。'}</p>}
        <details><summary>样本范围与计算口径</summary>
          <p>同一页面、进入方式和来源。版本列表按所选周期汇总，前后对照只看相邻生效时间之间的等长窗口。按服务器接收时刻和版本匹配，去掉跨窗口记录、版本不符和时钟偏差超过 5 分钟的样本。每侧至少 3 次成功才比较中位数。</p>
          <p>浏览器使用全站数据，不采集项目身份。最多取最近 4000 条终态上报，本次排除 {visits?.value?.excluded ?? '—'} 条。P95 取最近秩。交付统计按记录起止时间计算。流量、机器负载和任务规模均可能影响结果。</p>
        </details>
      </section>
    </div>
    <FixedExperiment refresh={refresh}/>
  </div>;
}
