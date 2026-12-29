import { lazy, Suspense, useEffect, useState } from 'react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { Button } from '@/components/ui/button';
import { useRetentionInspection } from './useRetentionInspection';
import { apiRequest } from '@/lib/api';
const ImageAdoptionReview = lazy(() => import('./ImageAdoptionReview').then(module => ({ default: module.ImageAdoptionReview })));
type Row={identity:string;aliases?:string[];reason?:string;sizeBytesEstimate?:number;created?:string;digests?:string[];ownership?:{instanceId:string;projectId?:string;source:string};referenceSources?:Array<{kind:string;identity?:string;name?:string;instanceId?:string;reference?:string}>;referenceSourceCount?:number};
type PullBudget={reservedBytes:number;overdueCount:number;overdueReservedBytes:number;availableBytes:number|null;peakBytes:number;headroom:'normal'|'low'|'blocked'|null;activeSlotCount?:number;slotLimit?:number;reconciliationCount?:number;diskReserveBytes?:number;filesystemAvailableBytes?:number};
type Report={catalogError?:string;scanStatus:string;batchCoverage?:{inspected:number;catalog:number};enabled?:boolean;canExecute?:boolean;canAdopt?:boolean;pullBudget?:PullBudget;pullReservations?:Array<{identity:string;image:string;instanceId:string;confirmed:boolean;reservedBytesEstimate:number;reason:string;slotState?:'active'|'awaiting-reconciliation'|'reference-only';diagnostic?:{summary:string}}>;budgetBytes:number;imageBytesEstimate:number|null;protectedBytesEstimate:number|null;capacityGapEstimate:number|null;counts:Record<string,number|null>;candidates:Row[];held:Row[];unknown:Row[];filesystem?:{path:string;netAvailableBytesDelta:number|null}};
const bytes=(n:number|null|undefined)=>typeof n==='number'&&Number.isFinite(n)?n>=1024**3?`${(n/1024**3).toFixed(2)} GiB`:n>=1024**2?`${(n/1024**2).toFixed(2)} MiB`:n>=1024?`${(n/1024).toFixed(2)} KiB`:`${n} 字节`:'未知';
const reasons:Record<string,string>={
  'image-not-found':'宿主未找到该镜像',
  'image-inspection-unconfirmed':'读取超时或镜像身份未确认',
  'already-registered':'已有归属记录，不能重复登记',
  'running-or-stopped-container-reference':'运行或停止容器仍引用','current-rollback-or-inflight-reference':'当前版本、必要回滚或在途部署引用','legacy-image-ownership-needs-review':'历史镜像尚无出生归属证明','other-master-has-not-published-rollback-pins':'其他实例尚未登记回滚引用','registry-recovery-reference-unconfirmed':'尚不能确认 registry 恢复来源','foreign-alias-needs-review':'新增别名归属待确认','explicit-protection':'显式保护','image-birth-identity-changed':'镜像身份变化'};
