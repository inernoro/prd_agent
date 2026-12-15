import { opsPeriods, type OpsEvent, type OpsVisit } from '../../../../src/shared/ops-history';
export type { OpsEvent, OpsPeriod, OpsBucket, OpsKind, OpsTrend, OpsEvents, OpsVisits, OpsRoute, OpsVisit } from '../../../../src/shared/ops-history';
export { opsPeriods, pageLabels } from '../../../../src/shared/ops-history';

export const kindNames = { update:'主控更新', release:'正式发布', deploy:'预览部署', build:'构建阶段' };
export const statusNames = { ok:'成功', active:'进行中', failed:'失败', cancelled:'已取消', rollback:'已回滚', unknown:'有记录' };
export const periods = Object.keys(opsPeriods) as Array<keyof typeof opsPeriods>;
export const metricNames = { load:'主机负载比', cpu:'CPU 利用率', memory:'内存使用率', lag:'主线程延迟', queued:'构建队列' };
export type Metric = keyof typeof metricNames;
export const metricUnits = { load:'%', cpu:'%', memory:'%', lag:' ms', queued:' 项' };

// Deployment receipts identify the versions. These notes supply names only, never measured values.
const notes: Record<string,string> = {
  '90369be5':'系统监控 19 项指标、智能体回执与建库预检',
  d7561bb6:'归档旧缓存挂载并提前检查存储',
  '288e6a20':'按需启动日志进程及交接计时',
  db454c1b:'分支卡片动效与登录会话修复',
  '705dfcf4':'限制后台轮询与重复请求',
};
export const titleOf = (e:OpsEvent) => e.kind === 'update' ? e.note || notes[e.sha?.slice(0,8) || ''] || kindNames.update : kindNames[e.kind];
export const eventTime = (e:OpsEvent) => e.effective ?? e.at;
export function percentile(values:number[], fraction:number) {
  const sorted = [...values].sort((a,b)=>a-b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length/2);
  if (fraction === .5 && sorted.length%2===0) return (sorted[mid-1]+sorted[mid])/2;
  return sorted[Math.max(0, Math.ceil(sorted.length*fraction)-1)];
}
export function summary(rows:OpsVisit[]) {
  const samples = rows.filter(v=>v.phase==='ready').map(v=>v.ms);
  return { n:samples.length, p50:percentile(samples,.5), p95:percentile(samples,.95),
    errors:rows.filter(v=>v.phase==='error').length, abandoned:rows.filter(v=>v.phase==='abandoned').length };
}
export function speed(before:number|null, after:number|null) {
  if (before == null || after == null || before <= 0 || after <= 0) return '—';
  if (before===after) return '持平';
  return before>after ? '快 '+(before/after).toFixed(2)+' 倍' : '变慢 '+((after/before-1)*100).toFixed(1)+'%';
}
export function download(data:unknown,file:string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const a = document.createElement('a');
  a.href=url; a.download=file+'-'+Date.now()+'.json'; a.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),1000);
}

// Restrict comparisons to adjacent versions and symmetric time on each side of confirmed readiness.
// All durations must start and finish on the same side of the handoff.
export function comparison(changes:OpsEvent[], change:OpsEvent, from:number, to:number) {
  const at=change.effective!;
  const neighbors=changes.filter(e=>e.kind==='update' && e.effective);
  const previous=Math.max(from,...neighbors.filter(e=>e.effective!<at).map(e=>e.effective!));
  const next=Math.min(to,...neighbors.filter(e=>e.effective!>at).map(e=>e.effective!));
  const span=Math.max(0,Math.min(at-previous,next-at));
  return {at,span, start:at-span,end:at+span};
}
export function visitPair(rows:OpsVisit[], change:OpsEvent, frame:ReturnType<typeof comparison>) {
  // Prefixes come from the existing short-SHA receipt. Never combine colliding builds.
  const select=(sha:string|undefined, lo:number, hi:number)=>{
    const match=rows.filter(r=>sha && r.sha.startsWith(sha) && r.at-r.ms>=lo && r.at<hi);
    return new Set(match.map(r=>r.sha)).size>1?[]:match;
  };
  return [select(change.from,frame.start,frame.at),select(change.sha,frame.at,frame.end)];
}