export function ImageCachePanel(){
  const { execution: job, busy, canExecute, canAdopt, report, error, execute, refresh, cancel, canStop, reload,
    seconds, stateOnly, history, loading, scanning, mayReviewImages } = useRetentionInspection<Report>('/api/janitor/tasks/images');
  const [adopting, setAdopting] = useState<Row | null>(null);
  const [reviewing, setReviewing] = useState(false);
  if (reviewing && mayReviewImages) {
    const suggestions = !history ? (report?.held ?? []).filter(item =>
      item.reason === 'legacy-image-ownership-needs-review' && item.digests?.length).slice(0, 8).map(item => item.identity) : [];
    return <Suspense fallback={<ContentLoading label="正在打开镜像归属核对" variant="inline" />}>
      <ImageAdoptionReview bytes={bytes} reasons={reasons} suggestions={suggestions}
        onClose={() => { setReviewing(false); void reload(); }}/>
    </Suspense>;
  }
  return <section className="space-y-3 rounded-lg border border-border-default p-4" data-testid="image-cache-panel"><h3 className="font-medium">宿主镜像总量与引用</h3><p className="text-sm text-text-secondary">同一镜像 ID 只计一次。回收效果以文件系统净变化为准。执行前复核全部容器、别名与 registry 中的相同内容，保留未知归属。</p>
    {mayReviewImages && <Button size="sm" variant="outline" onClick={() => {
      setAdopting(null); setReviewing(true);
    }}>按项目核对历史镜像</Button>}
    {error && <Button size="sm" variant="outline" disabled={loading} onClick={() => void reload()}>重新读取执行状态</Button>}
    {loading ? <ContentLoading label="正在读取上次执行状态" variant="inline" /> : null}
    {stateOnly && <p className="text-sm text-text-secondary">{history
      ? '上次执行记录可能只保留了部分明细，重新预览后才能回收。'
      : '打开本页不会扫描宿主。点击预览可核对最新镜像与引用。'}</p>}
    <div className="flex flex-wrap items-center gap-2"><Button variant="outline" size="sm" disabled={busy} onClick={()=>{setAdopting(null);void refresh();}}>预览镜像ID与预算</Button><Button variant="outline" size="sm" disabled={busy||!canExecute||!report||Boolean(report.catalogError)||job?.status==='running'} onClick={()=>void execute()}>回收最多2个镜像ID</Button>{job?.status==='running'&&<Button variant="outline" size="sm" disabled={!canStop} onClick={()=>void cancel()}>停止后续处理</Button>}{scanning&&<span role="status" className="text-sm">正在核对镜像与引用 · {seconds} 秒</span>}</div>{report?.catalogError&&<p role="status" className="text-sm text-text-secondary">{report.catalogError==='docker-query-timeout'?'镜像查询超时':'镜像查询未确认'}；本次盘点不完整，占用与引用未知，相关镜像保持保护，不能执行回收。</p>}{(error||job?.error)&&<p role="alert" className="text-sm text-bad">{error||job?.error}；占用未知，相关镜像保持保留。</p>}{report&&<><p className="text-sm">策略：{report.pullBudget?.diskReserveBytes?'按宿主可用空间动态计算':report.budgetBytes>0?'已启用宿主总量预算':'预算尚未启用，需审查容量后配置'}；总量估计 {bytes(report.imageBytesEstimate)} {!report.pullBudget?.diskReserveBytes&&('/ 预算 '+(report.budgetBytes?bytes(report.budgetBytes):'未设置'))}；保护对象估计 {bytes(report.protectedBytesEstimate)}</p><p className="text-sm">扫描：{report.scanStatus==='complete'?'完整':'部分结果，不能判断零占用'}；候选 {report.counts?.candidates??'未知'} · 保留 {report.counts?.held??'未知'} · 未知 {report.counts?.unknown??'未知'} · 成功 {report.counts?.removed??0} · 失败 {report.counts?.failed??0} · 待处理 {report.counts?.pending??'未知'}</p>{report.batchCoverage && <p className="text-sm">分批核对了 {report.batchCoverage.inspected} 个镜像，共登记 {report.batchCoverage.catalog} 个。未查到的镜像继续保留。</p>}
    {report.pullBudget&&<ImagePullBudget budget={report.pullBudget}/>}{Boolean(report.capacityGapEstimate)&&<p className="text-sm text-bad">保护对象已超预算 {bytes(report.capacityGapEstimate)}，需调整容量或迁移；不会继续删除保护对象。</p>}<div className="max-h-56 overflow-auto text-sm">{(report.candidates||[]).map(row=><p key={row.identity} className="break-all">候选 {row.identity} · {bytes(row.sizeBytesEstimate)} · {row.aliases?.join(', ')}</p>)}{(report.held||[]).map(row=><p key={row.identity} className="break-all">{row.identity}：{reasons[row.reason||'']||row.reason} · {row.aliases?.join(', ')}{row.ownership&&<span> · 归属 {row.ownership.projectId||row.ownership.instanceId}</span>}{row.referenceSources?.slice(0,3).map((source,index)=><span key={index}> · {source.kind==='running-container'?'运行容器':source.kind==='stopped-container'?'停止容器':source.kind==='pending-artifact'?'在途产物':'实例版本与恢复记录'} {source.name||source.reference||source.identity||source.instanceId}</span>)}{Boolean(row.referenceSourceCount&&row.referenceSourceCount>3)&&<span> · 另有{row.referenceSourceCount!-3}条引用</span>}{canAdopt&&row.reason==='legacy-image-ownership-needs-review'&&row.created&&Boolean(row.digests?.length)&&<Button className="ml-2" size="sm" variant="outline" onClick={()=>setAdopting(row)}>核验历史镜像归属</Button>}</p>)}</div><PullReservations rows={report.pullReservations} />{report.filesystem&&<p className="text-sm">{report.filesystem.path} 实测净可用空间变化：{typeof report.filesystem.netAvailableBytesDelta==='number'?`${report.filesystem.netAvailableBytesDelta} 字节`:'未知'}（含并发写入影响）</p>}</>}{canAdopt&&adopting&&<ImageOwnershipForm row={adopting} onCancel={()=>setAdopting(null)} onRegistered={()=>{setAdopting(null);void reload();}}/>}</section>;
}


type Reservation = NonNullable<Report['pullReservations']>[number];
function PullReservations({ rows = [] }: { rows?: Reservation[] }) {
  const quiet = (row: Reservation) => row.slotState === 'reference-only' && row.reservedBytesEstimate === 0 &&
    !row.diagnostic && (row.confirmed || row.reason === 'awaiting-current-and-inflight-reference-publication');
  const references = rows.filter(quiet);
  const detail = (row: Reservation) => {
    const status = row.slotState === 'reference-only' && row.reservedBytesEstimate === 0
      ? '仅保留引用，未预留拉取空间'
      : row.confirmed ? '等待引用交接'
      : row.slotState === 'awaiting-reconciliation' ? '等待回执对账，保留磁盘预算'
      : '等待本次拉取结清';
    return <p key={row.identity} className="break-all text-sm">
      {row.image} · {status} · 预留估计 {bytes(row.reservedBytesEstimate)} · 实例 {row.instanceId}
      {row.diagnostic?.summary && <span> · {row.diagnostic.summary}</span>}
      {!row.confirmed && row.reason === 'native-pull-result-unconfirmed' && <span> · 拉取结果未确认</span>}
    </p>;
  };
  return <>
    {rows.filter(row => !quiet(row)).map(detail)}
    {references.length > 0 && <details className="text-sm">
      <summary className="cursor-pointer">仅保留引用 {references.length} 条，合计预留 0 字节</summary>
      {references.map(detail)}
    </details>}
  </>;
}

function ImagePullBudget({budget}:{budget:PullBudget}) {
  const constrained=budget.headroom==='blocked'||budget.headroom==='low';
  return <div className="space-y-1 text-sm">
    {budget.diskReserveBytes!==undefined&&<p>宿主实际可用 {bytes(budget.filesystemAvailableBytes)} · 系统保留 {bytes(budget.diskReserveBytes)}</p>}
    <p>拉取预留 {bytes(budget.reservedBytes)} · 新拉取余量 {bytes(budget.availableBytes)} · 单次峰值预留 {bytes(budget.peakBytes)}</p>
    {budget.activeSlotCount!==undefined&&budget.slotLimit!==undefined&&<p>
      活动拉取名额 {budget.activeSlotCount} / {budget.slotLimit} · 待对账 {budget.reconciliationCount ?? 0} 笔
    </p>}
    {budget.overdueCount>0&&<p role="alert" className="text-bad">
      {budget.overdueCount} 笔拉取预留超时未确认，占用 {bytes(budget.overdueReservedBytes)}。请核对对应镜像的拉取回执。
    </p>}
    {constrained&&<p role="alert" className="text-bad">
      {budget.headroom==='blocked'?'预算不足以接纳一次新镜像拉取。':'余量低于两次峰值预留。'}请核对未结清预留与可回收镜像。
    </p>}
  </div>;
}

function ImageOwnershipForm({row,onCancel,onRegistered}:{row:Row;onCancel:()=>void;onRegistered:()=>void}) {
  const [projects,setProjects]=useState<Array<{id:string;name:string}>>([]);
  const [project,setProject]=useState(''),[historicalProject,setHistoricalProject]=useState('');
  const [evidence,setEvidence]=useState(''),[attested,setAttested]=useState(false),[saving,setSaving]=useState(false),[error,setError]=useState('');
  useEffect(()=>{const controller=new AbortController();void apiRequest<{projects:Array<{id:string;name:string}>}>('/api/janitor/tasks/images/owners',{signal:controller.signal}).then(result=>setProjects(result.projects)).catch(err=>{if(!controller.signal.aborted)setError((err as Error).message);});return()=>controller.abort();},[]);
  const projectId=project==='__historical__'?historicalProject.trim():project;
  async function register(){
    setSaving(true);setError('');
    try{await apiRequest('/api/janitor/tasks/images/adopt',{method:'POST',body:{identity:row.identity,created:row.created,aliases:row.aliases||[],digests:row.digests||[],projectId,ownershipEvidence:evidence,dataDisposition:'reproducible-artifact'}});onRegistered();}
    catch(err){setError((err as Error).message);}finally{setSaving(false);}
  }
  const field='min-h-11 rounded-md border border-input bg-background px-3 py-2';
  return <div className="space-y-3 rounded-md border border-border p-4">
    <h4 className="font-medium">核验历史镜像归属</h4>
    <p className="break-all font-mono text-xs">{row.identity}</p><p className="break-all text-xs">别名：{row.aliases?.join(', ')||'无'}；固定来源：{row.digests?.join(', ')}</p>
    <p className="text-sm">登记会重新核对身份、全部别名与 registry 中的相同内容，并记录审计。登记本身不删除镜像；通过后将遵循当前引用保护与保留策略。</p>
    <label className="grid gap-1">镜像所属项目<select className={field} value={project} onChange={event=>setProject(event.target.value)}><option value="">请选择项目</option>{projects.map(item=><option key={item.id} value={item.id}>{item.name||item.id}</option>)}<option value="__historical__">已退役项目</option></select></label>
    {project==='__historical__'&&<label className="grid gap-1">原项目标识<input className={field} value={historicalProject} onChange={event=>setHistoricalProject(event.target.value)} maxLength={128}/></label>}
    <label className="grid gap-1">可再生成与归属依据<textarea className={field} value={evidence} onChange={event=>setEvidence(event.target.value)} maxLength={2000}/></label>
    <label className="flex gap-2 text-sm"><input type="checkbox" checked={attested} onChange={event=>setAttested(event.target.checked)}/>已核查它是可从固定 registry 来源取回的构建产物，不含唯一业务数据或备份，允许按当前引用与保留规则回收。</label>
    {saving&&<p role="status" className="text-sm">正在重新核对镜像与 registry 内容，完成前保持保护。</p>}
    {error&&<p role="alert" className="text-sm text-bad">{error}；镜像继续保留。</p>}
    <div className="flex gap-2"><Button variant="outline" disabled={saving||!attested||!projectId||!evidence.trim()} onClick={()=>void register()}>重新核验并登记镜像</Button><Button variant="outline" disabled={saving} onClick={onCancel}>取消登记镜像</Button></div>
  </div>;
}
